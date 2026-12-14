import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';

import { CurrentScope, CurrentUser, Permissions, Roles } from '@/common/decorators';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';
import type { OrgScope } from '@/database/org-scope';

import { ListHistoryImportRowsQueryDto, ListHistoryImportsQueryDto, PreviewHistoryImportDto } from './dto/history-import.dto';
import { MAX_FILE_BYTES } from './history-file';
import { HistoryImportService } from './history-import.service';
import { ImportTooLargeInterceptor } from './history-upload.interceptor';

/**
 * Learning history import (0128). The same grant as xAPI receive,
 * `manage_integrations` (D6): importing writes completions into the
 * organisation. Always the admin's own organisation (the scope); a batch of
 * another organisation is a 404.
 */
@Controller('admin/history-imports')
@Roles('admin')
@Permissions('manage_integrations')
export class HistoryImportController {
  constructor(private readonly imports: HistoryImportService) {}

  /** Dry run: parse, validate and match. Writes nothing but the staged rows. */
  @Post('preview')
  @HttpCode(HttpStatus.OK)
  // Memory storage: the file is read once and never kept (D8).
  @UseInterceptors(ImportTooLargeInterceptor, FileInterceptor('file', { limits: { fileSize: MAX_FILE_BYTES, files: 1 } }))
  preview(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() admin: AuthenticatedUser,
    @Body() dto: PreviewHistoryImportDto,
    @UploadedFile() file: Express.Multer.File | undefined,
  ) {
    return this.imports.preview(scope, admin, { ...dto, file: file ?? null });
  }

  @Get()
  list(@CurrentScope() scope: OrgScope, @Query() q: ListHistoryImportsQueryDto) {
    return this.imports.list(scope, q);
  }

  @Get(':id')
  get(@CurrentScope() scope: OrgScope, @Param('id', ParseIntPipe) id: number) {
    return this.imports.get(scope, id);
  }

  @Get(':id/rows')
  rows(@CurrentScope() scope: OrgScope, @Param('id', ParseIntPipe) id: number, @Query() q: ListHistoryImportRowsQueryDto) {
    return this.imports.rows(scope, id, q);
  }

  /** D9: the rows not imported, with why, as CSV. */
  @Get(':id/errors.csv')
  async errors(@CurrentScope() scope: OrgScope, @Param('id', ParseIntPipe) id: number, @Res() response: Response): Promise<void> {
    const { fileName, csv } = await this.imports.errorsCsv(scope, id);
    response
      .status(200)
      .setHeader('Content-Type', 'text/csv; charset=utf-8')
      .setHeader('Content-Disposition', `attachment; filename="${fileName}"`)
      .setHeader('Access-Control-Expose-Headers', 'Content-Disposition')
      .setHeader('Cache-Control', 'no-store')
      .send(csv);
  }

  @Post(':id/commit')
  @HttpCode(HttpStatus.ACCEPTED)
  commit(@CurrentScope() scope: OrgScope, @CurrentUser() admin: AuthenticatedUser, @Param('id', ParseIntPipe) id: number) {
    return this.imports.commit(scope, admin, id);
  }

  @Post(':id/discard')
  @HttpCode(HttpStatus.OK)
  discard(@CurrentScope() scope: OrgScope, @Param('id', ParseIntPipe) id: number) {
    return this.imports.discard(scope, id);
  }

  @Post(':id/undo')
  @HttpCode(HttpStatus.ACCEPTED)
  undo(@CurrentScope() scope: OrgScope, @Param('id', ParseIntPipe) id: number) {
    return this.imports.undo(scope, id);
  }
}
