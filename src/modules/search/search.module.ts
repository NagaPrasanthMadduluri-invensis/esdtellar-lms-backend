import { Module } from '@nestjs/common';

import { LearnerSearchController } from './learner-search.controller';
import { SearchRepository } from './search.repository';
import { SearchService } from './search.service';

@Module({
  controllers: [LearnerSearchController],
  providers: [SearchService, SearchRepository],
})
export class SearchModule {}
