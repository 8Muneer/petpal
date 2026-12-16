// ─────────────────────────────────────────────────────────────────────────────
//  Server-side image normalization (Phase B)
//
//  Every image is decoded and re-encoded here before it is sent to Gemini.
//  Decoding the real bytes (instead of trusting the Content-Type header) means:
//    • only actual JPEG/PNG/WebP images are accepted — SVG, TIFF, GIF, HEIC,
//      malformed and truncated files are rejected;
//    • decompression bombs are refused from the header, before any pixel is
//      decoded (declared pixel count, dimensions and aspect ratio are checked
//      first; libvips also enforces the pixel limit while decoding);
//    • the output is always a ≤1024 px JPEG with no metadata (EXIF, GPS, ICC
//      profiles and comments are dropped), so the Gemini token cost of an image
//      is bounded no matter what was uploaded.
//
//  sharp (libvips) is the de-facto production image library for Node; its
//  prebuilt binaries cover the Cloud Functions Linux runtime. The in-process
//  cache is off and decoding is single-threaded per call, to keep memory and
//  CPU predictable inside a 512 MB function instance.
// ─────────────────────────────────────────────────────────────────────────────

const sharp = require('sharp');

sharp.cache(false);
sharp.concurrency(1);

const IMAGE_LIMITS = Object.freeze({
  maxInputBytes: 10 * 1024 * 1024, // same cap storage.rules puts on uploads
  maxInputPixels: 40_000_000, // ~ 8000 × 5000; anything larger is refused unread
  maxInputDimension: 12_000,
  minDimension: 64, // too small to compare animals meaningfully
  maxAspectRatio: 3, // pet photos fit well inside 3:1; extreme strips inflate tokens
  outputMaxDimension: 1024, // same size the app's picker produces
  outputQuality: 85,
  timeoutSeconds: 10,
});

const VERIFICATION_IMAGE_LIMITS = Object.freeze({
  ...IMAGE_LIMITS,
  maxInputBytes: 3 * 1024 * 1024, // what submitProviderVerification accepts per image
  minDimension: 200, // smaller can't show a readable document or face
  outputMaxDimension: 2048,
  outputQuality: 90,
});

const ACCEPTED_FORMATS = ['jpeg', 'png', 'webp'];

class ImageRejectedError extends Error {
  constructor(reason) {
    super(`image rejected: ${reason}`);
    this.name = 'ImageRejectedError';
    this.reason = reason;
  }
}

/**
 * Validates and normalizes raw image bytes for Gemini.
 * Resolves to `{ data: base64 JPEG, mimeType: 'image/jpeg', width, height, bytes }`
 * or rejects with an ImageRejectedError naming the reason.
 */
async function normalizeImage(buffer) {
  const { data, info } = await reencode(buffer, IMAGE_LIMITS);
  return {
    data: data.toString('base64'),
    mimeType: 'image/jpeg',
    width: info.width,
    height: info.height,
    bytes: data.length,
  };
}

/**
 * Phase D: identity documents (ID photo, live selfie). Same decoding and
 * bomb checks as normalizeImage, but kept large enough to read an ID card
 * (≤ 2048 px, quality 90). Re-encoding drops all metadata — EXIF, GPS
 * location, device details — which an ID photo has no reason to keep.
 * Resolves to `{ buf, contentType: 'image/jpeg', width, height }`.
 */
async function normalizeVerificationImage(buffer) {
  const { data, info } = await reencode(buffer, VERIFICATION_IMAGE_LIMITS);
  return { buf: data, contentType: 'image/jpeg', width: info.width, height: info.height };
}

/** Decode-validate-re-encode shared by both: a metadata-free JPEG. */
async function reencode(buffer, LIMITS) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new ImageRejectedError('empty');
  if (buffer.length > LIMITS.maxInputBytes) throw new ImageRejectedError('too_large');

  const options = {
    limitInputPixels: LIMITS.maxInputPixels,
    failOn: 'truncated',
    sequentialRead: true,
    pages: 1, // first frame only
  };

  // Header only: reading metadata decodes no pixels, so it runs without the
  // pixel limit — that lets the explicit size checks below name the real
  // reason. The limit applies to the actual decode further down.
  let meta;
  try {
    meta = await sharp(buffer, { ...options, limitInputPixels: false }).metadata();
  } catch (_) {
    throw new ImageRejectedError('undecodable');
  }
  if (!ACCEPTED_FORMATS.includes(meta.format)) throw new ImageRejectedError('unsupported_format');

  const { width, height } = meta;
  if (!width || !height) throw new ImageRejectedError('undecodable');
  if (width > LIMITS.maxInputDimension || height > LIMITS.maxInputDimension ||
      width * height > LIMITS.maxInputPixels) {
    throw new ImageRejectedError('too_many_pixels');
  }
  if (Math.min(width, height) < LIMITS.minDimension) throw new ImageRejectedError('too_small');
  if (Math.max(width, height) / Math.min(width, height) > LIMITS.maxAspectRatio) {
    throw new ImageRejectedError('extreme_aspect_ratio');
  }

  try {
    const { data, info } = await sharp(buffer, options)
      .rotate() // apply EXIF orientation, then the orientation tag is dropped with the rest
      .resize({
        width: LIMITS.outputMaxDimension,
        height: LIMITS.outputMaxDimension,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .jpeg({ quality: LIMITS.outputQuality })
      .timeout({ seconds: LIMITS.timeoutSeconds })
      .toBuffer({ resolveWithObject: true });
    return { data, info };
  } catch (_) {
    throw new ImageRejectedError('undecodable');
  }
}

module.exports = { normalizeImage, normalizeVerificationImage, ImageRejectedError, IMAGE_LIMITS, VERIFICATION_IMAGE_LIMITS };
