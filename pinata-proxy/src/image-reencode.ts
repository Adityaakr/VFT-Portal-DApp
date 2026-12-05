import sharp, { cache, concurrency, OutputInfo } from 'sharp';
import { ImageType, inspectImage, MAX_IMAGE_PIXELS } from './image-check';

// One image at a time per worker thread and no cache: the service decodes at most
// MAX_CONCURRENT_UPLOADS images at once and keeps nothing after.
cache(false);
concurrency(1);

/** Longest a decode and encode may take. */
export const REENCODE_TIMEOUT_SECONDS = 10;
/** Largest re-encoded file accepted (the upload limit is 5 MiB; a lossless encode may grow). */
export const MAX_REENCODED_BYTES = 8 * 1024 * 1024;

export type Reencoded = {
  buffer: Buffer;
  type: 'image/webp';
  width: number;
  height: number;
};

export class ReencodeError extends Error {}

/**
 * Decodes the image and encodes its pixels again as WebP, so what is pinned holds pixels only
 * (re-check 2026-12-04, RCE-10). A pattern filter cannot list every markup a browser runs, and a
 * well-formed file could also be a script or carry an archive in a chunk; a fresh encode drops
 * comments, metadata, ancillary chunks and anything after the image. Only the first frame of an
 * animation is kept; EXIF orientation is applied first. PNG and GIF become lossless WebP, JPEG and
 * WebP lossy WebP at quality 90. The input is capped at 16 megapixels before decoding (also
 * checked by `inspectImage`), and the output must pass `inspectImage` itself.
 */
export async function reencodeImage(
  input: Buffer,
  type: ImageType,
): Promise<Reencoded> {
  let out: { data: Buffer; info: OutputInfo };
  try {
    const lossless = type === 'image/png' || type === 'image/gif';
    out = await sharp(input, {
      limitInputPixels: MAX_IMAGE_PIXELS,
      animated: false,
      failOn: 'error',
    })
      .rotate()
      .timeout({ seconds: REENCODE_TIMEOUT_SECONDS })
      .webp(
        lossless
          ? { lossless: true, effort: 4 }
          : { quality: 90, effort: 4, smartSubsample: true },
      )
      .toBuffer({ resolveWithObject: true });
  } catch (e) {
    throw new ReencodeError(
      `the image could not be decoded (${String((e as Error)?.message ?? e).slice(0, 120)})`,
    );
  }
  if (out.data.length > MAX_REENCODED_BYTES)
    throw new ReencodeError('the image is too large once converted');
  const check = inspectImage(out.data);
  if (check.ok === false || check.type !== 'image/webp')
    throw new ReencodeError('the converted image did not pass the image check');
  return {
    buffer: out.data,
    type: 'image/webp',
    width: out.info.width,
    height: out.info.height,
  };
}
