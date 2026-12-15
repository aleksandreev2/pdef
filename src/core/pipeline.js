'use strict';

const path = require('path');
const fs = require('fs/promises');
const os = require('os');

const { importSources, sortChapters } = require('./import');
const { auditChapters, refreshAuditSelection, auditWarnings } = require('./audit');
const { computeStats } = require('./stats');
const { clampStyle } = require('./style');
const { resolveFonts } = require('./fonts');
const { makeBook, chapterLabel, KIND } = require('./model');
const { buildPdf } = require('./pdf/build');
const { buildEpub } = require('./epub/build');
const { checkPdf } = require('./qa/pdf');
const { checkEpub } = require('./qa/epub');
const { buildFb2 } = require('./export/fb2');
const { buildTxt } = require('./export/text');
const { findConverter, buildKindle } = require('./export/kindle');
const { checkExport } = require('./qa/exports');
const { illustrationOptions, prepareIllustrations } = require('./illustrations');

/**
 * Один разобранный исходник — два формата (п.0 спецификации).
 * Состояние книги живёт в main-процессе; в интерфейс уходят только
 * сериализуемые сводки.
 */

/* ───────────────────────────── состояние сессии ───────────────────────────── */

const session = {
  book: null,
  loose: [],
  warnings: [],
  fontWarnings: [],
};
const coverThumbnails = new Map();

/* ───────────────────────────────── анализ ───────────────────────────────── */

/**
 * Разбор исходников, аудит и статистика — один проход.
 * @param {string[]} paths
 * @param {(p:object)=>void} onProgress
 */
async function analyze(paths, onProgress = () => {}) {
  onProgress({ phase: 'import', label: 'Чтение исходников' });

  const { chapters, assets, loose, warnings, title, author, language } = await importSources(paths, {
    onProgress: ({ done, total, label }) =>
      onProgress({ phase: 'import', label: `Разбор: ${label}`, done, total }),
  });

  onProgress({ phase: 'audit', label: 'Аудит глав' });
  const audit = auditChapters(chapters);

  onProgress({ phase: 'stats', label: 'Подсчёт статистики' });
  const stats = computeStats(chapters);

  const book = makeBook();
  if (title) book.title = title;
  if (author) book.author = author;
  if (/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(language || '')) book.language = language;
  book.chapters = chapters;
  book.assets = assets;
  book.audit = audit;
  book.stats = stats;

  const covers = new Map();
  function addCover(assetId, details) {
    if (!covers.has(assetId)) covers.set(assetId, { assetId, hash: assets.get(assetId).hash, ...details });
  }
  for (const { assetId, name, path: sourcePath } of loose) {
    addCover(assetId, { name, sourcePath, paths: [] });
    covers.get(assetId).paths.push(sourcePath);
  }
  let galleryCover;
  for (const chapter of chapters) {
    let number = 0;
    for (const block of chapter.blocks) {
      if (block.type !== 'image' || !assets.has(block.assetId)) continue;
      number += 1;
      if (chapter.kind === KIND.COVER_GALLERY) galleryCover ??= block.assetId;
      const caption = block.alt?.trim();
      addCover(block.assetId, {
        name: `Иллюстрация ${number}${caption ? ` · ${caption}` : ''}`,
        source: chapterLabel(chapter),
        sourcePath: chapter.sourceFile,
        chapterId: chapter.id,
      });
    }
  }
  const defaultCover = galleryCover ?? loose[0]?.assetId;
  if (defaultCover) book.cover = { assetId: defaultCover };

  session.book = book;
  session.loose = loose;
  session.warnings = warnings;
  coverThumbnails.clear();

  return {
    summary: summarize(book),
    suggestedTitle: title || '',
    audit,
    stats,
    warnings,
    sourceWarnings: auditWarnings(audit),
    coverCandidates: [...covers.values()],
    cover: book.cover,
    fonts: resolveFonts({}).warnings,
  };
}

/** Сериализуемая сводка по главам — без самих блоков. */
function summarize(book, includeAssets = true) {
  return {
    chapters: book.chapters.map((ch) => ({
      id: ch.id,
      sourceKey: JSON.stringify([ch.sourceFile, ch.sourceIndex === undefined ? ch.sourceOrder ?? null : null]),
      kind: ch.kind,
      number: ch.number,
      title: ch.title,
      label: chapterLabel(ch),
      sourceName: ch.sourceName,
      sourcePath: ch.sourceFile,
      include: ch.include,
      issues: ch.issues,
      encoding: ch.encoding,
      words: ch.words,
      images: ch.images,
      systemBlocks: ch.systemBlocks,
      blocks: ch.blocks.length,
    })),
    ...(includeAssets ? { assets: [...book.assets.values()].map((a) => ({ id: a.id, ext: a.ext, bytes: a.data.length })) } : {}),
  };
}

/** Применение правок из интерфейса: порядок, включение, номера и названия. */
function applyEdits(edits = {}) {
  if (!session.book) throw new Error('Сначала выполните разбор исходников');
  const book = session.book;

  const hasChapterEdits = Array.isArray(edits.chapters) && edits.chapters.length > 0;
  if (hasChapterEdits) {
    const byId = new Map(book.chapters.map((c) => [c.id, c]));
    for (const patch of edits.chapters) {
      const ch = byId.get(patch.id);
      if (!ch) continue;
      if (typeof patch.include === 'boolean') ch.include = patch.include && ch.blocks.length > 0;
      if (typeof patch.title === 'string') ch.title = patch.title.trim();
      if (Object.values(KIND).includes(patch.kind) && patch.kind !== ch.kind) {
        ch.kind = patch.kind;
        if (ch.kind !== KIND.CHAPTER) ch.number = null;
      }
      if (ch.kind === KIND.CHAPTER && (patch.number === null ||
          (Number.isInteger(patch.number) && patch.number >= 0 && patch.number <= 9999))) {
        ch.number = patch.number;
      }
    }
  }
  if (Array.isArray(edits.order) && edits.order.length) {
    const pos = new Map(edits.order.map((id, i) => [id, i]));
    book.chapters.sort((a, b) => (pos.get(a.id) ?? 1e9) - (pos.get(b.id) ?? 1e9));
  } else if (hasChapterEdits || edits.sortByNumber === true) {
    sortChapters(book.chapters, { preserveEbookOrder: edits.sortByNumber !== true });
  }

  if (edits.cover !== undefined) {
    book.cover = edits.cover ? { assetId: edits.cover } : null;
  }

  // Статистика пересчитывается, потому что состав глав изменился.
  book.stats = computeStats(book.chapters);
  book.audit = refreshAuditSelection(book.audit, book.chapters);
  return { summary: summarize(book, edits.compact !== true), stats: book.stats, audit: book.audit, sourceWarnings: auditWarnings(book.audit) };
}

/* ───────────────────────────── имена файлов ───────────────────────────── */

function sanitizeName(s) {
  const name = String(s)
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\s+/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^_+|_+$/g, '');
  return Array.from(name).slice(0, 120).join('');
}

/** Безопасное имя папки; пробелы в названии новеллы сохраняются. */
function novelFolderName(title) {
  let name = String(title || 'Книга')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '') || 'Книга';
  name = Array.from(name).slice(0, 100).join('').replace(/[.\s]+$/g, '') || 'Книга';
  name = name.replace(/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?=\.|$)/i, '$1_');
  return name;
}

/** `[Название_книги]_главы_[первая]-[последняя]` (п.12 спецификации). */
function outputBaseName(book) {
  const base = sanitizeName(book.title || 'Книга');
  const nums = book.chapters
    .filter((c) => c.include && c.kind === KIND.CHAPTER && c.number !== null)
    .map((c) => c.number)
    .sort((a, b) => a - b);
  if (!nums.length) return `${base}_полное_издание`;
  const width = Math.max(3, String(nums[nums.length - 1]).length);
  const first = String(nums[0]).padStart(width, '0');
  const last = String(nums[nums.length - 1]).padStart(width, '0');
  return `${base}_главы_${first}-${last}`;
}

/* ───────────────────────────────── сборка ───────────────────────────────── */

/**
 * @param {object} opts
 * @param {object} opts.meta   { title, team, teamUrl, subtitle }
 * @param {object} opts.style
 * @param {string} opts.outDir
 * @param {{pdf?:boolean, epub?:boolean, fb2?:boolean, mobi?:boolean, azw3?:boolean, txt?:boolean}} opts.formats
 */
async function build(opts, onProgress = () => {}) {
  if (!session.book) throw new Error('Сначала выполните разбор исходников');
  const options = illustrationOptions(opts.illustrations);
  const source = session.book;
  Object.assign(source, {
    title: opts.meta.title || source.title || 'Книга',
    subtitle: opts.meta.subtitle || 'Полное издание',
    team: opts.meta.team || source.team,
    teamUrl: opts.meta.teamUrl || source.teamUrl,
    language: opts.meta.language || source.language || 'ru',
  });
  const formats = { pdf: true, epub: true, fb2: false, mobi: false, azw3: false, txt: false, ...opts.formats };
  const count = Object.values(formats).filter(Boolean).length;
  if (!count) throw new Error('Выберите хотя бы один формат для сохранения');
  const outDir = count > 1 || options.version === 'both' ? path.join(opts.outDir, novelFolderName(source.title)) : opts.outDir;
  const versions = [];
  for (const version of options.version === 'both' ? ['with', 'without'] : [options.version]) {
    const prepared = await prepareIllustrations(source, { ...options, version }, onProgress);
    const report = await buildVersion(opts, onProgress, prepared.book, outDir, version);
    report.illustrations = prepared.report;
    versions.push(report);
  }
  // Keep the existing single-report API and primary PDF preview working.
  return versions.length === 1 ? versions[0] : { ...versions[0], versions };
}

async function buildVersion(opts, onProgress, book, outDir, version) {
  const formats={pdf:true,epub:true,fb2:false,mobi:false,azw3:false,txt:false,...opts.formats};
  const selected=['pdf','epub','fb2','mobi','azw3','txt'].filter(k=>formats[k]);
  if(!selected.length) throw new Error('Выберите хотя бы один формат для сохранения');
  const needKindle=formats.mobi || formats.azw3;
  const converter=needKindle ? await findConverter() : null;
  if(needKindle && !converter) throw new Error('Для экспорта MOBI и AZW3 нужен Calibre. Установите его с calibre-ebook.com.');

  Object.assign(book, {
    title: opts.meta.title || book.title || 'Книга',
    subtitle: opts.meta.subtitle || 'Полное издание',
    team: opts.meta.team || book.team,
    teamUrl: opts.meta.teamUrl || book.teamUrl,
    language: opts.meta.language || book.language || 'ru',
  });

  const style = clampStyle(opts.style);
  const fonts = resolveFonts(style);
  const { serif, sans, warnings: fontWarnings } = fonts;
  if (formats.pdf && (!serif || !sans)) {
    throw new Error('Не найдены шрифты для сборки PDF. Положите PTSerif-Regular.ttf и PTSans-Regular.ttf в assets/fonts');
  }
  session.fontWarnings = fontWarnings;

  book.stats = computeStats(book.chapters);
  const active = book.chapters.filter((c) => c.include && c.blocks.length);
  if (!active.length) throw new Error('Нет ни одной главы для сборки');

  await fs.mkdir(outDir, { recursive: true });
  const base = outputBaseName(book) + (version === 'without' ? '_без_иллюстраций' : '');
  const fb2Compatibility = opts.fb2Compatibility === true;
  const exportPath = format => {
    const suffix = format === 'fb2' && fb2Compatibility ? '_для_старых_читалок' : '';
    return path.join(outDir, `${base}${suffix}.${format}`);
  };
  const pdfPath = exportPath('pdf');
  const epubPath = exportPath('epub');

  const wantPdf = formats.pdf;
  const wantEpub = formats.epub;
  let temp=null, tempParent=null;
  async function makeKindleSourcePath() {
    tempParent=await fs.realpath(os.tmpdir());
    temp=await fs.mkdtemp(path.join(tempParent,'pdfmaker-export-'));
    return path.join(temp,'source.epub');
  }
  try {
    let kindleEpubPath=needKindle && !wantEpub ? await makeKindleSourcePath() : epubPath;

    // Независимые операции выполняются параллельно (п.10 спецификации).
    const tasks = [];
    tasks.push(
      wantPdf
        ? buildPdf({ book, style, fonts, outPath: pdfPath, onProgress })
        : Promise.resolve(null),
    );
    tasks.push(wantEpub || needKindle ? buildEpub({ book, style, fonts: wantEpub ? fonts : undefined, outPath: kindleEpubPath, onProgress }) : Promise.resolve(null));
    tasks.push(formats.fb2 ? buildFb2({book,style,fonts,compatibility:fb2Compatibility,outPath:exportPath('fb2'),onProgress}) : Promise.resolve(null));
    tasks.push(formats.txt ? buildTxt({book,outPath:exportPath('txt'),onProgress}) : Promise.resolve(null));

    const settled=await Promise.allSettled(tasks);
    const failure=settled.find(r=>r.status==='rejected');if(failure) throw failure.reason;
    const [pdfResult, epubResult, fb2Result, txtResult] = settled.map(r=>r.value);
    const extraResults={fb2:fb2Result,txt:txtResult};
    // Legacy MOBI conversion discards image alt text. Keep Unicode in the Kindle source.
    if (needKindle && wantEpub && epubResult.glyphImages) {
      kindleEpubPath=await makeKindleSourcePath();
      await buildEpub({ book, style, outPath: kindleEpubPath, onProgress });
    }
    // Convert serially so long novels do not double Calibre's memory use.
    for(const format of ['mobi','azw3']) if(formats[format]) extraResults[format]=await buildKindle({book,format,epubPath:kindleEpubPath,outPath:exportPath(format),converter,onProgress});

    /* ── QA: по одному проходу на формат, параллельно ── */
    onProgress({ phase: 'qa', label: 'Проверка готовых файлов' });
    const expected = {
      sections: active.length,
      tocPages: pdfResult ? pdfResult.tocPages : 0,
      tocFirstPage: pdfResult ? pdfResult.tocFirstPage : 3,
      chapterPages: pdfResult ? pdfResult.chapterPages : {},
      firstContentPage: pdfResult ? pdfResult.firstContentPage : 1,
      imagePages: pdfResult?.imagePages,
    };

    const [pdfQa, epubQa] = await Promise.all([
      pdfResult ? checkPdf(pdfPath, { book, expected }) : Promise.resolve(null),
      wantEpub && epubResult ? checkEpub(epubPath, { book, expected }) : Promise.resolve(null),
    ]);
    const extraQa={};
    await Promise.all(Object.entries(extraResults).filter(([,r])=>r).map(async([format])=>{
      extraQa[format]=await checkExport(exportPath(format),{book,format,fb2Compatibility});
    }));

    const report = {
      title: book.title,
      base,
      outDir,
      pdf: pdfResult && {
        path: pdfPath,
        pages: pdfResult.pages,
        tocPages: pdfResult.tocPages,
        size: pdfResult.size,
        bookmarks: pdfResult.bookmarks,
        warnings: pdfResult.warnings,
      },
      epub: wantEpub && epubResult ? {
        path: epubPath,
        size: epubResult.size,
        documents: epubResult.documents,
        images: epubResult.images,
        warnings: epubResult.warnings,
      } : null,
      ...Object.fromEntries(['fb2','mobi','azw3','txt'].map(format=>[format,extraResults[format] ? {path:exportPath(format),...extraResults[format]} : null])),
      stats: book.stats,
      audit: book.audit,
      sourceWarnings: auditWarnings(book.audit),
      style: {
        genre: style.genre,
        genreName: style.name,
        serif: serif?.name || 'авто',
        sans: sans?.name || 'авто',
        bodySize: style.bodySize,
        lineHeight: style.lineHeight,
        accent: style.accent,
        signature: style.signature,
        pageFormat: `${style.pageWidthMm} × ${style.pageHeightMm} мм`,
      },
      fontWarnings,
      qa: { pdf: pdfQa, epub: epubQa, ...extraQa },
    };

    return report;
  } finally {
    if(temp) {
      const real=await fs.realpath(temp);
      if(path.dirname(real).toLowerCase()===tempParent.toLowerCase() && path.basename(real).startsWith('pdfmaker-export-')) await fs.rm(real,{recursive:true,force:true,maxRetries:3});
    }
  }
}

/** Данные ресурса как data URL — для предпросмотра обложки в интерфейсе. */
function assetDataUrl(assetId) {
  if (!session.book) return null;
  const asset = session.book.assets.get(assetId);
  if (!asset) return null;
  return `data:${asset.mime};base64,${asset.data.toString('base64')}`;
}

async function addCoverFile(filePath) {
  if (typeof filePath !== 'string' || !/\.(?:jpe?g|png|gif|webp|bmp)$/i.test(filePath) || !(await fs.stat(filePath)).isFile()) {
    throw new Error('Выберите файл изображения для обложки');
  }
  const imported = await importSources([filePath]);
  const picture = imported.loose[0];
  if (!picture) throw new Error(imported.warnings[0] || 'Не удалось прочитать обложку');
  const incoming = imported.assets.get(picture.assetId);
  const book = session.book ||= { ...makeBook(), audit: auditChapters([]), stats: computeStats([]) };
  let asset = [...book.assets.values()].find(item => item.hash === incoming.hash);
  if (!asset) {
    let n = book.assets.size + 1;
    let id;
    do { id = `img${String(n++).padStart(3, '0')}`; } while (book.assets.has(id));
    asset = { ...incoming, id };
    book.assets.set(id, asset);
  }
  if (!session.loose.some(item => item.path === picture.path)) session.loose.push({ ...picture, assetId: asset.id });
  return { assetId: asset.id, hash: asset.hash, name: picture.name, sourcePath: picture.path, paths: [picture.path] };
}

async function assetThumbnail(assetId) {
  const asset = session.book?.assets.get(assetId);
  if (!asset) return null;
  if (!coverThumbnails.has(asset)) {
    if (coverThumbnails.size >= 16) coverThumbnails.delete(coverThumbnails.keys().next().value);
    coverThumbnails.set(asset, (async () => {
      const { createCanvas } = require('@napi-rs/canvas');
      const { loadImageBuffer } = require('./image-decode');
      const image = await loadImageBuffer(asset.data);
      if (!image.width || !image.height) return null;
      const scale = Math.min(1, 256 / Math.max(image.width, image.height));
      const canvas = createCanvas(Math.max(1, Math.round(image.width * scale)), Math.max(1, Math.round(image.height * scale)));
      canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
      return `data:image/png;base64,${(await canvas.encode('png')).toString('base64')}`;
    })().catch(() => null));
  }
  return coverThumbnails.get(asset);
}

function getSession() {
  return session;
}

function clearBook() {
  Object.assign(session, { book: null, loose: [], warnings: [], fontWarnings: [] });
  coverThumbnails.clear();
}

module.exports = { analyze, applyEdits, build, assetDataUrl, addCoverFile, assetThumbnail, getSession, clearBook, outputBaseName, sanitizeName };
