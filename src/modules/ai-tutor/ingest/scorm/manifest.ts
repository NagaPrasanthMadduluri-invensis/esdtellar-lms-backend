/**
 * The package's own table of contents (v2 docs/ai-tutor/08 step 2). Pure.
 *
 *  - imsmanifest.xml (SCORM 1.2 / 2004): the default organization's items in
 *    document order → `identifierref` → resource → launch href and file list
 *    (plus the files of its dependencies). Item identifier = `sco_id`.
 *  - cmi5.xml: every AU (inside blocks too), in order. An AU whose URL is on
 *    another site is marked remote and never fetched.
 *  - tincan.xml: activities that have a <launch>. Interaction activities
 *    (with correctResponsesPattern) are never read.
 *
 * Parsed with fast-xml-parser (a dependency already) in preserve-order mode,
 * namespace prefixes removed, so `adlcp:scormtype`, `adlcp:scormType` and
 * an unprefixed `scormtype` all read the same. A DOCTYPE is stripped first:
 * manifests never need one, and it is where entity-expansion tricks live.
 */
import { XMLParser } from 'fast-xml-parser';

import { dirOf, joinPath, normalisePath } from './package-files';

export interface XNode {
  name: string;
  attrs: Record<string, string>;
  children: XNode[];
  text: string;
}

export interface ManifestSco {
  /** Item identifier (SCORM), AU id (cmi5) or activity id (Tin Can). */
  scoId: string;
  title: string | null;
  /** Package-relative launch path, or the absolute URL when `remote`. */
  href: string | null;
  remote: boolean;
  /** Package-relative files the manifest lists for it, in manifest order. */
  files: string[];
  /** adlcp:masteryscore, an imsss satisfied-by-measure objective, or a cmi5 masteryScore. */
  masteryScore: number | null;
}

export interface PackageManifest {
  kind: 'scorm' | 'cmi5' | 'tincan';
  title: string | null;
  scos: ManifestSco[];
  /** The manifest could not be parsed (the package may still be read file by file). */
  broken: boolean;
}

const parser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '',
  removeNSPrefix: true,
  trimValues: true,
  parseTagValue: false,
  parseAttributeValue: false,
  processEntities: true,
  htmlEntities: false,
});

type Raw = Record<string, unknown>;

function toNodes(list: unknown): XNode[] {
  if (!Array.isArray(list)) return [];
  const out: XNode[] = [];
  for (const entry of list as Raw[]) {
    const attrsRaw = (entry[':@'] ?? {}) as Record<string, unknown>;
    for (const [key, value] of Object.entries(entry)) {
      if (key === ':@' || key.startsWith('?')) continue;
      if (key === '#text') {
        out.push({ name: '#text', attrs: {}, children: [], text: String(value ?? '') });
        continue;
      }
      const children = toNodes(value);
      const attrs: Record<string, string> = {};
      for (const [k, v] of Object.entries(attrsRaw)) attrs[k.toLowerCase()] = String(v);
      out.push({ name: key.toLowerCase(), attrs, children, text: '' });
    }
  }
  return out;
}

/** Parse XML into a small ordered tree; null when it is not XML at all. */
export function parseXml(xml: string): XNode | null {
  const cleaned = xml.replace(/^﻿/, '').replace(/<!DOCTYPE[^[>]*(\[[\s\S]*?\])?\s*>/i, '');
  try {
    const roots = toNodes(parser.parse(cleaned)).filter((n) => n.name !== '#text');
    return roots[0] ?? null;
  } catch {
    return null;
  }
}

export const kids = (n: XNode | null | undefined, name: string): XNode[] =>
  n ? n.children.filter((c) => c.name === name) : [];
export const kid = (n: XNode | null | undefined, name: string): XNode | null => kids(n, name)[0] ?? null;

/** All text below a node, collapsed. */
export function textOf(n: XNode | null | undefined): string {
  if (!n) return '';
  if (n.name === '#text') return n.text;
  return n.children.map(textOf).join(' ').replace(/\s+/g, ' ').trim();
}

/** A <title>/<name> with or without <langstring>: the English (else first) string. */
function langText(n: XNode | null): string | null {
  if (!n) return null;
  const strings = kids(n, 'langstring');
  if (strings.length) {
    const en = strings.find((s) => /^en\b/i.test(s.attrs.lang ?? '')) ?? strings[0];
    return textOf(en) || null;
  }
  return textOf(n) || null;
}

function descendants(n: XNode, name: string): XNode[] {
  const out: XNode[] = [];
  const walk = (x: XNode) => {
    for (const c of x.children) {
      if (c.name === name) out.push(c);
      walk(c);
    }
  };
  walk(n);
  return out;
}

const isRemote = (href: string) => /^[a-z][a-z0-9+.-]*:/i.test(href.trim()) || href.trim().startsWith('//');

const num = (s: string | undefined | null): number | null => {
  if (s === undefined || s === null || !String(s).trim()) return null;
  const n = Number(String(s).trim());
  return Number.isFinite(n) ? n : null;
};

/** imsmanifest.xml → SCOs in the order the learner meets them. */
export function parseImsManifest(xml: string): PackageManifest {
  const root = parseXml(xml);
  if (!root) return { kind: 'scorm', title: null, scos: [], broken: true };
  const base = root.attrs.base ?? '';
  const resourcesNode = kid(root, 'resources');
  const resBase = joinPath(base, resourcesNode?.attrs.base ?? '');
  const resources = new Map<string, XNode>();
  for (const r of kids(resourcesNode, 'resource')) if (r.attrs.identifier) resources.set(r.attrs.identifier, r);

  const filesOf = (r: XNode, seen = new Set<string>()): string[] => {
    if (seen.has(r.attrs.identifier ?? '')) return [];
    seen.add(r.attrs.identifier ?? '');
    const rb = joinPath(resBase, r.attrs.base ?? '');
    const own = kids(r, 'file').map((f) => f.attrs.href).filter((h): h is string => !!h && !isRemote(h)).map((h) => joinPath(rb, h));
    const deps = kids(r, 'dependency').flatMap((d) => {
      const dep = resources.get(d.attrs.identifierref ?? '');
      return dep ? filesOf(dep, seen) : [];
    });
    return [...own, ...deps];
  };
  const hrefOf = (r: XNode): { href: string | null; remote: boolean } => {
    const h = r.attrs.href;
    if (!h) return { href: null, remote: false };
    if (isRemote(h)) return { href: h.trim(), remote: true };
    return { href: joinPath(joinPath(resBase, r.attrs.base ?? ''), h), remote: false };
  };
  const mastery = (item: XNode): number | null => {
    const m12 = num(textOf(kid(item, 'masteryscore')));
    if (m12 !== null) return m12;
    for (const obj of descendants(item, 'primaryobjective')) {
      if ((obj.attrs.satisfiedbymeasure ?? '').toLowerCase() === 'true') {
        return num(textOf(kid(obj, 'minnormalizedmeasure'))) ?? 1;
      }
    }
    return null;
  };

  const orgsNode = kid(root, 'organizations');
  const orgs = kids(orgsNode, 'organization');
  const org = orgs.find((o) => o.attrs.identifier && o.attrs.identifier === orgsNode?.attrs.default) ?? orgs[0] ?? null;
  const scos: ManifestSco[] = [];
  const used = new Set<string>();
  const walk = (n: XNode) => {
    for (const item of kids(n, 'item')) {
      const ref = item.attrs.identifierref;
      const r = ref ? resources.get(ref) : undefined;
      if (r && item.attrs.identifier) {
        used.add(ref!);
        const { href, remote } = hrefOf(r);
        scos.push({
          scoId: item.attrs.identifier,
          title: langText(kid(item, 'title')),
          href,
          remote,
          files: filesOf(r),
          masteryScore: mastery(item),
        });
      }
      walk(item);
    }
  };
  if (org) walk(org);
  // No organization (or no items): launchable resources in manifest order.
  if (!scos.length) {
    for (const [id, r] of resources) {
      const type = (r.attrs.scormtype ?? '').toLowerCase();
      if (!r.attrs.href || (type && type !== 'sco')) continue;
      const { href, remote } = hrefOf(r);
      scos.push({ scoId: id, title: null, href, remote, files: filesOf(r), masteryScore: null });
    }
  }
  return { kind: 'scorm', title: langText(kid(org, 'title')), scos, broken: false };
}

/** cmi5.xml → AUs in document order (blocks flattened). */
export function parseCmi5(xml: string): PackageManifest {
  const root = parseXml(xml);
  if (!root) return { kind: 'cmi5', title: null, scos: [], broken: true };
  const scos: ManifestSco[] = [];
  const walk = (n: XNode) => {
    for (const c of n.children) {
      if (c.name === 'au') {
        const url = textOf(kid(c, 'url'));
        const remote = !!url && isRemote(url);
        scos.push({
          scoId: c.attrs.id ?? `au-${scos.length + 1}`,
          title: langText(kid(c, 'title')),
          href: url ? (remote ? url : normalisePath(url)) : null,
          remote,
          files: [],
          masteryScore: num(c.attrs.masteryscore),
        });
      } else if (c.name === 'block') walk(c);
    }
  };
  walk(root);
  return { kind: 'cmi5', title: langText(kid(kid(root, 'course'), 'title')), scos, broken: false };
}

/** tincan.xml → activities with a launch file. */
export function parseTincan(xml: string): PackageManifest {
  const root = parseXml(xml);
  if (!root) return { kind: 'tincan', title: null, scos: [], broken: true };
  const scos: ManifestSco[] = [];
  let title: string | null = null;
  for (const a of descendants(root, 'activity')) {
    const launch = textOf(kid(a, 'launch'));
    if (!launch) continue;
    const remote = isRemote(launch);
    const name = langText(kid(a, 'name'));
    title ??= name;
    scos.push({
      scoId: a.attrs.id ?? `activity-${scos.length + 1}`,
      title: name,
      href: remote ? launch : normalisePath(launch),
      remote,
      files: [],
      masteryScore: null,
    });
  }
  return { kind: 'tincan', title, scos, broken: false };
}

/** The directory a SCO's files are relative to (its launch file's folder). */
export function scoDir(sco: ManifestSco): string {
  return sco.href && !sco.remote ? dirOf(sco.href) : '';
}
