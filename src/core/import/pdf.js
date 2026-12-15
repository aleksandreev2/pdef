'use strict';
const { pathToFileURL } = require('node:url');
const { parseHeading } = require('../parse/titles');

const SERVICE = /^(?:титульная страница|титул|обложка|иллюстрации|оглавление|содержание|о переводе|о документе|выходные данные|title page|cover|contents|table of contents|copyright|about)(?:\s|$)/iu;
const key = s => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
let pdfjsPromise;
function loadPdfjs() {
  return pdfjsPromise ||= import(pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href).then(pdfjs => {
    pdfjs.GlobalWorkerOptions.workerSrc ||= pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs')).href;
    return pdfjs;
  });
}

function pageLines(content, height) {
  const lines = [];
  const items = content.items.filter(i => i.str?.trim()).sort((a, b) => b.transform[5] - a.transform[5] || a.transform[4] - b.transform[4]);
  for (const item of items) {
    const x = item.transform[4], y = item.transform[5], h = Math.abs(item.height || item.transform[3]) || 12;
    let line = lines.at(-1);
    if (!line || Math.abs(line.y - y) > Math.min(line.h, h) * 0.3) {
      line = { text: '', x, y, h, right: x, height };
      lines.push(line);
    }
    if (line.text && x - line.right > h * 0.12 && !/\s$/.test(line.text)) line.text += ' ';
    line.text += item.str;
    line.right = x + item.width;
    line.h = Math.max(line.h, h);
  }
  return lines.map(line => ({ ...line, text: line.text.trim().replace(/\s+/g, ' ') }));
}

// SVG-to-PDF keeps a clipping viewport around each ornament. PDFMaker's
// scene viewport is 1000:160; openers (1000:280) and folios (1000:100)
// are distinct. Keep the semantic break even when it ends a page.
function sceneLines(operators, OPS, width, height, textLines) {
  let matrix = [1, 0, 0, 1, 0, 0];
  const stack = [];
  const result = [];
  const point = (x, y) => [matrix[0] * x + matrix[2] * y + matrix[4], matrix[1] * x + matrix[3] * y + matrix[5]];
  for (let i = 0; i < operators.fnArray.length; i++) {
    const op = operators.fnArray[i], args = operators.argsArray[i];
    if (op === OPS.save) stack.push([...matrix]);
    else if (op === OPS.restore) matrix = stack.pop() || [1, 0, 0, 1, 0, 0];
    else if (op === OPS.transform) {
      const [a, b, c, d, e, f] = matrix;
      const [g, h, j, k, l, m] = args;
      matrix = [a*g+c*h, b*g+d*h, a*j+c*k, b*j+d*k, a*l+c*m+e, b*l+d*m+f];
    } else if (op === OPS.constructPath && operators.fnArray[i + 1] === OPS.clip) {
      const box = args[2];
      if (!box || box.length !== 4) continue;
      const [x1, y1] = point(box[0], box[1]), [x2, y2] = point(box[2], box[3]);
      const w = Math.abs(x2-x1), h = Math.abs(y2-y1), x = (x1+x2)/2, y = (y1+y2)/2;
      if (w < width * 0.3 || Math.abs(h/w - 0.16) > 0.002 || Math.abs(x-width/2) > width * 0.08 ||
          y < height * 0.07 || y > height * 0.94 || textLines.some(line => Math.abs(line.y-y) < h/2)) continue;
      if (!result.some(line => Math.abs(line.y-y) < 2)) result.push({ text: '* * *', x: Math.min(x1,x2), right: Math.max(x1,x2), y, h: 12, height, separator: true });
    }
  }
  return result;
}

function removeHeading(lines, label) {
  const parsed = parseHeading(label);
  const expected = key(parsed?.title || label);
  let start = 0;
  if (parsed?.number != null && /^(?:глава|chapter|гл\.?|ch\.?)\s*№?\s*\d+[.\s]*$/iu.test(lines[0]?.text || '') &&
      parseHeading(lines[0].text)?.number === parsed.number) start = 1;
  if (!expected) return lines.slice(start);
  let title = '';
  for (let i = start; i < Math.min(start + 8, lines.length); i++) {
    title += key(lines[i].text);
    if (title === expected || key(lines.slice(start, i + 1).map(l => l.text).join(' ')) === key(label)) return lines.slice(i + 1);
    // A printed full heading may contain a number absent from the title key.
    if (key(lines[i].text) === key(label)) return lines.slice(i + 1);
    if (!expected.startsWith(title)) break;
  }
  return lines.slice(start);
}

function paragraphs(lines) {
  const out = [];
  let current = '';
  let previous;
  const left = lines.length ? Math.min(...lines.map(l => l.x)) : 0;
  const right = lines.length ? Math.max(...lines.map(l => l.right)) : 0;
  const sizes = lines.map(l => l.h).sort((a, b) => a - b);
  const bodySize = sizes[Math.floor(sizes.length / 2)] || 12;
  const flush = () => { if (current) out.push({ runs: [{ text: current }] }); current = ''; };
  for (const line of lines) {
    if (line.separator || /^(?:\*\s*){3,}$/.test(line.text)) {
      flush(); out.push({ runs: [{ text: '* * *' }] }); previous = undefined; continue;
    }
    const samePage = previous?.page === line.page;
    const gap = samePage ? previous.y - line.y : 0;
    const dialogue = /^[—–]\s|^\[|^【/u.test(line.text);
    const indent = line.h >= bodySize * 0.98 && line.x - left > line.h * 0.65;
    const shortEnd = previous && previous.right < right - bodySize * 2 && /[.!?…»]$/.test(current) && !/^[\p{Ll}]/u.test(line.text);
    const newPara = current && (dialogue || /[\]】]$/.test(current) || indent || shortEnd || (samePage && gap > Math.max(previous.h, line.h) * 1.8));
    if (newPara) flush();
    if (current && /[\p{L}][\-\u00ad]$/u.test(current) && /^[\p{Ll}]/u.test(line.text)) current = current.slice(0, -1) + line.text;
    else current += (current ? ' ' : '') + line.text;
    previous = line;
  }
  flush();
  return out;
}

async function parsePdf(buffer, onProgress = () => {}) {
  const pdfjs = await loadPdfjs();
  let doc;
  try {
    doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), useSystemFonts: false, isEvalSupported: false, disableFontFace: true }).promise;
  } catch (error) {
    throw new Error(error.name === 'PasswordException' ? 'PDF защищён паролем. Сохраните незашифрованную копию.' : 'Не удалось открыть PDF: ' + error.message);
  }
  try {
    const metadata = (await doc.getMetadata()).info || {};
    const entries = [];
    async function bookmarks(nodes) {
      for (const node of nodes || []) {
        let dest = typeof node.dest === 'string' ? await doc.getDestination(node.dest) : node.dest;
        if (dest?.[0] != null) {
          const page = typeof dest[0] === 'number' ? dest[0] + 1 : await doc.getPageIndex(dest[0]) + 1;
          const y = dest[1]?.name === 'XYZ' && Number.isFinite(dest[3]) ? dest[3]
            : dest[1]?.name === 'FitH' && Number.isFinite(dest[2]) ? dest[2] : Infinity;
          entries.push({ page, y, title: node.title, service: SERVICE.test(node.title) });
        }
        await bookmarks(node.items);
      }
    }
    await bookmarks(await doc.getOutline());
    entries.sort((a, b) => a.page - b.page || (a.y === b.y ? 0 : b.y - a.y));
    // A parent bookmark targeting its first child must not create a duplicate chapter.
    const boundaries = entries.filter((e, i) => !entries.slice(i + 1).some(other => other.page === e.page && other.y === e.y));
    const hasOutline = boundaries.some(e => !e.service);
    const start = hasOutline ? boundaries.find(e => !e.service).page : 1;
    const repeated = new Map();
    const sampleCount = Math.min(12, doc.numPages - start + 1);
    const readPage = async n => {
      const page = await doc.getPage(n);
      try {
        const height = page.view[3] - page.view[1];
        const lines = pageLines(await page.getTextContent(), height);
        const scenes = sceneLines(await page.getOperatorList(), pdfjs.OPS, page.view[2] - page.view[0], height, lines);
        return [...lines, ...scenes].sort((a,b) => b.y-a.y).map(line => ({ ...line, page: n }));
      }
      finally { page.cleanup(); }
    };
    for (let n = start; n < start + sampleCount; n++) {
      const seen = new Set((await readPage(n)).filter(l => l.y < l.height * 0.07 || l.y > l.height * 0.94).map(l => key(l.text)));
      for (const text of seen) repeated.set(text, (repeated.get(text) || 0) + 1);
    }
    const clean = lines => lines.filter(l => {
      const edge = l.y < l.height * 0.07 || l.y > l.height * 0.94;
      return !(edge && (/^[\s—–-]*\d+[\s—–-]*$/.test(l.text) || key(l.text) === key(metadata.Title || '') ||
        repeated.get(key(l.text)) >= Math.max(3, sampleCount * 0.6)));
    });
    const sections = [];
    let current;
    let lines = [];
    const flush = () => {
      if (current && !current.service) {
        const rawParas = paragraphs(removeHeading(lines, current.title));
        if (rawParas.length) sections.push({ title: current.title, rawParas, headingParas: [], nativeTitle: true });
      }
      lines = [];
    };
    let boundary = 0;
    if (hasOutline) while (boundary < boundaries.length && boundaries[boundary].page < start) boundary++;
    for (let n = start; n <= doc.numPages; n++) {
      if (n === start || n % 20 === 0 || n === doc.numPages) onProgress(n, doc.numPages);
      const page = clean(await readPage(n));
      if (hasOutline) {
        for (const line of page) {
          while (boundary < boundaries.length && (boundaries[boundary].page < n ||
              (boundaries[boundary].page === n && line.y <= boundaries[boundary].y + 2))) {
            flush(); current = boundaries[boundary++];
          }
          if (current) lines.push(line);
        }
      } else {
        for (let i = 0; i < page.length; i++) {
          const line = page[i];
          // Contents entries have trailing page numbers/dot leaders; they are never boundaries.
          const explicit = /^(?:глава|chapter|гл\.?|ch\.?)\s*№?\s*\d+(?:\s*[.:—–-]\s*.*)?$/iu.test(line.text);
          const special = /^(?:пролог|эпилог|prologue|epilogue)(?:\s*[.:—–-]\s*.*)?$/iu.test(line.text);
          if ((explicit || special) && !/\.{2,}|…\s*\d+$/.test(line.text)) {
            flush();
            let label = line.text;
            const next = page[i + 1];
            if (parseHeading(label)?.title === '' && next && next.h > line.h * 1.25) {
              const title = [];
              const titleSize = next.h;
              while (page[i + 1] && Math.abs(page[i + 1].h - titleSize) < 1) title.push(page[++i].text);
              label += '. ' + title.join(' ');
            }
            current = { title: label };
          } else if (current) lines.push(line);
        }
      }
    }
    flush();
    if (!sections.length) throw new Error('В PDF не найдены главы с текстом. Для сканов нужно распознавание OCR; для текстового PDF добавьте закладки или явные заголовки глав.');
    return { sections, title: metadata.Title || '', author: metadata.Author || '', language: '', encoding: 'unicode',
      warnings: ['PDF: извлечён текст; абзацы и переносы восстановлены по расположению строк. Проверьте результат. Иллюстрации PDF не импортируются.'] };
  } finally { await doc.destroy(); }
}
module.exports = { parsePdf };
