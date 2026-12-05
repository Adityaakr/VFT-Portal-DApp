import * as zlib from 'zlib';

/**
 * Structural check of an uploaded image. The first bytes alone prove nothing: a file that starts
 * like a JPEG and continues as HTML, or a PNG with a ZIP appended, would be pinned and served from
 * our gateway. So the whole container is walked: every chunk / segment / block must be well formed
 * and in bounds, the file must end exactly at the format's end marker (zero padding aside), the
 * pixel size must be sane, and markup that a browser would run is refused anywhere in the bytes.
 */

// Larger than any token logo needs; also refuses decompression bombs such as a 109 kB PNG that
// claims 30 000 x 30 000 pixels. 16 megapixels (re-check 2026-12-04, RCE-10: 40 were allowed,
// i.e. 160 MB of pixels for a 4.9 kB PNG); every accepted image is decoded to re-encode it.
export const MAX_IMAGE_SIDE = 8192;
export const MAX_IMAGE_PIXELS = 16_000_000;

export type ImageType = 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
export type ImageInfo = { type: ImageType; width: number; height: number };
export type ImageCheck =
  ({ ok: true } & ImageInfo) | { ok: false; reason: string };

class BadImage extends Error {}

function fail(reason: string): never {
  throw new BadImage(reason);
}

function need(b: Buffer, end: number, what: string): void {
  if (end > b.length) fail(`truncated ${what}`);
}

/**
 * Bytes after the end marker: only padding (zero bytes and ASCII whitespace, which some services
 * such as Twitter's avatar resizer append) is tolerated. Nothing else can follow the image.
 */
function onlyPadding(b: Buffer, from: number, what: string): void {
  for (let i = from; i < b.length; i++) {
    const c = b[i];
    if (c !== 0x00 && c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d)
      fail(`data after the ${what} end`);
  }
}

const crc32: ((data: Uint8Array) => number) | undefined = (zlib as any).crc32;

function checkPng(b: Buffer): ImageInfo {
  let p = 8;
  let width = 0;
  let height = 0;
  let sawData = false;
  for (let first = true; ; first = false) {
    need(b, p + 12, 'PNG chunk');
    const len = b.readUInt32BE(p);
    const type = b.toString('latin1', p + 4, p + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) fail('bad PNG chunk type');
    if (len > 0x7fffffff) fail('bad PNG chunk length');
    need(b, p + 12 + len, 'PNG chunk');
    if (
      crc32 &&
      crc32(b.subarray(p + 4, p + 8 + len)) !== b.readUInt32BE(p + 8 + len)
    ) {
      fail('bad PNG chunk checksum');
    }
    if (first) {
      if (type !== 'IHDR' || len !== 13) fail('PNG does not start with IHDR');
      width = b.readUInt32BE(p + 8);
      height = b.readUInt32BE(p + 12);
    } else if (type === 'IHDR') {
      fail('second PNG IHDR');
    }
    if (type === 'IDAT') sawData = true;
    p += 12 + len;
    if (type === 'IEND') {
      if (len !== 0) fail('bad PNG IEND');
      onlyPadding(b, p, 'PNG');
      break;
    }
  }
  if (!sawData) fail('PNG without image data');
  return { type: 'image/png', width, height };
}

const isSof = (m: number) =>
  m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;

/** Walks one JPEG from SOI to EOI; returns the offset after EOI and the frame size. */
function walkJpeg(b: Buffer, start: number) {
  if (b[start] !== 0xff || b[start + 1] !== 0xd8) fail('bad JPEG start');
  let p = start + 2;
  let width = 0;
  let height = 0;
  let sawScan = false;
  for (;;) {
    need(b, p + 2, 'JPEG');
    if (b[p] !== 0xff) fail('bad JPEG marker');
    while (b[p] === 0xff) p++; // fill bytes
    need(b, p + 1, 'JPEG');
    const marker = b[p++];
    if (marker === 0xd9) {
      if (!sawScan || !width || !height) fail('JPEG without image data');
      return { end: p, width, height };
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0x00 || marker === 0xd8) fail('bad JPEG marker');
    need(b, p + 2, 'JPEG segment');
    const len = b.readUInt16BE(p);
    if (len < 2) fail('bad JPEG segment length');
    need(b, p + len, 'JPEG segment');
    if (isSof(marker)) {
      if (len < 8) fail('bad JPEG frame header');
      height = b.readUInt16BE(p + 3);
      width = b.readUInt16BE(p + 5);
    }
    p += len;
    if (marker === 0xda) {
      if (!width) fail('JPEG scan before its frame header');
      sawScan = true;
      // Entropy-coded data runs to the next marker that is not a stuffed 0xFF00 or a restart.
      for (;;) {
        p = b.indexOf(0xff, p);
        if (p < 0 || p + 1 >= b.length) fail('JPEG without end marker');
        const next = b[p + 1];
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) p += 2;
        else if (next === 0xff) p += 1;
        else break;
      }
    }
  }
}

function checkJpeg(b: Buffer): ImageInfo {
  const first = walkJpeg(b, 0);
  let p = first.end;
  // Multi-picture JPEGs (MPF, e.g. some phone cameras) store more JPEGs right after the first.
  while (p + 1 < b.length && b[p] === 0xff && b[p + 1] === 0xd8) {
    p = walkJpeg(b, p).end;
  }
  onlyPadding(b, p, 'JPEG');
  return { type: 'image/jpeg', width: first.width, height: first.height };
}

function skipGifSubBlocks(b: Buffer, p: number): number {
  for (;;) {
    need(b, p + 1, 'GIF block');
    const n = b[p++];
    if (n === 0) return p;
    p += n;
  }
}

function checkGif(b: Buffer): ImageInfo {
  need(b, 13, 'GIF header');
  const width = b.readUInt16LE(6);
  const height = b.readUInt16LE(8);
  const flags = b[10];
  let p = 13;
  if (flags & 0x80) p += 3 * (1 << ((flags & 7) + 1));
  let frames = 0;
  for (;;) {
    need(b, p + 1, 'GIF');
    const block = b[p++];
    if (block === 0x3b) {
      onlyPadding(b, p, 'GIF');
      break;
    }
    if (block === 0x21) {
      need(b, p + 1, 'GIF extension');
      p = skipGifSubBlocks(b, p + 1);
    } else if (block === 0x2c) {
      need(b, p + 9, 'GIF image descriptor');
      // Every frame must lie inside the logical screen: the size was read from the screen alone,
      // so a 30 000 x 30 000 frame passed as 1 x 1 (RCE-10).
      const left = b.readUInt16LE(p);
      const top = b.readUInt16LE(p + 2);
      const fw = b.readUInt16LE(p + 4);
      const fh = b.readUInt16LE(p + 6);
      if (!fw || !fh) fail('GIF frame without a size');
      if (left + fw > width || top + fh > height)
        fail(`GIF frame (${fw} x ${fh} at ${left},${top}) outside the image`);
      const local = b[p + 8];
      p += 9;
      if (local & 0x80) p += 3 * (1 << ((local & 7) + 1));
      need(b, p + 1, 'GIF image data');
      p = skipGifSubBlocks(b, p + 1);
      frames += 1;
    } else {
      fail('bad GIF block');
    }
  }
  if (!frames) fail('GIF without image data');
  return { type: 'image/gif', width, height };
}

function checkWebp(b: Buffer): ImageInfo {
  const riffSize = b.readUInt32LE(4);
  if (riffSize + 8 !== b.length)
    fail('WEBP size field does not match the file');
  let p = 12;
  let width = 0;
  let height = 0;
  let sawImage = false;
  for (let first = true; p < b.length; first = false) {
    need(b, p + 8, 'WEBP chunk');
    const fourcc = b.toString('latin1', p, p + 4);
    const len = b.readUInt32LE(p + 4);
    const data = p + 8;
    if (!/^[A-Za-z0-9 ]{4}$/.test(fourcc)) fail('bad WEBP chunk type');
    need(b, data + len, 'WEBP chunk');
    if (fourcc === 'VP8 ' || fourcc === 'VP8L' || fourcc === 'ANMF')
      sawImage = true;
    if (first) {
      if (fourcc === 'VP8 ') {
        if (len < 10) fail('bad VP8 header');
        if (
          b[data + 3] !== 0x9d ||
          b[data + 4] !== 0x01 ||
          b[data + 5] !== 0x2a
        )
          fail('bad VP8 start code');
        width = b.readUInt16LE(data + 6) & 0x3fff;
        height = b.readUInt16LE(data + 8) & 0x3fff;
      } else if (fourcc === 'VP8L') {
        if (len < 5 || b[data] !== 0x2f) fail('bad VP8L header');
        const bits = b.readUInt32LE(data + 1);
        width = (bits & 0x3fff) + 1;
        height = ((bits >>> 14) & 0x3fff) + 1;
      } else if (fourcc === 'VP8X') {
        if (len < 10) fail('bad VP8X header');
        width = b.readUIntLE(data + 4, 3) + 1;
        height = b.readUIntLE(data + 7, 3) + 1;
      } else {
        fail('WEBP does not start with an image chunk');
      }
    }
    p = data + len + (len & 1);
  }
  if (p !== b.length) fail('WEBP chunk past the end');
  if (!sawImage) fail('WEBP without image data');
  return { type: 'image/webp', width, height };
}

// Markup a browser would run if the file were ever served as HTML or SVG: HTML documents, script
// and plugin elements, and event-handler attributes. A plain `<svg` is allowed on purpose: C2PA
// provenance data (e.g. in AI-generated PNGs) embeds a passive SVG icon.
const ACTIVE_CONTENT = new RegExp(
  '<(?:html|head|body|script|iframe|frame|object|embed|!doctype|\\?php)[\\s>/]' +
    '|<[a-z][\\w:-]*(?:\\s[^<>]{0,300}?)?\\son[a-z]{3,}\\s*=',
  'i',
);

/** Identifies and checks the whole file. Never throws. */
export function inspectImage(buf: Buffer): ImageCheck {
  try {
    let info: ImageInfo;
    if (
      buf.length >= 3 &&
      buf[0] === 0xff &&
      buf[1] === 0xd8 &&
      buf[2] === 0xff
    ) {
      info = checkJpeg(buf);
    } else if (
      buf.length >= 8 &&
      buf
        .subarray(0, 8)
        .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    ) {
      info = checkPng(buf);
    } else if (
      buf.length >= 6 &&
      ['GIF87a', 'GIF89a'].includes(buf.toString('latin1', 0, 6))
    ) {
      info = checkGif(buf);
    } else if (
      buf.length >= 12 &&
      buf.toString('latin1', 0, 4) === 'RIFF' &&
      buf.toString('latin1', 8, 12) === 'WEBP'
    ) {
      info = checkWebp(buf);
    } else {
      return { ok: false, reason: 'not a jpeg, png, webp or gif image' };
    }
    const { width, height } = info;
    if (!width || !height) fail('image without a size');
    if (
      width > MAX_IMAGE_SIDE ||
      height > MAX_IMAGE_SIDE ||
      width * height > MAX_IMAGE_PIXELS
    ) {
      fail(`image too large (${width} x ${height} pixels)`);
    }
    if (ACTIVE_CONTENT.test(buf.toString('latin1')))
      fail('image contains markup');
    return { ok: true, ...info };
  } catch (e) {
    if (e instanceof BadImage) return { ok: false, reason: e.message };
    // A RangeError from a Buffer read is a truncated or malformed file, never a server fault.
    return { ok: false, reason: 'malformed image' };
  }
}

/** The checked type of the file, or undefined if it is not an acceptable image. */
export function sniffImage(buf: Buffer): ImageType | undefined {
  const check = inspectImage(buf);
  return check.ok ? check.type : undefined;
}
