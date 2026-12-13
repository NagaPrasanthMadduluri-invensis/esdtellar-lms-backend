import type { PlaybookGoal } from './assistant-tools';

/**
 * The motivation playbook (v2 docs/ai-tutor/06 §5): fixed, reviewed text in
 * code. The assistant may recommend only these practices, each tied to the
 * data signal that makes the advice specific. Changing this text is a code
 * review, never a prompt tweak (A10).
 */
export interface PlaybookPractice {
  key: string;
  practice: string;
  how: string;
  /** The signal in engagement_patterns / reports that says when it fits. */
  signal: string;
  goals: PlaybookGoal[];
  /** Needs an org feature that may be switched off. */
  needs?: 'community' | 'leaderboard';
}

export const PLAYBOOK: PlaybookPractice[] = [
  {
    key: 'deadlines',
    practice: 'Clear deadlines with early reminders',
    how: 'Give every mandatory course a due date and send a friendly reminder a week before it, not on the day.',
    signal: 'overdue load and how many finish after a reminder',
    goals: ['finish_mandatory', 're_engage', 'general'],
  },
  {
    key: 'weekly_goals',
    practice: 'Small weekly goals and streaks',
    how: 'Suggest one short lesson a week; celebrate people who keep a weekly streak.',
    signal: 'how many of the last four weeks people learned in',
    goals: ['build_habit', 're_engage', 'general'],
  },
  {
    key: 'manager_checkins',
    practice: 'Manager check-ins',
    how: 'Ask managers to spend two minutes in their team meeting on what the team is learning, with support, not pressure.',
    signal: 'team progress by department',
    goals: ['finish_mandatory', 'build_habit', 'general'],
  },
  {
    key: 'recognition',
    practice: 'Recognition and kudos for completions',
    how: 'Thank people for finishing courses and celebrate team milestones; recognition is positive and opt-in.',
    signal: 'completions and certificates in the period',
    goals: ['recognise', 'build_habit', 'general'],
    needs: 'leaderboard',
  },
  {
    key: 'protected_time',
    practice: 'Learning time protected in the calendar',
    how: 'Agree a regular learning slot at the time people already learn most, and keep meetings out of it.',
    signal: 'the days and times people complete lessons',
    goals: ['build_habit', 'finish_mandatory', 'general'],
  },
  {
    key: 'relevance',
    practice: 'Relevance: link courses to job roles and skills',
    how: 'Explain in the assignment note why the course matters for the role and which skill it builds.',
    signal: 'skills gaps and completion by job role',
    goals: ['re_engage', 'general'],
  },
  {
    key: 'choice',
    practice: 'Choice: optional courses next to mandatory ones',
    how: 'Offer a few optional courses people can pick themselves alongside the required ones.',
    signal: 'catalogue use and self-enrolment',
    goals: ['build_habit', 're_engage', 'general'],
  },
  {
    key: 'short_lessons',
    practice: 'Short lessons for busy teams',
    how: 'Split long lessons into parts of ten minutes or less; busy teams drop off on long lessons.',
    signal: 'drop-off on long lessons',
    goals: ['finish_mandatory', 're_engage', 'general'],
  },
  {
    key: 'social',
    practice: 'Social learning in community groups',
    how: 'Open a community discussion for the course where people can ask questions and share tips.',
    signal: 'community activity',
    goals: ['build_habit', 're_engage', 'general'],
    needs: 'community',
  },
  {
    key: 'milestones',
    practice: 'Celebrate team milestones',
    how: 'When a team reaches a completion milestone, say so in a positive announcement without naming anyone who is behind.',
    signal: 'completion by department',
    goals: ['recognise', 'finish_mandatory', 'general'],
  },
];

/** Never recommended, whatever the question (A10). */
export const PLAYBOOK_NEVER = [
  'shaming or naming slow learners publicly',
  'threats or consequences framed as motivation',
  'fake scarcity or fake urgency',
  'monitoring presented as motivation',
  "pressure through managers' names",
];

export function playbookFor(goal: PlaybookGoal, features: { community: boolean; leaderboard: boolean }): PlaybookPractice[] {
  return PLAYBOOK.filter((p) => p.goals.includes(goal))
    .filter((p) => (p.needs === 'community' ? features.community : p.needs === 'leaderboard' ? features.leaderboard : true));
}
