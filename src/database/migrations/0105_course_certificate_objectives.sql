-- Course fields: certificate on/off and learning objectives (brief
-- 2026-12-11, item 3). "Level" was dropped from the product on 2026-12-08 and
-- is deliberately NOT added.
--
-- certificate_enabled: 1 = completing the course issues a certificate (the
-- behaviour every existing course has, hence DEFAULT 1 and no backfill);
-- 0 = completion still counts everywhere (hours, points, skills, paths,
-- "Course completed" notification) but no certificate is minted.
--
-- learning_objectives: a JSON array of short strings (at most 10 x 200
-- characters, enforced by the DTO), shown on the learner's course page.
--
-- Additive and idempotent.
ALTER TABLE courses ADD COLUMN IF NOT EXISTS certificate_enabled integer NOT NULL DEFAULT 1;
ALTER TABLE courses ADD COLUMN IF NOT EXISTS learning_objectives jsonb NOT NULL DEFAULT '[]'::jsonb;
