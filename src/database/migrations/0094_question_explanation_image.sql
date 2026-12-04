-- Optional explanation (shown after submit) and one picture per question.
ALTER TABLE assessment_questions ADD COLUMN IF NOT EXISTS explanation text;
ALTER TABLE assessment_questions ADD COLUMN IF NOT EXISTS image_url text;
