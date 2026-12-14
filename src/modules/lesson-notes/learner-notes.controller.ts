import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
} from '@nestjs/common';

import { CurrentScope, CurrentUser, Roles } from '@/common/decorators';
import { RateLimit } from '@/common/rate-limit/rate-limit';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';
import { PublicIdService } from '@/database/public-id.service';

import { CreateNoteDto, UpdateNoteDto } from './lesson-notes.dto';
import { LessonNotesService } from './lesson-notes.service';

/**
 * The learner's private lesson notes (0128). `:lessonId` and `:courseId`
 * take the numeric id or the public UUID, like the other learner lesson
 * routes. No route takes a user id: the notes are the caller's own.
 */
@Controller('learner')
@Roles('learner')
export class LearnerNotesController {
  constructor(
    private readonly notes: LessonNotesService,
    private readonly publicId: PublicIdService,
  ) {}

  @Get('lessons/:lessonId/notes')
  async list(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('lessonId') lessonIdParam: string,
  ) {
    const lessonId = await this.publicId.resolveIdOrThrow('lessons', lessonIdParam);
    return this.notes.list(scope, user.userId, lessonId);
  }

  @Post('lessons/:lessonId/notes')
  @RateLimit({ name: 'lesson-notes', by: 'user', limit: 120, windowSeconds: 3600,
    message: 'You have added a lot of notes in a short time. Wait a moment and try again.' })
  async create(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('lessonId') lessonIdParam: string,
    @Body() dto: CreateNoteDto,
  ) {
    const lessonId = await this.publicId.resolveIdOrThrow('lessons', lessonIdParam);
    return this.notes.create(scope, user.userId, lessonId, dto.body, dto.video_seconds ?? null);
  }

  @Patch('notes/:noteId')
  async update(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('noteId', ParseIntPipe) noteId: number,
    @Body() dto: UpdateNoteDto,
  ) {
    return this.notes.update(scope, user.userId, noteId, dto.body);
  }

  @Delete('notes/:noteId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('noteId', ParseIntPipe) noteId: number,
  ): Promise<void> {
    await this.notes.remove(scope, user.userId, noteId);
  }

  @Get('courses/:courseId/notes')
  async forCourse(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('courseId') courseIdParam: string,
  ) {
    const courseId = await this.publicId.resolveIdOrThrow('courses', courseIdParam);
    return this.notes.forCourse(scope, user.userId, courseId);
  }
}
