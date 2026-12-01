-- 0078_email_attachments.sql
--
-- Files sent with an email, frozen on the outbox row at enqueue like facts
-- (0041). Today only the session booking's calendar file: a JSON array of
-- objects with filename, contentType and content (the .ics text, a few KB).
--
-- Frozen rather than built at send time for the reason 0041 gives: the queue
-- drains later, and the file must describe the booking as it was made.
--
-- Additive and idempotent. NULL for every existing row and every other type.

ALTER TABLE email_outbox ADD COLUMN IF NOT EXISTS attachments jsonb;
