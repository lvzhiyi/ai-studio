import { BadRequestException } from '@nestjs/common';
import type { StudioRequest } from '../auth/session';
import type { BatchStore } from '../batch/batch.store';
import type { DanceCloneStore } from '../dance/dance-clone.store';
import type { AutopilotService } from '../vlog/autopilot.service';
import type { VlogStore } from '../vlog/vlog.store';
import { CostController } from './cost.controller';
import type { CostService } from './cost.service';

describe('CostController 单元测试', () => {
  const req = { studioUser: undefined } as unknown as StudioRequest;

  it('覆盖 summary 跨模块成片统计、budget/pricing 参数校验', () => {
    const costService = {
      summarize: jest.fn().mockReturnValue({ ok: true }),
      getBudget: jest.fn().mockReturnValue({ dailyLimitUsd: null }),
      updateBudget: jest.fn().mockReturnValue({ dailyLimitUsd: 10 }),
      getPricing: jest.fn().mockReturnValue({ items: [] }),
      updatePricing: jest.fn().mockReturnValue({ items: [] }),
    };
    const vlogStore = {
      listProjects: jest.fn().mockReturnValue([
        { id: 'v1', title: '频道1', episodes: [{ id: 'e1', render: { export: { succeeded: true } } }, { id: 'e2' }] },
      ]),
    };
    const autopilot = {
      listByOwner: jest.fn().mockReturnValue([{ episodeId: 'e2', phase: 'succeeded' }]),
    };
    const danceStore = {
      list: jest.fn().mockReturnValue([
        { id: 'd1', title: '舞1', composeSucceeded: true },
        { id: 'd2', title: '舞2' },
        { id: 'd3', title: '舞3' },
      ]),
    };
    const batchStore = {
      list: jest.fn().mockReturnValue([
        { kind: 'vlog_topics', items: [] },
        { kind: 'dance_variants', items: [{ status: 'succeeded', danceProjectId: 'd2' }] },
      ]),
    };

    const ctrl = new CostController(
      costService as unknown as CostService,
      vlogStore as unknown as VlogStore,
      autopilot as unknown as AutopilotService,
      danceStore as unknown as DanceCloneStore,
      batchStore as unknown as BatchStore,
    );

    expect(ctrl.summary(req, '14')).toEqual({ ok: true });
    expect(costService.summarize).toHaveBeenCalledWith('local', expect.objectContaining({
      days: 14,
      completedFilms: expect.objectContaining({ vlog: 2, dance: 2 }),
    }));

    expect(() => ctrl.updateBudget(req, { dailyLimitUsd: -1 })).toThrow(BadRequestException);
    expect(() => ctrl.updateBudget(req, { warningRatio: 2 })).toThrow(BadRequestException);
    expect(ctrl.updateBudget(req, { dailyLimitUsd: 0, warningRatio: 0.8 })).toEqual({ dailyLimitUsd: 10 });
    expect(() => ctrl.updatePricing(req, { overrides: 'bad' })).toThrow(BadRequestException);
    expect(ctrl.updatePricing(req, { overrides: [] })).toEqual({ items: [] });
  });
});
