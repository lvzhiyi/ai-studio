import { Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BatchRecord } from './batch.types';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const SCOPE = /^(local|[0-9a-f]{64})$/;

@Injectable()
export class BatchStore {
  private readonly root: string;

  constructor(config: ConfigService) {
    this.root = config.get<string>('BATCH_DATA_DIR') || join(config.get<string>('RUN_DATA_DIR') || 'data/runs', 'batches');
  }

  listScopes(): string[] {
    return entries(this.root).filter((name) => SCOPE.test(name));
  }

  list(scope: string): BatchRecord[] {
    this.checkScope(scope);
    const dir = join(this.root, scope);
    return entries(dir)
      .filter((name) => name.endsWith('.json') && UUID.test(name.slice(0, -5)))
      .map((name) => readJson<BatchRecord>(join(dir, name)))
      .filter((item): item is BatchRecord => Boolean(item))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(scope: string, id: string): BatchRecord {
    const record = readJson<BatchRecord>(this.recordPath(scope, id));
    if (!record) throw new NotFoundException('找不到批量任务组');
    return record;
  }

  create(
    scope: string,
    input: Omit<BatchRecord, 'id' | 'owner' | 'createdAt' | 'updatedAt'>,
  ): BatchRecord {
    this.checkScope(scope);
    const now = new Date().toISOString();
    const record: BatchRecord = {
      ...input,
      id: randomUUID(),
      owner: scope,
      createdAt: now,
      updatedAt: now,
    };
    return this.save(scope, record);
  }

  save(scope: string, record: BatchRecord): BatchRecord {
    const clean: BatchRecord = {
      ...record,
      owner: scope,
      updatedAt: new Date().toISOString(),
    };
    writeJson(this.recordPath(scope, clean.id), clean);
    return clean;
  }

  remove(scope: string, id: string) {
    const file = this.recordPath(scope, id);
    if (!readJson<BatchRecord>(file)) throw new NotFoundException('找不到批量任务组');
    rmSync(file, { force: true });
    return { deleted: true };
  }

  private checkScope(scope: string) {
    if (!SCOPE.test(scope)) throw new NotFoundException();
  }

  private recordPath(scope: string, id: string) {
    this.checkScope(scope);
    if (!UUID.test(id)) throw new NotFoundException('找不到批量任务组');
    return join(this.root, scope, `${id}.json`);
  }
}

function entries(dir: string) {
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
