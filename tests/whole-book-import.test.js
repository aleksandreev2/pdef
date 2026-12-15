'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const JSZip = require('jszip');
const PDFDocument = require('pdfkit');
const { importSources } = require('../src/core/import');
const { blockText } = require('../src/core/model');

async function fixture(t, name, data) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'pdfmaker-whole-book-'));
  t.after(async () => {
    assert.equal(path.dirname(folder), os.tmpdir());
    assert.ok(path.basename(folder).startsWith('pdfmaker-whole-book-'));
    await fs.rm(folder, { recursive: true, force: true });
  });
  const file = path.join(folder, name);
  await fs.writeFile(file, data);
  return file;
}
async function epub({ broken = false, encrypted = false, combined = false } = {}) {
  const zip = new JSZip();
  zip.file('META-INF/container.xml', '<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>');
  zip.file('OPS/book.opf', `<package><metadata><dc:title xmlns:dc="dc">Книга</dc:title><dc:creator xmlns:dc="dc">Автор</dc:creator><dc:language xmlns:dc="dc">ru</dc:language></metadata><manifest><item id="title" href="title.xhtml" media-type="application/xhtml+xml"/><item id="about" href="about.xhtml" media-type="application/xhtml+xml"/><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="two" href="z.xhtml" media-type="application/xhtml+xml"/><item id="one" href="a.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="title"/><itemref idref="nav"/><itemref idref="about"/><itemref idref="two"/>${combined ? '' : '<itemref idref="one"/>'}</spine></package>`);
  zip.file('OPS/title.xhtml', '<body><section epub:type="titlepage"><h1>Книга</h1><p>Служебный титул</p></section></body>');
  zip.file('OPS/about.xhtml', '<body><section class="about"><h1>Дом Некроманта</h1><p>Перевод выполнен командой.</p></section></body>');
  zip.file('OPS/nav.xhtml', '<body><nav><h1>Оглавление</h1><a href="z.xhtml">Глава 2</a></nav></body>');
  const second = '<h1><span>ГЛАВА 2</span><span>Дорога</span><span aria-hidden="true">Мусор</span></h1><p>Вторая <em>глава</em>.</p><p class="scene"><svg aria-hidden="true"><text>Орнамент</text></svg></p><p>[Энергия: 42]</p><p>Глава 3 уже осталась позади.</p>';
  const first = '<h1>Глава 1. Начало</h1><p>Первая глава.</p>';
  if (!broken) zip.file('OPS/z.xhtml', '<body>' + second + (combined ? first : '') + '</body>');
  zip.file('OPS/a.xhtml', '<body>' + first + '</body>');
  if (encrypted) zip.file('META-INF/encryption.xml', '<encryption><EncryptedData><CipherData><CipherReference URI="OPS/z.xhtml"/></CipherData></EncryptedData></encryption>');
  return zip.generateAsync({ type: 'nodebuffer' });
}

for (const combined of [false, true]) test(`EPUB imports only content, in spine order, with clean split headings (${combined})`, async t => {
  const book = await importSources([await fixture(t, 'book.epub', await epub({ combined }))]);
  assert.deepEqual(book.chapters.map(c => [c.number, c.title, c.include]), [[2, 'Дорога', true], [1, 'Начало', true]]);
  assert.deepEqual(book.chapters[0].blocks.map(blockText), ['Вторая глава.', '* * *', '[Энергия: 42]', 'Глава 3 уже осталась позади.']);
  assert.ok(book.chapters[0].blocks[0].runs.some(r => r.i && r.text === 'глава'));
  assert.equal(book.title, 'Книга');
  assert.equal(book.author, 'Автор');
  assert.equal(book.language, 'ru');
});
test('EPUB reports missing spine content and encrypted books without hiding other inputs', async t => {
  for (const options of [{ broken: true }, { encrypted: true }]) {
    const bad = await fixture(t, 'bad.epub', await epub(options));
    const good = await fixture(t, '003.txt', 'Глава 3. Текст\n\nСохраняем текст.');
    const book = await importSources([bad, good]);
    assert.equal(book.chapters.length, 2);
    assert.equal(book.chapters.filter(c => c.include).length, 1);
    assert.match(book.chapters.find(c => !c.include).issues.join(' '), /EPUB|DRM/);
  }
});
test('ZIP also accepts whole EPUB and PDF books', async t => {
  const zip = new JSZip();
  zip.file('book.epub', await epub());
  zip.file('book.pdf', await pdfFixture(true));
  const book = await importSources([await fixture(t, 'books.zip', await zip.generateAsync({ type: 'nodebuffer' }))]);
  assert.equal(book.chapters.filter(c => c.number !== null && c.include).length, 4);
});

async function pdfFixture(outline, scanned = false, longSystem = false) {
  const doc = new PDFDocument({ size: [320, 540], margin: 30, info: { Title: 'Книга PDF', Author: 'Автор' } });
  const chunks = [];
  const result = new Promise((resolve, reject) => { doc.on('data', c => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject); });
  doc.font(path.join(__dirname, '../assets/fonts/PTSerif-Regular.ttf'));
  const text = (s, x, y, size = 13) => doc.fontSize(size).text(s, x, y, { lineBreak: false });
  if (!scanned) {
    if (outline) doc.outline.addItem('Оглавление');
    text('Оглавление', 30, 40, 20); text('001. Начало .... 2', 30, 90);
    doc.addPage();
    if (outline) doc.outline.addItem('001. Начало');
    text('Книга PDF', 30, 8, 9); text('ГЛАВА 1', 100, 60, 10); text('Начало', 80, 90, 23);
    text('Сохраняем при-', 42, 150); text('ложение и текст.', 30, 168);
    text('— Реплика героя.', 42, 186); text('Ответ автора.', 42, 204);
    if (longSystem) ['[Энергия: 42.', ...Array(7).fill('Продолжение системной записи.'), 'Конец записи.]'].forEach((s, i) => text(s, 40, 242 + i * 16, 11.5));
    else text('[Энергия: 42]', 40, 242, 11.5);
    text('2', 150, 515, 10);
    doc.addPage();
    if (outline) doc.outline.addItem('002. Дорога');
    text('Книга PDF', 30, 8, 9); text('ГЛАВА 2', 100, 60, 10); text('Дорога', 80, 90, 23);
    text('Вторая глава.', 42, 150); text('3', 150, 515, 10);
  }
  doc.end();
  return result;
}
for (const outline of [true, false]) test(`PDF extracts chapters and paragraphs without contents, folios or repeated headings (${outline})`, async t => {
  const book = await importSources([await fixture(t, 'book.pdf', await pdfFixture(outline))]);
  assert.deepEqual(book.chapters.map(c => [c.number, c.title, c.include]), [[1, 'Начало', true], [2, 'Дорога', true]]);
  assert.deepEqual(book.chapters[0].blocks.map(blockText), ['Сохраняем приложение и текст.', '— Реплика героя.', 'Ответ автора.', '[Энергия: 42]']);
  assert.deepEqual(book.chapters[1].blocks.map(blockText), ['Вторая глава.']);
});
test('image-only PDFs give an actionable OCR issue', async t => {
  const book = await importSources([await fixture(t, 'scan.pdf', await pdfFixture(false, true))]);
  assert.equal(book.chapters.length, 1);
  assert.equal(book.chapters[0].include, false);
  assert.match(book.chapters[0].issues.join(' '), /OCR|распознав/i);
});
test('PDF wrapped system panels remain one paragraph when they use a smaller font than prose', async t => {
  const book = await importSources([await fixture(t, 'system.pdf', await pdfFixture(true, false, true))]);
  const system = book.chapters[0].blocks.find(b => b.type === 'system');
  assert.equal(blockText(system), '[Энергия: 42. ' + 'Продолжение системной записи. '.repeat(7) + 'Конец записи.]');
});
test('PDF preserves a vector scene divider at a page boundary, while discarding opener and folio artwork', async t => {
  const { drawSceneBreak, drawOpenerMark, drawArtwork } = require('../src/core/signature');
  const doc = new PDFDocument({ size: [320, 540], margin: 30 });
  const chunks = [];
  const result = new Promise(resolve => { doc.on('data', c => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks))); });
  doc.font(path.join(__dirname, '../assets/fonts/PTSerif-Regular.ttf'));
  doc.outline.addItem('Глава 1. Начало');
  doc.fontSize(20).text('Глава 1. Начало', 40, 45);
  drawOpenerMark(doc, 160, 80, 260, '#96362F', 'fantasy');
  doc.fontSize(13).text('Первая сцена.', 42, 180);
  drawSceneBreak(doc, 160, 400, '#96362F', 'fantasy', 260);
  drawArtwork(doc, 'folio', 30, 510, 260, 26, '#96362F', 'fantasy');
  doc.addPage();
  doc.fontSize(13).text('Вторая сцена.', 42, 45);
  doc.end();
  const book = await importSources([await fixture(t, 'scenes.pdf', await result)]);
  assert.deepEqual(book.chapters[0].blocks.map(b => [b.type, blockText(b)]), [['para', 'Первая сцена.'], ['sep', '* * *'], ['para', 'Вторая сцена.']]);
});

test('reimported PDFMaker FB2 removes its own ornaments but preserves real artwork and scene breaks', async t => {
  const { buildFb2 } = require('../src/core/export/fb2');
  const { clampStyle } = require('../src/core/style');
  const file = await fixture(t, 'book.fb2', '');
  const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=', 'base64');
  const chapters = [1, 2, 3].map(number => ({ include: true, kind: 'chapter', number, title: 'Начало', blocks: [{ type: 'para', runs: [{ text: 'Текст.' }] }, { type: 'sep' }, { type: 'image', assetId: 'art' }] }));
  await buildFb2({ book: { title: 'Книга', chapters, assets: new Map([['art', { data: pixel, ext: 'png', mime: 'image/png' }]]) }, style: clampStyle({ signature: true }), outPath: file });
  const book = await importSources([file]);
  assert.equal(book.chapters.length, 3);
  for (const chapter of book.chapters) {
    assert.deepEqual(chapter.blocks.map(b => b.type), ['para', 'sep', 'image']);
    assert.deepEqual(book.assets.get(chapter.blocks[2].assetId).data, pixel);
  }
});
