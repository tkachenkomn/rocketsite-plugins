/**
 * `node .agentkit/bin/img-diff.mjs <a.png> <b.png> [--out diff.png] [--threshold 0.1] [--max-ratio 0] [--json]`
 *
 * Pixel diff of two screenshots, replacing ad-hoc PIL scripts. Prints the changed-pixel ratio and
 * writes a diff image: changed pixels red over a faded copy of <a>. A pixel counts as changed when its
 * colour distance (RGB composited over white, normalised to 0..1) exceeds `--threshold`. The run is
 * non-OK (status DIFF) when the changed ratio exceeds `--max-ratio`, and on a missing, non-PNG or
 * unsupported image, or a size mismatch.
 *
 * PNG decoding is implemented on `node:zlib` rather than a package: this module is vendored into
 * `.agentkit/bin` of every project, where no `node_modules` from the kit exists, so a dependency such
 * as pngjs/pixelmatch would not resolve. Screenshot tools emit non-interlaced 8-bit PNGs; the formats
 * this decoder does not handle (interlaced, sub-8-bit grayscale) are named failures, not guesses.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import { ToolFailure, parseToolArgs, runToolIfMain } from "./agent-tool-cli.mjs";

const TOOL = "img-diff";
const USAGE = `usage: node .agentkit/bin/img-diff.mjs <a.png> <b.png> [--out diff.png] [--threshold 0.1] [--max-ratio 0] [--json]
  --out PATH        diff image path (default: next to <b.png>, named "<a>-vs-<b>.diff.png")
  --threshold NUM   per-pixel colour distance (0..1) above which a pixel counts as changed (default 0.1)
  --max-ratio NUM   changed-pixel ratio (0..1) above which the run is non-OK, status DIFF (default 0)
  --json            print the verdict as JSON instead of text`;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decodes a PNG buffer into `{ width, height, data }` with 8-bit RGBA samples. */
export function decodePng(buffer, label = "image") {
  const unsupported = (what) => new ToolFailure(`${label}: ${what}`, `re-save ${label} as a non-interlaced 8-bit RGB or RGBA PNG`);
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new ToolFailure(`${label} is not a PNG`, `capture or convert ${label} to PNG`);
  }
  let offset = 8;
  let header = null;
  let palette = null;
  let transparency = null;
  const data = [];
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("latin1", offset + 4, offset + 8);
    const body = buffer.subarray(offset + 8, offset + 8 + length);
    if (body.length !== length) throw new ToolFailure(`${label} is truncated in chunk ${type}`, `re-capture ${label}`);
    if (type === "IHDR") {
      header = { width: body.readUInt32BE(0), height: body.readUInt32BE(4), bitDepth: body[8], colorType: body[9], interlace: body[12] };
    } else if (type === "PLTE") palette = body;
    else if (type === "tRNS") transparency = body;
    else if (type === "IDAT") data.push(body);
    else if (type === "IEND") break;
    offset += 12 + length;
  }
  if (!header) throw new ToolFailure(`${label} has no IHDR chunk`, `re-capture ${label}`);
  const { width, height, bitDepth, colorType, interlace } = header;
  if (!(colorType in CHANNELS)) throw unsupported(`unknown PNG colour type ${colorType}`);
  if (interlace !== 0) throw unsupported("interlaced PNG is not supported");
  if (bitDepth !== 8 && !(bitDepth === 16 && colorType !== 3)) throw unsupported(`bit depth ${bitDepth} with colour type ${colorType} is not supported`);
  if (colorType === 3 && !palette) throw new ToolFailure(`${label} is a palette PNG without PLTE`, `re-capture ${label}`);
  let raw;
  try {
    raw = inflateSync(Buffer.concat(data));
  } catch (error) {
    throw new ToolFailure(`${label} has corrupt image data: ${error.message}`, `re-capture ${label}`);
  }
  const bytesPerSample = bitDepth / 8;
  const bpp = CHANNELS[colorType] * bytesPerSample;
  const stride = width * bpp;
  if (raw.length < (stride + 1) * height) throw new ToolFailure(`${label} image data is shorter than ${width}x${height}`, `re-capture ${label}`);
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const source = y * (stride + 1) + 1;
    const row = y * stride;
    const previous = row - stride;
    for (let x = 0; x < stride; x += 1) {
      const left = x >= bpp ? pixels[row + x - bpp] : 0;
      const up = y > 0 ? pixels[previous + x] : 0;
      const upLeft = y > 0 && x >= bpp ? pixels[previous + x - bpp] : 0;
      const value = raw[source + x];
      let decoded;
      if (filter === 0) decoded = value;
      else if (filter === 1) decoded = value + left;
      else if (filter === 2) decoded = value + up;
      else if (filter === 3) decoded = value + ((left + up) >> 1);
      else if (filter === 4) decoded = value + paeth(left, up, upLeft);
      else throw new ToolFailure(`${label} row ${y} uses unknown filter ${filter}`, `re-capture ${label}`);
      pixels[row + x] = decoded & 0xff;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  const sample = (index) => (bytesPerSample === 2 ? (pixels[index] << 8) | pixels[index + 1] : pixels[index]);
  const high = (index) => pixels[index];
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    const base = pixel * bpp;
    const out = pixel * 4;
    let r;
    let g;
    let b;
    let a = 255;
    if (colorType === 0 || colorType === 4) {
      r = g = b = high(base);
      if (colorType === 4) a = high(base + bytesPerSample);
      else if (transparency && transparency.length >= 2 && sample(base) === transparency.readUInt16BE(0)) a = 0;
    } else if (colorType === 2 || colorType === 6) {
      r = high(base);
      g = high(base + bytesPerSample);
      b = high(base + 2 * bytesPerSample);
      if (colorType === 6) a = high(base + 3 * bytesPerSample);
      else if (
        transparency &&
        transparency.length >= 6 &&
        sample(base) === transparency.readUInt16BE(0) &&
        sample(base + bytesPerSample) === transparency.readUInt16BE(2) &&
        sample(base + 2 * bytesPerSample) === transparency.readUInt16BE(4)
      ) a = 0;
    } else {
      const index = pixels[base];
      if (index * 3 + 2 >= palette.length) throw new ToolFailure(`${label} references palette entry ${index} beyond PLTE`, `re-capture ${label}`);
      r = palette[index * 3];
      g = palette[index * 3 + 1];
      b = palette[index * 3 + 2];
      if (transparency && index < transparency.length) a = transparency[index];
    }
    rgba[out] = r;
    rgba[out + 1] = g;
    rgba[out + 2] = b;
    rgba[out + 3] = a;
  }
  return { width, height, data: rgba };
}

/** Encodes 8-bit RGBA pixels as a PNG (filter 0 on every row). */
export function encodePng({ width, height, data }) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(data.buffer, data.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([PNG_SIGNATURE, pngChunk("IHDR", header), pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
}

/** One PNG chunk: big-endian length, type, body, CRC-32 over type and body. */
function pngChunk(type, body) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  const typed = Buffer.concat([Buffer.from(type, "latin1"), body]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([length, typed, crc]);
}

/** Compares two decoded images; returns the changed count and the diff image. */
export function diffImages(a, b, threshold) {
  const total = a.width * a.height;
  const out = new Uint8Array(total * 4);
  const maxDistance = Math.sqrt(3) * 255;
  let changed = 0;
  for (let pixel = 0; pixel < total; pixel += 1) {
    const i = pixel * 4;
    const alphaA = a.data[i + 3] / 255;
    const alphaB = b.data[i + 3] / 255;
    let sum = 0;
    for (let channel = 0; channel < 3; channel += 1) {
      const ca = 255 + (a.data[i + channel] - 255) * alphaA;
      const cb = 255 + (b.data[i + channel] - 255) * alphaB;
      sum += (ca - cb) ** 2;
    }
    if (Math.sqrt(sum) / maxDistance > threshold) {
      changed += 1;
      out[i] = 255;
      out[i + 1] = 0;
      out[i + 2] = 0;
    } else {
      const luma = 0.299 * a.data[i] + 0.587 * a.data[i + 1] + 0.114 * a.data[i + 2];
      const faded = Math.round(255 - (255 - (255 + (luma - 255) * alphaA)) * 0.3);
      out[i] = faded;
      out[i + 1] = faded;
      out[i + 2] = faded;
    }
    out[i + 3] = 255;
  }
  return { changed, total, image: { width: a.width, height: a.height, data: out } };
}

function readImage(path, label) {
  let buffer;
  try {
    buffer = readFileSync(path);
  } catch (error) {
    throw new ToolFailure(`cannot read ${label}: ${error.code ?? error.message}`, `capture ${label} first or fix the path`);
  }
  return decodePng(buffer, label);
}

function parseRatio(text, flag, fallback) {
  if (text === undefined) return fallback;
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0 || value > 1 || String(text).trim() === "") {
    throw new ToolFailure(`${flag} ${JSON.stringify(text)} is not a number between 0 and 1`, `pass ${flag} as a fraction, e.g. 0.1`);
  }
  return value;
}

export async function imgDiffCommand(argv, { cwd = process.cwd() } = {}) {
  const { values, positionals } = parseToolArgs(argv, { out: { type: "string" }, threshold: { type: "string" }, "max-ratio": { type: "string" } });
  if (positionals.length !== 2) throw new ToolFailure(`expected 2 images, got ${positionals.length}`, "run img-diff <a.png> <b.png> [--out diff.png] [--threshold 0.1]");
  const [first, second] = positionals;
  const threshold = parseRatio(values.threshold, "--threshold", 0.1);
  const maxRatio = parseRatio(values["max-ratio"], "--max-ratio", 0);
  const a = readImage(resolve(cwd, first), first);
  const b = readImage(resolve(cwd, second), second);
  if (a.width !== b.width || a.height !== b.height) {
    throw new ToolFailure(`sizes differ: ${first} is ${a.width}x${a.height}, ${second} is ${b.width}x${b.height}`, "capture both images at the same viewport and device scale factor");
  }
  const { changed, total, image } = diffImages(a, b, threshold);
  const outPath = resolve(cwd, values.out ?? join(dirname(second), `${basename(first, extname(first))}-vs-${basename(second, extname(second))}.diff.png`));
  try {
    writeFileSync(outPath, encodePng(image));
  } catch (error) {
    throw new ToolFailure(`cannot write diff image ${outPath}: ${error.code ?? error.message}`, "pass --out to a writable path");
  }
  const ratio = total === 0 ? 0 : changed / total;
  const percent = `${(ratio * 100).toFixed(2)}%`;
  const data = { a: first, b: second, width: a.width, height: a.height, changedPixels: changed, totalPixels: total, changedRatio: Number(ratio.toFixed(6)), threshold, maxRatio, diffPath: outPath };
  const lines = [`DIFFIMAGE\t${outPath}`];
  if (ratio > maxRatio) {
    return {
      ok: false,
      status: "DIFF",
      summary: `${percent} changed (${changed} of ${total} px, threshold ${threshold})`,
      cause: `changed ratio ${ratio.toFixed(6)} exceeds --max-ratio ${maxRatio}`,
      fix: `inspect ${outPath}; if the change is intended, accept it or pass --max-ratio ${ratio.toFixed(4)}`,
      lines,
      data,
    };
  }
  return { ok: true, summary: `${percent} changed (${changed} of ${total} px, threshold ${threshold})`, lines, data };
}

runToolIfMain(import.meta.url, TOOL, (argv) => imgDiffCommand(argv), USAGE);
