'use strict';

const fs = require('fs/promises');
const { createReadStream } = require('fs');
const { Readable } = require('stream');
const path = require('path');
const crypto = require('crypto');
const JSZip = require('jszip');

const { makeChapter, runsText, KIND, KIND_ORDER } = require('../model');
const { fromFilename, inferNativeNumbers, parseHeading } = require('../parse/titles');
const { buildBlocks } = require('../parse/blocks');
const { parseDocx } = require('./docx');
const { parseTxt } = require('./txt');
const { parseFb2Stream } = require('./fb2');
const { parseKindle } = require('./kindle');
const { parseEpub } = require('./epub');
const { parsePdf } = require('./pdf');

const TEXT_EXT = new Set(['txt', 'text', 'md']);
const DOC_EXT = new Set(['docx', 'gdocx', 'docm']);
const BOOK_EXT = new Set(['fb2', 'epub', 'pdf', 'mobi', 'azw3']);
const IMG_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp']);
const IMG_MIME = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
};

function extOf(name) {
  const m = String(name).match(/\.([A-Za-z0-9]+)$/);
  return m ? m[1].toLowerCase() : '';
}

function isJunk(name) {
  const base = path.basename(name);
  if (base.startsWith('~$') || base.startsWith('._')) return true;
  if (base === '.DS_Store' || base === 'Thumbs.db' || base === 'desktop.ini') return true;
  if (name.includes('__MACOSX')) return true;
  return false;
}

/** Натуральная сортировка: «9» перед «10». */
function naturalCompare(a, b) {
  return String(a).localeCompare(String(b), 'ru', { numeric: true, sensitivity: 'base' });
}

/** CH indexes describe an export's reading order, independently of its headings. */
function exportSequence(file, section) {
  if (!section.technicalIndex || BOOK_EXT.has(extOf(file.name))) return {};
  const index = Number(file.name.match(/^CH(\d{1,4})(?!\d)/i)[1]);
  return { sourceGroup: file.exportGroup || path.dirname(file.relPath), sourceOrder: index, sourceIndex: index };
}

/* ───────────────────────── раскрытие входных путей ───────────────────────── */

/** Collect a manifest. Read or inflate each file only when its parser needs it. */
async function collectFiles(inputPaths, warnings) {
  const files = [];
  const seen = new Set();

  async function walkDir(dir, origin) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const e of entries.sort((x, y) => naturalCompare(x.name, y.name))) {
      const full = path.join(dir, e.name);
      if (isJunk(full)) continue;
      await visit(full, e.isDirectory(), origin);
    }
  }

  async function expandZip(zipPath, buffer, origin) {
    const zip = await JSZip.loadAsync(buffer);
    const names = Object.keys(zip.files).sort(naturalCompare);
    // A chapter added to the ZIP root can complete its sole exported folder.
    // Multiple indexed folders remain separate books; do not guess between them.
    const indexedDirs = new Set(names.filter(name => !zip.files[name].dir && !isJunk(name) &&
      (TEXT_EXT.has(extOf(name)) || DOC_EXT.has(extOf(name))) &&
      /^CH\d{1,4}(?!\d)/i.test(path.posix.basename(name)))
      .map(name => path.posix.dirname(name)).filter(dir => dir !== '.'));
    const onlyIndexedDir = indexedDirs.size === 1 ? [...indexedDirs][0] : null;
    for (const name of names) {
      const entry = zip.files[name];
      if (entry.dir || isJunk(name)) continue;
      const ext = extOf(name);
      if (!TEXT_EXT.has(ext) && !DOC_EXT.has(ext) && !BOOK_EXT.has(ext) && !IMG_EXT.has(ext)) continue;
      files.push({
        name: path.basename(name),
        relPath: `${zipPath}/${name}`,
        read: () => entry.async('nodebuffer'),
        stream: () => Readable.wrap(entry.nodeStream('nodebuffer')),
        origin,
        ...(onlyIndexedDir && path.posix.dirname(name) === '.'
          ? { exportGroup: `${zipPath}/${onlyIndexedDir}` } : {}),
      });
    }
  }

  async function takeFile(full, origin) {
    const ext = extOf(full);
    if (ext !== 'zip' && !TEXT_EXT.has(ext) && !DOC_EXT.has(ext) && !BOOK_EXT.has(ext) && !IMG_EXT.has(ext)) return;
    full = path.resolve(full);
    if (seen.has(full)) return;
    seen.add(full);
    if (ext === 'zip') {
      const buffer = await fs.readFile(full);
      await expandZip(full, buffer, origin || full);
      return;
    }
    files.push({
      name: path.basename(full), relPath: full, origin: origin || full,
      read: () => fs.readFile(full), stream: () => createReadStream(full),
    });
  }

  async function visit(file, directory, origin) {
    try {
      if (directory) await walkDir(file, origin);
      else await takeFile(file, origin);
    } catch (e) {
      warnings.push(`Не удалось прочитать ${file}: ${e.message}`);
    }
  }

  for (const p of inputPaths) {
    try {
      const st = await fs.stat(p);
      await visit(p, st.isDirectory(), p);
    } catch (e) {
      warnings.push(`Не удалось прочитать ${p}: ${e.message}`);
    }
  }

  return files;
}

/* ───────────────────────────── основной импорт ───────────────────────────── */

/**
 * Разбирает исходники в единое представление (один проход, п.0 спецификации).
 *
 * @param {string[]} inputPaths  файлы, папки и ZIP-архивы
 * @param {{onProgress?:(p:{done:number,total:number,label:string})=>void}} [opts]
 * @returns {Promise<{chapters:Array, assets:Map, loose:Array, warnings:string[]}>}
 */
async function importSources(inputPaths, opts = {}) {
  const warnings = [];
  const onProgress = opts.onProgress || (() => {});

  const files = await collectFiles(inputPaths, warnings);
  if (!files.length) {
    return { chapters: [], assets: new Map(), loose: [], warnings: [...warnings, 'Не найдено файлов TXT, DOCX, EPUB, FB2, PDF, MOBI или AZW3'] };
  }

  /* Реестр ресурсов с дедупликацией по SHA-1: одна и та же иллюстрация,
     встречающаяся в нескольких файлах, попадает в книгу один раз. */
  const assets = new Map();
  const byHash = new Map();
  const addAsset = (data, ext, mime) => {
    const hash = crypto.createHash('sha1').update(data).digest('hex');
    if (byHash.has(hash)) return byHash.get(hash);
    const id = `img${String(assets.size + 1).padStart(3, '0')}`;
    assets.set(id, { id, ext, mime: mime || IMG_MIME[ext] || 'application/octet-stream', data, hash });
    byHash.set(hash, id);
    return id;
  };

  const chapters = [];
  const loose = []; // изображения, положенные рядом (кандидаты в обложку)

  const docs = [];
  for (const img of files) {
    const ext = extOf(img.name);
    if (!IMG_EXT.has(ext)) {
      docs.push(img);
      continue;
    }
    try {
      const id = addAsset(await img.read(), ext, IMG_MIME[ext]);
      loose.push({ assetId: id, name: img.name, path: img.relPath });
    } catch (e) {
      warnings.push(`Не удалось прочитать ${img.relPath}: ${e.message}`);
    } finally {
      img.read = img.stream = null;
    }
  }

  function appendChapter(file, rawParas, section, issues, encoding, sourceOrder) {
    const source = sourceOrder === undefined ? exportSequence(file, section)
      : { sourceGroup: file.relPath, sourceOrder };
    const { blocks, droppedTitle, headingFromText } = buildBlocks(rawParas, section);
    if (droppedTitle) issues.push('Заголовок документа перенесён в название раздела');
    if (headingFromText) {
      if (section.number !== null && headingFromText.number !== null && section.number !== headingFromText.number) {
        issues.push(section.technicalIndex
          ? `Номер главы в документе (${headingFromText.number}); для сборки выбран индекс файла (${source.sourceIndex})`
          : `Номер в имени файла (${section.number}) отличается от заголовка (${headingFromText.number}); выбран номер из документа`);
      }
      const genericGalleryHeading = section.kind === KIND.COVER_GALLERY &&
        headingFromText.number === 0 && !headingFromText.title;
      if (!genericGalleryHeading) {
        if (headingFromText.title || section.number === null) section.title = headingFromText.title;
        section.number = headingFromText.number;
        if (!section.fixedKind) section.kind = headingFromText.kind;
      }
    }
    if (source.sourceIndex !== undefined && section.kind === KIND.CHAPTER) section.number = source.sourceIndex;
    if (sourceOrder !== undefined && !blocks.length) return;
    const imageOnlyGallery = section.kind === KIND.CHAPTER && (section.number === null || section.number === 0) &&
      blocks.some(b => b.type === 'image') && blocks.every(b => b.type === 'image' || b.type === 'sep');
    const kind = imageOnlyGallery ? KIND.COVER_GALLERY : section.kind;
    if (!blocks.length) issues.push('Файл пустой — нет ни текста, ни иллюстраций');
    chapters.push(makeChapter({ id: `ch${chapters.length + 1}`, sourceFile: file.relPath,
      sourceName: sourceOrder === undefined ? file.name : `${file.name} — ${String(sourceOrder+1).padStart(4,'0')}. ${section.title || 'Раздел'}`,
      kind, number: imageOnlyGallery ? null : section.number, title: section.title, blocks, include: blocks.length > 0, issues, encoding,
      ...source,
    }));
  }
  const bookMetadata = [];
  let done = 0;
  for (const file of docs) {
    done += 1;
    onProgress({ done, total: docs.length, label: file.name });

    const ext = extOf(file.name);
    const section = fromFilename(file.name);
    const issues = [];
    let rawParas = [];
    let encoding = null;

    try {
      const buffer = ext === 'fb2' ? null : await file.read();
      if (buffer?.length === 0) {
        appendChapter(file, [], section, issues, encoding);
        continue;
      }
      if (BOOK_EXT.has(ext)) {
        const res = ext === 'fb2' ? await parseFb2Stream(file.stream(), addAsset)
          : ext === 'epub' ? await parseEpub(buffer, addAsset)
          : ext === 'pdf' ? await parsePdf(buffer, (page, pages) => onProgress({ done: done - 1 + page / pages, total: docs.length, label: `${file.name} — страница ${page} из ${pages}` }))
          : await parseKindle(buffer, addAsset);
        if (!res) {
          appendChapter(file, [], section, issues, encoding);
          continue;
        }
        const before = chapters.length;
        const inferred = ['fb2', 'epub'].includes(ext) ? inferNativeNumbers(res.sections) : new Map();
        for (let i=0;i<res.sections.length;i++) {
          const part = res.sections[i];
          const label = part.title || (res.sections.length===1 ? res.title : '') || 'Раздел '+(i+1);
          const fallbackLabel = ext === 'fb2' && (!part.nativeTitle || /^\d{1,4}$/.test(label));
          const heading = inferred.get(i) || (fallbackLabel ? null : parseHeading(label));
          const parsed = heading || { title: label, number: null, kind: KIND.CHAPTER };
          let raw = part.rawParas;
          const first = raw[0];
          if (part.headingParas) {
            const headings = new Set(part.headingParas);
            raw = raw.filter(para => !headings.has(para));
            parsed.preserveOpening = true;
          // Kindle still infers structural headings from the imported runs.
          } else if (!heading && /^Heading[12]$/.test(first?.style || '') &&
              runsText(first.runs || []).trim().replace(/\s+/g,' ') === label.trim().replace(/\s+/g,' ')) {
            const next = raw[1];
            if (/^Heading[12]$/.test(next?.style || '') && parseHeading(runsText(next.runs || []))) {
              // The next heading supplies a chapter number/title. Keep its
              // parent part label in the body while buildBlocks reads the child.
              raw = [next,{...first,style:'Heading3'},...raw.slice(2)];
            } else raw = raw.slice(1);
          }
          if (part.kind) { parsed.kind = part.kind; parsed.fixedKind = true; }
          appendChapter(file,raw,parsed,[...res.warnings],res.encoding,i);
        }
        if (chapters.length===before) throw new Error('В книге не найдено текста или иллюстраций');
        if (res.coverAssetId) loose.push({assetId:res.coverAssetId,name:'Обложка — '+file.name,path:file.relPath});
        bookMetadata.push({title:res.title || '',author:res.author || '',language:res.language || ''});
        continue;
      } else if (DOC_EXT.has(ext)) {
        const res = await parseDocx(buffer, addAsset);
        rawParas = res.rawParas;
        issues.push(...res.warnings);
      } else {
        const res = parseTxt(buffer);
        rawParas = res.rawParas;
        encoding = res.encoding;
        issues.push(...res.warnings);
      }
      appendChapter(file, rawParas, section, issues, encoding);
    } catch (e) {
      chapters.push(
        makeChapter({
          id: `ch${chapters.length + 1}`,
          sourceFile: file.relPath,
          sourceName: file.name,
          kind: section.kind,
          number: section.number,
          title: section.title,
          blocks: [],
          include: false,
          issues: [`Файл не разобран: ${e.message}`],
          ...exportSequence(file, section),
        }),
      );
    } finally {
      file.read = file.stream = null;
    }
  }

  sortChapters(chapters);
  return { chapters, assets, loose, warnings, ...(bookMetadata.length===1 ? bookMetadata[0] : {}) };
}

/** Порядок чтения: тип раздела → номер → имя файла. */
function sortChapters(chapters, { preserveEbookOrder = true } = {}) {
  // A complete ebook is one sorting unit; its native section order is retained.
  const groups = new Map(), units = [];
  for (const ch of chapters) {
    if (preserveEbookOrder && ch.sourceGroup) {
      if (!groups.has(ch.sourceGroup)) { const unit=[]; groups.set(ch.sourceGroup,unit); units.push(unit); }
      groups.get(ch.sourceGroup).push(ch);
    } else units.push([ch]);
  }
  for (const unit of groups.values()) unit.sort((a,b)=>a.sourceOrder-b.sourceOrder);
  units.sort(([a], [b]) => {
    const ka = KIND_ORDER[a.kind] ?? 2;
    const kb = KIND_ORDER[b.kind] ?? 2;
    if (ka !== kb) return ka - kb;
    if (a.number !== null && b.number !== null && a.number !== b.number) return a.number - b.number;
    if (a.number !== null && b.number === null) return -1;
    if (a.number === null && b.number !== null) return 1;
    return naturalCompare(a.sourceName, b.sourceName);
  });
  chapters.splice(0,chapters.length,...units.flat());
  return chapters;
}

module.exports = { importSources, sortChapters, naturalCompare };
