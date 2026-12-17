import { Injectable, Module, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { PublishPack } from './publish.types';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const SCOPE = /^(local|[0-9a-f]{64})$/;

@Injectable()
export class PublishPackStore {
  private readonly root: string;

  constructor(config: ConfigService) {
    this.root = config.get<string>('PUBLISH_DATA_DIR') || join(config.get<string>('RUN_DATA_DIR') || 'data/runs', 'publish');
  }

  listOwners(): string[] {
    return entries(this.root).filter((name) => SCOPE.test(name));
  }

  list(owner: string): PublishPack[] {
    this.checkScope(owner);
    const dir = join(this.root, owner, 'packs');
    return entries(dir)
      .filter((name) => name.endsWith('.json') && UUID.test(name.slice(0, -5)))
      .map((name) => readJson<PublishPack>(join(dir, name)))
      .filter((item): item is PublishPack => Boolean(item))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(owner: string, id: string): PublishPack {
    const pack = readJson<PublishPack>(this.packPath(owner, id));
    if (!pack) throw new NotFoundException('找不到发布包');
    return pack;
  }

  create(owner: string, pack: Omit<PublishPack, 'id' | 'owner' | 'createdAt' | 'updatedAt'> & { id?: string }): PublishPack {
    this.checkScope(owner);
    const now = new Date().toISOString();
    const full: PublishPack = {
      ...pack,
      id: pack.id && UUID.test(pack.id) ? pack.id : randomUUID(),
      owner,
      createdAt: now,
      updatedAt: now,
    };
    return this.save(owner, full);
  }

  save(owner: string, pack: PublishPack): PublishPack {
    const next: PublishPack = {
      ...pack,
      owner,
      updatedAt: new Date(Math.max(Date.now(), Date.parse(pack.updatedAt) + 1)).toISOString(),
    };
    writeJson(this.packPath(owner, next.id), next);
    return next;
  }

  remove(owner: string, id: string) {
    const file = this.packPath(owner, id);
    if (!readJson<PublishPack>(file)) throw new NotFoundException('找不到发布包');
    rmSync(file, { force: true });
    return { deleted: true };
  }

  private checkScope(scope: string) {
    if (!SCOPE.test(scope)) throw new NotFoundException();
  }

  private packPath(owner: string, id: string) {
    this.checkScope(owner);
    if (!UUID.test(id)) throw new NotFoundException('找不到发布包');
    return join(this.root, owner, 'packs', `${id}.json`);
  }
}

/** 两个工作台共享同一份发布包，口播导出只读已选封面，不依赖发布调度模块。 */
@Module({ providers: [PublishPackStore], exports: [PublishPackStore] })
export class PublishStorageModule {}

function entries(dir: string) {
  try { return readdirSync(dir); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}

function readJson<T>(file: string): T | undefined {
  try { return JSON.parse(readFileSync(file, 'utf8')) as T; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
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
