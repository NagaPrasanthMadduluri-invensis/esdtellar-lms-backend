/**
 * Course management backend (brief 2026-12-11, items 1, 2, 3, 5, 6):
 * public_id on the single-course reads, certificate on/off and learning
 * objectives, the text lesson, the lesson completion method and custom course
 * completion rules. See specs/course-management.md.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';

import { createTestApp } from './app';
import { dbQuery, fixtures, signIn, type Agent } from './helpers';

describe('course management', () => {
  let app: NestExpressApplication;
  const fx = fixtures();
  let adminA: Agent;

  beforeAll(async () => {
    app = await createTestApp();
    adminA = await signIn(app, fx.A.admin);
  });
  afterAll(async () => { await app.close(); });

  describe('item 1: public_id on create, read and update', () => {
    it('returns course.public_id from POST, GET by number and by uuid, and PUT', async () => {
      const r = await adminA.post('/api/admin/courses').send({ name: 'Public id course' });
      expect(r.status).toBe(201);
      const { id, public_id } = r.body.course;
      expect(public_id).toMatch(/^[0-9a-f-]{36}$/);
      const [row] = await dbQuery('SELECT public_id FROM courses WHERE id = $1', [id]);
      expect(public_id).toBe(row.public_id);

      const byNum = await adminA.get(`/api/admin/courses/${id}`).expect(200);
      expect(byNum.body.course.public_id).toBe(public_id);
      const byUuid = await adminA.get(`/api/admin/courses/${public_id}`).expect(200);
      expect(byUuid.body.course).toEqual(expect.objectContaining({ id, public_id }));
      const put = await adminA.put(`/api/admin/courses/${public_id}`).send({ name: 'Public id course 2' }).expect(200);
      expect(put.body.course.public_id).toBe(public_id);
    });
  });
});
