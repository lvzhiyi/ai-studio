import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { PublishAccount, PublishReminder } from './publish.types';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const SCOPE = /^(local|[0-9a-f]{64})$/;
const FORBIDDEN_SECRET_FIELDS = new Set([
  'accessToken',
  'refreshToken',
  'clientSecret',
  'apiKey',
  'secret',
  'token',
  'ciphertext',
]);

@Injectable()
export class PublishAccountStore {
  private readonly root: string;

  constructor(config: ConfigService) {
    this.root = config.get<string>('PUBLISH_DATA_DIR') || join(config.get<string>('RUN_DATA_DIR') || 'data/runs', 'publish');
  }

  assertNoSecretFields(raw: Record<string, unknown>) {
    for (const key of Object.keys(raw)) {
      if (FORBIDDEN_SECRET_FIELDS.has(key)) {
        throw new BadRequestException('L2 账号档案仅支持手动发布模式，禁止提交或保存密钥/Token 字段');
      }
    }
  }

  listAccounts(owner: string): PublishAccount[] {
    this.checkScope(owner);
    const dir = join(this.root, owner, 'accounts');
    return entries(dir)
      .filter((name) => name.endsWith('.json') && UUID.test(name.slice(0, -5)))
      .map((name) => readJson<PublishAccount>(join(dir, name)))
      .filter((item): item is PublishAccount => Boolean(item))
      .map(sanitizeAccount)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getAccount(owner: string, id: string): PublishAccount {
    const account = readJson<PublishAccount>(this.accountPath(owner, id));
    if (!account) throw new NotFoundException('找不到矩阵账号档案');
    return sanitizeAccount(account);
  }

  createAccount(
    owner: string,
    input: Omit<PublishAccount, 'id' | 'owner' | 'accessMode' | 'authStatus' | 'createdAt' | 'updatedAt'>,
  ): PublishAccount {
    this.checkScope(owner);
    const now = new Date().toISOString();
    const account: PublishAccount = sanitizeAccount({
      ...input,
      id: randomUUID(),
      owner,
      accessMode: 'manual_pack',
      authStatus: 'manual_only',
      createdAt: now,
      updatedAt: now,
    });
    writeJson(this.accountPath(owner, account.id), account);
    return account;
  }

  saveAccount(owner: string, account: PublishAccount): PublishAccount {
    const next = sanitizeAccount({
      ...account,
      owner,
      accessMode: 'manual_pack',
      authStatus: 'manual_only',
      updatedAt: new Date().toISOString(),
    });
    writeJson(this.accountPath(owner, next.id), next);
    return next;
  }

  removeAccount(owner: string, id: string) {
    const file = this.accountPath(owner, id);
    if (!readJson<PublishAccount>(file)) throw new NotFoundException('找不到矩阵账号档案');
    rmSync(file, { force: true });
    return { deleted: true };
  }

  listReminders(owner: string): PublishReminder[] {
    this.checkScope(owner);
    const dir = join(this.root, owner, 'reminders');
    return entries(dir)
      .filter((name) => name.endsWith('.json') && UUID.test(name.slice(0, -5)))
      .map((name) => readJson<PublishReminder>(join(dir, name)))
      .filter((item): item is PublishReminder => Boolean(item))
      .sort((a, b) => b.remindedAt.localeCompare(a.remindedAt));
  }

  getReminder(owner: string, id: string): PublishReminder {
    const item = readJson<PublishReminder>(this.reminderPath(owner, id));
    if (!item) throw new NotFoundException('找不到发布提醒记录');
    return item;
  }

  saveReminder(owner: string, reminder: PublishReminder): PublishReminder {
    this.checkScope(owner);
    const next: PublishReminder = {
      ...reminder,
      owner,
      updatedAt: new Date().toISOString(),
    };
    writeJson(this.reminderPath(owner, next.id), next);
    return next;
  }

  private checkScope(scope: string) {
    if (!SCOPE.test(scope)) throw new NotFoundException();
  }

  private accountPath(owner: string, id: string) {
    this.checkScope(owner);
    if (!UUID.test(id)) throw new NotFoundException('找不到矩阵账号档案');
    return join(this.root, owner, 'accounts', `${id}.json`);
  }

  private reminderPath(owner: string, id: string) {
    this.checkScope(owner);
    if (!UUID.test(id)) throw new NotFoundException('找不到发布提醒记录');
    return join(this.root, owner, 'reminders', `${id}.json`);
  }
}

function sanitizeAccount(raw: PublishAccount): PublishAccount {
  return {
    id: raw.id,
    owner: raw.owner,
    platform: raw.platform,
    displayName: raw.displayName,
    ...(raw.channelHandle && { channelHandle: raw.channelHandle }),
    ...(raw.linkedVlogProjectId && { linkedVlogProjectId: raw.linkedVlogProjectId }),
    accessMode: 'manual_pack',
    authStatus: 'manual_only',
    ...(raw.dailyCap !== undefined && { dailyCap: raw.dailyCap }),
    ...(raw.minIntervalMinutes !== undefined && { minIntervalMinutes: raw.minIntervalMinutes }),
    ...(raw.webhookUrl && { webhookUrl: raw.webhookUrl }),
    ...(raw.notes && { notes: raw.notes }),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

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
