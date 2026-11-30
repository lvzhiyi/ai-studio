import { Module } from '@nestjs/common';
import { LlmModule } from '../llm/llm.module';
import { DramaRunService } from '../plugins/drama/drama-run.service';
import { ENGINE_ADAPTER } from './engine-port';
import { RunController } from './run.controller';
import { RunStore } from './run-store';
import { StudioEngineAdapter } from './studio-engine.adapter';
import { RunWorker } from './run-worker';
import { WorkspaceController } from './workspace.controller';

@Module({
  imports: [LlmModule],
  controllers: [RunController, WorkspaceController],
  providers: [
    RunStore,
    DramaRunService,
    RunWorker,
    StudioEngineAdapter,
    { provide: ENGINE_ADAPTER, useExisting: StudioEngineAdapter },
  ],
})
export class AgentModule {}
