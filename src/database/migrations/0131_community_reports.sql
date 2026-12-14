-- Reporting a community post or reply to the organisation's moderators
-- (learner audit 2026-12-14). One OPEN report per person per post or reply,
-- enforced by partial unique indexes; a repeat report is a no-op. Admins
-- resolve a report as kept or removed. Additive and idempotent.
CREATE TABLE IF NOT EXISTS community_reports (
  id              serial PRIMARY KEY,
  organization_id integer     NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  post_id         integer     NOT NULL REFERENCES community_posts (id) ON DELETE CASCADE,
  reply_id        integer     REFERENCES community_replies (id) ON DELETE CASCADE,
  reporter_id     integer     REFERENCES users (id) ON DELETE SET NULL,
  reason          text        NOT NULL CHECK (reason IN ('spam', 'offensive', 'harassment', 'private_info', 'other')),
  details         text        CHECK (details IS NULL OR char_length(details) <= 1000),
  status          text        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  action          text        CHECK (action IS NULL OR action IN ('kept', 'removed')),
  resolved_by     integer     REFERENCES users (id) ON DELETE SET NULL,
  resolved_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS community_reports_one_open_post
  ON community_reports (reporter_id, post_id) WHERE status = 'open' AND reply_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS community_reports_one_open_reply
  ON community_reports (reporter_id, reply_id) WHERE status = 'open' AND reply_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_community_reports_org_status
  ON community_reports (organization_id, status, created_at DESC);
