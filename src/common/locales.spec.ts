import { effectiveLocale, isLocale, LOCALES } from './locales';

describe('locales', () => {
  it('lists the five product languages, English first', () => {
    expect(LOCALES).toEqual(['en', 'es', 'fr', 'ar', 'pt-BR']);
  });

  it('accepts only catalogued codes', () => {
    expect(isLocale('ar')).toBe(true);
    expect(isLocale('pt-BR')).toBe(true);
    expect(isLocale('pt')).toBe(false);
    expect(isLocale('AR')).toBe(false);
    expect(isLocale(null)).toBe(false);
  });

  it('prefers the personal choice, then the organisation, then English', () => {
    expect(effectiveLocale('fr', 'es')).toBe('fr');
    expect(effectiveLocale(null, 'es')).toBe('es');
    expect(effectiveLocale(undefined, null)).toBe('en');
  });

  it('falls through an unknown value instead of failing', () => {
    expect(effectiveLocale('xx', 'ar')).toBe('ar');
    expect(effectiveLocale('xx', 'yy')).toBe('en');
  });
});
