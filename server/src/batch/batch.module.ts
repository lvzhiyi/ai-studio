import { Module } from '@nestjs/common';
import { AgentModule } from '../agent/agent.module';
import { LlmModule } from '../llm/llm.module';
import { BatchController } from './batch.controller';
import { BatchService } from './batch.service';
import { BatchStore } from './batch.store';

@Module({
  imports: [LlmModule, AgentModule],
  controllers: [BatchController],
  providers: [BatchStore, BatchService],
  exports: [BatchStore, BatchService],
})
export class BatchModule {}
