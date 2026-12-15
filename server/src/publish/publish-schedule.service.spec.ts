import { BadRequestException, ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VlogStore, type Character } from '../vlog/vlog.store';
import { PlatformSpecValidator } from './platform-spec.validator';
import { PublishAccountStore } from './publish-account.store';
import { PublishPackStore } from './publish-pack.store';
import { PublishScheduleService } from './publish-schedule.service';

describe('PublishScheduleService 单元测试', () => {
  const owner = 'local';
  const charRole: Character = {
    id: 'a'.repeat(32),
    name: '林夏',
    look: '短发',
    voice: 'Vivian',
    emotion: 'calm',
    portrait: null,
  };

  let dir: string;
  let config: ConfigService;
  let accountStore: PublishAccountStore;
  let packStore: PublishPackStore;
  let validator: PlatformSpecValidator;
  let vlogStore: VlogStore;
  let service: PublishScheduleService;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'studio-pub-sched-'));
    config = new ConfigService({
      PUBLISH_DATA_DIR: join(dir, 'publish'),
      VLOG_DATA_DIR: join(dir, 'vlog'),
      PUBLISH_SCHEDULER_DISABLED: '1',
    });
    accountStore = new PublishAccountStore(config);
    packStore = new PublishPackStore(config);
    validator = new PlatformSpecValidator();
    vlogStore = new VlogStore(config);
    service = new PublishScheduleService(config, accountStore, packStore, validator, vlogStore);
  });

  afterEach(async () => {
    await service.onModuleDestroy();
    rmSync(dir, { recursive: true, force: true });
  });

  it('onModuleInit 支持禁用与开启后正常销毁', async () => {
    service.onModuleInit();
    await service.onModuleDestroy();

    const enabledCfg = new ConfigService({
      PUBLISH_DATA_DIR: join(dir, 'publish'),
      VLOG_DATA_DIR: join(dir, 'vlog'),
      PUBLISH_SCHEDULER_DISABLED: '0',
      PUBLISH_SCHEDULER_INTERVAL_MS: '60000',
    });
    const activeSvc = new PublishScheduleService(enabledCfg, accountStore, packStore, validator, vlogStore);
    activeSvc.onModuleInit();
    await activeSvc.onModuleDestroy();
  });

  it('账号创建/更新/清空字段/删除解绑及校验分支', () => {
    const project = vlogStore.create(owner, '日常频道', charRole);

    expect(() => service.createAccount(owner, { apiKey: 'secret' }, {
      platform: 'douyin',
      displayName: '测试号',
    })).toThrow(BadRequestException);

    expect(() => service.createAccount(owner, {}, {
      platform: 'douyin',
      displayName: '  ',
    })).toThrow(BadRequestException);

    expect(() => service.createAccount(owner, {}, {
      platform: 'douyin',
      displayName: '抖音主号',
      dailyCap: 99,
    })).toThrow(BadRequestException);

    const created = service.createAccount(owner, {}, {
      platform: 'douyin',
      displayName: '抖音主号',
      channelHandle: '@linxia',
      linkedVlogProjectId: project.id,
      dailyCap: 2,
      minIntervalMinutes: 60,
      webhookUrl: 'http://127.0.0.1/hook',
      notes: '主号备注',
    });
    expect(created.platform).toBe('douyin');
    expect(service.listAccounts(owner, 'douyin')).toHaveLength(1);
    expect(service.listAccounts(owner, 'xiaohongshu')).toHaveLength(0);

    // 跨平台校验
    expect(() => service.assertAccountMatchesPlatform(owner, created.id, 'bilibili')).toThrow(BadRequestException);
    expect(service.assertAccountMatchesPlatform(owner, created.id, 'douyin').id).toBe(created.id);

    // 更新全部字段并置空
    const updated = service.updateAccount(owner, created.id, {}, {
      displayName: '抖音主号改名',
      channelHandle: '@new',
      linkedVlogProjectId: project.id,
      dailyCap: 3,
      minIntervalMinutes: 120,
      webhookUrl: 'https://hooks.example.com/ok',
      notes: '新备注',
    });
    expect(updated.displayName).toBe('抖音主号改名');

    const cleared = service.updateAccount(owner, created.id, {}, {
      channelHandle: null,
      linkedVlogProjectId: null,
      dailyCap: null,
      minIntervalMinutes: null,
      webhookUrl: null,
      notes: null,
    });
    expect(cleared.channelHandle).toBeUndefined();
    expect(cleared.linkedVlogProjectId).toBeUndefined();
    expect(cleared.webhookUrl).toBeUndefined();

    // 绑定发布包变体后 deleteAccount 应自动解绑
    const pack = packStore.create(owner, {
      title: '测试包',
      source: { kind: 'vlog', projectId: project.id, sourceTitle: '日常频道', sourceUpdatedAt: new Date().toISOString() },
      rawMeta: { caption: '内容', hashtags: [] },
      variants: [{
        id: 'var-1',
        platform: 'douyin',
        accountId: created.id,
        accessMode: 'manual_pack',
        mediaKind: 'video',
        language: 'zh',
        title: '标题',
        caption: '正文',
        hashtags: [],
        expectedCoverRatio: '3:4',
        validation: { passed: false, errors: [], warnings: [] },
        status: 'scheduled',
        scheduledAt: '2026-12-20T10:00:00.000Z',
        updatedAt: new Date().toISOString(),
      }],
      masterAssets: [],
      status: 'draft',
    });
    expect(service.deleteAccount(owner, created.id)).toEqual({ deleted: true });
    expect(packStore.get(owner, pack.id).variants[0].accountId).toBeUndefined();
  });

  it('冲突校验、日历查询过滤与提醒状态流转', async () => {
    const acc = service.createAccount(owner, {}, {
      platform: 'douyin',
      displayName: '排期号',
      dailyCap: 1,
      minIntervalMinutes: 120,
    });
    const t1 = '2026-12-20T10:00:00.000Z';
    const t2 = '2026-12-20T10:30:00.000Z';

    packStore.create(owner, {
      title: '已排期包',
      source: {
        kind: 'vlog',
        projectId: '11111111-1111-4111-8111-111111111111',
        sourceTitle: '频道',
        sourceUpdatedAt: new Date().toISOString(),
      },
      rawMeta: { caption: '正文', hashtags: [] },
      variants: [{
        id: 'v-existing',
        platform: 'douyin',
        accountId: acc.id,
        accessMode: 'manual_pack',
        mediaKind: 'video',
        language: 'zh',
        title: '视频1',
        caption: '正文',
        hashtags: [],
        expectedCoverRatio: '3:4',
        validation: { passed: true, errors: [], warnings: [] },
        status: 'scheduled',
        scheduledAt: t1,
        updatedAt: new Date().toISOString(),
      }],
      masterAssets: [],
      status: 'draft',
    });

    expect(() => service.checkScheduleConflicts(owner, { accountId: acc.id, scheduledAt: 'bad-date' })).toThrow(BadRequestException);
    expect(service.assertNoScheduleCollision(owner, { excludePackId: 'p', excludeVariantId: 'v' })).toEqual([]);
    expect(() => service.assertNoScheduleCollision(owner, {
      accountId: acc.id,
      scheduledAt: t2,
      excludePackId: 'other',
      excludeVariantId: 'other-v',
    })).toThrow(ConflictException);

    const ignored = service.assertNoScheduleCollision(owner, {
      accountId: acc.id,
      scheduledAt: t2,
      excludePackId: 'other',
      excludeVariantId: 'other-v',
      ignoreConflicts: true,
    });
    expect(ignored.length).toBeGreaterThan(0);

    // getCalendar 边界与过滤
    expect(() => service.getCalendar(owner, { from: 'bad' })).toThrow(BadRequestException);
    expect(() => service.getCalendar(owner, { to: 'bad' })).toThrow(BadRequestException);
    expect(service.getCalendar(owner, {
      from: '2026-12-20T00:00:00.000Z',
      to: '2026-12-21T00:00:00.000Z',
      platform: 'douyin',
      accountId: acc.id,
    }).items).toHaveLength(1);
    expect(service.getCalendar(owner, { platform: 'bilibili' }).items).toHaveLength(0);

    // scanDueSchedules -> listReminders -> acknowledgeReminder
    const scan = await service.scanDueSchedules(new Date('2026-12-20T12:00:00.000Z'), owner);
    expect(scan.triggeredCount).toBe(1);
    expect(service.listReminders(owner, 'pending').items).toHaveLength(1);
    const acked = service.acknowledgeReminder(owner, scan.reminders[0].id);
    expect(acked.status).toBe('acknowledged');
    expect(service.reminderSummary(owner).acknowledgedCount).toBe(1);
  });
});
