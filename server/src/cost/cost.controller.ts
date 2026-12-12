import { BadRequestException, Body, Controller, Get, Optional, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { SessionGuard, type StudioRequest } from '../auth/session';
import { BatchStore } from '../batch/batch.store';
import { DanceCloneStore } from '../dance/dance-clone.store';
import { AutopilotService } from '../vlog/autopilot.service';
import { record, scopeOf } from '../vlog/vlog-prompt';
import { VlogStore } from '../vlog/vlog.store';
import { CostService } from './cost.service';
import type { PricingOverrideInput, UpdateBudgetRequest } from './cost.types';

@Controller('api/cost')
@UseGuards(SessionGuard)
@Throttle({ default: { limit: 120, ttl: 60_000 } })
export class CostController {
  constructor(
    private readonly cost: CostService,
    @Optional() private readonly vlogStore?: VlogStore,
    @Optional() private readonly autopilot?: AutopilotService,
    @Optional() private readonly danceStore?: DanceCloneStore,
    @Optional() private readonly batchStore?: BatchStore,
  ) {}

  @Get('summary')
  summary(@Req() req: StudioRequest, @Query('days') rawDays?: string) {
    const owner = scopeOf(req);
    const parsedDays = rawDays !== undefined && /^\d+$/.test(rawDays) ? Number(rawDays) : 7;
    const completedFilms = this.collectCompletedFilms(owner);
    return this.cost.summarize(owner, { days: parsedDays, completedFilms });
  }

  @Get('budget')
  getBudget(@Req() req: StudioRequest) {
    return this.cost.getBudget(scopeOf(req));
  }

  @Put('budget')
  updateBudget(@Req() req: StudioRequest, @Body() body: unknown) {
    const fields = record(body);
    const input: UpdateBudgetRequest = {};
    if ('dailyLimitUsd' in fields) input.dailyLimitUsd = parseOptionalLimit(fields.dailyLimitUsd, '日预算上限');
    if ('perBatchLimitUsd' in fields) input.perBatchLimitUsd = parseOptionalLimit(fields.perBatchLimitUsd, '单批预算上限');
    if ('perTaskLimitUsd' in fields) input.perTaskLimitUsd = parseOptionalLimit(fields.perTaskLimitUsd, '单任务预算上限');
    if ('warningRatio' in fields) {
      if (typeof fields.warningRatio !== 'number' || !Number.isFinite(fields.warningRatio) || fields.warningRatio < 0.1 || fields.warningRatio > 1) {
        throw new BadRequestException('预警比例须在 0.1 到 1.0 之间');
      }
      input.warningRatio = fields.warningRatio;
    }
    return this.cost.updateBudget(scopeOf(req), input);
  }

  @Get('pricing')
  getPricing(@Req() req: StudioRequest) {
    return this.cost.getPricing(scopeOf(req));
  }

  @Put('pricing')
  updatePricing(@Req() req: StudioRequest, @Body() body: unknown) {
    const fields = record(body);
    if (!Array.isArray(fields.overrides)) {
      throw new BadRequestException('请提供 overrides 数组');
    }
    return this.cost.updatePricing(scopeOf(req), fields.overrides as PricingOverrideInput[]);
  }

  private collectCompletedFilms(owner: string) {
    const byProject = new Map<string, { title: string; completedFilms: number }>();
    let vlog = 0;

    if (this.vlogStore) {
      const tasks = this.autopilot?.listByOwner(owner) ?? [];
      const succeededByEpisode = new Set(tasks.filter((t) => t.phase === 'succeeded').map((t) => t.episodeId));
      for (const proj of this.vlogStore.listProjects(owner)) {
        let count = 0;
        for (const ep of proj.episodes) {
          if (ep.render?.export?.succeeded === true || succeededByEpisode.has(ep.id)) {
            count += 1;
          }
        }
        vlog += count;
        byProject.set(proj.id, { title: proj.title, completedFilms: count });
      }
    }

    const danceSucceededIds = new Set<string>();
    if (this.batchStore) {
      for (const batch of this.batchStore.list(owner)) {
        if (batch.kind !== 'dance_variants') continue;
        for (const item of batch.items) {
          if (item.status === 'succeeded' && item.danceProjectId) {
            danceSucceededIds.add(item.danceProjectId);
          }
        }
      }
    }
    if (this.danceStore) {
      for (const dp of this.danceStore.list(owner)) {
        if ((dp as { composeSucceeded?: boolean }).composeSucceeded) {
          danceSucceededIds.add(dp.id);
        }
        if (danceSucceededIds.has(dp.id)) {
          byProject.set(dp.id, { title: dp.title, completedFilms: 1 });
        } else if (!byProject.has(dp.id)) {
          byProject.set(dp.id, { title: dp.title, completedFilms: 0 });
        }
      }
    }

    return { vlog, dance: danceSucceededIds.size, byProject };
  }
}

function parseOptionalLimit(raw: unknown, label: string): number | null {
  if (raw === null || raw === '') return null;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 1_000_000) {
    throw new BadRequestException(`${label}须为 0 到 1000000 之间的数字或 null`);
  }
  return raw === 0 ? null : raw;
}
