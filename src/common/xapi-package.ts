/**
 * xAPI packages beside SCORM (0091, owner decision X1b): the pure part. Reading
 * a Tin Can or cmi5 manifest, building the launch parameters, and turning a
 * statement the launched content sends into the same CMI-shaped record a SCORM
 * commit produces, so ScormService.saveTracking scores it EXACTLY like SCORM
 * (owner decision X2: lesson progress, hours, points, certificates).
 * No I/O here; the service orchestrates.
 */
import { XAPI_VERBS } from './xapi';

export type PackageStandard = 'scorm' | 'tincan' | 'cmi5';

/** cmi5 adds `satisfied` (sent by the LMS, honoured if content sends it). */
export const CMI5_VERBS = {
  launched: 'http://adlnet.gov/expapi/verbs/launched',
  initialized: 'http://adlnet.gov/expapi/verbs/initialized',
  terminated: 'http://adlnet.gov/expapi/verbs/terminated',
  satisfied: 'https://w3id.org/xapi/adl/verbs/satisfied',
} as const;

/** The cmi5 progress extension (0 to 100) on `progressed` statements. */
export const CMI5_PROGRESS_EXT = 'https://w3id.org/xapi/cmi5/result/extensions/progress';

/** How long a launch credential lives: one sitting, generously. */
export const LAUNCH_HOURS = 8;

/** Which manifest a zip carries, by root file name. imsmanifest wins (a SCORM package that also ships tincan.xml stays SCORM). */
export function detectStandard(rootFileNames: string[]): { standard: PackageStandard; manifest: string } | null {
  const lower = new Map(rootFileNames.map((n) => [n.toLowerCase(), n]));
  if (lower.has('imsmanifest.xml')) return { standard: 'scorm', manifest: lower.get('imsmanifest.xml')! };
  if (lower.has('cmi5.xml')) return { standard: 'cmi5', manifest: lower.get('cmi5.xml')! };
  if (lower.has('tincan.xml')) return { standard: 'tincan', manifest: lower.get('tincan.xml')! };
  return null;
}

export interface XapiManifest {
  standard: 'tincan' | 'cmi5';
  title: string;
  activityId: string;
  entryPoint: string;
  /** cmi5 only. */
  moveOn: string | null;
  masteryScore: number | null;
}

export class ManifestError extends Error {}

const unescape = (s: string) =>
  s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");

/** The first <langstring> (or plain text) inside a <title>/<name> block. */
function textOf(block: string | undefined): string | null {
  if (!block) return null;
  const lang = block.match(/<langstring[^>]*>([\s\S]*?)<\/langstring>/i)?.[1];
  const text = (lang ?? block).replace(/<[^>]+>/g, '').trim().replace(/\s+/g, ' ');
  return text ? unescape(text) : null;
}

/**
 * tincan.xml: the first activity that has a <launch>, normally the course
 * (type http://adlnet.gov/expapi/activities/course). Regex, like the SCORM
 * parser, because authoring tools vary their namespacing.
 */
export function parseTincanManifest(xml: string): XapiManifest {
  const activities = [...xml.matchAll(/<activity\b([^>]*)>([\s\S]*?)<\/activity>/gi)];
  const withLaunch = activities.find((a) => /<launch\b/i.test(a[2])) ?? null;
  if (!withLaunch) throw new ManifestError('tincan.xml names no activity with a <launch> file.');
  const id = withLaunch[1].match(/\bid="([^"]+)"/i)?.[1];
  if (!id) throw new ManifestError('The launchable activity in tincan.xml has no id.');
  const launch = withLaunch[2].match(/<launch\b[^>]*>([\s\S]*?)<\/launch>/i)?.[1]?.trim();
  if (!launch) throw new ManifestError('The <launch> in tincan.xml is empty.');
  return {
    standard: 'tincan',
    title: textOf(withLaunch[2].match(/<name\b[^>]*>([\s\S]*?)<\/name>/i)?.[1]) ?? 'xAPI package',
    activityId: unescape(id.trim()),
    entryPoint: unescape(launch),
    moveOn: null,
    masteryScore: null,
  };
}

/**
 * cmi5.xml: the first AU. A course with several AUs is played as one lesson
 * through its first AU; multi-AU courses are recorded as deferred (§10.73).
 */
export function parseCmi5Manifest(xml: string): XapiManifest {
  const au = xml.match(/<au\b([^>]*)>([\s\S]*?)<\/au>/i);
  if (!au) throw new ManifestError('cmi5.xml has no <au>.');
  const attrs = au[1];
  const id = attrs.match(/\bid="([^"]+)"/i)?.[1];
  if (!id) throw new ManifestError('The <au> in cmi5.xml has no id.');
  const url = au[2].match(/<url\b[^>]*>([\s\S]*?)<\/url>/i)?.[1]?.trim();
  if (!url) throw new ManifestError('The <au> in cmi5.xml has no <url>.');
  if (/^https?:\/\//i.test(url)) {
    throw new ManifestError('This cmi5 AU is hosted elsewhere (absolute URL); upload a package whose AU files are inside the zip.');
  }
  const mastery = attrs.match(/\bmasteryScore="([^"]+)"/i)?.[1];
  const m = mastery === undefined ? null : Number(mastery);
  const courseTitle = textOf(xml.match(/<course\b[^>]*>[\s\S]*?<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]);
  return {
    standard: 'cmi5',
    title: courseTitle ?? textOf(au[2].match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]) ?? 'cmi5 package',
    activityId: unescape(id.trim()),
    entryPoint: unescape(url),
    moveOn: attrs.match(/\bmoveOn="([^"]+)"/i)?.[1] ?? 'NotApplicable',
    masteryScore: m !== null && Number.isFinite(m) && m >= 0 && m <= 1 ? m : null,
  };
}

export interface LaunchInput {
  /** The LRS base URL ending in a slash, e.g. https://api.example.com/api/xapi/ */
  endpoint: string;
  /** `Basic <base64(key:secret)>` for Tin Can. */
  auth: string;
  registration: string;
  activityId: string;
  email: string;
  name: string;
  /** cmi5 only: the one-time fetch URL and the actor's account home page. */
  fetchUrl?: string;
  homePage?: string;
  accountName?: string;
}

/** Query string appended to the content's entry file (Tin Can launch convention). */
export function tincanLaunchQuery(i: LaunchInput): string {
  const p = new URLSearchParams({
    endpoint: i.endpoint,
    auth: i.auth,
    actor: JSON.stringify({ objectType: 'Agent', name: i.name, mbox: `mailto:${i.email}` }),
    registration: i.registration,
    activity_id: i.activityId,
  });
  return p.toString();
}

/** cmi5 launch parameters (cmi5 §8.1): endpoint, fetch, actor (account), registration, activityId. */
export function cmi5LaunchQuery(i: LaunchInput): string {
  const p = new URLSearchParams({
    endpoint: i.endpoint,
    fetch: i.fetchUrl ?? '',
    actor: JSON.stringify({ objectType: 'Agent', account: { homePage: i.homePage ?? '', name: i.accountName ?? '' } }),
    registration: i.registration,
    activityId: i.activityId,
  });
  return p.toString();
}

/** Join an entry point and a launch query, keeping any query the entry already has. */
export function withQuery(entryPoint: string, query: string): string {
  return entryPoint + (entryPoint.includes('?') ? '&' : '?') + query;
}

export interface StatementResult {
  verbId: string;
  score: number | null;
  passed: boolean | null;
  durationIso: string | null;
  /** 0..1 from the cmi5 progress extension or score, for `progressed`. */
  progress: number | null;
}

/** The CMI-shaped record ScormService.saveTracking reads (SCORM 2004 dialect). */
export interface CmiRecord {
  completion_status: 'completed' | 'incomplete';
  success_status: 'passed' | 'failed' | 'unknown';
  score?: { raw: number; max: number };
  total_time?: string;
  progress_measure?: number;
  xapi?: { verb: string; registration: string | null };
}

/** The result fields saveTracking needs, read from one statement. */
export function resultOf(raw: Record<string, unknown>, verbId: string, score: number | null, passed: boolean | null): StatementResult {
  const result = (raw.result ?? {}) as Record<string, unknown>;
  const ext = (result.extensions ?? {}) as Record<string, unknown>;
  const p = Number(ext[CMI5_PROGRESS_EXT]);
  return {
    verbId,
    score,
    passed,
    durationIso: typeof result.duration === 'string' ? result.duration : null,
    progress: Number.isFinite(p) && p >= 0 && p <= 100 ? p / 100 : null,
  };
}

/**
 * One statement as the CMI record a SCORM 2004 commit would have produced, or
 * null when the verb changes nothing (launched, initialized, terminated...).
 *
 *   completed / satisfied -> completed, success from result.success
 *   passed                -> completed + passed
 *   failed                -> success failed (SCORM rule: unlocks, never credits)
 *   progressed            -> incomplete with progress_measure, unless the
 *                            learner already finished (never regress)
 *
 * `previousDone` keeps a later `progressed` or `completed` from undoing a pass.
 */
export function statementToCmi(
  r: StatementResult,
  previous: { completion: string | null; success: string | null } | null,
  registration: string | null,
): CmiRecord | null {
  const prevSuccess = previous?.success === 'passed' || previous?.success === 'failed' ? previous.success : 'unknown';
  const prevDone = previous?.completion === 'completed';
  const score = r.score === null ? undefined : { raw: Math.round(r.score * 100) / 100, max: 100 };
  const base = {
    ...(score ? { score } : {}),
    ...(r.durationIso ? { total_time: r.durationIso } : {}),
    xapi: { verb: r.verbId, registration },
  };
  switch (r.verbId) {
    case XAPI_VERBS.completed:
    case CMI5_VERBS.satisfied:
      return {
        completion_status: 'completed',
        success_status: r.passed === true ? 'passed' : r.passed === false ? 'failed' : (prevSuccess as CmiRecord['success_status']),
        ...base,
      };
    case XAPI_VERBS.passed:
      return { completion_status: 'completed', success_status: 'passed', ...base };
    case XAPI_VERBS.failed:
      // A pass already recorded is not undone by a later failed retake.
      if (prevSuccess === 'passed') return null;
      return { completion_status: prevDone ? 'completed' : 'incomplete', success_status: 'failed', ...base };
    case XAPI_VERBS.progressed: {
      if (prevDone) return null;
      const progress = r.progress ?? (r.score !== null ? r.score / 100 : null);
      if (progress === null) return null;
      return { completion_status: 'incomplete', success_status: 'unknown', progress_measure: progress, ...base };
    }
    default:
      return null;
  }
}

/** cmi5 LaunchData state document (cmi5 §10.2.1), stored under stateId LMS.LaunchData. */
export function cmi5LaunchData(i: {
  registration: string;
  returnUrl: string;
  moveOn: string | null;
  masteryScore: number | null;
}): Record<string, unknown> {
  return {
    contextTemplate: {
      contextActivities: { grouping: [{ id: `urn:spectra:cmi5:registration:${i.registration}` }] },
      extensions: { 'https://w3id.org/xapi/cmi5/context/extensions/sessionid': i.registration },
    },
    launchMode: 'Normal',
    returnURL: i.returnUrl,
    moveOn: i.moveOn ?? 'NotApplicable',
    ...(i.masteryScore !== null ? { masteryScore: i.masteryScore } : {}),
  };
}
