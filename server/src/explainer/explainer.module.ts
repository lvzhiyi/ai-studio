import { Module } from '@nestjs/common';
import { AgentModule } from '../agent/agent.module';
import { LlmModule } from '../llm/llm.module';
import { AvatarVideoService } from './avatar-video.service';
import { ChatCutMcpClient } from './chatcut-mcp.client';
import { ColabAvatarService } from './colab-avatar.service';
import { ExplainerController } from './explainer.controller';
import { ExplainerService } from './explainer.service';
import { ExplainerStore } from './explainer.store';
import { VolcengineTtsService } from './volcengine-tts.service';

@Module({
  imports: [LlmModule, AgentModule],
  controllers: [ExplainerController],
  providers: [ExplainerStore, ChatCutMcpClient, VolcengineTtsService, AvatarVideoService, ColabAvatarService, ExplainerService],
})
export class ExplainerModule {}
