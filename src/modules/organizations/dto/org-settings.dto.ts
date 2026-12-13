import { Transform } from 'class-transformer';
import { IsBoolean, IsEmail, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength, ValidateBy, ValidateIf } from 'class-validator';

import {
  COMPANY_SIZES,
  CURRENCIES,
  DATE_FORMATS,
  DUE_REMINDERS,
  EMAIL_ACCENTS,
  isTimeZone,
  WEEK_STARTS,
} from '@/common/company-profile';

import { YEARLY_HOURS_GOAL_MAX, YEARLY_HOURS_GOAL_MIN } from '@/common/hours-goal';

import {
  LEADERBOARD_NAME_DISPLAYS,
  type LeaderboardNameDisplay,
} from '@/common/leaderboard-privacy';

import {
  CERTIFICATE_PREFIX_MAX,
  CERTIFICATE_PREFIX_PATTERN,
} from '@/common/certificate-branding';
import { LOCALES, type Locale } from '@/common/locales';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

const nullable = ({ value }: { value: unknown }) => {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const lower = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.toLowerCase().trim() : value;

/** URL-safe: lowercase letters, digits and single hyphens, no leading/trailing. */
const SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * What a TENANT admin may change about their own organization.
 *
 * The omissions are the design:
 *
 *   * **`slug` IS now editable (reversing what this used to say).** The owner
 *     asked that the account identifier be entered by the superadmin at
 *     creation and be editable by the tenant admin here. It is still unique
 *     platform-wide, so the service rejects a collision with a 409 (checked
 *     excluding the org's own current value). It is not used in any URL or at
 *     login (identity is per-email), so changing it is safe at runtime — but it
 *     is a stable identifier, so the form warns that ops references to it
 *     (seed/tooling) use the slug.
 *   * **No `isActive`.** Suspending an account is Edstellar's decision, and
 *     a tenant deactivating its own organization would lock every one of its
 *     users out with no way back in from their side.
 *   * **No contract, plan, billing cycle or seat limit.** These are what the
 *     customer bought. A tenant editing its own commercial terms, or raising
 *     its own seat cap, would make both the contract warnings and the seat
 *     enforcement decorative. They stay `@PlatformAdmin()` and are returned
 *     READ-ONLY on the GET, because the customer is entitled to see their own
 *     terms — just not to rewrite them.
 *   * **`logoUrl` IS now editable, reversing what this docblock used to say.**
 *     It was excluded because "nothing in the product renders it yet, and a
 *     field that saves happily and changes nothing visible is worse than no
 *     field". That premise is gone: the certificate prints it beside the
 *     organization's name. The argument was right and its condition expired.
 */
export class UpdateOrgSettingsDto {
  @IsOptional()
  @IsString()
  @MinLength(1, { message: 'name cannot be empty' })
  @MaxLength(120)
  @Transform(trim)
  name?: string;

  /**
   * The account identifier. Editable here by the tenant admin (the superadmin
   * sets it at creation). URL-safe and unique platform-wide; the service
   * refuses a collision with a 409.
   */
  @IsOptional()
  @IsString()
  @MinLength(1, { message: 'identifier cannot be empty' })
  @MaxLength(120)
  @Matches(SLUG_PATTERN, {
    message: 'identifier must be lowercase letters, digits and hyphens only',
  })
  @Transform(lower)
  slug?: string;

  @IsOptional() @MaxLength(80) @Transform(nullable) industry?: string | null;
  @IsOptional() @MaxLength(80) @Transform(nullable) region?: string | null;

  /**
   * The mark printed on the certificate, as a path from the image upload.
   *
   * Length-capped rather than URL-validated: the only values this should
   * ever hold are produced by `POST /api/admin/media/organization-logo`,
   * which is where the bytes are sniffed and SVG is refused (§10.10). A
   * caller that posts some other string gets a broken image on their own
   * certificate and nothing worse — it is rendered in an `img`, never
   * fetched or executed by the server.
   */
  @IsOptional() @MaxLength(500) @Transform(nullable) logo_url?: string | null;

  /**
   * Replaces the built-in `EDS` at the front of NEW certificate codes.
   *
   * Upper-cased before validation, so an admin typing `inv` is not refused
   * for a reason they cannot see. Null clears it back to the default.
   *
   * It does NOT rewrite codes already issued, and the form says so: a code
   * is printed on a document somebody holds and is what the public verify
   * route takes.
   */
  @IsOptional()
  @MaxLength(CERTIFICATE_PREFIX_MAX)
  @Transform(({ value }) => {
    if (value === undefined) return undefined;
    if (value === null) return null;
    const text = String(value).trim().toUpperCase();
    return text === '' ? null : text;
  })
  @Matches(CERTIFICATE_PREFIX_PATTERN, {
    message:
      'certificate_prefix must be 2-10 letters or digits, with no spaces or '
      + 'punctuation — the hyphen is the code\'s own separator.',
  })
  certificate_prefix?: string | null;

  /**
   * Who signs the certificate, and the title printed under the name (0039).
   * Both optional, both cleared by null or an empty string. Free text,
   * capped: this is a person's name and role as the organisation wants it
   * printed, which nothing else in the database can check.
   */
  @IsOptional() @MaxLength(80) @Transform(nullable) certificate_signatory_name?: string | null;
  @IsOptional() @MaxLength(120) @Transform(nullable) certificate_signatory_title?: string | null;

  /** Learning Community switch (0049). A tenant-level feature toggle. */
  @IsOptional() @IsBoolean() community_enabled?: boolean;

  /**
   * AI tutor switch (0124). Off by default: turning it on lets learners ask the
   * lesson tutor, which sends their (redacted) questions to the AI provider.
   */
  @IsOptional() @IsBoolean() ai_tutor_enabled?: boolean;

  /**
   * Admin AI assistant switch (0126). Off by default and separate from the
   * tutor: turning it on lets admins ask questions about their organisation's
   * learning; the assistant sends aggregates and pseudonyms, never names, to
   * the AI provider (v2 docs/ai-tutor/06).
   */
  @IsOptional() @IsBoolean() ai_assistant_enabled?: boolean;

  /**
   * Leaderboard privacy (0064). The switch hides the learner leaderboard, the
   * Home podium and the kudos board; points and badges still accrue. The name
   * display decides how colleagues are named to each other there.
   */
  @IsOptional() @IsBoolean() leaderboard_enabled?: boolean;
  @IsOptional()
  @IsIn(LEADERBOARD_NAME_DISPLAYS as unknown as string[], {
    message: `leaderboard_name_display must be one of: ${LEADERBOARD_NAME_DISPLAYS.join(', ')}`,
  })
  leaderboard_name_display?: LeaderboardNameDisplay;

  /**
   * The organisation's LinkedIn Company Page ID (0081): the number in the page's
   * admin address, linkedin.com/company/<number>/admin. It makes the employer
   * the issuer, with its logo, when a learner adds a certificate to LinkedIn.
   * Digits only; null or an empty string clears it.
   */
  @IsOptional()
  @Transform(nullable)
  @Matches(/^\d{1,20}$/, { message: 'linkedin_page_id must be the numeric LinkedIn Company Page ID' })
  linkedin_page_id?: string | null;

  /**
   * The organisation's learning-hours goal for the year (0099), in whole
   * hours. Null clears it back to the default (120 h, i.e. 10 h a month).
   * Every monthly goal in the product is this divided by 12.
   */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt({ message: 'yearly_hours_goal must be a whole number of hours' })
  @Min(YEARLY_HOURS_GOAL_MIN, { message: `yearly_hours_goal must be at least ${YEARLY_HOURS_GOAL_MIN}` })
  @Max(YEARLY_HOURS_GOAL_MAX, { message: `yearly_hours_goal must be at most ${YEARLY_HOURS_GOAL_MAX}` })
  yearly_hours_goal?: number | null;

  /**
   * The language this organisation's people see unless they pick their own
   * (0077, `specs/i18n.md`). Course content is never translated.
   */
  @IsOptional()
  @IsIn(LOCALES as unknown as string[], {
    message: `default_locale must be one of: ${LOCALES.join(', ')}`,
  })
  default_locale?: Locale;

  /* ── Company profile (0103, 2026-12-11) ─────────────────────────────────
     Every one optional here: which are required is the form's rule, and an
     organization provisioned without them is still a valid tenant. Free
     text is trimmed and capped; an empty string clears it (null). The lists
     come from common/company-profile.ts. */

  @IsOptional() @Transform(nullable) @IsString() @MaxLength(160) legal_name?: string | null;

  @IsOptional() @Transform(nullable)
  @IsIn(COMPANY_SIZES as unknown as string[], { message: `company_size must be one of: ${COMPANY_SIZES.join(', ')}` })
  company_size?: string | null;

  /** A web address. `https://` is added when it is left off. */
  @IsOptional()
  @Transform(({ value }) => {
    const v = nullable({ value });
    return typeof v === 'string' && !/^https?:\/\//i.test(v) ? `https://${v}` : v;
  })
  @MaxLength(200)
  @Matches(/^https?:\/\/[^\s/$.?#][^\s]*\.[^\s]{2,}$/i, { message: 'website must be a web address, like https://example.com' })
  website?: string | null;

  @IsOptional() @Transform(nullable) @IsString() @MaxLength(40) tax_id?: string | null;
  @IsOptional() @Transform(nullable) @IsString() @MaxLength(400) registered_address?: string | null;

  /** Digits with an optional leading +, spaces, hyphens, dots and brackets. */
  @IsOptional() @Transform(nullable) @MaxLength(30)
  @Matches(/^\+?[0-9][0-9 ().-]{5,28}$/, { message: 'primary_phone must be a phone number, like +91 80 4000 1234' })
  primary_phone?: string | null;

  @IsOptional() @Transform(nullable) @MaxLength(254)
  @IsEmail({}, { message: 'support_email must be an email address' })
  support_email?: string | null;

  @IsOptional() @Transform(nullable) @MaxLength(254)
  @IsEmail({}, { message: 'privacy_email must be an email address' })
  privacy_email?: string | null;

  @IsOptional() @Transform(nullable) @MaxLength(254)
  @IsEmail({}, { message: 'it_email must be an email address' })
  it_email?: string | null;

  @IsOptional()
  @ValidateBy({
    name: 'isTimeZone',
    validator: { validate: isTimeZone, defaultMessage: () => 'time_zone must be an IANA time zone, like Asia/Kolkata' },
  })
  time_zone?: string;

  @IsOptional()
  @IsIn(DATE_FORMATS as unknown as string[], { message: `date_format must be one of: ${DATE_FORMATS.join(', ')}` })
  date_format?: string;

  @IsOptional()
  @IsIn(WEEK_STARTS as unknown as string[], { message: `week_start must be one of: ${WEEK_STARTS.join(', ')}` })
  week_start?: string;

  @IsOptional()
  @Transform(({ value }) => {
    const v = nullable({ value });
    return typeof v === 'string' ? v.toUpperCase() : v;
  })
  @IsIn(CURRENCIES as string[], { message: 'currency must be an ISO 4217 code, like INR' })
  currency?: string | null;

  @IsOptional() @Transform(nullable)
  @IsIn(EMAIL_ACCENTS as unknown as string[], { message: `email_accent must be one of: ${EMAIL_ACCENTS.join(', ')}` })
  email_accent?: string | null;

  @IsOptional() @Transform(nullable) @IsString() @MaxLength(280) sign_in_message?: string | null;

  @IsOptional()
  @IsIn(DUE_REMINDERS as unknown as string[], { message: `due_reminders must be one of: ${DUE_REMINDERS.join(', ')}` })
  due_reminders?: string;
}
