import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { MediaModule } from '@/modules/media/media.module';
import { R2StorageService } from '@/modules/media/storage/r2-storage.service';

import { FileXapiStatementStore } from './file-xapi-statement-store';
import { R2XapiStatementStore } from './r2-xapi-statement-store';
import { XAPI_STATEMENT_STORE } from './xapi-statement-store';

/**
 * The raw-statement store, on its own so the worker's retention sweep can
 * delete objects without importing the whole xAPI module. R2 by default
 * (reusing MediaModule's client); `XAPI_STORE_DRIVER=file` for tests.
 */
@Module({
  imports: [MediaModule],
  providers: [
    {
      provide: XAPI_STATEMENT_STORE,
      inject: [ConfigService, R2StorageService],
      useFactory: (config: ConfigService, r2: R2StorageService) =>
        config.get<string>('xapi.storeDriver') === 'file'
          ? new FileXapiStatementStore(config.get<string>('storage.uploadsPath') ?? './storage/uploads')
          : new R2XapiStatementStore(r2),
    },
  ],
  exports: [XAPI_STATEMENT_STORE],
})
export class XapiStoreModule {}
