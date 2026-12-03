'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const JSZip = require('jszip');
const { parseHeading } = require('../src/core/parse/titles');
const { analyze, applyEdits } = require('../src/core/pipeline');

async function analyzeDocxArchive(t, documents, prefix = 'WORKING/') {
  const parent = await fs.realpath(os.tmpdir());
  const dir = await fs.mkdtemp(path.join(parent, 'pdfmaker-special-docx-'));
  t.after(async () => {
    const real = await fs.realpath(dir);
    assert.equal(path.dirname(real).toLowerCase(), parent.toLowerCase());
    assert.ok(path.basename(real).startsWith('pdfmaker-special-docx-'));
    await fs.rm(real, { recursive: true, force: true });
  });
  const archive = new JSZip();
  const escape = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  for (const [filename, heading, subtitle] of documents) {
    const doc = new JSZip();
    const paragraphs = [{ text: heading }, ...(subtitle ? [{ text: subtitle, bold: true }] : []),
      { text: `Основной текст документа ${filename}.` }];
    doc.file('word/document.xml', `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs.map(p => `<w:p><w:r>${p.bold ? '<w:rPr><w:b/></w:rPr>' : ''}<w:t>${escape(p.text)}</w:t></w:r></w:p>`).join('')}</w:body></w:document>`);
    archive.file(`${prefix}${filename}`, await doc.generateAsync({ type: 'nodebuffer' }));
  }
  const file = path.join(dir, 'WORKING.zip');
  await fs.writeFile(file, await archive.generateAsync({ type: 'nodebuffer' }));
  return analyze([file]);
}

test('explicit chapter numbers survive titles beginning with section names', () => {
  for (const [heading, number, title] of [
    ['Глава 505. Эпилог. Возвращение — 1', 505, 'Эпилог. Возвращение — 1'],
    ['Глава 556. Экстра. Новая дорога', 556, 'Экстра. Новая дорога'],
    ['Глава 1. Пролог. Начало', 1, 'Пролог. Начало'],
    ['Глава 50. Послесловие автора. Итоги', 50, 'Послесловие автора. Итоги'],
    ['Chapter 12 — Bonus. A new day', 12, 'Bonus. A new day'],
    ['48-я глава. Эпилог. Возвращение', 48, 'Эпилог. Возвращение'],
  ]) {
    assert.deepEqual(parseHeading(heading), { kind: 'chapter', number, title }, heading);
  }
});

test('unnumbered section headings and the dedicated illustration gallery keep their kinds', () => {
  for (const [heading, kind, title] of [
    ['Эпилог. Возвращение', 'epilogue', 'Возвращение'],
    ['Экстра. Новая дорога', 'extra', 'Новая дорога'],
    ['Пролог — Начало', 'prologue', 'Начало'],
    ['Послесловие автора. Итоги', 'afterword', 'Итоги'],
    ['Глава 0. Иллюстрации', 'illustrations', 'Иллюстрации'],
  ]) {
    assert.deepEqual(parseHeading(heading), { kind, number: null, title }, heading);
  }
});

test('numbered epilogues and extras remain in reading order without false audit gaps', async t => {
  const parent = await fs.realpath(os.tmpdir());
  const dir = await fs.mkdtemp(path.join(parent, 'pdfmaker-numbered-sections-'));
  t.after(async () => {
    assert.equal(path.dirname(await fs.realpath(dir)).toLowerCase(), parent.toLowerCase());
    await fs.rm(dir, { recursive: true, force: true });
  });
  for (const [number, title] of [
    [504, 'Возвращение'],
    [505, 'Эпилог. Новое утро'],
    [506, 'Экстра. Другая дорога'],
    [507, 'Продолжение'],
  ]) {
    await fs.writeFile(path.join(dir, `Глава ${number}.txt`), `Глава ${number}. ${title}\n\nТекст раздела номер ${number}.`);
  }
  const result = await analyze([dir]);
  assert.deepEqual(result.summary.chapters.map(ch => ch.number), [504, 505, 506, 507]);
  assert.deepEqual(result.audit.gaps, []);
  assert.equal(result.audit.included, 4);
  assert.equal(result.audit.chapters, 4);
  assert.deepEqual(result.sourceWarnings, []);
  assert.equal(result.summary.chapters[1].label, '505. Эпилог. Новое утро');
});

test('unnumbered special DOCX headings preserve chapter numbers from both filename formats', async t => {
  for (const [filename, heading, number] of [
    ['Глава_0301.docx', 'Пролог — Начало', 301],
    ['Глава_0302.docx', 'Эпилог. Возвращение', 302],
    ['Глава_0303.docx', 'Послесловие автора', 303],
    ['Глава_0304.docx', 'Экстра. Другая дорога', 304],
    ['Глава 305. Пролог. Начало.docx', 'Пролог. Начало', 305],
    ['Глава 306. Эпилог. Возвращение.docx', 'Эпилог. Возвращение', 306],
    ['Глава 307. Послесловие автора.docx', 'Послесловие автора', 307],
    ['Глава 308. Экстра. Другая дорога.docx', 'Экстра. Другая дорога', 308],
    ['Глава_0309.docx', 'Эпилог.', 309],
    ['Глава_0310.docx', 'Послесловие автора:', 310],
    ['Глава_0311.docx', 'Экстра —', 311],
  ]) {
    await t.test(filename, async t => {
      const result = await analyzeDocxArchive(t, [[filename, heading]]);
      const chapter = result.summary.chapters[0];
      assert.equal(chapter.kind, 'chapter');
      assert.equal(chapter.number, number);
      assert.equal(chapter.title, heading);
      assert.equal(chapter.label, `${number}. ${heading}`);
      assert.equal(chapter.blocks, 1);
      assert.equal(chapter.include, true);
    });
  }
});

test('CH export indexes number chapters while retaining an unnumbered prologue', async t => {
  const result = await analyzeDocxArchive(t, [
    ['CH0001 — Те, кто меня встречает.docx', 'Пролог. Те, кто меня встречает'],
    ['CH0002 — Пока не утихнет плач.docx', 'Глава 1. Пока не утихнет плач'],
  ]);
  assert.deepEqual(result.summary.chapters.map(ch => [ch.kind, ch.number, ch.title]), [
    ['prologue', null, 'Те, кто меня встречает'],
    ['chapter', 2, 'Пока не утихнет плач'],
  ]);
  assert.deepEqual(result.audit.duplicates, []);
  assert.deepEqual(result.sourceWarnings, []);
  assert.equal(result.audit.included, 2);
  assert.equal(result.audit.chapters, 1);
  assert.ok(result.summary.chapters.every(ch => ch.include && ch.blocks === 1));
});

test('CH exports retain file order across interludes and restarted document numbering', async t => {
  const result = await analyzeDocxArchive(t, [
    ['CH0001 — Начало.docx', 'Глава 1. Начало'],
    ['CH0002 — Интерлюдия.docx', 'Обычный текст интерлюдии.'],
    ['CH0003 — Продолжение.docx', 'Глава 2. Продолжение'],
    ['CH0004 — Дополнение.docx', 'Глава 0. Дополнение'],
    ['CH0005 — Возвращение.docx', 'Глава 1. Возвращение'],
  ]);
  assert.deepEqual(result.summary.chapters.map(ch => ch.sourceName), [
    'CH0001 — Начало.docx', 'CH0002 — Интерлюдия.docx', 'CH0003 — Продолжение.docx',
    'CH0004 — Дополнение.docx', 'CH0005 — Возвращение.docx',
  ]);
  assert.deepEqual(result.summary.chapters.map(ch => ch.number), [1, 2, 3, 4, 5]);
  assert.deepEqual(result.audit.duplicates, []);
  assert.deepEqual(result.audit.gaps, []);
  assert.deepEqual(result.sourceWarnings, []);
  assert.ok(result.summary.chapters.every(ch => ch.include));
});

test('CH export audit reports missing source indexes despite restarted chapter numbers', async t => {
  const result = await analyzeDocxArchive(t, [
    ['CH0107 — Дополнение.docx', 'Глава 0. Дополнение'],
    ['CH0108 — Возвращение.docx', 'Глава 1. Возвращение'],
    ['CH0110 — Праздник.docx', 'Обычный текст праздника.'],
  ]);
  assert.deepEqual(result.audit.gaps, [109]);
  assert.deepEqual(result.audit.duplicates, []);
  assert.equal(result.sourceWarnings.length, 1);
  assert.match(result.sourceWarnings[0], /109/);
});

test('a root-level CH file completes the only indexed folder in a ZIP', async t => {
  const result = await analyzeDocxArchive(t, [
    ['WORKING/CH0108 — Возвращение.docx', 'Глава 1. Возвращение'],
    ['WORKING/CH0110 — Праздник.docx', 'Глава 2. Праздник'],
    ['CH0109 — Авторское послесловие.docx', 'Авторское послесловие'],
  ], '');
  assert.deepEqual(result.summary.chapters.map(ch => ch.number), [108, 109, 110]);
  assert.deepEqual(result.summary.chapters.map(ch => ch.sourceName), [
    'CH0108 — Возвращение.docx', 'CH0109 — Авторское послесловие.docx', 'CH0110 — Праздник.docx',
  ]);
  assert.deepEqual(result.audit.gaps, []);
  assert.deepEqual(result.sourceWarnings, []);
});

test('a root-level CH file is not assigned to an arbitrary book when a ZIP has two indexed folders', async t => {
  const result = await analyzeDocxArchive(t, [
    ['one/CH0108.docx', 'Глава 1. Начало'], ['one/CH0110.docx', 'Глава 2. Конец'],
    ['two/CH0201.docx', 'Глава 1. Другая книга'], ['two/CH0202.docx', 'Глава 2. Конец'],
    ['CH0109.docx', 'Отдельный документ.'],
  ], '');
  assert.deepEqual(result.audit.gaps, [109]);
  assert.equal(result.audit.sourceGaps.length, 1);
  assert.match(result.audit.sourceGaps[0].source, /one$/);
});

test('a numbered CH export keeps epilogues in their exported positions', async t => {
  const result = await analyzeDocxArchive(t, [
    ['CH0001 — Начало.docx', 'Глава 1. Начало'],
    ['CH0002 — Конец.docx', 'Эпилог. Конец'],
    ['CH0003 — Спецвыпуск.docx', 'Глава 2. Спецвыпуск'],
  ]);
  assert.deepEqual(result.summary.chapters.map(ch => ch.kind), ['chapter', 'epilogue', 'chapter']);
  assert.deepEqual(result.audit.gaps, []);
});

test('separate CH export folders do not create gaps or duplicates between books', async t => {
  const result = await analyzeDocxArchive(t, [
    ['one/CH0010.docx', 'Глава 1. Начало'], ['one/CH0011.docx', 'Глава 2. Конец'],
    ['two/CH0100.docx', 'Глава 1. Начало'], ['two/CH0101.docx', 'Глава 2. Конец'],
  ]);
  assert.deepEqual(result.audit.gaps, []);
  assert.deepEqual(result.audit.duplicates, []);
});

test('repeated CH file indexes still warn about competing versions', async t => {
  const result = await analyzeDocxArchive(t, [
    ['CH0001 — Первая версия.docx', 'Глава 1. Первая версия'],
    ['CH0001 — Вторая версия.docx', 'Глава 2. Вторая версия'],
  ]);
  assert.equal(result.audit.duplicates.length, 1);
  assert.equal(result.audit.duplicates[0].versions.length, 2);
  assert.match(result.sourceWarnings[0], /CH0001/);
});

test('CH selection refresh uses source gaps and preserves existing saved source keys', async t => {
  const result = await analyzeDocxArchive(t, [
    ['CH0001.docx', 'Глава 1. Начало'], ['CH0002.docx', 'Глава 0. Дополнение'],
    ['CH0003.docx', 'Глава 1. Возвращение'],
  ]);
  const middle = result.summary.chapters.find(ch => ch.sourceName === 'CH0002.docx');
  assert.equal(middle.sourceKey, JSON.stringify([middle.sourcePath, null]));
  const edited = applyEdits({ chapters: [{ id: middle.id, include: false }] });
  assert.deepEqual(edited.summary.chapters.map(ch => ch.sourceName), ['CH0001.docx', 'CH0002.docx', 'CH0003.docx']);
  assert.deepEqual(edited.audit.gaps, [2]);
  assert.match(edited.sourceWarnings[0], /CH0002/);
  assert.deepEqual(applyEdits({ chapters: [{ id: middle.id, include: true }] }).audit.gaps, []);
});

test('a CH0000 illustration section retains its numeric export index', async t => {
  const result = await analyzeDocxArchive(t, [
    ['CH0000 — Иллюстрации.docx', 'Глава 0. Иллюстрации'],
    ['CH0002.docx', 'Глава 1. Начало'],
  ]);
  assert.equal(result.summary.chapters[0].kind, 'illustrations');
  assert.deepEqual(result.audit.gaps, [1]);
  assert.equal(result.audit.firstNumber, 0);
  assert.match(result.sourceWarnings[0], /CH0001/);
});

test('special headings override technical CH indexes and keep separately formatted subtitles', async t => {
  for (const [heading, kind] of [
    ['Пролог', 'prologue'], ['Эпилог', 'epilogue'],
    ['Послесловие автора', 'afterword'], ['Экстра', 'extra'],
  ]) {
    await t.test(kind, async t => {
      const result = await analyzeDocxArchive(t, [['CH0313.docx', heading, 'После бури']]);
      const chapter = result.summary.chapters[0];
      assert.equal(chapter.kind, kind);
      assert.equal(chapter.number, null);
      assert.equal(chapter.title, 'После бури');
      assert.equal(chapter.blocks, 1);
      assert.equal(chapter.include, true);
    });
  }
});

test('a technical CH index remains a fallback when the document has no heading', async t => {
  const result = await analyzeDocxArchive(t, [['CH0002 — Начало.docx', 'Обычный текст без заголовка.']]);
  const chapter = result.summary.chapters[0];
  assert.equal(chapter.kind, 'chapter');
  assert.equal(chapter.number, 2);
  assert.equal(chapter.title, 'Начало');
  assert.equal(chapter.blocks, 2);
});

test('numbered DOCX afterwords and same-titled epilogues stay ordered and included without false gaps', async t => {
  const result = await analyzeDocxArchive(t, [
    ['Глава_0306.docx', 'Эпилог. Возвращение'],
    ['Глава 303. Последний день.docx', 'Глава 303. Последний день'],
    ['Глава 305. Эпилог. Возвращение.docx', 'Эпилог. Возвращение'],
    ['Глава_0304.docx', 'Послесловие автора'],
    ['Глава 307. Новое начало.docx', 'Глава 307. Новое начало'],
  ]);
  assert.deepEqual(result.summary.chapters.map(ch => ch.number), [303, 304, 305, 306, 307]);
  assert.ok(result.summary.chapters.every(ch => ch.kind === 'chapter' && ch.include));
  assert.deepEqual(result.audit.duplicates, []);
  assert.deepEqual(result.audit.gaps, []);
  assert.equal(result.audit.included, 5);
  assert.equal(result.audit.chapters, 5);
  assert.deepEqual(result.sourceWarnings, []);
  assert.equal(result.summary.chapters[1].label, '304. Послесловие автора');
});

test('a numbered DOCX special heading retains a separately formatted subtitle', async t => {
  for (const heading of ['Эпилог', 'Эпилог.', 'Эпилог:', 'Эпилог —']) {
    await t.test(heading, async t => {
      const result = await analyzeDocxArchive(t, [['Глава_0313.docx', heading, 'После бури']]);
      const chapter = result.summary.chapters[0];
      assert.equal(chapter.kind, 'chapter');
      assert.equal(chapter.number, 313);
      assert.equal(chapter.title, 'Эпилог. После бури');
      assert.equal(chapter.blocks, 1);
    });
  }
});

test('a genuinely absent chapter still produces a gap warning between numbered special DOCX sections', async t => {
  const result = await analyzeDocxArchive(t, [
    ['Глава_0303.docx', 'Глава 303. Последний день'],
    ['Глава_0304.docx', 'Послесловие автора'],
    ['Глава 306. Эпилог. Возвращение.docx', 'Эпилог. Возвращение'],
    ['Глава_0307.docx', 'Глава 307. Новое начало'],
  ]);
  assert.deepEqual(result.audit.gaps, [305]);
  assert.equal(result.sourceWarnings.length, 1);
  assert.match(result.sourceWarnings[0], /отсутствуют главы: 305\./);
});

test('an explicit DOCX chapter number still overrides a technical filename number', async t => {
  const result = await analyzeDocxArchive(t, [
    ['Глава_0593.docx', 'Глава 61. Эпилог. Возвращение'],
  ]);
  const chapter = result.summary.chapters[0];
  assert.equal(chapter.kind, 'chapter');
  assert.equal(chapter.number, 61);
  assert.equal(chapter.title, 'Эпилог. Возвращение');
  assert.ok(chapter.issues.some(issue => /593.*61.*выбран номер из документа/.test(issue)));
});

test('genuinely unnumbered DOCX epilogues and numbered illustration galleries keep their kinds', async t => {
  for (const [filename, heading, kind, title] of [
    ['export.docx', 'Эпилог. Возвращение', 'epilogue', 'Возвращение'],
    ['Глава_0000.docx', 'Глава 0. Иллюстрации', 'illustrations', 'Иллюстрации'],
    ['Глава 0. Иллюстрации.docx', 'Глава 0. Иллюстрации', 'illustrations', 'Иллюстрации'],
  ]) {
    const result = await analyzeDocxArchive(t, [[filename, heading]]);
    const chapter = result.summary.chapters[0];
    assert.equal(chapter.kind, kind);
    assert.equal(chapter.number, null);
    assert.equal(chapter.title, title);
  }
});
