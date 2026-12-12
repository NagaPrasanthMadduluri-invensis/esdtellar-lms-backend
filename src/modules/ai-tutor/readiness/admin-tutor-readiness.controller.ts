import { Controller, Get, Param } from '@nestjs/common';

import { CrossPortal, CurrentScope, Roles } from '@/common/decorators';
import { CONTENT_READERS } from '@/common/cross-portal';
import type { OrgScope } from '@/database/org-scope';
import { PublicIdService } from '@/database/public-id.service';

import { TutorReadinessService } from './tutor-readiness.service';

/**
 * AI tutor readiness (v2 docs/ai-tutor/02 §9): per lesson and per course,
 * what the tutor can read, what it left out and why. A content read, open to
 * every admin-portal role like the course preview (BACKEND_STRUCTURE §5.2.1).
 */
@Controller('admin')
@Roles('admin')
export class AdminTutorReadinessController {
  constructor(
    private readonly readiness: TutorReadinessService,
    private readonly publicId: PublicIdService,
  ) {}

  @Get('lessons/:lessonId/tutor-readiness')
  @CrossPortal(...CONTENT_READERS)
  async lesson(@Param('lessonId') lessonIdParam: string, @CurrentScope() scope: OrgScope) {
    const lessonId = await this.publicId.resolveIdOrThrow('lessons', lessonIdParam);
    return this.readiness.lesson(scope, lessonId);
  }

  @Get('courses/:courseId/tutor-readiness')
  @CrossPortal(...CONTENT_READERS)
  async course(@Param('courseId') courseIdParam: string, @CurrentScope() scope: OrgScope) {
    const courseId = await this.publicId.resolveIdOrThrow('courses', courseIdParam);
    return this.readiness.course(scope, courseId);
  }
}
