import { Module } from '@nestjs/common';

import {
  AdminMediaController,
  AdminMediaUploadController,
  AdminResourcesPreviewController,
} from './admin-media.controller';
import {
  LearnerMediaController,
  LearnerResourcesController,
} from './learner-media.controller';
import { ProfileMediaController } from './profile-media.controller';
import { JourneyGateModule } from '@/modules/journeys/journey-gate.module';

import { MediaRepository } from './media.repository';
import { MediaService } from './media.service';
import { ImageStorageService } from './storage/image-storage.service';
import { R2StorageService } from './storage/r2-storage.service';
import { OverdueLockModule } from '@/modules/due-date-extensions/overdue-lock.module';
import { TutorIngestModule } from '@/modules/ai-tutor/ingest/tutor-ingest.module';

/**
 * MediaService is exported so the courses module can drop a lesson's video and
 * captions when the lesson itself is deleted. The repository stays private —
 * exporting it would let another module write `lessons.video_key` without going
 * through the checks in MediaService (§3.2).
 */
@Module({
  imports: [JourneyGateModule, OverdueLockModule, TutorIngestModule],
  controllers: [
    AdminMediaUploadController,
    AdminMediaController,
    AdminResourcesPreviewController,
    LearnerMediaController,
    LearnerResourcesController,
    ProfileMediaController,
  ],
  providers: [MediaService, MediaRepository, R2StorageService, ImageStorageService],
  /**
   * R2StorageService is exported so ScormModule's `s3` driver can reuse the one
   * configured R2 client instead of constructing a second one. It is
   * infrastructure, not a domain repository, so §3.2's "export the service,
   * never the repository" rule is satisfied — MediaRepository stays private.
   */
  /**
   * ImageStorageService is exported for `main.ts` alone, which needs the
   * resolved uploads root to mount `useStaticAssets` — the same reason
   * ScormStorageService is reachable there.
   */
  exports: [MediaService, R2StorageService, ImageStorageService],
})
export class MediaModule {}
