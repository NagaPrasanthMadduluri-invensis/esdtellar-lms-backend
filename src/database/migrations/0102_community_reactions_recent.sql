-- 0102_community_reactions_recent.sql (2026-12-09, reply reactions and a
-- named reactor; v2 docs/SERVER-BACKEND-STRUCTURE.md §10.81).
--
-- Every post now names its most recent reactor other than the viewer
-- (`recentReactor`), read by one correlated subquery per post:
--   WHERE post_id = p.id AND user_id <> caller ORDER BY created_at DESC LIMIT 1
-- and the who-reacted lists for posts and replies are newest first. The
-- existing indexes are (post_id, user_id), (reply_id, user_id) and
-- (post_id, kind): none returns a target's reactions in time order, so these
-- two partial indexes do.
--
-- Additive and idempotent; no backfill. No new table: replies already carry
-- reactions (community_reactions.reply_id + kind, 0049/0073), one per person
-- per reply through community_reactions_reply_user.
CREATE INDEX IF NOT EXISTS idx_community_reactions_post_recent
  ON community_reactions (post_id, created_at DESC)
  WHERE post_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_community_reactions_reply_recent
  ON community_reactions (reply_id, created_at DESC)
  WHERE reply_id IS NOT NULL;
