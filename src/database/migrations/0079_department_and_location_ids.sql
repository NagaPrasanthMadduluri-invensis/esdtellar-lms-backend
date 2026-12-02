-- 0079_department_and_location_ids.sql
--
-- Departments become records with an id, and people point at their
-- Department and Location by id (specs/departments-and-locations.md, owner
-- decision 2026-12-01).
--
-- organization_departments: a per-organization list, the third workforce list
-- beside organization_locations and organization_job_levels (0031), built the
-- same way: curated, removal is a deactivation, never a delete. Values are
-- plain department names (Sales, Technology ...).
--
-- hub_id / remote_id on both lists: the HRIS Hub's record id and the HR
-- system's own id, so a later HRIS integration matches by id. Nothing writes
-- them yet.
--
-- users.department / users.location (the names) are KEPT and still read by
-- every report, the leaderboard, assign-by-department and AI insights. They
-- are now copies of the linked record's name, written in the same statement
-- as the id.
--
-- Additive and idempotent.

CREATE TABLE IF NOT EXISTS organization_departments (
  id              serial  PRIMARY KEY,
  public_id       uuid    NOT NULL DEFAULT gen_random_uuid(),
  organization_id integer NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  name            text    NOT NULL,
  hub_id          text,
  remote_id       text,
  is_active       integer NOT NULL DEFAULT 1,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_org_departments_unique
  ON organization_departments (organization_id, lower(name));
CREATE UNIQUE INDEX IF NOT EXISTS idx_org_departments_org_id
  ON organization_departments (organization_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_org_departments_public_id
  ON organization_departments (public_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_org_departments_hub_id
  ON organization_departments (organization_id, hub_id) WHERE hub_id IS NOT NULL;

ALTER TABLE organization_locations ADD COLUMN IF NOT EXISTS public_id uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE organization_locations ADD COLUMN IF NOT EXISTS hub_id    text;
ALTER TABLE organization_locations ADD COLUMN IF NOT EXISTS remote_id text;

CREATE UNIQUE INDEX IF NOT EXISTS idx_org_locations_org_id
  ON organization_locations (organization_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_org_locations_public_id
  ON organization_locations (public_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_org_locations_hub_id
  ON organization_locations (organization_id, hub_id) WHERE hub_id IS NOT NULL;

ALTER TABLE users ADD COLUMN IF NOT EXISTS department_id integer;
ALTER TABLE users ADD COLUMN IF NOT EXISTS location_id   integer;

-- Composite keys: a person can only point at a list entry of their OWN
-- organization. Entries are never deleted (deactivated instead), and an
-- organization delete cascades to both sides, so no ON DELETE action is needed.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_department_id_fkey') THEN
    ALTER TABLE users ADD CONSTRAINT users_department_id_fkey
      FOREIGN KEY (organization_id, department_id)
      REFERENCES organization_departments (organization_id, id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_location_id_fkey') THEN
    ALTER TABLE users ADD CONSTRAINT users_location_id_fkey
      FOREIGN KEY (organization_id, location_id)
      REFERENCES organization_locations (organization_id, id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_users_org_department_id
  ON users (organization_id, department_id) WHERE department_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_users_org_location_id
  ON users (organization_id, location_id) WHERE location_id IS NOT NULL;

-- Backfill 1: every tenant starts with the ten departments the Add User form
-- has always offered (they were a constant in the client until now).
INSERT INTO organization_departments (organization_id, name)
SELECT o.id, d.name
  FROM organizations o
 CROSS JOIN (VALUES ('Sales'), ('HR'), ('Technology'), ('Finance'), ('Marketing'),
                    ('Operations'), ('Legal'), ('Customer Support'), ('Product'),
                    ('Design')) AS d (name)
 WHERE o.is_platform = false
ON CONFLICT DO NOTHING;

-- Backfill 2: every department name already on a person, so nobody loses
-- theirs. Case-only variants collapse into one entry: the list's spelling if
-- it was seeded above, else the most-used spelling (inserted first, the rest
-- skipped by the unique index).
INSERT INTO organization_departments (organization_id, name)
SELECT organization_id, name
  FROM (
    SELECT u.organization_id, btrim(u.department) AS name, count(*) AS n
      FROM users u
     WHERE u.department IS NOT NULL AND btrim(u.department) <> ''
     GROUP BY u.organization_id, btrim(u.department)
  ) t
 ORDER BY organization_id, n DESC, name
ON CONFLICT DO NOTHING;

-- Backfill 3: link people by id, and rewrite the name copy to the list's
-- spelling so a case variant ("sales") reports under its entry ("Sales").
UPDATE users u
   SET department_id = d.id,
       department    = d.name
  FROM organization_departments d
 WHERE d.organization_id = u.organization_id
   AND lower(d.name) = lower(btrim(u.department))
   AND u.department_id IS NULL;

UPDATE users u
   SET location_id = l.id,
       location    = l.name
  FROM organization_locations l
 WHERE l.organization_id = u.organization_id
   AND lower(l.name) = lower(btrim(u.location))
   AND u.location_id IS NULL;
