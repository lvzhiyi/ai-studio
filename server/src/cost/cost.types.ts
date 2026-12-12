import { HttpException, HttpStatus } from '@nestjs/common';

export type UsageKind = 'text' | 'image' | 'video' | 'voice_convert' | 'motion_control';

export interface ModelPricingEntry {
  provider: string;
  model: string;
  kind: UsageKind;
  currency: 'USD';
  inputPer1MTokens?: number;
  outputPer1MTokens?: number;
  perImage?: number;
  perVideoSec?: number;
  perCall?: number;
  source: 'builtin' | 'env' | 'custom';
}

export interface BudgetConfig {
  dailyLimitUsd: number | null;
  perBatchLimitUsd: number | null;
  perTaskLimitUsd: number | null;
  warningRatio: number;
  updatedAt: string;
}

export interface CostContext {
  owner: string;
  projectId?: string;
  episodeId?: string;
  batchId?: string;
  taskId?: string;
}

export interface CostLedgerEntry {
  id: string;
  owner: string;
  date: string;
  month: string;
  timestamp: string;
  kind: UsageKind;
  provider: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  imageCount?: number;
  videoSec?: number;
  callCount: number;
  costUsd: number;
  estimated: boolean;
  projectId?: string;
  episodeId?: string;
  batchId?: string;
  taskId?: string;
}

export interface CostBucketSummary {
  costUsd: number;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  imageCount: number;
  videoSec: number;
}

export interface CostByDayItem extends CostBucketSummary {
  date: string;
}

export interface CostByProjectItem extends CostBucketSummary {
  projectId: string;
  projectTitle?: string;
  completedFilms: number;
  avgCostPerFilmUsd: number | null;
}

export interface CostByProviderItem extends CostBucketSummary {
  provider: string;
  model: string;
  kind: UsageKind;
}

export interface CostSummaryResponse {
  currency: 'USD';
  todayDate: string;
  currentMonth: string;
  today: CostBucketSummary;
  month: CostBucketSummary;
  completedFilms: {
    total: number;
    vlog: number;
    dance: number;
  };
  avgCostPerFilmUsd: number | null;
  budget: BudgetConfig;
  budgetStatus: {
    dailyUsedUsd: number;
    dailyLimitUsd: number | null;
    dailyRemainingUsd: number | null;
    dailyUsageRatio: number | null;
    dailyExceeded: boolean;
    dailyWarning: boolean;
  };
  byDay: CostByDayItem[];
  byProject: CostByProjectItem[];
  byProvider: CostByProviderItem[];
  recentEntries: CostLedgerEntry[];
}

export interface CostPricingResponse {
  currency: 'USD';
  items: ModelPricingEntry[];
}

export interface UpdateBudgetRequest {
  dailyLimitUsd?: number | null;
  perBatchLimitUsd?: number | null;
  perTaskLimitUsd?: number | null;
  warningRatio?: number;
}

export interface PricingOverrideInput {
  provider: string;
  model?: string;
  kind: UsageKind;
  inputPer1MTokens?: number;
  outputPer1MTokens?: number;
  perImage?: number;
  perVideoSec?: number;
  perCall?: number;
}

export interface UpdatePricingOverrideRequest {
  overrides: PricingOverrideInput[];
}

export class BudgetExceededException extends HttpException {
  readonly code = 'budget_exceeded';

  constructor(
    message: string,
    readonly scope: 'daily' | 'batch' | 'task',
    readonly usedUsd: number,
    readonly limitUsd: number,
  ) {
    super({ statusCode: HttpStatus.PAYMENT_REQUIRED, code: 'budget_exceeded', scope, usedUsd, limitUsd, message }, HttpStatus.PAYMENT_REQUIRED);
  }
}
