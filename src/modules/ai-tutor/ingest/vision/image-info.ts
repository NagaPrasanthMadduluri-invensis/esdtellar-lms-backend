/**
 * What a picture file is and how big, from its first bytes only. Pure; no
 * decoding (so a decompression bomb is refused by its declared size before
 * anything is sent anywhere).
 *
 * The vision model takes PNG, JPEG, WebP and GIF. Other formats (SVG, BMP,
 * TIFF, AVIF, HEIC, ICO) are recognised so the reason can say so.
 */

export type ImageFormat = 'png' | 'jpeg' | 'webp' | 'gif' | 'svg' | 'bmp' | 'tiff' | 'other';

export interface ImageInfo {
  format: ImageFormat;
  /** 0 when the header does not say (an SVG). */
  width: number;
  height: number;
}

/** Formats sent to the vision model, with their MIME type. */
export const SENDABLE: Partial<Record<ImageFormat, string>> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

/** Picture file extensions looked for in packages and pages. */
export const PICTURE_EXT = /\.(?:png|jpe?g|gif|webp|svg|bmp|tiff?|avif)$/i;

function jpegSize(b: Buffer): { width: number; height: number } | null {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = b[i + 1];
    if (marker === 0xff) {
      i++;
      continue;
    }
    // Standalone markers carry no length.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const len = b.readUInt16BE(i + 2);
    // SOF0–SOF15 except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    }
    if (len < 2) return null;
    i += 2 + len;
  }
  return null;
}

function webpSize(b: Buffer): { width: number; height: number } | null {
  const chunk = b.toString('ascii', 12, 16);
  if (chunk === 'VP8 ' && b.length >= 30) return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  if (chunk === 'VP8L' && b.length >= 25) {
    const bits = b.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8X' && b.length >= 30) {
    return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
  }
  return null;
}

/** The format and declared size of a picture, or null when the bytes are not a picture it knows. */
export function imageInfo(bytes: Buffer): ImageInfo | null {
  const b = bytes;
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47 && b.toString('ascii', 12, 16) === 'IHDR') {
    return { format: 'png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    const s = jpegSize(b);
    return s ? { format: 'jpeg', ...s } : null;
  }
  if (b.length >= 10 && /^GIF8[79]a$/.test(b.toString('ascii', 0, 6))) {
    return { format: 'gif', width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  }
  if (b.length >= 16 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
    const s = webpSize(b);
    return s ? { format: 'webp', ...s } : null;
  }
  if (b.length >= 26 && b.toString('ascii', 0, 2) === 'BM') {
    return { format: 'bmp', width: Math.abs(b.readInt32LE(18)), height: Math.abs(b.readInt32LE(22)) };
  }
  if (b.length >= 4 && (b.toString('ascii', 0, 4) === 'II*\0' || b.toString('ascii', 0, 4) === 'MM\0*')) {
    return { format: 'tiff', width: 0, height: 0 };
  }
  const head = b.subarray(0, 512).toString('utf8').trimStart().toLowerCase();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return { format: 'svg', width: 0, height: 0 };
  if (b.length >= 12 && b.toString('ascii', 4, 8) === 'ftyp') return { format: 'other', width: 0, height: 0 }; // AVIF / HEIC
  return null;
}
