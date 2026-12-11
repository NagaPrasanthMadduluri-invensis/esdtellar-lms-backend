-- 0114_course_learning_objectives_backfill.sql
--
-- Owner request 2026-12-11: every existing course gets learning objectives
-- (courses.learning_objectives, 0105). Written from each course's
-- description. Matched by public_id, so on any database without these
-- courses it changes nothing. Only fills a course whose objectives are still
-- empty: an admin's own objectives are never overwritten. Idempotent.

UPDATE courses c
   SET learning_objectives = v.objectives
  FROM (VALUES
  ('e28d5f67-88fa-4dfb-a2dc-1ffdf4be5c66'::uuid, '["Run a discovery conversation that uncovers the customer''s real needs", "Qualify opportunities so effort goes to deals that can close", "Handle objections and negotiate on value instead of price", "Keep an honest, up-to-date pipeline in the CRM"]'::jsonb),
  ('cecbc420-caf9-4b7b-8fdb-81d28fc66285'::uuid, '["Write code that defends against the OWASP Top 10 risks", "Review code for security and quality issues before it merges", "Use a Git workflow that keeps the main branch deployable", "Design predictable APIs and back them with automated tests"]'::jsonb),
  ('c190e941-e907-45ae-b528-05804215093c'::uuid, '["Set priorities that match your goals", "Plan your week in realistic time blocks", "Protect focus time from interruptions", "Use simple time-management tools from your first day back at work"]'::jsonb),
  ('fe6d3c54-5a86-4b09-93b8-8d880dafa011'::uuid, '["Write and run simple Python scripts", "Load and clean a spreadsheet with pandas", "Summarise data in a few lines of code", "Replace a repetitive Excel task with a reusable script"]'::jsonb),
  ('740f3981-4b68-4e64-ab9a-be7289a8aeb7'::uuid, '["Choose the right chart for the question being asked", "Design a chart so its message is clear at a glance", "Spot and avoid misleading chart techniques", "Present data to a non-technical audience with confidence"]'::jsonb),
  ('d9bbc1aa-fe7b-499c-b1ec-e41b31abf658'::uuid, '["Explain what diversity, equity and inclusion mean in practice", "Recognise how unconscious bias shapes everyday decisions", "Take everyday actions that help colleagues feel included", "Respond constructively when you see exclusion at work"]'::jsonb),
  ('bd0d396c-132e-4036-b9c9-5d916c150765'::uuid, '["Plan a message around its audience and purpose", "Listen actively and check your understanding", "Handle difficult conversations without damaging the relationship", "Write clearer emails and run more focused meetings"]'::jsonb),
  ('83cc7e29-b4ad-41a4-930c-613c5fdf1299'::uuid, '["Read and interpret a profit and loss statement", "Build a team budget and track spending against it", "Judge whether a spending decision is worth it", "Talk about your team''s numbers with finance colleagues"]'::jsonb),
  ('d8742435-4229-4e39-90f4-7dda4c96c7d4'::uuid, '["Describe each stage of a supply chain from supplier to customer", "Explain how inventory and demand planning work together", "Use key measures to judge whether operations are healthy", "Spot common causes of delays and stock problems"]'::jsonb),
  ('58e64abd-c917-470a-bc16-2dd3335334a1'::uuid, '["Explain what cloud computing is and why organisations use it", "Tell apart the IaaS, PaaS and SaaS service models", "Compare the main cloud providers at a high level", "Apply the basics of cloud security and cost control"]'::jsonb),
  ('c3b48dd3-369c-4300-a107-ceaca168a302'::uuid, '["Set clear goals your team understands and owns", "Build the trust that lets people speak up", "Run regular check-ins that keep performance on track", "Hold people accountable fairly and consistently"]'::jsonb),
  ('9ba137f0-1e5e-4cd2-832b-4b19f555fcbf'::uuid, '["Run a simple, structured coaching conversation", "Give feedback that is specific, timely and kind", "Make development a regular part of one-to-ones", "Help people find their own solutions instead of handing them answers"]'::jsonb),
  ('77ce1353-f720-4226-b541-1a315db3f53f'::uuid, '["Recognise what counts as a bribe in any form", "Apply the rules on gifts, hospitality and facilitation payments", "Refuse an improper request confidently", "Report a bribery or corruption concern safely"]'::jsonb),
  ('8b59e9cd-15f3-4c8c-a928-5b6da53077ea'::uuid, '["Explain the main obligations under Singapore''s PDPA", "Collect, use and share personal data with proper consent", "Handle personal data securely in everyday work", "Know what to do if a data breach happens"]'::jsonb),
  ('42f98882-49ff-4ae6-9fcb-f402f0aea7ab'::uuid, '["Follow the unwritten rules of professional behaviour at work", "Respect shared spaces and colleagues'' time", "Communicate courteously in person, by email and in meetings", "Help keep a productive and pleasant work environment"]'::jsonb),
  ('69d11b04-8d0f-47a4-90ee-99525c497e41'::uuid, '["Recognise sexual harassment in all its forms", "Understand how far the \"workplace\" extends under the law", "Act confidently whether you are affected or a bystander", "Know how to report a complaint and what happens next"]'::jsonb)
  ) AS v (public_id, objectives)
 WHERE c.public_id = v.public_id
   AND (c.learning_objectives IS NULL OR c.learning_objectives = '[]'::jsonb);
