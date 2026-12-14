import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { approxTokens, citationLabel } from '@/common/tutor-content';
import type { AppConfig } from '@/config/configuration';
import type { OrgScope } from '@/database/org-scope';
import { PublicIdService } from '@/database/public-id.service';
import { AiClientService } from '@/modules/ai/ai-client.service';
import { fenceSystemPrompt } from '@/modules/ai/ai-tenant';
import { AiUsageRepository } from '@/modules/ai/ai-usage.repository';
import { LearnerService } from '@/modules/learner/learner.service';
import { localDay } from '@/tz';

import { redactPii } from './pii-redact';
import { readBy, type ReadBy } from './readiness/readiness-summary';
import { cleanFollowups, groundAnswer, type RetrievedForCitation, type TutorCitation } from './tutor-grounding';
import {
  FALLBACK_NO_CONTENT,
  FALLBACK_NOT_COVERED,
  TUTOR_ANSWER_SCHEMA,
  TUTOR_PROMPT_VERSION,
  tutorSystemPrompt,
  tutorUserMessage,
  type PromptOverview,
  type TutorMode,
} from './tutor.prompt';
import {
  classifyBroadQuestion,
  perChunkTokens,
  sampleAcrossLessons,
  sampleEvenly,
  trimToTokens,
  widerQueryTerms,
  type BroadQuestion,
  type ChunkMeta,
} from './tutor-overview';
import { classifySmallTalk, smallTalkFollowups, smallTalkReply, type SmallTalkKind } from './tutor-small-talk';
import { TutorRepository, type ChunkHit, type TutorPosition } from './tutor.repository';

/** Optional semantic search: the ingest module provides it; keyword search works without it. */
export const TUTOR_EMBEDDER = Symbol('TUTOR_EMBEDDER');
export interface TutorEmbedder {
  embed(texts: string[], usage: { organizationId: number; userId?: number | null; feature: string }): Promise<number[][] | null>;
}

export interface PreviewInput {
  lessonId: string;
  activeLocator: AskInput['activeLocator'];
  selectedText: string | null;
  pageContext: 'learning' | 'graded_assessment';
  message: string;
  /** The admin's earlier turns on this preview page; nothing is stored server-side. */
  history: { role: 'learner' | 'tutor'; text: string }[] | null;
}

/** What the learner's tutor can read in this lesson (status answer). */
export interface CanRead {
  label: string;
  content_type: string;
  status: 'ready' | 'partial';
  status_reason: string | null;
  read_by: ReadBy | null;
}

export interface AskInput {
  lessonId: string;
  courseId: string;
  activeLocator?: { timestamp?: number; page?: number; section_id?: string; scorm_slide?: string; sco_id?: string } | null;
  selectedText?: string | null;
  pageContext: 'learning' | 'graded_assessment';
  assessmentId?: string | null;
  conversationId?: string | null;
  message: string;
}

const MAX_CHUNKS = 8;
const MAX_CONTEXT_TOKENS = 6000;
/** Broad questions: more, shorter excerpts in the same token budget (each trimmed to fit). */
const MAX_LESSON_OVERVIEW_CHUNKS = 10;
const MAX_COURSE_OVERVIEW_CHUNKS = 16;
const HISTORY_TURNS = 6;

/** A tutor refusal the v2 panel recognises by `code` (doc 03 §3). */
function tutorError(status: number, code: string, message: string, extra: Record<string, unknown> = {}) {
  return new HttpException({ statusCode: status, code, message, ...extra }, status);
}

/** Reciprocal-rank fusion of keyword and vector hits (k = 60). */
export function fuseHits(lists: ChunkHit[][], limit: number): ChunkHit[] {
  const score = new Map<number, { hit: ChunkHit; s: number }>();
  for (const list of lists) {
    list.forEach((hit, rank) => {
      const prev = score.get(hit.id);
      const add = 1 / (60 + rank + 1);
      score.set(hit.id, { hit: prev?.hit ?? hit, s: (prev?.s ?? 0) + add });
    });
  }
  return [...score.values()].sort((a, b) => b.s - a.s || a.hit.id - b.hit.id).slice(0, limit).map((x) => x.hit);
}

/** Next India midnight as an ISO instant, for "try again after". */
export function nextIndiaMidnight(now = new Date()): string {
  const start = new Date(`${localDay(now)}T00:00:00+05:30`).getTime();
  return new Date(start + 86_400_000).toISOString();
}

@Injectable()
export class TutorService {
  private readonly logger = new Logger('Tutor');

  constructor(
    private readonly repository: TutorRepository,
    private readonly learner: LearnerService,
    private readonly ai: AiClientService,
    private readonly usageLedger: AiUsageRepository,
    private readonly publicId: PublicIdService,
    private readonly config: ConfigService,
    @Optional() @Inject(TUTOR_EMBEDDER) private readonly embedder?: TutorEmbedder,
  ) {}

  private get cfg(): AppConfig['ai'] {
    return this.config.getOrThrow<AppConfig['ai']>('ai');
  }

  /** Server AI on + this org switched the tutor on. */
  private async assertEnabled(scope: OrgScope): Promise<void> {
    if (!this.ai.isEnabled() || !(await this.repository.orgTutorEnabled(scope.organizationId))) {
      throw tutorError(HttpStatus.FORBIDDEN, 'TUTOR_DISABLED', "Your organisation hasn't turned on the tutor.");
    }
  }

  private async resolveLesson(lessonIdParam: string): Promise<number> {
    return this.publicId.resolveIdOrThrow('lessons', lessonIdParam);
  }

  /**
   * Who can read the learner's tutor chats, and how long they are kept, from
   * what the server actually does (learner audit 2026-12-14):
   *
   *   retention_days  the nightly retention sweep deletes a conversation this
   *                   many days after its last message (TUTOR_RETENTION_DAYS,
   *                   default 30). Null when the sweep is not applying
   *                   deletions (RETENTION_ENABLED off or dry-run), because
   *                   then nothing is deleted automatically and saying "30
   *                   days" would be untrue.
   *   admins_can_read false: no admin, trainer or manager route returns
   *                   conversation text (only the learner's own tutor routes
   *                   and their own My data export read ai_tutor_messages).
   *   learner_can_delete true: DELETE /learner/ai/tutor/conversations/:id.
   */
  privacyFacts() {
    const retention = this.config.get<{ enabled?: boolean; dryRun?: boolean; days?: Record<string, number> }>('retention') ?? {};
    const days = Number(retention.days?.ai_tutor_conversations ?? 30);
    const applying = retention.enabled === true && retention.dryRun === false;
    return {
      retention_days: applying && Number.isFinite(days) && days > 0 ? days : null,
      admins_can_read: false,
      learner_can_delete: true,
    };
  }

  /** GET status: is the tutor here, in which mode, what can it read. Never calls a model. */
  async status(scope: OrgScope, userId: number, lessonIdParam: string, impersonating: boolean) {
    const result = await this.statusCore(scope, userId, lessonIdParam, impersonating);
    return { ...result, privacy: this.privacyFacts() };
  }

  private async statusCore(scope: OrgScope, userId: number, lessonIdParam: string, impersonating: boolean) {
    const base = { available: false, mode: 'unavailable' as const, can_read: [] as CanRead[], messages_left_today: 0 };
    if (impersonating) return { ...base, reason_code: 'TUTOR_DISABLED' };
    if (!this.ai.isEnabled() || !(await this.repository.orgTutorEnabled(scope.organizationId))) {
      return { ...base, reason_code: 'TUTOR_DISABLED' };
    }
    const lessonId = await this.resolveLesson(lessonIdParam);
    let access;
    try {
      access = await this.learner.lessonAccess(scope, userId, lessonId);
    } catch (error) {
      if (error instanceof NotFoundException || error instanceof ForbiddenException) {
        return { ...base, reason_code: 'TUTOR_LOCKED' };
      }
      throw error;
    }
    const sources = await this.repository.lessonIndexState(access.courseId, lessonId);
    const readable = sources.filter((s) => (s.status === 'ready' || s.status === 'partial') && s.chunk_count > 0);
    const pending = sources.some((s) => s.status === 'queued' || s.status === 'running');
    const left = Math.max(0, this.cfg.tutor.dailyMessages - (await this.repository.messagesToday(userId, localDay())));
    const can_read: CanRead[] = readable.map((s) => ({
      content_type: s.content_type,
      label: sourceLabel(s.asset_ref, s.content_type),
      status: s.status as 'ready' | 'partial',
      status_reason: s.status_reason,
      read_by: readBy({ assetRef: s.asset_ref, contentType: s.content_type, chunkCount: s.chunk_count, readFacts: s.read_facts }),
    }));
    if (!readable.length) {
      if (pending) {
        // Still reading: say what is happening ("Reading the video's speech and screen…").
        const running = sources.find((s) => s.status === 'running' && s.status_reason) ?? sources.find((s) => s.status === 'queued' && s.status_reason);
        return { ...base, reason_code: 'TUTOR_NOT_READY', status_reason: running?.status_reason ?? null, messages_left_today: left };
      }
      return { ...base, reason_code: 'TUTOR_NO_CONTENT', messages_left_today: left };
    }
    return { available: true, mode: 'tutor' as TutorMode, can_read, messages_left_today: left };
  }

  /** POST messages: one tutor turn (doc 03 §2–3, doc 04). */
  async ask(scope: OrgScope, userId: number, input: AskInput, impersonating: boolean) {
    if (impersonating) {
      throw tutorError(HttpStatus.FORBIDDEN, 'TUTOR_DISABLED', 'The tutor is not available during a support session.');
    }
    await this.assertEnabled(scope);

    const lessonId = await this.resolveLesson(input.lessonId);
    // THE access rule (doc 01 §3): 404/403 exactly as the lesson read.
    const access = await this.learner.lessonAccess(scope, userId, lessonId);
    const courseId = await this.publicId.resolveIdOrThrow('courses', input.courseId);
    if (courseId !== access.courseId) throw new BadRequestException('The lesson is not in that course.');

    let conversationId: string | null = null;
    if (input.conversationId) {
      const conv = await this.repository.findConversation(scope, userId, input.conversationId);
      if (!conv) throw new NotFoundException('Conversation not found');
      if (conv.course_id !== courseId) throw new BadRequestException('That conversation belongs to another course.');
      conversationId = conv.id;
    }

    const day = localDay();
    const cap = this.cfg.tutor.dailyMessages;

    // "hi", "thanks", "what can you do": a fixed reply, no retrieval, no model,
    // no allowance used (still stored, so the conversation reads in order).
    const smallTalk = input.selectedText ? null : classifySmallTalk(input.message);
    if (smallTalk) {
      const names = await this.repository.namesToRedact(scope, userId);
      const question = redactPii(input.message.trim(), names);
      conversationId ??= await this.repository.createConversation(scope, userId, courseId, lessonId);
      const reply = await this.smallTalkTurn(scope, courseId, lessonId, String(access.lesson.title ?? ''), smallTalk);
      const mode: TutorMode = input.pageContext === 'graded_assessment' ? 'hint_only' : 'tutor';
      await this.repository.addMessage(scope, userId, conversationId, { role: 'learner', body: question, lessonId, mode });
      const saved = await this.repository.addMessage(scope, userId, conversationId, {
        role: 'tutor', body: reply.body, lessonId, mode, grounded: true, citations: [], followups: reply.followups,
        promptVersion: TUTOR_PROMPT_VERSION,
      });
      const used = await this.repository.messagesToday(userId, day);
      return {
        conversation_id: conversationId, message_id: saved.id, mode, answer_markdown: reply.body, grounded: true,
        citations: [], suggested_followups: reply.followups, usage: { messages_left_today: Math.max(0, cap - used) },
      };
    }

    // Limits (doc 04 §8): the durable daily cap, then the org's monthly budget.
    if (!(await this.repository.takeMessage(scope, userId, day, cap))) {
      throw tutorError(HttpStatus.TOO_MANY_REQUESTS, 'TUTOR_LIMIT_REACHED',
        `You've asked ${cap} questions today. You can ask more tomorrow.`, { resets_at: nextIndiaMidnight() });
    }
    const monthly = this.cfg.tutor.orgMonthlyTokens;
    if (monthly > 0) {
      const since = `${day.slice(0, 7)}-01T00:00:00+05:30`;
      if ((await this.usageLedger.tokensSince(scope.organizationId, 'tutor', since)) >= monthly) {
        await this.repository.refundMessage(userId, day);
        throw tutorError(HttpStatus.TOO_MANY_REQUESTS, 'TUTOR_LIMIT_REACHED',
          "Your organisation has used this month's tutor allowance.", { scope: 'organization' });
      }
    }

    // Integrity lock (doc 04 §4): the client can only make the mode stricter.
    let mode: TutorMode = 'tutor';
    if (input.pageContext === 'graded_assessment') mode = 'hint_only';
    if (input.assessmentId) {
      const assessmentId = await this.publicId.resolveIdOrThrow('assessments', input.assessmentId);
      if (await this.repository.assessmentOpenAndUnpassed(scope, userId, courseId, assessmentId)) mode = 'hint_only';
    }

    // Privacy (doc 04 §7): redact before anything is stored or sent.
    const names = await this.repository.namesToRedact(scope, userId);
    const question = redactPii(input.message.trim(), names);
    const selection = input.selectedText ? redactPii(input.selectedText.trim(), names) : null;

    const history = conversationId ? await this.repository.recentTurns(conversationId, HISTORY_TURNS) : [];
    conversationId ??= await this.repository.createConversation(scope, userId, courseId, lessonId);

    const turn = await this.answerTurn({
      scope, userId, courseId, lessonId, lessonIds: access.unlockedLessonIds,
      completedLessonIds: access.all.filter((l) => l.progress_status === 'completed').map((l) => Number(l.id)),
      courseTitle: String(access.lesson.course_name ?? ''), lessonTitle: String(access.lesson.title ?? ''),
      question, selection, activeLocator: input.activeLocator, mode,
      history: history.map((t) => ({ role: t.role, text: t.body })), feature: 'tutor',
    });
    if (!turn) {
      await this.repository.refundMessage(userId, day);
      this.logger.warn(`tutor model gave no answer org=${scope.organizationId}`);
      throw new ServiceUnavailableException({ code: 'TUTOR_UPSTREAM', message: "The tutor didn't answer. Try again in a minute." });
    }

    await this.repository.addMessage(scope, userId, conversationId, { role: 'learner', body: question, lessonId, mode });
    const saved = await this.repository.addMessage(scope, userId, conversationId, {
      role: 'tutor', body: turn.body, lessonId, mode, grounded: turn.grounded, citations: turn.citations,
      followups: turn.followups, promptVersion: TUTOR_PROMPT_VERSION, model: turn.model ?? undefined,
    });
    const used = await this.repository.messagesToday(userId, day);
    return {
      conversation_id: conversationId,
      message_id: saved.id,
      mode,
      answer_markdown: turn.body,
      grounded: turn.grounded,
      citations: turn.citations,
      suggested_followups: turn.followups,
      usage: { messages_left_today: Math.max(0, cap - used) },
    };
  }

  /**
   * An admin trying the tutor on a lesson from the course preview (L&D:
   * "would it answer my learners well?"). Same retrieval, prompt, grounding
   * and models as a learner's turn, over every live lesson of the course the
   * admin can read; nothing is stored, no daily allowance is used, and the
   * call is in the ledger as `tutor_preview`. Needs the org's tutor switch on,
   * because content is only read when it is.
   */
  async preview(scope: OrgScope, userId: number, input: PreviewInput) {
    await this.assertEnabled(scope);
    const lessonId = await this.resolveLesson(input.lessonId);
    const lesson = await this.repository.previewLesson(scope, lessonId);
    if (!lesson) throw new NotFoundException('Lesson not found');

    const mode: TutorMode = input.pageContext === 'graded_assessment' ? 'hint_only' : 'tutor';
    const smallTalk = input.selectedText ? null : classifySmallTalk(input.message);
    if (smallTalk) {
      const reply = await this.smallTalkTurn(scope, lesson.course_id, lessonId, lesson.title, smallTalk);
      return {
        preview: true, mode, answer_markdown: reply.body, grounded: true, citations: [], suggested_followups: reply.followups,
      };
    }
    const names = await this.repository.namesToRedact(scope, userId);
    const question = redactPii(input.message.trim(), names);
    const selection = input.selectedText ? redactPii(input.selectedText.trim(), names) : null;
    const history = (input.history ?? []).slice(-HISTORY_TURNS).map((t) => ({
      role: t.role, text: redactPii(t.text, names),
    }));

    const turn = await this.answerTurn({
      scope, userId, courseId: lesson.course_id, lessonId, lessonIds: lesson.lesson_ids, completedLessonIds: null,
      courseTitle: lesson.course_name, lessonTitle: lesson.title,
      question, selection, activeLocator: input.activeLocator, mode, history, feature: 'tutor_preview',
    });
    if (!turn) {
      throw new ServiceUnavailableException({ code: 'TUTOR_UPSTREAM', message: "The tutor didn't answer. Try again in a minute." });
    }
    return {
      preview: true,
      mode,
      answer_markdown: turn.body,
      grounded: turn.grounded,
      citations: turn.citations,
      suggested_followups: turn.followups,
    };
  }

  /**
   * One answer: retrieval bound to `lessonIds` of `courseId` (+ course-wide
   * files), the model call with fallback, and the server-side grounding.
   * Returns null only when no model answered (the caller decides what that
   * costs the person).
   */
  private async answerTurn(p: {
    scope: OrgScope; userId: number; courseId: number; lessonId: number; lessonIds: number[];
    /** The learner's completed lessons; null in the admin preview (no progress of their own). */
    completedLessonIds: number[] | null;
    courseTitle: string; lessonTitle: string; question: string; selection: string | null;
    activeLocator: AskInput['activeLocator']; mode: TutorMode;
    history: { role: 'learner' | 'tutor'; text: string }[]; feature: 'tutor' | 'tutor_preview';
  }): Promise<{ body: string; grounded: boolean; citations: TutorCitation[]; followups: string[]; model: string | null } | null> {
    const { scope, userId, courseId, lessonId, lessonIds, mode } = p;
    const query = p.selection ? `${p.question}\n${p.selection}` : p.question;
    // A highlight makes "summarise this" about the highlight, not the lesson.
    const broad = p.selection ? null : classifyBroadQuestion(p.question);
    let picked: ChunkHit[] = [];
    let overview: PromptOverview | null = null;
    let keywordHits = 0;
    let wider = false;
    if (broad) {
      ({ picked, overview } = await this.overviewChunks(p, broad));
    } else {
      const position = positionOf(p.activeLocator);
      const [keyword, vector, atPosition] = await Promise.all([
        this.repository.keywordSearch(scope, courseId, lessonIds, lessonId, query, 20),
        this.semantic(scope, userId, courseId, lessonIds, lessonId, query, p.feature),
        this.repository.chunksAtPosition(scope, courseId, lessonId, position),
      ]);
      keywordHits = keyword.length;
      let candidates = [...atPosition, ...fuseHits([keyword, vector], MAX_CHUNKS)];
      if (!keyword.length && !vector.length) {
        // One wider pass before "not covered": content words OR-ed with
        // prefixes, then this lesson's chunks nearest the learner's place.
        wider = true;
        const terms = widerQueryTerms(query);
        const [wide, near] = await Promise.all([
          terms ? this.repository.searchTerms(scope, courseId, lessonIds, lessonId, terms, MAX_CHUNKS) : Promise.resolve([]),
          this.repository.chunksNearPosition(scope, courseId, lessonId, position, 3),
        ]);
        keywordHits = wide.length;
        candidates = [...atPosition, ...wide, ...near];
      }
      let budget = MAX_CONTEXT_TOKENS;
      for (const hit of candidates) {
        if (picked.some((x) => x.id === hit.id) || picked.length >= MAX_CHUNKS) continue;
        const cost = approxTokens(hit.chunk_text);
        if (cost > budget) continue;
        budget -= cost;
        picked.push(hit);
      }
    }

    if (!picked.length) {
      const state = await this.repository.lessonIndexState(courseId, lessonId);
      const anyReadable = state.some((s) => s.chunk_count > 0);
      this.logger.log(`tutor grounding outcome=no_chunks org=${scope.organizationId} feature=${p.feature} broad=${broad?.scope ?? 'no'} wider=${wider} readable=${anyReadable}`);
      return { body: anyReadable || keywordHits ? FALLBACK_NOT_COVERED : FALLBACK_NO_CONTENT, grounded: false, citations: [], followups: [], model: null };
    }

    const retrieved: RetrievedForCitation[] = picked.map((hit, i) => ({
      handle: `c${i + 1}`,
      label: citationLabel(hit.content_type, hit.locator),
      contentType: hit.content_type,
      lessonId: Number(hit.lesson_id ?? lessonId),
      lessonPublicId: hit.lesson_public_id,
      assetRef: hit.asset_ref,
      locator: hit.locator,
      text: hit.chunk_text,
    }));
    const user = tutorUserMessage({
      courseTitle: p.courseTitle,
      lessonTitle: p.lessonTitle,
      overview,
      chunks: picked.map((hit, i) => ({
        handle: retrieved[i].handle,
        contentType: hit.content_type,
        label: retrieved[i].label,
        lessonTitle: hit.lesson_title ?? '',
        text: hit.chunk_text,
        suspicious: hit.suspicious,
      })),
      history: p.history,
      position: p.activeLocator ? positionLabel(p.activeLocator) : null,
      selection: p.selection,
      question: p.question,
    });

    // Per-model settings from the research (doc 07): no temperature, reasoning
    // off in each vendor's own words, a larger cap for the wordier fallback.
    const call = (model: string, fallback: boolean) =>
      this.ai.completeJson<{ answer_markdown?: unknown; followups?: unknown }>({
        system: fenceSystemPrompt(tutorSystemPrompt(mode, { overview: !!overview })),
        user,
        jsonSchema: TUTOR_ANSWER_SCHEMA,
        model,
        maxTokens: fallback ? this.cfg.tutor.fallbackMaxOutputTokens : this.cfg.tutor.maxOutputTokens,
        timeoutMs: this.cfg.tutor.timeoutMs,
        temperature: null,
        reasoning: reasoningOff(model),
        usage: { organizationId: scope.organizationId, userId, feature: p.feature },
      });
    let model = this.cfg.tutorModel;
    let reply = await call(model, false);
    if (!reply && this.cfg.tutorFallbackModel && this.cfg.tutorFallbackModel !== model) {
      model = this.cfg.tutorFallbackModel;
      reply = await call(model, true);
    }
    if (!reply) return null;

    const grounded = groundAnswer(typeof reply.answer_markdown === 'string' ? reply.answer_markdown : '', retrieved);
    // Counts only: never the question or the answer.
    const st = grounded.stats;
    this.logger.log(
      `tutor grounding outcome=${grounded.reason} org=${scope.organizationId} feature=${p.feature} mode=${mode} ` +
      `broad=${broad?.scope ?? 'no'} wider=${wider} chunks=${picked.length} blocks=${st.blocks} factual=${st.factual} ` +
      `cited=${st.cited} dropped=${st.dropped} invented=${st.inventedHandles} citations=${grounded.citations.length}`,
    );
    if (!grounded.grounded) return { body: FALLBACK_NOT_COVERED, grounded: false, citations: [], followups: [], model };
    return { body: grounded.answer, grounded: true, citations: grounded.citations, followups: cleanFollowups(reply.followups), model };
  }

  /**
   * Broad questions: no search. Lesson scope samples the current lesson
   * evenly; course scope adds the outline and samples every lesson the
   * learner may open (or only their completed ones for "what did I learn"),
   * in course order. Each excerpt is trimmed so all fit the usual budget.
   */
  private async overviewChunks(
    p: { scope: OrgScope; courseId: number; lessonId: number; lessonIds: number[]; completedLessonIds: number[] | null },
    broad: BroadQuestion,
  ): Promise<{ picked: ChunkHit[]; overview: PromptOverview | null }> {
    const { scope, courseId, lessonId } = p;
    if (broad.scope === 'lesson') {
      const meta = await this.repository.chunkIndex(scope, courseId, [lessonId]);
      // Nothing readable in this lesson: recap the course instead.
      if (!meta.length) return this.overviewChunks(p, { ...broad, scope: 'course' });
      const chosen = sampleEvenly(meta, MAX_LESSON_OVERVIEW_CHUNKS);
      const picked = await this.readTrimmed(scope, courseId, [lessonId], chosen, MAX_CONTEXT_TOKENS);
      return { picked, overview: { scope: 'lesson', basis: 'lesson', completedCount: null, partial: false, outline: [] } };
    }

    const outline = await this.repository.courseOutline(scope, courseId, p.lessonIds);
    const completed = p.completedLessonIds ? new Set(p.completedLessonIds) : null;
    const completedInOutline = completed ? outline.filter((l) => completed.has(l.id)) : [];
    const basis: PromptOverview['basis'] = !completed ? 'all' : broad.personal && completedInOutline.length ? 'completed' : 'available';
    const inScope = basis === 'completed' ? completedInOutline : outline;
    // Where every outline lesson's chunks are (no text), so "readable" is true for all of them.
    const meta = await this.repository.chunkIndex(scope, courseId, outline.map((l) => l.id));
    const byLesson = new Map<number, ChunkMeta[]>();
    for (const m of meta) byLesson.set(Number(m.lesson_id), [...(byLesson.get(Number(m.lesson_id)) ?? []), m]);

    const modules: PromptOverview['outline'] = [];
    for (const l of outline) {
      let mod = modules[modules.length - 1];
      if (!mod || mod.module !== l.module_title) modules.push((mod = { module: l.module_title, lessons: [] }));
      mod.lessons.push({ title: l.title, readable: (byLesson.get(l.id)?.length ?? 0) > 0, completed: completed ? completed.has(l.id) : null });
    }
    const overview: PromptOverview = {
      scope: 'course',
      basis,
      completedCount: completed ? completedInOutline.length : null,
      partial: inScope.some((l) => !byLesson.get(l.id)?.length),
      outline: modules,
    };
    const outlineTokens = approxTokens(modules.map((m) => m.module + m.lessons.map((l) => `${l.title} readable completed`).join(' ')).join(' ')) + 20 * outline.length;
    const chosen = sampleAcrossLessons(inScope.map((l) => ({ lessonId: l.id, chunks: byLesson.get(l.id) ?? [] })), MAX_COURSE_OVERVIEW_CHUNKS);
    const picked = await this.readTrimmed(scope, courseId, inScope.map((l) => l.id), chosen, Math.max(1500, MAX_CONTEXT_TOKENS - outlineTokens));
    return { picked, overview };
  }

  /** Read the chosen chunks and trim each so together they fit `budget` tokens. */
  private async readTrimmed(scope: OrgScope, courseId: number, lessonIds: number[], chosen: ChunkMeta[], budget: number): Promise<ChunkHit[]> {
    const rows = await this.repository.chunksByIds(scope, courseId, lessonIds, chosen.map((c) => c.id));
    const each = perChunkTokens(rows.length, budget);
    return rows.map((r) => ({ ...r, chunk_text: trimToTokens(r.chunk_text, each) }));
  }

  /** The fixed reply to a conversational turn, with follow-ups built from section titles. */
  private async smallTalkTurn(scope: OrgScope, courseId: number, lessonId: number, lessonTitle: string, kind: SmallTalkKind) {
    const sections = await this.repository.lessonSections(scope, courseId, lessonId, 6);
    return { body: smallTalkReply(kind, lessonTitle), followups: smallTalkFollowups(lessonTitle, sections) };
  }

  private async semantic(scope: OrgScope, userId: number, courseId: number, lessonIds: number[], lessonId: number, query: string, feature: string) {
    if (!this.embedder || !(await this.repository.hasVectorColumn())) return [];
    const vectors = await this.embedder.embed([query], { organizationId: scope.organizationId, userId, feature });
    if (!vectors?.[0]) return [];
    return this.repository.vectorSearch(scope, courseId, lessonIds, lessonId, vectors[0], 20);
  }

  async conversation(scope: OrgScope, userId: number, id: string) {
    const conv = await this.repository.findConversation(scope, userId, id);
    if (!conv) throw new NotFoundException('Conversation not found');
    // Same field names as a live answer (doc 03), so the panel renders a
    // re-opened conversation with the code it renders a new one.
    const messages = (await this.repository.messages(conv.id)).map((m) =>
      m.role === 'learner'
        ? { id: m.id, role: m.role, text: m.body, created_at: m.created_at }
        : {
            id: m.id, role: m.role, answer_markdown: m.body, citations: m.citations ?? [],
            grounded: m.grounded !== false, mode: m.mode ?? 'tutor', created_at: m.created_at,
          },
    );
    return { conversation_id: conv.id, messages };
  }

  async deleteConversation(scope: OrgScope, userId: number, id: string) {
    if (!(await this.repository.deleteConversation(scope, userId, id))) {
      throw new NotFoundException('Conversation not found');
    }
    return { deleted: true };
  }
}

/**
 * "Reasoning off" in each vendor's words (model research 2026-12-12): OpenAI
 * takes effort none, Anthropic enabled false, Gemini only effort minimal.
 */
export function reasoningOff(model: string): { effort?: 'none' | 'minimal'; enabled?: boolean } | undefined {
  if (model.startsWith('openai/')) return { effort: 'none' };
  if (model.startsWith('anthropic/')) return { enabled: false };
  if (model.startsWith('google/')) return { effort: 'minimal' };
  return undefined;
}

/**
 * A SCORM bookmark → the unit number, only where it maps cleanly: a bare
 * number or `slide 3` / `slide_3` / `page-3` / `p3` / `s3` (1-based, as our
 * readers number units). Anything else (Storyline's resume data, a tool's own
 * id) gives null; `tool_ref` is matched separately. Unverified against real
 * packages' bookmarks: a tool that counts from 0 lands one unit early.
 */
export function scormUnitIndex(bookmark: string | undefined): number | null {
  const m = /^(?:(?:slide|page|p|s)[\s_-]*)?(\d{1,4})$/i.exec((bookmark ?? '').trim());
  const n = m ? Number(m[1]) : NaN;
  return Number.isInteger(n) && n >= 1 ? n : null;
}

export function positionOf(locator: AskInput['activeLocator']): TutorPosition {
  if (!locator) return {};
  if (typeof locator.timestamp === 'number') return { seconds: Math.max(0, Math.floor(locator.timestamp)) };
  if (typeof locator.page === 'number') return { page: Math.max(1, Math.floor(locator.page)) };
  if (typeof locator.section_id === 'string') return { sectionId: locator.section_id };
  if (locator.scorm_slide || locator.sco_id) {
    const slide = locator.scorm_slide?.slice(0, 255) || undefined;
    return { scorm: { scoId: locator.sco_id, toolRef: slide, unitIndex: scormUnitIndex(slide) ?? undefined } };
  }
  return {};
}

/** The learner's place, for the prompt. Built from numbers only: a bookmark's raw text never reaches the model. */
export function positionLabel(locator: NonNullable<AskInput['activeLocator']>) {
  if (typeof locator.timestamp === 'number') return { contentType: 'video', label: citationLabel('video', { start_seconds: locator.timestamp }) };
  if (typeof locator.page === 'number') return { contentType: 'pdf', label: `Page ${Math.floor(locator.page)}` };
  if (typeof locator.section_id === 'string') return { contentType: 'article', label: 'Current section' };
  if (locator.scorm_slide || locator.sco_id) {
    const n = scormUnitIndex(locator.scorm_slide);
    return { contentType: 'scorm', label: n ? `Slide ${n} of the course package` : 'The part of the course package that is open' };
  }
  return null;
}

/** Plain label for a readable source in the status read. */
export function sourceLabel(assetRef: string, contentType: string): string {
  if (assetRef.endsWith(':body')) return 'Lesson text';
  if (assetRef.endsWith(':captions')) return 'Video captions';
  if (assetRef.endsWith(':video')) return 'Video';
  if (assetRef.endsWith(':document')) return contentType === 'pdf' ? 'Lesson PDF' : contentType === 'image' ? 'Lesson picture' : 'Lesson document';
  if (assetRef.endsWith(':scorm')) return 'Course package';
  if (assetRef.startsWith('course_resource:')) return 'Course file';
  if (assetRef.startsWith('resource:')) return 'Lesson file';
  return 'Lesson content';
}
