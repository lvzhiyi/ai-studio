import { Logger } from '@nestjs/common';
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
import { DancePoolStore } from '../dance/dance-pool.store';
import { LlmService } from '../llm/llm.service';
import { ModelSettings } from '../llm/model-settings';
import { AutopilotService } from '../vlog/autopilot.service';
import { VlogStore } from '../vlog/vlog.store';
import { BatchService } from './batch.service';
import type { BatchListItemView, BatchView, RetryFailedBatchResponse } from './batch.types';

describe('BatchModule（/api/batches 批量任务组）', () => {
  let dir: string;
  let engine: Server;
  let app: NestExpressApplication;
  let base: string;
  let vlogStore: VlogStore;
  let dancePoolStore: DancePoolStore;
  let autopilot: AutopilotService;
  let batchService: BatchService;
  let warnSpy: jest.SpiedFunction<Logger['warn']>;

  const aliceScope = createHash('sha256').update('alice-batch').digest('hex');
  const charA = 'a'.repeat(32);
  const charB = 'b'.repeat(32);
  const sceneId = 'c'.repeat(32);

  let shotStatuses: Record<string, string> = {};
  let jobStatuses: Record<string, { status: string; retryable?: boolean }> = {};
  let danceFrameCalls = 0;
  let danceMotionCalls = 0;
  let danceComposeCalls = 0;
  let motionFailFirst = false;

  const call = (path: string, method = 'GET', data?: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: 'Bearer alice-batch-secret',
        ...(data !== undefined && { 'content-type': 'application/json' }),
        ...headers,
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'studio-batch-'));
    process.env.STUDIO_MANAGED = '1';
    process.env.ACCOUNT_DATA_DIR = dir;
    process.env.VLOG_DATA_DIR = join(dir, 'vlog');
    process.env.DANCE_DATA_DIR = join(dir, 'dance');
    process.env.BATCH_DATA_DIR = join(dir, 'batches');
    process.env.MODEL_DATA_DIR = join(dir, 'models');
    process.env.LLM_DEMO_MODE = '1';
    process.env.RATE_LIMIT_PER_MINUTE = '300';
    process.env.AUTOPILOT_POLL_MS = '60000';
    process.env.BATCH_POLL_MS = '60000';
    process.env.BATCH_MAX_RETRIES = '1';
    process.env.BATCH_RETRY_BASE_MS = '5';
    process.env.BATCH_RETRY_JITTER_RATIO = '0';
    process.env.STUDIO_API_TOKENS = 'alice-batch:alice-batch-secret,bob-batch:bob-batch-secret';

    engine = createServer((req, res) => {
      const path = req.url?.split('?')[0] ?? '';
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw ? JSON.parse(raw) : undefined;
        res.setHeader('Content-Type', 'application/json');

        if (req.method === 'GET' && path === `/api/characters/${aliceScope}`) {
          res.end(JSON.stringify([
            { id: charA, name: '林夏', look: '齐肩短发', voice: 'Vivian', emotion: 'calm', portrait: `/files/_characters/${aliceScope}/${charA}/portrait.png` },
            { id: charB, name: '橘座', look: '橘猫', subject_type: 'animal', voice: 'Dylan', emotion: 'lazy', portrait: null },
          ]));
          return;
        }
        if (req.method === 'GET' && path === `/api/assets/${aliceScope}/scenes`) {
          res.end(JSON.stringify([{ id: sceneId, name: '阳台', description: '阳光木地板' }]));
          return;
        }
        if (req.method === 'GET' && path === '/api/storyboards') {
          res.end('[]');
          return;
        }
        if (req.method === 'POST' && path === '/api/storyboards') {
          res.statusCode = 201;
          res.end(JSON.stringify({ file: body.file }));
          return;
        }
        if (req.method === 'PUT' && path.startsWith('/api/storyboards/')) {
          res.end(JSON.stringify(body));
          return;
        }
        if (req.method === 'POST' && path === '/api/jobs') {
          const id = body.kind === 'vlog-export'
            ? `export-${body.request_id.slice(0, 8)}`
            : `shot-${body.options?.shot}-${body.request_id.slice(0, 8)}`;
          res.statusCode = 201;
          res.end(JSON.stringify({ id, status: 'queued', stage: null, progress: null }));
          return;
        }
        if (req.method === 'POST' && path.startsWith(`/api/dance-pool/${aliceScope}/`) && path.includes('/promote/')) {
          res.end(JSON.stringify({ durationSec: 5, width: 720, height: 1280, fps: 30, hasAudio: false, warnings: [] }));
          return;
        }
        if (req.method === 'POST' && path.endsWith('/frame/a/generate')) {
          danceFrameCalls++;
          const id = `frame-${danceFrameCalls}`;
          jobStatuses[id] = { status: 'queued' };
          res.statusCode = 201;
          res.end(JSON.stringify({ id, status: 'queued', stage: null, progress: null }));
          return;
        }
        if (req.method === 'POST' && path.endsWith('/motion/a')) {
          danceMotionCalls++;
          const id = `motion-${danceMotionCalls}`;
          jobStatuses[id] = { status: 'queued' };
          res.statusCode = 201;
          res.end(JSON.stringify({ id, status: 'queued', stage: null, progress: null }));
          return;
        }
        if (req.method === 'POST' && path.endsWith('/compose')) {
          danceComposeCalls++;
          const id = `compose-${danceComposeCalls}`;
          jobStatuses[id] = { status: 'queued' };
          res.statusCode = 201;
          res.end(JSON.stringify({ id, status: 'queued', stage: null, progress: null }));
          return;
        }
        if (req.method === 'GET' && path.startsWith('/api/jobs/')) {
          const id = path.split('/').pop()!;
          if (id in jobStatuses) {
            const st = jobStatuses[id];
            res.end(JSON.stringify({ id, status: st.status, stage: null, progress: null, ...(st.retryable !== undefined && { retryable: st.retryable }) }));
            return;
          }
          if (id.startsWith('motion-') && motionFailFirst && id === 'motion-1') {
            res.end(JSON.stringify({ id, status: 'failed', stage: null, progress: null, retryable: false }));
            return;
          }
          const status = shotStatuses[id] ?? (id.startsWith('export-') ? shotStatuses.export ?? 'queued' : shotStatuses.default ?? 'queued');
          res.end(JSON.stringify({ id, status, stage: null, progress: null }));
          return;
        }
        res.end('{}');
      });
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
    dancePoolStore = app.get(DancePoolStore);
    autopilot = app.get(AutopilotService);
    batchService = app.get(BatchService);
  });

  afterAll(async () => {
    await app?.close();
    await new Promise<void>((resolve) => engine?.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
    delete process.env.STUDIO_MANAGED;
    delete process.env.ACCOUNT_DATA_DIR;
    delete process.env.VLOG_DATA_DIR;
    delete process.env.DANCE_DATA_DIR;
    delete process.env.BATCH_DATA_DIR;
    delete process.env.MODEL_DATA_DIR;
    delete process.env.LLM_DEMO_MODE;
    delete process.env.RATE_LIMIT_PER_MINUTE;
    delete process.env.AUTOPILOT_POLL_MS;
    delete process.env.BATCH_POLL_MS;
    delete process.env.BATCH_MAX_RETRIES;
    delete process.env.BATCH_RETRY_BASE_MS;
    delete process.env.BATCH_RETRY_JITTER_RATIO;
    delete process.env.STUDIO_API_TOKENS;
    delete process.env.ENGINE_BASE_URL;
  });

  beforeEach(() => {
    shotStatuses = {};
    jobStatuses = {};
    danceFrameCalls = 0;
    danceMotionCalls = 0;
    danceComposeCalls = 0;
    motionFailFirst = false;
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it('vlog_topics：支持 N 个选题投喂给 1 个频道、幂等重放、实时聚合进度及失败项一键重试', async () => {
    const channel = vlogStore.create(aliceScope, '林夏日常', {
      id: charA, name: '林夏', look: '齐肩短发', voice: 'Vivian', emotion: 'calm', portrait: null,
    });
    const secretMarker = 'SECRET_STORY_BODY_DO_NOT_LOG';

    const payload = {
      kind: 'vlog_topics',
      projectId: channel.id,
      topics: [
        { topic: '早安咖啡', story: secretMarker },
        { topic: '傍晚散步', story: '在江边散步十分钟。' },
      ],
    };

    const llm = app.get(LlmService);
    const llmSpy = jest.spyOn(llm, 'streamVlog').mockImplementation(async function* () {
      yield JSON.stringify({
        topic: '早安咖啡',
        event: '在阳台喝完一杯冰美式。',
        beats: [
          { type: 'selfie', seconds: 4, scene: '阳台', detail: '', action: '端起咖啡', line: '早安，开启新的一天。', sound: '微风', continuity: '' },
          { type: 'pov', seconds: 4, scene: '阳台', detail: '', action: '看向阳光', line: '', sound: '鸟鸣', continuity: '' },
        ],
      });
    });

    try {
      const res = await call('/api/batches', 'POST', payload, { 'idempotency-key': 'batch-vlog-01' });
      expect(res.status).toBe(201);
      const created = await res.json() as BatchView;
      expect(created.kind).toBe('vlog_topics');
      expect(created.summary).toMatchObject({ total: 2 });

      // 幂等重放返回同一个批次
      const replay = await call('/api/batches', 'POST', payload, { 'idempotency-key': 'batch-vlog-01' });
      expect(replay.status).toBe(201);
      expect(((await replay.json()) as BatchView).id).toBe(created.id);

      // 推进批次创建剧集并启动 Autopilot
      const afterStart = await batchService.advance(aliceScope, created.id);
      expect(afterStart.items.every((item) => Boolean(item.episodeId && item.autopilotTaskId))).toBe(true);
      expect(afterStart.status).toBe('running');

      // 第 1 个子任务成功，第 2 个子任务失败
      const task1 = autopilot.get(aliceScope, afterStart.items[0].autopilotTaskId!);
      const task2 = autopilot.get(aliceScope, afterStart.items[1].autopilotTaskId!);
      await autopilot.advance(aliceScope, task1.id);
      await autopilot.advance(aliceScope, task2.id);

      const ep1 = vlogStore.renderEpisode(aliceScope, channel.id, task1.episodeId);
      const ep2 = vlogStore.renderEpisode(aliceScope, channel.id, task2.episodeId);
      for (const shotTask of Object.values(ep1.render!.shots)) {
        shotStatuses[`shot-${Object.keys(ep1.render!.shots).find((k) => ep1.render!.shots[Number(k)] === shotTask)}-${shotTask.requestId.slice(0, 8)}`] = 'succeeded';
      }
      for (const [k, shotTask] of Object.entries(ep2.render!.shots)) {
        shotStatuses[`shot-${k}-${shotTask.requestId.slice(0, 8)}`] = 'failed';
      }
      shotStatuses.export = 'succeeded';
      await autopilot.advance(aliceScope, task1.id);
      await autopilot.advance(aliceScope, task1.id);
      await autopilot.advance(aliceScope, task2.id);

      const detailRes = await call(`/api/batches/${created.id}`);
      expect(detailRes.status).toBe(200);
      const detail = await detailRes.json() as BatchView;
      expect(detail.status).toBe('partial_failed');
      expect(detail.summary).toMatchObject({
        total: 2,
        succeeded: 1,
        failed: 1,
        running: 0,
        queued: 0,
        completionRate: 50,
      });
      expect(detail.items[0].downloadPath).toBe(`/api/vlogs/${channel.id}/episodes/${task1.episodeId}/video/download`);

      // 跨用户隔离与按 kind 查询列表
      expect((await call(`/api/batches/${created.id}`, 'GET', undefined, { authorization: 'Bearer bob-batch-secret' })).status).toBe(404);
      const list = await (await call('/api/batches?kind=vlog_topics')).json() as BatchListItemView[];
      expect(list.some((b) => b.id === created.id && b.summary.completionRate === 50)).toBe(true);

      // 批次内失败项一键重试：仅重试失败的第 2 项，完成后整体变为 succeeded
      shotStatuses = { default: 'succeeded', export: 'succeeded' };
      const retryRes = await call(`/api/batches/${created.id}/retry-failed`, 'POST', {});
      expect(retryRes.status).toBe(201);
      const retryBody = await retryRes.json() as RetryFailedBatchResponse;
      expect(retryBody.retriedItemIds).toEqual([detail.items[1].id]);

      // 推进重试后的第 2 项完成合成
      await autopilot.advance(aliceScope, task2.id);
      await autopilot.advance(aliceScope, task2.id);

      const finalDetail = await (await call(`/api/batches/${created.id}`)).json() as BatchView;
      expect(finalDetail.status).toBe('succeeded');
      expect(finalDetail.summary).toMatchObject({ total: 2, succeeded: 2, failed: 0, completionRate: 100 });
      expect(finalDetail.items[1].retryCount).toBe(1);
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(secretMarker);

      const delRes = await call(`/api/batches/${created.id}`, 'DELETE');
      expect(delRes.status).toBe(200);
    } finally {
      llmSpy.mockRestore();
    }
  });

  it('vlog_template：1 个模板分发给 N 个频道并发孵化生产', async () => {
    const ch1 = vlogStore.create(aliceScope, '频道一号', {
      id: charA, name: '林夏', look: '齐肩短发', voice: 'Vivian', emotion: 'calm', portrait: null,
    });
    const ch2 = vlogStore.create(aliceScope, '频道二号', {
      id: charB, name: '橘座', look: '橘猫', subject_type: 'animal', voice: 'Dylan', emotion: 'lazy', portrait: null,
    });

    const res = await call('/api/batches', 'POST', {
      kind: 'vlog_template',
      projectIds: [ch1.id, ch2.id],
      topic: '周末去公园晒太阳',
      sceneId,
    });
    expect(res.status).toBe(201);
    const batch = await res.json() as BatchView;
    expect(batch.kind).toBe('vlog_template');
    expect(batch.items).toHaveLength(2);

    const started = await batchService.advance(aliceScope, batch.id);
    expect(started.items[0].projectId).toBe(ch1.id);
    expect(started.items[1].projectId).toBe(ch2.id);
    expect(started.items.every((i) => Boolean(i.episodeId && i.autopilotTaskId))).toBe(true);
  });

  it('dance_variants：1 个动作 × N 个角色/服装 批量裂变、阶段推进与失败阶段细粒度重试', async () => {
    const poolItem = dancePoolStore.create(aliceScope, {
      title: '热门手势舞',
      sourceType: 'upload',
      status: 'ready',
      verdict: 'pass',
      score: 95,
    });

    const models = app.get(ModelSettings);
    const klingProfileId = models.add(aliceScope, { provider: 'kling', apiKey: 'fal-test-key' }).profiles.at(-1)!.id;
    try {
      motionFailFirst = true;
      const createRes = await call('/api/batches', 'POST', {
        kind: 'dance_variants',
        sourcePoolItemId: poolItem.id,
        variants: [
          { characterId: charA, outfitId: 'casual/c01.png' },
          { characterId: charB, sceneId },
        ],
      });
      expect(createRes.status).toBe(201);
      const created = await createRes.json() as BatchView;
      expect(created.kind).toBe('dance_variants');
      expect(created.items).toHaveLength(2);

      // 第 1 步：提交首帧
      const step1 = await batchService.advance(aliceScope, created.id);
      expect(step1.items.every((i) => i.stage === 'frameA' && i.danceProjectId)).toBe(true);

      // 首帧成功 -> 提交动作驱动
      jobStatuses['frame-1'] = { status: 'succeeded' };
      jobStatuses['frame-2'] = { status: 'succeeded' };
      const step2 = await batchService.advance(aliceScope, created.id);
      expect(step2.items.every((i) => i.stage === 'motionA')).toBe(true);

      // motion-1 失败，motion-2 成功 -> 提交 compose-1 (即 compose for item 2)
      jobStatuses['motion-1'] = { status: 'failed', retryable: false };
      jobStatuses['motion-2'] = { status: 'succeeded' };
      const step3 = await batchService.advance(aliceScope, created.id);
      expect(step3.items[0].status).toBe('failed');
      expect(step3.items[1].stage).toBe('compose');

      // compose-1 成功 -> partial_failed (1 succeeded, 1 failed)
      jobStatuses['compose-1'] = { status: 'succeeded' };
      const step4 = await batchService.advance(aliceScope, created.id);
      expect(step4.status).toBe('partial_failed');
      expect(step4.items[1].status).toBe('succeeded');
      expect(step4.items[1].downloadPath).toBe(`/api/dance-clone/${step4.items[1].danceProjectId}/media/final.mp4`);

      // 一键重试失败项：第 1 项保留已成功的 frameA，直接从 motionA 恢复！
      const frameCallsBefore = danceFrameCalls;
      motionFailFirst = false;
      const retryRes = await call(`/api/batches/${created.id}/retry-failed`, 'POST', {});
      expect(retryRes.status).toBe(201);
      const retried = await retryRes.json() as RetryFailedBatchResponse;
      expect(retried.retriedItemIds).toEqual([step4.items[0].id]);
      expect(danceFrameCalls).toBe(frameCallsBefore);
      expect(retried.batch.items[0].stage).toBe('motionA');

      jobStatuses['motion-3'] = { status: 'succeeded' };
      const toCompose = await batchService.advance(aliceScope, created.id);
      expect(toCompose.items[0].stage).toBe('compose');

      jobStatuses['compose-2'] = { status: 'succeeded' };
      const finished = await batchService.advance(aliceScope, created.id);
      expect(finished.status).toBe('succeeded');
      expect(finished.summary.completionRate).toBe(100);
    } finally {
      models.remove(aliceScope, klingProfileId);
    }
  });

  it('参数校验与运行中批次拒绝删除（409）', async () => {
    expect((await call('/api/batches', 'POST', { kind: 'unknown' })).status).toBe(400);
    expect((await call('/api/batches', 'POST', { kind: 'vlog_topics', projectId: 'bad', topics: [] })).status).toBe(400);
    expect((await call('/api/batches', 'POST', {
      kind: 'dance_variants',
      variants: [{ characterId: charA }],
    })).status).toBe(400);

    const ch = vlogStore.create(aliceScope, '校验频道', {
      id: charA, name: '林夏', look: '齐肩短发', voice: 'Vivian', emotion: 'calm', portrait: null,
    });
    const res = await call('/api/batches', 'POST', {
      kind: 'vlog_topics',
      projectId: ch.id,
      topics: [{ topic: '测试运行中不可删' }],
    });
    expect(res.status).toBe(201);
    const batch = await res.json() as BatchView;
    await batchService.advance(aliceScope, batch.id);
    expect((await call(`/api/batches/${batch.id}`, 'DELETE')).status).toBe(409);
  });
});
