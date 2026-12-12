import { AGENT_BASE } from './agent-api';
import { sessionResponse } from './session';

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

export const USAGE_KIND_LABELS: Record<UsageKind, string> = {
  text: '文字模型',
  image: '出图',
  video: '图生视频',
  voice_convert: '音色转换',
  motion_control: '动作驱动',
};

export const PRICING_SOURCE_LABELS: Record<ModelPricingEntry['source'], string> = {
  builtin: '内置参考',
  env: '环境配置',
  custom: '自定义',
};

export function fmtUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '-';
  if (value === 0) return '$0.00';
  if (value < 0.01) return `$${value.toFixed(4)}`;
  if (value < 10) return `$${value.toFixed(3)}`;
  return `$${value.toFixed(2)}`;
}

export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

async function costReq<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(`${AGENT_BASE}/api/cost${path}`, {
    cache: 'no-store',
    method,
    ...(body !== undefined && {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  sessionResponse(response.status);
  if (!response.ok) {
    const data = await response.json().catch(() => null) as { message?: string; error?: string } | null;
    throw new Error(data?.message || data?.error || `成本统计请求失败（HTTP ${response.status}）`);
  }
  return response.json();
}

export const costApi = {
  summary: (days = 7) => costReq<CostSummaryResponse>(`/summary?days=${days}`),
  getBudget: () => costReq<BudgetConfig>('/budget'),
  updateBudget: (body: UpdateBudgetRequest) => costReq<BudgetConfig>('/budget', 'PUT', body),
  getPricing: () => costReq<CostPricingResponse>('/pricing'),
  updatePricing: (overrides: PricingOverrideInput[]) =>
    costReq<CostPricingResponse>('/pricing', 'PUT', { overrides }),
};
