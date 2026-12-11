import { randomUUID } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { CertificatesService } from '@/modules/certificates/certificates.service';
import { CompetenciesService } from '@/modules/competencies/competencies.service';
import { JourneyGateService } from '@/modules/journeys/journey-gate.service';

import type {
  AssignScormDto,
  SaveTrackingDto,
  TrackDatamodelDto,
} from './dto/scorm.dto';
import { parseInteractions } from './interactions.util';
import { parseManifest } from './manifest.parser';
import { ManifestError, parseCmi5Manifest, parseTincanManifest, type XapiManifest } from '@/common/xapi-package';
import type { OrgScope } from '@/database/org-scope';
import { JourneysService } from '@/modules/journeys/journeys.service';

import { ScormRepository } from './scorm.repository';
import { ScormDatamodelRepository } from './scorm-datamodel.repository';
import { ScormStorageService } from './storage/scorm-storage.service';
import { OverdueLockService } from '@/modules/due-date-extensions/overdue-lock.service';

interface CmiPayload {
  core?: {
    lesson_status?: string;
    lesson_location?: string;
    total_time?: string;
    score?: { raw?: unknown; max?: unknown };
  };
  lesson_status?: string;
  completion_status?: string;
  success_status?: string;
  score?: { raw?: unknown; max?: unknown };
  total_time?: string;
  suspend_data?: string;
  location?: string;
}

/**
 * How long a provisional package survives unclaimed.
 *
 * Hours, not minutes, on purpose: an admin who uploads a 100 MB package and
 * then works through the rest of the lesson form must never have it deleted
 * mid-edit. The fast path is the client's own rollback, which knows
 * immediately that its save failed; this is only for the cases the client
 * cannot cover — a closed tab, a dead network, a crashed browser.
 */
const PROVISIONAL_TTL_MINUTES = 12 * 60;

@Injectable()
export class ScormService {
  private readonly logger = new Logger(ScormService.name);
  constructor(
    private readonly repository: ScormRepository,
    private readonly storage: ScormStorageService,
    private readonly datamodel: ScormDatamodelRepository,
    private readonly certificates: CertificatesService,
    private readonly journeys: JourneysService,
    private readonly gate: JourneyGateService,
    private readonly competencies: CompetenciesService,
    private readonly overdueLock: OverdueLockService,
  ) {}

  /* ── Admin ── */

  async listPackages(scope: OrgScope) {
    return { packages: await this.repository.listPackages(scope) };
  }

  async packageDetail(scope: OrgScope, packageId: number) {
    const pkg = await this.repository.findPackageWithCourse(scope, packageId);
    if (!pkg) throw new NotFoundException('Package not found');

    return {
      package: pkg,
      assignments: await this.repository.packageAssignments(scope, packageId),
    };
  }

  async upload(
    scope: OrgScope,
    file: Express.Multer.File | undefined,
    adminId: number,
    body: {
      title?: string;
      course_id?: string;
      provisional?: string;
      // Resolved from the public UUID by the controller (§10.34). Null when no
      // course was named or the id did not resolve.
      courseId?: number | null;
    },
  ) {
    if (!file) {
      throw new UnprocessableEntityException('No SCORM package file received');
    }
    if (!file.originalname.toLowerCase().endsWith('.zip')) {
      throw new UnprocessableEntityException(
        'File must be a .zip SCORM or xAPI package',
      );
    }

    // Fail before decompressing: on the s3 driver a missing credential is a
    // 503, and spending CPU unzipping 100 MB first only delays the same answer.
    if (!this.storage.isReady) {
      throw new ServiceUnavailableException(
        `SCORM storage (driver "${this.storage.driverKind}") is not configured ` +
          `on this server. Missing: ${this.storage.missingConfig.join(', ')}. ` +
          'Set them on the API server and restart it — configuration is read ' +
          'once at startup.',
      );
    }

    /**
     * Collect abandoned provisional uploads before adding another. No
     * scheduler exists in this codebase, and adding one to run a query that is
     * almost always empty would be disproportionate — an upload is exactly the
     * moment debris from a previous upload is worth clearing, and it is the
     * only moment this endpoint is reached. Failure here must never fail the
     * upload (§8.4).
     */
    void this.sweepProvisional();

    const isProvisional =
      body.provisional === '1' ||
      body.provisional === 'true';

    const packageDir = randomUUID();
    // Captured so the catch block can clean up whichever storage was used.
    // On s3 the prefix is only known after extract() returns, so the fallback
    // is the driver's own reconstruction from packageDir.
    let storagePrefix: string | null = null;

    try {
      const extracted = await this.storage.extract(
        packageDir,
        file.buffer,
        // The OWNER's org — this is what becomes the tenant segment of the key
        // prefix, and it is taken from the verified scope, never the body.
        scope.organizationId,
      );
      if (extracted === null) {
        throw new UnprocessableEntityException(
          'No imsmanifest.xml, cmi5.xml or tincan.xml at the top of the zip: not a SCORM or xAPI package',
        );
      }
      storagePrefix = extracted.storagePrefix;

      // SCORM, or an xAPI package beside it (0091, §10.73): Tin Can or cmi5.
      const xapi = readXapiManifest(extracted.manifestName, extracted.manifestXml);
      const parsed = xapi
        ? { version: '2004' as const, title: xapi.title, entryPoint: xapi.entryPoint, durationMinutes: null }
        : parseManifest(extracted.manifestXml);
      const created = await this.repository.createPackage(scope, {
        title: body.title?.trim() || parsed.title,
        version: parsed.version,
        standard: xapi?.standard ?? 'scorm',
        activityId: xapi?.activityId ?? null,
        cmi5MoveOn: xapi?.moveOn ?? null,
        cmi5MasteryScore: xapi?.masteryScore === null || xapi?.masteryScore === undefined ? null : String(xapi.masteryScore),
        entryPoint: parsed.entryPoint,
        packageDir,
        // Null on the local driver; the key prefix on s3. This is what makes
        // the two drivers coexist per package rather than as a flag day.
        storagePrefix,
        /**
         * The lesson editor sends `provisional` because it must upload before
         * it can save the lesson, so its package is not real until that lesson
         * lands. Every other caller (the SCORM library page) is claimed at
         * once, which is why the flag is opt-IN rather than the default —
         * an existing caller cannot accidentally create sweepable debris.
         */
        claimedAt: isProvisional ? null : new Date().toISOString(),
        courseId: body.courseId ?? null,
        createdBy: adminId,
        // Null when the manifest declares no typicalLearningTime, which is the
        // signal the lesson form uses to ask the admin for it instead.
        durationMinutes: parsed.durationMinutes,
      });

      return { package: created };
    } catch (error) {
      // Never leave orphaned files behind on a failed upload — on s3 those are
      // objects nothing references, billed forever.
      await this.storage.remove({ packageDir, storagePrefix });
      throw error;
    }
  }

  /**
   * One learner's full attempt history on a package, for the admin view.
   *
   * Each attempt carries its own question breakdown, parsed from the CMI
   * snapshot taken at submission — so attempt 1's answers stay attempt 1's,
   * rather than every attempt showing the latest state. `reportsQuestions`
   * tells the UI whether the package emits interactions at all, so it can say
   * so instead of rendering an empty table.
   */
  async learnerAttempts(scope: OrgScope, packageId: number, userId: number) {
    const pkg = await this.repository.findPackageSummary(scope, packageId);
    if (!pkg) throw new NotFoundException('Package not found');

    const learner = await this.repository.findLearner(scope, userId);
    if (!learner) throw new NotFoundException('Learner not found');

    const rows = await this.repository.listAttempts(scope, packageId, userId);

    const attempts = rows.map((row) => {
      const interactions = parseInteractions(row.cmi_data);
      return {
        id: row.id,
        attempt_number: row.attempt_number,
        score_raw: row.score_raw,
        score_max: row.score_max,
        percentage: row.percentage,
        lesson_status: row.lesson_status,
        completion_status: row.completion_status,
        success_status: row.success_status,
        // null = the package never graded this, which is not the same as failed
        is_passed: row.is_passed === null ? null : row.is_passed === 1,
        total_time: row.total_time,
        submitted_at: row.submitted_at,
        interactions,
        correct_count: interactions.filter((i) => i.isCorrect === true).length,
        question_count: interactions.length,
      };
    });

    return {
      package: { id: pkg.id, title: pkg.title, version: pkg.version },
      learner,
      attempts,
      reportsQuestions: attempts.some((a) => a.question_count > 0),
    };
  }


  /**
   * Persists a batch of SCORM data-model deltas.
   *
   * Access is re-checked on every batch rather than trusted from the launch:
   * the player holds the tab open for as long as the learner leaves it open,
   * and an assignment can be revoked in the meantime. Cheaper than it looks —
   * one `hasAccess` query, and flushes are batched by the bridge rather than
   * sent per SetValue.
   *
   * 404, not 403, for a package the learner cannot reach. A 403 would confirm
   * the package exists, which is the one thing a caller probing package ids is
   * trying to learn — the same reasoning as `ScormContentMiddleware`. Note the
   * deliberate difference from §5.3's general rule: there, 403-vs-404 tells an
   * owner something useful about their own resource; here the id space is
   * guessable and the distinction leaks.
   */
  async trackDatamodel(
    scope: OrgScope,
    userId: number,
    packageId: number,
    dto: TrackDatamodelDto,
  ) {
    const pkg = await this.repository.findPackageSummary(scope, packageId);
    if (!pkg) throw new NotFoundException('Package not found');

    const allowed = await this.repository.hasAccess(scope, userId, packageId);
    if (!allowed) throw new NotFoundException('Package not found');

    const written = await this.datamodel.insertBatch(
      scope,
      userId,
      packageId,
      dto.deltas.map((delta) => ({
        elementKey: delta.element_key,
        // undefined (absent) and null (explicitly cleared) both store as NULL.
        elementValue: delta.element_value ?? null,
      })),
    );

    // The count is returned rather than a bare { ok: true } so the bridge can
    // tell a partially-rejected batch from a delivered one instead of assuming.
    return { tracked: written };
  }

  /** One learner's own runtime timeline, paginated (§7.6). */
  async datamodelForLearner(
    scope: OrgScope,
    userId: number,
    packageId: number,
    limit: number,
    offset: number,
  ) {
    const allowed = await this.repository.hasAccess(scope, userId, packageId);
    if (!allowed) throw new NotFoundException('Package not found');

    const [entries, total] = await Promise.all([
      this.datamodel.listForLearner(scope, userId, packageId, limit, offset),
      this.datamodel.countForLearner(scope, userId, packageId),
    ]);
    return { entries, total, limit, offset };
  }

  /**
   * An admin reading one learner's timeline. Separate from the learner method
   * because the ownership rule is different — an admin is allowed to read a
   * learner they do not own the row of, but only inside their own org, which
   * `findLearner` enforces before anything is returned.
   */
  async datamodelForAdmin(
    scope: OrgScope,
    packageId: number,
    userId: number,
    limit: number,
    offset: number,
  ) {
    const pkg = await this.repository.findPackageSummary(scope, packageId);
    if (!pkg) throw new NotFoundException('Package not found');

    const learner = await this.repository.findLearner(scope, userId);
    if (!learner) throw new NotFoundException('Learner not found');

    const [entries, total, latest] = await Promise.all([
      this.datamodel.listForLearner(scope, userId, packageId, limit, offset),
      this.datamodel.countForLearner(scope, userId, packageId),
      this.datamodel.latestByElement(scope, userId, packageId),
    ]);

    return {
      package: { id: pkg.id, title: pkg.title, version: pkg.version },
      learner,
      entries,
      total,
      limit,
      offset,
      // The reconstructed current data model, so the screen does not have to
      // fold the timeline itself and get a different answer than the DB would.
      latest,
    };
  }


  /**
   * Marks a package as in use, called when a lesson successfully references it.
   * Exported through the module so `CoursesService` can reach it — the
   * repository stays private (§3.2).
   */
  async claimPackage(scope: OrgScope, packageId: number): Promise<void> {
    await this.repository.claimPackage(scope, packageId);
  }

  /**
   * Deletes provisional packages nothing claimed, and their files.
   *
   * Best-effort in the strongest sense: it is housekeeping, it is triggered by
   * an unrelated request, and nothing about the caller depends on it. Every
   * failure is logged and swallowed (§8.4).
   */
  async sweepProvisional(): Promise<number> {
    try {
      const abandoned = await this.repository.sweepUnclaimed(
        PROVISIONAL_TTL_MINUTES,
      );
      for (const location of abandoned) {
        await this.storage.remove(location);
      }
      if (abandoned.length > 0) {
        this.logger.log(
          `Swept ${abandoned.length} abandoned provisional SCORM package(s).`,
        );
      }
      return abandoned.length;
    } catch (error) {
      this.logger.warn(
        `Provisional SCORM sweep failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return 0;
    }
  }

  async deletePackage(scope: OrgScope, packageId: number) {
    const pkg = await this.repository.findPackage(scope, packageId);
    if (!pkg) throw new NotFoundException('Package not found');

    /*
     * Never while a lesson still uses it (0113). The lesson foreign key is
     * ON DELETE SET NULL, so the delete itself would succeed, leave every such
     * lesson with no content, and remove files a duplicated course (which
     * shares its original's package row) still plays. Remove it from those
     * lessons first.
     */
    const inUse = await this.repository.lessonsUsingPackage(packageId);
    if (inUse > 0) {
      throw new ConflictException({
        code: 'PACKAGE_IN_USE',
        message:
          `This package is used by ${inUse} lesson${inUse === 1 ? '' : 's'}. ` +
          'Remove it from ' + (inUse === 1 ? 'that lesson' : 'those lessons') + ' before deleting it.',
      });
    }

    // Row first (cascades to assignments + tracking), then the files.
    await this.repository.deletePackage(scope, packageId);
    await this.storage.remove({
      packageDir: pkg.packageDir,
      storagePrefix: pkg.storagePrefix ?? null,
    });

    return { message: 'Package deleted' };
  }

  async assign(scope: OrgScope, packageId: number, adminId: number, dto: AssignScormDto) {
    const pkg = await this.repository.findPackage(scope, packageId);
    if (!pkg) throw new NotFoundException('Package not found');

    let targets = dto.user_ids ?? [];
    if (targets.length === 0 && dto.department) {
      // Already scoped — a department query cannot reach another org.
      targets = await this.repository.learnerIdsInDepartment(scope, dto.department);
    } else if (targets.length > 0) {
      // user_ids come from the request body, so they are caller-supplied and
      // must be filtered to this organization. The composite FK would reject
      // a foreign id, but as a constraint violation — one bad id would fail
      // the whole batch and answer the admin with "Internal server error"
      // instead of a 404 naming the problem.
      const inScope = await this.repository.filterLearnersInOrg(scope, targets);
      if (inScope.length !== targets.length) {
        throw new NotFoundException('One or more learners were not found');
      }
      targets = inScope;
    }
    if (targets.length === 0) {
      throw new UnprocessableEntityException('No learners specified');
    }

    const assigned = await this.repository.assignLearners(
      scope,
      packageId,
      targets,
      adminId,
    );
    return { assigned, total: targets.length };
  }

  async unassign(scope: OrgScope, packageId: number, userId: number) {
    await this.repository.unassignLearner(scope, packageId, userId);
    return { message: 'Learner removed from package' };
  }

  /**
   * Entitlement check for the SCORM static-content middleware
   * (`multi-tenancy.md` §3.9). The middleware sits outside the Nest guard
   * chain — it authenticates the token by hand — but must still route
   * through this service rather than the repository directly
   * (`BACKEND_STRUCTURE.md` §3: never skip a layer; this is a business
   * rule, not a raw query).
   */
  /**
   * Called by `ScormContentMiddleware`, which runs OUTSIDE the Nest guard
   * chain and therefore has no `@CurrentScope()`. It mints the scope from the
   * organizationId in the verified JWT instead — the same claim
   * TenantContextGuard would have used.
   */
  async isEntitledToPackageDir(
    scope: OrgScope,
    userId: number,
    packageDir: string,
    isAdmin: boolean,
  ): Promise<boolean> {
    return this.repository.isEntitledByPackageDir(
      scope,
      userId,
      packageDir,
      isAdmin,
    );
  }

  /**
   * Throws unless `packageId` is visible to this organization.
   *
   * `lessons.scorm_package_id` is a SINGLE-column foreign key: the composite
   * set deliberately excludes the activity/content edge, because SQL cannot
   * express "my org OR the platform org" (§3.5). So the database CANNOT catch
   * a cross-org reference here, and this is the enforcement point the spec
   * names (§3.4, §6.15).
   *
   * Without it an admin who cannot SEE another org's package can still
   * REFERENCE it by guessing an id, and its title and version then surface
   * through the learner-detail read.
   */
  async assertPackageInScope(
    scope: OrgScope,
    packageId: number,
  ): Promise<void> {
    const pkg = await this.repository.findPackage(scope, packageId);
    if (!pkg) throw new NotFoundException('SCORM package not found');
  }

  /* ── Learner ── */

  async listForLearner(scope: OrgScope, userId: number) {
    return { packages: await this.repository.listForLearner(scope, userId) };
  }

  async packageForLearner(scope: OrgScope, userId: number, packageId: number) {
    const pkg = await this.repository.findAccessiblePackage(scope, userId, packageId);
    if (!pkg) throw new NotFoundException('Package not found or not assigned');
    return { package: pkg };
  }

  async tracking(scope: OrgScope, userId: number, packageId: number) {
    await this.assertAccess(scope, userId, packageId);
    return { tracking: await this.repository.findTracking(scope, userId, packageId) };
  }

  /**
   * Persists a CMI snapshot. Normalises SCORM 1.2 (fields under `cmi.core`) and
   * SCORM 2004 (fields at the root) into one row, and keeps the full blob so no
   * data is lost regardless of version.
   */
  async saveTracking(
    scope: OrgScope,
    userId: number,
    packageId: number,
    dto: SaveTrackingDto,
  ) {
    await this.assertAccess(scope, userId, packageId);
    // Due-date lock (0098): covers SCORM commits and xAPI launch statements.
    const lockCourseId = await this.repository.courseIdForPackage(scope, packageId);
    if (lockCourseId !== null) {
      await this.overdueLock.assertNotLocked(scope, userId, lockCourseId);
    }

    // Read before the upsert overwrites it: whether this commit is the moment
    // the learner *became* finished is the only signal available for closing an
    // attempt, and it is gone once the row is updated.
    const previous = await this.repository.findTracking(scope, userId, packageId);

    const cmi = dto.cmi_data as CmiPayload;

    const lessonStatus =
      cmi?.core?.lesson_status ?? cmi?.lesson_status ?? 'not attempted';
    const completionStatus =
      cmi?.completion_status ??
      (lessonStatus === 'completed' || lessonStatus === 'passed'
        ? 'completed'
        : 'incomplete');
    const successStatus =
      cmi?.success_status ??
      (lessonStatus === 'passed'
        ? 'passed'
        : lessonStatus === 'failed'
          ? 'failed'
          : 'unknown');

    /**
     * An EMPTY score is not a score of zero.
     *
     * SCORM 1.2 initialises `cmi.core.score.raw` to `""`, and `Number("")` is
     * 0 — so a package that never scored anything was stored as having scored
     * zero. Seen in production: a learner who completed a package with no
     * quiz in it was recorded `score_raw: 0, score_max: 100`, which reads as
     * a total failure rather than as "not graded". The same distinction this
     * codebase draws everywhere else between an em dash and a 0.
     */
    const numberOrNull = (v: unknown): number | null => {
      if (v === null || v === undefined) return null;
      const text = String(v).trim();
      if (text === '') return null;
      const n = Number(text);
      return Number.isFinite(n) ? n : null;
    };

    const scoreRaw = numberOrNull(cmi?.core?.score?.raw ?? cmi?.score?.raw);
    const scoreMax = numberOrNull(cmi?.core?.score?.max ?? cmi?.score?.max);

    const progressMeasure = scormProgressMeasure(cmi, {
      lessonStatus,
      completionStatus,
      successStatus,
    });

    await this.repository.upsertTracking(scope, {
      userId,
      packageId,
      lessonStatus,
      completionStatus,
      successStatus,
      scoreRaw,
      scoreMax,
      totalTime: cmi?.core?.total_time ?? cmi?.total_time ?? null,
      suspendData: cmi?.suspend_data ?? null,
      location: cmi?.core?.lesson_location ?? cmi?.location ?? null,
      progressMeasure,
      cmiData: JSON.stringify(cmi),
    });

    /**
     * The lesson is complete when the package reports the CONTENT finished —
     * whatever it thinks of the learner's score.
     *
     * `failed` is deliberately included, and that is a change. It used to be
     * excluded on the reasoning that "a failed attempt must not complete a
     * lesson or issue a certificate", which conflates two different things:
     *
     *   - DID THEY WORK THROUGH IT          -> what a lesson records
     *   - DID THEY DEMONSTRATE COMPETENCE   -> what an assessment records
     *
     * A package's internal quiz is not the course's assessment. Course
     * completion already requires passing the real one (§10.11), and that is
     * untouched here — so a learner who finishes a package and fails its
     * embedded quiz still cannot complete the course or earn a certificate.
     * What they can now do is reach the NEXT LESSON, which is the whole
     * point: the sequential gate asks "have you done this one", and under the
     * old rule a failed quiz locked somebody out of the rest of the module
     * with no way forward and nothing on screen explaining why.
     *
     * The score and the pass/fail are still recorded in full, on the tracking
     * row and on every attempt, and still shown to the admin. Nothing is
     * being hidden — it simply no longer gates the gate.
     *
     * CREDIT IS A SEPARATE QUESTION AND IS NOT WIDENED. See `packageFailed`
     * below: a commit reporting failure completes the lesson but does not
     * trigger certificate issue, because a course with no assessment of its
     * own would otherwise certify somebody the package had just failed.
     */
    const isDone =
      completionStatus === 'completed' ||
      lessonStatus === 'passed' ||
      lessonStatus === 'completed' ||
      lessonStatus === 'failed' ||
      successStatus === 'failed';

    /** The package says they did not pass. Unlocks, but does not credit. */
    const packageFailed =
      lessonStatus === 'failed' || successStatus === 'failed';

    /**
     * Close an attempt on the transition into a finished state.
     *
     * Deliberately NOT `isDone`: that decides whether the *lesson* is complete,
     * and a failed attempt must not complete a lesson or issue a certificate.
     * A failed attempt is still a submission the admin needs to see, so
     * "finished" here includes `failed` where "done" above does not.
     *
     * The player commits repeatedly — on Commit, on Finish, on unmount — so
     * appending on every finished commit would record one sitting many times.
     * Requiring the previous state to be unfinished collapses that to one row
     * per submission.
     *
     * The known cost: a package that never resets its status on a retake (no
     * `ab-initio`, stays "passed") reads as the same finished attempt, so the
     * retake is not recorded. A learner who abandons midway is likewise not
     * recorded, which is the intent.
     */
    const isSubmission = isTerminal(
      lessonStatus,
      completionStatus,
      successStatus,
    );
    const wasSubmission = isTerminal(
      previous?.lesson_status ?? null,
      previous?.completion_status ?? null,
      previous?.success_status ?? null,
    );

    if (isSubmission && !wasSubmission) {
      const percentage =
        scoreRaw !== null && scoreMax !== null && scoreMax > 0
          ? Math.round((scoreRaw / scoreMax) * 100)
          : null;

      // Null, not false, when the package only reports completion: "not graded"
      // and "failed" are different things and must not render the same.
      const isPassed =
        successStatus === 'passed' || lessonStatus === 'passed'
          ? 1
          : successStatus === 'failed' || lessonStatus === 'failed'
            ? 0
            : null;

      await this.repository.appendAttempt(scope, {
        userId,
        packageId,
        scoreRaw,
        scoreMax,
        percentage,
        lessonStatus,
        completionStatus,
        successStatus,
        isPassed,
        totalTime: cmi?.core?.total_time ?? cmi?.total_time ?? null,
        cmiData: JSON.stringify(cmi),
      });
    }

    if (isDone) {
      // Every course this learner holds that embeds the package: a duplicated
      // course shares its original's package row (0113), and finishing the
      // package finishes that lesson in each of them.
      const linked = await this.repository.findLinkedLessons(scope, userId, packageId);
      for (const lesson of linked) {
        // The content was worked through. This is what unlocks the next
        // lesson, and it happens whatever the package thought of the score.
        await this.repository.markLessonComplete(scope, userId, Number(lesson.id));

        /*
         * Credit, however, is withheld on a reported failure.
         *
         * `autoIssue` re-derives course completion itself and will refuse
         * unless every lesson is done AND the course assessment is passed
         * (§10.11) — but a course carrying NO assessment of its own has
         * nothing else to check, so the package's own verdict is the only
         * one there is. Issuing there would hand a certificate to somebody
         * the package had just failed.
         *
         * A retake that passes commits again and takes this branch, so
         * nothing is permanently withheld.
         *
         * Known and accepted: this only inspects THIS commit. A learner who
         * fails an early SCORM lesson and then finishes the rest will have
         * the last commit trigger issue, and the earlier failure is not
         * re-read. Closing that means teaching the completion snapshot about
         * per-package pass state, which reaches hours, certificates and
         * journeys and deserves its own change.
         */
        if (!packageFailed) {
          await this.certificates.autoIssue(scope, userId, Number(lesson.course_id));
          // Passing the assessment can be what finishes the course, and the
          // course can be the last step of a journey (spec §4.2).
          await this.journeys.onCourseProgress(scope, userId, Number(lesson.course_id));
          // Record any competencies the course imparts (spec ai-insights.md).
          await this.competencies.onCourseCompleted(scope, userId, Number(lesson.course_id));
        }
      }
    }

    return { message: 'Tracking saved' };
  }

  /**
   * An xAPI package a learner may launch now (0091), for the xAPI module's
   * launch route. Same access and journey gate as every SCORM route, and 404
   * (not 403) for a package that is not an xAPI package or not reachable.
   */
  async xapiLaunchTarget(scope: OrgScope, userId: number, packageId: number) {
    const pkg = await this.repository.findLaunchPackage(scope, packageId);
    if (!pkg || pkg.standard === 'scorm') throw new NotFoundException('xAPI package not found');
    await this.assertAccess(scope, userId, packageId);
    return pkg;
  }

  /** The learner's current tracking row, for an xAPI statement's previous state. */
  async currentTracking(scope: OrgScope, userId: number, packageId: number) {
    return this.repository.findTracking(scope, userId, packageId);
  }

  /**
   * The one chokepoint every learner-facing SCORM route already goes through,
   * which is why the journey gate belongs here rather than on each route: a
   * package attached to a locked lesson must not launch, track or commit, and
   * a commit is what completes the lesson and advances the journey.
   *
   * A standalone package (assigned directly, in no lesson) has no course to
   * gate, so `courseIdForPackage` returns null and the gate is skipped.
   */
  private async assertAccess(
    scope: OrgScope,
    userId: number,
    packageId: number,
  ): Promise<void> {
    if (!(await this.repository.hasAccess(scope, userId, packageId))) {
      throw new ForbiddenException('Not enrolled in this package');
    }
    const courseId = await this.repository.courseIdForPackage(scope, packageId);
    if (courseId !== null) {
      await this.gate.assertUnlocked(scope, userId, courseId);
    }
  }
}

/**
 * The xAPI manifest of a Tin Can or cmi5 package, or null for SCORM. A
 * manifest that cannot be read is a 422 naming what is wrong.
 */
function readXapiManifest(name: string, xml: string): XapiManifest | null {
  if (name !== 'tincan.xml' && name !== 'cmi5.xml') return null;
  try {
    return name === 'cmi5.xml' ? parseCmi5Manifest(xml) : parseTincanManifest(xml);
  } catch (e) {
    if (e instanceof ManifestError) throw new UnprocessableEntityException(e.message);
    throw e;
  }
}

/**
 * Has the content reported that this sitting is over — passed OR failed?
 *
 * Covers both dialects: SCORM 1.2 puts the verdict in `lesson_status`, 2004
 * splits it across `completion_status` and `success_status`.
 */
function isTerminal(
  lessonStatus: string | null,
  completionStatus: string | null,
  successStatus: string | null,
): boolean {
  return (
    completionStatus === 'completed' ||
    lessonStatus === 'passed' ||
    lessonStatus === 'completed' ||
    lessonStatus === 'failed' ||
    successStatus === 'passed' ||
    successStatus === 'failed'
  );
}

/**
 * A 0..1 progress fraction for an IN-PROGRESS SCORM lesson, or null when the
 * package gives no usable partial signal (the lesson then stays binary).
 *
 * Three sources, in order of how much we trust them:
 *
 *  1. Finished already — completed / passed in either dialect — is 1.0. These
 *     rows are excluded from the partial sum by the course query (they are
 *     counted as a whole completed lesson), but returning 1 keeps the stored
 *     value honest.
 *  2. `cmi.progress_measure` (SCORM 2004) — the STANDARD field, a 0..1 number.
 *  3. A recognised `suspend_data` completion bitfield — a best-effort fallback
 *     for SCORM 1.2, which has no progress field at all. It fires ONLY when
 *     suspend_data is JSON carrying `c` as a pure 0/1 string (one tool's
 *     "completed slides" bitmap); the fraction is the share of 1s. Any other
 *     shape falls through to null, so an unknown package is never given a wrong
 *     number — it simply stays binary.
 */
export function scormProgressMeasure(
  cmi: CmiPayload | null | undefined,
  status: {
    lessonStatus: string | null;
    completionStatus: string | null;
    successStatus: string | null;
  },
): number | null {
  const done = new Set(['completed', 'passed']);
  if (
    done.has(status.completionStatus ?? '') ||
    done.has(status.lessonStatus ?? '') ||
    status.successStatus === 'passed'
  ) {
    return 1;
  }

  // SCORM 2004 standard.
  const pm = (cmi as Record<string, unknown> | null | undefined)?.[
    'progress_measure'
  ];
  if (pm !== null && pm !== undefined && String(pm).trim() !== '') {
    const n = Number(pm);
    if (Number.isFinite(n) && n >= 0 && n <= 1) return n;
  }

  // SCORM 1.2 best-effort: a completion bitfield in suspend_data.
  const sd = cmi?.suspend_data;
  if (typeof sd === 'string' && sd.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(sd) as Record<string, unknown>;
      const bits = parsed?.c;
      if (typeof bits === 'string' && bits.length > 0 && /^[01]+$/.test(bits)) {
        const ones = bits.split('').filter((b) => b === '1').length;
        return ones / bits.length;
      }
    } catch {
      /* opaque suspend_data from some other tool — leave it binary */
    }
  }

  return null;
}
