import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import configuration from './config/configuration';
import { validateEnv } from './config/env.validation';
import { DatabaseModule } from './database/database.module';
import { AuthModule } from './modules/auth/auth.module';
import { EmailModule } from './modules/email/email.module';
import { PgBossService } from './modules/email/queue/pg-boss.service';
import { RemindersModule } from './modules/reminders/reminders.module';
import { RetentionModule } from './modules/retention/retention.module';
import { KpiSnapshotsModule } from './modules/kpi-snapshots/kpi-snapshots.module';
import { AlertsModule } from './modules/alerts/alerts.module';
import { TutorIngestWorkerModule } from './modules/ai-tutor/ingest/tutor-ingest-worker.module';
import { HistoryImportCoreModule } from './modules/history-import/history-import-core.module';

/**
 * The worker's root module.
 *
 * ## Deliberately NOT `AppModule`
 *
 * Importing AppModule would be one line and would drag in 28 feature
 * modules, every controller, and four global guards this process can never
 * reach — plus their database connections and their memory. The worker
 * needs three things: config, a database handle, and the jobs.
 *
 * ## `PgBossService` is provided HERE and nowhere else
 *
 * That is what makes it structurally impossible for the API to start a
 * second consumer. Not a convention somebody has to remember, and not a
 * runtime `if` — the provider is simply absent from the API's graph.
 *
 * The same `ConfigModule.forRoot` options as `AppModule`, including
 * `validateEnv`: a worker that boots with a missing DATABASE_URL and finds
 * out at the first query is a worker that looks healthy in pm2 while doing
 * nothing.
 */
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
      load: [configuration],
      validate: validateEnv,
      cache: true,
    }),
    DatabaseModule,
    EmailModule,
    RemindersModule,
    // The data-retention sweep (PDPA #7), scheduled by PgBossService.
    RetentionModule,
    // Nightly dashboard figures per org (0127). Pulls ReportsModule's graph
    // into the worker: the cost of reusing the ONE headline calculation.
    KpiSnapshotsModule,
    // Heartbeat, API health check and incident clocks for Cliq alerts (§10.50).
    AlertsModule,
    /*
     * For the welcome-reconcile job (§10.33). It pulls PasswordResetService
     * (and, through AuthModule, Organizations/Activity/OrgOptions) into the
     * worker — heavier than this module's usual lean diet, and the honest
     * cost of REUSING the one credential-minting path instead of writing a
     * second: sendWelcomeMany mints the token the API also mints, and two
     * implementations would be two ways to create a sign-in credential.
     * No HTTP server runs here, so AuthController is constructed and never
     * routed.
     */
    AuthModule,
    // AI tutor ingestion: the 'tutor-ingest' consumer and the nightly
    // reconcile (v2 docs/ai-tutor/02 §1). Pulls MediaModule for R2.
    TutorIngestWorkerModule,
    // Learning history import jobs and their housekeeping (0128).
    HistoryImportCoreModule,
  ],
  providers: [PgBossService],
})
export class WorkerModule {}
