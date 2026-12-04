// Minimal, structurally valid images for the tests (built here, so no binary files in the repo).
import * as zlib from 'zlib';

const u32be = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};
const u16le = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
};
const u32le = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
};

export function pngChunk(type: string, data: Buffer = Buffer.alloc(0)): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  return Buffer.concat([
    u32be(data.length),
    body,
    u32be((zlib as any).crc32(body)),
  ]);
}

export const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

/** Grey 8-bit PNG; the pixel data is only real for small sizes (the header is what is checked). */
export function png(width = 2, height = 2, extraChunks: Buffer[] = []): Buffer {
  const ihdr = Buffer.concat([
    u32be(width),
    u32be(height),
    Buffer.from([8, 0, 0, 0, 0]),
  ]);
  const rows = width * height <= 1_000_000 ? (width + 1) * height : 16;
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    ...extraChunks,
    pngChunk('IDAT', zlib.deflateSync(Buffer.alloc(rows))),
    pngChunk('IEND'),
  ]);
}

const seg = (marker: number, data: Buffer) =>
  Buffer.concat([
    Buffer.from([0xff, marker]),
    Buffer.from([(data.length + 2) >> 8, (data.length + 2) & 0xff]),
    data,
  ]);

/** Baseline JPEG skeleton: SOI, APP0, SOF0, SOS, entropy bytes (with stuffing and a restart), EOI. */
export function jpeg(
  width = 2,
  height = 2,
  entropy = Buffer.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56]),
): Buffer {
  const app0 = Buffer.concat([
    Buffer.from('JFIF\0', 'latin1'),
    Buffer.from([1, 1, 0, 0, 1, 0, 1, 0, 0]),
  ]);
  const sof0 = Buffer.from([
    8,
    height >> 8,
    height & 0xff,
    width >> 8,
    width & 0xff,
    1,
    1,
    0x11,
    0,
  ]);
  const sos = Buffer.from([1, 1, 0x00, 0, 63, 0]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    seg(0xe0, app0),
    seg(0xc0, sof0),
    seg(0xda, sos),
    entropy,
    Buffer.from([0xff, 0xd9]),
  ]);
}

/** One-frame GIF89a with a two-colour global palette. */
export function gif(width = 2, height = 2, extensions: Buffer[] = []): Buffer {
  return Buffer.concat([
    Buffer.from('GIF89a', 'latin1'),
    u16le(width),
    u16le(height),
    Buffer.from([0x80, 0, 0]),
    Buffer.from([0, 0, 0, 255, 255, 255]),
    ...extensions,
    Buffer.from([0x2c]),
    u16le(0),
    u16le(0),
    u16le(width),
    u16le(height),
    Buffer.from([0]),
    Buffer.from([2, 2, 0x4c, 0x01, 0]),
    Buffer.from([0x3b]),
  ]);
}

/** A GIF comment extension carrying `text`. */
export const gifComment = (text: string) => {
  const data = Buffer.from(text, 'latin1');
  if (data.length > 255) throw new Error('comment too long');
  return Buffer.concat([
    Buffer.from([0x21, 0xfe, data.length]),
    data,
    Buffer.from([0]),
  ]);
};

const riff = (chunks: Buffer[]) => {
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), ...chunks]);
  return Buffer.concat([
    Buffer.from('RIFF', 'latin1'),
    u32le(body.length),
    body,
  ]);
};
const webpChunk = (fourcc: string, data: Buffer) =>
  Buffer.concat([
    Buffer.from(fourcc, 'latin1'),
    u32le(data.length),
    data,
    data.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0),
  ]);

/** Lossless WEBP header (VP8L). */
export function webpLossless(width = 2, height = 2): Buffer {
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  return riff([
    webpChunk(
      'VP8L',
      Buffer.concat([Buffer.from([0x2f]), u32le(bits), Buffer.alloc(4)]),
    ),
  ]);
}

/** Lossy WEBP header (VP8). */
export function webpLossy(width = 2, height = 2): Buffer {
  return riff([
    webpChunk(
      'VP8 ',
      Buffer.concat([
        Buffer.from([0x10, 0x02, 0x00, 0x9d, 0x01, 0x2a]),
        u16le(width),
        u16le(height),
        Buffer.alloc(8),
      ]),
    ),
  ]);
}
