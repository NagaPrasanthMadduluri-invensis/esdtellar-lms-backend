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
  Put,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';

import { CurrentScope, CurrentUser, Permissions, Roles } from '@/common/decorators';
import { SpreadsheetService } from '@/modules/reports/spreadsheet.service';

import {
  BulkCreateUsersDto,
  CreateUserDto,
  ToggleActiveDto,
  UpdateUserDto,
} from './dto/user.dto';
import { ListDirectoryQueryDto } from './dto/list-directory-query.dto';
import type { OrgScope } from '@/database/org-scope';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';

import { UsersService } from './users.service';

@Controller('admin/users')
@Roles('admin')
export class UsersController {
  constructor(
    private readonly users: UsersService,
    private readonly spreadsheets: SpreadsheetService,
  ) {}

  @Get()
  @Permissions('view_employees')
  async list(@CurrentScope() scope: OrgScope) {
    return this.users.listLearners(scope);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @Permissions('manage_users')
  async create(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() actor: AuthenticatedUser,
    @Body() dto: CreateUserDto,
  ) {
    return this.users.create(scope, dto, actor);
  }

  /**
   * Declared BEFORE `:userId`. Nest matches routes in declaration order, so a
   * literal segment listed after a parameter segment would be swallowed by it
   * (`:userId` would capture "template").
   */
  @Get('template')
  @Permissions('view_employees')
  async template(
    @CurrentScope() scope: OrgScope,
    @Res() response: Response,
  ): Promise<void> {
    // Built per-tenant so its Location and Job Level columns, and the second
    // "Valid Values" sheet, carry the exact spellings this org's import accepts.
    const options = await this.users.uploadTemplateOptions(scope);
    const buffer = this.spreadsheets.buildLearnerUploadTemplate(options);
    this.spreadsheets.send(response, buffer, 'Learner_Upload_Template.xlsx');
  }

  /**
   * The Manage Users table. Declared before `:userId` for the same reason
   * `template` is — Nest matches in declaration order.
   *
   * Separate from `GET /admin/employees`, which is learners-only and feeds the
   * assign-learning picker and the session roster. See
   * `UsersRepository.listDirectory`.
   */
  @Get('directory')
  @Permissions('view_employees')
  async directory(
    @CurrentScope() scope: OrgScope,
    @Query() query: ListDirectoryQueryDto,
  ) {
    return this.users.directory(scope, query);
  }

  /**
   * Every account in the org as a lightweight identity list — the Manager
   * picker and the bulk-import manager resolution read this, because the
   * directory above is now paginated and a picker needs the whole set. Static
   * segment, so it is declared before `:userId`.
   */
  @Get('people')
  @Permissions('view_employees')
  async people(@CurrentScope() scope: OrgScope) {
    return this.users.pickablePeople(scope);
  }

  @Post('bulk')
  @Permissions('manage_users')
  async bulk(
    @CurrentScope() scope: OrgScope,
    @Body() dto: BulkCreateUsersDto,
    @Res() response: Response,
  ) {
    const result = await this.users.bulkCreate(scope, dto);
    // Preserves the legacy contract: 201 when anything was created, otherwise
    // 422 to signal that the whole upload failed validation.
    response
      .status(result.created > 0 ? HttpStatus.CREATED : HttpStatus.UNPROCESSABLE_ENTITY)
      .json(result);
  }

  @Get(':userId')
  @Permissions('view_employees')
  async detail(
    @CurrentScope() scope: OrgScope,
    @Param('userId', ParseIntPipe) userId: number,
  ) {
    return this.users.getLearnerDetail(scope, userId);
  }

  @Put(':userId')
  @Permissions('edit_employees')
  async update(
    @CurrentScope() scope: OrgScope,
    @Param('userId', ParseIntPipe) userId: number,
    @Body() dto: UpdateUserDto,
  ) {
    return this.users.update(scope, userId, dto);
  }

  /** "Use HR value again": this field follows the HRIS Hub from the next sync (0092). */
  @Delete(':userId/hris-locks/:field')
  @Permissions('edit_employees')
  async clearHrisLock(
    @CurrentScope() scope: OrgScope,
    @Param('userId', ParseIntPipe) userId: number,
    @Param('field') field: string,
  ) {
    return this.users.clearHrisLock(scope, userId, field);
  }

  @Patch(':userId')
  @Permissions('edit_employees')
  async toggle(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() actor: AuthenticatedUser,
    @Param('userId', ParseIntPipe) userId: number,
    @Body() dto: ToggleActiveDto,
  ) {
    return this.users.setActive(scope, userId, dto.is_active, actor);
  }

  @Delete(':userId')
  @Permissions('manage_users')
  async remove(
    @CurrentScope() scope: OrgScope,
    @Param('userId', ParseIntPipe) userId: number,
  ) {
    return this.users.remove(scope, userId);
  }
}

/** `/api/admin/employees` — the same learners, enriched with progress. */
@Controller('admin/employees')
@Roles('admin')
export class EmployeesController {
  constructor(private readonly users: UsersService) {}

  @Get()
  @Permissions('view_employees')
  async list(@CurrentScope() scope: OrgScope) {
    return this.users.listEmployees(scope);
  }
}
