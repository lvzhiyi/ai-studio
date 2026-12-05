import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;

interface StoredIdempotency {
  key: string;
  operation: string;
  fingerprint: string;
  response: unknown;
  createdAt: string;
}

export function extractIdempotencyKey(headerValue: unknown, bodyValue: unknown): string | undefined {
  const fromHeader = typeof headerValue === 'string' && headerValue.trim() ? headerValue.trim() : undefined;
  let fromBody: string | undefined;
  if (bodyValue !== undefined && bodyValue !== null) {
    if (typeof bodyValue !== 'object' || Array.isArray(bodyValue)) {
      fromBody = undefined;
    } else {
      const raw = (bodyValue as Record<string, unknown>).idempotencyKey;
      if (raw !== undefined) {
        if (typeof raw !== 'string') throw new BadRequestException('幂等键格式不正确（仅支持 1–128 位字母、数字与 ._:-）');
        if (raw.trim()) fromBody = raw.trim();
      }
    }
  }
  if (fromHeader && fromBody && fromHeader !== fromBody) {
    throw new BadRequestException('Header 与请求体中的幂等键不一致');
  }
  const key = fromBody ?? fromHeader;
  if (!key) return undefined;
  if (!IDEMPOTENCY_KEY.test(key)) {
    throw new BadRequestException('幂等键格式不正确（仅支持 1–128 位字母、数字与 ._:-）');
  }
  return key;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

@Injectable()
export class IdempotencyStore {
  private readonly root: string;
  private readonly inFlight = new Set<string>();

  constructor(config: ConfigService) {
    this.root = config.get<string>('VLOG_DATA_DIR') || join(config.get<string>('RUN_DATA_DIR') || 'data/runs', 'vlog');
  }

  async execute<T>(scope: string, key: string | undefined, operation: string, payload: unknown, fn: () => Promise<T>): Promise<T> {
    if (!key) return fn();
    const fingerprint = sha256(`${operation}:${stableStringify(payload)}`);
    const file = join(this.root, scope, 'idempotency', `${sha256(key)}.json`);
    const cached = readJson<StoredIdempotency>(file);
    if (cached) {
      if (cached.fingerprint !== fingerprint) {
        throw new ConflictException('幂等键已被用于其他请求，请更换新的 idempotencyKey');
      }
      return cached.response as T;
    }

    const flightKey = `${scope}:${key}`;
    if (this.inFlight.has(flightKey)) {
      throw new ConflictException('相同幂等键的请求正在处理中，请稍后重试');
    }
    this.inFlight.add(flightKey);
    try {
      const response = await fn();
      const stored: StoredIdempotency = {
        key,
        operation,
        fingerprint,
        response,
        createdAt: new Date().toISOString(),
      };
      writeJson(file, stored);
      return response;
    } finally {
      this.inFlight.delete(flightKey);
    }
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
