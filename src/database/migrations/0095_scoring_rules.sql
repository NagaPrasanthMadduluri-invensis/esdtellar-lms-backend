-- 0095_scoring_rules.sql
--
-- Editable Scoring Rules, community points and manual point adjustments
-- (owner request 2026-12-07).
--
-- 1. scoring_rule_sets: one row per SAVE of an organization's rules. A row is
--    a VERSION. Points are forward-only: an event is paid at the version in
--    force at its earned_at, so history is never re-priced. An organization
--    with no row is paid the defaults in modules/leaderboard/points.ts.
--    ACTIVITY-style config, so orgScope on every read.
--
-- 2. scoring_locks: a row existing means the rules are locked, unlock deletes
--    it. The server refuses a Save or Reset while a row exists.
--
-- 3. point_adjustments: an admin's manual award or removal, with a required
--    reason. delta is signed and never zero. An undo is a second row with the
--    opposite delta and reverses_id set, and the partial unique index allows
--    exactly one undo per adjustment.
--
-- 4. Two indexes the new community point events filter on.
--
-- 5. Grants manage_scoring to every system admin role and bumps perm_version
--    only where it was actually added (signs those admins out once), the same
--    pattern as 0050_community_permission.sql. ONE-SHOT: it runs only while no
--    role anywhere holds manage_scoring, so a later boot never re-grants a
--    permission an organization removed and never bumps perm_version again.
--
-- Additive and idempotent.

CREATE TABLE IF NOT EXISTS scoring_rule_sets (
  id                   serial PRIMARY KEY,
  organization_id      integer NOT NULL,
  version              integer NOT NULL,
  rule_values          jsonb NOT NULL,
  rule_enabled         jsonb NOT NULL,
  gamification_enabled boolean NOT NULL DEFAULT true,
  source               text NOT NULL,
  effective_from       timestamptz NOT NULL DEFAULT now(),
  saved_by             integer REFERENCES users (id) ON DELETE SET NULL,
  created_at           timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS scoring_rule_sets_org_version_key
  ON scoring_rule_sets (organization_id, version);

CREATE INDEX IF NOT EXISTS idx_scoring_rule_sets_org_from
  ON scoring_rule_sets (organization_id, effective_from);

CREATE TABLE IF NOT EXISTS scoring_locks (
  organization_id integer PRIMARY KEY,
  locked_by       integer REFERENCES users (id) ON DELETE SET NULL,
  locked_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS point_adjustments (
  id              serial PRIMARY KEY,
  public_id       uuid NOT NULL DEFAULT gen_random_uuid(),
  organization_id integer NOT NULL,
  user_id         integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  delta           integer NOT NULL,
  mode            text NOT NULL,
  reason          text NOT NULL,
  created_by      integer REFERENCES users (id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  reverses_id     integer REFERENCES point_adjustments (id),
  CONSTRAINT point_adjustments_delta_nonzero CHECK (delta <> 0),
  CONSTRAINT point_adjustments_mode_check CHECK (mode IN ('add', 'set', 'undo')),
  CONSTRAINT point_adjustments_reason_len CHECK (char_length(reason) BETWEEN 1 AND 200)
);

CREATE UNIQUE INDEX IF NOT EXISTS point_adjustments_public_id_key
  ON point_adjustments (public_id);

CREATE INDEX IF NOT EXISTS idx_point_adjustments_org_user
  ON point_adjustments (organization_id, user_id, created_at);

CREATE INDEX IF NOT EXISTS idx_point_adjustments_org_created
  ON point_adjustments (organization_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS point_adjustments_reverses_key
  ON point_adjustments (reverses_id)
  WHERE reverses_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_community_replies_user
  ON community_replies (user_id);

CREATE INDEX IF NOT EXISTS idx_community_reactions_post_kind
  ON community_reactions (post_id, kind)
  WHERE post_id IS NOT NULL;

WITH added AS (
  INSERT INTO role_permissions (role_id, permission)
  SELECT r.id, 'manage_scoring'
    FROM roles r
   WHERE r.key = 'admin'
     AND r.is_system = true
     AND NOT EXISTS (SELECT 1 FROM role_permissions WHERE permission = 'manage_scoring')
  ON CONFLICT (role_id, permission) DO NOTHING
  RETURNING role_id
)
UPDATE organizations o
   SET perm_version = o.perm_version + 1
 WHERE o.id IN (
   SELECT r.organization_id FROM roles r WHERE r.id IN (SELECT role_id FROM added)
 );

-- 6. One LAUNCH version per organization that exists when this migration first
--    runs. It pins today's defaults from now on, and makes every event dated
--    before it price at the pre-0095 values (the community rules paid nothing
--    then), so points already earned do not change. The guard on source =
--    'launch' makes it run once: an organization created later has no version
--    and is paid the full defaults, since all its activity is after launch.
--    No notification or activity row is written for it.
INSERT INTO scoring_rule_sets
  (organization_id, version, rule_values, rule_enabled, gamification_enabled, source, effective_from, saved_by)
SELECT o.id, 1,
       '{"course_completed":100,"assessment_passed":50,"top_score":150,"perfect_score":200,"feedback_submitted":15,"finished_early":75,"session_attended":40,"community_post":10,"community_answer":15,"marked_helpful":5}'::jsonb,
       '{"course_completed":true,"assessment_passed":true,"top_score":true,"perfect_score":true,"feedback_submitted":true,"finished_early":true,"session_attended":true,"community_post":true,"community_answer":true,"marked_helpful":true,"journey_completed":true}'::jsonb,
       true, 'launch', now(), NULL
  FROM organizations o
 WHERE NOT EXISTS (SELECT 1 FROM scoring_rule_sets WHERE source = 'launch')
   AND NOT EXISTS (SELECT 1 FROM scoring_rule_sets s WHERE s.organization_id = o.id)
ON CONFLICT DO NOTHING;
