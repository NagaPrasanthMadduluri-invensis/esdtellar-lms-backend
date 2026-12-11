-- Text / Article lessons (brief 2026-12-11, item 2).
--
-- `content_type = 'text'` (src/common/lesson-content.ts) stores its body here
-- as HTML that was sanitised on write (src/common/lesson-html.ts): headings,
-- lists, links, emphasis, tables and images from our own storage only. Every
-- other lesson type leaves it NULL. The length cap is the DTO's; the column is
-- plain text.
--
-- Additive and idempotent; no backfill.
ALTER TABLE lessons ADD COLUMN IF NOT EXISTS body_html text;
