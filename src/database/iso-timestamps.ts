import { Client } from 'pg';

/**
 * Timestamps leave the API as ISO 8601 instants (`…Z`), whatever the
 * database session's time zone is (BACKEND_STRUCTURE.md §6.5).
 *
 * ## Why this exists
 *
 * Drizzle's node-postgres driver gives every query its own `types` with a
 * pass-through parser for TIMESTAMPTZ (oid 1184), so a timestamptz column
 * reaches JSON as Postgres text in the SESSION zone: `2026-12-09
 * 04:30:00.123456+00` on the database default (UTC), `…10:00:00+05:30` under
 * an India session. Neither is ISO, and the second changed with a setting.
 * `IsoTimestampClient` swaps in `pgTimestamptzToIso` for 1184 on every query
 * that carries `types` (all Drizzle queries, builder and raw `db.execute` /
 * `db.all`), so every instant leaves as `YYYY-MM-DDTHH:MM:SS[.ffffff]Z`.
 *
 * Microseconds are kept: the community keyset cursor compares
 * `(created_at, id)` against the value it sent out, and cutting to
 * milliseconds would skip rows written in the same millisecond.
 */

const TIMESTAMPTZ_OID = 1184;

// `YYYY-MM-DD HH:MM:SS[.ffffff]±HH[:MM[:SS]]`, Postgres' ISO DateStyle output.
const PG_TIMESTAMPTZ =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?([+-])(\d{2})(?::?(\d{2}))?(?::?(\d{2}))?$/;

/**
 * Postgres timestamptz text → ISO 8601 UTC (`…Z`). Anything it does not
 * recognise (`infinity`, `-infinity`, BC dates, a value already ending in
 * `Z`) is returned unchanged.
 */
export function pgTimestamptzToIso(text: string): string {
  const m = PG_TIMESTAMPTZ.exec(text);
  if (!m) return text;
  const [, y, mo, d, h, mi, s, frac = '', sign, oh, om = '00', os = '00'] = m;
  if (oh === '00' && om === '00' && os === '00') {
    // Already UTC: rewrite only, no Date round trip (keeps the microseconds).
    return `${y}-${mo}-${d}T${h}:${mi}:${s}${frac}Z`;
  }
  const offsetSeconds = (sign === '-' ? -1 : 1) * (Number(oh) * 3600 + Number(om) * 60 + Number(os));
  const utcMs = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)) - offsetSeconds * 1000;
  const iso = new Date(utcMs).toISOString(); // YYYY-MM-DDTHH:MM:SS.000Z
  return `${iso.slice(0, 19)}${frac}Z`;
}

type TypeParserSource = { getTypeParser: (oid: number, format?: string) => unknown };

/** The `types` of a query config with 1184 answered by `pgTimestamptzToIso`. */
export function withIsoTimestamptz(types: TypeParserSource): TypeParserSource {
  return {
    getTypeParser: (oid: number, format?: string) =>
      oid === TIMESTAMPTZ_OID ? pgTimestamptzToIso : types.getTypeParser(oid, format),
  };
}

/**
 * The pool's client class (`new Pool({ Client: IsoTimestampClient })`).
 * Only a plain config object that carries its own `types` is rewritten;
 * a query string or a Submittable (cursor, stream) is passed through as is.
 */
export class IsoTimestampClient extends Client {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  override query(...args: any[]): any {
    const [config, ...rest] = args;
    if (
      config &&
      typeof config === 'object' &&
      typeof config.submit !== 'function' &&
      config.types &&
      typeof config.types.getTypeParser === 'function'
    ) {
      args = [{ ...config, types: withIsoTimestamptz(config.types) }, ...rest];
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (super.query as (...a: any[]) => any)(...args);
  }
}
