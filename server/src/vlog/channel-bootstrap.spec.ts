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
import { addAccount } from '../auth/accounts';
import { LlmService, UpstreamError } from '../llm/llm.service';
import { StudioEngineAdapter } from '../agent/studio-engine.adapter';
import {
  beats,
  beatShotPrompt,
  beatTransitionOf,
  buildEpisodeSystemPrompt,
  demoChannelProposals,
  demoDraft,
  parseChannelProposals,
  renderStoryboard,
  segmentModeOf,
  validatePublishMeta,
} from './vlog-prompt';
import type { ChannelProposal } from './vlog-prompt';
import type { Diary, Episode } from './vlog.store';

describe('非人主体与热点一键起号', () => {
  let engine: Server;
  let app: NestExpressApplication;
  let base: string;
  let dir: string;
  let cookie: string;
  const scope = createHash('sha256').update('founder').digest('hex');
  const charId = 'c'.repeat(32);
  const sceneId = 'd'.repeat(32);
  let failPortrait = false;
  let failSceneImage = false;
  let createdCharacterPayloads: Array<Record<string, unknown>> = [];
  let submittedJobs: Array<Record<string, unknown>> = [];
  let savedStoryboards: Array<Record<string, unknown>> = [];

  const req = (path: string, method = 'GET', data?: unknown) => fetch(base + path, {
    method,
    headers: { cookie, ...(data !== undefined && { 'content-type': 'application/json' }) },
    body: data === undefined ? undefined : JSON.stringify(data),
  });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'studio-channel-'));
    const password = await addAccount('founder', dir);
    process.env.STUDIO_MANAGED = '1';
    process.env.ACCOUNT_DATA_DIR = dir;
    process.env.VLOG_DATA_DIR = join(dir, 'vlog');
    process.env.MODEL_DATA_DIR = join(dir, 'models');
    process.env.LLM_DEMO_MODE = '1';
    process.env.RATE_LIMIT_PER_MINUTE = '200';

    engine = createServer((request, res) => {
      const path = request.url?.split('?')[0] ?? '';
      const chunks: Buffer[] = [];
      request.on('data', (c: Buffer) => chunks.push(c));
      request.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw ? JSON.parse(raw) : undefined;
        res.setHeader('Content-Type', 'application/json');

        if (request.method === 'POST' && path === `/api/characters/${scope}`) {
          createdCharacterPayloads.push(body);
          res.statusCode = 201;
          res.end(JSON.stringify({
            id: charId,
            ...body,
            portrait: `/files/_characters/${scope}/${charId}/portrait.png`,
            portraits: { half: `/files/_characters/${scope}/${charId}/portrait.png` },
            sample: null,
          }));
          return;
        }
        if (request.method === 'GET' && path === `/api/characters/${scope}`) {
          res.end(JSON.stringify([{
            id: charId,
            name: '橘座',
            look: 'Chubby orange tabby cat',
            subject_type: 'animal',
            voice: 'Dylan',
            emotion: 'lazy',
            portrait: `/files/_characters/${scope}/${charId}/portrait.png`,
          }]));
          return;
        }
        if (request.method === 'POST' && path === `/api/characters/${scope}/${charId}/portrait`) {
          if (failPortrait) { res.statusCode = 500; res.end('{}'); return; }
          res.statusCode = 201;
          res.end(JSON.stringify({ id: 'job-portrait-1', status: 'queued' }));
          return;
        }
        if (request.method === 'POST' && path === `/api/assets/${scope}/scenes`) {
          res.statusCode = 201;
          res.end(JSON.stringify({ id: sceneId, ...body }));
          return;
        }
        if (request.method === 'GET' && path === `/api/assets/${scope}/scenes`) {
          res.end(JSON.stringify([{ id: sceneId, name: '阳光阳台', description: '木地板和阳台窗光' }]));
          return;
        }
        if (request.method === 'POST' && path === `/api/assets/${scope}/scenes/${sceneId}/image/generate`) {
          if (failSceneImage) { res.statusCode = 500; res.end('{}'); return; }
          res.statusCode = 201;
          res.end(JSON.stringify({ id: 'job-scene-1', status: 'queued' }));
          return;
        }
        if (request.method === 'GET' && path === '/api/storyboards') {
          res.end('[]');
          return;
        }
        if (request.method === 'POST' && path === '/api/storyboards') {
          res.statusCode = 201;
          res.end(JSON.stringify({ file: body.file }));
          return;
        }
        if (request.method === 'PUT' && path.startsWith('/api/storyboards/')) {
          savedStoryboards.push(body.data);
          res.end(JSON.stringify(body));
          return;
        }
        if (request.method === 'POST' && path === '/api/jobs') {
          submittedJobs.push(body);
          res.statusCode = 201;
          res.end(JSON.stringify({ id: `job-${submittedJobs.length}`, status: 'queued', stage: null, progress: null }));
          return;
        }
        if (request.method === 'GET' && path.startsWith('/api/jobs/')) {
          res.end(JSON.stringify({ id: path.split('/').pop(), status: 'queued', stage: null, progress: null }));
          return;
        }
        if (path.startsWith('/api/vlog-opening/')) {
          res.end(JSON.stringify({ status: null, prompt: body?.prompt ?? null, receivedRole: body?.role ?? null }));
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

    const login = await fetch(`${base}/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ username: 'founder', password }),
    });
    cookie = login.headers.get('set-cookie')!.split(';')[0];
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
    delete process.env.ENGINE_BASE_URL;
  });

  beforeEach(() => {
    failPortrait = false;
    failSceneImage = false;
    createdCharacterPayloads = [];
    submittedJobs = [];
    savedStoryboards = [];
  });

  it('analyze-trends 在演示模式与模型模式下均返回 3 个提案并严格校验参数', async () => {
    expect((await req('/api/channels/analyze-trends', 'POST', { platforms: [] })).status).toBe(400);
    expect((await req('/api/channels/analyze-trends', 'POST', { platforms: ['weibo'] })).status).toBe(400);
    expect((await req('/api/channels/analyze-trends', 'POST', { platforms: ['tiktok'], preferredSubject: 'robot' })).status).toBe(400);

    const demoZh = await req('/api/channels/analyze-trends', 'POST', {
      trendInput: '治愈系猫咪',
      platforms: ['douyin', 'tiktok'],
      language: 'zh',
      preferredSubject: 'any',
    });
    expect(demoZh.status).toBe(200);
    const demoBody = await demoZh.json() as { source: string; proposals: ChannelProposal[] };
    expect(demoBody.source).toBe('demo');
    expect(demoBody.proposals).toHaveLength(3);
    expect(demoBody.proposals.some((p) => p.subjectType === 'animal')).toBe(true);

    const demoEnAnimal = await req('/api/channels/analyze-trends', 'POST', {
      trendInput: '',
      platforms: ['tiktok', 'instagram'],
      language: 'en',
      preferredSubject: 'animal',
    });
    expect(demoEnAnimal.status).toBe(200);
    const enBody = await demoEnAnimal.json() as { proposals: ChannelProposal[] };
    expect(enBody.proposals.every((p) => p.subjectType === 'animal' && p.language === 'en')).toBe(true);

    const llm = app.get(LlmService);
    const proposals = demoChannelProposals('cat', ['tiktok'], 'en', 'any');
    const spy = jest.spyOn(llm, 'streamVlog').mockImplementationOnce(async function* () {
      yield JSON.stringify({ proposals });
    });
    try {
      const modelRes = await req('/api/channels/analyze-trends', 'POST', {
        trendInput: 'cat morning',
        platforms: ['tiktok'],
        language: 'en',
        preferredSubject: 'any',
      });
      expect(modelRes.status).toBe(200);
      expect(((await modelRes.json()) as { source: string }).source).toBe('model');
    } finally {
      spy.mockRestore();
    }

    const errSpy = jest.spyOn(llm, 'streamVlog').mockImplementationOnce(() => {
      throw new UpstreamError(503);
    });
    try {
      expect((await req('/api/channels/analyze-trends', 'POST', { platforms: ['douyin'] })).status).toBe(502);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('bootstrap 可一键创建非人主体频道、定妆照、场景、初始记忆与首期草稿并批量渲染', async () => {
    const proposal = demoChannelProposals('橘猫日记', ['douyin', 'tiktok'], 'zh', 'animal')[0];
    const invalid = await req('/api/channels/bootstrap', 'POST', {
      proposal: { ...proposal, cadenceDays: 99 },
    });
    expect(invalid.status).toBe(400);

    const badScene = await req('/api/channels/bootstrap', 'POST', {
      proposal: { ...proposal, scene: { name: '只有名字', description: '' } },
    });
    expect(badScene.status).toBe(400);

    const res = await req('/api/channels/bootstrap', 'POST', {
      proposal,
      generatePortrait: true,
      generateSceneImage: true,
      generateFirstEpisode: true,
    });
    expect(res.status).toBe(201);
    const created = await res.json() as {
      jobs: unknown;
      warnings: string[];
      project: { id: string; channel: Record<string, unknown> };
      episode: Episode & { publishMeta: { caption: string } };
    };
    expect(createdCharacterPayloads[0]).toMatchObject({ name: proposal.character.name, subject_type: 'animal' });
    expect(created.jobs).toEqual({
      portrait: { id: 'job-portrait-1', status: 'queued' },
      scene: { id: 'job-scene-1', status: 'queued' },
    });
    expect(created.warnings).toEqual([]);
    expect(created.project.channel).toMatchObject({
      niche: proposal.niche,
      platforms: ['douyin', 'tiktok'],
      language: 'zh',
      cadenceDays: 2,
      status: 'incubating',
    });
    expect(created.episode.publishMeta.caption).toBe(proposal.firstEpisode.caption);
    expect(created.episode.beats.some((b: { type: string }) => b.type === 'third_person' || b.type === 'closeup')).toBe(true);

    const detail = await (await req(`/api/vlogs/${created.project.id}`)).json() as { diary: Diary };
    expect(detail.diary.entries.filter((e: { kind: string }) => e.kind === 'setting')).toHaveLength(3);

    // Updating channel metadata validates inputs and persists changes.
    expect((await req(`/api/vlogs/${created.project.id}/channel`, 'PUT', {
      ...created.project.channel,
      status: 'bad-status',
    })).status).toBe(400);
    const updatedChannel = await req(`/api/vlogs/${created.project.id}/channel`, 'PUT', {
      ...created.project.channel,
      status: 'active',
      cadenceDays: 1,
      platforms: ['douyin', 'instagram'],
    });
    expect(updatedChannel.status).toBe(200);
    expect(((await updatedChannel.json()) as { channel: Record<string, unknown> }).channel).toMatchObject({ status: 'active', cadenceDays: 1 });

    // Opening frame should attach character role for closeup/third_person first beat.
    const opening = await (await req(`/api/vlogs/${created.project.id}/episodes/${created.episode.id}/opening`, 'POST', {
      prompt: 'Sunlit cat portrait',
      generate: false,
    })).json() as { receivedRole: string };
    expect(opening.receivedRole).toBe(charId);

    // Batch render-all submits all beats at once and writes animal subject_type into storyboard.
    const renderAll = await req(`/api/vlogs/${created.project.id}/episodes/${created.episode.id}/render-all`, 'POST', {
      revision: created.episode.revision,
    });
    expect(renderAll.status).toBe(201);
    const renderAllBody = await renderAll.json() as { jobs: unknown[] };
    expect(renderAllBody.jobs).toHaveLength(created.episode.beats.length);
    expect(submittedJobs).toHaveLength(created.episode.beats.length);
    expect(savedStoryboards[0]).toMatchObject({
      defaults: { language: 'zh' },
      characters: { host: { subject_type: 'animal' } },
    });

    // render-all rejects stale revision.
    expect((await req(`/api/vlogs/${created.project.id}/episodes/${created.episode.id}/render-all`, 'POST', {
      revision: 99,
    })).status).toBe(409);

    // seedDiarySettings deduplicates and ignores empty entries.
    const repeatBootstrap = await req('/api/channels/bootstrap', 'POST', {
      proposal: { ...proposal, scene: undefined, character: { ...proposal.character, initialSettings: [] } },
      generatePortrait: false,
      generateFirstEpisode: false,
    });
    expect(repeatBootstrap.status).toBe(201);
    const repeatBody = await repeatBootstrap.json() as { episode: null; scene: null };
    expect(repeatBody.episode).toBeNull();
    expect(repeatBody.scene).toBeNull();
  });

  it('bootstrap 在定妆照与场景图任务失败时降级记录警告，并支持模型生成首期', async () => {
    failPortrait = true;
    failSceneImage = true;
    const proposal = demoChannelProposals('Blue Mug', ['instagram'], 'en', 'object')[0];
    const llm = app.get(LlmService);
    const spy = jest.spyOn(llm, 'streamVlog').mockImplementationOnce(async function* () {
      yield JSON.stringify({
        topic: proposal.firstEpisode.title,
        event: 'Steamed gently beside keyboard.',
        publishMeta: { caption: 'Model caption', hashtags: ['muglife'], coverPrompt: 'Mug on desk' },
        beats: Array.from({ length: 6 }, (_, i) => ({
          type: i % 2 === 0 ? 'third_person' : 'closeup',
          seconds: 5,
          scene: 'Desk by window',
          detail: 'Matte blue mug',
          action: 'Steam rises softly',
          line: i === 0 ? 'Good morning.' : '',
          sound: 'Room tone',
          continuity: '',
        })),
      });
    });

    try {
      const res = await req('/api/channels/bootstrap', 'POST', {
        proposal: { ...proposal, firstEpisode: { ...proposal.firstEpisode, caption: '', hashtags: [] } },
        generatePortrait: true,
        generateSceneImage: true,
        generateFirstEpisode: true,
      });
      expect(res.status).toBe(201);
      const body = await res.json() as {
        jobs: unknown;
        warnings: string[];
        episode: Episode;
      };
      expect(body.jobs).toEqual({ portrait: null, scene: null });
      expect(body.warnings).toHaveLength(2);
      expect(body.episode.source).toBe('model');
      expect(body.episode.publishMeta).toEqual({
        caption: 'Model caption',
        hashtags: ['muglife'],
        coverPrompt: 'Mug on desk',
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('vlog-prompt 工具覆盖人物/动物/物件提示词、校验与演示分支', () => {
    const emptyDiary: Diary = { version: 0, entries: [] };
    expect(demoDraft('', emptyDiary, 'object', 'zh').beats).toHaveLength(3);
    expect(demoDraft('', emptyDiary, 'object', 'en').beats).toHaveLength(3);
    expect(demoDraft('', emptyDiary, 'human', 'en').beats).toHaveLength(3);
    expect(demoDraft('', emptyDiary, 'animal', 'zh', 'single').beats).toHaveLength(1);
    expect(demoDraft('', emptyDiary, 'human', 'zh', 'standard').beats).toHaveLength(5);

    expect(segmentModeOf(undefined)).toBe('auto');
    expect(segmentModeOf('single')).toBe('single');
    expect(() => segmentModeOf('invalid')).toThrow();
    expect(beatTransitionOf('continue')).toBe('continue');
    expect(() => beatTransitionOf('jump', 'cut', true)).toThrow();
    expect(beatTransitionOf('jump', 'cut', false)).toBe('cut');

    expect(buildEpisodeSystemPrompt('human', undefined, 'auto', 10)).toContain('1–3 段');
    expect(buildEpisodeSystemPrompt('human', undefined, 'single', 10)).toContain('单段一镜');
    expect(buildEpisodeSystemPrompt('human', undefined, 'standard', 5)).toContain('3–5 段');

    // 模型输出不再强制凑满 30 秒，支持 1–3 段灵活时长，且第 1 段固定 cut
    const modelBeats = beats([
      { type: 'selfie', seconds: 5, transition: 'continue', scene: '窗边', action: '微笑看镜头' },
      { type: 'closeup', seconds: 6, transition: 'continue', scene: '窗边桌面', action: '咖啡热气升起' },
    ], { model: true, segmentMode: 'auto', maxClipSec: 10 });
    expect(modelBeats).toHaveLength(2);
    expect(modelBeats[0].transition).toBe('cut');
    expect(modelBeats[1].transition).toBe('continue');
    expect(() => beats([
      { type: 'selfie', seconds: 8, scene: '窗边', action: '微笑' },
    ], { model: true, segmentMode: 'auto', maxClipSec: 5 })).toThrow();
    expect(() => beats([
      { type: 'selfie', seconds: 4, scene: '窗边', action: '微笑' },
      { type: 'pov', seconds: 4, scene: '桌面', action: '拿杯子' },
    ], { model: true, segmentMode: 'single', maxClipSec: 10 })).toThrow();

    expect(beatShotPrompt({
      type: 'pov', seconds: 5, scene: 'floor', detail: '', action: 'walk', line: '', sound: '', continuity: '',
    }, 'animal')).toContain('low-angle animal eye-level POV');
    expect(beatShotPrompt({
      type: 'third_person', seconds: 5, scene: 'desk', detail: '', action: 'stand', line: '', sound: '', continuity: '',
    }, 'human')).toContain('third-person shot following {host}');
    expect(beatShotPrompt({
      type: 'closeup', seconds: 5, scene: 'desk', detail: '', action: 'steam', line: '', sound: '', continuity: '',
    }, 'object')).toContain('macro close-up shot');

    expect(validatePublishMeta(null)).toBeUndefined();
    expect(validatePublishMeta({ caption: '', hashtags: [] })).toBeUndefined();
    expect(validatePublishMeta({ caption: 'hi', hashtags: ['#cat', 'vlog'], coverPrompt: 'cp' })).toEqual({
      caption: 'hi', hashtags: ['cat', 'vlog'], coverPrompt: 'cp',
    });

    const ep: Episode = {
      id: 'e1',
      topic: 't',
      createdAt: '',
      revision: 0,
      event: '',
      source: 'demo',
      beats: demoDraft('', emptyDiary, 'animal', 'en').beats,
      snapshot: {
        character: { id: charId, name: 'Milo', look: 'orange cat', voice: 'Dylan', emotion: '', subject_type: 'animal', portrait: null },
        diary: emptyDiary,
      },
    };
    const board = renderStoryboard(ep, scope, 'en');
    expect(board.defaults.language).toBe('en');
    expect(board.characters.host.subject_type).toBe('animal');
    expect(board.shots[0]).toMatchObject({ transition: 'cut' });

    const continueEp: Episode = {
      ...ep,
      beats: demoDraft('', emptyDiary, 'object', 'en', 'auto').beats,
    };
    const contBoard = renderStoryboard(continueEp, scope, 'en');
    expect(contBoard.shots[1].transition).toBe('continue');
    expect(contBoard.shots[1].motion).toContain('Continue seamlessly from the previous shot ending frame');

    expect(() => parseChannelProposals([], ['douyin'], 'zh', 'any')).toThrow();
    const mismatched = demoChannelProposals('', ['douyin'], 'zh', 'human');
    expect(() => parseChannelProposals(mismatched, ['douyin'], 'zh', 'animal')).toThrow();
    expect(app.get(StudioEngineAdapter)).toBeDefined();
  });
});
