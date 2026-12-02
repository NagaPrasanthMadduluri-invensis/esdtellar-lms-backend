import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { Logger } from '@nestjs/common';

import { STATEMENT_KEY, type XapiStatementStore } from './xapi-statement-store';

/**
 * Local-disk driver (XAPI_STORE_DRIVER=file), for the e2e suite and a developer
 * machine without R2. Same keys, under `<UPLOAD_STORAGE_PATH>/`.
 */
export class FileXapiStatementStore implements XapiStatementStore {
  private readonly logger = new Logger('FileXapiStatementStore');

  constructor(private readonly root: string) {}

  private path(key: string): string {
    if (!STATEMENT_KEY.test(key)) throw new Error(`Unexpected xAPI statement key: ${key}`);
    return join(this.root, key);
  }

  async put(key: string, statement: Record<string, unknown>): Promise<void> {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, JSON.stringify(statement));
  }

  async get(key: string): Promise<Record<string, unknown> | null> {
    try {
      return JSON.parse(await readFile(this.path(key), 'utf8')) as Record<string, unknown>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await unlink(this.path(key));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.logger.warn(`Could not delete ${key}: ${String(error)}`);
    }
  }
}
