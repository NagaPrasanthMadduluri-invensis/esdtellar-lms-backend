import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
} from '@nestjs/common';

import { CrossPortal, CurrentScope, CurrentUser, Permissions, Roles } from '@/common/decorators';
import { CONTENT_READERS } from '@/common/cross-portal';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';
import { PublicIdService } from '@/database/public-id.service';
import { CreateResourceDto } from '@/modules/courses/dto/course.dto';

import { CourseResourcesService } from './course-resources.service';

/**
 * Course-wide files on the course (0110). Same base path as
 * `CoursesController`, its own class so the courses module is untouched;
 * `:courseId/resources` is two segments deep, so nothing there captures it.
 * Guards mirror the lesson-resource routes: reading is a content read,
 * writing needs `manage_courses`. The file itself is uploaded first through
 * `POST /admin/media/document/presign` (`upload_content`).
 */
@Controller('admin/courses')
@Roles('admin')
export class AdminCourseResourcesController {
  constructor(
    private readonly resources: CourseResourcesService,
    private readonly publicId: PublicIdService,
  ) {}

  @Get(':courseId/resources')
  @CrossPortal(...CONTENT_READERS)
  async list(@Param('courseId') courseIdParam: string, @CurrentScope() scope: OrgScope) {
    const courseId = await this.publicId.resolveIdOrThrow('courses', courseIdParam);
    return this.resources.list(scope, courseId);
  }

  @Post(':courseId/resources')
  @HttpCode(HttpStatus.CREATED)
  @Permissions('manage_courses')
  async create(
    @Param('courseId') courseIdParam: string,
    @Body() dto: CreateResourceDto,
    @CurrentScope() scope: OrgScope,
  ) {
    const courseId = await this.publicId.resolveIdOrThrow('courses', courseIdParam);
    return this.resources.create(scope, courseId, dto);
  }
}

/** Its own base path so a resource id is never read as a course id. */
@Controller('admin/course-resources')
@Roles('admin')
export class AdminCourseResourceItemController {
  constructor(private readonly resources: CourseResourcesService) {}

  /** A link to open the file from the Files tab or the course preview. */
  @Get(':resourceId/url')
  @CrossPortal(...CONTENT_READERS)
  async url(
    @Param('resourceId', ParseIntPipe) resourceId: number,
    @CurrentScope() scope: OrgScope,
  ) {
    return this.resources.adminUrl(scope, resourceId);
  }

  @Delete(':resourceId')
  @Permissions('manage_courses')
  async remove(
    @Param('resourceId', ParseIntPipe) resourceId: number,
    @CurrentScope() scope: OrgScope,
  ) {
    return this.resources.remove(scope, resourceId);
  }
}

/**
 * The enrolled learner's link to a course file, minted per click — the
 * course-level twin of `GET /learner/resources/:id/url`. The list itself
 * rides on `GET /learner/courses/:courseId` as `course_resources`.
 */
@Controller('learner/course-resources')
@Roles('learner')
export class LearnerCourseResourcesController {
  constructor(private readonly resources: CourseResourcesService) {}

  @Get(':resourceId/url')
  async url(
    @Param('resourceId', ParseIntPipe) resourceId: number,
    @CurrentUser() user: AuthenticatedUser,
    @CurrentScope() scope: OrgScope,
  ) {
    return this.resources.learnerUrl(scope, resourceId, user.userId);
  }
}
