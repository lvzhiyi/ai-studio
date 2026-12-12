import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { getStorageToken, ThrottlerStorageService } from '@nestjs/throttler';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppModule } from '../app.module';
import { configureApp } from '../app.setup';
import { AutopilotService } from './autopilot.service';
import type { ChannelMatrixResponse } from './channel-matrix.types';
import { defaultPackaging, demoChannelProposals, platformsOf, TARGET_PLATFORMS, validateChannel } from './vlog-prompt';
import { VlogStore, type Character } from './vlog.store';

describe('平台体系补全与矩阵大盘（P0-3 /api/channels/matrix）', () => {
  let dir: string;
  let engine: Server;
  let app: NestExpressApplication;
  let base: string;
  let vlogStore: VlogStore;
  let autopilot: AutopilotService;

  const aliceScope = createHash('sha256').update('alice-matrix').digest('hex');
  const charId = 'a'.repeat(32);

  const call = (path: string, method = 'GET', data?: unknown, token = 'alice-matrix-secret') =>
    fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(data !== undefined && { 'content-type': 'application/json' }),
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'studio-matrix-'));
    process.env.STUDIO_MANAGED = '1';
    process.env.ACCOUNT_DATA_DIR = dir;
    process.env.VLOG_DATA_DIR = join(dir, 'vlog');
    process.env.MODEL_DATA_DIR = join(dir, 'models');
    process.env.LLM_DEMO_MODE = '1';
    process.env.RATE_LIMIT_PER_MINUTE = '300';
    process.env.AUTOPILOT_POLL_MS = '60000';
    process.env.STUDIO_API_TOKENS = 'alice-matrix:alice-matrix-secret,bob-matrix:bob-matrix-secret';

    engine = createServer((req, res) => {
      const path = req.url?.split('?')[0] ?? '';
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'GET' && path === `/api/jobs/manual-export-ok`) {
        res.end(JSON.stringify({ id: 'manual-export-ok', status: 'succeeded', stage: null, progress: null }));
        return;
      }
      if (req.method === 'GET' && path.startsWith('/api/jobs/')) {
        res.end(JSON.stringify({ id: path.split('/').pop(), status: 'queued', stage: null, progress: null }));
        return;
      }
      if (req.method === 'GET' && path === `/api/characters/${aliceScope}`) {
        res.end(JSON.stringify([{ id: charId, name: '林夏', look: 'short hair', voice: 'Vivian', emotion: 'calm', portrait: null }]));
        return;
      }
      res.end('{}');
    });
    await new Promise<void>((resolve) => engine.listen(0, '127.0.0.1', resolve));
    process.env.ENGINE_BASE_URL = `http://127.0.0.1:${(engine.address() as { port: number }).port}`;

    const rateLimits = new ThrottlerStorageService();
    const increment = rateLimits.increment.bind(rateLimits);
    rateLimits.increment = (key, ...options) => increment(`${expect.getState().currentTestName}:${key}`, ...options);
    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(getStorageToken()).useValue(rateLimits).compile();
    app = mod.createNestApplication<NestExpressApplication>({ logger: false });
    configureApp(app);
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
    vlogStore = app.get(VlogStore);
    autopilot = app.get(AutopilotService);
  });

  afterAll(async () => {
    await app?.close();
    await new Promise<void>((resolve) => engine?.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
    delete process.env.STUDIO_MANAGED;
    delete process.env.ACCOUNT_DATA_DIR;
    delete process.env.VLOG_DATA_DIR;
    delete process.env.MODEL_DATA_DIR;
    delete process.env.LLM_DEMO_MODE;
    delete process.env.RATE_LIMIT_PER_MINUTE;
    delete process.env.AUTOPILOT_POLL_MS;
    delete process.env.STUDIO_API_TOKENS;
    delete process.env.ENGINE_BASE_URL;
  });

  it('补齐国内与出海 8 大目标平台并兼容默认安全区配置', async () => {
    expect(TARGET_PLATFORMS).toEqual([
      'channels_video',
      'douyin',
      'xiaohongshu',
      'kuaishou',
      'bilibili',
      'tiktok',
      'youtube_shorts',
      'instagram',
    ]);
    expect(platformsOf(['channels_video', 'xiaohongshu', 'bilibili', 'kuaishou', 'youtube_shorts'])).toEqual([
      'channels_video',
      'xiaohongshu',
      'bilibili',
      'kuaishou',
      'youtube_shorts',
    ]);
    expect(defaultPackaging(['channels_video']).safeZone).toBe('universal');
    expect(defaultPackaging(['douyin']).safeZone).toBe('douyin');

    const validated = validateChannel({
      niche: '职场效率',
      platforms: ['channels_video', 'xiaohongshu'],
      language: 'zh',
      cadenceDays: 2,
      status: 'active',
    });
    expect(validated.platforms).toEqual(['channels_video', 'xiaohongshu']);

    const schemaRes = await call('/api/channels/schema');
    expect(schemaRes.status).toBe(200);
    const schema = await schemaRes.json() as { enums: { platforms: string[] } };
    expect(schema.enums.platforms).toEqual(TARGET_PLATFORMS);

    const trendRes = await call('/api/channels/analyze-trends', 'POST', {
      trendInput: '视频号养生日常',
      platforms: ['channels_video', 'kuaishou'],
      language: 'zh',
    });
    expect(trendRes.status).toBe(200);
    const trendBody = await trendRes.json() as { proposals: Array<{ platforms: string[] }> };
    expect(trendBody.proposals[0].platforms).toEqual(['channels_video', 'kuaishou']);
  });

  it('GET /api/channels/matrix 聚合库存、更新周期倒计时、断更预警、快捷补拍上下文与筛选隔离', async () => {
    const role: Character = {
      id: charId, name: '林夏', look: 'short hair', voice: 'Vivian', emotion: 'calm', portrait: null,
    };
    const now = Date.now();
    const daysAgo = (days: number) => new Date(now - days * 86_400_000 - 3_600_000).toISOString();
    const beat = { type: 'selfie' as const, seconds: 4, transition: 'cut' as const, scene: '客厅', detail: '', action: '微笑', line: '嗨', sound: '环境音', continuity: '' };

    // 1. 断更频道：最近成片在 5 天前，cadenceDays = 3 -> overdue
    const overdueProj = vlogStore.create(aliceScope, '视频号断更号', role, {
      niche: '日常陪伴', platforms: ['channels_video', 'douyin'], language: 'zh', cadenceDays: 3, status: 'active',
    });
    const epOld = vlogStore.addEpisode(aliceScope, overdueProj.id, {
      topic: '五天前的成片', beats: [beat], event: '', source: 'demo', snapshot: { character: role, diary: { version: 0, entries: [] } },
      render: { shots: { 1: { requestId: 'r1', jobId: 's1' } }, export: { requestId: 'e1', jobId: 'manual-export-ok', succeeded: true, settledAt: daysAgo(5) } },
    });

    // 2. 即将到期：最近成片在 2 天前，cadenceDays = 3 -> due_soon (daysUntilDue = 1)
    const dueSoonProj = vlogStore.create(aliceScope, '小红书即将到期号', role, {
      niche: '穿搭日常', platforms: ['xiaohongshu'], language: 'zh', cadenceDays: 3, status: 'active',
    });
    vlogStore.addEpisode(aliceScope, dueSoonProj.id, {
      topic: '两天前的成片', beats: [beat], event: '', source: 'demo', snapshot: { character: role, diary: { version: 0, entries: [] } },
      render: { shots: { 1: { requestId: 'r2', jobId: 's2' } }, export: { requestId: 'e2', jobId: 'manual-export-ok' } },
    });
    // 手动将 ep2 export settledAt 设到 2 天前
    const loadedDue = vlogStore.project(aliceScope, dueSoonProj.id);
    loadedDue.episodes[0].render!.export!.succeeded = true;
    loadedDue.episodes[0].render!.export!.settledAt = daysAgo(2);
    vlogStore.updateRender(aliceScope, dueSoonProj.id, loadedDue.episodes[0].id, loadedDue.episodes[0].render!);

    // 3. 生产中无库存：0 成片但有在跑 Autopilot -> low_stock
    const lowStockProj = vlogStore.create(aliceScope, 'B站孵化新号', role, {
      niche: '科普口播', platforms: ['bilibili', 'youtube_shorts'], language: 'zh', cadenceDays: 2, status: 'incubating',
    });
    const epRunning = vlogStore.addEpisode(aliceScope, lowStockProj.id, {
      topic: '第一期制作中', beats: [beat], event: '', source: 'demo', snapshot: { character: role, diary: { version: 0, entries: [] } },
    });
    autopilot.start({ owner: aliceScope, projectId: lowStockProj.id, episodeId: epRunning.id });

    // 4. 暂停频道：paused
    const pausedProj = vlogStore.create(aliceScope, '暂停运营号', role, {
      niche: '旧号', platforms: ['kuaishou'], language: 'zh', cadenceDays: 2, status: 'paused',
    });

    const res = await call('/api/channels/matrix');
    expect(res.status).toBe(200);
    const matrix = await res.json() as ChannelMatrixResponse;

    expect(matrix.supportedPlatforms).toEqual(TARGET_PLATFORMS);
    expect(matrix.summary).toMatchObject({
      totalChannels: 4,
      activeChannels: 2,
      incubatingChannels: 1,
      pausedChannels: 1,
      overdueChannels: 1,
      dueSoonChannels: 1,
      lowStockChannels: 1,
      healthyChannels: 0,
      totalCompletedFilms: 2,
      totalInProgressTasks: 1,
    });
    expect(matrix.summary.platformDistribution.channels_video).toBe(1);
    expect(matrix.summary.platformDistribution.xiaohongshu).toBe(1);
    expect(matrix.summary.platformDistribution.bilibili).toBe(1);
    expect(matrix.summary.platformDistribution.youtube_shorts).toBe(1);
    expect(matrix.summary.platformDistribution.kuaishou).toBe(1);

    // 排序按告警优先级：overdue -> due_soon -> low_stock -> paused
    expect(matrix.channels.map((c) => c.projectId)).toEqual([
      overdueProj.id,
      dueSoonProj.id,
      lowStockProj.id,
      pausedProj.id,
    ]);
    expect(matrix.channels[0]).toMatchObject({
      alertLevel: 'overdue',
      daysSinceLastFilm: 5,
      daysUntilDue: -2,
      latestFilm: {
        episodeId: epOld.id,
        downloadPath: `/api/vlogs/${overdueProj.id}/episodes/${epOld.id}/video/download`,
      },
      quickProduceContext: {
        projectId: overdueProj.id,
        platforms: ['channels_video', 'douyin'],
        latestEpisodeId: epOld.id,
      },
    });
    expect(matrix.channels[2].activeAutopilot?.episodeId).toBe(epRunning.id);
    expect(matrix.channels[3].daysUntilDue).toBeNull();

    // 筛选参数仅过滤 channels，summary 保持全局视角
    const filtered = await (await call('/api/channels/matrix?platform=channels_video')).json() as ChannelMatrixResponse;
    expect(filtered.summary.totalChannels).toBe(4);
    expect(filtered.channels).toHaveLength(1);
    expect(filtered.channels[0].projectId).toBe(overdueProj.id);

    // 跨用户隔离
    const bobMatrix = await (await call('/api/channels/matrix', 'GET', undefined, 'bob-matrix-secret')).json() as ChannelMatrixResponse;
    expect(bobMatrix.summary.totalChannels).toBe(0);
    expect(bobMatrix.channels).toEqual([]);

    // 验证 demoChannelProposals 兼容新平台
    expect(demoChannelProposals('热点', ['channels_video'], 'zh', 'human')[0].platforms).toEqual(['channels_video']);
  });
});
