-- 0104_job_level_ids.sql
--
-- People point at their Job level by id, the last of the three workforce
-- lists to get the treatment 0079 gave Departments and Locations (owner
-- decision 2026-12-11: department, location and job level are stored as ids,
-- ready for the HRMS integration).
--
-- organization_job_levels (0031) gains public_id, hub_id and remote_id (the
-- HRIS Hub's record id and the HR system's own id; nothing writes the last
-- two yet) and a unique (organization_id, id) for the composite key below.
--
-- users.job_level (the name) is KEPT and still read by every report, the
-- leaderboard, the People filters and AI insights. It is now a copy of the
-- linked entry's name, written in the same statement as job_level_id, and a
-- rename rewrites it on every member.
--
-- Additive and idempotent.

ALTER TABLE organization_job_levels ADD COLUMN IF NOT EXISTS public_id uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE organization_job_levels ADD COLUMN IF NOT EXISTS hub_id    text;
ALTER TABLE organization_job_levels ADD COLUMN IF NOT EXISTS remote_id text;

CREATE UNIQUE INDEX IF NOT EXISTS idx_org_job_levels_org_id
  ON organization_job_levels (organization_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_org_job_levels_public_id
  ON organization_job_levels (public_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_org_job_levels_hub_id
  ON organization_job_levels (organization_id, hub_id) WHERE hub_id IS NOT NULL;

ALTER TABLE users ADD COLUMN IF NOT EXISTS job_level_id integer;

-- Composite key: a person can only point at a job level of their OWN
-- organization. Entries are never deleted (deactivated instead), and an
-- organization delete cascades to both sides, so no ON DELETE action is needed.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_job_level_id_fkey') THEN
    ALTER TABLE users ADD CONSTRAINT users_job_level_id_fkey
      FOREIGN KEY (organization_id, job_level_id)
      REFERENCES organization_job_levels (organization_id, id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_users_org_job_level_id
  ON users (organization_id, job_level_id) WHERE job_level_id IS NOT NULL;

-- Backfill 1: every job level name already on a person, so nobody loses
-- theirs. Case-only variants collapse into one entry: the list's spelling if
-- the entry exists already, else the most-used spelling (inserted first, the
-- rest skipped by the unique index on lower(name)). New entries sort last,
-- after the curated ranks, like 0031's unrecognised values.
INSERT INTO organization_job_levels (organization_id, name, sort_order)
SELECT organization_id, name, 99
  FROM (
    SELECT u.organization_id, btrim(u.job_level) AS name, count(*) AS n
      FROM users u
     WHERE u.job_level IS NOT NULL AND btrim(u.job_level) <> ''
     GROUP BY u.organization_id, btrim(u.job_level)
  ) t
 ORDER BY organization_id, n DESC, name
ON CONFLICT DO NOTHING;

-- Backfill 2: link people by id, and rewrite the name copy to the list's
-- spelling so a case variant ("senior") reports under its entry ("Senior").
UPDATE users u
   SET job_level_id = j.id,
       job_level    = j.name
  FROM organization_job_levels j
 WHERE j.organization_id = u.organization_id
   AND lower(j.name) = lower(btrim(u.job_level))
   AND u.job_level_id IS NULL;
