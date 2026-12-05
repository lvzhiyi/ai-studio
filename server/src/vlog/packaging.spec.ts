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
import { AutopilotService } from './autopilot.service';
import { demoChannelProposals } from './vlog-prompt';

describe('成片后期包装与一鱼多吃多语派生', () => {
  let engine: Server;
  let webhookServer: Server;
  let app: NestExpressApplication;
  let base: string;
  let webhookUrl: string;
  let dir: string;
  let autopilot: AutopilotService;

  const ownerScope = createHash('sha256').update('pack-bot').digest('hex');
  const charId = 'a'.repeat(32);
  const sceneId = 'b'.repeat(32);

  let shotStatus = 'succeeded';
  let exportStatus = 'succeeded';
  let variantStatus = 'succeeded';
  let storyboardUpdates: Array<Record<string, unknown>> = [];
  let submittedJobs: Array<{ kind: string; options: Record<string, unknown> }> = [];
  let webhookPayloads: Array<Record<string, unknown>> = [];

  const call = (path: string, method = 'GET', data?: unknown) =>
    fetch(base + path, {
      method,
      headers: {
        authorization: 'Bearer pack-secret',
        ...(data !== undefined && { 'content-type': 'application/json' }),
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'studio-packaging-'));
    process.env.STUDIO_MANAGED = '1';
    process.env.ACCOUNT_DATA_DIR = dir;
    process.env.VLOG_DATA_DIR = join(dir, 'vlog');
    process.env.MODEL_DATA_DIR = join(dir, 'models');
    process.env.LLM_DEMO_MODE = '1';
    process.env.RATE_LIMIT_PER_MINUTE = '200';
    process.env.AUTOPILOT_POLL_MS = '60000';
    process.env.STUDIO_API_TOKENS = 'pack-bot:pack-secret';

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

        if (req.method === 'GET' && path.startsWith('/files/agent/')) {
          if (path.endsWith('cover.png')) {
            res.setHeader('Content-Type', 'image/png');
            res.end(Buffer.from('fake-png-cover'));
            return;
          }
          if (path.endsWith('preview.mp4')) {
            res.setHeader('Content-Type', 'video/mp4');
            res.end(Buffer.from('fake-mp4-video'));
            return;
          }
        }

        res.setHeader('Content-Type', 'application/json');
        if (req.method === 'POST' && path === `/api/characters/${ownerScope}`) {
          res.statusCode = 201;
          res.end(JSON.stringify({
            id: charId,
            ...body,
            portrait: `/files/_characters/${ownerScope}/${charId}/portrait.png`,
            portraits: { half: `/files/_characters/${ownerScope}/${charId}/portrait.png` },
          }));
          return;
        }
        if (req.method === 'GET' && path === `/api/characters/${ownerScope}`) {
          res.end(JSON.stringify([{
            id: charId,
            name: '橘座',
            look: 'Orange cat',
            subject_type: 'animal',
            voice: 'Dylan',
            emotion: 'lazy',
            portrait: `/files/_characters/${ownerScope}/${charId}/portrait.png`,
          }]));
          return;
        }
        if (req.method === 'POST' && path === `/api/characters/${ownerScope}/${charId}/portrait`) {
          res.statusCode = 201;
          res.end(JSON.stringify({ id: '1204-200000-aaaa', status: 'queued' }));
          return;
        }
        if (req.method === 'GET' && path === `/api/characters/${ownerScope}/${charId}/jobs/1204-200000-aaaa`) {
          res.end(JSON.stringify({ id: '1204-200000-aaaa', status: 'succeeded' }));
          return;
        }
        if (req.method === 'POST' && path === `/api/assets/${ownerScope}/scenes`) {
          res.statusCode = 201;
          res.end(JSON.stringify({ id: sceneId, ...body }));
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
          storyboardUpdates.push(body);
          res.end(JSON.stringify(body));
          return;
        }
        if (req.method === 'POST' && path === '/api/jobs') {
          submittedJobs.push({ kind: body.kind, options: body.options ?? {} });
          let id = '1204-200000-0001';
          let status = shotStatus;
          if (body.kind === 'vlog-export') {
            id = '1204-200000-eeee';
            status = exportStatus;
          } else if (body.kind === 'vlog-variant') {
            id = '1204-200000-ffff';
            status = variantStatus;
          } else if (body.options?.shot) {
            id = `1204-200000-000${body.options.shot}`;
          }
          res.statusCode = 201;
          res.end(JSON.stringify({ id, status, stage: null, progress: null }));
          return;
        }
        if (req.method === 'GET' && path.startsWith('/api/jobs/')) {
          const id = path.split('/').pop()!;
          const status = id === '1204-200000-eeee' ? exportStatus : id === '1204-200000-ffff' ? variantStatus : shotStatus;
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
    delete process.env.ENGINE_BASE_URL;
  });

  beforeEach(() => {
    shotStatus = 'succeeded';
    exportStatus = 'succeeded';
    variantStatus = 'succeeded';
    storyboardUpdates = [];
    submittedJobs = [];
    webhookPayloads = [];
  });

  it('覆盖频道包装继承、单期修改重合成同步、封面下载、Autopilot 回调与一鱼多吃多语派生', async () => {
    const proposal = demoChannelProposals('橘猫日常', ['douyin'], 'zh', 'animal')[0];
    const bootRes = await call('/api/channels/bootstrap', 'POST', {
      proposal,
      packaging: {
        hardSubtitles: true,
        safeZone: 'douyin',
        subtitleStyle: 'pill',
        bgmPreset: 'warm_lofi',
        bgmVolume: 0.22,
        bgmDucking: true,
        generateCover: true,
      },
      autoProduce: true,
      webhookUrl,
    });
    expect(bootRes.status).toBe(201);
    const boot = await bootRes.json() as {
      project: { id: string; channel: { packaging: { safeZone: string } } };
      episode: { id: string; revision: number; beats: unknown[] };
      autopilot: { id: string };
    };
    expect(boot.project.channel.packaging.safeZone).toBe('douyin');

    const ap = await autopilot.advance(ownerScope, boot.autopilot.id);
    expect(ap.phase).toBe('succeeded');
    expect(ap.coverDownloadPath).toBe(`/api/vlogs/${boot.project.id}/episodes/${boot.episode.id}/cover/download`);
    expect(webhookPayloads[0]).toMatchObject({
      event: 'autopilot.succeeded',
      coverDownloadPath: ap.coverDownloadPath,
    });

    // Update episode packaging and trigger re-export; verify vlog_packaging was synced to engine.
    const packRes = await call(`/api/vlogs/${boot.project.id}/episodes/${boot.episode.id}/packaging`, 'PUT', {
      subtitleStyle: 'bold_outline',
      bgmPreset: 'upbeat_pop',
      bgmVolume: 0.25,
      coverTitle: '橘座加急早饭',
      coverSubtitle: '高能吐槽',
    });
    expect(packRes.status).toBe(200);
    const updatedEp = await packRes.json() as { packaging: { subtitleStyle: string; bgmPreset: string; coverTitle: string } };
    expect(updatedEp.packaging.subtitleStyle).toBe('bold_outline');
    expect(updatedEp.packaging.bgmPreset).toBe('upbeat_pop');
    expect(updatedEp.packaging.coverTitle).toBe('橘座加急早饭');

    const redoExport = await call(`/api/vlogs/${boot.project.id}/episodes/${boot.episode.id}/render`, 'POST', {
      shot: null,
      redo: true,
      revision: boot.episode.revision,
    });
    expect(redoExport.status).toBe(201);
    const syncedPack = storyboardUpdates.filter((item) => 'vlog_packaging' in item).at(-1);
    expect(syncedPack?.vlog_packaging).toMatchObject({ subtitleStyle: 'bold_outline', bgmPreset: 'upbeat_pop' });

    const coverRes = await call(ap.coverDownloadPath!);
    expect(coverRes.status).toBe(200);
    expect(coverRes.headers.get('content-disposition')).toContain('vlog-cover.png');
    expect(await coverRes.text()).toBe('fake-png-cover');

    // One-fish multi-eat: 1) auto-translated variant (via mocked LlmService), 2) direct external lines.
    const llm = app.get(LlmService);
    const spy = jest.spyOn(llm, 'streamVlog').mockImplementationOnce(async function* () {
      yield JSON.stringify({
        topic: 'Breakfast Inspection',
        lines: boot.episode.beats.map((_, i) => (i % 2 === 0 ? `Line ${i + 1} in English.` : '')),
        publishMeta: { caption: 'Late breakfast report.', hashtags: ['catvlog', 'tiktok'] },
      });
    });
    const varRes = await call(`/api/vlogs/${boot.project.id}/episodes/${boot.episode.id}/variants`, 'POST', {
      language: 'en',
    }).finally(() => spy.mockRestore());
    expect(varRes.status).toBe(201);
    const varBody = await varRes.json() as {
      variant: { language: string; topic: string; packaging: { safeZone: string } };
      job: { id: string; status: string };
    };
    expect(varBody.variant.language).toBe('en');
    expect(varBody.variant.topic).toBe('Breakfast Inspection');
    expect(varBody.variant.packaging.safeZone).toBe('tiktok');
    expect(submittedJobs.some((j) => j.kind === 'vlog-variant' && j.options.language === 'en')).toBe(true);

    // Direct lines from external agent override.
    const directVar = await call(`/api/vlogs/${boot.project.id}/episodes/${boot.episode.id}/variants`, 'POST', {
      language: 'en',
      topic: 'Custom EN Title',
      lines: boot.episode.beats.map((_, i) => (i === 0 ? 'Custom line one.' : '')),
      packaging: { safeZone: 'instagram', bgmPreset: 'light_acoustic' },
    });
    expect(directVar.status).toBe(201);
    const directBody = await directVar.json() as { variant: { topic: string; packaging: { safeZone: string; bgmPreset: string } } };
    expect(directBody.variant.topic).toBe('Custom EN Title');
    expect(directBody.variant.packaging.safeZone).toBe('instagram');

    const statusRes = await call(`/api/vlogs/${boot.project.id}/episodes/${boot.episode.id}/render`);
    expect(statusRes.status).toBe(200);
    const statusJson = await statusRes.json() as { variants: { en: { export: { status: string } } } };
    expect(statusJson.variants.en.export.status).toBe('succeeded');

    const varMp4 = await call(`/api/vlogs/${boot.project.id}/episodes/${boot.episode.id}/variants/en/video/download`);
    expect(varMp4.status).toBe(200);
    expect(varMp4.headers.get('content-disposition')).toContain('character-vlog-en.mp4');

    const varCover = await call(`/api/vlogs/${boot.project.id}/episodes/${boot.episode.id}/variants/en/cover/download`);
    expect(varCover.status).toBe(200);
    expect(varCover.headers.get('content-disposition')).toContain('vlog-cover-en.png');

    // Validation error on mismatched line count or bad volume.
    const badPack = await call(`/api/vlogs/${boot.project.id}/episodes/${boot.episode.id}/packaging`, 'PUT', { bgmVolume: 2 });
    expect(badPack.status).toBe(400);
    const badLines = await call(`/api/vlogs/${boot.project.id}/episodes/${boot.episode.id}/variants`, 'POST', {
      language: 'en',
      lines: ['only one'],
    });
    expect(badLines.status).toBe(400);
  });
});
