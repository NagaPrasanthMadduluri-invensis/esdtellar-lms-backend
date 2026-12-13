/**
 * Which readable assets a lesson (or a course file) has, and how each is read.
 * Pure: the same plan drives the enqueue hooks, the worker and the nightly
 * reconcile, so the three can never disagree (v2 docs/ai-tutor/01 §4, 02 §1).
 *
 * Reads article bodies, WebVTT captions, PDFs, plain .txt/.csv files, SCORM /
 * xAPI / cmi5 packages (doc 08), and video / audio files without captions
 * (their speech and screen, video/). Everything else still gets a source row — status
 * 'unsupported' with a plain reason — so admins can see what the tutor cannot
 * read yet. Quiz and session lessons are never planned at all (02 §9), nor are
 * inactive or staged (no module) lessons.
 */
import { createHash } from 'node:crypto';

import { assetRef, type TutorContentType } from '@/common/tutor-content';
import { isDocumentLike } from '@/common/lesson-content';

import { isQuarantineFileName } from './quarantine';
import { SCORM_READER_VERSION } from './scorm/scorm.types';
import { VIDEO_READER_VERSION } from './video/video.types';
import { VISION_READER_VERSION } from './vision/vision.types';

/**
 * Bumped when an extractor changes what it produces: every stored
 * source_version then differs and the nightly reconcile re-reads everything.
 */
export const INGEST_VERSION = 'i1';

/** asset_refs this phase adds beside the shared `assetRef` helpers (unsupported sources only). */
export const extraAssetRef = {
  lessonVideo: (lessonId: number) => `lesson:${lessonId}:video`,
  lessonLink: (lessonId: number) => `lesson:${lessonId}:link`,
  lessonScorm: (lessonId: number) => `lesson:${lessonId}:scorm`,
};

export interface LessonPlanRow {
  id: number;
  organizationId: number;
  courseId: number;
  moduleId: number | null;
  title: string;
  contentType: string;
  contentUrl: string | null;
  videoKey: string | null;
  captionKey: string | null;
  documentKey: string | null;
  documentName: string | null;
  documentMime: string | null;
  /** md5 of body_html, computed in SQL so the body need not travel. */
  bodyMd5: string | null;
  isActive: number;
  scormPackageId: number | null;
  /** The package's key prefix in object storage (null: never uploaded there). */
  scormStoragePrefix?: string | null;
  scormTitle?: string | null;
  scormEntryPoint?: string | null;
}

export interface ResourcePlanRow {
  id: number;
  /** null for a course-wide file (course_resources). */
  lessonId: number | null;
  courseId: number;
  organizationId: number;
  title: string;
  source: string;
  fileKey: string | null;
  fileName: string | null;
  mimeType: string | null;
  url: string | null;
}

export type ReadPlan =
  | { kind: 'article' }
  | { kind: 'captions'; key: string }
  | { kind: 'pdf'; key: string }
  | { kind: 'text'; key: string; csv: boolean }
  | { kind: 'scorm'; packageId: number; storagePrefix: string; title: string; entryPoint: string | null }
  /** A stored video or audio file without captions: speech + screen (video/). */
  | { kind: 'media'; key: string; media: 'video' | 'audio' }
  /** A stored picture: its text and a description, by the vision model (vision/). `caption` names it in citations. */
  | { kind: 'image'; key: string; caption: string | null }
  | { kind: 'unsupported'; reason: string }
  | { kind: 'quarantined'; reason: string };

export interface PlannedAsset {
  assetRef: string;
  contentType: TutorContentType;
  sourceVersion: string;
  organizationId: number;
  courseId: number;
  moduleId: number | null;
  lessonId: number | null;
  read: ReadPlan;
}

const md5 = (s: string) => createHash('md5').update(s).digest('hex');
const v = (...parts: Array<string | number | null | undefined>) =>
  [INGEST_VERSION, ...parts.map((p) => (p === null || p === undefined ? '' : String(p)))].join('|');

export const REASONS = {
  externalVideo: "The tutor can't watch videos on YouTube, Vimeo or other sites. Upload the video file to this lesson instead and the tutor will read its speech and screen.",
  videoLink: "The tutor can't open videos from a web link. Upload the video file to this lesson instead and the tutor will read its speech and screen.",
  link: "The tutor can't open web links.",
  scormNone: "This lesson has no package yet.",
  scormLocal: "This package was uploaded before packages were kept in cloud storage. Upload it again so the tutor can read it.",
  slides: "The tutor can't read PowerPoint files yet.",
  word: "The tutor can't read Word documents yet.",
  sheet: "The tutor can't read spreadsheets yet.",
  image: "The tutor can't read images yet.",
  other: "The tutor can't read this kind of file yet.",
  answerKeyFile: 'Left out: the name says it is an answer key, solutions, rubric or instructor notes, so the tutor never reads it.',
} as const;

const EXTERNAL_VIDEO = /(?:youtube\.com|youtu\.be|vimeo\.com|wistia\.|loom\.com|dailymotion\.com)/i;

type FileKind = 'pdf' | 'txt' | 'csv' | 'slides' | 'word' | 'sheet' | 'image' | 'video' | 'audio' | 'other';

export function fileKind(mime: string | null | undefined, name: string | null | undefined): FileKind {
  const m = (mime ?? '').toLowerCase();
  const ext = (/\.([a-z0-9]+)\s*$/i.exec(name ?? '')?.[1] ?? '').toLowerCase();
  if (m === 'application/pdf' || ext === 'pdf') return 'pdf';
  if (m === 'text/csv' || ext === 'csv') return 'csv';
  if (m === 'text/plain' || ext === 'txt' || ext === 'md') return 'txt';
  if (m.includes('presentation') || m.includes('powerpoint') || ['ppt', 'pptx', 'key', 'odp'].includes(ext)) return 'slides';
  if (m.includes('word') || m.includes('opendocument.text') || ['doc', 'docx', 'odt', 'rtf'].includes(ext)) return 'word';
  if (m.includes('sheet') || m.includes('excel') || ['xls', 'xlsx', 'ods'].includes(ext)) return 'sheet';
  if (m.startsWith('image/') || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'svg'].includes(ext)) return 'image';
  if (m.startsWith('video/') || ['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'wmv'].includes(ext)) return 'video';
  if (m.startsWith('audio/') || ['mp3', 'm4a', 'wav', 'aac', 'ogg', 'oga', 'opus', 'flac', 'wma'].includes(ext)) return 'audio';
  return 'other';
}

/** How a stored file is read, and its content type. */
function readFile(key: string, mime: string | null, name: string | null, names: Array<string | null>, caption: string | null): {
  contentType: TutorContentType;
  read: ReadPlan;
} {
  const kind = fileKind(mime, name);
  const contentType: TutorContentType =
    kind === 'pdf' ? 'pdf' : kind === 'slides' ? 'slides' : kind === 'image' ? 'image'
      : kind === 'video' ? 'video' : kind === 'audio' ? 'audio' : 'document';
  if (isQuarantineFileName(name, ...names)) return { contentType, read: { kind: 'quarantined', reason: REASONS.answerKeyFile } };
  switch (kind) {
    case 'pdf': return { contentType, read: { kind: 'pdf', key } };
    case 'txt': return { contentType, read: { kind: 'text', key, csv: false } };
    case 'csv': return { contentType, read: { kind: 'text', key, csv: true } };
    case 'slides': return { contentType, read: { kind: 'unsupported', reason: REASONS.slides } };
    case 'word': return { contentType, read: { kind: 'unsupported', reason: REASONS.word } };
    case 'sheet': return { contentType, read: { kind: 'unsupported', reason: REASONS.sheet } };
    case 'image': return { contentType, read: { kind: 'image', key, caption: caption?.trim() || name?.trim() || null } };
    case 'video':
    case 'audio': return { contentType, read: { kind: 'media', key, media: kind } };
    default: return { contentType, read: { kind: 'unsupported', reason: REASONS.other } };
  }
}

/** Is this lesson something the tutor may index at all? */
export function lessonIndexable(l: Pick<LessonPlanRow, 'isActive' | 'moduleId' | 'contentType'>): boolean {
  return Number(l.isActive) === 1 && l.moduleId !== null && !['quiz', 'session'].includes(l.contentType);
}

/** The lesson's own assets plus its supporting files. [] when not indexable. */
export function planLesson(l: LessonPlanRow, resources: ResourcePlanRow[] = []): PlannedAsset[] {
  if (!lessonIndexable(l)) return [];
  const base = { organizationId: l.organizationId, courseId: l.courseId, moduleId: l.moduleId, lessonId: l.id };
  const out: PlannedAsset[] = [];
  const type = l.contentType;
  const linkAsset = (contentType: TutorContentType, reason: string): PlannedAsset => ({
    ...base,
    assetRef: extraAssetRef.lessonLink(l.id),
    contentType,
    sourceVersion: v('link', md5(l.contentUrl ?? '')),
    read: { kind: 'unsupported', reason },
  });

  if (type === 'text') {
    if (l.bodyMd5) {
      out.push({ ...base, assetRef: assetRef.lessonBody(l.id), contentType: 'article', sourceVersion: v('body', l.bodyMd5), read: { kind: 'article' } });
    }
  } else if (type === 'video') {
    if (l.captionKey) {
      out.push({ ...base, assetRef: assetRef.lessonCaptions(l.id), contentType: 'video', sourceVersion: v('captions', l.captionKey), read: { kind: 'captions', key: l.captionKey } });
    } else if (l.videoKey) {
      // No captions: the video's own speech and screen (captions win when present: cheaper and exact).
      out.push({ ...base, assetRef: extraAssetRef.lessonVideo(l.id), contentType: 'video', sourceVersion: v('video', l.videoKey, VIDEO_READER_VERSION), read: { kind: 'media', key: l.videoKey, media: 'video' } });
    } else if (l.contentUrl) {
      out.push(linkAsset('video', EXTERNAL_VIDEO.test(l.contentUrl) ? REASONS.externalVideo : REASONS.videoLink));
    }
  } else if (type === 'scorm') {
    // Packages are never changed in place (a new upload is a new package), so
    // the package id + its key prefix version the content; the reader
    // version re-reads every package when a reader improves.
    const prefix = l.scormStoragePrefix ?? null;
    const read: ReadPlan = l.scormPackageId === null
      ? { kind: 'unsupported', reason: REASONS.scormNone }
      : !prefix
        ? { kind: 'unsupported', reason: REASONS.scormLocal }
        : { kind: 'scorm', packageId: l.scormPackageId, storagePrefix: prefix, title: l.scormTitle ?? l.title, entryPoint: l.scormEntryPoint ?? null };
    out.push({ ...base, assetRef: extraAssetRef.lessonScorm(l.id), contentType: 'scorm', sourceVersion: v('scorm', l.scormPackageId, prefix, SCORM_READER_VERSION), read });
  } else if (isDocumentLike(type)) {
    if (l.documentKey) {
      const f = readFile(l.documentKey, l.documentMime, l.documentName, [], l.title);
      // A picture is read by the vision model; its caption (the lesson title) is in its citations.
      const image = f.read.kind === 'image' ? [l.title, VISION_READER_VERSION] : [];
      out.push({ ...base, assetRef: assetRef.lessonDocument(l.id), contentType: f.contentType, sourceVersion: v('file', l.documentKey, l.documentMime, l.documentName, ...image), read: f.read });
    } else if (l.contentUrl) {
      out.push(linkAsset('document', REASONS.link));
    }
  } else if (l.contentUrl) {
    out.push(linkAsset(EXTERNAL_VIDEO.test(l.contentUrl) ? 'video' : 'document', EXTERNAL_VIDEO.test(l.contentUrl) ? REASONS.externalVideo : REASONS.link));
  }

  for (const r of resources) {
    if (r.lessonId !== l.id) continue;
    out.push(planResource(r, l.moduleId));
  }
  return out;
}

/** One supporting file (lesson or course-wide). */
export function planResource(r: ResourcePlanRow, moduleId: number | null = null): PlannedAsset {
  const base = {
    organizationId: r.organizationId,
    courseId: r.courseId,
    moduleId: r.lessonId === null ? null : moduleId,
    lessonId: r.lessonId,
    assetRef: r.lessonId === null ? assetRef.courseResource(r.id) : assetRef.resource(r.id),
  };
  if (r.source !== 'upload' || !r.fileKey) {
    return {
      ...base,
      contentType: 'document',
      sourceVersion: v('link', md5(r.url ?? ''), r.title),
      read: isQuarantineFileName(r.title) ? { kind: 'quarantined', reason: REASONS.answerKeyFile } : { kind: 'unsupported', reason: REASONS.link },
    };
  }
  const f = readFile(r.fileKey, r.mimeType, r.fileName, [r.title], r.title);
  const media = f.read.kind === 'media' ? VIDEO_READER_VERSION : f.read.kind === 'image' ? VISION_READER_VERSION : null;
  return { ...base, contentType: f.contentType, sourceVersion: v('file', r.fileKey, r.mimeType, r.fileName, r.title, ...(media ? [media] : [])), read: f.read };
}

/** Parse an asset_ref back to what owns it. */
export function parseAssetRef(ref: string):
  | { owner: 'lesson'; lessonId: number }
  | { owner: 'resource'; resourceId: number }
  | { owner: 'course_resource'; resourceId: number }
  | null {
  let m = /^lesson:(\d+):[a-z]+$/.exec(ref);
  if (m) return { owner: 'lesson', lessonId: Number(m[1]) };
  m = /^resource:(\d+)$/.exec(ref);
  if (m) return { owner: 'resource', resourceId: Number(m[1]) };
  m = /^course_resource:(\d+)$/.exec(ref);
  if (m) return { owner: 'course_resource', resourceId: Number(m[1]) };
  return null;
}
