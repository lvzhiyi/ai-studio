import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { getStorageToken, ThrottlerStorageService } from '@nestjs/throttler';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppModule } from '../app.module';
import { configureApp } from '../app.setup';
import { LlmService } from '../llm/llm.service';
import { AutopilotService, validateWebhookUrl } from './autopilot.service';
import { demoChannelProposals } from './vlog-prompt';

describe('外部 Agent 接入能力（Bearer Token / 幂等键 / Autopilot / Schema）', () => {
  let engine: Server;
  let webhookServer: Server;
  let app: NestExpressApplication;
  let base: string;
  let webhookUrl: string;
  let dir: string;
  let autopilot: AutopilotService;

  const aliceScope = createHash('sha256').update('alice-bot').digest('hex');
  const bobScope = createHash('sha256').update('bob-bot').digest('hex');
  const charId = 'e'.repeat(32);
  const sceneId = 'f'.repeat(32);

  let portraitStatus = 'queued';
  let shotJobStatus = 'queued';
  let exportJobStatus = 'queued';
  let createCharCount = 0;
  let handoffStoryboards: Array<Record<string, unknown>> = [];
  let submittedVlogJobs: Array<{ shot: number | null; request_id: string }> = [];
  let webhookPayloads: Array<Record<string, unknown>> = [];

  const call = (path: string, method = 'GET', data?: unknown, headers: Record<string, string> = {}) =>
    fetch(base + path, {
      method,
      headers: {
        authorization: 'Bearer alice-secret',
        ...(data !== undefined && { 'content-type': 'application/json' }),
        ...headers,
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'studio-ext-agent-'));
    process.env.STUDIO_MANAGED = '1';
    process.env.ACCOUNT_DATA_DIR = dir;
    process.env.VLOG_DATA_DIR = join(dir, 'vlog');
    process.env.MODEL_DATA_DIR = join(dir, 'models');
    process.env.LLM_DEMO_MODE = '1';
    process.env.RATE_LIMIT_PER_MINUTE = '200';
    process.env.AUTOPILOT_POLL_MS = '60000';
    process.env.STUDIO_API_TOKENS = 'alice-bot:alice-secret,bob-bot:bob-secret';
    process.env.STUDIO_API_TOKEN = 'single-secret';
    process.env.STUDIO_API_USER = 'solo-bot';

    webhookServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        webhookPayloads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.statusCode = 200;
        res.end('ok');
      });
    });
    await new Promise<void>((resolve) => webhookServer.listen(0, '127.0.0.1', resolve));
    webhookUrl = `http://127.0.0.1:${(webhookServer.address() as { port: number }).port}/hook`;

    engine = createServer((req, res) => {
      const path = req.url?.split('?')[0] ?? '';
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw ? JSON.parse(raw) : undefined;
        res.setHeader('Content-Type', 'application/json');

        if (req.method === 'POST' && (path === `/api/characters/${aliceScope}` || path === `/api/characters/${bobScope}`)) {
          createCharCount++;
          res.statusCode = 201;
          res.end(JSON.stringify({
            id: charId,
            ...body,
            portrait: null,
            portraits: { half: null },
            sample: null,
          }));
          return;
        }
        if (req.method === 'GET' && path === `/api/characters/${aliceScope}`) {
          const portrait = portraitStatus === 'succeeded' ? `/files/_characters/${aliceScope}/${charId}/portrait.png` : null;
          res.end(JSON.stringify([{
            id: charId,
            name: '橘座',
            look: 'Chubby ginger tabby cat',
            subject_type: 'animal',
            voice: 'Dylan',
            emotion: 'lazy',
            portrait,
            portraits: { half: portrait },
          }]));
          return;
        }
        if (req.method === 'POST' && path === `/api/characters/${aliceScope}/${charId}/portrait`) {
          res.statusCode = 201;
          res.end(JSON.stringify({ id: '1204-100000-aaaa', status: 'queued' }));
          return;
        }
        if (req.method === 'GET' && path === `/api/characters/${aliceScope}/${charId}/jobs/1204-100000-aaaa`) {
          res.end(JSON.stringify({ id: '1204-100000-aaaa', status: portraitStatus }));
          return;
        }
        if (req.method === 'POST' && path === `/api/assets/${aliceScope}/scenes`) {
          res.statusCode = 201;
          res.end(JSON.stringify({ id: sceneId, ...body }));
          return;
        }
        if (req.method === 'GET' && path === `/api/assets/${aliceScope}/scenes`) {
          res.end(JSON.stringify([{ id: sceneId, name: '阳光阳台', description: '木地板和阳台窗光' }]));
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
          if (body.data) handoffStoryboards.push(body.data);
          res.end(JSON.stringify(body));
          return;
        }
        if (req.method === 'POST' && path === '/api/jobs') {
          const shot = body.options?.shot ?? null;
          submittedVlogJobs.push({ shot, request_id: body.request_id });
          const id = shot === null ? '1204-100000-eeee' : `1204-100000-000${shot}`;
          res.statusCode = 201;
          res.end(JSON.stringify({ id, status: 'queued', stage: null, progress: null }));
          return;
        }
        if (req.method === 'GET' && path.startsWith('/api/jobs/')) {
          const id = path.split('/').pop()!;
          const status = id === '1204-100000-eeee' ? exportJobStatus : shotJobStatus;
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
    autopilot = app.get(AutopilotService);
  });

  afterAll(async () => {
    await app?.close();
    await new Promise<void>((resolve) => engine?.close(() => resolve()));
    await new Promise<void>((resolve) => webhookServer?.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
    delete process.env.STUDIO_MANAGED;
    delete process.env.ACCOUNT_DATA_DIR;
    delete process.env.VLOG_DATA_DIR;
    delete process.env.MODEL_DATA_DIR;
    delete process.env.LLM_DEMO_MODE;
    delete process.env.RATE_LIMIT_PER_MINUTE;
    delete process.env.AUTOPILOT_POLL_MS;
    delete process.env.STUDIO_API_TOKENS;
    delete process.env.STUDIO_API_TOKEN;
    delete process.env.STUDIO_API_USER;
    delete process.env.STUDIO_WEBHOOK_ALLOWLIST;
    delete process.env.ENGINE_BASE_URL;
  });

  beforeEach(() => {
    portraitStatus = 'queued';
    shotJobStatus = 'queued';
    exportJobStatus = 'queued';
    createCharCount = 0;
    handoffStoryboards = [];
    submittedVlogJobs = [];
    webhookPayloads = [];
    delete process.env.STUDIO_WEBHOOK_ALLOWLIST;
  });

  it('Bearer Token 鉴权、账号隔离与契约接口', async () => {
    expect((await fetch(`${base}/api/channels/schema`)).status).toBe(401);
    expect((await call('/api/channels/schema', 'GET', undefined, { authorization: 'Bearer wrong' })).status).toBe(401);

    const schemaRes = await call('/api/channels/schema');
    expect(schemaRes.status).toBe(200);
    const schema = await schemaRes.json() as { version: string; endpoints: Array<{ path: string }> };
    expect(schema.version).toBe('1.0');
    expect(schema.endpoints.some((e) => e.path === '/api/channels/bootstrap')).toBe(true);

    // Single STUDIO_API_TOKEN also authenticates and isolates under solo-bot.
    const soloRes = await call('/api/vlogs', 'GET', undefined, { authorization: 'Bearer single-secret' });
    expect(soloRes.status).toBe(200);
    expect(await soloRes.json()).toEqual([]);
  });

  it('幂等键支持重复重放与冲突拦截，并校验 Webhook 白名单', async () => {
    const proposal = demoChannelProposals('橘猫', ['douyin'], 'zh', 'animal')[0];

    expect((await call('/api/channels/bootstrap', 'POST', {
      idempotencyKey: 'bad key with spaces',
      proposal,
    })).status).toBe(400);

    expect((await call('/api/channels/bootstrap', 'POST', {
      idempotencyKey: 'key-body',
      proposal,
    }, { 'idempotency-key': 'key-header' })).status).toBe(400);

    process.env.STUDIO_WEBHOOK_ALLOWLIST = 'hooks.example.com';
    expect((await call('/api/channels/bootstrap', 'POST', {
      proposal,
      webhookUrl,
    })).status).toBe(400);
    delete process.env.STUDIO_WEBHOOK_ALLOWLIST;
    expect(() => validateWebhookUrl('http://169.254.169.254/latest')).toThrow();
    expect(() => validateWebhookUrl('ftp://example.com/hook')).toThrow();

    const first = await call('/api/channels/bootstrap', 'POST', {
      proposal,
      generatePortrait: false,
      generateFirstEpisode: false,
    }, { 'idempotency-key': 'boot-001' });
    expect(first.status).toBe(201);
    const firstBody = await first.json() as { project: { id: string } };
    expect(createCharCount).toBe(1);

    // Replaying with same key and payload returns cached response without recreating character.
    const replay = await call('/api/channels/bootstrap', 'POST', {
      proposal,
      generatePortrait: false,
      generateFirstEpisode: false,
    }, { 'idempotency-key': 'boot-001' });
    expect(replay.status).toBe(201);
    expect(((await replay.json()) as { project: { id: string } }).project.id).toBe(firstBody.project.id);
    expect(createCharCount).toBe(1);

    // Same key with different payload triggers 409.
    expect((await call('/api/channels/bootstrap', 'POST', {
      proposal: { ...proposal, channelTitle: '另一档频道' },
      generatePortrait: false,
      generateFirstEpisode: false,
    }, { 'idempotency-key': 'boot-001' })).status).toBe(409);

    // Bob's token cannot access Alice's project.
    expect((await call(`/api/vlogs/${firstBody.project.id}`, 'GET', undefined, { authorization: 'Bearer bob-secret' })).status).toBe(404);
  });

  it('bootstrap autoProduce 自动完成：定妆照同步 -> 片段排队 -> 成片合成 -> Webhook 回调', async () => {
    const proposal = demoChannelProposals('橘猫', ['douyin', 'tiktok'], 'zh', 'animal')[0];
    const bootRes = await call('/api/channels/bootstrap', 'POST', {
      idempotencyKey: 'auto-boot-01',
      proposal,
      autoProduce: true,
      webhookUrl,
    });
    expect(bootRes.status).toBe(201);
    const boot = await bootRes.json() as {
      project: { id: string };
      episode: { id: string; beats: unknown[] };
      autopilot: { id: string; phase: string };
    };
    expect(boot.autopilot.phase).toBe('waiting_portrait');

    // Let any background kick finish while portrait is still queued.
    await new Promise((r) => setTimeout(r, 30));
    const status1 = await (await call(`/api/channels/autopilot/${boot.autopilot.id}`)).json() as { phase: string };
    expect(status1.phase).toBe('waiting_portrait');

    // Portrait finishes: advancing should sync portrait into episode snapshot, handoff, and queue all shots.
    portraitStatus = 'succeeded';
    const afterPortrait = await autopilot.advance(aliceScope, boot.autopilot.id);
    expect(afterPortrait.phase).toBe('rendering_shots');
    expect(submittedVlogJobs.filter((j) => j.shot !== null)).toHaveLength(boot.episode.beats.length);
    const hostChar = (handoffStoryboards[0] as { characters: { host: { ref?: string; subject_type?: string } } }).characters.host;
    expect(hostChar.subject_type).toBe('animal');
    expect(hostChar.ref).toBe(`output/_characters/${aliceScope}/${charId}/portrait.png`);

    // Shots finish: advancing submits export job and enters exporting.
    shotJobStatus = 'succeeded';
    const afterShots = await autopilot.advance(aliceScope, boot.autopilot.id);
    expect(afterShots.phase).toBe('exporting');
    expect(submittedVlogJobs.some((j) => j.shot === null)).toBe(true);

    // Export finishes: advancing marks succeeded, settles diary, and delivers webhook.
    exportJobStatus = 'succeeded';
    const afterExport = await autopilot.advance(aliceScope, boot.autopilot.id);
    expect(afterExport.phase).toBe('succeeded');
    expect(afterExport.webhookDelivered).toBe(true);
    expect(afterExport.downloadPath).toBe(`/api/vlogs/${boot.project.id}/episodes/${boot.episode.id}/video/download`);

    expect(webhookPayloads).toHaveLength(1);
    expect(webhookPayloads[0]).toMatchObject({
      event: 'autopilot.succeeded',
      taskId: boot.autopilot.id,
      projectId: boot.project.id,
      episodeId: boot.episode.id,
      phase: 'succeeded',
      downloadPath: `/api/vlogs/${boot.project.id}/episodes/${boot.episode.id}/video/download`,
      publishMeta: { caption: proposal.firstEpisode.caption },
    });

    // Recurring episode creation via direct story + idempotency + standalone autopilot endpoint.
    const llm = app.get(LlmService);
    const llmSpy = jest.spyOn(llm, 'streamVlog').mockImplementationOnce(async function* () {
      yield JSON.stringify({
        topic: '阳台遇见鸽子',
        event: '隔着玻璃盯了鸽子十分钟。',
        beats: Array.from({ length: 6 }, (_, i) => ({
          type: i % 2 === 0 ? 'closeup' : 'pov',
          seconds: 5,
          scene: '阳台窗台',
          detail: '',
          action: '盯着窗外白鸽',
          line: i === 0 ? '今天阳台来了一位不速之客。' : '',
          sound: '微风与鸟叫',
          continuity: '',
        })),
      });
    });
    const epRes = await call(`/api/vlogs/${boot.project.id}/episodes`, 'POST', {
      idempotencyKey: 'ep-02',
      topic: '阳台遇见鸽子',
      story: '上午在阳台栏杆看见一只白鸽，盯了十分钟。',
      publishMeta: { caption: '今天的阳台特别热闹', hashtags: ['橘猫日记'] },
    }).finally(() => llmSpy.mockRestore());
    expect(epRes.status).toBe(201);
    const ep2 = await epRes.json() as { id: string; publishMeta: { caption: string } };
    expect(ep2.publishMeta.caption).toBe('今天的阳台特别热闹');

    const startEp2 = await call(`/api/vlogs/${boot.project.id}/episodes/${ep2.id}/autopilot`, 'POST', { webhookUrl });
    expect(startEp2.status).toBe(201);
    const ap2 = await startEp2.json() as { id: string; phase: string };
    expect(ap2.phase).toBe('rendering_shots');

    // Wait for initial async advance to finish submitting jobs, then mark shot failure on next poll.
    await autopilot.advance(aliceScope, ap2.id);
    shotJobStatus = 'failed';
    const failed = await autopilot.advance(aliceScope, ap2.id);
    expect(failed.phase).toBe('failed');
    expect(failed.webhookDelivered).toBe(true);
    expect(webhookPayloads[1]).toMatchObject({ event: 'autopilot.failed', taskId: ap2.id, phase: 'failed' });

    // Fine-grained recovery endpoint retries failed episode via /api/channels/autopilot/:taskId/retry.
    shotJobStatus = 'succeeded';
    exportJobStatus = 'succeeded';
    const retryRes = await call(`/api/channels/autopilot/${ap2.id}/retry`, 'POST', {});
    expect(retryRes.status).toBe(201);
    const retried = await retryRes.json() as { phase: string };
    expect(['exporting', 'succeeded']).toContain(retried.phase);
  });

  it('Autopilot 遇到 continue 尾帧接力段时等待上一段完成后再提交', async () => {
    const proposal = demoChannelProposals('桌边小蓝杯', ['douyin'], 'zh', 'object')[0];
    const bootRes = await call('/api/channels/bootstrap', 'POST', {
      idempotencyKey: 'continue-order-01',
      proposal,
      segmentMode: 'auto',
      generatePortrait: false,
      generateFirstEpisode: true,
    });
    expect(bootRes.status).toBe(201);
    const boot = await bootRes.json() as {
      project: { id: string };
      episode: { id: string; beats: Array<{ transition?: string }> };
    };
    expect(boot.episode.beats).toHaveLength(3);
    expect(boot.episode.beats[1].transition).toBe('continue');

    shotJobStatus = 'queued';
    const startRes = await call(`/api/vlogs/${boot.project.id}/episodes/${boot.episode.id}/autopilot`, 'POST', {});
    expect(startRes.status).toBe(201);
    const ap = await startRes.json() as { id: string };

    // 第 1 段还在 queued 时，第 2 段（continue）不得提前提交，第 3 段（time_jump）也因第 2 段未完成不跳过？
    // 注：第 3 段不是 continue，可以独立并发提交，唯独第 2 段必须等第 1 段 succeeded
    await autopilot.advance(aliceScope, ap.id);
    expect(submittedVlogJobs.map((j) => j.shot)).toEqual([1, 3]);

    // 第 1 段与第 3 段完成后，第 2 段立即提交
    shotJobStatus = 'succeeded';
    await autopilot.advance(aliceScope, ap.id);
    expect(submittedVlogJobs.map((j) => j.shot)).toEqual([1, 3, 2]);
  });
});
