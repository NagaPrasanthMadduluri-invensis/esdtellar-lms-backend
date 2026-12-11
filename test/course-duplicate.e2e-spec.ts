/**
 * Duplicate a course (brief item 11, specs/course-duplicate.md):
 * POST /api/admin/courses/:id/duplicate copies a course's content into a new
 * draft in one transaction, never its learners; stored files are shared and
 * every delete checks references first (0113).
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import type { NestExpressApplication } from '@nestjs/platform-express';

import { R2StorageService } from '@/modules/media/storage/r2-storage.service';
import { ScormStorageService } from '@/modules/scorm/storage/scorm-storage.service';

import { createTestApp } from './app';
import { dbQuery, fixtures, newPerson, RUNTIME, signIn, uniq, type Agent } from './helpers';
import { assign, limitedAdmin, PNG_1X1 } from './support/2';
import { makeSession } from './support/3';

type Row = Record<string, unknown>;

/**
 * A course's content, with every id replaced by its position, so an original
 * and its copy compare equal exactly when structure and content match.
 */
async function snapshot(courseId: number) {
  const [course] = await dbQuery(
    `SELECT description, thumbnail_url, category, is_mandatory, expiry_months, tags, feedback_enabled,
            feedback_template_id, self_enrol, certificate_enabled, learning_objectives, available_from,
            available_until, enrolment_requires_approval, seat_limit
       FROM courses WHERE id = $1`, [courseId]);
  const modules = await dbQuery('SELECT id, title, description, sort_order, is_active FROM course_modules WHERE course_id = $1 ORDER BY sort_order, id', [courseId]);
  const moduleIndex = new Map(modules.map((m: Row, i) => [m.id, i]));
  const lessons = await dbQuery(
    `SELECT id, module_id, title, description, content_type, content_url, video_key, caption_key,
            video_duration_seconds, document_key, document_name, document_mime, document_size_bytes,
            duration_minutes, body_html, completion_method, completion_threshold, sort_order, is_preview,
            is_active, scorm_package_id
       FROM lessons WHERE course_id = $1 ORDER BY sort_order, id`, [courseId]);
  const lessonIndex = new Map(lessons.map((l: Row, i) => [l.id, i]));
  const resources = await dbQuery(
    `SELECT lr.lesson_id, lr.title, lr.resource_type, lr.source, lr.file_key, lr.file_name, lr.file_size_bytes,
            lr.mime_type, lr.url, lr.sort_order
       FROM lesson_resources lr JOIN lessons l ON l.id = lr.lesson_id
      WHERE l.course_id = $1 ORDER BY lr.sort_order, lr.id`, [courseId]);
  const courseResources = await dbQuery(
    `SELECT title, resource_type, source, file_key, file_name, file_size_bytes, mime_type, url, sort_order
       FROM course_resources WHERE course_id = $1 ORDER BY sort_order, id`, [courseId]);
  const assessments = await dbQuery('SELECT id, title, description, passing_score, link_type, module_id, lesson_id, is_active FROM assessments WHERE course_id = $1 ORDER BY id', [courseId]);
  const assessmentIndex = new Map(assessments.map((a: Row, i) => [a.id, i]));
  const questions = await dbQuery(
    `SELECT q.id, q.assessment_id, q.question_text, q.question_type, q.correct_answer, q.marks, q.sort_order,
            q.explanation, q.image_url, q.model_answer, q.max_length
       FROM assessment_questions q JOIN assessments a ON a.id = q.assessment_id
      WHERE a.course_id = $1 ORDER BY a.id, q.sort_order, q.id`, [courseId]);
  const questionIndex = new Map(questions.map((q: Row, i) => [q.id, i]));
  const options = await dbQuery(
    `SELECT o.question_id, o.option_text, o.is_correct, o.correct_position
       FROM assessment_options o JOIN assessment_questions q ON q.id = o.question_id
       JOIN assessments a ON a.id = q.assessment_id
      WHERE a.course_id = $1 ORDER BY a.id, q.sort_order, q.id, o.id`, [courseId]);
  const skills = await dbQuery('SELECT skill_id, level FROM course_skills WHERE course_id = $1 ORDER BY skill_id', [courseId]);
  const [{ completion_rule: rule }] = await dbQuery('SELECT completion_rule FROM courses WHERE id = $1', [courseId]);
  const drop = (r: Row, ...keys: string[]): Row => Object.fromEntries(Object.entries(r).filter(([k]) => !keys.includes(k)));
  return {
    course,
    modules: modules.map((m) => drop(m, 'id')),
    lessons: lessons.map((l): Row => ({ ...drop(l, 'id'), module_id: l.module_id === null ? null : moduleIndex.get(l.module_id) })),
    resources: resources.map((r) => ({ ...r, lesson_id: lessonIndex.get(r.lesson_id) })),
    courseResources,
    assessments: assessments.map((a) => ({
      ...drop(a, 'id'),
      module_id: a.module_id === null ? null : moduleIndex.get(a.module_id),
      lesson_id: a.lesson_id === null ? null : lessonIndex.get(a.lesson_id),
    })),
    questions: questions.map((q): Row => ({ ...drop(q, 'id'), assessment_id: assessmentIndex.get(q.assessment_id) })),
    options: options.map((o) => ({ ...o, question_id: questionIndex.get(o.question_id) })),
    skills,
    rule: rule === null ? null : {
      ...rule,
      assessments: Array.isArray(rule.assessments)
        ? rule.assessments.map((r: { assessment_id: number }) => ({ ...r, assessment_id: assessmentIndex.get(r.assessment_id) }))
        : rule.assessments,
    },
  };
}

/** Row counts across every table a copy writes, for the rollback check. */
async function contentCounts() {
  const [row] = await dbQuery(`SELECT
    (SELECT COUNT(*) FROM courses)::int AS courses,
    (SELECT COUNT(*) FROM course_modules)::int AS modules,
    (SELECT COUNT(*) FROM lessons)::int AS lessons,
    (SELECT COUNT(*) FROM lesson_resources)::int AS lesson_resources,
    (SELECT COUNT(*) FROM course_resources)::int AS course_resources,
    (SELECT COUNT(*) FROM assessments)::int AS assessments,
    (SELECT COUNT(*) FROM assessment_questions)::int AS questions,
    (SELECT COUNT(*) FROM assessment_options)::int AS options,
    (SELECT COUNT(*) FROM course_skills)::int AS skills,
    (SELECT COUNT(*) FROM activity_log WHERE type = 'course_duplicated')::int AS activity`);
  return row;
}

describe('duplicate a course', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let adminA: Agent;
  let adminB: Agent;
  /** R2 keys the app tried to delete (no R2 in tests; the call is the evidence). */
  const deletedKeys: string[] = [];
  /** SCORM package directories the app tried to remove. */
  const removedPackages: string[] = [];

  beforeAll(async () => {
    app = await createTestApp();
    adminA = await signIn(app, fx.A.admin);
    adminB = await signIn(app, fx.B.admin);
    const r2 = app.get(R2StorageService, { strict: false });
    jest.spyOn(r2, 'deleteObject').mockImplementation(async (key: string) => { deletedKeys.push(key); });
    const scormStorage = app.get(ScormStorageService, { strict: false });
    jest.spyOn(scormStorage, 'remove').mockImplementation(async (loc: { packageDir: string }) => { removedPackages.push(loc.packageDir); });
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    await app.close();
  });

  const thumbFile = (url: string) => join(RUNTIME, 'uploads', 'course-thumbnails', url.split('/').pop() as string);

  /**
   * A course using every part a copy carries: settings, two modules, a text
   * lesson, a video lesson with stored keys, a document lesson with a
   * completion method, a SCORM lesson, a staged lesson, lesson and course
   * files, three placed assessments (MCQ, ordering, free text), skills, a
   * completion rule naming an assessment, and learner activity that must NOT
   * be copied.
   */
  async function richCourse() {
    const thumb = await adminA.post('/api/admin/media/course-thumbnail').attach('image', PNG_1X1, { filename: 'c.png', contentType: 'image/png' }).expect(200);
    const questionImage = await adminA.post('/api/admin/media/course-thumbnail').attach('image', PNG_1X1, { filename: 'q.png', contentType: 'image/png' }).expect(200);
    const name = uniq('Rich course');
    const c = await adminA.post('/api/admin/courses').send({
      name, description: 'All the parts', category: 'Technical', tags: 'excel, data', thumbnail_url: thumb.body.url,
      certificate_enabled: false, learning_objectives: ['Build a pivot table', 'Explain a lookup'],
      available_from: '2026-01-01', available_until: '2030-12-31', enrolment_requires_approval: true, seat_limit: 25,
      self_enrol: true, is_active: true,
    }).expect(201);
    const id = c.body.course.id as number;
    const m1 = (await adminA.post(`/api/admin/courses/${id}/modules`).send({ title: 'Basics' }).expect(201)).body.module.id as number;
    const m2 = (await adminA.post(`/api/admin/courses/${id}/modules`).send({ title: 'Advanced', description: 'Harder' }).expect(201)).body.module.id as number;

    const text = (await adminA.post(`/api/admin/modules/${m1}/lessons`).send({
      title: 'Read me', content_type: 'text', body_html: `<p>Hello <strong>there</strong></p><img src="${questionImage.body.url}">`, duration_minutes: 5,
      completion_method: 'manual',
    }).expect(201)).body.lesson.id as number;

    const key = (kind: string, ext: string) => `lessons/${text}/${kind}/${randomUUID()}.${ext}`;
    const video = { video: key('video', 'mp4'), captions: key('captions', 'vtt') };
    const doc = key('document', 'pdf');
    const resourceKey = key('resource', 'pdf');
    const courseFileKey = `lessons/documents/incoming/${randomUUID()}.pdf`;
    const pkgDir = randomUUID();
    const [pkg] = await dbQuery<{ id: number }>(
      `INSERT INTO scorm_packages (title, version, entry_point, package_dir, organization_id, created_by, duration_minutes, claimed_at)
       VALUES ($1, '1.2', 'index.html', $2, $3, $4, 20, now()) RETURNING id`, [uniq('Pkg'), pkgDir, fx.A.id, fx.A.admin.id]);

    const insertLesson = async (moduleId: number | null, values: Row) => {
      const cols = Object.keys(values);
      const [row] = await dbQuery<{ id: number }>(
        `INSERT INTO lessons (organization_id, course_id, module_id, ${cols.join(', ')})
         VALUES ($1, $2, $3, ${cols.map((_, i) => `$${i + 4}`).join(', ')}) RETURNING id`,
        [fx.A.id, id, moduleId, ...Object.values(values)]);
      return row.id;
    };
    const videoLesson = await insertLesson(m1, {
      title: 'Watch', content_type: 'video', video_key: video.video, caption_key: video.captions, video_duration_seconds: 300,
      completion_method: 'viewed_percent', completion_threshold: 90, sort_order: 2, is_preview: 1,
    });
    const docLesson = await insertLesson(m2, {
      title: 'Handbook', content_type: 'document', document_key: doc, document_name: 'h.pdf', document_mime: 'application/pdf',
      document_size_bytes: 1234, duration_minutes: 15, completion_method: 'time_spent', completion_threshold: 3, sort_order: 1,
    });
    const scormLesson = await insertLesson(m2, { title: 'Package', content_type: 'scorm', scorm_package_id: pkg.id, duration_minutes: 20, sort_order: 2 });
    await insertLesson(null, { title: 'Staged draft', content_type: 'link', content_url: 'https://example.test/s', duration_minutes: 2, sort_order: 1, is_active: 0 });

    await dbQuery(
      `INSERT INTO lesson_resources (organization_id, lesson_id, title, resource_type, source, file_key, file_name, file_size_bytes, mime_type, sort_order)
       VALUES ($1, $2, 'Slides', 'pdf', 'upload', $3, 's.pdf', 99, 'application/pdf', 1)`, [fx.A.id, docLesson, resourceKey]);
    await dbQuery(
      `INSERT INTO lesson_resources (organization_id, lesson_id, title, resource_type, source, url, sort_order)
       VALUES ($1, $2, 'Spec', 'link', 'link', 'https://example.test/spec', 2)`, [fx.A.id, docLesson]);
    await dbQuery(
      `INSERT INTO course_resources (organization_id, course_id, title, resource_type, source, file_key, file_name, file_size_bytes, mime_type, sort_order)
       VALUES ($1, $2, 'Glossary', 'pdf', 'upload', $3, 'g.pdf', 77, 'application/pdf', 1)`, [fx.A.id, id, courseFileKey]);
    await dbQuery(
      `INSERT INTO course_resources (organization_id, course_id, title, resource_type, source, url, sort_order)
       VALUES ($1, $2, 'Reading list', 'link', 'link', 'https://example.test/reading', 2)`, [fx.A.id, id]);

    const final = (await adminA.post(`/api/admin/courses/${id}/assessments`).send({ title: 'Final', passing_score: 70 }).expect(201)).body.assessment;
    await adminA.post(`/api/admin/assessments/${final.id}/questions`).send({
      question_text: 'Pick the lookup', question_type: 'mcq', explanation: 'Because.', image_url: questionImage.body.url,
      options: [{ option_text: 'VLOOKUP', is_correct: true }, { option_text: 'SUM' }],
    }).expect(201);
    await adminA.post(`/api/admin/assessments/${final.id}/questions`).send({
      question_text: 'Order the steps', question_type: 'ordering',
      options: [{ option_text: 'Plan', correct_position: 1 }, { option_text: 'Build', correct_position: 2 }, { option_text: 'Ship', correct_position: 3 }],
    }).expect(201);
    const quiz = (await adminA.post(`/api/admin/courses/${id}/assessments`).send({ title: 'Lesson check', passing_score: 50 }).expect(201)).body.assessment;
    await adminA.post(`/api/admin/assessments/${quiz.id}/questions`).send({
      question_text: 'Explain a pivot table', question_type: 'freetext', model_answer: 'It summarises.', max_length: 400,
    }).expect(201);
    const moduleQuiz = (await adminA.post(`/api/admin/courses/${id}/assessments`).send({ title: 'Module check' }).expect(201)).body.assessment;
    await dbQuery("UPDATE assessments SET link_type = 'lesson', lesson_id = $1, module_id = NULL WHERE id = $2", [docLesson, quiz.id]);
    await dbQuery("UPDATE assessments SET link_type = 'module', module_id = $1, lesson_id = NULL WHERE id = $2", [m2, moduleQuiz.id]);
    await dbQuery("UPDATE assessments SET link_type = 'course', module_id = NULL, lesson_id = NULL WHERE id = $1", [final.id]);

    await adminA.put(`/api/admin/courses/${id}`).send({
      name, completion_rule: { lessons: { percent: 80 }, assessments: [{ assessment_id: final.id, min_score: 75 }, { assessment_id: quiz.id }] },
    }).expect(200);

    const skills: { id: number }[] = [];
    for (const n of [uniq('Skill one'), uniq('Skill two')]) {
      const [s] = await dbQuery<{ id: number }>('INSERT INTO skills (organization_id, name, slug) VALUES ($1, $2, $3) RETURNING id', [fx.A.id, n, n.toLowerCase()]);
      skills.push(s);
    }
    for (const [i, s] of skills.entries()) {
      await dbQuery('INSERT INTO course_skills (course_id, skill_id, level) VALUES ($1, $2, $3)', [id, s.id, i === 0 ? 'advanced' : 'beginner']);
    }

    // Learner activity, none of which may follow the copy.
    const learner = await newPerson(adminA, fx.A);
    const asker = await newPerson(adminA, fx.A);
    await assign(adminA, id, [learner.id]);
    await dbQuery('INSERT INTO user_lesson_completions (organization_id, user_id, lesson_id) VALUES ($1, $2, $3)', [fx.A.id, learner.id, text]);
    await dbQuery('INSERT INTO lesson_views (organization_id, user_id, lesson_id) VALUES ($1, $2, $3)', [fx.A.id, learner.id, docLesson]);
    await dbQuery('INSERT INTO course_completions (organization_id, user_id, course_id) VALUES ($1, $2, $3)', [fx.A.id, learner.id, id]);
    await dbQuery('INSERT INTO course_enrolment_requests (organization_id, course_id, user_id) VALUES ($1, $2, $3)', [fx.A.id, id, asker.id]);

    return {
      id, name, publicId: c.body.course.public_id as string, thumbUrl: thumb.body.url as string, imageUrl: questionImage.body.url as string,
      keys: { ...video, doc, resourceKey, courseFileKey }, pkg: { id: pkg.id, dir: pkgDir },
      lessons: { text, videoLesson, docLesson, scormLesson }, assessments: { final: final.id, quiz: quiz.id }, learner,
    };
  }

  describe('the copy', () => {
    it('is a draft "Copy of ..." with identical structure and content, and no learners', async () => {
      const src = await richCourse();
      const before = await snapshot(src.id);
      const activityBefore = await dbQuery("SELECT COUNT(*)::int AS n FROM activity_log WHERE type = 'course_duplicated' AND organization_id = $1", [fx.A.id]);

      // By UUID.
      const r = await adminA.post(`/api/admin/courses/${src.publicId}/duplicate`).expect(201);
      const copy = r.body.course;
      expect(copy).toEqual(expect.objectContaining({
        name: `Copy of ${src.name}`, is_active: false, archived_at: null, certificate_enabled: false,
        learning_objectives: ['Build a pivot table', 'Explain a lookup'], seat_limit: 25, enrolment_requires_approval: true,
        available_from: '2026-01-01', available_until: '2030-12-31', tags: 'excel, data', category: 'Technical',
        thumbnail_url: src.thumbUrl, enrolled_count: 0, pending_requests_count: 0,
      }));
      expect(copy.public_id).toMatch(/^[0-9a-f-]{36}$/);
      expect(copy.public_id).not.toBe(src.publicId);
      expect(copy.id).not.toBe(src.id);
      await adminA.get(`/api/admin/courses/${copy.public_id}`).expect(200);

      // Structure and content: identical once ids are positions.
      const after = await snapshot(copy.id);
      expect(after).toEqual(before);
      expect(after.lessons.map((l) => l.title)).toEqual(['Read me', 'Handbook', 'Staged draft', 'Watch', 'Package']);
      expect(after.questions.find((q) => q.question_type === 'freetext')).toEqual(expect.objectContaining({ model_answer: 'It summarises.', max_length: 400 }));
      expect(after.options.filter((o) => o.correct_position !== null).map((o) => [o.option_text, o.correct_position])).toEqual([['Plan', 1], ['Build', 2], ['Ship', 3]]);
      expect(after.skills).toHaveLength(2);

      // The rule names the COPIED assessments, which belong to the copy.
      const [{ completion_rule: rule }] = await dbQuery('SELECT completion_rule FROM courses WHERE id = $1', [copy.id]);
      const copyAssessments = (await dbQuery<{ id: number }>('SELECT id FROM assessments WHERE course_id = $1', [copy.id])).map((a) => a.id);
      expect(rule.lessons).toEqual({ percent: 80 });
      expect(rule.assessments).toHaveLength(2);
      for (const req of rule.assessments) expect(copyAssessments).toContain(req.assessment_id);
      expect(rule.assessments[0].min_score).toBe(75);

      // Every new row is the caller's org, with fresh public ids.
      const orgs = await dbQuery(`SELECT DISTINCT organization_id FROM (
          SELECT organization_id FROM course_modules WHERE course_id = $1
          UNION ALL SELECT organization_id FROM lessons WHERE course_id = $1
          UNION ALL SELECT organization_id FROM assessments WHERE course_id = $1
          UNION ALL SELECT organization_id FROM course_resources WHERE course_id = $1) x`, [copy.id]);
      expect(orgs).toEqual([{ organization_id: fx.A.id }]);
      const sharedPublicIds = await dbQuery(
        'SELECT 1 FROM lessons a JOIN lessons b ON a.public_id = b.public_id WHERE a.course_id = $1 AND b.course_id = $2', [copy.id, src.id]);
      expect(sharedPublicIds).toHaveLength(0);

      // Nothing about people follows.
      const people = await dbQuery(`SELECT
        (SELECT COUNT(*) FROM user_course_assignments WHERE course_id = $1)::int AS assignments,
        (SELECT COUNT(*) FROM course_enrolment_requests WHERE course_id = $1)::int AS requests,
        (SELECT COUNT(*) FROM course_completions WHERE course_id = $1)::int AS completions,
        (SELECT COUNT(*) FROM certificates WHERE course_id = $1)::int AS certificates,
        (SELECT COUNT(*) FROM course_feedback WHERE course_id = $1)::int AS feedback,
        (SELECT COUNT(*) FROM user_lesson_completions c JOIN lessons l ON l.id = c.lesson_id WHERE l.course_id = $1)::int AS lesson_completions,
        (SELECT COUNT(*) FROM lesson_views v JOIN lessons l ON l.id = v.lesson_id WHERE l.course_id = $1)::int AS views,
        (SELECT COUNT(*) FROM user_assessment_attempts t JOIN assessments a ON a.id = t.assessment_id WHERE a.course_id = $1)::int AS attempts`, [copy.id]);
      expect(people).toEqual([{ assignments: 0, requests: 0, completions: 0, certificates: 0, feedback: 0, lesson_completions: 0, views: 0, attempts: 0 }]);
      // ...and the original kept its own.
      expect(await dbQuery('SELECT 1 FROM user_course_assignments WHERE course_id = $1', [src.id])).toHaveLength(1);

      // A draft: no learner sees it in the catalogue.
      const learnerAgent = await signIn(app, src.learner);
      const catalogue = await learnerAgent.get('/api/learner/catalogue').expect(200);
      expect(JSON.stringify(catalogue.body)).not.toContain(copy.public_id);

      // One Activity Log row.
      const activity = await dbQuery("SELECT title, detail, subject_id FROM activity_log WHERE type = 'course_duplicated' AND organization_id = $1 ORDER BY id DESC", [fx.A.id]);
      expect(activity.length).toBe(activityBefore[0].n + 1);
      expect(activity[0]).toEqual(expect.objectContaining({ title: 'Course duplicated', subject_id: copy.id }));
      expect(activity[0].detail).toContain(src.name);
    });

    it('works by numeric id, and a deleted assessment drops out of the copied rule', async () => {
      const c = await adminA.post('/api/admin/courses').send({ name: uniq('Plain') }).expect(201);
      const a1 = (await adminA.post(`/api/admin/courses/${c.body.course.id}/assessments`).send({ title: 'A1' }).expect(201)).body.assessment;
      await adminA.put(`/api/admin/courses/${c.body.course.id}`).send({ name: c.body.course.name, completion_rule: { assessments: [{ assessment_id: a1.id }] } }).expect(200);
      await dbQuery('DELETE FROM assessments WHERE id = $1', [a1.id]);
      const r = await adminA.post(`/api/admin/courses/${c.body.course.id}/duplicate`).expect(201);
      expect(r.body.course).toEqual(expect.objectContaining({ name: `Copy of ${c.body.course.name}`, is_active: false, completion_rule: { lessons: 'all', assessments: [] } }));
    });
  });

  describe('who may duplicate what', () => {
    it('needs manage_courses; another org gets 404; a learner 403', async () => {
      const c = await adminA.post('/api/admin/courses').send({ name: uniq('Guarded') }).expect(201);
      const noManage = (await limitedAdmin(app, adminA, fx.A, ['assign_learning'])).agent;
      await noManage.post(`/api/admin/courses/${c.body.course.id}/duplicate`).expect(403);
      await (await signIn(app, fx.A.learner)).post(`/api/admin/courses/${c.body.course.id}/duplicate`).expect(403);
      await adminB.post(`/api/admin/courses/${c.body.course.id}/duplicate`).expect(404);
      await adminA.post('/api/admin/courses/999999999/duplicate').expect(404);
      const manage = (await limitedAdmin(app, adminA, fx.A, ['manage_courses'])).agent;
      await manage.post(`/api/admin/courses/${c.body.course.public_id}/duplicate`).expect(201);
    });

    it('refuses a platform course and a session training with 422, writing nothing', async () => {
      const [platformCourse] = await dbQuery<{ id: number }>(
        "INSERT INTO courses (organization_id, name, is_active) VALUES ($1, $2, 1) RETURNING id", [fx.platform.id, uniq('Platform course')]);
      const session = await makeSession(adminA, fx.A);
      const before = await contentCounts();
      const p = await adminA.post(`/api/admin/courses/${platformCourse.id}/duplicate`).expect(422);
      expect(p.body.message).toMatch(/platform administrator/);
      const s = await adminA.post(`/api/admin/courses/${session.trainingCourseId}/duplicate`).expect(422);
      expect(s.body.message).toMatch(/session/);
      expect(await contentCounts()).toEqual(before);
    });
  });

  describe('the copy and the original are independent', () => {
    it('editing the copy never changes the original', async () => {
      const src = await richCourse();
      const before = await snapshot(src.id);
      const copy = (await adminA.post(`/api/admin/courses/${src.id}/duplicate`).expect(201)).body.course;
      const [copyText] = await dbQuery<{ id: number }>("SELECT id FROM lessons WHERE course_id = $1 AND title = 'Read me'", [copy.id]);
      const [copyQuestion] = await dbQuery<{ id: number }>(
        "SELECT q.id FROM assessment_questions q JOIN assessments a ON a.id = q.assessment_id WHERE a.course_id = $1 AND q.question_type = 'freetext'", [copy.id]);

      await adminA.put(`/api/admin/courses/${copy.id}`).send({ name: 'Renamed copy', is_active: true, tags: 'other', learning_objectives: ['New'], seat_limit: 3 }).expect(200);
      await adminA.put(`/api/admin/lessons/${copyText.id}`).send({ title: 'Edited', body_html: '<p>Changed</p>' }).expect(200);
      await adminA.put(`/api/admin/questions/${copyQuestion.id}`).send({ question_text: 'Changed?', question_type: 'freetext', model_answer: 'Different', max_length: 100 }).expect(200);
      const [copyModule] = await dbQuery<{ id: number }>("SELECT id FROM course_modules WHERE course_id = $1 AND title = 'Basics'", [copy.id]);
      await adminA.delete(`/api/admin/modules/${copyModule.id}`).expect(200);

      expect(await snapshot(src.id)).toEqual(before);
      const [orig] = await dbQuery('SELECT name, is_active FROM courses WHERE id = $1', [src.id]);
      expect(orig).toEqual({ name: src.name, is_active: 1 });
    });

    it('deleting the copy\'s lessons, files, picture and the copy itself leaves the original\'s files alone', async () => {
      const src = await richCourse();
      const copy = (await adminA.post(`/api/admin/courses/${src.id}/duplicate`).expect(201)).body.course;
      const before = await snapshot(src.id);
      const shared = [src.keys.video, src.keys.captions, src.keys.doc, src.keys.resourceKey, src.keys.courseFileKey];
      deletedKeys.length = 0;
      removedPackages.length = 0;

      // Each copied lesson (video, document with its resource file, SCORM).
      const copyLessons = await dbQuery<{ id: number }>('SELECT id FROM lessons WHERE course_id = $1', [copy.id]);
      const [copyResource] = await dbQuery<{ id: number }>(
        "SELECT lr.id FROM lesson_resources lr JOIN lessons l ON l.id = lr.lesson_id WHERE l.course_id = $1 AND lr.source = 'upload'", [copy.id]);
      await adminA.delete(`/api/admin/resources/${copyResource.id}`).expect(200);
      const [copyCourseFile] = await dbQuery<{ id: number }>("SELECT id FROM course_resources WHERE course_id = $1 AND source = 'upload'", [copy.id]);
      await adminA.delete(`/api/admin/course-resources/${copyCourseFile.id}`).expect(200);
      for (const l of copyLessons) await adminA.delete(`/api/admin/lessons/${l.id}`).expect(200);
      // The copy's picture: cleared, then the "discard upload" route on it.
      await adminA.put(`/api/admin/courses/${copy.id}`).send({ name: copy.name, thumbnail_url: null }).expect(200);
      await adminA.delete('/api/admin/media/course-thumbnail').send({ url: src.thumbUrl }).expect(200);
      await adminA.delete(`/api/admin/courses/${copy.id}`).expect(200);

      // Not one shared object was deleted; the original is untouched.
      expect(deletedKeys.filter((k) => shared.includes(k))).toEqual([]);
      expect(removedPackages).toEqual([]);
      expect(existsSync(thumbFile(src.thumbUrl))).toBe(true);
      expect(existsSync(thumbFile(src.imageUrl))).toBe(true);
      expect(await snapshot(src.id)).toEqual(before);
      const orig = await adminA.get(`/api/admin/courses/${src.id}`).expect(200);
      expect(orig.body.course.thumbnail_url).toBe(src.thumbUrl);

      // Once the last row naming an object goes, the object goes too.
      await adminA.delete(`/api/admin/lessons/${src.lessons.videoLesson}`).expect(200);
      expect(deletedKeys).toEqual(expect.arrayContaining([src.keys.video, src.keys.captions]));
      await adminA.delete(`/api/admin/lessons/${src.lessons.docLesson}`).expect(200);
      expect(deletedKeys).toEqual(expect.arrayContaining([src.keys.doc, src.keys.resourceKey]));
      await adminA.delete(`/api/admin/courses/${src.id}`).expect(200);
      expect(existsSync(thumbFile(src.thumbUrl))).toBe(false);
    });

    it('a SCORM package is shared: it cannot be deleted while any lesson uses it, and finishing it counts in both courses', async () => {
      const src = await richCourse();
      const copy = (await adminA.post(`/api/admin/courses/${src.id}/duplicate`).expect(201)).body.course;
      const [copyScorm] = await dbQuery<{ id: number }>("SELECT id FROM lessons WHERE course_id = $1 AND content_type = 'scorm'", [copy.id]);
      expect(await dbQuery('SELECT scorm_package_id FROM lessons WHERE id = $1', [copyScorm.id])).toEqual([{ scorm_package_id: src.pkg.id }]);

      // A learner on both courses finishes the package once: both lessons complete.
      const learner = await newPerson(adminA, fx.A);
      await assign(adminA, src.id, [learner.id]);
      await assign(adminA, copy.id, [learner.id]);
      const me = await signIn(app, learner);
      const [{ public_id: pkgPublicId }] = await dbQuery('SELECT public_id FROM scorm_packages WHERE id = $1', [src.pkg.id]);
      await me.post(`/api/learner/scorm/${pkgPublicId}/tracking`).send({ cmi_data: { core: { lesson_status: 'completed' } } }).expect(200);
      const done = await dbQuery<{ lesson_id: number }>('SELECT lesson_id FROM user_lesson_completions WHERE user_id = $1 ORDER BY lesson_id', [learner.id]);
      expect(done.map((d) => d.lesson_id)).toEqual([src.lessons.scormLesson, copyScorm.id].sort((a, b) => a - b));

      removedPackages.length = 0;
      const used = await adminA.delete(`/api/admin/scorm/${src.pkg.id}`).expect(409);
      expect(used.body).toEqual(expect.objectContaining({ code: 'PACKAGE_IN_USE' }));
      expect(used.body.message).toMatch(/2 lessons/);
      await adminA.delete(`/api/admin/lessons/${copyScorm.id}`).expect(200);
      await adminA.delete(`/api/admin/scorm/${src.pkg.id}`).expect(409);
      await adminA.delete(`/api/admin/lessons/${src.lessons.scormLesson}`).expect(200);
      expect(removedPackages).toEqual([]);
      await adminA.delete(`/api/admin/scorm/${src.pkg.id}`).expect(200);
      expect(removedPackages).toEqual([src.pkg.dir]);
    });
  });

  describe('all or nothing', () => {
    it('a failure part-way through leaves nothing behind', async () => {
      const src = await richCourse();
      // Make the LAST kind of row the copy writes fail: questions' options.
      await dbQuery("UPDATE assessment_options SET option_text = 'E2E_FAIL_COPY' WHERE option_text = 'Ship' AND question_id IN (SELECT q.id FROM assessment_questions q JOIN assessments a ON a.id = q.assessment_id WHERE a.course_id = $1)", [src.id]);
      await dbQuery(`CREATE OR REPLACE FUNCTION e2e_fail_copy() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.option_text = 'E2E_FAIL_COPY' THEN RAISE EXCEPTION 'e2e: copy fails here'; END IF;
          RETURN NEW;
        END $$`);
      await dbQuery('CREATE TRIGGER e2e_fail_copy BEFORE INSERT ON assessment_options FOR EACH ROW EXECUTE FUNCTION e2e_fail_copy()');
      try {
        const before = await contentCounts();
        deletedKeys.length = 0;
        await adminA.post(`/api/admin/courses/${src.id}/duplicate`).expect(500);
        expect(await contentCounts()).toEqual(before);
        expect(await dbQuery('SELECT 1 FROM courses WHERE name = $1', [`Copy of ${src.name}`])).toHaveLength(0);
        expect(deletedKeys).toEqual([]);
        expect(existsSync(thumbFile(src.thumbUrl))).toBe(true);
      } finally {
        await dbQuery('DROP TRIGGER IF EXISTS e2e_fail_copy ON assessment_options');
        await dbQuery('DROP FUNCTION IF EXISTS e2e_fail_copy()');
      }
      // The same course then copies cleanly.
      await adminA.post(`/api/admin/courses/${src.id}/duplicate`).expect(201);
    });
  });
});
