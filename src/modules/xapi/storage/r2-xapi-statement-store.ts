import { Injectable } from '@nestjs/common';

import { R2StorageService } from '@/modules/media/storage/r2-storage.service';

import { STATEMENT_KEY, type XapiStatementStore } from './xapi-statement-store';

/** The production driver: the same R2 client video, documents and SCORM use. */
@Injectable()
export class R2XapiStatementStore implements XapiStatementStore {
  constructor(private readonly r2: R2StorageService) {}

  async put(key: string, statement: Record<string, unknown>): Promise<void> {
    if (!STATEMENT_KEY.test(key)) throw new Error(`Refusing to write an unexpected key: ${key}`);
    await this.r2.putObject(key, Buffer.from(JSON.stringify(statement)), 'application/json');
  }

  async get(key: string): Promise<Record<string, unknown> | null> {
    const object = await this.r2.getObjectStream(key);
    if (!object) return null;
    const chunks: Buffer[] = [];
    for await (const chunk of object.stream) chunks.push(Buffer.from(chunk as Buffer));
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
  }

  async delete(key: string): Promise<void> {
    if (STATEMENT_KEY.test(key)) await this.r2.deleteObject(key);
  }
}
