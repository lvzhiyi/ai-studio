import { Module } from '@nestjs/common';
import { AgentModule } from '../agent/agent.module';
import { BatchModule } from '../batch/batch.module';
import { CostCoreModule } from './cost-core.module';
import { CostController } from './cost.controller';

@Module({
  imports: [CostCoreModule, AgentModule, BatchModule],
  controllers: [CostController],
  exports: [CostCoreModule],
})
export class CostModule {}
