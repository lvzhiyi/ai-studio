import { ExplainerModule } from '../explainer/explainer.module';
import { Module } from '@nestjs/common';
import { AgentModule } from '../agent/agent.module';
import { LlmModule } from '../llm/llm.module';
import { PlatformSpecValidator } from './platform-spec.validator';
import { PublishAccountStore } from './publish-account.store';
import { PublishStorageModule } from './publish-pack.store';
import { PublishController } from './publish.controller';
import { PublishScheduleService } from './publish-schedule.service';
import { PublishService } from './publish.service';

@Module({
  imports: [AgentModule, LlmModule, ExplainerModule, PublishStorageModule],
  controllers: [PublishController],
  providers: [
    PublishAccountStore,
    PlatformSpecValidator,
    PublishScheduleService,
    PublishService,
  ],
  exports: [
    PublishStorageModule,
    PublishAccountStore,
    PlatformSpecValidator,
    PublishScheduleService,
    PublishService,
  ],
})
export class PublishModule {}
