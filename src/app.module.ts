import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';

import { AuthGuard } from './common/guards/auth.guard';
import { RateLimitGuard } from './common/guards/rate-limit.guard';
import { MfaEnrolmentGuard } from './common/guards/mfa-enrolment.guard';
import { PlatformAdminGuard } from './common/guards/platform-admin.guard';
import { PermissionsGuard } from './common/guards/permissions.guard';
import { RolesGuard } from './common/guards/roles.guard';
import { TenantContextGuard } from './common/guards/tenant-context.guard';
import { PresenceInterceptor } from './common/interceptors/presence.interceptor';
import configuration from './config/configuration';
import { validateEnv } from './config/env.validation';
import { DatabaseModule } from './database/database.module';
import { AssessmentsModule } from './modules/assessments/assessments.module';
import { AuthModule } from './modules/auth/auth.module';
import { ActivityModule } from './modules/activity/activity.module';
import { FeedbackModule } from './modules/feedback/feedback.module';
import { SurveysModule } from './modules/surveys/surveys.module';
import { CatalogueModule } from './modules/catalogue/catalogue.module';
import { ExternalCertificationsModule } from './modules/external-certifications/external-certifications.module';
import { EmailModule } from './modules/email/email.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { GeoModule } from './modules/geo/geo.module';
import { OrgOptionsModule } from './modules/org-options/org-options.module';
import { ServicesModule } from './modules/services/services.module';
import { BillingModule } from './modules/billing/billing.module';
import { SeatsModule } from './modules/seats/seats.module';
import { CommunityModule } from './modules/community/community.module';
import { MessagesModule } from './modules/messages/messages.module';
import { ReferralsModule } from './modules/referrals/referrals.module';
import { MyDataModule } from './modules/my-data/my-data.module';
import { IncidentsModule } from './modules/incidents/incidents.module';
import { AlertsModule } from './modules/alerts/alerts.module';
import { AlertsApiWatchModule } from './modules/alerts/alerts-api-watch.module';
import { HealthModule } from './modules/health/health.module';
import { XapiModule } from './modules/xapi/xapi.module';
import { HrisModule } from './modules/hris/hris.module';
import { HrIntegrationsModule } from './modules/hr-integrations/hr-integrations.module';
import { HistoryImportModule } from './modules/history-import/history-import.module';
import { DueDateExtensionsModule } from './modules/due-date-extensions/due-date-extensions.module';
import { ProgressRangeModule } from './modules/progress-range/progress-range.module';
import { BadgesModule } from './modules/badges/badges.module';
import { CertificatesModule } from './modules/certificates/certificates.module';
import { CompetenciesModule } from './modules/competencies/competencies.module';
import { AiInsightsModule } from './modules/ai-insights/ai-insights.module';
import { AiTutorModule } from './modules/ai-tutor/ai-tutor.module';
import { AiAssistantModule } from './modules/ai-assistant/ai-assistant.module';
import { EngagementModule } from './modules/engagement/engagement.module';
import { CoursesModule } from './modules/courses/courses.module';
import { CourseResourcesModule } from './modules/course-resources/course-resources.module';
import { LearnerModule } from './modules/learner/learner.module';
import { LeaderboardModule } from './modules/leaderboard/leaderboard.module';
import { LearningHoursModule } from './modules/learning-hours/learning-hours.module';
import { JourneysModule } from './modules/journeys/journeys.module';
import { SearchModule } from './modules/search/search.module';
import { MediaModule } from './modules/media/media.module';
import { OrganizationsModule } from './modules/organizations/organizations.module';
import { ReportsModule } from './modules/reports/reports.module';
import { RolesModule } from './modules/roles/roles.module';
import { ScormModule } from './modules/scorm/scorm.module';
import { SessionsModule } from './modules/sessions/sessions.module';
import { UsersModule } from './modules/users/users.module';
import { AuditModule } from '@/modules/audit/audit.module';
import { LessonNotesModule } from '@/modules/lesson-notes/lesson-notes.module';
import { ExternalLearningModule } from '@/modules/external-learning/external-learning.module';
import { TutorIngestWorkerModule } from '@/modules/ai-tutor/ingest/tutor-ingest-worker.module';
import { TutorReadinessModule } from '@/modules/ai-tutor/readiness/tutor-readiness.module';
import { AuditMiddleware } from '@/modules/audit/audit.middleware';

@Module({
  imports: [
    AuditModule,
    RolesModule,
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
      load: [configuration],
      validate: validateEnv,
      cache: true,
    }),
    DatabaseModule,
    AuthModule,
    OrganizationsModule,
    UsersModule,
    CoursesModule,
    CourseResourcesModule,
    // AI tutor content index (0125): hooks' queue + readiness for admins.
    TutorIngestWorkerModule,
    TutorReadinessModule,
    AssessmentsModule,
    SessionsModule,
    CertificatesModule,
    CompetenciesModule,
    AiInsightsModule,
    AiTutorModule,
    AiAssistantModule,
    EngagementModule,
    LearnerModule,
    LessonNotesModule,
    ExternalLearningModule,
    ScormModule,
    ReportsModule,
    MediaModule,
    LearningHoursModule,
    LeaderboardModule,
    JourneysModule,
    SearchModule,
    BadgesModule,
    ActivityModule,
    FeedbackModule,
    SurveysModule,
    CatalogueModule,
    ExternalCertificationsModule,
    NotificationsModule,
    EmailModule,
    GeoModule,
    OrgOptionsModule,
    ServicesModule,
    BillingModule,
    SeatsModule,
    CommunityModule,
    MessagesModule,
    ReferralsModule,
    MyDataModule,
    // 0066: security incident register (platform only).
    IncidentsModule,
    // 0068: Cliq alerts, the API's watch on the worker, and GET /api/health.
    AlertsModule,
    AlertsApiWatchModule,
    HealthModule,
    // 0090: xAPI receive (Learning Record Store, connections, External completions).
    XapiModule,
    HrisModule,
    HrIntegrationsModule,
    // 0132: learning history import from an old LMS (External completions, source 'import').
    HistoryImportModule,
    // 0098: due-date lock and "ask for more time".
    DueDateExtensionsModule,
    // 0100: My progress by date range, and sharing it with a manager.
    ProgressRangeModule,
  ],
  providers: [
    // Order matters, and all four are global so a new controller is covered
    // the moment it is written:
    //   1. AuthGuard populates request.user from the verified JWT.
    //   2. RolesGuard reads it to enforce @Roles.
    //   3. PlatformAdminGuard enforces the finer @PlatformAdmin restriction,
    //      same shape as RolesGuard but checked against the platform org id.
    //   4. TenantContextGuard mints request.orgScope from request.user last,
    //      once every authorization decision above it has already passed.
    { provide: APP_GUARD, useClass: AuthGuard },
    //   1b. RateLimitGuard counts the request: per user once AuthGuard has
    //       identified them, per IP on a public route (common/rate-limit).
    { provide: APP_GUARD, useClass: RateLimitGuard },
    //   1c. MfaEnrolmentGuard holds an admin without two-step sign-in at the
    //       setup routes (mandatory for admins, 2026-11-18).
    { provide: APP_GUARD, useClass: MfaEnrolmentGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    //   3b. PermissionsGuard checks @Permissions() from the token's claim,
    //       after the role gate and before anything reads the database.
    { provide: APP_GUARD, useClass: PermissionsGuard },
    { provide: APP_GUARD, useClass: PlatformAdminGuard },
    { provide: APP_GUARD, useClass: TenantContextGuard },
    // Records last-seen for the Messages presence dot. After the guards, so
    // request.user is set; throttled and best-effort (0055).
    { provide: APP_INTERCEPTOR, useClass: PresenceInterceptor },
  ],
})
export class AppModule implements NestModule {
  /**
   * The audit middleware, applied to EVERY route.
   *
   * Middleware rather than an interceptor, and the difference is not
   * stylistic — Nest runs guards BEFORE interceptors, so an interceptor
   * never sees a request refused by `RolesGuard`, `PermissionsGuard` or
   * `PlatformAdminGuard`. That was the first version and testing caught it:
   * a tenant admin POSTing to a `@PlatformAdmin()` route got its 403 and
   * wrote no audit row at all. "Who tried to reach billing" is precisely
   * what an audit log is opened for.
   *
   * Middleware runs ahead of every guard and records on `res.on('finish')`,
   * so it sees the response whatever produced it — handler, guard, filter,
   * or the router's own 404. `audit.middleware.ts` carries the rest.
   */
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(AuditMiddleware).forRoutes('*');
  }
}
