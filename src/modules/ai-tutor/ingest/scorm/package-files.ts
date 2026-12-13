/**
 * Read-only access to an extracted SCORM / xAPI package, with the limits of
 * v2 docs/ai-tutor/02 §10 (2,000 files / 200 MiB read per package) and a
 * per-file cap. Pure apart from the `PackageSource` it wraps: the worker gives
 * it R2 (`tenants/<org>/scorm/<dir>/`), tests give it a Map.
 *
 * Text files (HTML, XML, JSON, JS data files) are read for text; pictures
 * and sound files are downloaded only for the vision / speech step
 * (`binary`), with their own limits. Nothing read here is executed.
 */

/** Where the bytes come from. */
export interface PackageSource {
  /** Every file path in the package, relative to its root, forward slashes. */
  list(): Promise<string[]>;
  /** One file, never buffering more than `cap` bytes; null when absent. */
  read(path: string, cap: number): Promise<{ bytes: Buffer } | { tooLarge: true } | null>;
}

export interface PackageLimits {
  maxFiles: number;
  maxBytes: number;
  /** A web page or manifest. */
  maxPageBytes: number;
  /** A tool data file (Storyline data.js, Rise runtime-data.js, H5P content.json). */
  maxDataBytes: number;
}

export const PACKAGE_LIMITS: PackageLimits = {
  maxFiles: 2000,
  maxBytes: 200 * 1024 * 1024,
  maxPageBytes: 5 * 1024 * 1024,
  maxDataBytes: 64 * 1024 * 1024,
};

/** Why a file was not read. */
export type SkipReason = 'missing' | 'too_large' | 'limit';

/** Normalise a manifest href / zip path: no query, no fragment, no leading ./ or /. */
export function normalisePath(path: string): string {
  let p = path.replace(/\\/g, '/').replace(/[?#].*$/, '').trim();
  try {
    p = decodeURIComponent(p);
  } catch {
    // keep as written
  }
  const out: string[] = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return out.join('/');
}

/** Join a base directory (may be '' or end without '/') and a relative href. */
export function joinPath(base: string, href: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return href; // absolute URL: never a package file
  const b = normalisePath(base);
  return normalisePath(b ? `${b}/${href}` : href);
}

export function dirOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

/**
 * The package as the readers see it: a file list and a budgeted text reader.
 * Counts what was read and what was skipped, so the status can say so.
 */
export class PackageFiles {
  private readonly exact: Set<string>;
  private readonly byLower = new Map<string, string>();
  private readonly cache = new Map<string, string | null>();
  filesRead = 0;
  bytesRead = 0;
  /** Paths not read, and why. */
  readonly skipped = new Map<string, SkipReason>();
  /** Bytes of every file read, in read order (for the content hash). */
  readonly digestParts: Buffer[] = [];

  private constructor(
    private readonly source: PackageSource,
    readonly files: string[],
    readonly limits: PackageLimits,
  ) {
    this.exact = new Set(files);
    for (const f of files) if (!this.byLower.has(f.toLowerCase())) this.byLower.set(f.toLowerCase(), f);
  }

  static async open(source: PackageSource, limits: PackageLimits = PACKAGE_LIMITS): Promise<PackageFiles> {
    const files = (await source.list()).map(normalisePath).filter(Boolean);
    return new PackageFiles(source, [...new Set(files)], limits);
  }

  /** The stored path for a package-relative path (exact, else case-insensitive), or null. */
  resolve(path: string): string | null {
    const p = normalisePath(path);
    if (this.exact.has(p)) return p;
    return this.byLower.get(p.toLowerCase()) ?? null;
  }

  has(path: string): boolean {
    return this.resolve(path) !== null;
  }

  /**
   * Read a text file (UTF-8, BOM stripped) within the budget, or null with the
   * reason recorded in `skipped`. Repeated reads of one path cost nothing.
   */
  async text(path: string, kind: 'page' | 'data' = 'page'): Promise<string | null> {
    const real = this.resolve(path);
    if (!real) {
      this.skipped.set(normalisePath(path), 'missing');
      return null;
    }
    if (this.cache.has(real)) return this.cache.get(real)!;
    if (this.filesRead >= this.limits.maxFiles || this.bytesRead >= this.limits.maxBytes) {
      this.skipped.set(real, 'limit');
      return null;
    }
    const cap = Math.min(kind === 'data' ? this.limits.maxDataBytes : this.limits.maxPageBytes, this.limits.maxBytes - this.bytesRead);
    const got = await this.source.read(real, cap);
    if (!got) {
      this.skipped.set(real, 'missing');
      this.cache.set(real, null);
      return null;
    }
    if ('tooLarge' in got) {
      const overall = cap < (kind === 'data' ? this.limits.maxDataBytes : this.limits.maxPageBytes);
      this.skipped.set(real, overall ? 'limit' : 'too_large');
      this.cache.set(real, null);
      return null;
    }
    this.filesRead++;
    this.bytesRead += got.bytes.length;
    this.digestParts.push(Buffer.from(`${real}\n`), got.bytes);
    const text = got.bytes.toString('utf8').replace(/^﻿/, '');
    this.cache.set(real, text);
    return text;
  }

  /**
   * A picture or sound file's bytes, for the vision / speech step only (never
   * parsed here, never run). Outside the text budget: those files have their
   * own count and size limits (TUTOR_MAX_VISION_ITEMS …). Null when missing.
   */
  async binary(path: string, cap: number): Promise<Buffer | 'too_large' | null> {
    const real = this.resolve(path);
    if (!real) return null;
    const got = await this.source.read(real, cap);
    if (!got) return null;
    if ('tooLarge' in got) return 'too_large';
    this.mediaBytesRead += got.bytes.length;
    return got.bytes;
  }

  /** Bytes of pictures and sound read for the vision / speech step. */
  mediaBytesRead = 0;

  /** How many files were skipped for each reason. */
  skippedCount(reason: SkipReason): number {
    let n = 0;
    for (const r of this.skipped.values()) if (r === reason) n++;
    return n;
  }
}

/** A package held in memory (unit tests, fixtures). */
export function memorySource(files: Record<string, string | Buffer>): PackageSource {
  const map = new Map(Object.entries(files).map(([k, v]) => [normalisePath(k), Buffer.isBuffer(v) ? v : Buffer.from(v, 'utf8')]));
  return {
    list: async () => [...map.keys()],
    read: async (path, cap) => {
      const b = map.get(path);
      if (!b) return null;
      return b.length > cap ? { tooLarge: true } : { bytes: b };
    },
  };
}
