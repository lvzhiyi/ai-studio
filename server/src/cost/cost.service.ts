import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { mergePricingCatalog, normalizePricingInput, parseEnvPricing, resolveUnitPrice } from './cost-pricing';
import { clampRatio, CostStore, normalizeLimit } from './cost.store';
import {
  BudgetExceededException,
  type BudgetConfig,
  type CostBucketSummary,
  type CostByDayItem,
  type CostByProjectItem,
  type CostByProviderItem,
  type CostContext,
  type CostLedgerEntry,
  type CostPricingResponse,
  type CostSummaryResponse,
  type PricingOverrideInput,
  type UpdateBudgetRequest,
  type UsageKind,
} from './cost.types';

@Injectable()
export class CostService {
  private readonly envPricing;

  constructor(
    private readonly config: ConfigService,
    private readonly store: CostStore,
  ) {
    this.envPricing = parseEnvPricing(config.get<string>('STUDIO_MODEL_PRICING_JSON'));
  }

  getBudget(owner: string): BudgetConfig {
    return this.store.readBudget(owner);
  }

  updateBudget(owner: string, input: UpdateBudgetRequest): BudgetConfig {
    const current = this.store.readBudget(owner);
    const next: BudgetConfig = {
      dailyLimitUsd: input.dailyLimitUsd !== undefined ? normalizeLimit(input.dailyLimitUsd) : current.dailyLimitUsd,
      perBatchLimitUsd: input.perBatchLimitUsd !== undefined ? normalizeLimit(input.perBatchLimitUsd) : current.perBatchLimitUsd,
      perTaskLimitUsd: input.perTaskLimitUsd !== undefined ? normalizeLimit(input.perTaskLimitUsd) : current.perTaskLimitUsd,
      warningRatio: input.warningRatio !== undefined ? clampRatio(input.warningRatio) : current.warningRatio,
      updatedAt: new Date().toISOString(),
    };
    return this.store.saveBudget(owner, next);
  }

  getPricing(owner: string): CostPricingResponse {
    const custom = this.store.readPricingOverrides(owner);
    return {
      currency: 'USD',
      items: mergePricingCatalog(this.envPricing, custom),
    };
  }

  updatePricing(owner: string, overrides: PricingOverrideInput[]): CostPricingResponse {
    if (!Array.isArray(overrides) || overrides.length > 100) {
      throw new BadRequestException('单价覆盖列表格式不正确（最多 100 条）');
    }
    const clean = overrides.map((row) => {
      const normalized = normalizePricingInput(row, 'custom');
      if (!normalized) throw new BadRequestException('模型单价条目格式不正确');
      return normalized;
    });
    this.store.savePricingOverrides(owner, clean);
    return this.getPricing(owner);
  }

  assertWithinBudget(
    owner: string,
    context?: Pick<CostContext, 'batchId' | 'taskId' | 'projectId'>,
    now = new Date(),
  ): void {
    const budget = this.store.readBudget(owner);
    if (!budget.dailyLimitUsd && !budget.perBatchLimitUsd && !budget.perTaskLimitUsd) {
      return;
    }

    const { date, month } = formatDateParts(now);
    const entries = this.store.listEntries(owner, [month]);

    if (budget.dailyLimitUsd !== null) {
      const dailyUsed = roundUsd(
        entries.filter((e) => e.date === date).reduce((sum, e) => sum + e.costUsd, 0),
      );
      if (dailyUsed >= budget.dailyLimitUsd) {
        throw new BudgetExceededException(
          `已触发日预算熔断：今日已用 $${dailyUsed.toFixed(4)}，达到日上限 $${budget.dailyLimitUsd.toFixed(2)}`,
          'daily',
          dailyUsed,
          budget.dailyLimitUsd,
        );
      }
    }

    if (context?.batchId && budget.perBatchLimitUsd !== null) {
      const allEntries = this.store.listEntries(owner);
      const batchUsed = roundUsd(
        allEntries.filter((e) => e.batchId === context.batchId).reduce((sum, e) => sum + e.costUsd, 0),
      );
      if (batchUsed >= budget.perBatchLimitUsd) {
        throw new BudgetExceededException(
          `已触发单批预算熔断：本批次已用 $${batchUsed.toFixed(4)}，达到上限 $${budget.perBatchLimitUsd.toFixed(2)}`,
          'batch',
          batchUsed,
          budget.perBatchLimitUsd,
        );
      }
    }

    if (context?.taskId && budget.perTaskLimitUsd !== null) {
      const taskUsed = roundUsd(
        entries.filter((e) => e.taskId === context.taskId).reduce((sum, e) => sum + e.costUsd, 0),
      );
      if (taskUsed >= budget.perTaskLimitUsd) {
        throw new BudgetExceededException(
          `已触发单任务预算熔断：当前任务已用 $${taskUsed.toFixed(4)}，达到上限 $${budget.perTaskLimitUsd.toFixed(2)}`,
          'task',
          taskUsed,
          budget.perTaskLimitUsd,
        );
      }
    }
  }

  recordTextUsage(input: {
    context: CostContext;
    provider: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    estimated: boolean;
  }): CostLedgerEntry {
    const catalog = this.getPricing(input.context.owner).items;
    const price = resolveUnitPrice(catalog, 'text', input.provider, input.model);
    const inTok = Math.max(0, Math.round(input.inputTokens));
    const outTok = Math.max(0, Math.round(input.outputTokens));
    const costUsd = roundUsd(
      (inTok / 1_000_000) * (price.inputPer1MTokens ?? 0)
      + (outTok / 1_000_000) * (price.outputPer1MTokens ?? 0),
    );
    return this.writeLedger(input.context, {
      kind: 'text',
      provider: input.provider,
      model: input.model,
      inputTokens: inTok,
      outputTokens: outTok,
      totalTokens: inTok + outTok,
      callCount: 1,
      costUsd,
      estimated: input.estimated,
    });
  }

  recordImageUsage(input: {
    context: CostContext;
    provider: string;
    model: string;
    imageCount?: number;
  }): CostLedgerEntry {
    const count = Math.max(1, Math.round(input.imageCount ?? 1));
    const catalog = this.getPricing(input.context.owner).items;
    const price = resolveUnitPrice(catalog, 'image', input.provider, input.model);
    const costUsd = roundUsd(count * (price.perImage ?? 0));
    return this.writeLedger(input.context, {
      kind: 'image',
      provider: input.provider,
      model: input.model,
      imageCount: count,
      callCount: 1,
      costUsd,
      estimated: false,
    });
  }

  recordVideoUsage(input: {
    context: CostContext;
    kind: 'video' | 'motion_control';
    provider: string;
    model: string;
    videoSec: number;
  }): CostLedgerEntry {
    const sec = Math.max(0, Math.round(input.videoSec * 100) / 100);
    const catalog = this.getPricing(input.context.owner).items;
    const price = resolveUnitPrice(catalog, input.kind, input.provider, input.model);
    const costUsd = roundUsd(sec * (price.perVideoSec ?? 0));
    return this.writeLedger(input.context, {
      kind: input.kind,
      provider: input.provider,
      model: input.model,
      videoSec: sec,
      callCount: 1,
      costUsd,
      estimated: false,
    });
  }

  recordVoiceConvertUsage(input: {
    context: CostContext;
    provider: string;
    model: string;
  }): CostLedgerEntry {
    const catalog = this.getPricing(input.context.owner).items;
    const price = resolveUnitPrice(catalog, 'voice_convert', input.provider, input.model);
    const costUsd = roundUsd(price.perCall ?? 0);
    return this.writeLedger(input.context, {
      kind: 'voice_convert',
      provider: input.provider,
      model: input.model,
      callCount: 1,
      costUsd,
      estimated: false,
    });
  }

  summarize(
    owner: string,
    options?: {
      days?: number;
      completedFilms?: {
        vlog: number;
        dance: number;
        byProject?: Map<string, { title: string; completedFilms: number }>;
      };
    },
    now = new Date(),
  ): CostSummaryResponse {
    const { date: todayDate, month: currentMonth } = formatDateParts(now);
    const days = Math.min(90, Math.max(1, Math.floor(options?.days ?? 7)));
    const allEntries = this.store.listEntries(owner);
    const budget = this.store.readBudget(owner);

    const today = emptyBucket();
    const month = emptyBucket();
    const dayMap = new Map<string, CostByDayItem>();
    const projectMap = new Map<string, CostByProjectItem>();
    const providerMap = new Map<string, CostByProviderItem>();

    const cutoffDate = formatDateParts(new Date(now.getTime() - (days - 1) * 86_400_000)).date;

    for (const entry of allEntries) {
      if (entry.date === todayDate) addToBucket(today, entry);
      if (entry.month === currentMonth) addToBucket(month, entry);

      if (entry.date >= cutoffDate) {
        let dayItem = dayMap.get(entry.date);
        if (!dayItem) {
          dayItem = { date: entry.date, ...emptyBucket() };
          dayMap.set(entry.date, dayItem);
        }
        addToBucket(dayItem, entry);
      }

      if (entry.month === currentMonth) {
        const provKey = `${entry.kind}:${entry.provider}:${entry.model}`;
        let provItem = providerMap.get(provKey);
        if (!provItem) {
          provItem = { provider: entry.provider, model: entry.model, kind: entry.kind, ...emptyBucket() };
          providerMap.set(provKey, provItem);
        }
        addToBucket(provItem, entry);

        const projId = entry.projectId ?? '_unassigned';
        let projItem = projectMap.get(projId);
        if (!projItem) {
          const meta = options?.completedFilms?.byProject?.get(projId);
          projItem = {
            projectId: projId,
            ...(meta?.title && { projectTitle: meta.title }),
            completedFilms: meta?.completedFilms ?? 0,
            avgCostPerFilmUsd: null,
            ...emptyBucket(),
          };
          projectMap.set(projId, projItem);
        }
        addToBucket(projItem, entry);
      }
    }

    for (const proj of projectMap.values()) {
      proj.costUsd = roundUsd(proj.costUsd);
      proj.avgCostPerFilmUsd = proj.completedFilms > 0 ? roundUsd(proj.costUsd / proj.completedFilms) : null;
    }

    const vlogFilms = options?.completedFilms?.vlog ?? 0;
    const danceFilms = options?.completedFilms?.dance ?? 0;
    const totalFilms = vlogFilms + danceFilms;
    const totalAllCostUsd = roundUsd(allEntries.reduce((sum, e) => sum + e.costUsd, 0));
    const avgCostPerFilmUsd = totalFilms > 0 ? roundUsd(totalAllCostUsd / totalFilms) : null;

    today.costUsd = roundUsd(today.costUsd);
    month.costUsd = roundUsd(month.costUsd);

    const dailyLimitUsd = budget.dailyLimitUsd;
    const dailyUsedUsd = today.costUsd;
    const dailyRemainingUsd = dailyLimitUsd !== null ? roundUsd(Math.max(0, dailyLimitUsd - dailyUsedUsd)) : null;
    const dailyUsageRatio = dailyLimitUsd !== null && dailyLimitUsd > 0
      ? Math.round((dailyUsedUsd / dailyLimitUsd) * 1000) / 1000
      : null;
    const dailyExceeded = dailyLimitUsd !== null && dailyUsedUsd >= dailyLimitUsd;
    const dailyWarning = dailyLimitUsd !== null && (dailyUsageRatio ?? 0) >= budget.warningRatio;

    return {
      currency: 'USD',
      todayDate,
      currentMonth,
      today,
      month,
      completedFilms: {
        total: totalFilms,
        vlog: vlogFilms,
        dance: danceFilms,
      },
      avgCostPerFilmUsd,
      budget,
      budgetStatus: {
        dailyUsedUsd,
        dailyLimitUsd,
        dailyRemainingUsd,
        dailyUsageRatio,
        dailyExceeded,
        dailyWarning,
      },
      byDay: [...dayMap.values()].sort((a, b) => a.date.localeCompare(b.date)),
      byProject: [...projectMap.values()].sort((a, b) => b.costUsd - a.costUsd),
      byProvider: [...providerMap.values()].map((item) => ({ ...item, costUsd: roundUsd(item.costUsd) }))
        .sort((a, b) => b.costUsd - a.costUsd),
      recentEntries: allEntries.slice(-20).reverse(),
    };
  }

  private writeLedger(
    context: CostContext,
    fields: Omit<CostLedgerEntry, 'id' | 'owner' | 'date' | 'month' | 'timestamp' | 'projectId' | 'episodeId' | 'batchId' | 'taskId'>,
  ): CostLedgerEntry {
    const now = new Date();
    const { date, month } = formatDateParts(now);
    const entry: CostLedgerEntry = {
      id: randomUUID(),
      owner: context.owner,
      date,
      month,
      timestamp: now.toISOString(),
      ...fields,
      ...(context.projectId && { projectId: context.projectId }),
      ...(context.episodeId && { episodeId: context.episodeId }),
      ...(context.batchId && { batchId: context.batchId }),
      ...(context.taskId && { taskId: context.taskId }),
    };
    return this.store.appendEntry(context.owner, entry);
  }
}

function formatDateParts(date: Date): { date: string; month: string } {
  const iso = date.toISOString();
  return { date: iso.slice(0, 10), month: iso.slice(0, 7) };
}

function emptyBucket(): CostBucketSummary {
  return {
    costUsd: 0,
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    imageCount: 0,
    videoSec: 0,
  };
}

function addToBucket(bucket: CostBucketSummary, entry: CostLedgerEntry) {
  bucket.costUsd = roundUsd(bucket.costUsd + entry.costUsd);
  bucket.calls += entry.callCount;
  bucket.inputTokens += entry.inputTokens ?? 0;
  bucket.outputTokens += entry.outputTokens ?? 0;
  bucket.totalTokens += entry.totalTokens ?? 0;
  bucket.imageCount += entry.imageCount ?? 0;
  bucket.videoSec = Math.round((bucket.videoSec + (entry.videoSec ?? 0)) * 100) / 100;
}

function roundUsd(val: number): number {
  return Math.round(val * 1_000_000) / 1_000_000;
}
