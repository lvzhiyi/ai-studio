import { Module } from '@nestjs/common';
import { LlmModule } from '../llm/llm.module';
import { DramaRunService } from '../plugins/drama/drama-run.service';
import { ENGINE_ADAPTER } from './engine-port';
import { RunController } from './run.controller';
import { RunStore } from './run-store';
import { StudioEngineAdapter } from './studio-engine.adapter';
import { RunWorker } from './run-worker';
import { WorkspaceController } from './workspace.controller';
import { VlogController } from '../vlog/vlog.controller';
import { ChannelBootstrapController } from '../vlog/channel-bootstrap.controller';
import { VlogStore } from '../vlog/vlog.store';
import { IdempotencyStore } from '../vlog/idempotency.store';
import { AutopilotService } from '../vlog/autopilot.service';
import { ChannelMatrixService } from '../vlog/channel-matrix.service';
import { DanceCloneController } from '../dance/dance-clone.controller';
import { DanceCloneStore } from '../dance/dance-clone.store';
import { DancePoolController } from '../dance/dance-pool.controller';
import { DancePoolStore } from '../dance/dance-pool.store';

@Module({
  imports: [LlmModule],
  controllers: [RunController, WorkspaceController, VlogController, ChannelBootstrapController, DanceCloneController, DancePoolController],
  providers: [
    RunStore,
    VlogStore,
    DanceCloneStore,
    DancePoolStore,
    IdempotencyStore,
    AutopilotService,
    ChannelMatrixService,
    DramaRunService,
    RunWorker,
    StudioEngineAdapter,
    { provide: ENGINE_ADAPTER, useExisting: StudioEngineAdapter },
  ],
  exports: [
    VlogStore,
    DanceCloneStore,
    DancePoolStore,
    IdempotencyStore,
    AutopilotService,
    ChannelMatrixService,
    StudioEngineAdapter,
  ],
})
export class AgentModule {}
