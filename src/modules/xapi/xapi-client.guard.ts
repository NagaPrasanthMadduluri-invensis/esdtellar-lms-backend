import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';

import { XapiService, type XapiClient } from './xapi.service';

export type XapiRequest = Request & { xapiClient?: XapiClient };

/**
 * Authenticates an LRS request as one xAPI connection (0090). The routes are
 * `@Public()` (no session cookie: the caller is a provider's server, not a
 * person), so THIS guard is their authentication: a bearer token from
 * `/xapi/oauth/token`, or HTTP Basic with the connection's client id and secret.
 * The connection decides the organisation every statement is written into; a
 * request can never choose it.
 */
@Injectable()
export class XapiClientGuard implements CanActivate {
  constructor(private readonly xapi: XapiService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<XapiRequest>();
    const header = request.headers.authorization ?? '';
    const [kind, value] = header.split(' ');
    if (kind?.toLowerCase() === 'bearer' && value) {
      request.xapiClient = await this.xapi.authenticateBearer(value);
      return true;
    }
    if (kind?.toLowerCase() === 'basic' && value) {
      const decoded = Buffer.from(value, 'base64').toString('utf8');
      const i = decoded.indexOf(':');
      if (i > 0) {
        const user = decoded.slice(0, i);
        // `lx<id>` is a launched xAPI package's per-launch credential (0091):
        // it can write for ONE learner and ONE package only, until it expires.
        request.xapiClient = /^lx\d+$/.test(user)
          ? await this.xapi.authenticateLaunch(user, decoded.slice(i + 1))
          : await this.xapi.authenticateSecret(user, decoded.slice(i + 1));
        return true;
      }
    }
    throw new UnauthorizedException('Send a bearer token or HTTP Basic xAPI credentials.');
  }
}
