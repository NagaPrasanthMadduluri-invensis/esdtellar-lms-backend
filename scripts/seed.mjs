/**
 * Seed data for a FRESH database.
 *
 * Relocated verbatim from the old client/lib/db/schema.js — the server owns the
 * database, so its seed data lives here too. Kept as a standalone .mjs script
 * rather than compiled TypeScript because it is a one-shot data loader, not
 * application code: it never runs in the request path.
 *
 * Table creation is NOT done here — that is src/database/migrations/0000_baseline_schema.sql,
 * applied automatically on server boot. This file only inserts rows.
 *
 * Every seed function checks COUNT before inserting, so re-running is safe.
 *
 * Multi-tenant (spec `specs/multi-tenancy.md` §3.3): every table this script
 * writes to has organization_id NOT NULL, so this run targets exactly ONE
 * organization, resolved by the ORG_SLUG env var (default "edstellar") and
 * created if it does not exist yet.
 *
 *   npm run db:seed -- --confirm
 *   ORG_SLUG=acme npm run db:seed -- --confirm
 */

import pg from "pg";
pg.types.setTypeParser(20, Number); // int8 / bigint
pg.types.setTypeParser(1700, Number); // numeric
import { readFileSync } from "node:fs";
import { scryptSync, randomBytes } from "node:crypto";

/**
 * Thin adapter so every existing `db.execute(...)` call site below keeps its
 * current call shape (a string, or `{ sql, args }`) against a `pg.Pool`
 * instead of a libsql `Client`. Only each SQL string's placeholder syntax,
 * `RETURNING id` clauses, and `ON CONFLICT` clauses change (see steps below) —
 * the JS call sites themselves do not.
 */
function makeDb(pool) {
  return {
    async execute(query) {
      const { sql, args } =
        typeof query === "string" ? { sql: query, args: [] } : query;
      return pool.query(sql, args);
    },
  };
}

/* ─────────────────────────────────────────────
   PASSWORD HASHING (Node.js built-in crypto)
───────────────────────────────────────────── */

export function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  const buf = scryptSync(password, salt, 64);
  return `${buf.toString("hex")}.${salt}`;
}

/* ─────────────────────────────────────────────
   ORGANIZATIONS (multi-tenancy — spec §3.3)

   `organization_id` is NOT NULL on all 21 tenant-owned tables, so every insert
   below needs one before it can succeed. This script seeds ONE target
   organization end to end, resolved once here and threaded through every
   seed function as `orgId`.

   Two things are bootstrapped, idempotently, before any seeding runs:
   - the platform organization (`is_platform = true`, slug `__platform`) —
     `OrganizationsService.onModuleInit` throws at boot without one, so a
     database seeded from scratch must have it even though this script never
     writes content into it.
   - the target organization itself, resolved by `ORG_SLUG` (default
     `edstellar`), created if it does not exist yet.
───────────────────────────────────────────── */

/** Ensures exactly one `is_platform = true` row exists. Returns its id. */
export async function ensurePlatformOrganization(db) {
  const existing = (
    await db.execute("SELECT id FROM organizations WHERE is_platform = true")
  ).rows[0];
  if (existing) return existing.id;

  const created = await db.execute({
    sql: "INSERT INTO organizations (name, slug, is_platform) VALUES ($1, $2, true) RETURNING id",
    args: ["Edstellar Platform", "__platform"],
  });
  return created.rows[0].id;
}

/**
 * Resolves the organization this seed run targets, by slug — creating it if
 * it does not exist, so the script works both against this database (where
 * `edstellar`, `invensis-technologies` etc. already exist) and a fresh one.
 */
export async function resolveTargetOrganization(db, slug) {
  const existing = (
    await db.execute({
      sql: "SELECT id, name FROM organizations WHERE slug = $1",
      args: [slug],
    })
  ).rows[0];
  if (existing) return existing;

  const name = slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(" ");
  const created = await db.execute({
    sql: "INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id, name",
    args: [name, slug],
  });
  return created.rows[0];
}

/* ─────────────────────────────────────────────
   SEED DATA
───────────────────────────────────────────── */

/**
 * Demo seeding is opt-in, always.
 *
 * A freshly reset production install and a brand-new developer database look
 * identical from the inside — both hold one admin and nothing else — so the
 * script cannot tell them apart by inspection. Rather than guess, it requires
 * an explicit flag. That way `npm run db:seed`, run by habit or by a deploy
 * script against the system an admin has just been handed, does nothing.
 *
 * It does NOT refuse a database that already holds data. It used to, and the
 * refusal was removed deliberately so a populated database can be re-seeded
 * without editing this file first. Know what that means before you use it:
 * the later steps here have weaker guards than the first and WILL re-insert
 * demo learners and courses into a live system. `--confirm` is now the only
 * thing standing between a stray `npm run db:seed` and fake data in front of
 * a real admin.
 *
 * The counts are still read and still printed, because seeing "this database
 * holds 3 courses and 2 learners" immediately before demo data lands on top of
 * them is the difference between a deliberate act and an accident.
 *
 * Scoped to the target organization, not the whole database: other
 * organizations holding courses and learners is expected in a multi-tenant
 * install and says nothing about whether THIS org has already been seeded.
 */
export async function assertSeedingIntended(db, orgId, { confirmed = false } = {}) {
  const courses = Number(
    (
      await db.execute({
        sql: "SELECT COUNT(*) AS c FROM courses WHERE organization_id = $1",
        args: [orgId],
      })
    ).rows[0].c,
  );
  const learners = Number(
    (
      await db.execute({
        sql: "SELECT COUNT(*) AS c FROM users WHERE role <> 'admin' AND organization_id = $1",
        args: [orgId],
      })
    ).rows[0].c,
  );
  const inUse = courses > 0 || learners > 0;

  if (inUse) {
    console.warn(
      `WARNING: this organization already holds ${courses} course(s) and ` +
        `${learners} learner(s).\n` +
        'Seeding adds demo data ON TOP of them — it does not replace them.\n' +
        'For a clean start instead:  npm run db:reset-to-admin -- --commit\n',
    );
  }

  if (!confirmed) {
    console.error(
      'REFUSING TO SEED: demo data is opt-in.\n\n' +
        (inUse
          // Reachable now that an in-use organization is no longer refused
          // outright, so it must not claim the organization is empty.
          ? 'This organization is in use. Seeding will add demo learners and\n' +
            'courses alongside what is already there.\n\n'
          : 'This organization is empty, but an empty organization is also what a\n' +
            'freshly onboarded org looks like — seeding one would hand its\n' +
            'admin a system full of fake learners and courses.\n\n') +
        'If you genuinely want demo data:  npm run db:seed -- --confirm',
    );
    process.exit(1);
  }
}

/**
 * The organization's role id for a key. `users.role_id` is NOT NULL once
 * `migrate-rbac.mjs` has run (`specs/rbac.md` §3.4), so every INSERT into
 * `users` in this file has to name one — three of them did not, and every
 * `db:seed` against an RBAC-migrated database failed on a not-null violation.
 *
 * Resolved by key against THAT organization, which is what the composite FK
 * `users_role_same_org` requires: a role id belonging to another tenant is a
 * database error rather than a seeded row.
 *
 * Returns null when the `roles` table does not exist yet, or the org has no
 * such role. On a database seeded BEFORE the RBAC migration, `role_id` is
 * still nullable and null is the correct value — which is what keeps this
 * script working on both, instead of only on whichever was last set up.
 */
async function roleIdFor(db, organizationId, key) {
  try {
    const r = await db.execute({
      sql: "SELECT id FROM roles WHERE organization_id = $1 AND key = $2",
      args: [organizationId, key],
    });
    return r.rows[0]?.id ?? null;
  } catch {
    return null;
  }
}

export async function seedIfEmpty(db, orgId) {
  // Content — courses, modules, lessons, assessments, questions, options —
  // is owned by this org (spec §3.3 CONTENT: "the owner"). Named separately
  // from `orgId` so a later editor adding a *global* course knows to swap
  // this one alias for the platform org id, and nothing else in this file.
  const contentOrgId = orgId;

  const count = (
    await db.execute({
      sql: "SELECT COUNT(*) as c FROM users WHERE organization_id = $1",
      args: [orgId],
    })
  ).rows[0];
  if (count.c > 0) return;

  const adminRoleId = await roleIdFor(db, orgId, "admin");

  // ── Users ──
  const adminResult = await db.execute({
    sql: `INSERT INTO users (first_name, last_name, email, password, role, department, organization_id, role_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    args: ["Admin", "User", "admin@edstellar.com", hashPassword("Admin@123"), "admin", null, orgId, adminRoleId],
  });
  const adminId = adminResult.rows[0].id;

  // ── Course 1 ──
  const c1Result = await db.execute({
    sql: `INSERT INTO courses (name, description, organization_id) VALUES ($1, $2, $3) RETURNING id`,
    args: [
      "Project Management Fundamentals",
      "Master the core concepts of project management including planning, execution, and control. Perfect for aspiring project managers and team leads.",
      contentOrgId,
    ],
  });
  const c1 = c1Result.rows[0].id;

  const c1m1Result = await db.execute({
    sql: "INSERT INTO course_modules (course_id, title, description, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id",
    args: [c1, "Introduction to Project Management", "Foundations of PM concepts and lifecycle", 1, contentOrgId],
  });
  const c1m1 = c1m1Result.rows[0].id;

  await db.execute({
    sql: "INSERT INTO lessons (module_id, course_id, title, description, content_type, content_url, duration_minutes, sort_order, organization_id) SELECT $1, (SELECT course_id FROM course_modules WHERE id = $1), $2,$3,$4,$5,$6,$7,$8",
    args: [c1m1, "What is Project Management?", "An overview of project management and why it matters.", "video", "https://www.youtube.com/embed/GC7xs-tjNW4", 12, 1, contentOrgId],
  });
  await db.execute({
    sql: "INSERT INTO lessons (module_id, course_id, title, description, content_type, content_url, duration_minutes, sort_order, organization_id) SELECT $1, (SELECT course_id FROM course_modules WHERE id = $1), $2,$3,$4,$5,$6,$7,$8",
    args: [c1m1, "Key PM Concepts & Terminology", "Essential terms every project manager must know.", "video", "https://www.youtube.com/embed/DdvSCPCGpoU", 15, 2, contentOrgId],
  });

  const c1m2Result = await db.execute({
    sql: "INSERT INTO course_modules (course_id, title, description, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id",
    args: [c1, "Planning & Scheduling", "How to plan and schedule projects effectively", 2, contentOrgId],
  });
  const c1m2 = c1m2Result.rows[0].id;

  await db.execute({
    sql: "INSERT INTO lessons (module_id, course_id, title, description, content_type, content_url, duration_minutes, sort_order, organization_id) SELECT $1, (SELECT course_id FROM course_modules WHERE id = $1), $2,$3,$4,$5,$6,$7,$8",
    args: [c1m2, "Work Breakdown Structure (WBS)", "Breaking down project scope into manageable work packages.", "video", "https://www.youtube.com/embed/J8p7H7ipToE", 18, 1, contentOrgId],
  });
  await db.execute({
    sql: "INSERT INTO lessons (module_id, course_id, title, description, content_type, content_url, duration_minutes, sort_order, organization_id) SELECT $1, (SELECT course_id FROM course_modules WHERE id = $1), $2,$3,$4,$5,$6,$7,$8",
    args: [c1m2, "Creating a Project Schedule", "Gantt charts, dependencies, and milestone planning.", "video", "https://www.youtube.com/embed/SCtThLSX28g", 20, 2, contentOrgId],
  });

  const c1m3Result = await db.execute({
    sql: "INSERT INTO course_modules (course_id, title, description, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id",
    args: [c1, "Risk & Quality Management", "Identifying risks and maintaining quality standards", 3, contentOrgId],
  });
  const c1m3 = c1m3Result.rows[0].id;

  await db.execute({
    sql: "INSERT INTO lessons (module_id, course_id, title, description, content_type, content_url, duration_minutes, sort_order, organization_id) SELECT $1, (SELECT course_id FROM course_modules WHERE id = $1), $2,$3,$4,$5,$6,$7,$8",
    args: [c1m3, "Risk Identification & Assessment", "How to identify, analyze, and respond to project risks.", "video", "https://www.youtube.com/embed/OU2zexbOEVs", 16, 1, contentOrgId],
  });
  await db.execute({
    sql: "INSERT INTO lessons (module_id, course_id, title, description, content_type, content_url, duration_minutes, sort_order, organization_id) SELECT $1, (SELECT course_id FROM course_modules WHERE id = $1), $2,$3,$4,$5,$6,$7,$8",
    args: [c1m3, "Quality Management Basics", "Quality planning, assurance, and control in projects.", "video", "https://www.youtube.com/embed/D_XiGF4uSNs", 14, 2, contentOrgId],
  });

  // Assessment for Course 1
  const a1Result = await db.execute({
    sql: "INSERT INTO assessments (course_id, title, description, passing_score, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id",
    args: [c1, "PM Fundamentals Quiz", "Test your knowledge of project management fundamentals.", 60, contentOrgId],
  });
  const a1 = a1Result.rows[0].id;

  const q1Result = await db.execute({
    sql: "INSERT INTO assessment_questions (assessment_id, question_text, marks, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id",
    args: [a1, "What is the primary purpose of a Work Breakdown Structure (WBS)?", 1, 1, contentOrgId],
  });
  const q1 = q1Result.rows[0].id;
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q1, "To break down the project scope into manageable sections", 1, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q1, "To estimate project costs", 0, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q1, "To identify project risks", 0, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q1, "To assign team members to tasks", 0, contentOrgId] });

  const q2Result = await db.execute({
    sql: "INSERT INTO assessment_questions (assessment_id, question_text, marks, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id",
    args: [a1, "Which is NOT a phase of the Project Management lifecycle?", 1, 2, contentOrgId],
  });
  const q2 = q2Result.rows[0].id;
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q2, "Initiating", 0, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q2, "Planning", 0, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q2, "Designing", 1, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q2, "Closing", 0, contentOrgId] });

  const q3Result = await db.execute({
    sql: "INSERT INTO assessment_questions (assessment_id, question_text, marks, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id",
    args: [a1, "What does the acronym SMART stand for in goal setting?", 1, 3, contentOrgId],
  });
  const q3 = q3Result.rows[0].id;
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q3, "Systematic, Measurable, Accurate, Realistic, Time-bound", 0, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q3, "Specific, Measurable, Achievable, Relevant, Time-bound", 1, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q3, "Simple, Manageable, Achievable, Realistic, Trackable", 0, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q3, "Specific, Monitored, Accurate, Resourced, Timed", 0, contentOrgId] });

  const q4Result = await db.execute({
    sql: "INSERT INTO assessment_questions (assessment_id, question_text, marks, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id",
    args: [a1, "A Gantt chart is primarily used to:", 1, 4, contentOrgId],
  });
  const q4 = q4Result.rows[0].id;
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q4, "Identify project stakeholders", 0, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q4, "Visualize project schedule and timeline", 1, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q4, "Track project budget", 0, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q4, "Manage team communications", 0, contentOrgId] });

  const q5Result = await db.execute({
    sql: "INSERT INTO assessment_questions (assessment_id, question_text, marks, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id",
    args: [a1, "Which document formally authorizes a project?", 1, 5, contentOrgId],
  });
  const q5 = q5Result.rows[0].id;
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q5, "Project Plan", 0, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q5, "Statement of Work", 0, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q5, "Project Charter", 1, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q5, "Risk Register", 0, contentOrgId] });

  // ── Course 2 ──
  const c2Result = await db.execute({
    sql: `INSERT INTO courses (name, description, organization_id) VALUES ($1, $2, $3) RETURNING id`,
    args: [
      "Agile & Scrum Essentials",
      "Learn the Agile methodology and Scrum framework from scratch. Build a strong foundation for agile project delivery and iterative development.",
      contentOrgId,
    ],
  });
  const c2 = c2Result.rows[0].id;

  const c2m1Result = await db.execute({
    sql: "INSERT INTO course_modules (course_id, title, description, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id",
    args: [c2, "Agile Foundations", "The Agile manifesto, values, and principles", 1, contentOrgId],
  });
  const c2m1 = c2m1Result.rows[0].id;

  await db.execute({
    sql: "INSERT INTO lessons (module_id, course_id, title, description, content_type, content_url, duration_minutes, sort_order, organization_id) SELECT $1, (SELECT course_id FROM course_modules WHERE id = $1), $2,$3,$4,$5,$6,$7,$8",
    args: [c2m1, "Agile Manifesto & Principles", "Understanding the 4 values and 12 principles of the Agile Manifesto.", "video", "https://www.youtube.com/embed/Z9QbYZh1YXY", 10, 1, contentOrgId],
  });
  await db.execute({
    sql: "INSERT INTO lessons (module_id, course_id, title, description, content_type, content_url, duration_minutes, sort_order, organization_id) SELECT $1, (SELECT course_id FROM course_modules WHERE id = $1), $2,$3,$4,$5,$6,$7,$8",
    args: [c2m1, "Agile vs Traditional Methods", "Comparing Agile and Waterfall approaches to project delivery.", "video", "https://www.youtube.com/embed/WjwEh15M5Rw", 12, 2, contentOrgId],
  });

  const c2m2Result = await db.execute({
    sql: "INSERT INTO course_modules (course_id, title, description, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id",
    args: [c2, "Scrum Framework", "Roles, events, and artifacts of Scrum", 2, contentOrgId],
  });
  const c2m2 = c2m2Result.rows[0].id;

  await db.execute({
    sql: "INSERT INTO lessons (module_id, course_id, title, description, content_type, content_url, duration_minutes, sort_order, organization_id) SELECT $1, (SELECT course_id FROM course_modules WHERE id = $1), $2,$3,$4,$5,$6,$7,$8",
    args: [c2m2, "Scrum Roles & Responsibilities", "Product Owner, Scrum Master, and Development Team explained.", "video", "https://www.youtube.com/embed/m5u0P1WPfvs", 14, 1, contentOrgId],
  });
  await db.execute({
    sql: "INSERT INTO lessons (module_id, course_id, title, description, content_type, content_url, duration_minutes, sort_order, organization_id) SELECT $1, (SELECT course_id FROM course_modules WHERE id = $1), $2,$3,$4,$5,$6,$7,$8",
    args: [c2m2, "Scrum Events & Ceremonies", "Sprint Planning, Daily Scrum, Sprint Review, and Retrospective.", "video", "https://www.youtube.com/embed/evOhJeOF9mk", 16, 2, contentOrgId],
  });

  // Assessment for Course 2
  const a2Result = await db.execute({
    sql: "INSERT INTO assessments (course_id, title, description, passing_score, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id",
    args: [c2, "Agile & Scrum Quiz", "Validate your understanding of Agile and Scrum concepts.", 60, contentOrgId],
  });
  const a2 = a2Result.rows[0].id;

  const q6Result = await db.execute({
    sql: "INSERT INTO assessment_questions (assessment_id, question_text, marks, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id",
    args: [a2, "The Agile Manifesto values 'Working software over' what?", 1, 1, contentOrgId],
  });
  const q6 = q6Result.rows[0].id;
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q6, "Customer collaboration", 0, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q6, "Responding to change", 0, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q6, "Comprehensive documentation", 1, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q6, "Individuals and interactions", 0, contentOrgId] });

  const q7Result = await db.execute({
    sql: "INSERT INTO assessment_questions (assessment_id, question_text, marks, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id",
    args: [a2, "In Scrum, who is responsible for maximizing the value of the product?", 1, 2, contentOrgId],
  });
  const q7 = q7Result.rows[0].id;
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q7, "Scrum Master", 0, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q7, "Development Team", 0, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q7, "Product Owner", 1, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q7, "Stakeholders", 0, contentOrgId] });

  const q8Result = await db.execute({
    sql: "INSERT INTO assessment_questions (assessment_id, question_text, marks, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id",
    args: [a2, "What is the typical duration of a Sprint?", 1, 3, contentOrgId],
  });
  const q8 = q8Result.rows[0].id;
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q8, "1 day", 0, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q8, "1 to 4 weeks", 1, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q8, "3 months", 0, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q8, "6 months", 0, contentOrgId] });

  const q9Result = await db.execute({
    sql: "INSERT INTO assessment_questions (assessment_id, question_text, marks, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id",
    args: [a2, "Which Scrum event is used to inspect and adapt the process?", 1, 4, contentOrgId],
  });
  const q9 = q9Result.rows[0].id;
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q9, "Sprint Planning", 0, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q9, "Daily Scrum", 0, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q9, "Sprint Review", 0, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q9, "Sprint Retrospective", 1, contentOrgId] });

  const q10Result = await db.execute({
    sql: "INSERT INTO assessment_questions (assessment_id, question_text, marks, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id",
    args: [a2, "What artifact represents the work to be done in a Sprint?", 1, 5, contentOrgId],
  });
  const q10 = q10Result.rows[0].id;
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q10, "Product Backlog", 0, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q10, "Sprint Backlog", 1, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q10, "Increment", 0, contentOrgId] });
  await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [q10, "Sprint Goal", 0, contentOrgId] });
}

/* ─────────────────────────────────────────────
   ENSURE AI BANKING COURSE
   Runs on every startup — idempotent (checks before inserting)
───────────────────────────────────────────── */

export async function seedBankingCourse(db, orgId) {
  // Content — see seedIfEmpty for why this is named separately from orgId.
  const contentOrgId = orgId;

  // Migrate old name if present
  const oldExists = (await db.execute({ sql: "SELECT id FROM courses WHERE name = $1 AND organization_id = $2", args: ["AI Banking Course", orgId] })).rows[0];
  if (oldExists) {
    await db.execute({ sql: "UPDATE courses SET name = $1 WHERE name = $2 AND organization_id = $3", args: ["AI for Banking", "AI Banking Course", orgId] });
    return;
  }

  const exists = (await db.execute({ sql: "SELECT id FROM courses WHERE name = $1 AND organization_id = $2", args: ["AI for Banking", orgId] })).rows[0];
  if (exists) return;

  const courseResult = await db.execute({
    sql: `INSERT INTO courses (name, description, organization_id) VALUES ($1, $2, $3) RETURNING id`,
    args: [
      "AI for Banking",
      "Understand how Artificial Intelligence is transforming modern banking — from legacy pipeline failures to AI-driven fraud detection, credit decisions, and personalised customer engagement.",
      contentOrgId,
    ],
  });
  const courseId = courseResult.rows[0].id;

  const moduleResult = await db.execute({
    sql: "INSERT INTO course_modules (course_id, title, description, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id",
    args: [
      courseId,
      "AI in Modern Banking Operations",
      "How AI addresses legacy pipeline failures, parallel processing, fraud detection, and personalised engagement.",
      1,
      contentOrgId,
    ],
  });
  const moduleId = moduleResult.rows[0].id;

  await db.execute({
    sql: "INSERT INTO lessons (module_id, course_id, title, description, content_type, content_url, duration_minutes, sort_order, organization_id) SELECT $1, (SELECT course_id FROM course_modules WHERE id = $1), $2,$3,$4,$5,$6,$7,$8",
    args: [
      moduleId,
      "Introduction to AI in Banking",
      "An overview of how AI is replacing legacy fragmented pipelines in modern financial institutions.",
      "video",
      "https://youtu.be/EAe48VzZ7Fc?si=JuKyzNtuTdEZqyDB",
      5,
      1,
      contentOrgId,
    ],
  });

  const assessmentResult = await db.execute({
    sql: "INSERT INTO assessments (course_id, title, description, passing_score, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id",
    args: [
      courseId,
      "AI in Modern Banking Operations — Quiz",
      "Test your understanding of how AI addresses legacy pipeline failures, fraud detection, credit decisioning, and customer engagement in modern banking.",
      60,
      contentOrgId,
    ],
  });
  const assessmentId = assessmentResult.rows[0].id;

  const qs = [
    { q: "What operational paradox do financial institutions face in modern banking?", opts: [["Customer expectations are declining while data volumes shrink", 0], ["Data volume is expanding exponentially while required response time is shrinking to zero", 1], ["Digital infrastructure is improving but customer trust is declining", 0], ["Manual processing is faster than digital systems", 0]] },
    { q: "What is the primary structural problem identified in legacy banking pipelines?", opts: [["Lack of customer-facing mobile applications", 0], ["Over-reliance on cloud computing systems", 0], ["Rigid single-file sequences built around fragmented systems and manual checks", 1], ["Too many parallel processing streams running simultaneously", 0]] },
    { q: "What happens when human teams step in to review documents in a legacy pipeline?", opts: [["Processing speed doubles due to human accuracy", 0], ["The single-file sequence breaks down, creating immediate systemic friction", 1], ["Customer satisfaction improves due to personal attention", 0], ["Fraud detection rates increase significantly", 0]] },
    { q: "What is the internal consequence of manual processing in legacy banking systems?", opts: [["Increased regulatory compliance and audit trails", 0], ["Higher customer retention and satisfaction scores", 0], ["Manual fatigue and fragmented views of customer data leading to inconsistent decision-making", 1], ["Reduced operational costs across all departments", 0]] },
    { q: "What does the transcript state about implementing Artificial Intelligence in banking?", opts: [["It is an optional upgrade for large institutions only", 0], ["It is a future concept still being tested in pilot programs", 0], ["It is a strict operational necessity", 1], ["It is primarily useful for marketing and customer acquisition", 0]] },
    { q: "What is the primary function of the central AI decision engine described in the transcript?", opts: [["To replace human relationship managers in branch banking", 0], ["To ingest continuous, massive volumes of both structured and unstructured data", 1], ["To manage regulatory filings and compliance documentation", 0], ["To automate employee payroll and internal HR functions", 0]] },
    { q: "How does parallel processing in AI architecture improve banking operations?", opts: [["It reduces the number of servers required to run banking systems", 0], ["It increases the number of human reviewers needed per transaction", 0], ["It completely bypasses the sequential delays that choked the legacy pipeline", 1], ["It simplifies the user interface for mobile banking customers", 0]] },
    { q: "What is a key advantage of algorithmic processing over human operators in document review?", opts: [["Algorithms can only process structured data, making them more accurate", 0], ["A human operator processes documents faster when supported by AI tools", 0], ["An algorithm cross-references thousands of inputs simultaneously, identifying complex patterns invisible to the human eye", 1], ["Algorithms reduce data storage costs by compressing transaction records", 0]] },
    { q: "How does the legacy fraud detection system operate, according to the transcript?", opts: [["It uses real-time AI monitoring to flag transactions before completion", 0], ["It relies on retroactive human analysis reviewing transactions after they happen", 1], ["It uses behavioral baselines to predict fraudulent accounts in advance", 0], ["It blocks all international transactions by default for security", 0]] },
    { q: "At what point does the AI fraud detection system trigger an alert?", opts: [["After the transaction has been completed and reported by the customer", 0], ["During the monthly account reconciliation process", 0], ["When a transaction stream deviates from established behavioral baselines, in milliseconds", 1], ["When the customer manually flags a suspicious charge in the app", 0]] },
    { q: "What is the deeper value of AI-powered virtual assistants beyond 24/7 availability?", opts: [["They reduce the need for mobile banking applications", 0], ["They generate behavioral personalization by pulling discrete historical data points to create relevant recommendations", 1], ["They replace relationship managers for high-net-worth customers", 0], ["They provide multilingual support across all global markets", 0]] },
    { q: "How does AI transform the customer service function in banking?", opts: [["From a digital-first model to a branch-based experience", 0], ["From proactive engagement to reactive cost management", 0], ["From a reactive high-friction cost center to a proactive tool for personalized engagement", 1], ["From automated processing to fully manual high-touch service", 0]] },
    { q: "What is the core advantage of AI in credit and loan application processing?", opts: [["It slows down application processing to ensure greater accuracy", 0], ["It evaluates a significantly wider set of variables simultaneously than any human underwriter could process", 1], ["It reduces the number of loan products available to consumers", 0], ["It increases paperwork requirements to reduce default risk", 0]] },
    { q: "What operational balance does algorithmic lending achieve?", opts: [["It prioritises institutional profit over customer access to capital", 0], ["It eliminates risk entirely from the lending portfolio", 0], ["It expands customer access to capital while maintaining strict, calculated risk management", 1], ["It reduces loan approval rates to minimise institutional exposure", 0]] },
    { q: "What does the transcript identify as the only mathematical way for a bank to remain secure, efficient, and future-ready?", opts: [["Hiring more skilled analysts and expanding human review teams", 0], ["Investing in branch infrastructure and physical security systems", 0], ["Abandoning manual fragmentation for an integrated algorithmic architecture", 1], ["Partnering with fintech startups to outsource core processing functions", 0]] },
  ];

  for (let idx = 0; idx < qs.length; idx++) {
    const item = qs[idx];
    const qResult = await db.execute({
      sql: "INSERT INTO assessment_questions (assessment_id, question_text, marks, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id",
      args: [assessmentId, item.q, 1, idx + 1, contentOrgId],
    });
    const qId = qResult.rows[0].id;
    for (const [text, correct] of item.opts) {
      await db.execute({
        sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)",
        args: [qId, text, correct, contentOrgId],
      });
    }
  }
}

/* ─────────────────────────────────────────────
   SEED EXTRA LESSONS + COURSE 4
   Idempotent — checks by course name / lesson count
───────────────────────────────────────────── */

export async function seedExtraContent(db, orgId) {
  // Content — see seedIfEmpty for why this is named separately from orgId.
  const contentOrgId = orgId;

  // Only run if Course 4 doesn't exist yet
  const c4Exists = (await db.execute({ sql: "SELECT id FROM courses WHERE name = $1 AND organization_id = $2", args: ["Leadership & Communication", orgId] })).rows[0];
  if (c4Exists) return;

  // ── Add modules/lessons to Course 1 ──
  const c1 = (await db.execute({ sql: "SELECT id FROM courses WHERE name = $1 AND organization_id = $2", args: ["Project Management Fundamentals", orgId] })).rows[0]?.id;
  if (c1) {
    const m4 = (await db.execute({ sql: "INSERT INTO course_modules (course_id, title, description, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id", args: [c1, "Stakeholder Management", "Identifying and managing project stakeholders", 4, contentOrgId] })).rows[0].id;
    for (const [t, d, min, ord] of [
      ["Identifying Project Stakeholders", "Tools to find and analyse everyone with a stake in your project.", 18, 1],
      ["Stakeholder Communication Planning", "How to plan what, when and how to communicate.", 20, 2],
      ["Managing Stakeholder Expectations", "Techniques to align expectations and resolve conflicts.", 17, 3],
    ]) await db.execute({ sql: "INSERT INTO lessons (module_id, course_id, title, description, content_type, duration_minutes, sort_order, organization_id) SELECT $1, (SELECT course_id FROM course_modules WHERE id = $1), $2,$3,$4,$5,$6,$7", args: [m4, t, d, "video", min, ord, contentOrgId] });

    const m5 = (await db.execute({ sql: "INSERT INTO course_modules (course_id, title, description, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id", args: [c1, "Budget & Resource Management", "Estimating costs and managing project resources", 5, contentOrgId] })).rows[0].id;
    for (const [t, d, min, ord] of [
      ["Project Cost Estimation Techniques", "Analogous, parametric and bottom-up estimating methods.", 22, 1],
      ["Resource Planning & Allocation", "Matching people and materials to project tasks.", 20, 2],
      ["Earned Value Management (EVM)", "Track cost and schedule performance with EVM metrics.", 18, 3],
    ]) await db.execute({ sql: "INSERT INTO lessons (module_id, course_id, title, description, content_type, duration_minutes, sort_order, organization_id) SELECT $1, (SELECT course_id FROM course_modules WHERE id = $1), $2,$3,$4,$5,$6,$7", args: [m5, t, d, "video", min, ord, contentOrgId] });

    const m6 = (await db.execute({ sql: "INSERT INTO course_modules (course_id, title, description, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id", args: [c1, "Monitoring, Change & Closure", "Keeping projects on track and closing them properly", 6, contentOrgId] })).rows[0].id;
    for (const [t, d, min, ord] of [
      ["Project Performance Metrics & KPIs", "Key indicators to monitor project health.", 16, 1],
      ["Change Management in Projects", "How to handle scope changes without derailing delivery.", 18, 2],
      ["Project Closure & Lessons Learned", "Formal closure steps and capturing what worked.", 15, 3],
    ]) await db.execute({ sql: "INSERT INTO lessons (module_id, course_id, title, description, content_type, duration_minutes, sort_order, organization_id) SELECT $1, (SELECT course_id FROM course_modules WHERE id = $1), $2,$3,$4,$5,$6,$7", args: [m6, t, d, "video", min, ord, contentOrgId] });
  }

  // ── Add modules/lessons to Course 2 ──
  const c2 = (await db.execute({ sql: "SELECT id FROM courses WHERE name = $1 AND organization_id = $2", args: ["Agile & Scrum Essentials", orgId] })).rows[0]?.id;
  if (c2) {
    const m3 = (await db.execute({ sql: "INSERT INTO course_modules (course_id, title, description, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id", args: [c2, "Kanban & Lean", "Visualising flow and eliminating waste", 3, contentOrgId] })).rows[0].id;
    for (const [t, d, min, ord] of [
      ["Kanban Principles & Visualisation", "WIP limits, pull systems and flow metrics.", 16, 1],
      ["Lean Methodology Basics", "Value stream mapping and the seven types of waste.", 18, 2],
      ["Building & Running a Kanban Board", "Practical walkthrough of setting up and using Kanban.", 15, 3],
    ]) await db.execute({ sql: "INSERT INTO lessons (module_id, course_id, title, description, content_type, duration_minutes, sort_order, organization_id) SELECT $1, (SELECT course_id FROM course_modules WHERE id = $1), $2,$3,$4,$5,$6,$7", args: [m3, t, d, "video", min, ord, contentOrgId] });

    const m4 = (await db.execute({ sql: "INSERT INTO course_modules (course_id, title, description, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id", args: [c2, "Scaling Agile", "Frameworks for scaling Agile across large organisations", 4, contentOrgId] })).rows[0].id;
    for (const [t, d, min, ord] of [
      ["SAFe Framework Introduction", "Scaled Agile Framework: trains, PI planning and ARTs.", 20, 1],
      ["Large-Scale Scrum (LeSS) Basics", "Applying Scrum principles to multi-team programmes.", 18, 2],
      ["Agile Release Trains & PI Planning", "Synchronising multiple teams around a shared programme increment.", 16, 3],
    ]) await db.execute({ sql: "INSERT INTO lessons (module_id, course_id, title, description, content_type, duration_minutes, sort_order, organization_id) SELECT $1, (SELECT course_id FROM course_modules WHERE id = $1), $2,$3,$4,$5,$6,$7", args: [m4, t, d, "video", min, ord, contentOrgId] });
  }

  // ── Add modules/lessons to Course 3 ──
  const c3 = (await db.execute({ sql: "SELECT id FROM courses WHERE name = $1 AND organization_id = $2", args: ["AI for Banking", orgId] })).rows[0]?.id;
  if (c3) {
    const m2 = (await db.execute({ sql: "INSERT INTO course_modules (course_id, title, description, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id", args: [c3, "AI in Risk & Compliance", "Using AI for risk modelling, fraud detection and compliance", 2, contentOrgId] })).rows[0].id;
    for (const [t, d, min, ord] of [
      ["Credit Risk Modelling with AI", "How machine learning improves credit-scoring accuracy.", 18, 1],
      ["AI-Powered Fraud Detection", "Real-time anomaly detection and adaptive fraud prevention.", 20, 2],
      ["Regulatory Compliance & Explainable AI", "Meeting GDPR, Basel III and explainability requirements.", 15, 3],
    ]) await db.execute({ sql: "INSERT INTO lessons (module_id, course_id, title, description, content_type, duration_minutes, sort_order, organization_id) SELECT $1, (SELECT course_id FROM course_modules WHERE id = $1), $2,$3,$4,$5,$6,$7", args: [m2, t, d, "video", min, ord, contentOrgId] });

    const m3 = (await db.execute({ sql: "INSERT INTO course_modules (course_id, title, description, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id", args: [c3, "Future of AI in Finance", "Emerging AI use-cases transforming financial services", 3, contentOrgId] })).rows[0].id;
    for (const [t, d, min, ord] of [
      ["Conversational AI & Banking Chatbots", "Virtual assistants, NLP and omnichannel service delivery.", 16, 1],
      ["Robo-Advisory & Wealth Management AI", "Algorithm-driven portfolio management and client onboarding.", 17, 2],
      ["AI Ethics & Responsible Innovation in Finance", "Bias, fairness, accountability and governance in financial AI.", 14, 3],
    ]) await db.execute({ sql: "INSERT INTO lessons (module_id, course_id, title, description, content_type, duration_minutes, sort_order, organization_id) SELECT $1, (SELECT course_id FROM course_modules WHERE id = $1), $2,$3,$4,$5,$6,$7", args: [m3, t, d, "video", min, ord, contentOrgId] });
  }

  // ── Course 4: Leadership & Communication ──
  const c4Res = await db.execute({ sql: "INSERT INTO courses (name, description, organization_id) VALUES ($1,$2,$3) RETURNING id", args: ["Leadership & Communication", "Develop the leadership mindset and communication skills needed to inspire teams, manage conflict, and drive organisational performance.", contentOrgId] });
  const c4 = c4Res.rows[0].id;

  const lc1 = (await db.execute({ sql: "INSERT INTO course_modules (course_id, title, description, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id", args: [c4, "Foundations of Leadership", "Core leadership principles and styles", 1, contentOrgId] })).rows[0].id;
  for (const [t, d, min, ord] of [
    ["What Makes a Great Leader?", "Traits, mindsets and behaviours that define effective leaders.", 20, 1],
    ["Leadership Styles & When to Use Them", "Situational, transformational and servant leadership models.", 18, 2],
    ["Building Trust & Credibility", "How leaders build psychological safety and long-term trust.", 17, 3],
  ]) await db.execute({ sql: "INSERT INTO lessons (module_id, course_id, title, description, content_type, duration_minutes, sort_order, organization_id) SELECT $1, (SELECT course_id FROM course_modules WHERE id = $1), $2,$3,$4,$5,$6,$7", args: [lc1, t, d, "video", min, ord, contentOrgId] });

  const lc2 = (await db.execute({ sql: "INSERT INTO course_modules (course_id, title, description, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id", args: [c4, "Effective Communication", "Communication frameworks for leaders", 2, contentOrgId] })).rows[0].id;
  for (const [t, d, min, ord] of [
    ["Communication Models & Frameworks", "Shannon-Weaver, assertive vs passive vs aggressive styles.", 16, 1],
    ["Active Listening Skills", "Techniques to listen with intent and demonstrate understanding.", 18, 2],
    ["Giving & Receiving Feedback", "SBI model, radical candour and growth-focused feedback cultures.", 20, 3],
  ]) await db.execute({ sql: "INSERT INTO lessons (module_id, course_id, title, description, content_type, duration_minutes, sort_order, organization_id) SELECT $1, (SELECT course_id FROM course_modules WHERE id = $1), $2,$3,$4,$5,$6,$7", args: [lc2, t, d, "video", min, ord, contentOrgId] });

  const lc3 = (await db.execute({ sql: "INSERT INTO course_modules (course_id, title, description, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id", args: [c4, "Team Dynamics & Conflict", "Building high-performing teams and navigating conflict", 3, contentOrgId] })).rows[0].id;
  for (const [t, d, min, ord] of [
    ["High-Performance Teams", "Tuckman's stages, team charters and psychological safety.", 17, 1],
    ["Managing Conflict at Work", "Thomas-Kilmann model and mediation techniques.", 19, 2],
    ["Motivation & Employee Engagement", "Maslow, Herzberg and intrinsic motivation in the workplace.", 18, 3],
  ]) await db.execute({ sql: "INSERT INTO lessons (module_id, course_id, title, description, content_type, duration_minutes, sort_order, organization_id) SELECT $1, (SELECT course_id FROM course_modules WHERE id = $1), $2,$3,$4,$5,$6,$7", args: [lc3, t, d, "video", min, ord, contentOrgId] });

  const lc4 = (await db.execute({ sql: "INSERT INTO course_modules (course_id, title, description, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id", args: [c4, "Emotional Intelligence", "Self-awareness, empathy and resilience for leaders", 4, contentOrgId] })).rows[0].id;
  for (const [t, d, min, ord] of [
    ["Understanding Emotional Intelligence (EQ)", "Goleman's five dimensions of EQ and why they matter for leaders.", 16, 1],
    ["Self-Awareness & Self-Regulation", "Identifying triggers, managing reactions and staying composed.", 18, 2],
    ["Empathy & Social Awareness at Work", "Reading the room, perspective-taking and inclusive leadership.", 15, 3],
  ]) await db.execute({ sql: "INSERT INTO lessons (module_id, course_id, title, description, content_type, duration_minutes, sort_order, organization_id) SELECT $1, (SELECT course_id FROM course_modules WHERE id = $1), $2,$3,$4,$5,$6,$7", args: [lc4, t, d, "video", min, ord, contentOrgId] });

  // Assessment for Course 4
  const a4Res = await db.execute({ sql: "INSERT INTO assessments (course_id, title, description, passing_score, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id", args: [c4, "Leadership & Communication Quiz", "Test your understanding of leadership styles, communication frameworks and team dynamics.", 60, contentOrgId] });
  const a4 = a4Res.rows[0].id;

  for (const [idx, q, opts] of [
    [1, "Which leadership style adjusts approach based on the follower's readiness?", [["Transformational", 0], ["Situational Leadership", 1], ["Autocratic", 0], ["Laissez-faire", 0]]],
    [2, "The SBI feedback model stands for:", [["Subject, Behaviour, Impact", 0], ["Situation, Behaviour, Impact", 1], ["Situation, Background, Insight", 0], ["Subject, Background, Intent", 0]]],
    [3, "In Tuckman's model, which stage involves high conflict as roles are established?", [["Forming", 0], ["Storming", 1], ["Norming", 0], ["Performing", 0]]],
    [4, "Which of Goleman's EQ dimensions involves recognising emotions in others?", [["Self-awareness", 0], ["Self-regulation", 0], ["Empathy", 1], ["Motivation", 0]]],
    [5, "Herzberg's two-factor theory distinguishes between:", [["Leadership styles and follower maturity", 0], ["Hygiene factors and motivators", 1], ["Intrinsic and extrinsic goals", 0], ["Formal and informal communication channels", 0]]],
  ]) {
    const qRes = await db.execute({ sql: "INSERT INTO assessment_questions (assessment_id, question_text, marks, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id", args: [a4, q, 1, idx, contentOrgId] });
    for (const [text, correct] of opts)
      await db.execute({ sql: "INSERT INTO assessment_options (question_id, option_text, is_correct, organization_id) VALUES ($1,$2,$3,$4)", args: [qRes.rows[0].id, text, correct, contentOrgId] });
  }
}

/* ─────────────────────────────────────────────
   SEED 15 LEARNERS WITH COMPLETIONS
   Idempotent — skips if >= 15 learner users exist
───────────────────────────────────────────── */

export async function seedLearners(db, orgId) {
  // Activity — assignments, completions, attempts — carries the learner's
  // org (spec §3.3 ACTIVITY). Named separately from `orgId` for the same
  // reason as `contentOrgId` in seedIfEmpty: everything lands in one
  // organization here, but the two rules are visibly different in the code.
  const learnerOrgId = orgId;

  const cnt = (
    await db.execute({
      sql: "SELECT COUNT(*) AS c FROM users WHERE role = 'learner' AND organization_id = $1",
      args: [orgId],
    })
  ).rows[0].c;
  if (cnt >= 15) return;

  const admin = (
    await db.execute({
      sql: "SELECT id FROM users WHERE role = 'admin' AND organization_id = $1 LIMIT 1",
      args: [orgId],
    })
  ).rows[0];
  const adminId = admin?.id ?? 1;

  // All lesson IDs ordered by id (insertion order = course order)
  const allLessons = (
    await db.execute({
      sql: "SELECT id, duration_minutes FROM lessons WHERE organization_id = $1 ORDER BY id",
      args: [orgId],
    })
  ).rows;
  const allCourseIds = (
    await db.execute({
      sql: "SELECT id FROM courses WHERE organization_id = $1 ORDER BY id",
      args: [orgId],
    })
  ).rows.map((r) => r.id);

  // Assessments with their question counts
  const assessments = (
    await db.execute({
      sql: `
    SELECT a.id, a.passing_score, COUNT(aq.id) AS total_q
    FROM assessments a
    JOIN assessment_questions aq ON aq.assessment_id = a.id
    WHERE a.organization_id = $1
    GROUP BY a.id
    ORDER BY a.id
  `,
      args: [orgId],
    })
  ).rows;

  // [first, last, email, dept, location, job_role, juneCount, mayCount, score, attempt: 1=passed 2=failed 0=none]
  const LEARNERS = [
    { first:"Sneha",   last:"Kulkarni", email:"sneha.k@edstellar.com",   dept:"Engineering", location:"Bangalore",  job_role:"Software Engineer",        june:38, may:5,  score:93, attempt:1 },
    { first:"Kartik",  last:"Reddy",    email:"kartik.r@edstellar.com",   dept:"Sales",       location:"Mumbai",     job_role:"Sales Manager",            june:36, may:5,  score:88, attempt:1 },
    { first:"Rahul",   last:"Verma",    email:"rahul.v@edstellar.com",    dept:"Engineering", location:"Hyderabad",  job_role:"Backend Developer",        june:32, may:6,  score:82, attempt:1 },
    { first:"Manish",  last:"Gupta",    email:"manish.g@edstellar.com",   dept:"HR",          location:"Delhi",      job_role:"HR Manager",               june:30, may:5,  score:78, attempt:1 },
    { first:"Arun",    last:"Kumar",    email:"arun.k@edstellar.com",     dept:"Sales",       location:"Chennai",    job_role:"Sales Executive",          june:28, may:5,  score:75, attempt:1 },
    { first:"Priya",   last:"Sharma",   email:"priya.s@edstellar.com",    dept:"Sales",       location:"Mumbai",     job_role:"Senior Sales Executive",   june:26, may:5,  score:71, attempt:1 },
    { first:"Rohan",   last:"Desai",    email:"rohan.d@edstellar.com",    dept:"Operations",  location:"Pune",       job_role:"Operations Analyst",       june:24, may:4,  score:68, attempt:1 },
    { first:"Ananya",  last:"Singh",    email:"ananya.s@edstellar.com",   dept:"Operations",  location:"Delhi",      job_role:"Operations Coordinator",   june:22, may:4,  score:63, attempt:1 },
    { first:"Pooja",   last:"Bhatt",    email:"pooja.b@edstellar.com",    dept:"Engineering", location:"Bangalore",  job_role:"Frontend Developer",       june:20, may:4,  score:60, attempt:1 },
    { first:"Vikram",  last:"Iyer",     email:"vikram.i@edstellar.com",   dept:"Engineering", location:"Hyderabad",  job_role:"DevOps Engineer",          june:16, may:3,  score:52, attempt:2 },
    { first:"Nisha",   last:"Menon",    email:"nisha.m@edstellar.com",    dept:"HR",          location:"Kochi",      job_role:"HR Coordinator",           june:14, may:3,  score:48, attempt:2 },
    { first:"Deepak",  last:"Nair",     email:"deepak.n@edstellar.com",   dept:"Operations",  location:"Chennai",    job_role:"Operations Manager",       june:12, may:2,  score:44, attempt:2 },
    { first:"Kavita",  last:"Joshi",    email:"kavita.j@edstellar.com",   dept:"Sales",       location:"Pune",       job_role:"Sales Associate",          june:10, may:2,  score:0,  attempt:0 },
    { first:"Suresh",  last:"Patel",    email:"suresh.p@edstellar.com",   dept:"Operations",  location:"Ahmedabad",  job_role:"Operations Analyst",       june:8,  may:2,  score:0,  attempt:0 },
    { first:"Meena",   last:"Iyer",     email:"meena.i@edstellar.com",    dept:"HR",          location:"Bangalore",  job_role:"HR Specialist",            june:6,  may:1,  score:0,  attempt:0 },
  ];

  const total = allLessons.length;
  // Once, outside the loop — a query per learner would be an N+1 in a script
  // that already inserts row by row.
  const learnerRoleId = await roleIdFor(db, orgId, "learner");

  for (let li = 0; li < LEARNERS.length; li++) {
    const l = LEARNERS[li];

    // Insert user
    const uRes = await db.execute({
      sql: "INSERT INTO users (first_name, last_name, email, password, role, department, location, job_role, organization_id, role_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (email) DO NOTHING RETURNING id",
      args: [l.first, l.last, l.email, hashPassword("Learner@123"), "learner", l.dept, l.location, l.job_role, orgId, learnerRoleId],
    });
    const userId = uRes.rows[0]?.id;
    if (!userId) continue; // already exists (IGNORE)

    // Assign to all courses
    for (const courseId of allCourseIds) {
      await db.execute({
        sql: "INSERT INTO user_course_assignments (user_id, course_id, assigned_by, organization_id) VALUES ($1,$2,$3,$4) ON CONFLICT (user_id, course_id) DO NOTHING",
        args: [userId, courseId, adminId, learnerOrgId],
      });
    }

    // June completions — spread across June 1–28
    const juneCount = Math.min(l.june, total);
    for (let i = 0; i < juneCount; i++) {
      const day = String((i % 28) + 1).padStart(2, "0");
      await db.execute({
        sql: "INSERT INTO user_lesson_completions (user_id, lesson_id, completed_at, organization_id) VALUES ($1,$2,$3,$4) ON CONFLICT (user_id, lesson_id) DO NOTHING",
        args: [userId, allLessons[i].id, `2026-06-${day} 09:00:00`, learnerOrgId],
      });
    }

    // May completions — next slice of lessons
    const mayStart = juneCount;
    const mayCount = Math.min(l.may, total - mayStart);
    for (let i = 0; i < mayCount; i++) {
      const day = String((i % 20) + 8).padStart(2, "0");
      await db.execute({
        sql: "INSERT INTO user_lesson_completions (user_id, lesson_id, completed_at, organization_id) VALUES ($1,$2,$3,$4) ON CONFLICT (user_id, lesson_id) DO NOTHING",
        args: [userId, allLessons[mayStart + i].id, `2026-05-${day} 09:00:00`, learnerOrgId],
      });
    }

    // Assessment attempts
    if (l.attempt > 0) {
      const submittedDay = String(10 + li).padStart(2, "0");
      for (const asmt of assessments) {
        const totalQ = Number(asmt.total_q);
        const pct = l.attempt === 1 ? l.score : l.score;
        const numCorrect = Math.round(pct * totalQ / 100);
        const isPassed = pct >= Number(asmt.passing_score) ? 1 : 0;
        await db.execute({
          sql: "INSERT INTO user_assessment_attempts (user_id, assessment_id, score, total_questions, percentage, is_passed, submitted_at, organization_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
          args: [userId, asmt.id, numCorrect, totalQ, pct, isPassed, `2026-06-${submittedDay} 14:00:00`, learnerOrgId],
        });
      }
    }
  }
}

/* ─────────────────────────────────────────────
   SEED DEMO LEARNER (demolearner@gmail.com)
   Idempotent — checks by email then by completion count
───────────────────────────────────────────── */

export async function seedDemoLearner(db, orgId) {
  // Activity — see seedLearners for why this is named separately from orgId.
  const learnerOrgId = orgId;

  // 1. Get or create the demo user. Scoped by org, not just email: `users.email`
  // is globally unique (spec §3.1 decision 1), so if this address already
  // exists under a DIFFERENT organization the INSERT below fails loudly on
  // the unique constraint rather than silently reassigning someone else's
  // account to this org.
  let demoUser = (
    await db.execute({
      sql: "SELECT id FROM users WHERE email = $1 AND organization_id = $2",
      args: ["demolearner@gmail.com", orgId],
    })
  ).rows[0];

  if (!demoUser) {
    const res = await db.execute({
      sql: "INSERT INTO users (first_name, last_name, email, password, role, department, location, job_role, organization_id, role_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id",
      args: ["Priya", "Sharma", "demolearner@gmail.com", hashPassword("Demo@123"), "learner", "Sales", "Mumbai", "Senior Sales Executive", orgId, await roleIdFor(db, orgId, "learner")],
    });
    demoUser = { id: res.rows[0].id };
  }

  const userId = demoUser.id;

  // 2. Assign to all courses
  const courses = (
    await db.execute({
      sql: "SELECT id FROM courses WHERE organization_id = $1 ORDER BY id",
      args: [orgId],
    })
  ).rows;
  const admin = (
    await db.execute({
      sql: "SELECT id FROM users WHERE role = 'admin' AND organization_id = $1 LIMIT 1",
      args: [orgId],
    })
  ).rows[0];

  for (const course of courses) {
    await db.execute({
      sql: "INSERT INTO user_course_assignments (user_id, course_id, assigned_by, assigned_at, organization_id) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (user_id, course_id) DO NOTHING",
      args: [userId, course.id, admin?.id ?? 1, "2026-06-01 08:00:00", learnerOrgId],
    });
  }

  // 3. Skip if completions already seeded
  const existingCnt = (await db.execute({ sql: "SELECT COUNT(*) AS c FROM user_lesson_completions WHERE user_id = $1", args: [userId] })).rows[0].c;
  if (existingCnt >= 15) return;

  // 4. Seed partial lesson completions per course
  const allLessons = (
    await db.execute({
      sql: `
    SELECT l.id, l.duration_minutes, cm.course_id
    FROM lessons l
    JOIN course_modules cm ON cm.id = l.module_id
    WHERE l.organization_id = $1
    ORDER BY cm.course_id, cm.sort_order, l.sort_order
  `,
      args: [orgId],
    })
  ).rows;

  const lessonsByCourse = {};
  for (const l of allLessons) {
    if (!lessonsByCourse[l.course_id]) lessonsByCourse[l.course_id] = [];
    lessonsByCourse[l.course_id].push(l);
  }

  // completion ratios: C1 80%, C2 60%, C3 43%, C4 17%
  const courseIds = courses.map((c) => c.id);
  const ratios = [0.80, 0.60, 0.43, 0.17];
  let dayIdx = 0;

  for (let ci = 0; ci < courseIds.length; ci++) {
    const lessons = lessonsByCourse[courseIds[ci]] || [];
    const count = Math.min(Math.floor(lessons.length * (ratios[ci] ?? 0.3)), lessons.length);
    for (let i = 0; i < count; i++) {
      const day = String((dayIdx % 13) + 1).padStart(2, "0");
      dayIdx++;
      await db.execute({
        sql: "INSERT INTO user_lesson_completions (user_id, lesson_id, completed_at, organization_id) VALUES ($1,$2,$3,$4) ON CONFLICT (user_id, lesson_id) DO NOTHING",
        args: [userId, lessons[i].id, `2026-06-${day} 10:${String((i * 7) % 60).padStart(2, "0")}:00`, learnerOrgId],
      });
    }
  }

  // Update location/job_role for demolearner if missing (idempotent)
  await db.execute({
    sql: "UPDATE users SET location = $1, job_role = $2 WHERE email = $3 AND (location IS NULL OR location = '')",
    args: ["Mumbai", "Senior Sales Executive", "demolearner@gmail.com"],
  });

  // 5. Seed assessment attempt for course 1 (passed, 78%)
  const existingAttempts = (await db.execute({ sql: "SELECT COUNT(*) AS c FROM user_assessment_attempts WHERE user_id = $1", args: [userId] })).rows[0].c;
  if (Number(existingAttempts) === 0) {
    const a1 = (await db.execute({
      sql: `SELECT a.id, a.passing_score, COUNT(aq.id) AS total_q
            FROM assessments a
            JOIN assessment_questions aq ON aq.assessment_id = a.id
            WHERE a.course_id = $1 AND a.organization_id = $2 GROUP BY a.id LIMIT 1`,
      args: [courseIds[0], orgId],
    })).rows[0];
    if (a1) {
      const pct = 78;
      await db.execute({
        sql: "INSERT INTO user_assessment_attempts (user_id, assessment_id, score, total_questions, percentage, is_passed, submitted_at, organization_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
        args: [userId, a1.id, Math.round(pct * Number(a1.total_q) / 100), Number(a1.total_q), pct, 1, "2026-06-10 14:00:00", learnerOrgId],
      });
    }
  }
}

/* ─────────────────────────────────────────────
   SEED PROFILE MIGRATION
   Backfills location + job_role for already-seeded users
   Idempotent — only updates rows where location IS NULL
───────────────────────────────────────────── */

/* ─────────────────────────────────────────────
   SEED DRAFT COURSE — Data Analytics Fundamentals
   Idempotent — skips if course already exists
───────────────────────────────────────────── */

export async function seedDraftCourse(db, orgId) {
  // Content — see seedIfEmpty for why this is named separately from orgId.
  const contentOrgId = orgId;

  const exists = (await db.execute({ sql: "SELECT id FROM courses WHERE name = $1 AND organization_id = $2", args: ["Data Analytics Fundamentals", orgId] })).rows[0];
  if (exists) return;

  const cRes = await db.execute({
    sql: `INSERT INTO courses (name, description, is_active, organization_id) VALUES ($1,$2,0,$3) RETURNING id`,
    args: [
      "Data Analytics Fundamentals",
      "A comprehensive introduction to data analytics — from raw data collection and cleaning through to visualisation and storytelling. This course is currently in draft and not yet available to learners.",
      contentOrgId,
    ],
  });
  const cId = cRes.rows[0].id;

  // ── Module 1: Data Collection & Cleaning ──
  const m1 = (await db.execute({ sql: "INSERT INTO course_modules (course_id, title, description, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id", args: [cId, "Data Collection & Cleaning", "How to gather, assess and prepare data for analysis", 1, contentOrgId] })).rows[0].id;
  for (const [t, d, min, ord] of [
    ["Introduction to Data Sources",           "Structured vs unstructured data, APIs, databases and flat files.",   15, 1],
    ["Data Cleaning Techniques",               "Handling missing values, outliers and duplicate records.",           18, 2],
    ["Data Transformation & Normalisation",    "Reshaping, encoding and scaling data for downstream analysis.",      16, 3],
  ]) await db.execute({ sql: "INSERT INTO lessons (module_id, course_id, title, description, content_type, duration_minutes, sort_order, organization_id) SELECT $1, (SELECT course_id FROM course_modules WHERE id = $1), $2,$3,$4,$5,$6,$7", args: [m1, t, d, "video", min, ord, contentOrgId] });

  // ── Module 2: Exploratory Data Analysis ──
  const m2 = (await db.execute({ sql: "INSERT INTO course_modules (course_id, title, description, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id", args: [cId, "Exploratory Data Analysis", "Statistical methods and visualisations to understand your data", 2, contentOrgId] })).rows[0].id;
  for (const [t, d, min, ord] of [
    ["Descriptive Statistics",                 "Mean, median, variance, skewness and percentile analysis.",          17, 1],
    ["Correlation & Distribution Analysis",    "Scatter plots, histograms and identifying relationships in data.",   19, 2],
    ["Identifying Patterns & Anomalies",       "Trend detection, seasonality and spotting outliers at scale.",       16, 3],
  ]) await db.execute({ sql: "INSERT INTO lessons (module_id, course_id, title, description, content_type, duration_minutes, sort_order, organization_id) SELECT $1, (SELECT course_id FROM course_modules WHERE id = $1), $2,$3,$4,$5,$6,$7", args: [m2, t, d, "video", min, ord, contentOrgId] });

  // ── Module 3: Data Visualisation & Storytelling ──
  const m3 = (await db.execute({ sql: "INSERT INTO course_modules (course_id, title, description, sort_order, organization_id) VALUES ($1,$2,$3,$4,$5) RETURNING id", args: [cId, "Data Visualisation & Storytelling", "Turning insights into compelling, audience-ready visuals", 3, contentOrgId] })).rows[0].id;
  for (const [t, d, min, ord] of [
    ["Choosing the Right Chart Type",          "Bar, line, pie, heatmap — when to use which and why.",               14, 1],
    ["Dashboard Design Principles",            "Layout, hierarchy and clarity in data dashboards.",                   18, 2],
    ["Storytelling with Data",                 "Crafting a narrative around insights to drive decisions.",            20, 3],
  ]) await db.execute({ sql: "INSERT INTO lessons (module_id, course_id, title, description, content_type, duration_minutes, sort_order, organization_id) SELECT $1, (SELECT course_id FROM course_modules WHERE id = $1), $2,$3,$4,$5,$6,$7", args: [m3, t, d, "video", min, ord, contentOrgId] });
}

export async function seedProfileMigration(db) {
  const updates = [
    { email: "sneha.k@edstellar.com",   location: "Bangalore",  job_role: "Software Engineer"        },
    { email: "kartik.r@edstellar.com",  location: "Mumbai",     job_role: "Sales Manager"            },
    { email: "rahul.v@edstellar.com",   location: "Hyderabad",  job_role: "Backend Developer"        },
    { email: "manish.g@edstellar.com",  location: "Delhi",      job_role: "HR Manager"               },
    { email: "arun.k@edstellar.com",    location: "Chennai",    job_role: "Sales Executive"          },
    { email: "priya.s@edstellar.com",   location: "Mumbai",     job_role: "Senior Sales Executive"   },
    { email: "rohan.d@edstellar.com",   location: "Pune",       job_role: "Operations Analyst"       },
    { email: "ananya.s@edstellar.com",  location: "Delhi",      job_role: "Operations Coordinator"   },
    { email: "pooja.b@edstellar.com",   location: "Bangalore",  job_role: "Frontend Developer"       },
    { email: "vikram.i@edstellar.com",  location: "Hyderabad",  job_role: "DevOps Engineer"          },
    { email: "nisha.m@edstellar.com",   location: "Kochi",      job_role: "HR Coordinator"           },
    { email: "deepak.n@edstellar.com",  location: "Chennai",    job_role: "Operations Manager"       },
    { email: "kavita.j@edstellar.com",  location: "Pune",       job_role: "Sales Associate"          },
    { email: "suresh.p@edstellar.com",  location: "Ahmedabad",  job_role: "Operations Analyst"       },
    { email: "meena.i@edstellar.com",   location: "Bangalore",  job_role: "HR Specialist"            },
    { email: "demolearner@gmail.com",   location: "Mumbai",     job_role: "Senior Sales Executive"   },
  ];

  for (const u of updates) {
    await db.execute({
      sql: "UPDATE users SET location = $1, job_role = $2 WHERE email = $3 AND (location IS NULL OR location = '')",
      args: [u.location, u.job_role, u.email],
    });
  }
}

/* ─────────────────────────────────────────────
   SEED SESSIONS
   Idempotent — skips if any sessions exist
───────────────────────────────────────────── */

/**
 * One demo learning journey, built from courses this script already seeded.
 *
 * COUNT-gated like every other seeder here, so re-running is safe. It seeds the
 * path and its ordering only — NOT enrollments: who is on a journey is a
 * decision an admin makes in the UI, and seeding it would put a half-finished
 * path in front of someone evaluating the feature.
 */
export async function seedJourneys(db, orgId) {
  const existing = await db.execute({
    sql: "SELECT COUNT(*)::int AS n FROM journeys WHERE organization_id = $1",
    args: [orgId],
  });
  if (Number(existing.rows[0].n) > 0) return;

  // Resolve by name so the journey survives whatever ids the courses got.
  const wanted = [
    "Project Management Fundamentals",
    "Agile & Scrum Essentials",
    "Leadership & Communication",
  ];
  const found = await db.execute({
    sql: `SELECT id, name FROM courses
           WHERE organization_id = $1 AND name = ANY($2::text[])`,
    args: [orgId, wanted],
  });
  const byName = new Map(found.rows.map((r) => [r.name, Number(r.id)]));
  const ordered = wanted.filter((n) => byName.has(n));
  if (ordered.length < 2) return;   // nothing worth showing

  const journey = await db.execute({
    sql: `INSERT INTO journeys
            (organization_id, title, description, tag, skills, badge_label,
             badge_icon, points_bonus, is_active)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1)
          RETURNING id`,
    args: [
      orgId,
      "Project Leadership Path",
      "Three courses that take a new manager from running a project to leading the people on it. Finish all three to earn the Project Leader badge and a journey certificate.",
      "Management · Role Path",
      "Project Planning, Agile Delivery, Team Leadership",
      "Project Leader",
      "award",
      300,
    ],
  });
  const journeyId = Number(journey.rows[0].id);

  for (const [index, name] of ordered.entries()) {
    await db.execute({
      sql: `INSERT INTO journey_courses
              (organization_id, journey_id, course_id, sort_order, is_required)
            VALUES ($1, $2, $3, $4, 1)
            ON CONFLICT (journey_id, course_id) DO NOTHING`,
      args: [orgId, journeyId, byName.get(name), index],
    });
  }
}

export async function seedSessions(db, orgId) {
  // Sessions always carry a real org, never the platform org (spec §3.3).
  // Activity — roster, attendance — carries the learner's org; see
  // seedLearners for why it is named separately from orgId.
  const sessionOrgId = orgId;
  const learnerOrgId = orgId;

  const count = (
    await db.execute({
      sql: "SELECT COUNT(*) as c FROM sessions WHERE organization_id = $1",
      args: [orgId],
    })
  ).rows[0];
  if (Number(count.c) > 0) return;

  const c1 = (await db.execute({ sql: "SELECT id FROM courses WHERE name = $1 AND organization_id = $2", args: ["Project Management Fundamentals", orgId] })).rows[0]?.id ?? null;
  const c2 = (await db.execute({ sql: "SELECT id FROM courses WHERE name = $1 AND organization_id = $2", args: ["Agile & Scrum Essentials", orgId] })).rows[0]?.id ?? null;
  const c3 = (await db.execute({ sql: "SELECT id FROM courses WHERE name = $1 AND organization_id = $2", args: ["Leadership & Communication", orgId] })).rows[0]?.id ?? null;

  const sessions = [
    {
      title: "Project Management Bootcamp — Batch 1",
      session_type: "ILT",
      department: "Engineering",
      course_id: c1,
      capacity: 25,
      trainer: "Priya Sharma",
      venue_url: "Training Room A, Bangalore HQ",
      date: "2026-07-10",
      start_time: "09:00",
      end_time: "17:00",
      description: "Full-day intensive workshop covering PM fundamentals, risk management and stakeholder communication.",
      status: "upcoming",
    },
    {
      title: "Agile & Scrum Deep Dive — Virtual",
      session_type: "Virtual",
      department: "Engineering",
      course_id: c2,
      capacity: 30,
      trainer: "Rahul Verma",
      venue_url: "https://meet.google.com/abc-defg-hij",
      date: "2026-07-15",
      start_time: "10:00",
      end_time: "13:00",
      description: "Half-day virtual session on Scrum ceremonies, sprint planning, and backlog refinement best practices.",
      status: "upcoming",
    },
    {
      title: "Sales Leadership Masterclass",
      session_type: "ILT",
      department: "Sales",
      course_id: c3,
      capacity: 20,
      trainer: "Kartik Rao",
      venue_url: "Conference Room 3, Mumbai Office",
      date: "2026-06-05",
      start_time: "09:30",
      end_time: "16:30",
      description: "Interactive masterclass on leadership styles, motivating sales teams and driving revenue growth.",
      status: "completed",
    },
    {
      title: "HR Compliance & Policy Update",
      session_type: "Virtual",
      department: "HR",
      course_id: null,
      capacity: 50,
      trainer: "Manish Gupta",
      venue_url: "https://zoom.us/j/123456789",
      date: "2026-06-12",
      start_time: "11:00",
      end_time: "12:30",
      description: "Mandatory session covering 2026 policy updates, compliance requirements, and code of conduct refresher.",
      status: "completed",
    },
    {
      title: "Operations Excellence Workshop",
      session_type: "ILT",
      department: "Operations",
      course_id: null,
      capacity: 15,
      trainer: "Deepak Nair",
      venue_url: "Training Room B, Chennai Office",
      date: "2026-07-22",
      start_time: "09:00",
      end_time: "13:00",
      description: "Hands-on workshop focused on process optimisation, lean methodologies, and operational KPIs.",
      status: "upcoming",
    },
  ];

  for (const s of sessions) {
    await db.execute({
      sql: `INSERT INTO sessions (title, session_type, department, course_id, capacity, trainer, venue_url, date, start_time, end_time, description, status, organization_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      args: [s.title, s.session_type, s.department, s.course_id, s.capacity, s.trainer, s.venue_url, s.date, s.start_time, s.end_time, s.description, s.status, sessionOrgId],
    });
  }

  // Seed roster + attendance — only if roster table is empty
  const rosterCount = (
    await db.execute({
      sql: "SELECT COUNT(*) as c FROM session_roster WHERE organization_id = $1",
      args: [orgId],
    })
  ).rows[0];
  if (Number(rosterCount.c) > 0) return;

  const completedSessions = (
    await db.execute({
      sql: "SELECT id FROM sessions WHERE status = 'completed' AND organization_id = $1",
      args: [orgId],
    })
  ).rows;
  const upcomingSessions = (
    await db.execute({
      sql: "SELECT id FROM sessions WHERE status = 'upcoming' AND organization_id = $1 LIMIT 2",
      args: [orgId],
    })
  ).rows;
  const allLearners = (
    await db.execute({
      sql: "SELECT id FROM users WHERE role = 'learner' AND organization_id = $1 LIMIT 6",
      args: [orgId],
    })
  ).rows;

  if (allLearners.length >= 4) {
    const statuses = ["present", "present", "present", "absent"];
    for (const sess of completedSessions) {
      for (let i = 0; i < 4; i++) {
        await db.execute({ sql: "INSERT INTO session_roster (session_id, user_id, organization_id) VALUES ($1,$2,$3) ON CONFLICT (session_id, user_id) DO NOTHING", args: [sess.id, allLearners[i].id, learnerOrgId] });
        await db.execute({ sql: "INSERT INTO session_attendance (session_id, user_id, status, is_locked, organization_id) VALUES ($1,$2,$3,1,$4) ON CONFLICT (session_id, user_id) DO NOTHING", args: [sess.id, allLearners[i].id, statuses[i], learnerOrgId] });
      }
    }
  }

  const rosterLearners = allLearners.slice(0, 3);
  for (const sess of upcomingSessions) {
    for (const u of rosterLearners) {
      await db.execute({ sql: "INSERT INTO session_roster (session_id, user_id, organization_id) VALUES ($1,$2,$3) ON CONFLICT (session_id, user_id) DO NOTHING", args: [sess.id, u.id, learnerOrgId] });
    }
  }
}


/* ─────────────────────────────────────────────
   RUNNER — npm run db:seed
───────────────────────────────────────────── */

function loadEnv() {
  const raw = readFileSync(new URL("../.env", import.meta.url), "utf8");
  const env = {};
  for (const line of raw.split("\n")) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    env[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return env;
}

const env = loadEnv();
const sslRejectUnauthorized =
  (process.env.DATABASE_SSL_REJECT_UNAUTHORIZED || env.DATABASE_SSL_REJECT_UNAUTHORIZED) !== "false";
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL || env.DATABASE_URL,
  ssl: (process.env.DATABASE_SSL || env.DATABASE_SSL) === "true"
    ? { rejectUnauthorized: sslRejectUnauthorized }
    : undefined,
  options: '-c TimeZone=UTC',
});
const db = makeDb(pool);

// Every table this script writes to has organization_id NOT NULL (spec
// §3.3), so the org has to exist before anything else runs. Neither call
// below is gated by --confirm: they are structural bootstrapping (a fresh
// database needs a platform org before the app can even boot — see
// OrganizationsService.onModuleInit), not demo data, and both are no-ops
// when the rows already exist.
await ensurePlatformOrganization(db);
const orgSlug = process.env.ORG_SLUG || env.ORG_SLUG || "edstellar";
const targetOrg = await resolveTargetOrganization(db, orgSlug);
const orgId = targetOrg.id;

console.log(
  `\nSeeding organization: "${targetOrg.name}" (slug: ${orgSlug}, id: ${orgId})\n`,
);

// Bail out before touching anything else if this organization is already in use.
await assertSeedingIntended(db, orgId, { confirmed: process.argv.includes('--confirm') });

/* Order matters: users and courses exist before anything references them. */
const steps = [
  ["core users + courses", seedIfEmpty],
  ["AI for Banking course", seedBankingCourse],
  ["extra course content", seedExtraContent],
  ["learner accounts", seedLearners],
  ["demo learner", seedDemoLearner],
  ["profile fields", seedProfileMigration],
  ["draft course", seedDraftCourse],
  ["training sessions", seedSessions],
  ["learning journeys", seedJourneys],
];

for (const [label, fn] of steps) {
  await fn(db, orgId);
  console.log(`  seeded: ${label}`);
}

await pool.end();
console.log("Seeding complete.");
