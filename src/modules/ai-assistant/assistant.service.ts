import { HttpException, HttpStatus, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { approxTokens } from '@/common/tutor-content';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { AppConfig } from '@/config/configuration';
import type { OrgScope } from '@/database/org-scope';
import { PublicIdService } from '@/database/public-id.service';
import { AiClientService } from '@/modules/ai/ai-client.service';
import { assertSameTenant, fenceSystemPrompt } from '@/modules/ai/ai-tenant';
import { AiUsageRepository } from '@/modules/ai/ai-usage.repository';
import type { SmallTalkKind } from '@/modules/ai-tutor/tutor-small-talk';
import { redactPii } from '@/modules/ai-tutor/pii-redact';
import { nextIndiaMidnight, reasoningOff } from '@/modules/ai-tutor/tutor.service';
import { InsightsRepository } from '@/modules/reports/insights.repository';
import { InsightsService } from '@/modules/reports/insights.service';
import { localDay } from '@/tz';

import type { Block } from './assistant-blocks';
import {
  HR_REFUSAL,
  NumberCheck,
  Pseudonyms,
  SAFE_ANSWER,
  checkAnswer,
  classifyHrRequest,
  isUnethical,
  numbersIn,
  numbersInValue,
  sanitizeAnswer,
} from './assistant-guards';
import { assistantSmallTalk, assistantSmallTalkReply } from './assistant-small-talk';
import { AssistantRunnerService, CourseRefs, numberBlocks, type RunContext, type ToolRun } from './assistant-runner.service';
import { TOOL_PAGES, allowedTools, reportContextHint, validatePlan, type ReportContext, type ToolName, type ValidCall } from './assistant-tools';
import {
  ASSISTANT_PROMPT_VERSION,
  PLAN_SCHEMA,
  WRITE_SCHEMA,
  planSystemPrompt,
  planUserMessage,
  writeSystemPrompt,
  writeUserMessage,
  type SuggestionKind,
} from './assistant.prompt';
import { AssistantRepository } from './assistant.repository';

export interface AskAssistantInput {
  conversationId: string | null;
  message: string;
  context: { courseId: string | null; report?: ReportContext | null } | null;
}

export interface Suggestion {
  kind: SuggestionKind;
  label: string;
  /** Text the admin reviews and sends themselves on the screen (A9); null for plain navigation. */
  draft: string | null;
  action: { screen: string; params: Record<string, string> };
}

export type AnswerKind = 'answer' | 'small_talk' | 'refused_hr' | 'unsupported' | 'no_access';

const HISTORY_TURNS = 6;
/** Courses offered to the planner by title (most relevant first). */
const PLANNER_COURSES = 60;

function assistantError(status: number, code: string, message: string, extra: Record<string, unknown> = {}) {
  return new HttpException({ statusCode: status, code, message, ...extra }, status);
}

/** Words of 4+ letters, for picking the courses a question is about. */
function words(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []).filter((w) => !['this', 'that', 'with', 'what', 'which', 'course', 'courses', 'about', 'have', 'from', 'last', 'show', 'make', 'report'].includes(w));
}

const SEND_WORDS = /\b(send|email|e-mail|remind|reminders?|notify|nudge|message (them|everyone|the team)|announce|post)\b/i;

/**
 * The admin AI learning assistant (v2 docs/ai-tutor/06): plan → validate and
 * run → write → check numbers. The model never writes SQL and never sees a
 * table; it chooses tools from a fixed catalogue, the server runs the existing
 * report services, and the model explains the results it is handed.
 */
@Injectable()
export class AssistantService {
  private readonly logger = new Logger('Assistant');

  constructor(
    private readonly repository: AssistantRepository,
    private readonly runner: AssistantRunnerService,
    private readonly insights: InsightsService,
    private readonly insightsRepo: InsightsRepository,
    private readonly ai: AiClientService,
    private readonly usageLedger: AiUsageRepository,
    private readonly publicId: PublicIdService,
    private readonly config: ConfigService,
  ) {}

  private get cfg(): AppConfig['ai'] {
    return this.config.getOrThrow<AppConfig['ai']>('ai');
  }

  /** Server AI on + this org switched the assistant on (A13). */
  private async assertEnabled(scope: OrgScope, impersonating: boolean): Promise<void> {
    if (impersonating) {
      throw assistantError(HttpStatus.FORBIDDEN, 'ASSISTANT_DISABLED', 'The assistant is not available during a support session.');
    }
    if (!this.ai.isEnabled() || !(await this.repository.orgAssistantEnabled(scope.organizationId))) {
      throw assistantError(HttpStatus.FORBIDDEN, 'ASSISTANT_DISABLED', "Your organisation hasn't turned on the AI assistant.");
    }
  }

  async ask(scope: OrgScope, user: AuthenticatedUser, input: AskAssistantInput) {
    await this.assertEnabled(scope, !!user.impersonatorId);
    // Inside the admin portal @CrossPortal doesn't bind, so the "any of" is here:
    // a role that can open none of the data tools has nothing to ask about.
    if (!allowedTools(new Set(user.permissions ?? [])).some((t) => t !== 'motivation_playbook')) {
      throw assistantError(HttpStatus.FORBIDDEN, 'ASSISTANT_NO_ACCESS', "Your role can't open the dashboard, reports or courses, so the assistant has nothing to read for you.");
    }
    const userId = user.userId;

    let conversationId: string | null = null;
    if (input.conversationId) {
      const conv = await this.repository.findConversation(scope, userId, input.conversationId);
      if (!conv) throw new NotFoundException('Conversation not found');
      conversationId = conv.id;
    }
    const ownNames = [user.firstName, user.lastName].filter(Boolean);
    const stored = redactPii(input.message.trim(), []);
    const day = localDay();
    const cap = this.cfg.assistant.dailyMessages;

    // A5: a request for a people decision is refused before any model call
    // and costs no allowance. Both turns are stored so the history reads in order.
    // Names are swapped for P-n first, so "let Priya go" reads as "let P-1 go".
    const people = await this.insightsRepo.learnersFiltered(scope, {});
    const pseudonyms = new Pseudonyms(people.map((p) => ({ id: Number(p.id), first_name: p.first_name, last_name: p.last_name, email: p.email })));
    if (classifyHrRequest(input.message).refuse || classifyHrRequest(pseudonyms.pseudonymise(input.message)).refuse) {
      this.logger.log(`assistant outcome=refused_hr stage=classifier org=${scope.organizationId}`);
      return this.store(scope, userId, conversationId, stored, {
        kind: 'refused_hr', answer: HR_REFUSAL, blocks: [], suggestions: this.reportsButton(user), followups: [
          'Which departments are behind on mandatory courses?', 'Which courses need attention?',
        ], sources: [], notes: [], model: null,
      }, day, cap);
    }

    // "Hi, how are you": a friendly reply, no model call, no allowance.
    const chat = assistantSmallTalk(input.message, !!conversationId);
    if (chat) {
      return this.store(scope, userId, conversationId, stored, this.smallTalk(chat, input.message, user), day, cap);
    }

    // A12: the durable daily cap, then the org's monthly budget shared with the tutor.
    if (!(await this.repository.takeMessage(scope, userId, day, cap))) {
      throw assistantError(HttpStatus.TOO_MANY_REQUESTS, 'ASSISTANT_LIMIT_REACHED',
        `You've asked ${cap} questions today. You can ask more tomorrow.`, { resets_at: nextIndiaMidnight() });
    }
    const monthly = this.cfg.tutor.orgMonthlyTokens;
    if (monthly > 0) {
      const since = `${day.slice(0, 7)}-01T00:00:00+05:30`;
      const [tutor, assistant] = await Promise.all([
        this.usageLedger.tokensSince(scope.organizationId, 'tutor', since),
        this.usageLedger.tokensSince(scope.organizationId, 'admin_assistant', since),
      ]);
      if (tutor + assistant >= monthly) {
        await this.repository.refundMessage(userId, day);
        throw assistantError(HttpStatus.TOO_MANY_REQUESTS, 'ASSISTANT_LIMIT_REACHED',
          "Your organisation has used this month's AI allowance.");
      }
    }

    try {
      const turn = await this.answer(scope, user, input, conversationId, ownNames, pseudonyms);
      if (!turn) {
        await this.repository.refundMessage(userId, day);
        throw assistantError(HttpStatus.SERVICE_UNAVAILABLE, 'ASSISTANT_UPSTREAM', "The assistant didn't answer. Try again in a minute.");
      }
      return this.store(scope, userId, conversationId, stored, turn, day, cap);
    } catch (error) {
      if (error instanceof HttpException) throw error;
      await this.repository.refundMessage(userId, day);
      throw error;
    }
  }

  private async store(
    scope: OrgScope,
    userId: number,
    conversationId: string | null,
    question: string,
    turn: Turn,
    day: string,
    cap: number,
  ) {
    const id = conversationId ?? (await this.repository.createConversation(scope, userId));
    await this.repository.addMessage(scope, userId, id, { role: 'admin', body: question });
    const saved = await this.repository.addMessage(scope, userId, id, {
      role: 'assistant', body: turn.answer, blocks: turn.blocks, suggestions: turn.suggestions, followups: turn.followups,
      sources: turn.sources, notes: turn.notes, kind: turn.kind, promptVersion: ASSISTANT_PROMPT_VERSION, model: turn.model,
    });
    const used = await this.repository.messagesToday(userId, day);
    return {
      conversation_id: id,
      message_id: saved.id,
      kind: turn.kind,
      answer_markdown: turn.answer,
      blocks: turn.blocks,
      suggestions: turn.suggestions,
      followups: turn.followups,
      sources: publicSources(turn.sources),
      notes: turn.notes,
      usage: { questions_left_today: Math.max(0, cap - used) },
    };
  }

  /** One turn: plan, validate, run, write, check. Null only when no model answered the plan. */
  private async answer(
    scope: OrgScope,
    user: AuthenticatedUser,
    input: AskAssistantInput,
    conversationId: string | null,
    ownNames: string[],
    pseudonyms: Pseudonyms,
  ): Promise<Turn | null> {
    const permissions = new Set<string>(user.permissions ?? []);
    const [options, catalogue] = await Promise.all([
      this.insights.reportOptions(scope),
      this.repository.courseCatalogue(scope),
    ]);
    // A3 then A11: people → P-n, then contact details and the admin's own name.
    const forModel = (text: string) => redactPii(pseudonyms.pseudonymise(text), ownNames);
    const question = forModel(input.message.trim());
    const history = conversationId
      ? (await this.repository.recentTurns(conversationId, HISTORY_TURNS)).map((t) => ({ role: t.role, text: `${forModel(t.body).slice(0, 1500)}${t.role === 'assistant' ? builtFrom(t.sources) : ''}` }))
      : [];

    // Courses: the one the admin is looking at, then those the question names, then the most enrolled.
    const courses = new CourseRefs();
    const context: string[] = [];
    if (input.context?.courseId) {
      const id = await this.publicId.resolveIdOrThrow('courses', input.context.courseId).catch(() => null);
      const course = id ? await this.repository.courseById(scope, id) : null;
      if (course) context.push(`The admin is looking at course ${courses.add(course)}.`);
    }
    const asked = new Set(words(input.message));
    const scored = catalogue
      .map((c) => ({ c, hits: words(c.name).filter((w) => asked.has(w)).length }))
      .sort((a, b) => b.hits - a.hits || b.c.enrolled - a.c.enrolled);
    for (const { c } of scored.slice(0, PLANNER_COURSES)) courses.add(c);

    const lists = {
      departments: options.filters.departments.slice(0, 80),
      locations: options.filters.locations.slice(0, 80),
      levels: options.filters.jobLevels.slice(0, 40),
    };
    // "Ask about this" on Reports / Analytics: the on-screen filters as a hint, org-list names only.
    const reportHint = reportContextHint(input.context?.report, {
      departments: options.filters.departments,
      locations: options.filters.locations,
      levels: options.filters.jobLevels,
    });
    if (reportHint) context.push(reportHint);
    const allowed = allowedTools(permissions);
    const personRefs = new Map(pseudonyms.personTags().map((t) => [t, pseudonyms.idOf(t)!]));

    // 1. Plan (model call 1).
    const plan = await this.callModel<{ intent?: unknown; unsupported_reason?: unknown; tools?: unknown }>(scope, user.userId, {
      system: fenceSystemPrompt(planSystemPrompt(allowed)),
      user: planUserMessage({
        question, today: localDay(), history, context,
        courses: courses.list().map(({ ref, course }) => ({ ref, title: course.name.slice(0, 160) })),
        people: [...personRefs.keys()],
        lists,
      }),
      schema: PLAN_SCHEMA,
      maxTokens: this.cfg.assistant.planMaxOutputTokens,
    });
    if (!plan) return null;
    const model = plan.model;
    const planned = plan.reply;

    if (planned.intent === 'refuse_hr') {
      this.logger.log(`assistant outcome=refused_hr stage=plan org=${scope.organizationId}`);
      return { kind: 'refused_hr', answer: HR_REFUSAL, blocks: [], suggestions: this.reportsButton(user), followups: [], sources: [], notes: [], model };
    }

    // Small talk the phrase list doesn't know: the same fixed replies, and the question is given back.
    if (planned.intent === 'small_talk') {
      await this.repository.refundMessage(user.userId, localDay());
      return { ...this.smallTalk('greeting', input.message, user), model };
    }

    // 2. Validate (catalogue schema + permission per tool, A2).
    const outcome = validatePlan(planned.tools, {
      permissions, courseRefs: courses.byRefMap(), personRefs, ...lists, today: localDay(),
    });
    const refusedNotes = outcome.refused.map((r) => `${r.tool.replace(/_/g, ' ')}: ${r.reason}.`);
    if (!outcome.calls.length) {
      const noAccess = outcome.refused.some((r) => /can't open/.test(r.reason));
      const reason = typeof planned.unsupported_reason === 'string' ? sanitizeAnswer(planned.unsupported_reason, 200) : '';
      this.logger.log(`assistant outcome=${noAccess ? 'no_access' : 'unsupported'} org=${scope.organizationId} refused=${outcome.refused.length}`);
      return {
        kind: noAccess ? 'no_access' : 'unsupported',
        answer: this.cannotAnswer(allowed, noAccess ? outcome.refused : [], reason),
        blocks: [], suggestions: [], followups: this.examples(allowed), sources: [], notes: [...outcome.notes, ...refusedNotes], model,
      };
    }

    // 3. Run each tool through the existing services; every result is org-checked (A1).
    const ctx: RunContext = {
      scope, user, permissions, pseudonyms, courses, catalogue, lists,
      features: await this.repository.features(scope.organizationId),
    };
    const runs: ToolRun[] = [];
    const callOf = new Map<ToolRun, ValidCall>();
    const notes = [...outcome.notes, ...refusedNotes];
    for (const call of outcome.calls) {
      try {
        const run = await this.runner.run(call, ctx);
        assertSameTenant(scope, run.organizationId);
        runs.push(run);
        callOf.set(run, call);
        notes.push(...run.notes);
      } catch (error) {
        if (error instanceof Error && /tenant fence/.test(error.message)) throw error;
        this.logger.warn(`assistant tool ${call.name} failed org=${scope.organizationId}: ${error instanceof Error ? error.message : String(error)}`);
        notes.push(`${call.name.replace(/_/g, ' ')} could not be read just now.`);
      }
    }
    const blocks = numberBlocks(runs.flatMap((r) => r.blocks));
    const uniqueNotes = [...new Set(notes)];
    const sources = runs.map((r) => ({ tool: r.tool, period: r.period, filters: filtersOf(callOf.get(r)!, courses) }));

    // 4. Write (model call 2) from the results only, trimmed to the input cap (A12).
    const results = this.fitResults(runs, this.cfg.assistant.maxInputTokens);
    const write = await this.callModel<{ answer_markdown?: unknown; blocks?: unknown; suggestions?: unknown; followups?: unknown }>(scope, user.userId, {
      system: fenceSystemPrompt(writeSystemPrompt()),
      user: writeUserMessage({
        question, history, results, notes: uniqueNotes.map((n) => pseudonyms.pseudonymise(n)),
        blocks: blocks.map((b) => ({ id: b.id, type: b.type, title: pseudonyms.pseudonymise(b.title) })),
      }),
      schema: WRITE_SCHEMA,
      maxTokens: this.cfg.assistant.writeMaxOutputTokens,
    });

    // 5. Check numbers (A7) and wording (A10) against what the model was given.
    const check = new NumberCheck([
      ...numbersInValue(results.map((r) => r.data)),
      ...numbersIn(question),
      ...numbersInValue(uniqueNotes),
      ...numbersInValue(results.map((r) => r.period)),
    ]);
    let answer = SAFE_ANSWER;
    let removed = 0;
    let chosen: string[] = [];
    let suggestions: Suggestion[] = [];
    let followups: string[] = [];
    if (write) {
      const reply = write.reply;
      const checked = checkAnswer(sanitizeAnswer(typeof reply.answer_markdown === 'string' ? reply.answer_markdown : ''), check);
      answer = checked.text;
      removed = checked.removedNumbers + checked.removedUnethical;
      chosen = Array.isArray(reply.blocks) ? reply.blocks.filter((x): x is string => typeof x === 'string') : [];
      suggestions = this.suggestions(reply.suggestions, ctx, check, user);
      followups = this.followups(reply.followups);
    }
    // A9: "send / remind / announce" never sends; at least the screen to do it opens.
    if (SEND_WORDS.test(input.message) && !suggestions.some((s) => s.kind === 'reminder' || s.kind === 'announcement')) {
      const announce = /\b(announce|post)\b/i.test(input.message);
      const button = announce
        ? this.button('announcement', 'Draft a community post', null, ctx, user)
        : this.button('reminder', 'Review reminders on the dashboard', null, ctx, user);
      if (button) suggestions.unshift(button);
    }
    const picked = blocks.filter((b) => chosen.includes(b.id));
    const shown = picked.length ? picked : blocks.slice(0, 4);
    // A question about courses always gets the list, whatever the writer picked.
    if (/\b(courses?|lessons?)\b/i.test(input.message)) {
      const list = blocks.find((b) => /^(Courses|Lessons) in |^Courses$/.test(b.title));
      if (list && !shown.includes(list)) shown.push(list);
    }
    // A note printed under a table isn't repeated under the answer.
    const underTable = new Set(shown.map((b) => b.note).filter(Boolean));
    this.logger.log(
      `assistant outcome=answer org=${scope.organizationId} tools=${runs.map((r) => r.tool).join(',')} blocks=${shown.length} ` +
      `removed_sentences=${removed} write=${write ? 'ok' : 'failed'} refused=${outcome.refused.length}`,
    );
    return {
      kind: 'answer',
      answer: pseudonyms.restore(answer),
      blocks: shown,
      suggestions: suggestions.slice(0, 3),
      followups: followups.map((f) => pseudonyms.restore(f)),
      sources,
      notes: uniqueNotes.filter((n) => !underTable.has(n)),
      model: write?.model ?? model,
    };
  }

  /** Model call with the per-model settings from doc 07 and the fallback; ledger feature `admin_assistant`. */
  private async callModel<T>(
    scope: OrgScope,
    userId: number,
    p: { system: string; user: string; schema: typeof PLAN_SCHEMA; maxTokens: number },
  ): Promise<{ reply: T; model: string } | null> {
    const call = (model: string, fallback: boolean) =>
      this.ai.completeJson<T>({
        system: p.system,
        user: p.user,
        jsonSchema: p.schema,
        model,
        maxTokens: fallback ? this.cfg.assistant.fallbackMaxOutputTokens : p.maxTokens,
        timeoutMs: this.cfg.assistant.timeoutMs,
        temperature: null,
        reasoning: reasoningOff(model),
        usage: { organizationId: scope.organizationId, userId, feature: 'admin_assistant' },
      });
    let model = this.cfg.assistantModel;
    let reply = await call(model, false);
    if (!reply && this.cfg.assistantFallbackModel && this.cfg.assistantFallbackModel !== model) {
      model = this.cfg.assistantFallbackModel;
      reply = await call(model, true);
    }
    return reply ? { reply, model } : null;
  }

  /** Tool results for the write call, trimmed (longest arrays first) to about `budget` tokens. */
  private fitResults(runs: ToolRun[], budget: number) {
    const results = runs.map((r, i) => ({ id: `r${i + 1}`, tool: r.tool, period: r.period, data: structuredClone(r.data) as unknown }));
    const size = () => approxTokens(JSON.stringify(results.map((r) => r.data)));
    let guard = 0;
    while (size() > budget && guard++ < 200) {
      // Halve the longest array anywhere in the results.
      let longest: unknown[] | null = null;
      const visit = (v: unknown) => {
        if (Array.isArray(v)) {
          if (!longest || v.length > longest.length) longest = v;
          v.forEach(visit);
        } else if (v && typeof v === 'object') Object.values(v).forEach(visit);
      };
      results.forEach((r) => visit(r.data));
      const arr = longest as unknown[] | null;
      if (!arr || arr.length <= 1) break;
      arr.splice(Math.ceil(arr.length / 2));
    }
    return results;
  }

  /** A9: model suggestions → buttons that open the normal screen; drafts checked; nothing is ever sent. */
  private suggestions(raw: unknown, ctx: RunContext, check: NumberCheck, user: AuthenticatedUser): Suggestion[] {
    if (!Array.isArray(raw)) return [];
    const out: Suggestion[] = [];
    for (const s of raw.slice(0, 3) as Array<Record<string, unknown>>) {
      const kind = String(s?.kind ?? '') as SuggestionKind;
      let draft = typeof s?.draft === 'string' ? sanitizeAnswer(s.draft, 600) : null;
      if (draft) {
        if (isUnethical(draft)) continue;
        // An announcement never names a person (A10); other drafts get names back.
        if (kind === 'announcement' && /\bP-\d+\b|\[name\]/.test(draft)) continue;
        const checked = checkAnswer(draft, check);
        if (checked.removedNumbers || checked.text === SAFE_ANSWER) draft = null;
        else draft = ctx.pseudonyms.restore(checked.text);
      }
      const label = sanitizeAnswer(typeof s?.label === 'string' ? s.label : '', 80);
      const button = this.button(kind, label, draft, ctx, user, {
        courseRef: typeof s?.course_ref === 'string' ? s.course_ref : null,
        department: typeof s?.department === 'string' ? s.department : null,
      });
      if (button && !out.some((x) => x.kind === button.kind && x.action.screen === button.action.screen)) out.push(button);
    }
    return out;
  }

  /** The v2 screen a suggestion opens, only when the admin may use it. */
  private button(
    kind: SuggestionKind,
    label: string,
    draft: string | null,
    ctx: RunContext,
    user: AuthenticatedUser,
    extra: { courseRef: string | null; department: string | null } = { courseRef: null, department: null },
  ): Suggestion | null {
    const has = (p: string) => ctx.permissions.has(p);
    const course = extra.courseRef ? ctx.courses.courseByRef(extra.courseRef) : null;
    const dept = extra.department ? ctx.lists.departments.find((d) => d.toLowerCase() === extra.department!.toLowerCase()) ?? null : null;
    const make = (screen: string, params: Record<string, string>, fallback: string): Suggestion => ({
      kind, label: label || fallback, draft, action: { screen, params },
    });
    void user;
    switch (kind) {
      case 'reminder':
        return has('view_dashboard') ? make('/admin/dashboard', { panel: 'action-required' }, 'Review reminders on the dashboard') : null;
      case 'announcement':
        return has('moderate_community') && ctx.features.community ? make('/admin/community', { compose: 'discussion' }, 'Draft a community post') : null;
      case 'recognition':
        // Celebrating is a community post the admin writes; the leaderboard shows who to thank.
        if (has('moderate_community') && ctx.features.community) return make('/admin/community', { compose: 'discussion', kind: 'recognition' }, 'Draft a thank-you post');
        return has('view_reports') && ctx.features.leaderboard ? make('/admin/leaderboard', {}, 'Open the leaderboard') : null;
      case 'assign':
        return has('assign_learning') && course ? make('/admin/assign-learning', { course: course.public_id }, `Assign ${course.name}`) : null;
      case 'open_course':
        return course && ['manage_courses', 'upload_content', 'build_assessments', 'manage_assessments'].some(has)
          ? make(`/admin/courses/${course.public_id}`, {}, `Open ${course.name}`) : null;
      case 'open_report':
        return has('view_reports') ? make('/admin/reports', {}, 'Open Reports') : null;
      case 'open_analytics':
        return has('view_reports')
          ? make('/admin/analytics', { ...(dept ? { dept } : {}), ...(course ? { course: course.public_id, tab: 'courses' } : {}) }, 'Open Analytics')
          : null;
      default:
        return null;
    }
  }

  private reportsButton(user: AuthenticatedUser): Suggestion[] {
    return (user.permissions ?? []).includes('view_reports')
      ? [{ kind: 'open_report', label: 'Open Reports', draft: null, action: { screen: '/admin/reports', params: {} } }]
      : [];
  }

  private followups(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((x): x is string => typeof x === 'string')
      .map((x) => sanitizeAnswer(x, 90).replace(/\n/g, ' '))
      .filter((x) => x.length > 3 && !isUnethical(x) && !classifyHrRequest(x).refuse)
      .slice(0, 3);
  }

  /** A14: the data can't answer; say so and name what it can show. */
  private canShow(allowed: ToolName[]): string[] {
    const can: string[] = [];
    if (allowed.includes('org_overview')) can.push('organisation figures from the dashboard');
    if (allowed.includes('group_report')) can.push('reports for departments, locations and job levels');
    if (allowed.includes('course_metrics')) can.push('course completion, ratings and pass rates');
    if (allowed.includes('mandatory_progress')) can.push('progress on mandatory courses');
    if (allowed.includes('course_list')) can.push('your courses and their lessons');
    if (allowed.includes('course_content_check')) can.push('a quality check of one course');
    if (allowed.includes('engagement_patterns')) can.push('when and how regularly people learn');
    can.push('ideas to motivate learning');
    return can;
  }

  private cannotAnswer(allowed: ToolName[], refused: { tool: string; reason: string }[], reason: string): string {
    const can = this.canShow(allowed);
    const head = refused.length
      ? `Your role can't open ${[...new Set(refused.map((r) => TOOL_PAGES[r.tool as ToolName] ?? r.tool))].join(' or ')}, so I can't answer that.`
      : `I can't answer that from your learning data${reason ? `: ${reason.replace(/[.\s]+$/, '')}` : ''}.`;
    return `${head} I can show:\n\n${can.map((c) => `- ${c}`).join('\n')}`;
  }

  private smallTalk(kind: SmallTalkKind, message: string, user: AuthenticatedUser): Turn {
    const allowed = allowedTools(new Set(user.permissions ?? []));
    return {
      kind: 'small_talk', answer: assistantSmallTalkReply(kind, message, this.canShow(allowed)), blocks: [], suggestions: [],
      followups: kind === 'bye' ? [] : this.examples(allowed), sources: [], notes: [], model: null,
    };
  }

  private examples(allowed: ToolName[]): string[] {
    const out: string[] = [];
    if (allowed.includes('group_report')) out.push('Completion by department this quarter');
    if (allowed.includes('mandatory_progress')) out.push('Which departments are behind on mandatory courses?');
    if (allowed.includes('course_metrics')) out.push('Which courses need attention?');
    out.push('Ideas to build a learning habit');
    return out.slice(0, 3);
  }

  /* ── conversations (own only) ── */

  async conversations(scope: OrgScope, userId: number) {
    return { conversations: await this.repository.conversations(scope, userId) };
  }

  async conversation(scope: OrgScope, userId: number, id: string) {
    const conv = await this.repository.findConversation(scope, userId, id);
    if (!conv) throw new NotFoundException('Conversation not found');
    const messages = (await this.repository.messages(conv.id)).map((m) =>
      m.role === 'admin'
        ? { id: m.id, role: 'admin' as const, text: m.body, created_at: m.created_at }
        : {
            id: m.id, role: 'assistant' as const, kind: m.kind ?? 'answer', answer_markdown: m.body, blocks: m.blocks ?? [],
            suggestions: m.suggestions ?? [], followups: m.followups ?? [], sources: publicSources(m.sources), notes: m.notes ?? [],
            created_at: m.created_at,
          },
    );
    return { conversation_id: conv.id, messages };
  }

  async deleteConversation(scope: OrgScope, userId: number, id: string) {
    if (!(await this.repository.deleteConversation(scope, userId, id))) throw new NotFoundException('Conversation not found');
    return { deleted: true };
  }
}

interface Turn {
  kind: AnswerKind;
  answer: string;
  blocks: Block[];
  suggestions: Suggestion[];
  followups: string[];
  sources: { tool: string; period: string | null; filters?: Record<string, unknown> }[];
  notes: string[];
  model: string | null;
}

/** The filters behind a stored answer, so a follow-up ("this report") can reuse them. Never a person. */
function filtersOf(call: ValidCall, courses: CourseRefs): Record<string, unknown> {
  const p = call.period;
  const raw: Record<string, unknown> = {
    period: p.range ? `custom ${p.range.from} to ${p.range.to}` : p.key,
    departments: call.departments, locations: call.locations, levels: call.levels, metrics: call.metrics,
    group_by: call.groupBy, by: call.by, members: call.by === 'course' ? [] : call.members,
    courses: call.courseIds.slice(0, 5).map((id) => courses.course(id)?.name).filter(Boolean),
  };
  return Object.fromEntries(Object.entries(raw).filter(([, v]) => (Array.isArray(v) ? v.length : v)));
}

/** "[Built from group_report: period quarter; metrics completion]" for the planner's history. */
function builtFrom(sources: unknown): string {
  if (!Array.isArray(sources) || !sources.length) return '';
  const one = (s: { tool?: unknown; filters?: Record<string, unknown> }) =>
    `${String(s.tool)}${s.filters ? `: ${Object.entries(s.filters).map(([k, v]) => `${k} ${Array.isArray(v) ? v.join(', ') : String(v)}`).join('; ')}` : ''}`;
  return `\n[Built from ${sources.slice(0, 4).map(one).join(' | ').slice(0, 800)}]`;
}

/** Sources as the API contract has them: the stored filters stay on the server. */
function publicSources(sources: unknown): { tool: string; period: string | null }[] {
  return Array.isArray(sources) ? sources.map((s) => ({ tool: String(s.tool), period: s.period ?? null })) : [];
}
