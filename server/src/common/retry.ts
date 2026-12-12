import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { setTimeout as delay } from 'node:timers/promises';
import { EngineError } from '../agent/engine-port';
import { ToolLoopError } from '../agent/tool-loop';
import { UpstreamError } from '../llm/llm.service';

export interface RetryConfig {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  backoffFactor: number;
  jitterRatio: number;
}

export const DEFAULT_RETRY_CONFIG: RetryConfig = {
  maxRetries: 3,
  baseDelayMs: 1000,
  maxDelayMs: 30_000,
  backoffFactor: 2,
  jitterRatio: 0.2,
};

const TRANSIENT_NETWORK_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

function readNumber(
  config: ConfigService | undefined,
  keys: string[],
  fallback: number,
  min: number,
  max: number,
): number {
  for (const key of keys) {
    const raw = config ? config.get<string | number>(key) : process.env[key];
    if (raw === undefined || raw === null || raw === '') continue;
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      return Math.min(max, Math.max(min, parsed));
    }
  }
  return fallback;
}

export function loadRetryConfig(
  config?: ConfigService,
  prefix?: string,
  overrides?: Partial<RetryConfig>,
): RetryConfig {
  const key = (suffix: string, globalKey: string) => (prefix ? [`${prefix}_${suffix}`, globalKey] : [globalKey]);
  const maxRetries = overrides?.maxRetries ?? Math.floor(readNumber(config, key('MAX_RETRIES', 'RETRY_MAX_RETRIES'), DEFAULT_RETRY_CONFIG.maxRetries, 0, 20));
  const baseDelayMs = overrides?.baseDelayMs ?? readNumber(config, key('RETRY_BASE_MS', 'RETRY_BASE_DELAY_MS'), DEFAULT_RETRY_CONFIG.baseDelayMs, 0, 120_000);
  const maxDelayMs = overrides?.maxDelayMs ?? readNumber(config, key('RETRY_MAX_MS', 'RETRY_MAX_DELAY_MS'), DEFAULT_RETRY_CONFIG.maxDelayMs, baseDelayMs, 600_000);
  const backoffFactor = overrides?.backoffFactor ?? readNumber(config, key('RETRY_BACKOFF_FACTOR', 'RETRY_BACKOFF_FACTOR'), DEFAULT_RETRY_CONFIG.backoffFactor, 1, 10);
  const jitterRatio = overrides?.jitterRatio ?? readNumber(config, key('RETRY_JITTER_RATIO', 'RETRY_JITTER_RATIO'), DEFAULT_RETRY_CONFIG.jitterRatio, 0, 1);
  return { maxRetries, baseDelayMs, maxDelayMs, backoffFactor, jitterRatio };
}

export function computeBackoffDelay(
  attempt: number,
  config: RetryConfig,
  random: () => number = Math.random,
): number {
  const exp = Math.max(0, attempt - 1);
  const raw = Math.min(config.maxDelayMs, config.baseDelayMs * Math.pow(config.backoffFactor, exp));
  if (raw <= 0 || config.jitterRatio <= 0) return Math.round(raw);
  const factor = 1 - config.jitterRatio + random() * config.jitterRatio;
  return Math.max(0, Math.round(raw * factor));
}

function isTransientStatus(status: unknown): boolean {
  return typeof status === 'number' && (status === 429 || (status >= 500 && status <= 599));
}

export function isRetryableError(error: unknown, seen = new Set<unknown>()): boolean {
  if (!error || typeof error !== 'object') return false;
  if (seen.has(error)) return false;
  seen.add(error);

  if (error instanceof EngineError) {
    return error.code === 'engine_unavailable';
  }
  if (error instanceof UpstreamError) {
    return isTransientStatus(error.status);
  }
  if (error instanceof ToolLoopError) {
    return error.code === 'upstream_error' || error.code === 'engine_unavailable';
  }
  if (error instanceof HttpException) {
    return isTransientStatus(error.getStatus());
  }

  const record = error as {
    name?: unknown;
    code?: unknown;
    status?: unknown;
    statusCode?: unknown;
    message?: unknown;
    cause?: unknown;
  };
  if (isTransientStatus(record.status) || isTransientStatus(record.statusCode)) {
    return true;
  }
  if (record.name === 'TimeoutError' || record.name === 'AbortError') {
    return true;
  }
  if (typeof record.code === 'string' && TRANSIENT_NETWORK_CODES.has(record.code)) {
    return true;
  }
  if (typeof record.message === 'string' && /\b(timeout|timed out|429|too many requests|rate limit|502|503|504)\b/i.test(record.message)) {
    return true;
  }
  if (record.cause !== undefined && isRetryableError(record.cause, seen)) {
    return true;
  }
  return false;
}

export interface RetryAsyncOptions {
  config: RetryConfig;
  signal?: AbortSignal;
  shouldRetry?: (error: unknown) => boolean;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onRetry?: (info: { attempt: number; maxRetries: number; delayMs: number; error: unknown }) => void;
}

export async function retryAsync<T>(
  fn: (attempt: number) => Promise<T>,
  options: RetryAsyncOptions,
): Promise<T> {
  const {
    config,
    signal,
    shouldRetry = isRetryableError,
    sleep = defaultSleep,
    onRetry,
  } = options;

  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
    }
    try {
      return await fn(attempt);
    } catch (error) {
      if (signal?.aborted || attempt >= config.maxRetries || !shouldRetry(error)) {
        throw error;
      }
      const nextAttempt = attempt + 1;
      const delayMs = computeBackoffDelay(nextAttempt, config);
      onRetry?.({ attempt: nextAttempt, maxRetries: config.maxRetries, delayMs, error });
      await sleep(delayMs, signal);
    }
  }
}

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  await delay(ms, undefined, { signal });
}
