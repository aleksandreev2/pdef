'use strict';

/** Decode local bytes, including raster images with embedded SVG metadata. */
async function loadImageBuffer(data) {
  const { Image, loadImage } = require('@napi-rs/canvas');
  try {
    return await loadImage(data);
  } catch (error) {
    if (error.message !== 'Invalid SVG image') throw error;
    // canvas 0.1.100 scans Buffer contents for <svg before checking raster magic.
    // Its native data-URL path checks the binary signature first. Use that path
    // on misdetection, keeping every original byte (including C2PA metadata).
    // https://github.com/Brooooooklyn/canvas/blob/v0.1.100/src/image.rs
    const image = new Image();
    return new Promise((resolve, reject) => {
      image.onload = () => { image.decode().then(() => resolve(image), reject); };
      image.onerror = reject;
      image.src = 'data:application/octet-stream;base64,' + data.toString('base64');
    });
  }
}

module.exports = { loadImageBuffer };
