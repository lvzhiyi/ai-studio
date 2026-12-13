import { Module } from '@nestjs/common';
import { LlmModule } from '../llm/llm.module';
import { AiResearchService } from './ai-research';
import { IntelligenceController } from './intelligence.controller';
import { RadarController } from './radar.controller';
import { RadarService } from './radar.service';

@Module({
  imports: [LlmModule],
  controllers: [IntelligenceController, RadarController],
  providers: [AiResearchService, RadarService],
})
export class IntelligenceModule {}
