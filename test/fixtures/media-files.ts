/**
 * Synthetic pictures, PDFs and sounds for the tutor's vision / speech tests.
 * Everything is made here (no real course file is used):
 *  - `pngHeader`: the first bytes of a PNG of a given size (enough for the
 *    size checks; not a picture anything can draw);
 *  - `jpeg`: a real JPEG of flat colour, drawn with @napi-rs/canvas (the
 *    optional dependency pdf.js installs); null where it is not installed;
 *  - `buildPdf`: a minimal valid PDF written by hand — Helvetica text lines and
 *    optional JPEG pictures per page, with a correct xref table;
 *  - `tone`: an MP3 of a sine tone made with ffmpeg; null without ffmpeg.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** PNG signature + IHDR declaring `width` × `height` (+ IEND). */
export function pngHeader(width: number, height: number, salt = 0): Buffer {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr[16] = 8; // bit depth
  ihdr[17] = 2; // RGB
  const end = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  // `salt` makes otherwise equal headers differ (different content hashes).
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr, Buffer.from([salt & 0xff]), end]);
}

type Canvas = { createCanvas(w: number, h: number): { getContext(t: '2d'): { fillStyle: string; fillRect(x: number, y: number, w: number, h: number): void }; encodeSync(f: 'jpeg', q?: number): Buffer } };

function canvas(): Canvas | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('@napi-rs/canvas') as Canvas;
  } catch {
    return null;
  }
}

/** A real JPEG of `colour` with a darker band (so it is not blank), or null without @napi-rs/canvas. */
export function jpeg(width: number, height: number, colour = '#336699'): Buffer | null {
  const c = canvas();
  if (!c) return null;
  const cv = c.createCanvas(width, height);
  const ctx = cv.getContext('2d');
  ctx.fillStyle = colour;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#111111';
  ctx.fillRect(Math.floor(width / 8), Math.floor(height / 3), Math.floor(width * 0.75), Math.floor(height / 6));
  return cv.encodeSync('jpeg', 85);
}

export type PdfTextLine = { text: string; size: number; y: number; x?: number };
export interface PdfPicture {
  jpeg: Buffer;
  /** Pixel size of the JPEG. */
  w: number;
  h: number;
  /** Where it is drawn, in points (612 × 792 page). */
  x: number;
  y: number;
  dw: number;
  dh: number;
}
export type PdfPage = PdfTextLine[] | { lines?: PdfTextLine[]; pictures?: PdfPicture[] };

/** A minimal valid PDF: one content stream per page, text in Helvetica, JPEG pictures as image XObjects. */
export function buildPdf(pages: PdfPage[]): Uint8Array {
  const objs: Buffer[] = [];
  const add = (b: Buffer | string) => {
    objs.push(Buffer.isBuffer(b) ? b : Buffer.from(b, 'latin1'));
    return objs.length;
  };
  add(''); // 1 catalog
  add(''); // 2 pages
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'); // 3
  const kids: number[] = [];
  const esc = (t: string) => t.replace(/([\\()])/g, '\\$1');
  for (const p of pages) {
    const page = Array.isArray(p) ? { lines: p, pictures: [] } : { lines: p.lines ?? [], pictures: p.pictures ?? [] };
    const xobjects: string[] = [];
    let content = '';
    page.pictures.forEach((pic, i) => {
      const id = add(Buffer.concat([
        Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${pic.w} /Height ${pic.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${pic.jpeg.length} >>\nstream\n`, 'latin1'),
        pic.jpeg,
        Buffer.from('\nendstream', 'latin1'),
      ]));
      xobjects.push(`/Im${i} ${id} 0 R`);
      content += `q ${pic.dw} 0 0 ${pic.dh} ${pic.x} ${pic.y} cm /Im${i} Do Q\n`;
    });
    content += page.lines.map((l) => `BT /F1 ${l.size} Tf 1 0 0 1 ${l.x ?? 72} ${l.y} Tm (${esc(l.text)}) Tj ET`).join('\n');
    const contentId = add(`<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`);
    const xo = xobjects.length ? ` /XObject << ${xobjects.join(' ')} >>` : '';
    kids.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >>${xo} >> /Contents ${contentId} 0 R >>`));
  }
  objs[0] = Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1');
  objs[1] = Buffer.from(`<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`, 'latin1');
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')];
  let pos = parts[0].length;
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), o, Buffer.from('\nendobj\n', 'latin1')]);
    offsets.push(pos);
    parts.push(b);
    pos += b.length;
  });
  parts.push(Buffer.from(
    `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`
    + `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${pos}\n%%EOF\n`, 'latin1'));
  return new Uint8Array(Buffer.concat(parts));
}

/** An ffmpeg binary, or null (FFMPEG_PATH, then PATH, then ~/.local/bin). */
export function findFfmpeg(): string | null {
  for (const candidate of [process.env.FFMPEG_PATH, 'ffmpeg', `${process.env.HOME}/.local/bin/ffmpeg`]) {
    if (!candidate) continue;
    try {
      execFileSync(candidate, ['-version'], { stdio: 'ignore' });
      return candidate;
    } catch { /* next */ }
  }
  return null;
}

/** `seconds` of a sine tone as an MP3 (stereo 44.1 kHz, like a narration export), or null without ffmpeg. */
export function tone(seconds: number, frequency = 440): Buffer | null {
  const ff = findFfmpeg();
  if (!ff) return null;
  const dir = mkdtempSync(join(tmpdir(), 'tutor-tone-'));
  try {
    const out = join(dir, 'tone.mp3');
    execFileSync(ff, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=${frequency}:duration=${seconds}`, '-ac', '2', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', '64k', out]);
    return readFileSync(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
