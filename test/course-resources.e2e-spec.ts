/**
 * Course-wide files (0110, specs/course-resources.md): an admin adds, lists
 * and removes a course's files with the same rules as a lesson's resources;
 * an enrolled learner sees them on the course page and opens them per click.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';

import { createTestApp } from './app';
import { dbQuery, fixtures, newPerson, signIn, TEST_DUE, uniq, type Agent } from './helpers';
import { assign, buildCourse, limitedAdmin, type BuiltCourse } from './support/2';
import { makeSession } from './support/3';

describe('course-wide files', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let adminA: Agent;
  let adminB: Agent;
  let learnerA: Agent;
  let learnerB: Agent;
  let viewer: Agent; // admin portal, no manage_courses
  let uploader: Agent; // upload_content only: may upload and read, may not save a row

  beforeAll(async () => {
    app = await createTestApp();
    adminA = await signIn(app, fx.A.admin);
    adminB = await signIn(app, fx.B.admin);
    learnerA = await signIn(app, fx.A.learner);
    learnerB = await signIn(app, fx.B.learner);
    viewer = (await limitedAdmin(app, adminA, fx.A, ['view_dashboard'])).agent;
    uploader = (await limitedAdmin(app, adminA, fx.A, ['upload_content'])).agent;
  });
  afterAll(async () => { await app.close(); });

  describe('admin', () => {
    it('adds a linked file, refuses incomplete ones, lists in order and deletes', async () => {
      const c = await buildCourse(adminA);
      const base = `/api/admin/courses/${c.id}/resources`;

      await adminA.post(base).send({ title: 'No url', source: 'link' }).expect(422);
      await adminA.post(base).send({ title: 'No file', source: 'upload' }).expect(422);
      await adminA.post(base).send({ title: '', source: 'link', url: 'https://e.test' }).expect(400);
      await adminA.post(base).send({ title: 'Bad', source: 'ftp', url: 'https://e.test' }).expect(400);
      await adminA.post(base).send({ title: 'Bad', source: 'link', url: 'https://e.test', resource_type: 'exe' }).expect(400);
      // An upload key that does not exist in storage is refused, never recorded.
      await adminA.post(base).send({ title: 'Ghost', source: 'upload', file_key: 'lessons/documents/incoming/ghost.pdf' }).expect(422);
      // A key outside the document upload paths cannot be smuggled in.
      await adminA.post(base).send({ title: 'Other', source: 'upload', file_key: 'scorm/1/index.html' }).expect(400);
      await viewer.post(base).send({ title: 'x', source: 'link', url: 'https://e.test' }).expect(403);
      await uploader.post(base).send({ title: 'x', source: 'link', url: 'https://e.test' }).expect(403);
      await learnerA.post(base).send({ title: 'x', source: 'link', url: 'https://e.test' }).expect(403);
      await adminB.post(base).send({ title: 'x', source: 'link', url: 'https://e.test' }).expect(404);
      expect(await dbQuery('SELECT id FROM course_resources WHERE course_id = $1', [c.id])).toHaveLength(0);

      const r = await adminA.post(base).send({ title: 'Handbook', source: 'link', url: 'https://e.test/handbook' }).expect(201);
      expect(r.body.resource).toEqual(expect.objectContaining({
        course_id: c.id, title: 'Handbook', source: 'link', resource_type: 'link',
        url: 'https://e.test/handbook', sort_order: 0, file_name: null,
      }));
      expect(r.body.resource).not.toHaveProperty('file_key');
      // Also addressable by the course's public id.
      const second = await adminA.post(`/api/admin/courses/${c.publicId}/resources`).send({ title: 'Glossary', source: 'link', url: 'https://e.test/glossary', resource_type: 'doc' }).expect(201);
      expect(second.body.resource).toEqual(expect.objectContaining({ sort_order: 1, resource_type: 'doc' }));

      const list = await adminA.get(base).expect(200);
      expect(list.body.resources.map((x: { title: string }) => x.title)).toEqual(['Handbook', 'Glossary']);
      expect((await adminA.get(`/api/admin/courses/${c.publicId}/resources`).expect(200)).body.resources).toHaveLength(2);
      // Reading is open to the admin portal, as for a lesson's resources;
      // only writing needs manage_courses.
      await uploader.get(base).expect(200);
      await viewer.get(base).expect(200);
      await learnerA.get(base).expect(403);
      await adminB.get(base).expect(404);
      await adminA.get('/api/admin/courses/999999999/resources').expect(404);

      // The admin's own link (Files tab / preview).
      const link = await adminA.get(`/api/admin/course-resources/${r.body.resource.id}/url`).expect(200);
      expect(link.body).toEqual({ url: 'https://e.test/handbook', expiresIn: 0, title: 'Handbook' });
      await adminB.get(`/api/admin/course-resources/${r.body.resource.id}/url`).expect(404);
      await viewer.get(`/api/admin/course-resources/${r.body.resource.id}/url`).expect(200);

      // A file has no duration: the course's lessons are unchanged by it.
      const [lesson] = await dbQuery('SELECT duration_minutes FROM lessons WHERE id = $1', [c.lessonIds[0]]);
      expect(lesson.duration_minutes).toBe(10);

      await adminB.delete(`/api/admin/course-resources/${r.body.resource.id}`).expect(404);
      await viewer.delete(`/api/admin/course-resources/${r.body.resource.id}`).expect(403);
      await uploader.delete(`/api/admin/course-resources/${r.body.resource.id}`).expect(403);
      await adminA.delete(`/api/admin/course-resources/${r.body.resource.id}`).expect(200);
      await adminA.delete(`/api/admin/course-resources/${r.body.resource.id}`).expect(404);
      expect(await dbQuery('SELECT id FROM course_resources WHERE id = $1', [r.body.resource.id])).toHaveLength(0);
      // The second file goes the same way.
      await adminA.delete(`/api/admin/course-resources/${second.body.resource.id}`).expect(200);
    });

    it('deletes an uploaded file\'s row even though the object store is unavailable', async () => {
      const c = await buildCourse(adminA);
      const [row] = await dbQuery(
        "INSERT INTO course_resources (organization_id, course_id, title, resource_type, source, file_key, file_name, mime_type) VALUES ($1, $2, 'Deck', 'ppt', 'upload', 'lessons/documents/incoming/deck.pptx', 'deck.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation') RETURNING id",
        [fx.A.id, c.id],
      );
      const list = await adminA.get(`/api/admin/courses/${c.id}/resources`).expect(200);
      expect(list.body.resources).toEqual([expect.objectContaining({ id: row.id, source: 'upload', file_name: 'deck.pptx', url: null })]);
      expect(list.body.resources[0]).not.toHaveProperty('file_key');
      // Signing needs R2: the documented 503.
      expect((await adminA.get(`/api/admin/course-resources/${row.id}/url`)).status).toBe(503);
      await adminA.delete(`/api/admin/course-resources/${row.id}`).expect(200);
      expect(await dbQuery('SELECT id FROM course_resources WHERE id = $1', [row.id])).toHaveLength(0);
    });

    it('a deleted course takes its files with it', async () => {
      const c = await buildCourse(adminA);
      await adminA.post(`/api/admin/courses/${c.id}/resources`).send({ title: 'Gone', source: 'link', url: 'https://e.test/gone' }).expect(201);
      await adminA.delete(`/api/admin/courses/${c.id}`).expect(200);
      expect(await dbQuery('SELECT id FROM course_resources WHERE course_id = $1', [c.id])).toHaveLength(0);
    });

    it('refuses to change a session\'s training or a platform course, but lets the platform course be read', async () => {
      const s = await makeSession(adminA, fx.A);
      const r = await adminA.post(`/api/admin/courses/${s.trainingCourseId}/resources`).send({ title: 'x', source: 'link', url: 'https://e.test' });
      expect(r.status).toBe(422);
      expect(r.body.message).toContain('Sessions');

      const [platformCourse] = await dbQuery(
        "INSERT INTO courses (organization_id, name, is_active) VALUES ($1, $2, 1) RETURNING id",
        [fx.platform.id, uniq('Platform course')],
      );
      const [pr] = await dbQuery(
        "INSERT INTO course_resources (organization_id, course_id, title, source, url) VALUES ($1, $2, 'Global sheet', 'link', 'https://e.test/global') RETURNING id",
        [fx.platform.id, platformCourse.id],
      );
      const list = await adminA.get(`/api/admin/courses/${platformCourse.id}/resources`).expect(200);
      expect(list.body.resources.map((x: { title: string }) => x.title)).toEqual(['Global sheet']);
      const add = await adminA.post(`/api/admin/courses/${platformCourse.id}/resources`).send({ title: 'x', source: 'link', url: 'https://e.test' });
      expect(add.status).toBe(422);
      expect(add.body.message).toContain('platform administrator');
      // Not theirs to delete.
      await adminA.delete(`/api/admin/course-resources/${pr.id}`).expect(404);
      await adminA.get(`/api/admin/course-resources/${pr.id}/url`).expect(200);
    });
  });

  describe('learner', () => {
    let c: BuiltCourse;
    let me: Agent;
    let linkId: number;
    let uploadId: number;

    beforeAll(async () => {
      c = await buildCourse(adminA);
      const p = await newPerson(adminA, fx.A);
      me = await signIn(app, p);
      await assign(adminA, c.id, [p.id]);
      linkId = (await adminA.post(`/api/admin/courses/${c.id}/resources`).send({ title: 'Reading list', source: 'link', url: 'https://e.test/reading' }).expect(201)).body.resource.id;
      [{ id: uploadId }] = await dbQuery(
        "INSERT INTO course_resources (organization_id, course_id, title, resource_type, source, file_key, file_name, file_size_bytes, mime_type, sort_order) VALUES ($1, $2, 'Handbook', 'pdf', 'upload', 'lessons/documents/incoming/handbook.pdf', 'handbook.pdf', 2048, 'application/pdf', 5) RETURNING id",
        [fx.A.id, c.id],
      );
    });

    it('lists the course\'s files on the course page, without storage keys', async () => {
      const r = await me.get(`/api/learner/courses/${c.publicId}`).expect(200);
      expect(r.body.course_resources).toEqual([
        { id: linkId, title: 'Reading list', resource_type: 'link', source: 'link', file_name: null, file_size_bytes: null, mime_type: null, url: 'https://e.test/reading' },
        { id: uploadId, title: 'Handbook', resource_type: 'pdf', source: 'upload', file_name: 'handbook.pdf', file_size_bytes: 2048, mime_type: 'application/pdf', url: null },
      ]);
      expect(JSON.stringify(r.body)).not.toContain('lessons/documents/incoming/handbook.pdf');
      // The admin preview shows the same list.
      const pv = await adminA.get(`/api/admin/courses/${c.id}/preview`).expect(200);
      expect(pv.body.course_resources.map((x: { id: number }) => x.id)).toEqual([linkId, uploadId]);
    });

    it('opens a file only for an enrolled learner on a published course', async () => {
      const r = await me.get(`/api/learner/course-resources/${linkId}/url`).expect(200);
      expect(r.body).toEqual({ url: 'https://e.test/reading', expiresIn: 0, title: 'Reading list' });
      // An upload is signed per click — needs R2 here, so the documented 503.
      expect((await me.get(`/api/learner/course-resources/${uploadId}/url`)).status).toBe(503);

      await learnerA.get(`/api/learner/course-resources/${linkId}/url`).expect(403);
      await learnerB.get(`/api/learner/course-resources/${linkId}/url`).expect(404);
      await adminA.get(`/api/learner/course-resources/${linkId}/url`).expect(403);
      await me.get('/api/learner/course-resources/999999999/url').expect(404);
      // Not enrolled: the course page itself is a 404, so the list never leaks.
      await learnerA.get(`/api/learner/courses/${c.publicId}`).expect(404);

      // An unpublished course's files are out of reach.
      await dbQuery('UPDATE courses SET is_active = 0 WHERE id = $1', [c.id]);
      await me.get(`/api/learner/course-resources/${linkId}/url`).expect(404);
      await dbQuery('UPDATE courses SET is_active = 1 WHERE id = $1', [c.id]);
    });

    it('a learning path\'s lock holds back a later step\'s files', async () => {
      const first = await buildCourse(adminA);
      const second = await buildCourse(adminA);
      const j = await adminA.post('/api/admin/journeys').send({ title: uniq('Path'), badge_label: 'x' }).expect(201);
      const pathId = Number(j.body.journey.id);
      await adminA.put(`/api/admin/journeys/${pathId}/courses`).send({ courses: [{ course_id: first.id }, { course_id: second.id }] }).expect(200);
      const p = await newPerson(adminA, fx.A);
      const pathLearner = await signIn(app, p);
      await adminA.post(`/api/admin/journeys/${pathId}/assign`).send({ user_ids: [p.id], due_date: TEST_DUE() }).expect((x) => expect(x.status).toBeLessThan(300));
      const later = (await adminA.post(`/api/admin/courses/${second.id}/resources`).send({ title: 'Later', source: 'link', url: 'https://e.test/later' }).expect(201)).body.resource.id;
      const r = await pathLearner.get(`/api/learner/course-resources/${later}/url`).expect(403);
      expect(r.body.message).toContain('Finish');
    });
  });
});
