'use strict';
const path = require('node:path').posix;
const JSZip = require('jszip');
const { XMLParser, XMLValidator } = require('fast-xml-parser');
const { parseDocument, DomUtils } = require('htmlparser2');
const { parseHtml, splitHtmlSections } = require('./html');
const { runsText } = require('../model');

const array = value => value == null ? [] : Array.isArray(value) ? value : [value];
const text = value => typeof value === 'object' ? value?.['#text'] || '' : String(value || '');
const SKIP_TYPES = new Set(['cover', 'titlepage', 'halftitlepage', 'toc', 'copyright-page', 'colophon']);
const SKIP_CLASSES = new Set(['cover-page', 'titlepage', 'about', 'pdef-credit', 'chapter-ornament', 'title-ornament', 'kicker-rule']);

async function parseEpub(buffer, addAsset) {
  const zip = await JSZip.loadAsync(buffer);
  const warnings = [];
  const read = async name => {
    const file = zip.file(name);
    if (!file) throw new Error('EPUB: отсутствует файл ' + name);
    return file.async('string');
  };
  const parser = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true, parseTagValue: false });
  const xml = async name => {
    const source = await read(name);
    if (XMLValidator.validate(source) !== true) throw new Error('Повреждён XML EPUB: ' + name);
    return parser.parse(source);
  };
  const resolve = (base, href) => {
    const clean = String(href || '').split('#')[0].split('?')[0];
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(clean)) throw new Error('EPUB: внешний ресурс не поддерживается');
    const resolved = path.normalize(path.join(path.dirname(base), decodeURIComponent(clean)));
    if (resolved.startsWith('../') || resolved.startsWith('/')) throw new Error('EPUB: неверный путь ресурса');
    return resolved;
  };
  const container = await xml('META-INF/container.xml');
  const opfPath = array(container.container?.rootfiles?.rootfile)[0]?.['@_full-path'];
  if (!opfPath) throw new Error('EPUB: не найден package.opf');
  const pkg = (await xml(opfPath)).package;
  if (!pkg?.spine || !pkg?.manifest) throw new Error('EPUB: отсутствует порядок чтения');
  const items = new Map(array(pkg.manifest.item).map(item => [item['@_id'], item]));
  if (zip.file('META-INF/encryption.xml')) {
    const encryption = await read('META-INF/encryption.xml');
    // Obfuscated fonts can be ignored: text content must remain readable.
    const encrypted = parseDocument(encryption, { xmlMode: true });
    const refs = DomUtils.findAll(n => /(?:^|:)CipherReference$/.test(n.name || ''), encrypted.children);
    for (const ref of refs) {
      const uri = ref.attribs.URI;
      if ([...items.values()].some(item => /(?:xhtml|html|image)/.test(item['@_media-type']) && resolve(opfPath, item['@_href']) === decodeURIComponent(uri || ''))) {
        throw new Error('EPUB защищён DRM: зашифровано содержимое книги');
      }
    }
    if (!refs.length) throw new Error('EPUB защищён DRM: неизвестное шифрование');
  }
  const images = new Map();
  for (const item of items.values()) {
    const mime = item['@_media-type'] || '';
    if (!/^image\/(?:jpeg|png|gif|webp|bmp)$/.test(mime)) continue;
    const file = resolve(opfPath, item['@_href']);
    if (!zip.file(file)) { warnings.push('EPUB: отсутствует иллюстрация ' + file); continue; }
    images.set(file, addAsset(await zip.file(file).async('nodebuffer'), mime === 'image/jpeg' ? 'jpg' : mime.split('/')[1], mime));
  }
  const coverId = array(pkg.metadata?.meta).find(m => m['@_name'] === 'cover')?.['@_content'];
  const cover = [...items.values()].find(item => String(item['@_properties'] || '').split(/\s+/).includes('cover-image')) || items.get(coverId);
  const coverAssetId = cover ? images.get(resolve(opfPath, cover['@_href'])) : null;
  const sections = [];
  for (const ref of array(pkg.spine.itemref)) {
    const item = items.get(ref['@_idref']);
    if (!item) throw new Error('EPUB: неизвестный раздел ' + ref['@_idref']);
    if (String(item['@_properties'] || '').split(/\s+/).includes('nav')) continue;
    if (!/(?:xhtml|html)/.test(item['@_media-type'] || '')) continue;
    const file = resolve(opfPath, item['@_href']);
    const root = parseDocument(await read(file), { decodeEntities: true });
    function clean(node) {
      const attrs = node.attribs || {};
      const classes = (attrs.class || '').split(/\s+/);
      if (classes.some(c => ['scene', 'scene-break'].includes(c))) { node.name = 'hr'; node.children = []; return true; }
      if (['head', 'script', 'style', 'nav', 'footer', 'svg'].includes(node.name) || attrs['aria-hidden'] === 'true' ||
          (attrs['epub:type'] || '').split(/\s+/).some(t => SKIP_TYPES.has(t)) || classes.some(c => SKIP_CLASSES.has(c)) ||
          /display\s*:\s*none|visibility\s*:\s*hidden/i.test(attrs.style || '')) return false;
      if (node.children) {
        node.children = node.children.filter(clean);
        // A split chapter label and name need a word boundary between spans.
        if (/^h[1-6]$/.test(node.name || '')) {
          for (const child of node.children) if (child.type === 'tag' && child.children) child.children.push({ type: 'text', data: ' ' });
        }
      }
      return true;
    }
    root.children = root.children.filter(clean);
    const raw = parseHtml(DomUtils.getOuterHTML(root), src => {
      if (!src || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(src)) return null;
      return images.get(resolve(file, src)) || null;
    }, warnings);
    for (const part of splitHtmlSections(raw)) {
      const heading = part.rawParas.find(p => /^Heading[12]$/.test(p.style || ''));
      if (heading) {
        part.title = runsText(heading.runs).trim().replace(/\s+/g, ' ');
        part.headingParas = [heading];
        part.nativeTitle = true;
        part.siblingGroup = file;
      }
      sections.push(part);
    }
  }
  if (!sections.length) throw new Error('EPUB: в книге не найдено содержимое');
  return { sections, warnings, coverAssetId, encoding: 'utf-8', title: text(pkg.metadata?.title),
    author: array(pkg.metadata?.creator).map(text).filter(Boolean).join('; '), language: text(pkg.metadata?.language) };
}
module.exports = { parseEpub };
