import { isQuarantineFileName, isQuarantineHeading, QuarantineTracker } from './quarantine';

describe('answer-key quarantine', () => {
  it.each([
    'Answer key', 'Answers', 'ANSWERS', 'Solutions', 'Solutions to chapter 3', 'Solution:', 'Marking scheme',
    'Rubric', 'Grading rubric', "Instructor's notes", 'Instructor guide', 'Facilitator notes', '3. Answer Key', 'A) Answers',
  ])('treats "%s" as a quarantine heading', (h) => expect(isQuarantineHeading(h)).toBe(true));

  it.each([
    'Answering customer calls', 'Solution architecture overview', 'Core concepts', 'Why rubrics are used in this course and how',
    '', 'The answers you give to customers should always be polite and consistent, even when they are wrong about it',
  ])('keeps "%s"', (h) => expect(isQuarantineHeading(h)).toBe(false));

  it('matches file and resource names anywhere in the name', () => {
    expect(isQuarantineFileName('Module-3_answer_key.pdf')).toBe(true);
    expect(isQuarantineFileName('handbook.pdf', 'Instructor Guide')).toBe(true);
    expect(isQuarantineFileName('solutions.txt')).toBe(true);
    expect(isQuarantineFileName('rubric-v2.docx')).toBe(true);
    expect(isQuarantineFileName('handbook.pdf', 'Employee handbook')).toBe(false);
    expect(isQuarantineFileName(null, undefined)).toBe(false);
  });

  it('stays on through sub-headings and stops at the next heading of the same rank', () => {
    const t = new QuarantineTracker();
    expect(t.heading('Introduction', 2)).toBe(false);
    expect(t.heading('Answer key', 2)).toBe(true);
    expect(t.heading('Question 1', 1)).toBe(true); // lower rank: still inside
    expect(t.heading('Next chapter', 2)).toBe(false);
    expect(t.active).toBe(false);
    expect(t.heading('Solutions', 24)).toBe(true);
    expect(t.heading('Body-sized line', 11)).toBe(true);
    expect(t.heading('A big new heading', 24)).toBe(false);
  });
});
