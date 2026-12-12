import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BudgetConfig, CostLedgerEntry, ModelPricingEntry } from './cost.types';

const SCOPE = /^(local|[0-9a-f]{64})$/;
const MONTH_FILE = /^ledger-(\d{4}-\d{2})\.json$/;

@Injectable()
export class CostStore {
  private readonly root: string;

  constructor(private readonly config: ConfigService) {
    this.root = config.get<string>('COST_DATA_DIR') || join(config.get<string>('RUN_DATA_DIR') || 'data/runs', 'cost');
  }

  readBudget(scope: string): BudgetConfig {
    this.checkScope(scope);
    const stored = readJson<Partial<BudgetConfig>>(join(this.root, scope, 'budget.json'));
    const envDaily = parseOptionalPositive(this.config.get<string>('COST_DAILY_LIMIT_USD'));
    const envBatch = parseOptionalPositive(this.config.get<string>('COST_BATCH_LIMIT_USD'));
    const envTask = parseOptionalPositive(this.config.get<string>('COST_TASK_LIMIT_USD'));
    const envWarn = parseRatio(this.config.get<string>('COST_WARNING_RATIO'), 0.8);

    return {
      dailyLimitUsd: stored && 'dailyLimitUsd' in stored ? normalizeLimit(stored.dailyLimitUsd) : envDaily,
      perBatchLimitUsd: stored && 'perBatchLimitUsd' in stored ? normalizeLimit(stored.perBatchLimitUsd) : envBatch,
      perTaskLimitUsd: stored && 'perTaskLimitUsd' in stored ? normalizeLimit(stored.perTaskLimitUsd) : envTask,
      warningRatio: stored && typeof stored.warningRatio === 'number' ? clampRatio(stored.warningRatio) : envWarn,
      updatedAt: stored?.updatedAt ?? new Date(0).toISOString(),
    };
  }

  saveBudget(scope: string, next: BudgetConfig): BudgetConfig {
    this.checkScope(scope);
    const clean: BudgetConfig = {
      dailyLimitUsd: normalizeLimit(next.dailyLimitUsd),
      perBatchLimitUsd: normalizeLimit(next.perBatchLimitUsd),
      perTaskLimitUsd: normalizeLimit(next.perTaskLimitUsd),
      warningRatio: clampRatio(next.warningRatio),
      updatedAt: new Date().toISOString(),
    };
    writeJson(join(this.root, scope, 'budget.json'), clean);
    return clean;
  }

  readPricingOverrides(scope: string): ModelPricingEntry[] {
    this.checkScope(scope);
    const stored = readJson<ModelPricingEntry[]>(join(this.root, scope, 'pricing.json'));
    return Array.isArray(stored) ? stored : [];
  }

  savePricingOverrides(scope: string, overrides: ModelPricingEntry[]): ModelPricingEntry[] {
    this.checkScope(scope);
    writeJson(join(this.root, scope, 'pricing.json'), overrides);
    return overrides;
  }

  appendEntry(scope: string, entry: CostLedgerEntry): CostLedgerEntry {
    this.checkScope(scope);
    const file = join(this.root, scope, `ledger-${entry.month}.json`);
    const existing = readJson<CostLedgerEntry[]>(file);
    const entries = Array.isArray(existing) ? existing : [];
    entries.push(entry);
    writeJson(file, entries);
    return entry;
  }

  listEntries(scope: string, months?: string[]): CostLedgerEntry[] {
    this.checkScope(scope);
    const dir = join(this.root, scope);
    const targetFiles = months?.length
      ? months.map((m) => `ledger-${m}.json`)
      : listEntries(dir).filter((name) => MONTH_FILE.test(name)).sort();
    const all: CostLedgerEntry[] = [];
    for (const name of targetFiles) {
      const rows = readJson<CostLedgerEntry[]>(join(dir, name));
      if (Array.isArray(rows)) all.push(...rows);
    }
    return all;
  }

  private checkScope(scope: string) {
    if (!SCOPE.test(scope)) throw new NotFoundException();
  }
}

export function normalizeLimit(val: unknown): number | null {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new BadRequestException('预算上限必须为数字或 null');
  }
  if (val <= 0) return null;
  return Math.round(val * 10000) / 10000;
}

export function clampRatio(val: unknown): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return 0.8;
  return Math.min(1, Math.max(0.1, Math.round(val * 100) / 100));
}

function parseOptionalPositive(raw: string | undefined): number | null {
  if (!raw || !raw.trim()) return null;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? Math.round(num * 10000) / 10000 : null;
}

function parseRatio(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const num = Number(raw);
  return Number.isFinite(num) ? clampRatio(num) : fallback;
}

function listEntries(dir: string) {
  try { return readdirSync(dir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function readJson<T>(file: string): T | undefined {
  try { return JSON.parse(readFileSync(file, 'utf8')) as T; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function writeJson(file: string, data: unknown) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}
