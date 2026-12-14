import { sql, type SQL } from 'drizzle-orm';

import { orgScope, type OrgScope } from '@/database/org-scope';
import { DUE_DAYS, EARLY_BONUS_STORED_FROM } from '@/modules/learner/learner.constants';
import {
  COMMUNITY_ANSWER_DAILY_CAP,
  COMMUNITY_POST_DAILY_CAP,
  LEGACY_DEFAULT_POINTS,
  MANUAL_ADJUSTMENT_KEY,
  PERFECT_SCORE,
  POINT_RULES,
  TOP_SCORE_THRESHOLD,
} from '@/modules/leaderboard/points';
import { indiaDaySql, indiaDayStartSql, textDaySql, utcDaySql } from '@/database/india-time';

/**
 * Learning history import (0132, contract D1): an imported External
 * completion's companion course pays NO Points — history is not new activity,
 * unlike an xAPI completion (owner decision X2), which still pays
 * course_completed. Reads the course row `c` of the branch it is put in.
 */
export const NOT_IMPORTED_HISTORY = sql`NOT EXISTS (
            SELECT 1 FROM external_completions ihx
             WHERE ihx.id = c.xapi_completion_id AND ihx.source = 'import')`;

/** The credit-earning attendance statuses — the same three §10.7 credits. */
const ATTENDED = sql`('present', 'late', 'partial')`;

/**
 * EVERY POINTS-EARNING EVENT, as rows of
 * (user, rule, points, when, what, course, session).
 *
 * This is the single definition of what pays and of what each event is paid.
 * The standings SUM it, the points history LISTS it, the course cards read
 * what a course actually earned from it, and the adjustment floor sums it for
 * one learner — so every figure a learner sees adds up to the same board.
 * Written as separate queries, those would drift the first time a rule
 * changed. It lives in its own file so `LeaderboardRepository` and
 * `ScoringRepository` (same module) share ONE builder.
 *
 * TWO STAGES.
 *
 *  `ev_raw` lists what HAPPENED, with no price. `base_points` is set only
 *  where the event carries its own value: a path's `points_bonus` and a manual
 *  adjustment's delta.
 *
 *  The final SELECT PRICES each event by the rule version in force at its
 *  `earned_at` (forward-only, owner decision 2026-12-07): `versions` is the
 *  organization's saved versions with the instant each one stopped applying,
 *  and the range join picks the one covering the event. A handful of rows per
 *  organization on the `(organization_id, effective_from)` index, so it costs
 *  less than a per-event lookup. An event earned before the first version (or
 *  with no date) is paid the defaults, so an organization that never edited
 *  its rules is paid exactly what it always was.
 *
 *   1. a manual adjustment pays its delta and is never repriced by rules;
 *   2. no covering version: the LEGACY default if the organization has any
 *      version (the event predates its launch version), else the default
 *      (a path pays its own bonus);
 *   3. gamification off in that version: 0;
 *   4. the rule switched off in that version: 0;
 *   5. a path pays its own bonus;
 *   6. otherwise the version's value, falling back to the default.
 *
 * Every branch is ACTIVITY and so carries `orgScope` on its own activity
 * table, never on the content it is about: a platform-owned course is
 * shared, but completing it happened in one tenant (§10.12). `versions` is
 * filtered by the organization too.
 *
 *  course_completed / finished_early — every ACTIVE lesson of the course
 *    done AND, when the course has a Live assessment, a pass (owner,
 *    2026-12-03), the definition the course cards use. "Early" is the Quick
 *    Learner badge's own test: last lesson on or before assigned_at +
 *    DUE_DAYS for completions before EARLY_BONUS_STORED_FROM, and on or
 *    before the STORED (L&D) due date from then on (owner 2026-12-08; no
 *    stored date, no bonus). A session's companion course pays attendance instead, and an
 *    external certification pays nothing, nor does an imported External
 *    completion (0132, learning history import).
 *  assessment tiers — ONE row per assessment, from the best PASSING score,
 *    dated when that score was first reached and priced at that moment.
 *    Mirrors `assessmentTierPoints()` with the same thresholds.
 *  feedback_submitted — one row per course_feedback / session_feedback row,
 *    which are already unique per (user, course|session).
 *  session_attended — credited attendance on a session marked completed,
 *    dated by the session. Requiring `completed` is what keeps this in step
 *    with the training it credits, which also waits for completion.
 *  journey_completed — the path's own `points_bonus`.
 *  community_post — a post, tip, resource or discussion (never kudos, never a
 *    removed one), at most COMMUNITY_POST_DAILY_CAP paying per author per UTC
 *    day, the earliest of the day first.
 *  community_answer — a reply on SOMEONE ELSE'S post (replying to yourself
 *    pays nothing), not removed, at most COMMUNITY_ANSWER_DAILY_CAP per
 *    replier per UTC day.
 *  marked_helpful — a 'helpful' reaction on a post by someone other than its
 *    author, credited to the author and dated by the reaction.
 *  manual_adjustment — an admin's award or removal, dated when it was made.
 *
 * `userId` narrows every branch for the history read; omitted, it covers the
 * whole organization for the standings.
 */
export function pointEventsSql(scope: OrgScope, userId?: number): SQL {
  const forUser = (alias: string) =>
    userId === undefined ? sql`` : sql`AND ${sql.identifier(alias)}.user_id = ${userId}`;

  const defaults = sql.join(
    POINT_RULES.filter((r) => r.defaultPoints !== null).map(
      (r) => sql`(${r.key}::text, ${r.defaultPoints}::int, ${LEGACY_DEFAULT_POINTS[r.key]}::int)`,
    ),
    sql`, `,
  );

  return sql`(
      WITH lessons_done AS (
        SELECT a.user_id, a.course_id, c.name AS course_name, a.assigned_at, a.due_date,
               MAX(ulc.completed_at) AS lessons_done_at,
               -- Owner decision 2026-12-03: a course with a Live assessment
               -- pays its completion points only once that assessment is
               -- passed, the glossary's definition of a completed course and
               -- the rule every learner screen shows (course-status.ts).
               EXISTS (SELECT 1 FROM assessments s
                        WHERE s.course_id = a.course_id AND s.is_active = 1) AS has_live,
               (SELECT MIN(t.submitted_at) FROM user_assessment_attempts t
                  JOIN assessments s ON s.id = t.assessment_id
                 WHERE s.course_id = a.course_id AND t.user_id = a.user_id
                   AND t.is_passed = 1 AND ${orgScope('t', scope)}) AS passed_at,
               -- An xAPI External completion (0090) earns the course points
               -- (owner decision X2) but never "finished early": its
               -- assignment is dated at the completion, so it would always
               -- look early.
               (c.xapi_completion_id IS NOT NULL) AS from_xapi
        FROM user_course_assignments a
        JOIN courses c ON c.id = a.course_id
         AND c.session_id IS NULL
         AND c.external_certification_id IS NULL
        JOIN course_modules cm ON cm.course_id = c.id AND cm.is_active = 1
        JOIN lessons l ON l.module_id = cm.id AND l.is_active = 1
        LEFT JOIN user_lesson_completions ulc
          ON ulc.lesson_id = l.id AND ulc.user_id = a.user_id
        WHERE ${orgScope('a', scope)} ${forUser('a')}
          AND ${NOT_IMPORTED_HISTORY}
          -- A course with a custom completion rule (0108), or any RECORDED
          -- completion (course-complete.sql.ts: with or without a
          -- certificate), pays from its recorded completion below. Only a
          -- default-rule completion not recorded yet is derived here.
          AND c.completion_rule IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM course_completions ccr
            WHERE ccr.course_id = a.course_id AND ccr.user_id = a.user_id
              AND ccr.organization_id = a.organization_id
          )
        GROUP BY a.user_id, a.course_id, c.name, a.assigned_at, a.due_date, c.xapi_completion_id
        HAVING COUNT(ulc.lesson_id) = COUNT(*)
      ),
      course_done AS (
        -- Completed when the last of the two happened: the final lesson, or
        -- the first pass. "Finished early" is tested against that moment.
        SELECT user_id, course_id, course_name, assigned_at, due_date, from_xapi,
               GREATEST(lessons_done_at, passed_at) AS done_at
        FROM lessons_done
        WHERE NOT has_live OR passed_at IS NOT NULL OR from_xapi

        UNION ALL
        -- A recorded completion (any course, any rule, certificate on or
        -- off): recorded once, dated then.
        SELECT cc.user_id, cc.course_id, c.name, a.assigned_at, a.due_date,
               (c.xapi_completion_id IS NOT NULL), cc.completed_at
        FROM course_completions cc
        JOIN user_course_assignments a
          ON a.user_id = cc.user_id AND a.course_id = cc.course_id
         AND a.organization_id = cc.organization_id
        JOIN courses c ON c.id = cc.course_id
         AND c.session_id IS NULL
         AND c.external_certification_id IS NULL
        WHERE ${orgScope('cc', scope)} ${forUser('cc')}
          AND ${NOT_IMPORTED_HISTORY}
      ),
      best_pass AS (
        SELECT t.user_id, t.assessment_id, MAX(t.percentage) AS best_pct
        FROM user_assessment_attempts t
        WHERE t.is_passed = 1 AND ${orgScope('t', scope)} ${forUser('t')}
        GROUP BY t.user_id, t.assessment_id
      ),
      ev_raw AS (
        SELECT user_id, 'course_completed'::text AS rule, NULL::int AS base_points,
               done_at AS earned_at, course_name AS detail,
               course_id, NULL::int AS session_id
        FROM course_done

        UNION ALL
        SELECT user_id, 'finished_early', NULL::int, done_at, course_name,
               course_id, NULL::int
        FROM course_done
        WHERE ${finishedEarlySql(sql`done_at`, sql`assigned_at`, sql`due_date`)}
          AND NOT from_xapi

        UNION ALL
        SELECT b.user_id,
               CASE WHEN b.best_pct >= ${PERFECT_SCORE} THEN 'perfect_score'
                    WHEN b.best_pct >= ${TOP_SCORE_THRESHOLD} THEN 'top_score'
                    ELSE 'assessment_passed' END,
               NULL::int,
               (SELECT MIN(t.submitted_at) FROM user_assessment_attempts t
                 WHERE t.user_id = b.user_id AND t.assessment_id = b.assessment_id
                   AND t.is_passed = 1 AND t.percentage = b.best_pct
                   AND ${orgScope('t', scope)}),
               a.title,
               a.course_id, NULL::int
        FROM best_pass b
        JOIN assessments a ON a.id = b.assessment_id

        UNION ALL
        SELECT f.user_id, 'feedback_submitted', NULL::int,
               f.created_at, c.name, NULL::int, NULL::int
        FROM course_feedback f
        JOIN courses c ON c.id = f.course_id
        WHERE ${orgScope('f', scope)} ${forUser('f')}

        UNION ALL
        SELECT sf.user_id, 'feedback_submitted', NULL::int,
               sf.created_at, s.title, NULL::int, NULL::int
        FROM session_feedback sf
        JOIN sessions s ON s.id = sf.session_id
        WHERE ${orgScope('sf', scope)} ${forUser('sf')}

        UNION ALL
        SELECT sa.user_id, 'session_attended', NULL::int,
               ${indiaDayStartSql(sql`s.date`)}, s.title, NULL::int, sa.session_id
        FROM session_attendance sa
        JOIN sessions s ON s.id = sa.session_id AND s.status = 'completed'
        WHERE sa.status IN ${ATTENDED} AND ${orgScope('sa', scope)} ${forUser('sa')}

        UNION ALL
        SELECT je.user_id, 'journey_completed', j.points_bonus,
               je.completed_at, j.title, NULL::int, NULL::int
        FROM journey_enrollments je
        JOIN journeys j ON j.id = je.journey_id
        WHERE je.completed_at IS NOT NULL AND j.points_bonus > 0
          AND ${orgScope('je', scope)} ${forUser('je')}

        UNION ALL
        SELECT q.user_id, 'community_post', NULL::int, q.created_at,
               COALESCE(q.title, 'Post'), NULL::int, NULL::int
        FROM (
          SELECT p.user_id, p.created_at, p.title,
                 -- The daily cap counts UTC days, on purpose (CONTEXT.md:
                 -- Community post cap), so it names UTC, not India time.
                 ROW_NUMBER() OVER (
                   PARTITION BY p.user_id, ${utcDaySql(sql`p.created_at`)}
                   ORDER BY p.created_at, p.id) AS rn
          FROM community_posts p
          WHERE p.type <> 'kudos' AND p.deleted_at IS NULL
            AND ${orgScope('p', scope)} ${forUser('p')}
        ) q
        WHERE q.rn <= ${COMMUNITY_POST_DAILY_CAP}

        UNION ALL
        SELECT q.user_id, 'community_answer', NULL::int, q.created_at,
               COALESCE(q.title, 'Post'), NULL::int, NULL::int
        FROM (
          SELECT r.user_id, r.created_at, p.title,
                 ROW_NUMBER() OVER (
                   PARTITION BY r.user_id, ${utcDaySql(sql`r.created_at`)}
                   ORDER BY r.created_at, r.id) AS rn
          FROM community_replies r
          JOIN community_posts p ON p.id = r.post_id
          -- Only the author's own deletion stops an answer paying; a deleted
          -- parent post does not take a third party's reply with it.
          WHERE r.deleted_at IS NULL
            AND r.user_id <> p.user_id
            AND ${orgScope('r', scope)} ${forUser('r')}
        ) q
        WHERE q.rn <= ${COMMUNITY_ANSWER_DAILY_CAP}

        UNION ALL
        SELECT p.user_id, 'marked_helpful', NULL::int, r.created_at,
               COALESCE(p.title, 'Post'), NULL::int, NULL::int
        FROM community_reactions r
        JOIN community_posts p ON p.id = r.post_id
        WHERE r.kind = 'helpful' AND r.user_id <> p.user_id
          -- The earner is the post's author, so their own deleted post stops it.
          AND p.deleted_at IS NULL
          AND ${orgScope('r', scope)} ${forUser('p')}

        UNION ALL
        SELECT pa.user_id, ${MANUAL_ADJUSTMENT_KEY}::text, pa.delta, pa.created_at,
               pa.reason, NULL::int, NULL::int
        FROM point_adjustments pa
        WHERE ${orgScope('pa', scope)} ${forUser('pa')}
      ),
      defaults AS (
        SELECT * FROM (VALUES ${defaults}) AS d(rule, points, legacy_points)
      ),
      versions AS (
        SELECT rule_values, rule_enabled, gamification_enabled, effective_from, source,
               LEAD(effective_from) OVER (ORDER BY effective_from) AS effective_to
        FROM scoring_rule_sets
        WHERE organization_id = ${scope.organizationId}
      )
      SELECT ev.user_id, ev.rule,
             (CASE
                WHEN ev.rule = ${MANUAL_ADJUSTMENT_KEY} THEN ev.base_points
                -- No version in force at earned_at. Only an event that predates
                -- the organization's LAUNCH version (the one 0095 wrote) is paid
                -- what was in force before 0095 (rules added since paid 0).
                -- Any other event (an organization created after 0095, whose
                -- first Save is a later version) is paid the full defaults.
                WHEN v.effective_from IS NULL THEN COALESCE(
                  ev.base_points,
                  CASE WHEN EXISTS (
                         SELECT 1 FROM versions lv
                         WHERE lv.source = 'launch' AND ev.earned_at < lv.effective_from)
                       THEN d.legacy_points ELSE d.points END)
                WHEN NOT v.gamification_enabled THEN 0
                WHEN COALESCE((v.rule_enabled ->> ev.rule)::boolean, true) = false THEN 0
                WHEN ev.base_points IS NOT NULL THEN ev.base_points
                ELSE COALESCE((v.rule_values ->> ev.rule)::int, d.points)
              END)::int AS points,
             ev.earned_at, ev.detail, ev.course_id, ev.session_id
      FROM ev_raw ev
      LEFT JOIN defaults d ON d.rule = ev.rule
      LEFT JOIN versions v
        ON ev.earned_at >= v.effective_from
       AND (v.effective_to IS NULL OR ev.earned_at < v.effective_to)
    )`;
}

/**
 * "Finished early", as SQL (owner 2026-12-08), the same test as
 * `finishedEarly()` in learner.constants: completions before
 * EARLY_BONUS_STORED_FROM keep the old assigned + DUE_DAYS window, so points
 * already earned never move; from then on, on or before the stored due date.
 * `done` and `assigned` are instants, read on their India day
 * (`indiaDaySql`); `due` is the text `YYYY-MM-DD` calendar day.
 */
export function finishedEarlySql(done: SQL, assigned: SQL, due: SQL): SQL {
  const doneDay = indiaDaySql(done);
  const dueDay = textDaySql(due);
  return sql`(CASE WHEN ${doneDay} < ${EARLY_BONUS_STORED_FROM}::date
                   THEN ${doneDay} <= (${indiaDaySql(assigned)} + ${DUE_DAYS}::int)
                   ELSE COALESCE(${dueDay} IS NOT NULL AND ${doneDay} <= ${dueDay}, false)
              END)`;
}
