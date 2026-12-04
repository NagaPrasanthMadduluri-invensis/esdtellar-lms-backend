/**
 * Sets a password for ONE existing account on a LOCAL database, for testing.
 *
 *   node scripts/set-local-password.mjs <email>
 *
 * The password is read from a hidden prompt (never an argument or env var, so it
 * stays out of shell history). Hashing is the app's own format (scrypt, 64-byte key,
 * 16-byte hex salt: `<derivedKeyHex>.<saltHex>`, common/crypto/password.util.ts).
 * Refuses to run unless DATABASE_URL points at localhost / 127.0.0.1.
 * It does not send any email and touches no other account.
 */
import { createInterface } from 'node:readline';
import { randomBytes, scryptSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';

try {
  for (const line of readFileSync(new URL('../.env', import.meta.url), 'utf8').split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
} catch { /* env may be injected */ }

const email = (process.argv[2] || '').trim().toLowerCase();
if (!email) { console.error('Usage: node scripts/set-local-password.mjs <email>'); process.exit(1); }

const url = new URL(process.env.DATABASE_URL);
if (!['localhost', '127.0.0.1', '::1'].includes(url.hostname)) {
  console.error(`REFUSING: DATABASE_URL host is "${url.hostname}", not a local database.`);
  process.exit(1);
}

function ask(prompt) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => { if (s.startsWith(prompt)) rl.output.write(prompt); };
    rl.question(prompt, (a) => { rl.close(); process.stdout.write('\n'); resolve(a); });
  });
}

const pw = await ask('New password (hidden): ');
const again = await ask('Repeat it: ');
if (pw !== again) { console.error('The two entries differ. Nothing changed.'); process.exit(1); }
if (pw.length < 8) { console.error('Use at least 8 characters. Nothing changed.'); process.exit(1); }

const salt = randomBytes(16).toString('hex');
const hash = `${scryptSync(pw, salt, 64).toString('hex')}.${salt}`;

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
const { rows } = await client.query(
  'UPDATE users SET password = $1 WHERE lower(email) = $2 RETURNING id, first_name, last_name, role, organization_id',
  [hash, email]);
await client.end();
if (!rows.length) { console.error(`No account with email ${email}. Nothing changed.`); process.exit(1); }
const u = rows[0];
console.log(`Done: ${u.first_name} ${u.last_name} (id ${u.id}, ${u.role}, org ${u.organization_id}) can now sign in locally with that password.`);
