import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { getStorageToken, ThrottlerStorageService } from '@nestjs/throttler';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppModule } from '../app.module';
import { configureApp } from '../app.setup';
import { VlogStore, type Character } from '../vlog/vlog.store';
import { PublishScheduleService } from './publish-schedule.service';
import type {
  PublishAccountSummary,
  PublishCalendarResponse,
  PublishPack,
  PublishReminder,
  PublishReminderSummary,
  ScheduleCheckResponse,
} from './publish.types';

const FAKE_MP4 = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex');

describe('PublishModule Phase 2（L2 账号矩阵、定时排期与人工发布提醒）', () => {
  let dir: string;
  let engine: Server;
  let webhookServer: Server;
  let app: NestExpressApplication;
  let baseUrl: string;
  let webhookUrl: string;
  let vlogStore: VlogStore;
  let scheduleService: PublishScheduleService;

  const webhookPayloads: Array<Record<string, unknown>> = [];
  let webhookAttempts = 0;

  const envKeys = [
    'ENGINE_BASE_URL',
    'RUN_DATA_DIR',
    'VLOG_DATA_DIR',
    'DANCE_DATA_DIR',
    'PUBLISH_DATA_DIR',
    'COST_DATA_DIR',
    'MODEL_DATA_DIR',
    'LLM_DEMO_MODE',
    'RATE_LIMIT_PER_MINUTE',
    'PUBLISH_SCHEDULER_DISABLED',
    'RETRY_BASE_MS',
    'RETRY_MAX_MS',
    'RETRY_JITTER',
    'STUDIO_WEBHOOK_ALLOWLIST',
  ];
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'studio-publish-l2-'));

    const enginePortPromise = new Promise<number>((resolve) => {
      engine = createServer((req, res) => {
        const urlPath = req.url?.split('?')[0] ?? '';
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const parsed = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {};
          if (req.method === 'POST' && urlPath === '/api/media/probe') {
            const rel = String(parsed.sourceRelPath || '');
            res.setHeader('Content-Type', 'application/json');
            if (rel.endsWith('preview.mp4')) {
              res.end(JSON.stringify({
                kind: 'video',
                relPath: rel,
                width: 1080,
                height: 1920,
                durationSec: 20,
                fps: 30,
                bitrateKbps: 5000,
                videoCodec: 'h264',
                audioCodec: 'aac',
                audioSampleRate: 48000,
                hasAudio: true,
                sizeBytes: FAKE_MP4.length,
              }));
              return;
            }
            res.statusCode = 404;
            res.end(JSON.stringify({ error: 'not found' }));
            return;
          }
          res.statusCode = 404;
          res.end(JSON.stringify({ error: 'not found' }));
        });
      });
      engine.listen(0, '127.0.0.1', () => {
        const addr = engine.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });

    const webhookPortPromise = new Promise<number>((resolve) => {
      webhookServer = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          webhookAttempts += 1;
          if (webhookAttempts === 1) {
            res.statusCode = 503;
            res.end('retry later');
            return;
          }
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
          webhookPayloads.push(body);
          res.statusCode = 200;
          res.end(JSON.stringify({ ok: true }));
        });
      });
      webhookServer.listen(0, '127.0.0.1', () => {
        const addr = webhookServer.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });

    const [enginePort, webhookPort] = await Promise.all([enginePortPromise, webhookPortPromise]);
    webhookUrl = `http://127.0.0.1:${webhookPort}/hook`;

    process.env.ENGINE_BASE_URL = `http://127.0.0.1:${enginePort}`;
    process.env.RUN_DATA_DIR = join(dir, 'runs');
    process.env.VLOG_DATA_DIR = join(dir, 'vlog');
    process.env.DANCE_DATA_DIR = join(dir, 'dance');
    process.env.PUBLISH_DATA_DIR = join(dir, 'publish');
    process.env.COST_DATA_DIR = join(dir, 'cost');
    process.env.MODEL_DATA_DIR = join(dir, 'models');
    process.env.LLM_DEMO_MODE = '1';
    process.env.RATE_LIMIT_PER_MINUTE = '200';
    process.env.PUBLISH_SCHEDULER_DISABLED = '1';
    process.env.RETRY_BASE_MS = '5';
    process.env.RETRY_MAX_MS = '20';
    process.env.RETRY_JITTER = '0';
    delete process.env.STUDIO_WEBHOOK_ALLOWLIST;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(getStorageToken())
      .useValue(new ThrottlerStorageService())
      .compile();

    app = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(app);
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
    vlogStore = app.get(VlogStore);
    scheduleService = app.get(PublishScheduleService);
  });

  afterAll(async () => {
    await app?.close();
    engine?.close();
    webhookServer?.close();
    await rm(dir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('覆盖账号矩阵 CRUD、断更联动、防撞车校验、到期触发 reminded + 脱敏 Webhook 重试与人工确认闭环', async () => {
    const char: Character = {
      id: '22222222222222222222222222222222',
      name: '豆包',
      look: 'Shiba Inu',
      voice: 'Dylan',
      emotion: 'happy',
      portrait: 'portrait.png',
    };
    const vlogProj = vlogStore.create('local', '柴犬豆包日常', char, {
      niche: '萌宠',
      platforms: ['channels_video', 'xiaohongshu'],
      language: 'zh',
      cadenceDays: 2,
      status: 'active',
    });
    const ep1 = vlogStore.addEpisode('local', vlogProj.id, {
      topic: '第一期：早晨遛弯记',
      story: '隐私故事正文不应出现在外部 Webhook 载荷中。',
      publishMeta: { caption: '私密文案正文测试', hashtags: ['柴犬', '日常'] },
      beats: [{ type: 'selfie', seconds: 5, scene: '公园', detail: '', action: '奔跑', line: '出门啦', sound: '', continuity: '' }],
      event: '晨练',
      source: 'model',
      snapshot: { character: char, diary: { version: 0, entries: [] } },
    });
    const ep2 = vlogStore.addEpisode('local', vlogProj.id, {
      topic: '第二期：偷吃零食被抓',
      story: '第二段隐私故事正文测试。',
      publishMeta: { caption: '偷吃零食名场面', hashtags: ['柴犬', '萌宠'] },
      beats: [{ type: 'selfie', seconds: 5, scene: '客厅', detail: '', action: '偷瞄', line: '不是我干的', sound: '', continuity: '' }],
      event: '零食',
      source: 'model',
      snapshot: { character: char, diary: { version: 0, entries: [] } },
    });

    // 1. 禁止提交任何密钥/Token 字段
    const secretAttempt = await fetch(`${baseUrl}/api/publish/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        platform: 'channels_video',
        displayName: '柴犬主号',
        accessToken: 'secret-token-should-reject',
      }),
    });
    expect(secretAttempt.status).toBe(400);

    // 2. 创建矩阵账号并关联频道 cadenceDays=2（此时无发布且无待发库存 -> 判定断更 overdue）
    const createAccRes = await fetch(`${baseUrl}/api/publish/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        platform: 'channels_video',
        displayName: '视频号-柴犬主号',
        channelHandle: '@doubao-ch',
        linkedVlogProjectId: vlogProj.id,
        dailyCap: 2,
        minIntervalMinutes: 120,
        webhookUrl,
      }),
    });
    expect(createAccRes.status).toBe(201);
    const createdAcc = (await createAccRes.json()) as PublishAccountSummary;
    expect(createdAcc.authStatus).toBe('manual_only');
    expect(createdAcc.cadenceDays).toBe(2);
    expect(createdAcc.cadenceOverdue).toBe(true);
    expect(createdAcc.cadenceStatus).toBe('overdue');

    // 创建第二个账号并测试更新
    const xhsAccRes = await fetch(`${baseUrl}/api/publish/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'xiaohongshu', displayName: '小红书-豆包' }),
    });
    expect(xhsAccRes.status).toBe(201);
    const xhsAcc = (await xhsAccRes.json()) as PublishAccountSummary;

    const updAccRes = await fetch(`${baseUrl}/api/publish/accounts/${xhsAcc.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: '小红书-豆包主号', notes: '每日18点更新' }),
    });
    expect(updAccRes.status).toBe(200);
    expect(((await updAccRes.json()) as PublishAccountSummary).displayName).toBe('小红书-豆包主号');

    // 3. 导入两期 Vlog 创建发布包
    const pack1 = (await (await fetch(`${baseUrl}/api/publish/packs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceKind: 'vlog', projectId: vlogProj.id, episodeId: ep1.id }),
    })).json()) as PublishPack;
    const pack2 = (await (await fetch(`${baseUrl}/api/publish/packs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceKind: 'vlog', projectId: vlogProj.id, episodeId: ep2.id }),
    })).json()) as PublishPack;

    const p1ChVar = pack1.variants.find((v) => v.platform === 'channels_video')!;
    const p2ChVar = pack2.variants.find((v) => v.platform === 'channels_video')!;

    // 跨平台绑定账号应被拦截
    const mismatchRes = await fetch(`${baseUrl}/api/publish/packs/${pack1.id}/variants/${p1ChVar.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: xhsAcc.id }),
    });
    expect(mismatchRes.status).toBe(400);

    // 4. 设置第一条排期（2026-12-13T10:00:00.000Z）
    const slot1 = '2026-12-13T10:00:00.000Z';
    const sched1Res = await fetch(`${baseUrl}/api/publish/packs/${pack1.id}/variants/${p1ChVar.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountId: createdAcc.id,
        scheduledAt: slot1,
        title: '豆包早晨遛弯超开心',
      }),
    });
    expect(sched1Res.status).toBe(200);
    const sched1Pack = (await sched1Res.json()) as PublishPack;
    expect(sched1Pack.status).toBe('scheduled');
    expect(sched1Pack.variants.find((v) => v.id === p1ChVar.id)!.status).toBe('scheduled');

    // 5. 同账号 30 分钟内防撞车预检 + 拦截 409
    const closeSlot = '2026-12-13T10:30:00.000Z';
    const checkRes = await fetch(`${baseUrl}/api/publish/schedule/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: createdAcc.id, scheduledAt: closeSlot }),
    });
    expect(checkRes.status).toBe(200);
    const checkBody = (await checkRes.json()) as ScheduleCheckResponse;
    expect(checkBody.ok).toBe(false);
    expect(checkBody.conflicts[0].type).toBe('min_interval');

    const conflictPut = await fetch(`${baseUrl}/api/publish/packs/${pack2.id}/variants/${p2ChVar.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: createdAcc.id, scheduledAt: closeSlot }),
    });
    expect(conflictPut.status).toBe(409);

    // 错开 >= 120 分钟（13:00）应排期成功
    const okSlot2 = '2026-12-13T13:00:00.000Z';
    const sched2Res = await fetch(`${baseUrl}/api/publish/packs/${pack2.id}/variants/${p2ChVar.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: createdAcc.id, scheduledAt: okSlot2, title: '豆包偷吃零食被抓包' }),
    });
    expect(sched2Res.status).toBe(200);

    // 6. 校验日历视图包含两条排期且关联账号统计准确
    const calRes = await fetch(`${baseUrl}/api/publish/calendar?accountId=${createdAcc.id}`);
    expect(calRes.status).toBe(200);
    const calBody = (await calRes.json()) as PublishCalendarResponse;
    expect(calBody.items).toHaveLength(2);
    expect(calBody.accounts.find((a) => a.id === createdAcc.id)!.scheduledCount).toBe(2);

    // 7. 模拟到达 slot1（10:05），触发排期扫描：variant 1 变成 reminded，variant 2 仍为 scheduled
    const scan1 = await scheduleService.scanDueSchedules(new Date('2026-12-13T10:05:00.000Z'));
    expect(scan1.triggeredCount).toBe(1);
    expect(webhookAttempts).toBe(2); // 1 次 503 重试 + 1 次 200 成功
    expect(webhookPayloads).toHaveLength(1);

    // 验证 Webhook 载荷严格脱敏（不含 title、caption、hashtags、密钥）
    const hookPayload = webhookPayloads[0];
    expect(hookPayload.event).toBe('publish.reminder');
    expect(hookPayload.packId).toBe(pack1.id);
    expect(hookPayload.variantId).toBe(p1ChVar.id);
    expect(hookPayload.platform).toBe('channels_video');
    expect(hookPayload.accountId).toBe(createdAcc.id);
    expect(hookPayload).not.toHaveProperty('title');
    expect(hookPayload).not.toHaveProperty('caption');
    expect(hookPayload).not.toHaveProperty('hashtags');
    expect(JSON.stringify(hookPayload)).not.toContain('隐私故事正文');
    expect(JSON.stringify(hookPayload)).not.toContain('豆包早晨遛弯');

    const afterScanPack1 = (await (await fetch(`${baseUrl}/api/publish/packs/${pack1.id}`)).json()) as PublishPack;
    expect(afterScanPack1.variants.find((v) => v.id === p1ChVar.id)!.status).toBe('reminded');

    // 8. 提醒列表与全局角标计数
    const remRes = await fetch(`${baseUrl}/api/publish/reminders`);
    expect(remRes.status).toBe(200);
    const remBody = (await remRes.json()) as { items: PublishReminder[]; summary: PublishReminderSummary };
    expect(remBody.items).toHaveLength(1);
    expect(remBody.items[0].webhookDelivered).toBe(true);
    expect(remBody.summary.pendingCount).toBe(1);
    expect(remBody.summary.badgeCount).toBe(1);

    // ack 后状态转为 acknowledged，activeCount 仍为 1
    const ackRes = await fetch(`${baseUrl}/api/publish/reminders/${remBody.items[0].id}/ack`, { method: 'POST' });
    expect(ackRes.status).toBe(201);
    expect(((await ackRes.json()) as PublishReminder).status).toBe('acknowledged');

    // 9. 人工确认已发布 + 回填外链 -> 变体转 published_manual、提醒转 completed、角标归零、断更预警解除
    const confirmRes = await fetch(`${baseUrl}/api/publish/packs/${pack1.id}/variants/${p1ChVar.id}/confirm-manual`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ externalUrl: 'https://channels.weixin.qq.com/post/abc123' }),
    });
    expect(confirmRes.status).toBe(201);
    const confirmedPack = (await confirmRes.json()) as PublishPack;
    const confirmedVar = confirmedPack.variants.find((v) => v.id === p1ChVar.id)!;
    expect(confirmedVar.status).toBe('published_manual');
    expect(confirmedVar.externalUrl).toBe('https://channels.weixin.qq.com/post/abc123');
    expect(confirmedVar.publishedAt).toBeDefined();

    const summaryAfter = (await (await fetch(`${baseUrl}/api/publish/reminders/summary`)).json()) as PublishReminderSummary;
    expect(summaryAfter.badgeCount).toBe(0);
    expect(summaryAfter.overdueAccountCount).toBe(0);

    const accountsAfter = (await (await fetch(`${baseUrl}/api/publish/accounts`)).json()) as PublishAccountSummary[];
    const mainAcc = accountsAfter.find((a) => a.id === createdAcc.id)!;
    expect(mainAcc.cadenceOverdue).toBe(false);
    expect(mainAcc.cadenceStatus).toBe('healthy');
    expect(mainAcc.publishedCount).toBe(1);

    // 10. 删除多余账号并清理绑定
    const delAccRes = await fetch(`${baseUrl}/api/publish/accounts/${xhsAcc.id}`, { method: 'DELETE' });
    expect(delAccRes.status).toBe(200);
  });
});
