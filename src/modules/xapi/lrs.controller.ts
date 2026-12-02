import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';

import { Public } from '@/common/decorators';
import { RateLimit } from '@/common/rate-limit/rate-limit';
import { isSupportedVersion, XAPI_VERSION } from '@/common/xapi';

import { XapiClientGuard, type XapiRequest } from './xapi-client.guard';
import { XapiService } from './xapi.service';

function requireVersion(header: string | undefined) {
  if (!isSupportedVersion(header)) {
    throw new BadRequestException('X-Experience-API-Version must be 1.0.x.');
  }
}

/**
 * The Learning Record Store (xAPI 1.0.3, 0090). Public in the session sense:
 * a provider's server calls it with the connection's credentials, checked by
 * XapiClientGuard, and never with a person's cookie. Rate-limited per IP.
 */
@Controller('xapi')
@Public()
export class LrsController {
  constructor(private readonly xapi: XapiService) {}

  @Get('about')
  about(@Res({ passthrough: true }) res: Response) {
    res.setHeader('X-Experience-API-Version', XAPI_VERSION);
    return { version: [XAPI_VERSION] };
  }

  /**
   * OAuth 2.0 client credentials (RFC 6749 §4.4), the grant LinkedIn Learning
   * uses. Credentials in the form or JSON body, or as HTTP Basic.
   */
  @Post('oauth/token')
  @HttpCode(HttpStatus.OK)
  @RateLimit({ name: 'xapi-token', by: 'ip', limit: 30, windowSeconds: 60, message: 'Too many token requests.' })
  async token(
    @Body() body: Record<string, string | undefined>,
    @Headers('authorization') authorization: string | undefined,
  ) {
    let clientId = body?.client_id ?? '';
    let secret = body?.client_secret ?? '';
    const [kind, value] = (authorization ?? '').split(' ');
    if (kind?.toLowerCase() === 'basic' && value) {
      const decoded = Buffer.from(value, 'base64').toString('utf8');
      const i = decoded.indexOf(':');
      if (i > 0) {
        clientId = decodeURIComponent(decoded.slice(0, i));
        secret = decodeURIComponent(decoded.slice(i + 1));
      }
    }
    return this.xapi.issueToken(body?.grant_type, clientId, secret);
  }

  /** One or many statements; answers with their ids in order. */
  @Post('statements')
  @HttpCode(HttpStatus.OK)
  @UseGuards(XapiClientGuard)
  @RateLimit({ name: 'xapi-statements', by: 'ip', limit: 600, windowSeconds: 60, message: 'Too many statements.' })
  async post(
    @Req() req: XapiRequest,
    @Body() body: unknown,
    @Headers('x-experience-api-version') version: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    requireVersion(version);
    res.setHeader('X-Experience-API-Version', XAPI_VERSION);
    return this.xapi.receive(req.xapiClient!, body);
  }

  /** One statement with a known id (`?statementId=`). 204 on success, idempotent. */
  @Put('statements')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(XapiClientGuard)
  @RateLimit({ name: 'xapi-statements', by: 'ip', limit: 600, windowSeconds: 60, message: 'Too many statements.' })
  async put(
    @Req() req: XapiRequest,
    @Body() body: unknown,
    @Query('statementId') statementId: string | undefined,
    @Headers('x-experience-api-version') version: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    requireVersion(version);
    if (!statementId) throw new BadRequestException('PUT requires the statementId parameter.');
    res.setHeader('X-Experience-API-Version', XAPI_VERSION);
    await this.xapi.receive(req.xapiClient!, body, statementId);
  }

  /* ── xAPI packages (0091): cmi5 fetch and the State API ── */

  /**
   * cmi5 fetch URL (cmi5 §8.2). Called once by the launched AU, with no
   * credentials: the one-time token in the URL is the credential. Answers the
   * auth token, or the spec's error object on a second call.
   */
  @Post('cmi5/fetch')
  @HttpCode(HttpStatus.OK)
  @RateLimit({ name: 'xapi-fetch', by: 'ip', limit: 60, windowSeconds: 60, message: 'Too many fetch requests.' })
  async cmi5Fetch(@Query('l') launchId: string | undefined, @Query('t') token: string | undefined) {
    return this.xapi.cmi5Fetch(Number(launchId), token ?? '');
  }

  /** State API (xAPI §2.3): resume data for a launched package, scoped to its learner. */
  @Get('activities/state')
  @UseGuards(XapiClientGuard)
  @RateLimit({ name: 'xapi-state', by: 'ip', limit: 600, windowSeconds: 60, message: 'Too many state requests.' })
  async getState(
    @Req() req: XapiRequest,
    @Query() q: Record<string, string | undefined>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const row = await this.xapi.getState(req.xapiClient!, q);
    res.setHeader('X-Experience-API-Version', XAPI_VERSION);
    res.setHeader('Content-Type', row.content_type);
    res.setHeader('Last-Modified', new Date(row.updated_at).toUTCString());
    res.send(row.content);
  }

  @Put('activities/state')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(XapiClientGuard)
  @RateLimit({ name: 'xapi-state', by: 'ip', limit: 600, windowSeconds: 60, message: 'Too many state requests.' })
  async putState(
    @Req() req: XapiRequest,
    @Query() q: Record<string, string | undefined>,
    @Body() body: unknown,
    @Headers('content-type') contentType: string | undefined,
  ) {
    await this.xapi.putState(req.xapiClient!, q, body, contentType, false);
  }

  @Post('activities/state')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(XapiClientGuard)
  @RateLimit({ name: 'xapi-state', by: 'ip', limit: 600, windowSeconds: 60, message: 'Too many state requests.' })
  async postState(
    @Req() req: XapiRequest,
    @Query() q: Record<string, string | undefined>,
    @Body() body: unknown,
    @Headers('content-type') contentType: string | undefined,
  ) {
    await this.xapi.putState(req.xapiClient!, q, body, contentType, true);
  }

  @Delete('activities/state')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(XapiClientGuard)
  @RateLimit({ name: 'xapi-state', by: 'ip', limit: 600, windowSeconds: 60, message: 'Too many state requests.' })
  async deleteState(@Req() req: XapiRequest, @Query() q: Record<string, string | undefined>) {
    await this.xapi.deleteState(req.xapiClient!, q);
  }
}
