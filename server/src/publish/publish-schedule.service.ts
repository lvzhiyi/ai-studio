import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { isRetryableError, loadRetryConfig, retryAsync, type RetryConfig } from '../common/retry';
import { validateWebhookUrl } from '../vlog/autopilot.service';
import { VlogStore, type VlogProject } from '../vlog/vlog.store';
import { PLATFORM_SPECS, PlatformSpecValidator, normalizePlatform } from './platform-spec.validator';
import { PublishAccountStore } from './publish-account.store';
import { PublishPackStore } from './publish-pack.store';
import type {
  CadenceStatus,
  CreatePublishAccountRequest,
  PublishAccount,
  PublishAccountSummary,
  PublishCalendarItem,
  PublishCalendarResponse,
  PublishPack,
  PublishPlatform,
  PublishPlatformVariant,
  PublishReminder,
  PublishReminderSummary,
  ScheduleCheckResponse,
  ScheduleConflict,
  UpdatePublishAccountRequest,
} from './publish.types';

const DAY_MS = 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const DEFAULT_DAILY_CAP = 3;
const DEFAULT_MIN_INTERVAL_MIN = 120;

@Injectable()
export class PublishScheduleService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PublishScheduleService.name);
  private readonly stop = new AbortController();
  private readonly retryConfig: RetryConfig;
  private timer?: ReturnType<typeof setInterval>;
  private activeScan?: Promise<void>;

  constructor(
    private readonly config: ConfigService,
    private readonly accountStore: PublishAccountStore,
    private readonly packStore: PublishPackStore,
    private readonly validator: PlatformSpecValidator,
    private readonly vlogStore: VlogStore,
  ) {
    this.retryConfig = loadRetryConfig(config);
  }

  onModuleInit() {
    if (this.config.get<string>('PUBLISH_SCHEDULER_DISABLED') === '1') return;
    const rawInterval = Number(this.config.get<string>('PUBLISH_SCHEDULER_INTERVAL_MS') ?? 15_000);
    const intervalMs = Number.isFinite(rawInterval) && rawInterval >= 500 ? rawInterval : 15_000;
    this.timer = setInterval(() => {
      if (this.activeScan) return;
      this.activeScan = this.scanDueSchedules()
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => { this.activeScan = undefined; });
    }, intervalMs);
    this.timer.unref?.();
  }

  async onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.stop.abort();
    await this.activeScan?.catch(() => undefined);
  }

  // ---------------------------------------------------------------- 账号矩阵与断更联动
  listAccounts(owner: string, platformFilter?: string): PublishAccountSummary[] {
    const accounts = this.accountStore.listAccounts(owner);
    const filtered = platformFilter
      ? accounts.filter((acc) => acc.platform === normalizePlatform(platformFilter))
      : accounts;
    const packs = this.packStore.list(owner);
    const projectsById = this.indexVlogProjects(owner);
    return filtered.map((acc) => this.summarizeAccount(acc, packs, projectsById));
  }

  createAccount(owner: string, raw: Record<string, unknown>, input: CreatePublishAccountRequest): PublishAccountSummary {
    this.accountStore.assertNoSecretFields(raw);
    const platform = normalizePlatform(input.platform);
    const displayName = validateDisplayName(input.displayName);
    const channelHandle = validateOptionalString(input.channelHandle, 60, '账号主页/Handle');
    const linkedVlogProjectId = this.validateLinkedProjectId(owner, input.linkedVlogProjectId);
    const dailyCap = validateOptionalInt(input.dailyCap, 1, 50, '日发布上限');
    const minIntervalMinutes = validateOptionalInt(input.minIntervalMinutes, 0, 10080, '最小发布间隔（分钟）');
    const webhookUrl = validateWebhookUrl(input.webhookUrl);
    const notes = validateOptionalString(input.notes, 300, '备注');

    const account = this.accountStore.createAccount(owner, {
      platform,
      displayName,
      ...(channelHandle && { channelHandle }),
      ...(linkedVlogProjectId && { linkedVlogProjectId }),
      ...(dailyCap !== undefined && { dailyCap }),
      ...(minIntervalMinutes !== undefined && { minIntervalMinutes }),
      ...(webhookUrl && { webhookUrl }),
      ...(notes && { notes }),
    });
    return this.summarizeAccount(account, this.packStore.list(owner), this.indexVlogProjects(owner));
  }

  updateAccount(
    owner: string,
    accountId: string,
    raw: Record<string, unknown>,
    patch: UpdatePublishAccountRequest,
  ): PublishAccountSummary {
    this.accountStore.assertNoSecretFields(raw);
    const existing = this.accountStore.getAccount(owner, accountId);

    if (patch.displayName !== undefined) {
      existing.displayName = validateDisplayName(patch.displayName);
    }
    if (patch.channelHandle !== undefined) {
      const val = patch.channelHandle === null ? undefined : validateOptionalString(patch.channelHandle, 60, '账号主页/Handle');
      if (val) existing.channelHandle = val;
      else delete existing.channelHandle;
    }
    if (patch.linkedVlogProjectId !== undefined) {
      const val = patch.linkedVlogProjectId === null || patch.linkedVlogProjectId === ''
        ? undefined
        : this.validateLinkedProjectId(owner, patch.linkedVlogProjectId);
      if (val) existing.linkedVlogProjectId = val;
      else delete existing.linkedVlogProjectId;
    }
    if (patch.dailyCap !== undefined) {
      const val = patch.dailyCap === null ? undefined : validateOptionalInt(patch.dailyCap, 1, 50, '日发布上限');
      if (val !== undefined) existing.dailyCap = val;
      else delete existing.dailyCap;
    }
    if (patch.minIntervalMinutes !== undefined) {
      const val = patch.minIntervalMinutes === null ? undefined : validateOptionalInt(patch.minIntervalMinutes, 0, 10080, '最小发布间隔（分钟）');
      if (val !== undefined) existing.minIntervalMinutes = val;
      else delete existing.minIntervalMinutes;
    }
    if (patch.webhookUrl !== undefined) {
      const val = patch.webhookUrl === null ? undefined : validateWebhookUrl(patch.webhookUrl);
      if (val) existing.webhookUrl = val;
      else delete existing.webhookUrl;
    }
    if (patch.notes !== undefined) {
      const val = patch.notes === null ? undefined : validateOptionalString(patch.notes, 300, '备注');
      if (val) existing.notes = val;
      else delete existing.notes;
    }

    const saved = this.accountStore.saveAccount(owner, existing);
    return this.summarizeAccount(saved, this.packStore.list(owner), this.indexVlogProjects(owner));
  }

  deleteAccount(owner: string, accountId: string) {
    const result = this.accountStore.removeAccount(owner, accountId);
    const packs = this.packStore.list(owner);
    for (const pack of packs) {
      let dirty = false;
      for (const variant of pack.variants) {
        if (variant.accountId === accountId) {
          delete variant.accountId;
          dirty = true;
        }
      }
      if (dirty) {
        this.validator.recomputePackStatuses(pack);
        this.packStore.save(owner, pack);
      }
    }
    return result;
  }

  assertAccountMatchesPlatform(owner: string, accountId: string, platform: PublishPlatform): PublishAccount {
    const account = this.accountStore.getAccount(owner, accountId);
    if (account.platform !== platform) {
      throw new BadRequestException(`账号「${account.displayName}」所属平台为 ${PLATFORM_SPECS[account.platform].label}，与当前平台不一致`);
    }
    return account;
  }

  // ---------------------------------------------------------------- 防撞车冲突校验 & 日历
  checkScheduleConflicts(
    owner: string,
    params: {
      accountId: string;
      scheduledAt: string;
      excludePackId?: string;
      excludeVariantId?: string;
    },
  ): ScheduleCheckResponse {
    const targetMs = Date.parse(params.scheduledAt);
    if (Number.isNaN(targetMs)) {
      throw new BadRequestException('排期时间格式不正确');
    }
    const account = this.accountStore.getAccount(owner, params.accountId);
    const packs = this.packStore.list(owner);
    const conflicts = this.findConflictsForSlot(account, targetMs, packs, params.excludePackId, params.excludeVariantId);
    return { ok: conflicts.length === 0, conflicts };
  }

  assertNoScheduleCollision(
    owner: string,
    params: {
      accountId?: string;
      scheduledAt?: string;
      excludePackId: string;
      excludeVariantId: string;
      ignoreConflicts?: boolean;
    },
  ): ScheduleConflict[] {
    if (!params.accountId || !params.scheduledAt) return [];
    const check = this.checkScheduleConflicts(owner, {
      accountId: params.accountId,
      scheduledAt: params.scheduledAt,
      excludePackId: params.excludePackId,
      excludeVariantId: params.excludeVariantId,
    });
    if (!check.ok && !params.ignoreConflicts) {
      throw new ConflictException({
        statusCode: 409,
        code: 'schedule_conflict',
        message: check.conflicts[0].message,
        conflicts: check.conflicts,
      });
    }
    return check.conflicts;
  }

  getCalendar(
    owner: string,
    filter?: { from?: string; to?: string; platform?: string; accountId?: string },
  ): PublishCalendarResponse {
    const fromMs = filter?.from ? Date.parse(filter.from) : undefined;
    const toMs = filter?.to ? Date.parse(filter.to) : undefined;
    if (filter?.from && Number.isNaN(fromMs!)) throw new BadRequestException('from 时间格式不正确');
    if (filter?.to && Number.isNaN(toMs!)) throw new BadRequestException('to 时间格式不正确');
    const platformFilter = filter?.platform ? normalizePlatform(filter.platform) : undefined;

    const packs = this.packStore.list(owner);
    const accounts = this.listAccounts(owner);
    const accountMap = new Map(accounts.map((a) => [a.id, a]));
    const items: PublishCalendarItem[] = [];
    const allConflicts: ScheduleConflict[] = [];

    for (const pack of packs) {
      for (const variant of pack.variants) {
        if (platformFilter && variant.platform !== platformFilter) continue;
        if (filter?.accountId && variant.accountId !== filter.accountId) continue;

        const tsStr = variant.scheduledAt || variant.publishedAt;
        if (!tsStr) continue;
        const ts = Date.parse(tsStr);
        if (Number.isNaN(ts)) continue;
        if (fromMs !== undefined && ts < fromMs) continue;
        if (toMs !== undefined && ts > toMs) continue;

        const account = variant.accountId ? accountMap.get(variant.accountId) : undefined;
        const conflicts =
          account && variant.scheduledAt && (variant.status === 'scheduled' || variant.status === 'reminded')
            ? this.findConflictsForSlot(account, Date.parse(variant.scheduledAt), packs, pack.id, variant.id)
            : [];
        allConflicts.push(...conflicts);

        items.push({
          packId: pack.id,
          packTitle: pack.title,
          sourceKind: pack.source.kind,
          variantId: variant.id,
          platform: variant.platform,
          ...(variant.accountId && { accountId: variant.accountId }),
          ...(account && { accountName: account.displayName }),
          title: variant.title,
          status: variant.status,
          validationPassed: variant.validation.passed,
          ...(variant.scheduledAt && { scheduledAt: variant.scheduledAt }),
          ...(variant.remindedAt && { remindedAt: variant.remindedAt }),
          ...(variant.publishedAt && { publishedAt: variant.publishedAt }),
          ...(variant.externalUrl && { externalUrl: variant.externalUrl }),
          conflicts,
        });
      }
    }

    items.sort((a, b) => (a.scheduledAt || a.publishedAt || '').localeCompare(b.scheduledAt || b.publishedAt || ''));
    return { items, accounts, conflicts: allConflicts };
  }

  // ---------------------------------------------------------------- 到期排期扫描与提醒闭环
  async scanDueSchedules(now = new Date(), ownerFilter?: string): Promise<{ triggeredCount: number; reminders: PublishReminder[] }> {
    const owners = ownerFilter ? [ownerFilter] : this.packStore.listOwners();
    const triggered: PublishReminder[] = [];
    const nowIso = now.toISOString();
    const nowMs = now.getTime();

    for (const owner of owners) {
      const packs = this.packStore.list(owner);
      const accounts = new Map(this.accountStore.listAccounts(owner).map((a) => [a.id, a]));
      const existingReminders = this.accountStore.listReminders(owner);

      for (const pack of packs) {
        let packDirty = false;
        const dueDeliveries: Array<{ reminder: PublishReminder; webhookUrl: string }> = [];

        for (const variant of pack.variants) {
          if (variant.status !== 'scheduled' || !variant.scheduledAt) continue;
          const schedMs = Date.parse(variant.scheduledAt);
          if (Number.isNaN(schedMs) || schedMs > nowMs) continue;

          variant.status = 'reminded';
          variant.remindedAt = nowIso;
          variant.updatedAt = nowIso;
          packDirty = true;

          const duplicate = existingReminders.find(
            (r) => r.packId === pack.id && r.variantId === variant.id && r.scheduledAt === variant.scheduledAt,
          );
          if (duplicate) continue;

          const account = variant.accountId ? accounts.get(variant.accountId) : undefined;
          const spec = PLATFORM_SPECS[variant.platform];
          const reminder: PublishReminder = {
            id: randomUUID(),
            owner,
            packId: pack.id,
            packTitle: pack.title,
            variantId: variant.id,
            platform: variant.platform,
            ...(account && { accountId: account.id, accountName: account.displayName }),
            title: variant.title || pack.title,
            scheduledAt: variant.scheduledAt,
            remindedAt: nowIso,
            status: 'pending',
            creatorStudioUrl: spec.creatorStudioUrl,
            ...(account?.webhookUrl && { webhookUrl: account.webhookUrl }),
            updatedAt: nowIso,
          };
          this.accountStore.saveReminder(owner, reminder);
          existingReminders.unshift(reminder);
          triggered.push(reminder);

          if (account?.webhookUrl) {
            dueDeliveries.push({ reminder, webhookUrl: account.webhookUrl });
          }
        }

        if (packDirty) {
          this.validator.recomputePackStatuses(pack);
          this.packStore.save(owner, pack);
        }

        for (const item of dueDeliveries) {
          await this.deliverSanitizedWebhook(owner, item.reminder, item.webhookUrl);
        }
      }
    }

    return { triggeredCount: triggered.length, reminders: triggered };
  }

  listReminders(owner: string, statusFilter?: string): { items: PublishReminder[]; summary: PublishReminderSummary } {
    let items = this.accountStore.listReminders(owner);
    if (statusFilter) {
      items = items.filter((item) => item.status === statusFilter);
    }
    return {
      items,
      summary: this.reminderSummary(owner),
    };
  }

  reminderSummary(owner: string): PublishReminderSummary {
    const reminders = this.accountStore.listReminders(owner);
    const pendingCount = reminders.filter((r) => r.status === 'pending').length;
    const acknowledgedCount = reminders.filter((r) => r.status === 'acknowledged').length;
    const activeCount = pendingCount + acknowledgedCount;
    const overdueAccountCount = this.listAccounts(owner).filter((acc) => acc.cadenceOverdue).length;
    return {
      pendingCount,
      acknowledgedCount,
      activeCount,
      overdueAccountCount,
      badgeCount: activeCount,
    };
  }

  acknowledgeReminder(owner: string, reminderId: string): PublishReminder {
    const reminder = this.accountStore.getReminder(owner, reminderId);
    if (reminder.status === 'pending') {
      reminder.status = 'acknowledged';
    }
    return this.accountStore.saveReminder(owner, reminder);
  }

  dismissReminder(owner: string, reminderId: string): PublishReminder {
    const reminder = this.accountStore.getReminder(owner, reminderId);
    if (reminder.status !== 'completed') {
      reminder.status = 'dismissed';
    }
    return this.accountStore.saveReminder(owner, reminder);
  }

  markRemindersCompleted(
    owner: string,
    packId: string,
    variantId: string,
    externalUrl?: string,
    completedAt = new Date().toISOString(),
  ) {
    const reminders = this.accountStore.listReminders(owner);
    for (const item of reminders) {
      if (item.packId === packId && item.variantId === variantId && item.status !== 'completed') {
        item.status = 'completed';
        item.completedAt = completedAt;
        if (externalUrl) item.externalUrl = externalUrl;
        this.accountStore.saveReminder(owner, item);
      }
    }
  }

  // ---------------------------------------------------------------- 内部工具
  private findConflictsForSlot(
    account: PublishAccount,
    targetMs: number,
    packs: PublishPack[],
    excludePackId?: string,
    excludeVariantId?: string,
  ): ScheduleConflict[] {
    const conflicts: ScheduleConflict[] = [];
    const minGap = account.minIntervalMinutes ?? DEFAULT_MIN_INTERVAL_MIN;
    const dailyCap = account.dailyCap ?? DEFAULT_DAILY_CAP;
    const targetDay = utcDateKey(targetMs);

    let sameDayCount = 0;
    for (const pack of packs) {
      for (const variant of pack.variants) {
        if (variant.accountId !== account.id) continue;
        if (pack.id === excludePackId && variant.id === excludeVariantId) continue;

        const tsStr = variant.scheduledAt || variant.publishedAt;
        if (!tsStr) continue;
        const tsMs = Date.parse(tsStr);
        if (Number.isNaN(tsMs)) continue;

        if (utcDateKey(tsMs) === targetDay) {
          sameDayCount += 1;
        }

        if (variant.status === 'scheduled' || variant.status === 'reminded' || variant.status === 'published_manual' || variant.status === 'published_api') {
          const diffMin = Math.abs(targetMs - tsMs) / 60_000;
          if (minGap > 0 && diffMin < minGap) {
            conflicts.push({
              type: 'min_interval',
              accountId: account.id,
              accountName: account.displayName,
              conflictPackId: pack.id,
              conflictVariantId: variant.id,
              conflictScheduledAt: tsStr,
              gapMinutes: Math.round(diffMin),
              limit: minGap,
              message: `账号「${account.displayName}」在 ${minGap} 分钟内已有其他排期/发布（间隔约 ${Math.round(diffMin)} 分钟）`,
            });
          }
        }
      }
    }

    if (dailyCap > 0 && sameDayCount >= dailyCap) {
      conflicts.push({
        type: 'daily_cap',
        accountId: account.id,
        accountName: account.displayName,
        limit: dailyCap,
        currentCount: sameDayCount,
        message: `账号「${account.displayName}」当日已排期/发布 ${sameDayCount} 条，达到每日上限 ${dailyCap} 条`,
      });
    }

    return conflicts;
  }

  private summarizeAccount(
    account: PublishAccount,
    packs: PublishPack[],
    projectsById: Map<string, VlogProject>,
  ): PublishAccountSummary {
    const linkedProject = account.linkedVlogProjectId ? projectsById.get(account.linkedVlogProjectId) : undefined;
    const cadenceDays = linkedProject?.channel?.cadenceDays;
    const todayKey = utcDateKey(Date.now());

    const relatedVariants: PublishPlatformVariant[] = [];
    for (const pack of packs) {
      for (const v of pack.variants) {
        const directMatch = v.accountId === account.id;
        const projectMatch =
          !v.accountId &&
          account.linkedVlogProjectId &&
          pack.source.kind === 'vlog' &&
          pack.source.projectId === account.linkedVlogProjectId &&
          v.platform === account.platform;
        if (directMatch || projectMatch) {
          relatedVariants.push(v);
        }
      }
    }

    const publishedTimes = relatedVariants
      .filter((v) => v.status === 'published_manual' || v.status === 'published_api')
      .map((v) => v.publishedAt)
      .filter((ts): ts is string => Boolean(ts))
      .sort((a, b) => b.localeCompare(a));

    const lastPublishedAt = publishedTimes[0];
    const nowMs = Date.now();
    const daysSinceLastPublish = lastPublishedAt
      ? Math.max(0, Math.floor((nowMs - Date.parse(lastPublishedAt)) / DAY_MS))
      : null;

    const pendingStockCount = relatedVariants.filter(
      (v) => v.status === 'ready' || v.status === 'scheduled' || v.status === 'reminded',
    ).length;
    const scheduledCount = relatedVariants.filter((v) => v.status === 'scheduled').length;
    const remindedCount = relatedVariants.filter((v) => v.status === 'reminded').length;
    const publishedCount = relatedVariants.filter(
      (v) => v.status === 'published_manual' || v.status === 'published_api',
    ).length;
    const todayScheduledOrPublishedCount = relatedVariants.filter((v) => {
      const ts = v.scheduledAt || v.publishedAt;
      if (!ts) return false;
      const parsed = Date.parse(ts);
      return !Number.isNaN(parsed) && utcDateKey(parsed) === todayKey;
    }).length;

    let cadenceStatus: CadenceStatus = 'unlinked';
    let cadenceOverdue = false;
    if (typeof cadenceDays === 'number' && cadenceDays > 0) {
      if (daysSinceLastPublish !== null) {
        if (daysSinceLastPublish > cadenceDays) {
          cadenceStatus = 'overdue';
          cadenceOverdue = true;
        } else if (daysSinceLastPublish >= Math.max(0, cadenceDays - 1)) {
          cadenceStatus = 'due_soon';
        } else {
          cadenceStatus = 'healthy';
        }
      } else {
        const accountAgeDays = Math.floor((nowMs - Date.parse(account.createdAt)) / DAY_MS);
        if (accountAgeDays >= cadenceDays || pendingStockCount === 0) {
          cadenceStatus = 'overdue';
          cadenceOverdue = true;
        } else {
          cadenceStatus = 'due_soon';
        }
      }
    }

    return {
      ...account,
      ...(linkedProject && { linkedProjectTitle: linkedProject.title }),
      ...(cadenceDays !== undefined && { cadenceDays }),
      ...(lastPublishedAt && { lastPublishedAt }),
      daysSinceLastPublish,
      cadenceOverdue,
      cadenceStatus,
      pendingStockCount,
      scheduledCount,
      remindedCount,
      publishedCount,
      todayScheduledOrPublishedCount,
    };
  }

  private indexVlogProjects(owner: string): Map<string, VlogProject> {
    try {
      const projects = this.vlogStore.listProjects(owner);
      return new Map(projects.map((p) => [p.id, p]));
    } catch {
      return new Map();
    }
  }

  private validateLinkedProjectId(owner: string, raw?: string): string | undefined {
    if (raw === undefined || raw === null || raw === '') return undefined;
    if (typeof raw !== 'string' || !UUID.test(raw.trim())) {
      throw new BadRequestException('关联频道项目 ID 格式不正确');
    }
    const id = raw.trim();
    try {
      this.vlogStore.project(owner, id);
    } catch (error) {
      if (error instanceof NotFoundException) {
        throw new BadRequestException('关联的 Vlog 频道项目不存在');
      }
      throw error;
    }
    return id;
  }

  private async deliverSanitizedWebhook(
    owner: string,
    reminder: PublishReminder,
    webhookUrl: string,
  ): Promise<void> {
    // 严格脱敏载荷：不包含标题、正文、话题标签或任何账号凭据
    const payload = {
      event: 'publish.reminder',
      reminderId: reminder.id,
      packId: reminder.packId,
      variantId: reminder.variantId,
      platform: reminder.platform,
      ...(reminder.accountId && { accountId: reminder.accountId }),
      scheduledAt: reminder.scheduledAt,
      remindedAt: reminder.remindedAt,
      creatorStudioUrl: reminder.creatorStudioUrl,
      timestamp: new Date().toISOString(),
    };

    const webhookRetryConfig: RetryConfig = {
      ...this.retryConfig,
      maxRetries: Math.max(1, Math.min(this.retryConfig.maxRetries, 3)),
    };
    let lastError = '';
    try {
      await retryAsync(async () => {
        const res = await fetch(webhookUrl, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.any([this.stop.signal, AbortSignal.timeout(10_000)]),
          headers: { 'content-type': 'application/json', 'user-agent': 'ai-studio-publish/1.0' },
          body: JSON.stringify(payload),
        });
        if (res.ok) return;
        lastError = `HTTP ${res.status}`;
        throw Object.assign(new Error(lastError), { status: res.status });
      }, {
        config: webhookRetryConfig,
        signal: this.stop.signal,
        shouldRetry: (err) => isRetryableError(err),
      });
      reminder.webhookDelivered = true;
      delete reminder.webhookError;
      this.accountStore.saveReminder(owner, reminder);
      return;
    } catch (error) {
      if (!lastError) lastError = error instanceof Error ? error.name : 'NetworkError';
    }
    reminder.webhookDelivered = false;
    reminder.webhookError = lastError;
    this.logger.warn(`发布提醒 Webhook 投递失败（${reminder.id}）：${lastError}`);
    this.accountStore.saveReminder(owner, reminder);
  }
}

function validateDisplayName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 60) {
    throw new BadRequestException('账号显示名称需为 1–60 字');
  }
  return value.trim();
}

function validateOptionalString(value: unknown, max: number, label: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.trim().length > max) {
    throw new BadRequestException(`${label}最多 ${max} 字`);
  }
  return value.trim();
}

function validateOptionalInt(value: unknown, min: number, max: number, label: string): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new BadRequestException(`${label}须为 ${min}–${max} 之间的整数`);
  }
  return value;
}

function utcDateKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
