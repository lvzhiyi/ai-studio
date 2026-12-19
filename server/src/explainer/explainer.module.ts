import { PublishStorageModule } from '../publish/publish-pack.store';
import { Module } from '@nestjs/common';
import { AgentModule } from '../agent/agent.module';
import { LlmModule } from '../llm/llm.module';
import { AvatarVideoService } from './avatar-video.service';
import { ChatCutMcpClient } from './chatcut-mcp.client';
import { ColabAvatarService } from './colab-avatar.service';
import { ExplainerController } from './explainer.controller';
import { ExplainerService } from './explainer.service';
import { ExplainerStore } from './explainer.store';
import { FlowAutoController } from './flow-auto.controller';
import { FlowAutoService } from './flow-auto.service';
import { FlowBrowser } from './flow-browser';
import { VolcengineTtsService } from './volcengine-tts.service';
import { LivePhoneService } from './live-phone';
import { LiveProductionController } from './live-production.controller';
import { LiveProductionService } from './live-production.service';

@Module({
  imports: [LlmModule, AgentModule, PublishStorageModule],
  exports: [ExplainerStore],
  controllers: [ExplainerController, LiveProductionController, FlowAutoController],
  providers: [ExplainerStore, ChatCutMcpClient, VolcengineTtsService, AvatarVideoService, ColabAvatarService, ExplainerService,
    LivePhoneService, LiveProductionService, FlowBrowser, FlowAutoService],
})
export class ExplainerModule {}
