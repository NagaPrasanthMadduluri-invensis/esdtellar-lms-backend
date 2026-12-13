export interface AppConfig {
  nodeEnv: 'development' | 'production' | 'test';
  port: number;
  /**
   * The CANONICAL public UI origin — the first entry of `CLIENT_ORIGIN`.
   *
   * This is what every absolute URL the server builds is built from: the
   * links in emails, above all, which cannot be recalled once sent. When
   * several origins are allowed it must be the one you want people to end
   * up on, not merely one that works.
   */
  clientOrigin: string;
  /**
   * EVERY origin CORS will accept, in order.
   *
   * `CLIENT_ORIGIN` takes a comma-separated list so a domain rename does
   * not have to be a hard cutover. During one, the old host still resolves
   * and people still have it bookmarked — and with a single allowed origin
   * every request from it fails CORS, including the login POST, so the app
   * is not "degraded" there, it is completely dead with no error a user can
   * act on.
   *
   * Exact strings only, never a wildcard or a suffix match: `credentials:
   * true` makes a wildcard illegal, and a suffix match would accept
   * `evil-edstellar.com`.
   */
  clientOrigins: string[];
  database: {
    url: string;
    ssl: boolean;
    sslRejectUnauthorized: boolean;
  };
  auth: {
    jwtSecret: string;
    tokenDays: number;
    cookieName: string;
    cookieDomain: string;
    /**
     * Key for encrypting TOTP secrets at rest (0058). Optional at boot — like
     * the R2 and email config, absence is a warn-and-degrade, not a crash: the
     * MFA enrolment routes refuse to operate without it, and nobody can enrol
     * until it is set, so login is unaffected. 32 bytes as hex/base64, or any
     * passphrase (folded to 32 bytes). Empty string means "not configured".
     */
    mfaEncryptionKey: string;
    /**
     * Whether two-step sign-in is ENFORCED for admins (2026-11-18). Default true.
     * Set `MFA_ENFORCE=false` ONLY to lift the mandatory admin enrolment gate for
     * local testing; production keeps it on. It does not disable MFA for accounts
     * that have already enrolled.
     */
    mfaEnforce: boolean;
    /**
     * Admin email addresses that skip two-step sign-in entirely (2026-11-24,
     * owner request: a shared demo account). Lower-cased. Every other admin
     * keeps the mandatory second factor. Remove an address to restore it; no
     * deploy is needed, only a restart (config is read once at boot).
     */
    mfaExemptEmails: string[];
  };
  storage: {
    /**
     * SCORM no longer appears here. Its files live in R2 only — the
     * local-disk driver and the `SCORM_STORAGE_DRIVER` / `SCORM_STORAGE_PATH`
     * variables were removed once every package was migrated (§10.31).
     * The R2 credentials under `media.r2` are what SCORM now needs.
     */
    /**
     * Root for files this process writes and serves itself, rather than
     * handing to R2 — currently course thumbnails. Local disk, like the
     * `local` SCORM driver above and with the same single-instance caveat.
     */
    uploadsPath: string;
  };
  reporting: {
    /**
     * Pins "today" for every report. Leave unset in production so monthly
     * figures track the real calendar; set it to a date inside the seeded
     * period to demo seed data.
     */
    referenceDate: string | null;
  };
  /**
   * Data-retention sweep (PDPA #7). OFF and DRY-RUN by default: it anonymises
   * PII of long-deactivated users, which is irreversible, so it does nothing
   * until an operator both enables it and turns off dry-run after reviewing the
   * dry-run counts in the worker log.
   */
  /**
   * Operational alerts to a Zoho Cliq channel (§10.50). Absent token = off,
   * with a log line; nothing else changes.
   */
  alerts: {
    cliqUrl: string;
    cliqToken: string;
    cliqBot: string;
  };
  retention: {
    enabled: boolean;
    dryRun: boolean;
    /** Days after deactivation before a user's PII is anonymised. */
    deactivatedUserDays: number;
    /**
     * Time limit per category, in days (privacy-pack document 03). Each is
     * enforced for everybody, active or not, by the same sweep and the same
     * two guards. Defaults are the schedule the owner approved 2026-11-18.
     */
    days: Record<string, number>;
  };
  /**
   * HR sync from the HRIS Hub (0092). The Hub's address is server config; the
   * key and the Hub company are per organization, stored encrypted in the
   * database. Empty `hubUrl` = the feature answers 503 "not configured".
   */
  hris: {
    hubUrl: string;
    /** AES key for the stored Hub keys. Falls back to MFA_ENCRYPTION_KEY. */
    encryptionKey: string;
  };
  /**
   * Direct HR system imports (0120). Keys are encrypted with
   * `hris.encryptionKey`. `testBaseUrl` replaces every provider's host and is
   * honoured ONLY when NODE_ENV is 'test' (the e2e fake HR systems).
   */
  hrIntegrations: {
    testBaseUrl: string;
  };
  xapi: {
    /** 'r2' keeps raw statements in Cloudflare R2; 'file' on local disk (tests). */
    storeDriver: 'r2' | 'file';
  };
  media: {
    /** Cloudflare R2, addressed through its S3-compatible API. */
    r2: {
      accountId: string;
      accessKeyId: string;
      secretAccessKey: string;
      bucket: string;
      endpoint: string;
    };
    /** Lifetime of a presigned playback URL. */
    videoUrlTtlSeconds: number;
    /** Lifetime of a presigned upload URL — the admin has this long to start. */
    uploadUrlTtlSeconds: number;
    videoMaxBytes: number;
    captionMaxBytes: number;
    /** Cap for an uploaded document — a slide deck, not a feature film. */
    documentMaxBytes: number;
  };
  /**
   * Transactional email.
   *
   * EVERY DEFAULT HERE IS THE SAFE ONE, which is the point: `enabled` is
   * false, the driver writes to a log rather than the internet, and the
   * rate limits are the SES *sandbox* figures. A deployment that forgets
   * these variables sends nothing; a deployment that sets half of them
   * sends slowly. Neither mails 500 learners by accident.
   *
   * Nothing here is added to `env.validation.ts`. Email degrades the way
   * R2 does (see `media/storage/r2-storage.service.ts`) — a warn at boot
   * naming what is missing, and a service that refuses to send. Making it
   * a boot requirement would make email a hard dependency of every
   * endpoint in the API.
   */
  email: {
    /** The off switch, and step one of any rollout. */
    enabled: boolean;
    /**
     * `log` prints, `file` writes .eml to disk, `ses` and `gmail` send.
     *
     * Two real drivers rather than one because they suit different
     * deployments, not because either is a fallback for the other: SES is
     * the high-volume path (50,000/day once out of the sandbox), Gmail
     * sends as an actual mailbox a human can also read and reply from, and
     * is capped far lower — see `gmail.dailyCeiling`.
     */
    driver: 'log' | 'file' | 'ses' | 'gmail';
    /**
     * The From address. Must be an SES-verified identity under `ses`, and
     * the authorised mailbox (or an alias it may send as) under `gmail`.
     */
    from: string;
    /**
     * Sends per second, and the hard stop per UTC day.
     *
     * Env vars rather than constants for one reason: they change when SES
     * grants production access (1/sec -> 14/sec, 200/day -> 50,000/day),
     * and being able to slow sending down during a problem without
     * stopping it entirely is worth not needing a deploy for.
     */
    ratePerSecond: number;
    maxPerDay: number;
    /**
     * When non-empty, any recipient NOT matching is written `suppressed`
     * instead of sent. An address or a `@domain` suffix, comma-separated.
     * This is what makes a production dry-run possible, and it is widened
     * over days — so it has to be changeable without a deploy.
     */
    allowlist: string[];
    ses: {
      region: string;
      /** Enables SES-side bounce and complaint suppression. */
      configurationSet: string;
    };
    /**
     * Gmail API, sending as a real mailbox.
     *
     * TWO WAYS TO AUTHENTICATE, and the choice is about who has to be
     * present:
     *
     *   - **refresh token** — works with an ordinary OAuth *web* client.
     *     A human consents once as the sending mailbox and the server
     *     trades the refresh token for an access token from then on. The
     *     catch worth knowing before choosing it: while the OAuth consent
     *     screen is in "Testing" publishing status Google expires refresh
     *     tokens after SEVEN DAYS, so mail stops dead a week after launch
     *     unless the app is published.
     *   - **service account + domain-wide delegation** — no human, no
     *     expiry. A Workspace super-admin authorises the service account's
     *     client id for the `gmail.send` scope, and the server impersonates
     *     `impersonate`. This is the right end state for an unattended
     *     sender.
     *
     * Whichever is configured, the driver ends up with an access token and
     * POSTs the same raw MIME to `users.messages.send`. No SDK: the token
     * exchange and the send are each one HTTPS call, and `googleapis` is a
     * very large dependency to add for two of them — the same reasoning
     * that put SESv2 over HTTPS rather than SMTP.
     */
    gmail: {
      clientId: string;
      clientSecret: string;
      refreshToken: string;
      /** Service-account JSON key, as a path or the raw JSON. */
      serviceAccountKey: string;
      /** The mailbox a service account sends as. */
      impersonate: string;
      /**
       * What Google will actually accept in a day, for the verifier to
       * compare `maxPerDay` against. Workspace is ~2,000 recipients/day;
       * a consumer gmail.com account is 500. Not enforced here — the
       * outbox already has `maxPerDay` — it exists so a misconfiguration
       * is reported before a fan-out discovers it.
       */
      dailyCeiling: number;
    };
  };
  /**
   * AI Insights (spec ai-insights.md). OFF by default and warn-and-degrade like
   * email/R2: with `enabled` false or no `apiKey`, the client makes no external
   * call and returns null, so nothing reaches OpenRouter and nothing is spent
   * until an operator deliberately turns it on. The model is configurable; the
   * default is DeepSeek V4 Pro. `appTitle` is the product name sent to OpenRouter
   * for its dashboard attribution — never anything learner-identifying.
   */
  ai: {
    enabled: boolean;
    apiKey: string;
    model: string;
    /** The model for the deep Learning report (writer + editor passes). */
    reportModel: string;
    /** The model for HR import matching suggestions (AI_HR_MODEL). */
    hrModel: string;
    /** AI tutor (v2 docs/ai-tutor/07-model-selection.md). */
    tutorModel: string;
    tutorFallbackModel: string;
    visionModel: string;
    /**
     * The admin AI learning assistant (v2 docs/ai-tutor/06, A-D5): the tutor's
     * chat model for both the plan and the write call, the same fallback.
     */
    assistantModel: string;
    assistantFallbackModel: string;
    assistant: {
      /** Questions per admin per India day (A12), durable in ai_assistant_usage. */
      dailyMessages: number;
      /** max_tokens for the plan call and the write call (fallback model gets its own). */
      planMaxOutputTokens: number;
      writeMaxOutputTokens: number;
      fallbackMaxOutputTokens: number;
      /** Per model call (A12: 45 s). */
      timeoutMs: number;
      /** Tool results sent to the write call are trimmed to about this many tokens (A12: 8k). */
      maxInputTokens: number;
    };
    tutor: {
      dailyMessages: number;
      orgMonthlyTokens: number;
      maxOutputTokens: number;
      fallbackMaxOutputTokens: number;
      timeoutMs: number;
    };
    baseUrl: string;
    timeoutMs: number;
    maxOutputTokens: number;
    appTitle: string;
    /**
     * The AI tutor's embedding model (AI_EMBEDDING_MODEL) and its vector size
     * (AI_EMBEDDING_DIMS, sent as `dimensions`). The size must match the
     * `ai_content_chunks.embedding` column (migration 0125). Without the column
     * (no pgvector) or with no model, the tutor indexes for keyword search only.
     */
    embeddingModel: string;
    embeddingDims: number;
    /** Tutor ingestion limits (v2 docs/ai-tutor/02 §10). */
    tutorMaxPdfPages: number;
    tutorMaxChunksPerAsset: number;
    /**
     * Reading videos and audio without captions (speech + screen), see
     * docs-notes/INGEST-NOTES.md "Videos without captions".
     */
    tutorVideo: {
      /** Off unless TUTOR_VIDEO_ENABLED=true: caption-free videos stay 'unsupported' (no spend) until the owner turns it on. */
      enabled: boolean;
      /** The ffmpeg binary (FFMPEG_PATH); the Docker image ships one at /usr/local/bin/ffmpeg. */
      ffmpegPath: string;
      transcribeModel: string;
      transcribeFallbackModel: string;
      /** The one host the fallback model is pinned to (it drops words elsewhere). */
      transcribeFallbackProvider: string;
      /** Longest stretch read per video; beyond → 'partial' "Read the first 3 hours." */
      maxSeconds: number;
      /** Per-org monthly spend on video reading, US$ (ai_usage_ledger feature tutor_ingest_video). */
      orgMonthlyUsd: number;
      /** Audio part length and overlap sent to transcription. Not env: tuning, measured. */
      partSeconds: number;
      overlapSeconds: number;
      /** Presigned GET lifetime for ffmpeg's one read of the file. */
      urlTtlSeconds: number;
      /** ffmpeg decode threads on the shared host. */
      threads: number;
    };
    /**
     * Reading pictures (image lessons and files, pictures in articles, scanned
     * and chart pages of PDFs, picture-only SCORM slides) with AI_VISION_MODEL,
     * and narration audio inside SCORM packages with the speech models above.
     * See docs-notes/INGEST-NOTES.md "Pictures, scans and narration".
     */
    tutorVision: {
      /** Off unless TUTOR_VISION_ENABLED=true: pictures stay unread (no spend) until the owner turns it on. */
      enabled: boolean;
      /** Pictures (or rendered PDF pages) sent to the vision model per asset; beyond → 'partial'. */
      maxItemsPerAsset: number;
      /** Largest picture file read, bytes; a bigger one is left unread. */
      maxImageBytes: number;
      /** Most pixels (width × height) in a picture read; a bigger one is left unread. */
      maxImagePixels: number;
      /** Narration audio files transcribed per package; beyond → 'partial'. */
      maxNarrationFiles: number;
      /** Longest stretch of one narration file transcribed, seconds. */
      maxNarrationSeconds: number;
      /** Largest narration file read, bytes. */
      maxNarrationBytes: number;
      /** Wall-clock budget for model calls in one ingest job; the rest continues in the next job. Not env. */
      jobSeconds: number;
    };
  };
}

/**
 * Email settings that are NOT environment variables, and the reason.
 *
 * These were env vars in the first cut of 0037 and it was too many knobs.
 * The test each one failed: would this ever legitimately differ between
 * this machine and production, or change without a code change? For all
 * five the answer is no — they are product decisions or internal tuning,
 * and a variable nobody ever sets is just more surface to get wrong.
 *
 * `EMAIL_FROM_NAME` in particular was a mistake worth naming: §10.2.1 says
 * the product name lives in ONE constant, and making it configurable here
 * created a second place a rename could be missed.
 */
export const EMAIL_CONSTANTS = {
  /** Where the `file` driver writes. Dev-only; gitignored. */
  outboxPath: './storage/outbox',
  /** How long a password-reset link is good for. A product decision. */
  passwordResetTtlMinutes: 60,
  /** Rows claimed per drain tick. Internal tuning. */
  batchSize: 25,
  /**
   * Above this a fan-out is SKIPPED entirely rather than truncated, and
   * logged at error. Telling some learners and not others, with no way to
   * know which, is the worse failure.
   */
  maxRecipientsPerNotify: 200,
} as const;

/** A positive whole number from the environment, else the fallback ('TBD' → fallback). */
function positiveIntOr(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/**
 * Splits `CLIENT_ORIGIN` into the list CORS accepts.
 *
 * A single value behaves exactly as it always did, so nothing has to change
 * in a deployment that is not mid-rename. Trailing slashes are stripped
 * because an `Origin` header never carries one, and a configured
 * `https://app.example.com/` would silently match nothing.
 */
function clientOrigins(): string[] {
  const configured = (process.env.CLIENT_ORIGIN ?? 'http://localhost:3000')
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return configured.length > 0 ? configured : ['http://localhost:3000'];
}

export default (): AppConfig => ({
  nodeEnv: (process.env.NODE_ENV as AppConfig['nodeEnv']) ?? 'development',
  port: Number(process.env.PORT ?? 3001),
  clientOrigin: clientOrigins()[0],
  clientOrigins: clientOrigins(),
  database: {
    url: process.env.DATABASE_URL ?? '',
    ssl: process.env.DATABASE_SSL === 'true',
    sslRejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false',
  },
  auth: {
    jwtSecret: process.env.JWT_SECRET ?? '',
    tokenDays: Number(process.env.AUTH_TOKEN_DAYS ?? 7),
    cookieName: process.env.AUTH_COOKIE_NAME ?? 'lms_token',
    cookieDomain: process.env.COOKIE_DOMAIN ?? 'localhost',
    mfaEncryptionKey: process.env.MFA_ENCRYPTION_KEY ?? '',
    // Default ON; only `MFA_ENFORCE=false` lifts the mandatory admin gate (testing).
    mfaEnforce: process.env.MFA_ENFORCE !== 'false',
    // Comma-separated; empty (the default) exempts nobody.
    mfaExemptEmails: (process.env.MFA_EXEMPT_EMAILS ?? '')
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  },
  storage: {
    uploadsPath: process.env.UPLOAD_STORAGE_PATH ?? './storage/uploads',
  },
  reporting: {
    referenceDate: process.env.REPORTING_REFERENCE_DATE || null,
  },
  alerts: {
    cliqUrl: process.env.CLIQ_CHANNEL_URL ?? '',
    cliqToken: process.env.CLIQ_WEBHOOK_TOKEN ?? '',
    cliqBot: process.env.CLIQ_BOT_NAME ?? '',
  },
  retention: {
    // Both guards must be flipped deliberately: enabled on, dry-run off.
    enabled: process.env.RETENTION_ENABLED === 'true',
    dryRun: process.env.RETENTION_DRY_RUN !== 'false',
    deactivatedUserDays: Number(process.env.RETENTION_DEACTIVATED_USER_DAYS ?? 365),
    days: {
      audit_log: Number(process.env.RETENTION_AUDIT_LOG_DAYS ?? 365),
      activity_log: Number(process.env.RETENTION_ACTIVITY_LOG_DAYS ?? 365),
      scorm_datamodel_log: Number(process.env.RETENTION_SCORM_LOG_DAYS ?? 365),
      // Raw xAPI statements (0090). The progress they produced stays.
      xapi_statements: Number(process.env.RETENTION_XAPI_STATEMENT_DAYS ?? 365),
      notifications_read: Number(process.env.RETENTION_READ_NOTIFICATION_DAYS ?? 180),
      notifications_unread: Number(process.env.RETENTION_UNREAD_NOTIFICATION_DAYS ?? 365),
      failed_emails: Number(process.env.RETENTION_FAILED_EMAIL_DAYS ?? 180),
      closed_data_requests: Number(process.env.RETENTION_DATA_REQUEST_DAYS ?? 1095),
      reset_tokens: Number(process.env.RETENTION_RESET_TOKEN_DAYS ?? 30),
      removed_community_posts: Number(process.env.RETENTION_REMOVED_COMMUNITY_DAYS ?? 30),
      removed_community_replies: Number(process.env.RETENTION_REMOVED_COMMUNITY_DAYS ?? 30),
      stale_referrals: Number(process.env.RETENTION_REFERRAL_DAYS ?? 365),
      ai_tutor_conversations: Number(process.env.TUTOR_RETENTION_DAYS ?? 30),
      ai_assistant_conversations: Number(process.env.ASSISTANT_RETENTION_DAYS ?? 30),
      certificate_files: Number(process.env.RETENTION_CERTIFICATE_FILE_DAYS ?? 365),
    },
  },
  // xAPI receive (0090): where raw statements are kept. 'r2' (default) or
  // 'file' (under UPLOAD_STORAGE_PATH, for tests and machines without R2).
  hris: {
    hubUrl: (process.env.HRIS_HUB_URL ?? '').trim().replace(/\/+$/, ''),
    encryptionKey: process.env.HRIS_ENCRYPTION_KEY || process.env.MFA_ENCRYPTION_KEY || '',
  },
  hrIntegrations: {
    testBaseUrl:
      process.env.NODE_ENV === 'test' ? (process.env.HR_TEST_BASE_URL ?? '').trim().replace(/\/+$/, '') : '',
  },
  xapi: {
    storeDriver: process.env.XAPI_STORE_DRIVER === 'file' ? 'file' : 'r2',
  },
  media: {
    r2: {
      accountId: process.env.R2_ACCOUNT_ID ?? '',
      accessKeyId: process.env.R2_ACCESS_KEY_ID ?? '',
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY ?? '',
      bucket: process.env.R2_BUCKET ?? '',
      // R2_ENDPOINT is the account-level S3 endpoint, WITHOUT the bucket path —
      // the SDK appends the bucket itself. S3_API_ENDPOINT in the Cloudflare
      // dashboard includes the bucket and would produce `/bucket/bucket/key`,
      // so it is deliberately not read here.
      endpoint:
        process.env.R2_ENDPOINT ??
        (process.env.R2_ACCOUNT_ID
          ? `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`
          : ''),
    },
    videoUrlTtlSeconds: Number(process.env.VIDEO_URL_TTL_SECONDS ?? 900),
    uploadUrlTtlSeconds: Number(process.env.UPLOAD_URL_TTL_SECONDS ?? 3600),
    videoMaxBytes: Number(process.env.VIDEO_MAX_BYTES ?? 2 * 1024 * 1024 * 1024),
    captionMaxBytes: Number(process.env.CAPTION_MAX_BYTES ?? 2 * 1024 * 1024),
    documentMaxBytes: Number(
      process.env.DOCUMENT_MAX_BYTES ?? 100 * 1024 * 1024,
    ),
  },
  email: {
    enabled: process.env.EMAIL_ENABLED === 'true',
    // Defaults to `log` rather than `ses`: a deployment that enables email
    // and forgets the driver writes to a log, which is recoverable. The
    // opposite mistake is not.
    driver:
      (process.env.EMAIL_DRIVER as 'log' | 'file' | 'ses' | 'gmail') ?? 'log',
    from: process.env.EMAIL_FROM ?? '',
    // The defaults are the SES SANDBOX figures, so a half-configured
    // production sends slowly rather than catastrophically.
    ratePerSecond: Number(process.env.EMAIL_RATE_PER_SECOND ?? 1),
    maxPerDay: Number(process.env.EMAIL_MAX_PER_DAY ?? 200),
    allowlist: (process.env.EMAIL_ALLOWLIST ?? '')
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
    ses: {
      region: process.env.SES_REGION ?? 'ap-south-1',
      configurationSet: process.env.SES_CONFIGURATION_SET ?? '',
      // No credential keys here. The AWS SDK's own provider chain already
      // reads AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY, then the shared
      // config, then the EC2 instance role. Bespoke SES_* names added
      // nothing and invited somebody to put a key on disk that the
      // instance role made unnecessary.
    },
    gmail: {
      clientId: process.env.GMAIL_CLIENT_ID ?? '',
      clientSecret: process.env.GMAIL_CLIENT_SECRET ?? '',
      refreshToken: process.env.GMAIL_REFRESH_TOKEN ?? '',
      serviceAccountKey: process.env.GMAIL_SERVICE_ACCOUNT_KEY ?? '',
      impersonate: process.env.GMAIL_IMPERSONATE ?? '',
      // Workspace's external-recipient ceiling. A consumer gmail.com
      // account is 500; set the var if this ever sends from one.
      dailyCeiling: Number(process.env.GMAIL_DAILY_CEILING ?? 2000),
    },
  },
  ai: {
    // OFF by default — enabling it is a deliberate, cost-bearing act.
    enabled: process.env.AI_ENABLED === 'true',
    apiKey: process.env.OPENROUTER_API_KEY ?? '',
    model: process.env.AI_MODEL ?? 'deepseek/deepseek-v4-pro',
    // The learner's deep Learning report uses Google's flagship reasoning
    // model (owner, 2026-12-01: "use the good reasoning and evaluator of
    // Gemini"). ZDR-eligible on OpenRouter; check /api/v1/endpoints/zdr before
    // changing it. Falls back to AI_MODEL when a call fails.
    reportModel: process.env.AI_REPORT_MODEL ?? 'google/gemini-4-argon',
    // HR import matching suggestions (v2 §10.84, owner 2026-12-11: "use
    // openrouter middle range model"). Mid-priced, ZDR-eligible, structured
    // output; checked against /api/v1/endpoints/zdr on 2026-12-11.
    hrModel: process.env.AI_HR_MODEL ?? 'google/gemini-3.5-flash',
    baseUrl: (process.env.AI_BASE_URL ?? 'https://openrouter.ai/api/v1').replace(
      /\/+$/,
      '',
    ),
    timeoutMs: Number(process.env.AI_TIMEOUT_MS ?? 45000),
    // The default model (DeepSeek V4 Pro) REASONS before it answers, and those
    // reasoning tokens count toward the budget — a small cap can be spent
    // entirely on thinking, leaving empty content. 3000 comfortably covers
    // reasoning plus a structured recommendation; raise it for longer outputs.
    maxOutputTokens: Number(process.env.AI_MAX_OUTPUT_TOKENS ?? 3000),
    appTitle: process.env.AI_APP_TITLE ?? 'Spectra LMS',
    // AI tutor models, chosen by a scenario benchmark on 2026-12-12 (v2
    // docs/ai-tutor/07-model-selection.md): ZDR-eligible, no long reasoning,
    // no hint-only leaks. Changing one means re-running that benchmark; the
    // client sends no temperature and a per-vendor "reasoning off" setting.
    tutorModel: process.env.AI_TUTOR_MODEL ?? 'openai/gpt-6-luna',
    tutorFallbackModel: process.env.AI_TUTOR_FALLBACK_MODEL ?? 'anthropic/claude-haiku-5.5',
    visionModel: process.env.AI_VISION_MODEL ?? 'google/gemini-3.8-flash',
    // The 0125 `embedding vector(1536)` column matches these dimensions.
    // Sent with `dimensions`; an empty model means keyword search only.
    embeddingModel: (process.env.AI_EMBEDDING_MODEL ?? 'google/gemini-embedding-001').trim(),
    embeddingDims: positiveIntOr(process.env.AI_EMBEDDING_DIMS, 1536),
    tutorMaxPdfPages: positiveIntOr(process.env.TUTOR_MAX_PDF_PAGES, 300),
    tutorMaxChunksPerAsset: positiveIntOr(process.env.TUTOR_MAX_CHUNKS_PER_ASSET, 2000),
    // Caption-free video reading (video research 2026-12-12): ElevenLabs
    // Scribe for speech (Latin script kept inside Hindi speech), Qwen3-ASR
    // pinned to DeepInfra as the fallback; frames go to AI_VISION_MODEL.
    tutorVideo: {
      enabled: process.env.TUTOR_VIDEO_ENABLED === 'true',
      ffmpegPath: (process.env.FFMPEG_PATH ?? '').trim() || 'ffmpeg',
      transcribeModel: process.env.AI_TRANSCRIBE_MODEL ?? 'elevenlabs/scribe-v2',
      transcribeFallbackModel: process.env.AI_TRANSCRIBE_FALLBACK_MODEL ?? 'qwen/qwen3-asr-1.7b',
      transcribeFallbackProvider: 'deepinfra',
      maxSeconds: positiveIntOr(process.env.TUTOR_VIDEO_MAX_SECONDS, 3 * 3600),
      orgMonthlyUsd: positiveIntOr(process.env.TUTOR_VIDEO_ORG_MONTHLY_USD, 25),
      partSeconds: 600,
      overlapSeconds: 15,
      urlTtlSeconds: 3 * 3600,
      threads: 2,
    },
    // Pictures, scanned PDF pages and SCORM narration (v2 docs/ai-tutor/02 §5,
    // §7, 08 steps 6-7). Charged against the same per-org monthly allowance as
    // videos (TUTOR_VIDEO_ORG_MONTHLY_USD).
    tutorVision: {
      enabled: process.env.TUTOR_VISION_ENABLED === 'true',
      maxItemsPerAsset: positiveIntOr(process.env.TUTOR_MAX_VISION_ITEMS, 60),
      maxImageBytes: positiveIntOr(process.env.TUTOR_VISION_MAX_IMAGE_BYTES, 8 * 1024 * 1024),
      maxImagePixels: positiveIntOr(process.env.TUTOR_VISION_MAX_PIXELS, 40_000_000),
      maxNarrationFiles: positiveIntOr(process.env.TUTOR_MAX_NARRATION_FILES, 200),
      maxNarrationSeconds: positiveIntOr(process.env.TUTOR_NARRATION_MAX_SECONDS, 900),
      maxNarrationBytes: positiveIntOr(process.env.TUTOR_NARRATION_MAX_BYTES, 25 * 1024 * 1024),
      jobSeconds: 8 * 60,
    },
    // Admin assistant (v2 docs/ai-tutor/06 A-D5, 07): the tutor's benchmarked
    // models for both calls unless set on their own.
    assistantModel: process.env.AI_ASSISTANT_MODEL ?? process.env.AI_TUTOR_MODEL ?? 'openai/gpt-6-luna',
    assistantFallbackModel:
      process.env.AI_ASSISTANT_FALLBACK_MODEL ?? process.env.AI_TUTOR_FALLBACK_MODEL ?? 'anthropic/claude-haiku-5.5',
    assistant: {
      dailyMessages: positiveIntOr(process.env.ASSISTANT_DAILY_MESSAGES, 30),
      planMaxOutputTokens: positiveIntOr(process.env.ASSISTANT_PLAN_MAX_OUTPUT_TOKENS, 800),
      writeMaxOutputTokens: positiveIntOr(process.env.ASSISTANT_WRITE_MAX_OUTPUT_TOKENS, 1600),
      // Haiku is wordier (doc 07): a larger cap so its JSON is not cut off.
      fallbackMaxOutputTokens: positiveIntOr(process.env.ASSISTANT_FALLBACK_MAX_OUTPUT_TOKENS, 2400),
      timeoutMs: positiveIntOr(process.env.ASSISTANT_TIMEOUT_MS, 45000),
      maxInputTokens: positiveIntOr(process.env.ASSISTANT_MAX_INPUT_TOKENS, 8000),
    },
    tutor: {
      dailyMessages: Number(process.env.TUTOR_DAILY_MESSAGES ?? 40),
      // 0 = no organization-wide monthly cap.
      orgMonthlyTokens: Number(process.env.TUTOR_ORG_MONTHLY_TOKENS ?? 0),
      maxOutputTokens: Number(process.env.TUTOR_MAX_OUTPUT_TOKENS ?? 900),
      // Haiku is wordier: at 900 its JSON was cut off on "explain in detail".
      fallbackMaxOutputTokens: Number(process.env.TUTOR_FALLBACK_MAX_OUTPUT_TOKENS ?? 1500),
      timeoutMs: Number(process.env.TUTOR_TIMEOUT_MS ?? 30000),
    },
  },
});
