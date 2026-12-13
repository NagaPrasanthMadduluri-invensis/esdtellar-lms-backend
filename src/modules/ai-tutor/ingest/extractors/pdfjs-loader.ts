/**
 * Loads `pdfjs-dist` (legacy build, the Node-compatible one) — the same library
 * and version v2 renders PDFs with, so page numbers match exactly (02 §5).
 *
 * pdfjs-dist ships ES modules only. The server is CommonJS, so it is loaded
 * with Node's own `require` (Node ≥ 22.12 can require an ES module without
 * top-level await). `process.getBuiltinModule` reaches the REAL `node:module`
 * even under Jest, whose own require cannot load ES modules. Resolution order: the normal node_modules lookup (and NODE_PATH), then
 * `TUTOR_PDFJS_DIR` — a directory whose node_modules holds pdfjs-dist, for a
 * machine where the dependency is installed outside the project.
 *
 * Returns null when it cannot be loaded; the ingester then marks PDFs
 * 'failed' with a plain reason instead of crashing the worker.
 */
import { join } from 'node:path';

import { nativeCreateRequire } from '../native-require';

/** The small part of the pdf.js API the extractor uses. */
export interface PdfTextItem {
  str?: string;
  transform?: number[];
  width?: number;
  height?: number;
}
export interface PdfViewport {
  width: number;
  height: number;
}
export interface PdfPageProxy {
  /** The page box in PDF points: [x0, y0, x1, y1]. */
  view: number[];
  getTextContent(): Promise<{ items: PdfTextItem[] }>;
  getOperatorList(): Promise<{ fnArray: number[]; argsArray: unknown[] }>;
  getViewport(params: { scale: number }): PdfViewport;
  render(params: { canvasContext: unknown; viewport: PdfViewport }): { promise: Promise<void> };
  cleanup(): void;
}
/**
 * pdf.js's own canvas factory: in Node it uses `@napi-rs/canvas` (an optional
 * dependency of pdfjs-dist, installed with it). Used only to draw a page as a
 * picture for the vision model; text reading never needs it.
 */
export interface PdfCanvasFactory {
  create(width: number, height: number): { canvas: { encode(format: 'jpeg' | 'png', quality?: number): Promise<Buffer> }; context: unknown };
  destroy(canvasAndContext: unknown): void;
}
export interface PdfDocumentProxy {
  numPages: number;
  getPage(n: number): Promise<PdfPageProxy>;
  destroy(): Promise<void>;
  canvasFactory?: PdfCanvasFactory;
}
export interface PdfJs {
  version: string;
  OPS: Record<string, number>;
  getDocument(params: Record<string, unknown>): { promise: Promise<PdfDocumentProxy> };
}

const ENTRY = 'pdfjs-dist/legacy/build/pdf.mjs';

let cached: PdfJs | null | undefined;

export function loadPdfJs(): PdfJs | null {
  if (cached !== undefined) return cached;
  const createRequire = nativeCreateRequire();
  const attempts: Array<() => unknown> = [() => createRequire(__filename)(ENTRY)];
  const dir = process.env.TUTOR_PDFJS_DIR;
  if (dir) attempts.push(() => createRequire(join(dir, 'noop.js'))(ENTRY));
  for (const attempt of attempts) {
    try {
      const mod = attempt() as PdfJs & { default?: PdfJs };
      const lib = mod && typeof mod.getDocument === 'function' ? mod : mod?.default;
      if (lib && typeof lib.getDocument === 'function') {
        cached = lib;
        return lib;
      }
    } catch {
      /* try the next location */
    }
  }
  cached = null;
  return null;
}
