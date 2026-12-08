import { Injectable } from '@nestjs/common';

import type { OrgScope } from '@/database/org-scope';

import { SearchRepository } from './search.repository';

/** Results per group. The palette shows a short list per kind, not a page. */
export const SEARCH_GROUP_LIMIT = 5;

/**
 * `%` and `_` are ILIKE wildcards and `\` is the escape (every query says
 * `ESCAPE '\'`), so a learner typing "50%" searches for "50%", not "50"
 * followed by anything.
 */
export function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

/** A post's line in the palette: its title, else the start of its body. */
export function postSnippet(title: string | null, body: string | null, max = 90): string {
  const text = (title && title.trim()) || (body ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

@Injectable()
export class SearchService {
  constructor(private readonly repository: SearchRepository) {}

  async search(scope: OrgScope, userId: number, q: string) {
    const pattern = likePattern(q);
    const n = SEARCH_GROUP_LIMIT;
    const [courses, paths, sessions, communityOn, people, certificates] = await Promise.all([
      this.repository.courses(scope, userId, pattern, n),
      this.repository.paths(scope, userId, pattern, n),
      this.repository.sessions(scope, userId, pattern, n),
      this.repository.communityEnabled(scope),
      this.repository.people(scope, userId, pattern, n),
      this.repository.certificates(scope, userId, pattern, n),
    ]);
    // Posts only where the Learning Community is on: the community routes
    // refuse otherwise, so search must not reach round them.
    const posts = communityOn ? await this.repository.posts(scope, userId, pattern, n) : [];

    return {
      query: q,
      courses: courses.map((c) => ({
        id: c.public_id ?? Number(c.id),
        name: c.name,
        category: c.category,
        thumbnail_url: c.thumbnail_url,
        assigned: Boolean(c.assigned),
      })),
      paths: paths.map((p) => ({
        id: Number(p.id),
        title: p.title,
        thumbnail_url: p.thumbnail_url,
        completed: p.completed_at != null,
      })),
      sessions: sessions.map((s) => ({
        id: Number(s.id),
        title: s.title,
        session_type: s.session_type,
        date: s.date ? String(s.date).slice(0, 10) : null,
        start_time: s.start_time,
      })),
      posts: posts.map((p) => ({
        id: p.public_id,
        type: p.type,
        text: postSnippet(p.title, p.body),
        author: `${p.first_name ?? ''}${p.last_name ? ` ${p.last_name.charAt(0)}.` : ''}`.trim(),
        created_at: p.created_at,
      })),
      people: people.map((p) => ({
        id: Number(p.id),
        name: p.name,
        department: p.department,
        avatar: p.avatar_url,
      })),
      certificates: certificates.map((c) => ({
        id: c.public_id,
        code: c.code,
        name: c.name,
        issued_at: c.issued_at,
      })),
      community_enabled: communityOn,
    };
  }
}
