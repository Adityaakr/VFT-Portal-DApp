import {
  gif,
  gifComment,
  jpeg,
  png,
  pngChunk,
  webpLossless,
  webpLossy,
} from './__fixtures__/images';
import { inspectImage, MAX_IMAGE_SIDE, sniffImage } from './image-check';

const reason = (buf: Buffer) => {
  const r = inspectImage(buf);
  return r.ok === false ? r.reason : 'ok';
};
const HTML = Buffer.from(
  '<html><body><script>alert(document.domain)</script></body></html>',
);
// A local file header of a ZIP archive, as in a PNG/ZIP polyglot.
const ZIP = Buffer.concat([
  Buffer.from('PK\x03\x04', 'latin1'),
  Buffer.alloc(26),
  Buffer.from('a.js'),
]);

describe('inspectImage accepts well-formed images', () => {
  it.each([
    ['png', png(3, 2), 'image/png', 3, 2],
    ['jpeg', jpeg(640, 480), 'image/jpeg', 640, 480],
    ['gif', gif(16, 9), 'image/gif', 16, 9],
    ['webp lossless', webpLossless(100, 50), 'image/webp', 100, 50],
    ['webp lossy', webpLossy(300, 200), 'image/webp', 300, 200],
  ])('%s', (_name, buf, type, width, height) => {
    expect(inspectImage(buf as Buffer)).toEqual({
      ok: true,
      type,
      width,
      height,
    });
    expect(sniffImage(buf as Buffer)).toBe(type);
  });

  it('tolerates zero padding, a multi-picture JPEG and ordinary metadata', () => {
    expect(reason(Buffer.concat([png(), Buffer.alloc(16)]))).toBe('ok');
    expect(reason(Buffer.concat([jpeg(), jpeg(1, 1)]))).toBe('ok');
    const xmp = pngChunk(
      'iTXt',
      Buffer.from(
        'XML:com.adobe.xmp\0\0\0\0\0<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"></x:xmpmeta>',
        'latin1',
      ),
    );
    expect(reason(png(2, 2, [xmp]))).toBe('ok');
  });
});

describe('inspectImage refuses polyglots and lies (P4B-10)', () => {
  it('JPEG magic followed by HTML', () => {
    expect(
      reason(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), HTML])),
    ).not.toBe('ok');
    expect(reason(Buffer.concat([jpeg(), HTML]))).toBe(
      'data after the JPEG end',
    );
  });

  it('GIF that is also JavaScript', () => {
    // The classic GIF/JS polyglot: the width bytes are "/*", so the header is a JS comment.
    const polyglot = Buffer.concat([
      Buffer.from('GIF89a/*\x0a\x00\x00\x00\x00', 'latin1'),
      Buffer.from('*/=alert(document.domain);/*', 'latin1'),
    ]);
    expect(reason(polyglot)).not.toBe('ok');
    expect(reason(gif(0x2a2f, 10))).toMatch(/too large/);
    expect(reason(Buffer.concat([gif(), Buffer.from('alert(1)')]))).toBe(
      'data after the GIF end',
    );
    expect(reason(gif(2, 2, [gifComment('<script>alert(1)</script>')]))).toBe(
      'image contains markup',
    );
  });

  it('PNG with a ZIP (or anything) appended, or markup inside a chunk', () => {
    expect(reason(Buffer.concat([png(), ZIP]))).toBe('data after the PNG end');
    expect(
      reason(
        png(2, 2, [pngChunk('tEXt', Buffer.from('c\0<svg onload=alert(1)>'))]),
      ),
    ).toBe('image contains markup');
    expect(
      reason(png(2, 2, [pngChunk('tEXt', Buffer.from('c\0<!DOCTYPE html>'))])),
    ).toBe('image contains markup');
  });

  it('WEBP whose RIFF size does not match, or with trailing data', () => {
    const good = webpLossless();
    const wrong = Buffer.from(good);
    wrong.writeUInt32LE(good.length + 100, 4);
    expect(reason(wrong)).toBe('WEBP size field does not match the file');
    expect(reason(Buffer.concat([good, Buffer.from('\x7fELF')]))).toBe(
      'WEBP size field does not match the file',
    );
    // The ELF payload declared inside the RIFF container is still not an image chunk.
    const elf = Buffer.concat([
      Buffer.from('RIFF', 'latin1'),
      Buffer.alloc(4),
      Buffer.from('WEBP\x7fELF', 'latin1'),
      Buffer.alloc(8),
    ]);
    elf.writeUInt32LE(elf.length - 8, 4);
    expect(reason(elf)).not.toBe('ok');
  });

  it('pixel bombs and empty sizes', () => {
    expect(reason(png(30000, 30000))).toBe(
      'image too large (30000 x 30000 pixels)',
    );
    expect(reason(png(MAX_IMAGE_SIDE + 1, 1))).toMatch(/too large/);
    expect(reason(png(8000, 8000))).toMatch(/too large/); // 64 MP > 16 MP
    // RCE-10: 16 megapixels at most (was 40).
    expect(reason(png(MAX_IMAGE_SIDE, 4000))).toMatch(/too large/);
    expect(reason(png(MAX_IMAGE_SIDE, 1953))).toBe('ok');
    expect(reason(png(4000, 4000))).toBe('ok');
    expect(reason(png(0, 5))).toBe('image without a size');
    expect(reason(webpLossless(10000, 10000))).toMatch(/too large/);
  });

  it('broken structure: truncation, bad checksums, missing parts, plain text', () => {
    const p = png();
    expect(reason(p.subarray(0, p.length - 5))).not.toBe('ok');
    const crc = Buffer.from(p);
    crc[crc.length - 20] ^= 1;
    expect(reason(crc)).not.toBe('ok');
    const j = jpeg();
    expect(reason(j.subarray(0, j.length - 2))).toBe('JPEG without end marker');
    expect(reason(gif().subarray(0, 30))).not.toBe('ok');
    expect(
      reason(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')),
    ).toBe('not a jpeg, png, webp or gif image');
    expect(reason(Buffer.alloc(0))).not.toBe('ok');
    for (let n = 0; n < p.length; n++)
      expect(() => inspectImage(p.subarray(0, n))).not.toThrow();
  });
});
