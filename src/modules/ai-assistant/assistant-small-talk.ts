import { classifySmallTalk, type SmallTalkKind } from '@/modules/ai-tutor/tutor-small-talk';

/**
 * "Hi, how are you", "thanks", "what can you do": a friendly fixed reply, with
 * no model call and no allowance used. The owner's "Hi, HOw are you" got "The
 * reports can't answer that yet" (production, 2026-12-13). The detector is the
 * tutor's: the WHOLE message must be small talk, so "Hi, who is overdue?" is
 * still a question.
 */
export function assistantSmallTalk(message: string, inConversation: boolean): SmallTalkKind | null {
  // "Yes" or "no" inside a chat answers what was said before it: that goes to the planner.
  if (inConversation && /^\W*(yes|yeah|yep|sure|no|nope)\b/i.test(message)) return null;
  return classifySmallTalk(message);
}

export function assistantSmallTalkReply(kind: SmallTalkKind, message: string, can: string[]): string {
  switch (kind) {
    case 'capability':
      return `I'm the AI assistant for learning admins. I read your own reports and explain them in plain words; I never change or send anything. I can show:\n\n${can.map((c) => `- ${c}`).join('\n')}`;
    case 'thanks':
      return "You're welcome! Ask me anything else about learning in your organisation.";
    case 'bye':
      return 'Bye for now! Your chats are kept in History for 30 days.';
    default:
      return /how are (you|u)\b/i.test(message)
        ? "Hi! I'm doing well, thanks for asking. What would you like to know about learning in your organisation?"
        : 'Hi! What would you like to know about learning in your organisation?';
  }
}
