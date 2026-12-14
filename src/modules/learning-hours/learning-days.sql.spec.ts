import { PgDialect } from 'drizzle-orm/pg-core';

import { createOrgScope } from '@/database/org-scope';

import { importedCourseSql, learningDaysSql, notImportedLessonSql } from './learning-days.sql';

const dialect = new PgDialect();
const text = (q: Parameters<PgDialect['sqlToQuery']>[0]) => dialect.sqlToQuery(q).sql.replace(/\s+/g, ' ');

/**
 * Lead decision 2026-12-14 (after history import D1): an imported External
 * completion counts as hours, never as a learning day. The SQL is exercised
 * against Postgres in test/history-import.e2e-spec.ts; this pins its shape.
 */
describe('learningDaysSql and imported history', () => {
  const scope = createOrgScope(7, 1);

  it('leaves out lesson completions of an imported companion course, and only those', () => {
    const q = text(learningDaysSql(scope, 60, 5));
    expect(q).toContain('FROM user_lesson_completions c');
    expect(q).toContain("nix.source = 'import'");
    expect(q).toContain('nil.id = c.lesson_id');
    // xAPI companions still count: the exclusion names import only.
    expect(q).not.toContain("source = 'xapi'");
    // Assessments, video and SCORM are untouched (an imported companion has none).
    expect(q.match(/NOT EXISTS/g)).toHaveLength(1);
  });

  it('the helpers read the companion link, courses.xapi_completion_id', () => {
    expect(text(notImportedLessonSql(learningDaysSql(scope, 1)))).toContain('nico.xapi_completion_id');
    expect(text(importedCourseSql('co'))).toContain('"co".xapi_completion_id');
  });
});
