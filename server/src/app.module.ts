import { ExplainerModule } from './explainer/explainer.module';
import { IntelligenceModule } from './intelligence/intelligence.module';
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { AgentModule } from './agent/agent.module';
import { BatchModule } from './batch/batch.module';
import { CostModule } from './cost/cost.module';
import { DeviceThrottlerGuard } from './common/device-throttler.guard';
import { HealthController } from './health.controller';
import { PublishModule } from './publish/publish.module';
import { StoryboardModule } from './storyboard/storyboard.module';
import { AuthModule } from './auth/auth.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ThrottlerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => [
        { ttl: 60_000, limit: Number(config.get('RATE_LIMIT_PER_MINUTE') ?? 10) },
      ],
    }),
    StoryboardModule,
    AuthModule,
    AgentModule,
    BatchModule,
    CostModule,
    PublishModule,
    IntelligenceModule,
    ExplainerModule,
  ],
  controllers: [HealthController],
  providers: [{ provide: APP_GUARD, useClass: DeviceThrottlerGuard }],
})
export class AppModule {}
