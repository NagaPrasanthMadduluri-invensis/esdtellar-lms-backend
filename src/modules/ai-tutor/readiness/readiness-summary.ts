/**
 * Plain-language tutor readiness for admins (v2 docs/ai-tutor/02 §9:
 * "The tutor can read: 12 pages · left out: 2 pages (answer key)"). Pure.
 */

export interface ReadinessSourceFacts {
  assetRef: string;
  contentType: string;
  status: string;
  chunkCount: number;
  quarantinedBlocks: number;
  suspiciousBlocks: number;
  /** Distinct pages / sections indexed, and the last caption second. */
  pages: number;
  sections: number;
  seconds: number;
  /** From the owning row, for the label. */
  documentName?: string | null;
  fileName?: string | null;
  resourceTitle?: string | null;
  resourceSource?: string | null;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function kindWord(contentType: string): string {
  switch (contentType) {
    case 'pdf': return 'PDF';
    case 'slides': return 'Slides';
    case 'image': return 'Image';
    default: return 'File';
  }
}

/** "Lesson text", "Captions", "PDF: handbook.pdf", "Link: Vendor guide", ... */
export function sourceLabel(s: ReadinessSourceFacts): string {
  const suffix = /^lesson:\d+:([a-z]+)$/.exec(s.assetRef)?.[1];
  switch (suffix) {
    case 'body': return 'Lesson text';
    case 'captions': return 'Captions';
    case 'video': return 'Video';
    case 'link': return 'Web link';
    case 'scorm': return 'SCORM package';
    case 'document': return `${kindWord(s.contentType)}: ${s.documentName || 'lesson file'}`;
    default:
      if (s.resourceSource === 'link') return `Link: ${s.resourceTitle || 'resource'}`;
      return `${kindWord(s.contentType)}: ${s.fileName || s.resourceTitle || 'resource'}`;
  }
}

/** One sentence for a lesson (or a course's files). */
export function readinessSummary(sources: ReadinessSourceFacts[], scope = 'this lesson'): string {
  if (!sources.length) return `The tutor hasn't read ${scope} yet.`;
  const readable = sources.filter((s) => (s.status === 'ready' || s.status === 'partial') && s.chunkCount > 0);
  const pages = readable.reduce((n, s) => n + s.pages, 0);
  const sections = readable.reduce((n, s) => n + s.sections, 0);
  const minutes = readable.reduce((n, s) => n + Math.ceil(s.seconds / 60), 0);
  const units: string[] = [];
  if (pages) units.push(plural(pages, 'page'));
  if (sections) units.push(plural(sections, 'section'));
  if (minutes) units.push(`${plural(minutes, 'minute')} of captions`);
  if (!units.length && readable.length) units.push(plural(readable.reduce((n, s) => n + s.chunkCount, 0), 'passage'));

  const head = units.length
    ? `The tutor can read ${units.length > 1 ? `${units.slice(0, -1).join(', ')} and ${units[units.length - 1]}` : units[0]}`
    : `The tutor can't read anything in ${scope} yet`;

  const count = (pred: (s: ReadinessSourceFacts) => boolean) => sources.filter(pred).length;
  const tail: string[] = [];
  const leftOut = sources.reduce((n, s) => n + s.quarantinedBlocks, 0);
  if (leftOut) tail.push(`${leftOut} left out (answer key)`);
  const busy = count((s) => s.status === 'queued' || s.status === 'running');
  if (busy) tail.push(`still reading ${plural(busy, 'item')}`);
  const cannot = count((s) => s.status === 'unsupported');
  if (cannot) tail.push(`${plural(cannot, 'item')} it can't read yet`);
  const big = count((s) => s.status === 'skipped_too_large');
  if (big) tail.push(`${plural(big, 'file')} too large`);
  const failed = count((s) => s.status === 'failed');
  if (failed) tail.push(`${plural(failed, 'item')} failed`);
  const partial = count((s) => s.status === 'partial');
  if (partial) tail.push(`${plural(partial, 'item')} read in part`);
  const flagged = sources.reduce((n, s) => n + s.suspiciousBlocks, 0);
  if (flagged) tail.push(`${plural(flagged, 'passage')} flagged as possible instructions to an AI`);

  return [head, ...tail].join(' · ');
}
