'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createCanvas, loadImage } = require('@napi-rs/canvas');
const { addCoverFile, analyze, applyEdits, assetThumbnail, clearBook, getSession } = require('../src/core/pipeline');

test('adding a cover preserves current edits and makes a bounded preview without changing the original', async t => {
  const parent = await fs.realpath(os.tmpdir());
  const dir = await fs.mkdtemp(path.join(parent, 'pdef-cover-preview-'));
  t.after(async () => {
    assert.equal(path.dirname(await fs.realpath(dir)).toLowerCase(), parent.toLowerCase());
    await fs.rm(dir, { recursive: true, force: true });
  });
  const chapterPath = path.join(dir, 'Глава 1.txt');
  const coverPath = path.join(dir, 'Обложка.png');
  await fs.writeFile(chapterPath, 'Глава 1. Исходная\n\nТекст главы.');
  const canvas = createCanvas(1000, 2000);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#1b4252';
  ctx.fillRect(0, 0, 750, 1800);
  const cover = await canvas.encode('png');
  await fs.writeFile(coverPath, cover);
  const analysis = await analyze([chapterPath]);
  const id = analysis.summary.chapters[0].id;
  applyEdits({ chapters: [{ id, title: 'Правка' }] });
  await fs.writeFile(chapterPath, 'Новые данные на диске');
  const candidate = await addCoverFile(coverPath);
  assert.deepEqual(candidate.paths, [coverPath]);
  assert.equal((await addCoverFile(coverPath)).assetId, candidate.assetId);
  const updated = applyEdits({ cover: candidate.assetId, compact: true });
  assert.equal(updated.summary.chapters[0].title, 'Правка');
  assert.equal(updated.summary.assets, undefined);
  assert.deepEqual(getSession().book.assets.get(candidate.assetId).data, cover);
  const thumbnail = await assetThumbnail(candidate.assetId);
  const image = await loadImage(Buffer.from(thumbnail.split(',')[1], 'base64'));
  assert.ok(image.height <= 256 && image.height < 2000);
  assert.equal(image.height, image.width * 2);
  assert.equal(await assetThumbnail(candidate.assetId), thumbnail);

  clearBook();
  assert.equal(await assetThumbnail(candidate.assetId), null);
  const first = await addCoverFile(coverPath);
  assert.deepEqual(applyEdits({ cover: first.assetId }).summary.chapters, []);
});


test('PNG metadata containing an SVG icon does not hide the cover or prevent compression', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdef-cover-metadata-'));
  t.after(async () => {
    clearBook();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const canvas = createCanvas(200, 400);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#1b4252';
  ctx.fillRect(0, 0, 200, 400);
  const png = await canvas.encode('png');
  // Minimal ancillary chunk representing a C2PA manifest with an embedded SVG icon.
  const metadata = Buffer.concat([Buffer.alloc(24000), Buffer.from('jumb c2pa image/svg+xml <svg xmlns="http://www.w3.org/2000/svg" width="716" height="716"></svg>')]);
  const chunk = Buffer.alloc(metadata.length + 12);
  chunk.writeUInt32BE(metadata.length);
  chunk.write('caBX', 4);
  metadata.copy(chunk, 8);
  let crc = 0xffffffff;
  for (const byte of chunk.subarray(4, -4)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  chunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, chunk.length - 4);
  const original = Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)]);
  const file = path.join(dir, 'metadata-cover.png');
  await fs.writeFile(file, original);
  const candidate = await addCoverFile(file);
  applyEdits({ cover: candidate.assetId });
  const preview = await assetThumbnail(candidate.assetId);
  assert.ok(preview, 'a valid PNG must produce a cover preview');
  const image = await loadImage(Buffer.from(preview.split(',')[1], 'base64'));
  assert.equal(image.width, 128);
  assert.equal(image.height, 256);
  const sampled = createCanvas(128, 256);
  sampled.getContext('2d').drawImage(image, 0, 0);
  assert.deepEqual([...sampled.getContext('2d').getImageData(64, 128, 1, 1).data], [27, 66, 82, 255]);
  const { prepareIllustrations } = require('../src/core/illustrations');
  const result = await prepareIllustrations(getSession().book, { version: 'with', compression: 'strong', keepCover: true });
  assert.deepEqual(result.report.warnings, []);
  assert.ok(result.report.compressed > 0);
  assert.deepEqual(getSession().book.assets.get(candidate.assetId).data, original);
  assert.deepEqual(await fs.readFile(file), original);
});
