-- Scrub API keys the audit log stored in clear (found 2026-12-12).
--
-- The audit middleware hid password/token/secret-like keys but not `api_key`,
-- so the HR import connect (PUT /api/admin/integrations/hr, body
-- { provider, values: { api_key, ... } }) and the HRIS Hub connect
-- (PUT /api/platform/organizations/:id/hris, body { api_key, ... }) were
-- stored with the key readable under the Activity Log's technical details.
-- The middleware now hides them; this replaces the ones already stored.
-- Idempotent: a scrubbed row no longer matches.

UPDATE audit_log
   SET summary = jsonb_set(summary, '{values,api_key}', '"[redacted]"')
 WHERE path = '/api/admin/integrations/hr'
   AND jsonb_typeof(summary -> 'values') = 'object'
   AND (summary -> 'values') ? 'api_key'
   AND summary #>> '{values,api_key}' IS DISTINCT FROM '[redacted]';

UPDATE audit_log
   SET summary = jsonb_set(summary, '{api_key}', '"[redacted]"')
 WHERE path LIKE '/api/platform/organizations/%/hris'
   AND jsonb_typeof(summary) = 'object'
   AND summary ? 'api_key'
   AND summary ->> 'api_key' IS DISTINCT FROM '[redacted]';
