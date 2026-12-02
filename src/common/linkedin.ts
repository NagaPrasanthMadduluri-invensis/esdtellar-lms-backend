/**
 * LinkedIn links for a certificate (owner decision 2026-12-02).
 *
 * Both are LinkedIn's PUBLIC links, needing no partnership or API key:
 *  - "Add to profile" opens the learner's Licenses & certifications form,
 *    pre-filled (https://addtoprofile.linkedin.com).
 *  - "Share" opens a post with the public verify page.
 *
 * The ISSUER is the learner's own organisation (the employer), because that is
 * who the certificate names. With the organisation's LinkedIn Company Page ID
 * set (Organization settings, 0081) LinkedIn shows the employer's logo; without
 * one the link sends the organisation's name, which LinkedIn shows as text.
 * Edstellar's own learners use EDSTELLAR_LINKEDIN_PAGE_ID (the owner's page,
 * linkedin.com/company/edstellarofficial, urn:li:organization:69703535, 2026-12-02).
 */

/** Edstellar's LinkedIn Company Page ID (linkedin.com/company/edstellarofficial). */
export const EDSTELLAR_LINKEDIN_PAGE_ID = '69703535';

export interface LinkedInIssuer {
  name: string;
  pageId: string | null;
  isPlatform: boolean;
}

export interface LinkedInCertificate {
  title: string;
  code: string;
  issuedAt: string | null;
  verifyUrl: string;
}

const DIGITS = /^\d{1,20}$/;

/** The issuer fields LinkedIn takes: an id when we have one, else the name. */
export function issuerParams(issuer: LinkedInIssuer): Record<string, string> {
  const pageId = issuer.isPlatform ? EDSTELLAR_LINKEDIN_PAGE_ID || issuer.pageId : issuer.pageId;
  if (pageId && DIGITS.test(pageId)) return { organizationId: pageId };
  return { organizationName: issuer.isPlatform ? 'Edstellar' : issuer.name };
}

/** Year and month (1 to 12) from a timestamp, including Postgres's "+00" form. */
export function issueParts(issuedAt: string | null): { issueYear?: string; issueMonth?: string } {
  if (!issuedAt) return {};
  const m = /^(\d{4})-(\d{2})/.exec(String(issuedAt));
  if (!m) return {};
  return { issueYear: m[1], issueMonth: String(Number(m[2])) };
}

export function addToProfileUrl(cert: LinkedInCertificate, issuer: LinkedInIssuer): string {
  const params = new URLSearchParams({
    startTask: 'CERTIFICATION_NAME',
    name: cert.title,
    ...issuerParams(issuer),
    ...issueParts(cert.issuedAt),
    certUrl: cert.verifyUrl,
    certId: cert.code,
  });
  return `https://www.linkedin.com/profile/add?${params.toString()}`;
}

export function shareUrl(verifyUrl: string): string {
  return `https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(verifyUrl)}`;
}
