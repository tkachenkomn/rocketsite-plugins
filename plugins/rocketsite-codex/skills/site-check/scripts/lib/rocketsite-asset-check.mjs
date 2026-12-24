// Compare what Ardia actually decodes. All bytes are passed to a blank local tab,
// never to a remote page or another site. This is a screen-output check, not a
// substitute for provenance, metadata, accessibility or responsive layout tests.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export function glyphFromCode(code) {
  if (!/^U\+[a-f0-9]{4,6}$/iu.test(code)) throw Error('Expected one Unicode code point');
  const n = Number.parseInt(code.slice(2), 16);
  if (n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) throw Error('Invalid Unicode scalar');
  return String.fromCodePoint(n);
}

function input(path, font) {
  const bytes = readFileSync(path);
  const tag = bytes.toString('latin1', 0, 12);
  if (font) {
    if (!tag.startsWith('wOF2')) throw Error('Expected WOFF2');
  } else if (tag.startsWith('\x89PNG\r\n\x1a\n')) {
    if (bytes.includes('acTL')) throw Error('Use a static PNG');
  } else if (tag.startsWith('RIFF') && tag.endsWith('WEBP')) {
    if (bytes.includes('ANIM')) throw Error('Use a static WebP');
  } else throw Error('Expected a static PNG or WebP');
  return {
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    data: bytes.toString('base64'),
  };
}

// Sent to Runtime.evaluate. Keep this function self-contained.
async function render(inputs, glyph) {
  const buffers = inputs.map((text) => Uint8Array.from(atob(text), (ch) => ch.charCodeAt(0)));
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw Error('Canvas unavailable');
  if (glyph) {
    const families = ['RSOriginal', 'RSCandidate'];
    const failures = [];
    let samples = 0;
    canvas.width = canvas.height = 224;
    function sample(name, weight, size) {
      ctx.clearRect(0, 0, 224, 224);
      ctx.font = `${weight} ${size}px ${name}, monospace`;
      ctx.fillText(glyph, 24.25, 150.5);
      return { pixels: ctx.getImageData(0, 0, 224, 224).data, width: ctx.measureText(glyph).width };
    }
    const equal = (a, b) => a.width === b.width && a.pixels.every((v, i) => b.pixels[i] === v);
    for (const weight of [400, 500, 700]) {
      const faces = await Promise.all(
        buffers.map((buf, i) => new FontFace(families[i], buf, { weight: String(weight) }).load()),
      );
      for (const face of faces) document.fonts.add(face);
      for (const size of [
        10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 22, 24, 26, 28, 32, 36, 40, 48, 56, 64, 72, 80,
        96,
      ]) {
        const [before, after] = families.map((name) => sample(name, weight, size));
        samples++;
        if (
          !equal(before, after) ||
          !before.pixels.some(Boolean) ||
          equal(before, sample('monospace', weight, size))
        )
          failures.push({ weight, size });
      }
      for (const face of faces) document.fonts.delete(face);
    }
    return { samples, failures, match: failures.length === 0 };
  }

  const pictures = await Promise.all(
    buffers.map(async (bytes) => {
      const image = new Image();
      image.src = URL.createObjectURL(new Blob([bytes]));
      try {
        await image.decode();
      } finally {
        URL.revokeObjectURL(image.src);
      }
      return image;
    }),
  );
  const width = pictures[0].naturalWidth,
    height = pictures[0].naturalHeight;
  if (
    !width ||
    !height ||
    pictures[1].naturalWidth !== width ||
    pictures[1].naturalHeight !== height
  )
    return { match: false, dimensions: pictures.map((i) => [i.naturalWidth, i.naturalHeight]) };
  canvas.width = width;
  canvas.height = 64;
  let differentPixels = 0;
  for (let y = 0; y < height; y += 64) {
    const rows = Math.min(64, height - y);
    const [a, b] = pictures.map((image) => {
      ctx.clearRect(0, 0, width, rows);
      ctx.drawImage(image, 0, -y);
      return new Uint32Array(ctx.getImageData(0, 0, width, rows).data.buffer);
    });
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) differentPixels++;
  }
  return { width, height, differentPixels, match: differentPixels === 0 };
}

export function checkAsset(mode, args, evaluate) {
  const font = mode === 'glyph';
  if ((!font && mode !== 'picture') || args.length !== (font ? 3 : 2))
    throw Error('Expected two files and a code point for glyphs');
  const glyph = font ? glyphFromCode(args[2]) : null;
  const files = args.slice(0, 2).map((path) => input(path, font));
  // Ardia limits the size of one CDP message. Only pass local files to an
  // isolated blank document and fail if the tab changes during the transfer.
  const send = (expression) =>
    evaluate(`(() => {if (location.href !== 'about:blank') throw Error();return ${expression}})()`);
  send('globalThis.__rsBytes = ["",""];');
  for (const [index, file] of files.entries()) {
    const chunk = 192 * 1024;
    for (let start = 0; start < file.data.length; start += chunk) {
      const bytes = JSON.stringify(file.data.slice(start, start + chunk));
      send(`(globalThis.__rsBytes[${index}] += ${bytes}, true)`);
    }
  }
  const result = send(`(${render})(globalThis.__rsBytes, ${JSON.stringify(glyph)})`);
  const [before, after] = files.map(({ size, sha256 }) => ({ size, sha256 }));
  return {
    mode,
    glyph,
    before,
    after,
    ...result,
    pass: result.match === true && after.size < before.size,
  };
}
