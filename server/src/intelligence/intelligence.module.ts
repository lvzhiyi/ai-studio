import { Module } from '@nestjs/common';
import { LlmModule } from '../llm/llm.module';
import { AiResearchService } from './ai-research';
import { IntelligenceController } from './intelligence.controller';
import { IntelligenceSchedulerService } from './intelligence-scheduler.service';
import { OwnerLock } from './owner-lock';
import { RadarController } from './radar.controller';
import { RadarService } from './radar.service';

@Module({
  imports: [LlmModule],
  controllers: [IntelligenceController, RadarController],
  providers: [OwnerLock, AiResearchService, RadarService, IntelligenceSchedulerService],
})
export class IntelligenceModule {}
