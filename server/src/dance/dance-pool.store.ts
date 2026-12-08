import { Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type DancePoolVerdict = 'pass' | 'warn' | 'reject';
export type DancePoolStatus = 'pending' | 'downloading' | 'ready' | 'failed';
export type DancePoolSourceType = 'url' | 'upload';
type VideoPlatform = 'tiktok' | 'instagram' | 'douyin';
export type DancePoolSourcePlatform = VideoPlatform | 'local' | 'unknown';

const PLATFORMS_BY_HOST = new Map<string, VideoPlatform>([
  ['www.tiktok.com', 'tiktok'],
  ['tiktok.com', 'tiktok'],
  ['vm.tiktok.com', 'tiktok'],
  ['www.instagram.com', 'instagram'],
  ['instagram.com', 'instagram'],
  ['m.instagram.com', 'instagram'],
  ['www.douyin.com', 'douyin'],
  ['douyin.com', 'douyin'],
  ['m.douyin.com', 'douyin'],
  ['v.douyin.com', 'douyin'],
  ['www.iesdouyin.com', 'douyin'],
]);

export function dancePoolPlatformForHost(host: string): VideoPlatform | undefined {
  return PLATFORMS_BY_HOST.get(host);
}

export interface DancePoolMetrics {
  durationSec: number;
  origDurationSec: number;
  origWidth: number;
  origHeight: number;
  width: number;
  height: number;
  fps: number;
  sceneCuts: number;
  hasDarkFlash: boolean;
  faceChecked: boolean;
  faceCoverage: number | null;
  maxFaces: number | null;
  avgFaceHeight: number | null;
  sourceHasAudio: boolean;
}

export interface DancePoolItem {
  id: string;
  title: string;
  sourceType: DancePoolSourceType;
  sourcePlatform: DancePoolSourcePlatform;
  sourceUrl?: string;
  batchId?: string;
  isVlog?: boolean;
  status: DancePoolStatus;
  verdict?: DancePoolVerdict;
  score?: number;
  warnings?: string[];
  metrics?: DancePoolMetrics;
  error?: string;
  promotedProjectId?: string;
  createdAt: string;
  updatedAt: string;
}

type DancePoolRecord = Omit<DancePoolItem, 'sourcePlatform'>;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const SCOPE = /^(local|[0-9a-f]{64})$/;

function sourcePlatform(record: DancePoolRecord): DancePoolSourcePlatform {
  if (!record.sourceUrl) return record.sourceType === 'upload' ? 'local' : 'unknown';
  try {
    const url = new URL(record.sourceUrl);
    return url.protocol === 'https:' ? dancePoolPlatformForHost(url.hostname) ?? 'unknown' : 'unknown';
  } catch {
    return 'unknown';
  }
}

function normalizeItem(raw: DancePoolRecord): DancePoolItem {
  return {
    id: raw.id,
    title: raw.title,
    sourceType: raw.sourceType,
    sourcePlatform: sourcePlatform(raw),
    ...(raw.sourceUrl && { sourceUrl: raw.sourceUrl }),
    ...(raw.batchId && { batchId: raw.batchId }),
    ...(raw.isVlog === true && { isVlog: true }),
    status: raw.status,
    ...(raw.verdict && { verdict: raw.verdict }),
    ...(typeof raw.score === 'number' && { score: raw.score }),
    ...(Array.isArray(raw.warnings) && { warnings: raw.warnings }),
    ...(raw.metrics && { metrics: raw.metrics }),
    ...(raw.error && { error: raw.error }),
    ...(raw.promotedProjectId && { promotedProjectId: raw.promotedProjectId }),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

@Injectable()
export class DancePoolStore {
  private readonly root: string;

  constructor(config: ConfigService) {
    this.root = config.get<string>('DANCE_DATA_DIR') || join(config.get<string>('RUN_DATA_DIR') || 'data/runs', 'dance');
  }

  list(scope: string): DancePoolItem[] {
    this.checkScope(scope);
    const dir = join(this.root, scope, 'pool');
    return entries(dir)
      .filter((name) => name.endsWith('.json') && UUID.test(name.slice(0, -5)))
      .map((name) => read<DancePoolRecord>(join(dir, name)))
      .filter((item): item is DancePoolRecord => Boolean(item))
      .map(normalizeItem)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(scope: string, id: string): DancePoolItem {
    const item = this.find(scope, id);
    if (!item) throw new NotFoundException('找不到该参考素材');
    return item;
  }

  find(scope: string, id: string): DancePoolItem | undefined {
    const item = read<DancePoolRecord>(this.itemPath(scope, id));
    return item && normalizeItem(item);
  }

  findActiveBySourceUrl(scope: string, canonicalUrl: string): DancePoolItem | undefined {
    return this.list(scope).find(
      (item) => item.sourceUrl === canonicalUrl && item.status !== 'failed',
    );
  }

  create(
    scope: string,
    input: Omit<DancePoolRecord, 'id' | 'createdAt' | 'updatedAt'> & { id?: string },
  ): DancePoolItem {
    this.checkScope(scope);
    const now = new Date().toISOString();
    const id = input.id && UUID.test(input.id) ? input.id : randomUUID();
    const item: DancePoolRecord = {
      ...input,
      id,
      createdAt: now,
      updatedAt: now,
    };
    return this.save(scope, item);
  }

  save(scope: string, item: DancePoolRecord): DancePoolItem {
    const clean = normalizeItem({ ...item, updatedAt: new Date().toISOString() });
    write(this.itemPath(scope, clean.id), clean);
    return clean;
  }

  remove(scope: string, id: string) {
    const file = this.itemPath(scope, id);
    if (!read<DancePoolItem>(file)) throw new NotFoundException('找不到该参考素材');
    rmSync(file, { force: true });
    return { deleted: true };
  }

  private checkScope(scope: string) {
    if (!SCOPE.test(scope)) throw new NotFoundException();
  }

  private itemPath(scope: string, id: string) {
    this.checkScope(scope);
    if (!UUID.test(id)) throw new NotFoundException('找不到该参考素材');
    return join(this.root, scope, 'pool', `${id}.json`);
  }
}

function entries(dir: string) {
  try { return readdirSync(dir); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}

function read<T>(file: string): T | undefined {
  try { return JSON.parse(readFileSync(file, 'utf8')) as T; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

function write(file: string, data: unknown) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}
