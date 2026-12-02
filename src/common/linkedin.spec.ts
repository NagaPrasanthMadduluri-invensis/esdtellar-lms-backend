import { addToProfileUrl, issueParts, issuerParams, shareUrl } from './linkedin';

const cert = { title: 'Data Privacy & PDPA', code: 'EDSA2F9BD3', issuedAt: '2026-11-30 10:15:00+00', verifyUrl: 'https://lms.example/verify/EDSA2F9BD3' };

describe('LinkedIn certificate links', () => {
  it('names the employer by page ID when the organisation set one', () => {
    expect(issuerParams({ name: 'Lumen Works', pageId: '1234567', isPlatform: false })).toEqual({ organizationId: '1234567' });
  });

  it('falls back to the organisation name without a valid page ID', () => {
    expect(issuerParams({ name: 'Lumen Works', pageId: null, isPlatform: false })).toEqual({ organizationName: 'Lumen Works' });
    expect(issuerParams({ name: 'Lumen Works', pageId: 'abc', isPlatform: false })).toEqual({ organizationName: 'Lumen Works' });
  });

  it("uses Edstellar's own LinkedIn page for the Platform organisation", () => {
    expect(issuerParams({ name: 'Edstellar Platform', pageId: null, isPlatform: true })).toEqual({ organizationId: '69703535' });
  });

  it('reads the issue year and month from a Postgres timestamp', () => {
    expect(issueParts('2026-03-05 10:00:00+00')).toEqual({ issueYear: '2026', issueMonth: '3' });
    expect(issueParts(null)).toEqual({});
  });

  it('builds the Add to profile link with every field LinkedIn takes', () => {
    const url = new URL(addToProfileUrl(cert, { name: 'Lumen Works', pageId: '1234567', isPlatform: false }));
    expect(url.origin + url.pathname).toBe('https://www.linkedin.com/profile/add');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      startTask: 'CERTIFICATION_NAME', name: 'Data Privacy & PDPA', organizationId: '1234567',
      issueYear: '2026', issueMonth: '11', certUrl: cert.verifyUrl, certId: 'EDSA2F9BD3',
    });
  });

  it('builds the share link around the verify page', () => {
    expect(shareUrl(cert.verifyUrl)).toBe('https://www.linkedin.com/sharing/share-offsite/?url=https%3A%2F%2Flms.example%2Fverify%2FEDSA2F9BD3');
  });
});
