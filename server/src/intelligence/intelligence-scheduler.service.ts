import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { readdirSync } from 'node:fs';
import { IntelligenceController } from './intelligence.controller';
import { RadarService } from './radar.service';

const CHECK_INTERVAL_MS = 15 * 60_000;
const VALID_OWNER_RE = /^(local|[a-f0-9]{64})$/;

@Injectable()
export class IntelligenceSchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(IntelligenceSchedulerService.name);
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;

  constructor(
    private readonly radar: RadarService,
    @Optional() private readonly intelligence?: IntelligenceController,
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  private resolveIntelligence(): IntelligenceController | undefined {
    if (this.intelligence) return this.intelligence;
    if (!this.moduleRef) return undefined;
    try {
      return this.moduleRef.get(IntelligenceController);
    } catch {
      return undefined;
    }
  }

  onModuleInit(): void {
    if (
      process.env.NODE_ENV === 'test' ||
      process.env.INTELLIGENCE_SCHEDULER_DISABLED === '1'
    ) {
      return;
    }
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.runCycle();
    }, CHECK_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private discoverOwners(): string[] {
    const dir = process.env.INTELLIGENCE_DATA_DIR || 'data/intelligence';
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      this.logger.warn('读取情报数据目录失败');
      return [];
    }

    const owners = new Set<string>();
    for (const name of entries) {
      if (!name.endsWith('.json')) continue;
      const stem = name.slice(0, -'.json'.length);
      const owner = stem.startsWith('radar-') ? stem.slice('radar-'.length) : stem;
      if (VALID_OWNER_RE.test(owner)) {
        owners.add(owner);
      }
    }
    return [...owners].sort();
  }

  async runCycle(nowMs = Date.now()): Promise<{ radarRuns: number; watchRuns: number }> {
    if (this.inFlight) {
      return { radarRuns: 0, watchRuns: 0 };
    }
    this.inFlight = true;
    let radarRuns = 0;
    let watchRuns = 0;
    try {
      const owners = this.discoverOwners();
      for (const owner of owners) {
        try {
          radarRuns += await this.radar.runDueScheduledRadarForOwner(owner, nowMs);
        } catch (error) {
          this.logger.warn(
            `热点雷达定时巡检异常：${error instanceof Error ? error.name : 'Error'}`,
          );
        }
        const intelligence = this.resolveIntelligence();
        if (intelligence) {
          try {
            watchRuns += await intelligence.runDueScheduledWatchesForOwner(owner, nowMs);
          } catch (error) {
            this.logger.warn(
              `监控任务定时巡检异常：${error instanceof Error ? error.name : 'Error'}`,
            );
          }
        }
      }
      return { radarRuns, watchRuns };
    } finally {
      this.inFlight = false;
    }
  }
}
