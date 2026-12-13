/**
 * Conversational turns ("hi", "I have one more doubt", "what can you do",
 * "are you AI", "thanks", "ok") get a fixed friendly reply: no retrieval, no
 * model call, no daily allowance used. Production (2026-12-13) answered them
 * with "I couldn't find that in its lessons".
 *
 * Conservative on purpose: the WHOLE message must be made of the phrases
 * below. "Hi, what is escalation?" is a real question and goes to the tutor.
 */

export type SmallTalkKind = 'greeting' | 'capability' | 'thanks' | 'bye';

const PHRASES: { kind: SmallTalkKind; re: RegExp }[] = [
  { kind: 'greeting', re: /^(hi+|hii+|hello+|hey+|hiya|yo|namaste|namaskar|greetings|good (morning|afternoon|evening|day))\b/ },
  { kind: 'greeting', re: /^how are you( doing)?( today)?\b/ },
  {
    kind: 'greeting',
    re: /^((i|we) )?(have|ve|got|had)( got)?( (a few|a|an|one|1|another|some|few))?( more)?( (small|quick|little|silly|basic))? (doubt|doubts|question|questions|query|queries|qn|qns)\b/,
  },
  { kind: 'greeting', re: /^(one|1|another) more (doubt|question|query)\b/ },
  { kind: 'greeting', re: /^(can|may|could) (i|we) ask( you)?( (something|a question|a doubt|one thing|another question|more))?\b/ },
  { kind: 'greeting', re: /^(are you there|anyone there|you there)\b/ },
  { kind: 'capability', re: /^(so )?what (all |else )?(can you|could you|do you|you can|you could) (do|help( me| us)?( with)?)( for (me|us))?\b/ },
  { kind: 'capability', re: /^(so )?how (can|could|do) you help( me| us)?\b/ },
  { kind: 'capability', re: /^(so )?(who|what) (are|r) (you|u)\b/ },
  { kind: 'capability', re: /^(so )?(are|r) (you|u) (an? )?(ai|bot|robot|human|real|real person|person|chatbot|chat bot|machine|gpt|chatgpt)\b/ },
  { kind: 'capability', re: /^(so )?(is this|this is) (an? )?(ai|bot|chatbot|chat bot|real person|human)\b/ },
  { kind: 'capability', re: /^(so )?(no|not an?) (ai|bot|human)\b/ },
  { kind: 'capability', re: /^(so )?(you are|youre|ur) (an? )?(ai|bot|robot|chatbot)\b/ },
  { kind: 'thanks', re: /^(thanks+|thank (you|u)( so much| very much| a lot)?|thx|ty|tq|tnx|much appreciated|appreciate it)\b/ },
  { kind: 'thanks', re: /^(ok+|okay+|okie|k|kk|fine|cool|great|nice|good|awesome|perfect|alright|all right|sure|yes|yeah|yep|no|nope|got it|understood|i see|i understand|makes sense|clear|noted|right)\b/ },
  { kind: 'bye', re: /^(bye+|goodbye|good bye|see you|see ya|later|good night|take care)\b/ },
];

/** Words that may surround the phrases without making it a real question. */
const FILLER = /^(please|pls|plz|sir|madam|mam|maam|bro|dear|tutor|there|again|then|now|so|and|but|well|also|just|actually|oh|ah|hmm+|um+|you|u|too|for|me|the|a|very|much|lot|today|now|here)\b/;

/**
 * The kind of conversational turn, or null when the message has anything
 * else in it. The strongest kind wins: capability > greeting > bye > thanks.
 */
export function classifySmallTalk(text: string): SmallTalkKind | null {
  let rest = text.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/['’]/g, '')
    .replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!rest || rest.length > 120) return null;
  const kinds = new Set<SmallTalkKind>();
  for (let guard = 0; rest && guard < 20; guard++) {
    const filler = FILLER.exec(rest);
    if (filler) { rest = rest.slice(filler[0].length).trim(); continue; }
    const hit = PHRASES.find((p) => p.re.test(rest));
    if (!hit) return null;
    kinds.add(hit.kind);
    rest = rest.replace(hit.re, '').trim();
  }
  if (rest || !kinds.size) return null;
  for (const k of ['capability', 'greeting', 'bye', 'thanks'] as SmallTalkKind[]) if (kinds.has(k)) return k;
  return null;
}

/** The fixed reply for each kind. */
export function smallTalkReply(kind: SmallTalkKind, lessonTitle: string): string {
  const here = lessonTitle ? `"${lessonTitle}"` : 'this lesson';
  switch (kind) {
    case 'capability':
      return (
        "I'm the AI tutor for this course. I answer only from the course's own lessons, and I show where each answer " +
        `comes from. I can explain something from ${here}, summarise a lesson or the whole course, or tell you where a ` +
        'topic is covered. Try one of the questions below.'
      );
    case 'thanks':
      return `You're welcome! Ask me anything else about ${here} whenever you like.`;
    case 'bye':
      return 'Bye for now! Come back any time you have a question about this course.';
    default:
      return `Hi! Ask me anything about ${here}, for example one of the questions below.`;
  }
}

/**
 * 2–3 questions to suggest, built only from titles (no model call): a
 * summary of this lesson, then up to two of its section titles, else the
 * course. Each ≤ 90 characters.
 */
export function smallTalkFollowups(lessonTitle: string, sections: string[]): string[] {
  const out = ['Summarise this lesson'];
  const seen = new Set<string>();
  for (const raw of sections) {
    const title = raw.replace(/[<>[\]]/g, '').replace(/\s+/g, ' ').trim();
    const key = title.toLowerCase();
    if (!title || seen.has(key) || key === lessonTitle.trim().toLowerCase()) continue;
    seen.add(key);
    const q = `What does the lesson say about ${title}?`;
    if (q.length <= 90) out.push(q);
    if (out.length >= 3) break;
  }
  if (out.length < 3) out.push('What is this course about?');
  return out.slice(0, 3);
}
