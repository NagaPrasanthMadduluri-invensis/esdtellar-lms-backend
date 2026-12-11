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
