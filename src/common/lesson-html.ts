/**
 * The body of a TEXT lesson (0106): admin-written HTML, sanitised on WRITE so
 * what is stored is already safe to render, and every reader (learner player,
 * admin editor, preview) can trust the column without sanitising again.
 *
 * Allowed: headings, paragraphs, lists, links, bold/italic/underline/strike,
 * quotes, code, tables, horizontal rules and images. Everything else is
 * dropped — <script>, <style>, <iframe>, forms, inline `on*` handlers, `style`
 * attributes and every attribute not listed below.
 *
 * Links: http(s) and mailto only; each opens in a new tab with
 * `rel="noopener noreferrer"`, so a lesson cannot reach back into the player.
 *
 * Images: from this product's own storage ONLY — a stored image path as
 * produced by the image upload (`ImageStorageService.PUBLIC_PATH_PATTERN`,
 * `/uploads/course-thumbnails/<uuid>.<ext>`). An external image would be a
 * tracking pixel in a learner's browser and could vanish under the course;
 * it is removed, not rewritten.
 */
import sanitizeHtml from 'sanitize-html';

import { ImageStorageService } from '@/modules/media/storage/image-storage.service';

/**
 * Longest body accepted, in characters, measured on the raw input (~8,000
 * words). Kept well under the API's default 100 KB JSON request limit, so an
 * over-long body is a readable 400 rather than a refused request.
 */
export const TEXT_BODY_MAX_LENGTH = 50_000;

const ALLOWED_TAGS = [
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'p', 'br', 'hr', 'div', 'span',
  'ul', 'ol', 'li',
  'a',
  'strong', 'b', 'em', 'i', 'u', 's', 'sub', 'sup', 'mark',
  'blockquote', 'code', 'pre',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'colgroup', 'col',
  'img', 'figure', 'figcaption',
];

const OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: ALLOWED_TAGS,
  allowedAttributes: {
    a: ['href', 'title', 'target', 'rel'],
    img: ['src', 'alt', 'title', 'width', 'height'],
    th: ['colspan', 'rowspan', 'scope'],
    td: ['colspan', 'rowspan'],
    col: ['span'],
    colgroup: ['span'],
    ol: ['start', 'type'],
  },
  allowedSchemes: ['http', 'https', 'mailto'],
  allowedSchemesByTag: { img: [] },
  allowedSchemesAppliedToAttributes: ['href', 'src'],
  allowProtocolRelative: false,
  // Script/style CONTENTS go too, not just the tags.
  nonTextTags: ['script', 'style', 'textarea', 'option', 'noscript', 'iframe', 'object', 'embed'],
  transformTags: {
    a: (tagName, attribs) => ({
      tagName,
      attribs: {
        ...(attribs.href ? { href: attribs.href } : {}),
        ...(attribs.title ? { title: attribs.title } : {}),
        target: '_blank',
        rel: 'noopener noreferrer',
      },
    }),
  },
  exclusiveFilter: (frame) =>
    frame.tag === 'img' && !ImageStorageService.isStoredThumbnail(frame.attribs.src ?? ''),
};

/** The stored form of an admin-written body. */
export function sanitizeLessonHtml(html: string): string {
  return sanitizeHtml(html, OPTIONS).trim();
}

/**
 * Does a sanitised body say anything? Text, or at least one image — an empty
 * paragraph or a lone <br> is not a lesson.
 */
export function hasLessonBody(html: string | null | undefined): boolean {
  if (!html) return false;
  if (/<img\b/i.test(html)) return true;
  const text = sanitizeHtml(html, { allowedTags: [], allowedAttributes: {} })
    .replace(/&nbsp;/g, ' ')
    .trim();
  return text.length > 0;
}

/** One H1–H3 heading of a text lesson, with the anchor it is served with. */
export interface LessonHeading {
  /** `sec-<n>-<slug>`: n is the heading's 1-based position among H1–H3. */
  id: string;
  level: 1 | 2 | 3;
  text: string;
}

const HEADING = /<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/gi;

function headingText(inner: string): string {
  return sanitizeHtml(inner, { allowedTags: [], allowedAttributes: {} })
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function slug(text: string): string {
  const s = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return s || 'section';
}

/**
 * Stable anchors for a text lesson's H1–H3 headings (AI tutor, docs/ai-tutor/02
 * §6). The sanitiser keeps no `id`s, so anchors are added when the body is
 * SERVED, never stored. The tutor's indexer calls this same function, so a
 * citation's `heading_anchor_id` always matches the id on the page.
 *
 * The id is derived from the heading's position and text only: editing a
 * heading's words or order changes ids from that heading on, and the indexer
 * re-reads the lesson on every save, so stored citations follow.
 */
export function headingAnchors(html: string | null | undefined): {
  html: string;
  headings: LessonHeading[];
} {
  if (!html) return { html: html ?? '', headings: [] };
  const headings: LessonHeading[] = [];
  const out = html.replace(HEADING, (_whole, level: string, inner: string) => {
    const text = headingText(inner);
    const id = `sec-${headings.length + 1}-${slug(text)}`;
    headings.push({ id, level: Number(level) as 1 | 2 | 3, text });
    return `<h${level} id="${id}">${inner}</h${level}>`;
  });
  return { html: out, headings };
}
