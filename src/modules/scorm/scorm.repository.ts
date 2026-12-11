import { Injectable } from '@nestjs/common';
import { type SQL, and, eq, sql } from 'drizzle-orm';

import { contentScope, orgScope, type OrgScope } from '@/database/org-scope';
import { DatabaseService } from '@/database/database.service';
import {
  scormPackages,
  userLessonCompletions,
  userScormAssignments,
} from '@/database/schema';

/**
 * An `IN (...)` list of integer ids.
 *
 * NOT `= ANY(${ids})`: Drizzle's `sql` template does not bind a JS array as a
 * single Postgres array parameter — it expands it into comma-separated bound
 * params, which is `IN`'s shape and not `ANY`'s. The result parsed as a record
 * and the query failed at runtime with `operator does not exist: integer =
 * record`, so every caller 500'd. Same idiom as `JourneysRepository.idList`.
 */
function idList(ids: number[]): SQL {
  return sql`(${sql.join(ids.map((id) => sql`${id}::int`), sql`, `)})`;
}

@Injectable()
export class ScormRepository {
  constructor(private readonly database: DatabaseService) {}

  private get db() {
    return this.database.db;
  }

  /* ── Admin ── */
  /**
   * Marks a package as in use. Idempotent — re-saving a lesson that already
   * referenced it is a no-op rather than moving the timestamp, so `claimed_at`
   * keeps meaning "when it was first used".
   *
   * `contentScope`, not `orgScope`: a lesson in one tenant may legitimately
   * reference a package owned by the platform organization (§3.4), and that
   * attachment still claims it.
   */
  async claimPackage(scope: OrgScope, packageId: number): Promise<void> {
    await this.db.run(sql`
      UPDATE scorm_packages
      SET claimed_at = now()
      WHERE id = ${packageId}
        AND claimed_at IS NULL
        AND ${contentScope('scorm_packages', scope)}
    `);
  }

  /**
   * Deletes provisional packages older than `olderThanMinutes` and returns
   * their storage locations so the caller can remove the files too.
   *
   * DELIBERATELY UNSCOPED and cross-tenant: this is the server tidying up after
   * itself, not a read on anyone's behalf. There is no request scope that could
   * legitimately own it, and scoping it would mean debris in a quiet tenant was
   * never collected.
   *
   * The age threshold is the whole safety argument. An admin who uploads a
   * package and then spends twenty minutes filling in the lesson form must not
   * have it deleted underneath them, so the window is measured in hours, not
   * minutes. The immediate case is handled on the client instead, which knows
   * at once that its save failed.
   *
   * A row is only taken if nothing references it — belt and braces against a
   * lesson that somehow attached without claiming, which would otherwise mean
   * deleting a package a learner can see.
   */
  async sweepUnclaimed(
    olderThanMinutes: number,
  ): Promise<Array<{ packageDir: string; storagePrefix: string | null }>> {
    const rows = await this.db.all<{
      package_dir: string;
      storage_prefix: string | null;
    }>(sql`
      DELETE FROM scorm_packages sp
      WHERE sp.claimed_at IS NULL
        AND sp.created_at < now() - (${olderThanMinutes} * interval '1 minute')
        AND NOT EXISTS (SELECT 1 FROM lessons l WHERE l.scorm_package_id = sp.id)
        AND NOT EXISTS (SELECT 1 FROM user_scorm_assignments a WHERE a.package_id = sp.id)
        AND NOT EXISTS (SELECT 1 FROM scorm_tracking t WHERE t.package_id = sp.id)
        AND NOT EXISTS (SELECT 1 FROM scorm_attempts t WHERE t.package_id = sp.id)
      RETURNING sp.package_dir, sp.storage_prefix
    `);
    return rows.map((row) => ({
      packageDir: row.package_dir,
      storagePrefix: row.storage_prefix,
    }));
  }

  /**
   * A package's storage location, by its UUID directory name.
   *
   * DELIBERATELY UNSCOPED, and the only unscoped method in this repository.
   * Two reasons, both structural rather than convenient:
   *
   *   - The caller (`ScormContentHandler`) runs behind
   *     `ScormContentMiddleware`, which has already authorized this exact
   *     package for this exact caller against the verified JWT. Re-deriving a
   *     scope here would duplicate that check, not add one.
   *   - The key prefix belongs to the package's OWNER, and a platform-owned
   *     package is legitimately served to every tenant (`contentScope`). An
   *     `orgScope` predicate here would fail to resolve exactly those rows.
   *
   * It returns only the two location fields, so it cannot become a way to read
   * a package's other columns cross-tenant. Adding a field here without
   * re-reading the paragraph above would be a leak.
   */
  async findLocationByPackageDir(
    packageDir: string,
  ): Promise<{ packageDir: string; storagePrefix: string | null } | null> {
    const rows = await this.db.all<{
      package_dir: string;
      storage_prefix: string | null;
    }>(sql`
      SELECT package_dir, storage_prefix
      FROM scorm_packages
      WHERE package_dir = ${packageDir} AND is_active = 1
      LIMIT 1
    `);
    const row = rows[0];
    if (!row) return null;
    return {
      packageDir: row.package_dir,
      storagePrefix: row.storage_prefix,
    };
  }


  async listPackages(scope: OrgScope) {
    return this.db.all(sql`
      SELECT sp.*,
        -- ORG-SCOPED, unlike the package row itself. A platform-owned
        -- package is listed by every tenant (contentScope below) but an
        -- assignment and a tracking row each belong to one — unscoped, these
        -- counts would add up other tenants' learners.
        (SELECT COUNT(*) FROM user_scorm_assignments usa
         WHERE usa.package_id = sp.id AND ${orgScope('usa', scope)}) AS assigned_count,
        (SELECT COUNT(*) FROM scorm_tracking st
         WHERE st.package_id = sp.id AND ${orgScope('st', scope)}
           AND (st.lesson_status IN ('passed', 'completed')
                OR st.completion_status = 'completed')) AS completed_count,
        c.name AS course_name
      FROM scorm_packages sp
      LEFT JOIN courses c ON c.id = sp.course_id
      -- Provisional uploads are excluded: the lesson editor commits a package
      -- before its lesson is saved, and one whose lesson never saved is debris,
      -- not a library entry. It becomes visible the moment a lesson claims it.
      WHERE ${contentScope('sp', scope)} AND sp.claimed_at IS NOT NULL
      ORDER BY sp.created_at DESC
    `);
  }

  async findPackageWithCourse(scope: OrgScope, packageId: number) {
    const rows = await this.db.all(sql`
      SELECT sp.*, c.name AS course_name
      FROM scorm_packages sp
      LEFT JOIN courses c ON c.id = sp.course_id
      WHERE sp.id = ${packageId} AND ${contentScope('sp', scope)}
    `);
    return rows[0] ?? null;
  }

  async findPackage(scope: OrgScope, packageId: number) {
    const rows = await this.db
      // storagePrefix is selected because deletion needs to know WHERE the
      // files are, not just which row to remove. Still an explicit column
      // list, never SELECT * (§3.1).
      .select({
        id: scormPackages.id,
        packageDir: scormPackages.packageDir,
        storagePrefix: scormPackages.storagePrefix,
      })
      .from(scormPackages)
      .where(
        and(
          eq(scormPackages.id, packageId),
          eq(scormPackages.organizationId, scope.organizationId),
        ),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  /**
   * Roster for a package. The attempt count and best score come from correlated
   * subqueries rather than a second pass, so the admin list stays one round trip
   * however many learners are assigned (§7.1). Joining `scorm_packages` with
   * `scope` re-anchors the whole query to a package this admin actually owns.
   */
  async packageAssignments(scope: OrgScope, packageId: number) {
    return this.db.all(sql`
      SELECT usa.*, u.first_name, u.last_name, u.email, u.department,
             st.lesson_status, st.completion_status, st.score_raw,
             st.updated_at AS last_tracked,
             (SELECT COUNT(*) FROM scorm_attempts sa
               WHERE sa.user_id = usa.user_id AND sa.package_id = usa.package_id)
               AS attempt_count,
             (SELECT MAX(sa.percentage) FROM scorm_attempts sa
               WHERE sa.user_id = usa.user_id AND sa.package_id = usa.package_id)
               AS best_percentage,
             (SELECT MAX(sa.submitted_at) FROM scorm_attempts sa
               WHERE sa.user_id = usa.user_id AND sa.package_id = usa.package_id)
               AS last_submitted_at
      FROM user_scorm_assignments usa
      JOIN scorm_packages sp ON sp.id = usa.package_id
      JOIN users u ON u.id = usa.user_id
      LEFT JOIN scorm_tracking st
        ON st.user_id = usa.user_id AND st.package_id = usa.package_id
      -- BOTH predicates are required, and they say different things.
      -- contentScope(sp) is "this admin may see this package" — it is
      -- content, possibly platform-owned. orgScope(usa) is "these are MY
      -- learners' assignments" — an assignment is activity. With only the
      -- first, a platform package's roster listed every tenant's learners by
      -- name, email and department, which is a PII leak and not merely a
      -- miscounted total.
      WHERE usa.package_id = ${packageId}
        AND ${contentScope('sp', scope)}
        AND ${orgScope('usa', scope)}
      ORDER BY usa.assigned_at DESC
    `);
  }

  /* ── Attempts ── */

  /**
   * Appends one attempt. `attempt_number` is derived inside the statement so
   * the count and the insert cannot disagree, and no read is needed first.
   * `scorm_attempts` is activity — it takes the attempting LEARNER's own org,
   * which is `scope` here since the caller is that learner tracking their own
   * progress.
   */
  async appendAttempt(
    scope: OrgScope,
    values: {
      userId: number;
      packageId: number;
      scoreRaw: number | null;
      scoreMax: number | null;
      percentage: number | null;
      lessonStatus: string | null;
      completionStatus: string | null;
      successStatus: string | null;
      isPassed: number | null;
      totalTime: string | null;
      cmiData: string;
    },
  ): Promise<void> {
    await this.db.run(sql`
      INSERT INTO scorm_attempts
        (organization_id, user_id, package_id, attempt_number, score_raw, score_max,
         percentage, lesson_status, completion_status, success_status, is_passed,
         total_time, cmi_data, submitted_at)
      VALUES (
        ${scope.organizationId}, ${values.userId}, ${values.packageId},
        (SELECT COUNT(*) + 1 FROM scorm_attempts
          WHERE user_id = ${values.userId} AND package_id = ${values.packageId}),
        ${values.scoreRaw}, ${values.scoreMax}, ${values.percentage},
        ${values.lessonStatus}, ${values.completionStatus},
        ${values.successStatus}, ${values.isPassed},
        ${values.totalTime}, ${values.cmiData}, now()
      )
    `);
  }

  /** Every attempt one learner made on one package, newest first. */
  async listAttempts(scope: OrgScope, packageId: number, userId: number) {
    return this.db.all<{
      id: number;
      attempt_number: number;
      score_raw: number | null;
      score_max: number | null;
      percentage: number | null;
      lesson_status: string | null;
      completion_status: string | null;
      success_status: string | null;
      is_passed: number | null;
      total_time: string | null;
      cmi_data: string;
      submitted_at: string;
    }>(sql`
      SELECT id, attempt_number, score_raw, score_max, percentage,
             lesson_status, completion_status, success_status, is_passed,
             total_time, cmi_data, submitted_at
      FROM scorm_attempts
      WHERE package_id = ${packageId} AND user_id = ${userId}
        AND ${orgScope('scorm_attempts', scope)}
      ORDER BY attempt_number DESC
    `);
  }

  /**
   * Title/version for the attempts header. Separate from `findPackage`, which
   * selects only what the storage paths need and is deliberately narrow.
   */
  async findPackageSummary(scope: OrgScope, packageId: number) {
    const rows = await this.db
      .select({
        id: scormPackages.id,
        title: scormPackages.title,
        version: scormPackages.version,
        standard: scormPackages.standard,
      })
      .from(scormPackages)
      .where(
        and(
          eq(scormPackages.id, packageId),
          eq(scormPackages.organizationId, scope.organizationId),
        ),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  /** Name/email for the attempts header — the learner being inspected. */
  async findLearner(scope: OrgScope, userId: number) {
    const rows = await this.db.all<{
      id: number;
      first_name: string;
      last_name: string;
      email: string;
      department: string | null;
    }>(sql`
      SELECT id, first_name, last_name, email, department
      FROM users WHERE id = ${userId} AND ${orgScope('users', scope)}
    `);
    return rows[0] ?? null;
  }

  /** `scorm_packages` is content — it always takes the uploading admin's org. */
  async createPackage(
    scope: OrgScope,
    values: Omit<typeof scormPackages.$inferInsert, 'organizationId'>,
  ) {
    const [created] = await this.db
      .insert(scormPackages)
      .values({ ...values, organizationId: scope.organizationId })
      .returning();
    return created;
  }

  /**
   * How many lessons still use this package, in ANY organization (0113).
   * Deliberately unscoped: a platform package may sit in tenants' lessons, and
   * a duplicated course's lessons share their original's package row. Counts
   * only; returns no row.
   */
  async lessonsUsingPackage(packageId: number): Promise<number> {
    const rows = await this.db.all<{ n: number }>(sql`
      SELECT COUNT(*)::int AS n FROM lessons WHERE scorm_package_id = ${packageId}
    `);
    return Number(rows[0]?.n ?? 0);
  }

  async deletePackage(scope: OrgScope, packageId: number): Promise<void> {
    await this.db
      .delete(scormPackages)
      .where(
        and(
          eq(scormPackages.id, packageId),
          eq(scormPackages.organizationId, scope.organizationId),
        ),
      );
  }

  async learnerIdsInDepartment(
    scope: OrgScope,
    department: string,
  ): Promise<number[]> {
    const rows = await this.db.all<{ id: number }>(sql`
      SELECT id FROM users
      WHERE department = ${department} AND role = 'learner' AND is_active = 1
        AND ${orgScope('users', scope)}
    `);
    return rows.map((r) => Number(r.id));
  }

  /**
   * Restricts an admin-supplied list of learner ids to ones that actually
   * belong to `scope` — an id is untrusted input the moment it arrives in a
   * request body (§5.3), unlike `learnerIdsInDepartment`, which already reads
   * from `users` scoped.
   */
  async filterLearnersInOrg(
    scope: OrgScope,
    userIds: number[],
  ): Promise<number[]> {
    if (userIds.length === 0) return [];
    const rows = await this.db.all<{ id: number }>(sql`
      SELECT id FROM users
      WHERE id IN ${idList(userIds)} AND role = 'learner' AND ${orgScope('users', scope)}
    `);
    return rows.map((r) => Number(r.id));
  }

  /**
   * Bulk assign in ONE statement, returning how many rows were actually new.
   * The legacy handler issued an INSERT per learner inside a loop.
   *
   * `user_scorm_assignments` is activity — it takes the assigned LEARNER's own
   * org. Callers are expected to have already restricted `userIds` to `scope`
   * (`filterLearnersInOrg` / `learnerIdsInDepartment`), so `scope` here is what
   * is written, not re-validated.
   */
  async assignLearners(
    scope: OrgScope,
    packageId: number,
    userIds: number[],
    adminId: number,
  ): Promise<number> {
    if (userIds.length === 0) return 0;

    const result = await this.db
      .insert(userScormAssignments)
      .values(
        userIds.map((userId) => ({
          userId,
          packageId,
          assignedBy: adminId,
          organizationId: scope.organizationId,
        })),
      )
      .onConflictDoNothing();

    return result.rowCount ?? 0;
  }

  async unassignLearner(
    scope: OrgScope,
    packageId: number,
    userId: number,
  ): Promise<void> {
    await this.db
      .delete(userScormAssignments)
      .where(
        and(
          eq(userScormAssignments.packageId, packageId),
          eq(userScormAssignments.userId, userId),
          eq(userScormAssignments.organizationId, scope.organizationId),
        ),
      );
  }

  /* ── Learner ── */

  async listForLearner(scope: OrgScope, userId: number) {
    return this.db.all(sql`
      SELECT sp.id, sp.public_id, sp.title, sp.version, sp.standard, sp.entry_point, sp.package_dir,
             sp.created_at, c.name AS course_name, usa.assigned_at,
             st.lesson_status, st.completion_status, st.success_status,
             st.score_raw, st.score_max, st.total_time,
             st.updated_at AS last_tracked
      FROM user_scorm_assignments usa
      JOIN scorm_packages sp ON sp.id = usa.package_id AND sp.is_active = 1
      LEFT JOIN courses c ON c.id = sp.course_id
      LEFT JOIN scorm_tracking st
        ON st.package_id = sp.id AND st.user_id = usa.user_id
      WHERE usa.user_id = ${userId} AND ${contentScope('sp', scope)}
      ORDER BY usa.assigned_at DESC
    `);
  }

  /**
   * A learner reaches a package either by direct assignment or because it is
   * embedded as a lesson in a course they are enrolled on.
   */
  /**
   * The course a package is delivered through, or null when it is standalone.
   * Used by the journey gate — a standalone package has no course to lock.
   */
  async courseIdForPackage(scope: OrgScope, packageId: number): Promise<number | null> {
    const rows = await this.db.all<{ course_id: number }>(sql`
      SELECT cm.course_id
      FROM lessons l
      JOIN course_modules cm ON cm.id = l.module_id
      WHERE l.scorm_package_id = ${packageId} AND l.is_active = 1 AND cm.is_active = 1
        AND ${contentScope('cm', scope)}
      LIMIT 1
    `);
    return rows[0] ? Number(rows[0].course_id) : null;
  }

  async hasAccess(
    scope: OrgScope,
    userId: number,
    packageId: number,
  ): Promise<boolean> {
    const rows = await this.db.all<{ ok: number }>(sql`
      SELECT 1 AS ok FROM user_scorm_assignments
      WHERE user_id = ${userId} AND package_id = ${packageId}
        AND ${orgScope('user_scorm_assignments', scope)}
      UNION
      SELECT 1 AS ok FROM lessons l
      JOIN course_modules cm ON cm.id = l.module_id
      JOIN user_course_assignments uca ON uca.course_id = cm.course_id
      WHERE l.scorm_package_id = ${packageId} AND uca.user_id = ${userId}
        AND ${orgScope('uca', scope)}
      LIMIT 1
    `);
    return rows.length > 0;
  }

  /**
   * What launching an xAPI package needs (0091): its standard, files and
   * activity. Content-scoped like every package read; access is checked by the
   * service before this is reached.
   */
  async findLaunchPackage(scope: OrgScope, packageId: number) {
    const rows = await this.db.all<{
      id: number;
      title: string;
      standard: 'scorm' | 'tincan' | 'cmi5';
      entry_point: string;
      package_dir: string;
      activity_id: string | null;
      cmi5_move_on: string | null;
      cmi5_mastery_score: string | null;
    }>(sql`
      SELECT sp.id, sp.title, sp.standard, sp.entry_point, sp.package_dir, sp.activity_id,
             sp.cmi5_move_on, sp.cmi5_mastery_score
      FROM scorm_packages sp
      WHERE sp.id = ${packageId} AND sp.is_active = 1 AND ${contentScope('sp', scope)}
      LIMIT 1
    `);
    return rows[0] ?? null;
  }

  async findAccessiblePackage(
    scope: OrgScope,
    userId: number,
    packageId: number,
  ) {
    const rows = await this.db.all(sql`
      SELECT sp.id, sp.public_id, sp.title, sp.version, sp.standard, sp.entry_point, sp.package_dir,
             c.name AS course_name
      FROM scorm_packages sp
      LEFT JOIN courses c ON c.id = sp.course_id
      WHERE sp.id = ${packageId} AND sp.is_active = 1
        AND ${contentScope('sp', scope)}
        AND (
          EXISTS (SELECT 1 FROM user_scorm_assignments
                  WHERE user_id = ${userId} AND package_id = sp.id)
          OR EXISTS (
            SELECT 1 FROM lessons l
            JOIN course_modules cm ON cm.id = l.module_id
            JOIN user_course_assignments uca ON uca.course_id = cm.course_id
            WHERE l.scorm_package_id = sp.id AND uca.user_id = ${userId}
          )
        )
      LIMIT 1
    `);
    return rows[0] ?? null;
  }

  async findTracking(scope: OrgScope, userId: number, packageId: number) {
    const rows = await this.db.all<{
      id: number;
      user_id: number;
      package_id: number;
      lesson_status: string | null;
      completion_status: string | null;
      success_status: string | null;
      score_raw: number | null;
      score_min: number | null;
      score_max: number | null;
      total_time: string | null;
      suspend_data: string | null;
      location: string | null;
      cmi_data: string;
      updated_at: string;
    }>(sql`
      SELECT id, user_id, package_id, lesson_status, completion_status,
             success_status, score_raw, score_min, score_max, total_time,
             suspend_data, location, cmi_data, updated_at
      FROM scorm_tracking
      WHERE user_id = ${userId} AND package_id = ${packageId}
        AND ${orgScope('scorm_tracking', scope)}
    `);
    return rows[0] ?? null;
  }

  /** `scorm_tracking` is activity — it takes the tracked LEARNER's own org. */
  async upsertTracking(
    scope: OrgScope,
    values: {
      userId: number;
      packageId: number;
      lessonStatus: string;
      completionStatus: string;
      successStatus: string;
      scoreRaw: number | null;
      scoreMax: number | null;
      totalTime: string | null;
      suspendData: string | null;
      location: string | null;
      progressMeasure: number | null;
      cmiData: string;
    },
  ): Promise<void> {
    await this.db.run(sql`
      INSERT INTO scorm_tracking
        (organization_id, user_id, package_id, lesson_status, completion_status,
         success_status, score_raw, score_max, total_time, suspend_data,
         location, progress_measure, cmi_data, updated_at)
      VALUES (${scope.organizationId}, ${values.userId}, ${values.packageId},
              ${values.lessonStatus}, ${values.completionStatus},
              ${values.successStatus}, ${values.scoreRaw}, ${values.scoreMax},
              ${values.totalTime}, ${values.suspendData}, ${values.location},
              ${values.progressMeasure}, ${values.cmiData}, now())
      ON CONFLICT(user_id, package_id) DO UPDATE SET
        lesson_status     = excluded.lesson_status,
        completion_status = excluded.completion_status,
        success_status    = excluded.success_status,
        score_raw         = excluded.score_raw,
        score_max         = excluded.score_max,
        total_time        = excluded.total_time,
        suspend_data      = excluded.suspend_data,
        location          = excluded.location,
        progress_measure  = excluded.progress_measure,
        cmi_data          = excluded.cmi_data,
        updated_at        = excluded.updated_at
    `);
  }

  /**
   * Entitlement check for authenticated SCORM static content
   * (`multi-tenancy.md` §3.9), keyed on `package_dir` because that is the URL
   * segment the request carries — not the numeric package id.
   *
   * Mirrors `hasAccess` above: a learner reaches a package two ways, a direct
   * `user_scorm_assignments` row OR the package embedded as a lesson in a
   * course they are assigned. `client/components/learner/lesson-content.jsx`
   * always launches the player from a lesson, so checking assignments alone
   * would 404 every course-embedded package. An admin previews without an
   * assignment, entitled to any active package IN THEIR OWN ORG — kept as its
   * own obvious branch rather than folded into the UNION.
   *
   * `scope` is minted by the CALLER (`ScormContentMiddleware`, which has no
   * `@CurrentScope()` — it resolves the verified token by hand and builds the
   * scope from `payload.organizationId` itself) rather than trusted from
   * anywhere else.
   */
  async isEntitledByPackageDir(
    scope: OrgScope,
    userId: number,
    packageDir: string,
    isAdmin: boolean,
  ): Promise<boolean> {
    if (isAdmin) {
      const rows = await this.db.all<{ ok: number }>(sql`
        SELECT 1 AS ok FROM scorm_packages
        WHERE package_dir = ${packageDir} AND is_active = 1
          AND ${contentScope('scorm_packages', scope)}
        LIMIT 1
      `);
      return rows.length > 0;
    }

    const rows = await this.db.all<{ ok: number }>(sql`
      SELECT 1 AS ok
      FROM scorm_packages p
      JOIN user_scorm_assignments a
        ON a.package_id = p.id AND a.user_id = ${userId}
      WHERE p.package_dir = ${packageDir} AND p.is_active = 1
        AND ${contentScope('p', scope)}
      UNION
      SELECT 1 AS ok
      FROM scorm_packages p
      JOIN lessons l                   ON l.scorm_package_id = p.id
      JOIN course_modules cm           ON cm.id = l.module_id
      JOIN user_course_assignments uca ON uca.course_id = cm.course_id
      WHERE p.package_dir = ${packageDir} AND p.is_active = 1
        AND uca.user_id = ${userId}
        AND ${contentScope('p', scope)}
      LIMIT 1
    `);
    return rows.length > 0;
  }

  /**
   * Every lesson embedding this package on a course this learner holds. More
   * than one when the same package sits in several courses (a duplicated
   * course shares its original's package row, 0113): finishing the package
   * finishes it in each of them.
   */
  async findLinkedLessons(scope: OrgScope, userId: number, packageId: number) {
    return this.db.all<{ id: number; course_id: number }>(sql`
      SELECT DISTINCT l.id, cm.course_id FROM lessons l
      JOIN course_modules cm ON cm.id = l.module_id
      JOIN user_course_assignments uca ON uca.course_id = cm.course_id
      WHERE l.scorm_package_id = ${packageId} AND uca.user_id = ${userId}
        AND ${orgScope('uca', scope)}
      ORDER BY l.id
    `);
  }

  /** `user_lesson_completions` is activity — it takes the completing LEARNER's own org. */
  async markLessonComplete(
    scope: OrgScope,
    userId: number,
    lessonId: number,
  ): Promise<void> {
    await this.db
      .insert(userLessonCompletions)
      .values({ userId, lessonId, organizationId: scope.organizationId })
      .onConflictDoNothing();
  }
}
