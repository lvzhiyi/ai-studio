import { Antigravity } from './antigravity';
import {ChatGPT} from './chatgpt';
import { Module } from '@nestjs/common';
import { CostCoreModule } from '../cost/cost-core.module';
import { LlmService } from './llm.service';
import { ModelSettings } from './model-settings';
import { ModelsController } from './models.controller';
import { ModelMediaController } from './model-media.controller';

/** 上游模型调用，分镜和道具绘图共用。 */
@Module({
  imports: [CostCoreModule],
  controllers: [ModelsController, ModelMediaController],
  providers: [Antigravity, ChatGPT, LlmService, ModelSettings],
  exports: [LlmService, ModelSettings, CostCoreModule],
})
export class LlmModule {}
