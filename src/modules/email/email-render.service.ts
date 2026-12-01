import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { NOTIFICATION_TYPES } from '@/common/notifications';

import { DIRECT_EMAIL_TYPES, isDirectEmailType } from './email-types';
import { MAIL_BRAND as C, FONT_STACK } from './email-brand';
import { escapeHtml, renderLayout } from './templates/layout';

/**
 * The catalogue entry for a type, or undefined for the direct-email types
 * (password reset and friends) which are not notifications and have no
 * entry. Every caller falls back rather than assuming one exists.
 */
function typeDef(type: string) {
  return (NOTIFICATION_TYPES as Record<string, {
    label: string; cta: string; aspiration?: string;
  }>)[type];
}

/**
 * The notification types whose `link` is allowed to be a trusted EXTERNAL URL
 * (a virtual session's meeting link), so the email button joins the meeting.
 * See the exception documented in `ctaFor`.
 */
const SESSION_JOIN_TYPES = new Set<string>(['session_enrolled']);

/** A well-formed http(s) URL, used to vet a meeting link before it becomes a CTA. */
function isSafeHttpUrl(value: string | null | undefined): value is string {
  if (!value) return false;
  try {
    const u = new URL(value);
    return (u.protocol === 'http:' || u.protocol === 'https:') && Boolean(u.host);
  } catch {
    return false;
  }
}
import { createUnsubscribeToken } from './unsubscribe-token';
import type { OutboxRow } from './email-outbox.repository';
import type { MailAttachment, OutgoingMail } from './mailer/mailer.interface';

/** Thrown when a row must not be sent as rendered. Not retryable. */
export class RenderRefusedError extends Error {}

@Injectable()
export class EmailRenderService {
  private readonly logger = new Logger(EmailRenderService.name);

  constructor(private readonly config: ConfigService) {}

  private get origin(): string {
    return (
      this.config.get<string>('clientOrigin') ?? 'http://localhost:3000'
    ).replace(/\/+$/, '');
  }

  private get secret(): string {
    return this.config.get<string>('auth.jwtSecret') ?? '';
  }

  /**
   * Turns a relative `link` into something a mail client can open.
   *
   * THE MOST CONSEQUENTIAL FUNCTION IN THIS MODULE. `clientOrigin` defaults
   * to `http://localhost:3000`, every `link` on a notification row is
   * relative, and an email is the one artefact in this product that cannot
   * be recalled, patched or re-rendered. A misconfigured origin discovered
   * after a 500-recipient fan-out is 500 dead links in 500 inboxes.
   *
   * So `assertSendable()` below refuses to send at all under a localhost
   * origin. Sending nothing is recoverable; sending garbage is not.
   */
  absoluteUrl(link: string | null | undefined): string {
    const origin = this.origin;
    if (!link) return origin;

    // A protocol-relative `//evil.test` would otherwise inherit our scheme
    // and resolve off-origin. The column is free text; today nothing writes
    // an absolute value, and "today" is not a guarantee.
    if (link.startsWith('//')) return origin;

    if (/^https?:\/\//i.test(link)) {
      return link.startsWith(origin) ? link : origin;
    }

    try {
      return new URL(link, `${origin}/`).toString();
    } catch {
      return origin;
    }
  }

  /**
   * Why this driver must not send right now, or null.
   *
   * Checked once per drain tick rather than per row — the answer cannot
   * change mid-batch, and a per-row check would log the same sentence 500
   * times.
   */
  assertSendable(driverKind: string): string | null {
    /*
     * Every driver that REALLY SENDS, not just SES.
     *
     * This read `driverKind !== 'ses'` when SES was the only real one, and
     * adding the Gmail driver silently widened the hole it exists to close:
     * mail would have gone out with every link pointing at localhost, which
     * is exactly the unrecallable failure the message below describes.
     *
     * `log` and `file` are exempt because nothing leaves the machine —
     * localhost links are correct for them.
     */
    if (driverKind === 'log' || driverKind === 'file') return null;
    const origin = this.origin;
    if (/localhost|127\.0\.0\.1|0\.0\.0\.0/i.test(origin)) {
      return (
        `CLIENT_ORIGIN is ${origin}, which is not a public address. Every ` +
        'link in a sent email would be dead and could not be recalled. ' +
        'Set CLIENT_ORIGIN to the public UI origin and restart.'
      );
    }
    return null;
  }

  render(row: OutboxRow): OutgoingMail {
    const group = this.groupOf(row.type);
    const cta = this.ctaFor(row);

    /*
     * THE HEADLINE IS THE ACTION; the subject line names the thing.
     *
     * These emails used to lead with "New course: Leadership &
     * Communication", which says what it is ABOUT and not what HAPPENED.
     * A reader skimming an inbox needs the verb: was it assigned to me,
     * did I complete it, is it due? The catalogue already carries exactly
     * that sentence as `label` — it was only ever being used as a fallback
     * for a row with no title at all.
     *
     * So the H1 is the action and the stored subject becomes the line
     * under it. The envelope Subject stays as it was: in a list of
     * forty unread messages the specific course name is what distinguishes
     * one row from another.
     */
    const def = typeDef(row.type);
    const paragraphs: string[] = [];
    if (row.body) {
      // One blank line separates paragraphs. Every existing body is a single
      // sentence, so this is a no-op for them; it lets a longer message (the
      // referral invite) carry more than one paragraph without a new column.
      for (const p of row.body.split(/\n{2,}/).map((s) => s.trim())) {
        if (p) paragraphs.push(p);
      }
    }
    if (row.actorName) paragraphs.push(`Actioned by ${row.actorName}.`);
    if (paragraphs.length === 0) {
      // A notification with a title and no body is legal. Rather than ship
      // an empty email, say the one useful thing: go and look.
      paragraphs.push('There is an update waiting for you in Spectra LMS.');
    }

    /*
     * Facts the caller froze at enqueue (0041). Parsed defensively: this
     * is a jsonb column written by 24 call sites, and a malformed value
     * must cost the panel, never the email.
     */
    let facts: Array<{ label: string; value: string }> | undefined;
    if (row.facts) {
      try {
        const parsed = typeof row.facts === 'string' ? JSON.parse(row.facts) : row.facts;
        if (Array.isArray(parsed)) {
          const clean = parsed
            .filter((f) => f && typeof f.label === 'string' && typeof f.value === 'string')
            .map((f) => ({ label: String(f.label), value: String(f.value) }));
          if (clean.length) facts = clean;
        }
      } catch {
        /* a bad panel is not worth losing the message over */
      }
    }

    const { footerExtraHtml, headers } = this.footerAndHeaders(row);
    const attachments = parseAttachments(row.attachments);

    const { html, text } = renderLayout({
      group,
      /*
       * ACTION as the heading, NAME beneath — but only when the caller
       * supplied a name. Without one the stored subject is a full
       * sentence and stays the heading, exactly as before.
       *
       * The first attempt inferred this instead and produced "You are
       * running a session: You are running "Isolation Suite Session"" on
       * every call site that had not been updated. 0042 made the caller
       * say it rather than the renderer guess.
       */
      title: row.subjectName ? (def?.label ?? row.subject) : row.subject,
      subtitle: row.subjectName ?? undefined,
      facts,
      aspiration: def?.aspiration,
      paragraphs,
      cta,
      orgName: row.orgName,
      /*
       * Frozen on the row at enqueue (0040), never joined at send time.
       *
       * Absolutised through the same `absoluteUrl` the CTA uses: the stored
       * value is a path, and a relative src in an email resolves against
       * nothing at all — every client would show a broken image.
       */
      orgLogoUrl: row.orgLogoUrl ? this.absoluteUrl(row.orgLogoUrl) : null,
      footerExtraHtml,
      preheader: row.body ?? undefined,
    });

    return {
      to: row.toEmail,
      toName: row.toName,
      // Verbatim, with no `[Spectra LMS]` prefix: a prefix burns the width
      // an inbox gives the subject line and reads as bulk mail.
      /*
       * ACTION then NAME — "New course assigned: Data Analytics
       * Fundamentals".
       *
       * The stored subject is just the thing's name, because that is what
       * reads well as the subtitle inside the email. On its own in an
       * inbox it says nothing: forty unread rows of bare course names
       * give the reader no idea which need them. Prefixing the catalogue's
       * action label costs nothing and makes the list scannable.
       *
       * Skipped when the stored subject already opens with the label, so
       * a caller that composed its own full sentence is not doubled up.
       */
      subject: row.subjectName && def?.label
        ? `${def.label}: ${row.subjectName}`
        : row.subject,
      html,
      text,
      headers,
      ...(attachments.length ? { attachments } : {}),
    };
  }

  private groupOf(type: string): string {
    if (isDirectEmailType(type)) return DIRECT_EMAIL_TYPES[type].group;
    const def = (
      NOTIFICATION_TYPES as Record<string, { group: string } | undefined>
    )[type];
    return def?.group ?? 'learning';
  }

  /**
   * The button label is chosen from the group rather than written per type,
   * for the same reason there is one layout: the wording that identifies the
   * thing is already in the subject and body.
   */
  private ctaFor(row: OutboxRow): { label: string; url: string } | undefined {
    if (isDirectEmailType(row.type)) {
      if (row.type === 'password_changed') return undefined;
      // A sign-in code is typed into the screen the person already has open.
      if (row.type === 'mfa_code') return undefined;
      if (row.type === 'password_reset') {
        return { label: 'Reset my password', url: this.absoluteUrl(row.link) };
      }
      if (row.type === 'welcome') {
        return { label: 'Sign in', url: this.absoluteUrl(row.link) };
      }
      // Any other direct type (the referral invite) uses its catalogue `cta`
      // and only renders a button when it has somewhere to send the reader.
      const label = DIRECT_EMAIL_TYPES[row.type].cta;
      return row.link && label
        ? { label, url: this.absoluteUrl(row.link) }
        : undefined;
    }
    if (!row.link) return undefined;
    /*
     * Session-join exception to the origin confinement in `absoluteUrl`.
     *
     * A virtual session's `venue_url` is a meeting URL (Zoom/Teams/Meet), set
     * by the org's L&D when they create the session — never by a learner. For
     * the "you are booked" email the owner wants that to BE the button, so a
     * learner joins from the inbox. `absoluteUrl` would strip it to the origin
     * (that guard exists for links that could be attacker-controlled in a
     * fan-out). This is the one type whose link is a trusted external URL, so
     * it is the one type allowed through — and only when it is a well-formed
     * http(s) URL. Every other type still goes through `absoluteUrl`.
     */
    if (SESSION_JOIN_TYPES.has(row.type) && isSafeHttpUrl(row.link)) {
      return { label: 'Join the session', url: row.link };
    }
    /*
     * The button's words come from the TYPE, not the group.
     *
     * Five group labels meant "Open in Spectra LMS" on everything from a
     * new course to a revoked certificate — a button that names no
     * destination, which is the one people do not press. The catalogue
     * carries a per-type `cta` ("Start learning", "View my certificate")
     * so the button states what pressing it does.
     */
    return {
      label: typeDef(row.type)?.cta ?? 'Open in Spectra LMS',
      url: this.absoluteUrl(row.link),
    };
  }

  /**
   * The footer's manage/unsubscribe lines, and the `List-Unsubscribe`
   * headers that go with them.
   *
   * An `announcement` gets both the header pair and a visible unsubscribe
   * link; a `transactional` message gets neither, and offers "manage your
   * email settings" instead. That asymmetry is deliberate and is the whole
   * reason `policy` is a stored column rather than a boolean: telling
   * somebody they can unsubscribe from a password reset would be a control
   * that lies, and NOT telling an announcement's recipient is what gets a
   * sending domain reported.
   */
  private footerAndHeaders(row: OutboxRow): {
    footerExtraHtml: string;
    headers: Record<string, string>;
  } {
    const headers: Record<string, string> = {};
    const settingsUrl = `${this.origin}/settings/notifications`;
    const small = `font-family:${FONT_STACK};font-size:11px;line-height:1.55;color:${C.text3};`;

    if (isDirectEmailType(row.type)) {
      // A non-account direct type (the referral invite to a prospect) is not a
      // security message and the recipient has no account to manage, so neither
      // the "always sent" line nor a Manage-settings link fits. Say plainly why
      // they received it.
      if (DIRECT_EMAIL_TYPES[row.type].account === false) {
        const org = row.orgName ? escapeHtml(row.orgName) : 'An organisation';
        return {
          footerExtraHtml: `<p style="margin:0;${small}">${org} shared Spectra LMS by Edstellar with you. If this is not relevant, you can ignore this email.</p>`,
          headers,
        };
      }
      return {
        footerExtraHtml: `<p style="margin:0;${small}">This is a security message about your account, so it is always sent.</p>`,
        headers,
      };
    }

    const manage = `<a href="${escapeHtml(settingsUrl)}" style="color:${C.accent};text-decoration:underline;">Manage your email settings</a>`;

    if (row.policy !== 'announcement') {
      return {
        footerExtraHtml: `<p style="margin:0;${small}">${manage}</p>`,
        headers,
      };
    }

    const group = this.groupOf(row.type);
    const token = createUnsubscribeToken(this.secret, row.userId, group);
    const unsubUrl = `${this.origin}/api/email/unsubscribe?t=${encodeURIComponent(token)}`;

    // RFC 8058. The POST variant is what makes Gmail and Yahoo render their
    // own one-click control, which is the thing that keeps a reader from
    // reaching for the spam button instead.
    headers['List-Unsubscribe'] = `<${unsubUrl}>`;
    headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';

    return {
      footerExtraHtml:
        `<p style="margin:0;${small}">${manage} &nbsp;·&nbsp; ` +
        `<a href="${escapeHtml(unsubUrl)}" style="color:${C.accent};text-decoration:underline;">Unsubscribe from these emails</a></p>`,
      headers,
    };
  }
}

/**
 * The files frozen on the row (0078), read defensively like facts: jsonb
 * written at enqueue, and a malformed value must cost the attachment, never
 * the email. Capped at 256 KB per file, far above an .ics of a few KB.
 */
export function parseAttachments(value: unknown): MailAttachment[] {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter(
      (a): a is MailAttachment =>
        !!a &&
        typeof a.filename === 'string' && a.filename.length > 0 &&
        typeof a.contentType === 'string' &&
        typeof a.content === 'string' && a.content.length <= 256 * 1024,
    )
    .map((a) => ({ filename: a.filename, contentType: a.contentType, content: a.content }));
}
