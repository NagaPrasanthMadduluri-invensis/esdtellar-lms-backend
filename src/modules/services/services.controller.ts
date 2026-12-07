import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  Post,
  Query,
} from '@nestjs/common';

import { RateLimit } from '@/common/rate-limit/rate-limit';
import { CurrentScope, CurrentUser, Permissions, Roles } from '@/common/decorators';
import type { OrgScope } from '@/database/org-scope';
import type { AuthenticatedUser } from '@/common/types/authenticated-request';

import { ServicesService } from './services.service';
import { ListCoursesDto } from './dto/course-catalogue.dto';
import { CreateCourseRequestDto } from './dto/course-request.dto';
import {
  ListServiceMessagesDto,
  PostServiceMessageDto,
} from './dto/service-message.dto';
import {
  CreateServiceRequestDto,
  ListServiceRequestsDto,
} from './dto/service-request.dto';

/**
 * Edstellar Services — the org admin's half.
 *
 * The service CATALOGUE is not served from here. It is code the browser already
 * holds (`client/lib/edstellar-services.js`), so an endpoint returning it would
 * be a round trip to fetch a constant. The COURSE list is data and is served
 * (`courses`, `course-categories`). The rest is genuinely per-tenant: the
 * requests an organization has filed and the conversation on each.
 *
 * There is deliberately NO route here that moves a request past `pending`.
 * Only Edstellar does that, and Edstellar is a platform admin — a status write
 * on this controller would let a tenant mark its own request "Proposal sent".
 */
@Controller('admin/services')
@Roles('admin')
export class ServicesController {
  constructor(private readonly services: ServicesService) {}

  @Get('courses')
  @Permissions('request_services')
  async courses(@Query() query: ListCoursesDto) {
    return this.services.searchCourses(query);
  }

  @Get('course-categories')
  @Permissions('request_services')
  async courseCategories() {
    return this.services.courseCategories();
  }

  @Get('requests')
  @Permissions('request_services')
  async list(
    @CurrentScope() scope: OrgScope,
    @Query() query: ListServiceRequestsDto,
  ) {
    return this.services.list(scope, query.limit ?? 50, query.offset ?? 0);
  }

  @Get('requests/:id')
  @Permissions('request_services')
  async get(
    @CurrentScope() scope: OrgScope,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.services.get(scope, id);
  }

  @Post('requests')
  @Permissions('request_services')
  async create(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateServiceRequestDto,
  ) {
    return this.services.create(scope, user, dto);
  }

  @Post('course-requests')
  @Permissions('request_services')
  async createCourseRequest(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateCourseRequestDto,
  ) {
    return this.services.createCourseRequest(scope, user, dto);
  }

  @Get('requests/:id/messages')
  @Permissions('request_services')
  async messages(
    @CurrentScope() scope: OrgScope,
    @Param('id', ParseIntPipe) id: number,
    @Query() query: ListServiceMessagesDto,
  ) {
    return this.services.listMessages(scope, id, query);
  }

  // Each org message emails every Platform admin.
  @RateLimit({ name: 'service-message', by: 'user', limit: 20, windowSeconds: 600,
    message: 'You have sent several messages recently. Please wait a few minutes.' })
  @Post('requests/:id/messages')
  @Permissions('request_services')
  async postMessage(
    @CurrentScope() scope: OrgScope,
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: PostServiceMessageDto,
  ) {
    return this.services.postOrgMessage(scope, user, id, dto.body);
  }

  /** Opening the conversation clears this organization's unread count. */
  @Post('requests/:id/read')
  @HttpCode(200)
  @Permissions('request_services')
  async read(
    @CurrentScope() scope: OrgScope,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.services.markRead('org', scope, id);
  }
}
