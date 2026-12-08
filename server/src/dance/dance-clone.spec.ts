import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppModule } from '../app.module';
import { configureApp } from '../app.setup';
import { ModelSettings } from '../llm/model-settings';

describe('单轨动作复刻（Dance Clone）与 fal Motion Control', () => {
  let engine: Server;
  let app: NestExpressApplication;
  let base: string;
  let dir: string;
  const savedEnv: Record<string, string | undefined> = {};
  const charId = 'a'.repeat(32);
  const sceneId = 'b'.repeat(32);
  const fakePng = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const fakeMp4 = Buffer.from('00000018667479706d703432', 'hex');

  const uploadedRefs: string[] = [];
  const uploadedFrames: string[] = [];
  const submittedEngineCalls: Array<{ path: string; body: unknown; grant?: string }> = [];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'studio-dance-'));
    for (const key of ['STUDIO_MANAGED', 'DANCE_DATA_DIR', 'MODEL_DATA_DIR', 'ENGINE_BASE_URL', 'RATE_LIMIT_PER_MINUTE']) {
      savedEnv[key] = process.env[key];
    }
    delete process.env.STUDIO_MANAGED;
    process.env.DANCE_DATA_DIR = join(dir, 'dance');
    process.env.MODEL_DATA_DIR = join(dir, 'models');
    process.env.RATE_LIMIT_PER_MINUTE = '200';

    engine = createServer((request, res) => {
      const path = request.url?.split('?')[0] ?? '';
      const chunks: Buffer[] = [];
      request.on('data', (c: Buffer) => chunks.push(c));
      request.on('end', () => {
        const raw = Buffer.concat(chunks);
        res.setHeader('Content-Type', 'application/json');

        if (request.method === 'GET' && /^\/api\/characters\/[^/]+$/.test(path)) {
          res.end(JSON.stringify([{ id: charId, name: '姜玲', look: 'Black wavy hair', voice: 'Serena', emotion: '', portrait: null }]));
          return;
        }
        if (request.method === 'GET' && /^\/api\/assets\/[^/]+\/scenes$/.test(path)) {
          res.end(JSON.stringify([{ id: sceneId, name: '极简灰墙练舞角', description: 'Warm gray wall' }]));
          return;
        }
        if (request.method === 'GET' && path === '/api/dance-outfits') {
          res.end(JSON.stringify({
            categories: [{ name: '春', count: 1 }],
            total: 1,
            offset: 0,
            limit: 36,
            items: [{ id: '春/SPR-001.png', category: '春', name: 'SPR-001' }],
          }));
          return;
        }
        if (request.method === 'GET' && path === '/api/dance-outfits/image') {
          res.setHeader('Content-Type', 'image/jpeg');
          res.end(fakePng);
          return;
        }
        if (request.method === 'PUT' && /^\/api\/dance\/local\/[^/]+\/reference$/.test(path)) {
          uploadedRefs.push(path);
          res.end(JSON.stringify({
            durationSec: 12.5,
            width: 720,
            height: 1280,
            fps: 30,
            hasAudio: true,
            warnings: ['检测到参考视频包含较暗剪影或明暗闪切，Kling 动作驱动可能会自动截断暗段，建议优先使用全程亮灯一镜到底的跳舞视频。'],
          }));
          return;
        }
        if (request.method === 'PUT' && /^\/api\/dance\/local\/[^/]+\/frame\/a$/.test(path)) {
          uploadedFrames.push(path);
          res.end(JSON.stringify({ saved: true, track: 'a' }));
          return;
        }
        if (request.method === 'POST' && /^\/api\/dance\/[^/]+\/[^/]+\/frame\/a\/brief$/.test(path)) {
          const payload = JSON.parse(raw.toString('utf8')) as {
            useReferenceFirst?: boolean;
            usePortrait?: boolean;
            useScene?: boolean;
            outfitId?: string;
            prompt?: string;
          };
          const refs: Array<{ key: string; index: number; label: string; purpose: string; localPath: string }> = [];
          const pushRef = (key: string, label: string, purpose: string, localPath: string) => {
            refs.push({ key, index: refs.length + 1, label, purpose, localPath });
          };
          if (payload.useReferenceFirst) {
            pushRef('reference_first', '参考视频首帧', '对齐景别、机位与起始动作姿态', '/abs/dance/reference_first.png');
          }
          if (payload.usePortrait) {
            pushRef('portrait', '角色定妆照（姜玲）', '锁定五官、骨相与发型身份', `/abs/characters/${charId}/portrait.png`);
          }
          if (payload.outfitId) {
            pushRef('outfit', `穿搭服装图（${payload.outfitId}）`, '让角色穿上该服装', `/abs/outfits/${payload.outfitId}`);
          }
          if (payload.useScene) {
            pushRef('scene', '常驻场景图（极简灰墙练舞角）', '融入场景环境与光照', `/abs/scenes/${sceneId}/image.png`);
          }
          res.end(JSON.stringify({
            track: 'a',
            prompt: `synthesized prompt ${payload.prompt ?? ''}`.trim(),
            targetPath: '/abs/dance/frame_a.png',
            references: refs,
          }));
          return;
        }
        if (request.method === 'POST' && /^\/api\/dance\/local\/[^/]+\/(frame\/a\/generate|motion\/a|compose)$/.test(path)) {
          submittedEngineCalls.push({
            path,
            body: JSON.parse(raw.toString('utf8')),
            grant: request.headers['x-studio-video-grant'] as string | undefined,
          });
          res.statusCode = 201;
          res.end(JSON.stringify({ id: `job-${submittedEngineCalls.length}`, status: 'queued', stage: null, progress: null }));
          return;
        }
        if (request.method === 'GET' && path.startsWith('/api/jobs/')) {
          res.end(JSON.stringify({ id: path.split('/').pop(), status: 'succeeded', stage: '完成', progress: [1, 1] }));
          return;
        }
        if (request.method === 'GET' && /^\/api\/dance\/local\/[^/]+\/media\/(?:final|track_a)\.mp4$/.test(path)) {
          res.setHeader('Content-Type', 'video/mp4');
          res.end(fakeMp4);
          return;
        }
        if (request.method === 'GET' && /^\/api\/dance\/local\/[^/]+\/media\/reference_audio\.m4a$/.test(path)) {
          res.setHeader('Content-Type', 'audio/mp4');
          res.end('reference audio fixture');
          return;
        }
        if (request.method === 'DELETE' && /^\/api\/dance\/[^/]+\/[^/]+$/.test(path)) {
          res.end(JSON.stringify({ deleted: true }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'not found' }));
      });
    });

    await new Promise<void>((resolve) => engine.listen(0, '127.0.0.1', resolve));
    const addr = engine.address() as { port: number };
    process.env.ENGINE_BASE_URL = `http://127.0.0.1:${addr.port}`;

    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication<NestExpressApplication>({ logger: false });
    configureApp(app);
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
  });

  afterAll(async () => {
    await app.close();
    await new Promise<void>((resolve) => engine.close(() => resolve()));
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(dir, { recursive: true, force: true });
  });

  it('falGrant 支持优先匹配指定服务商并回退至已保存的 fal 视频配置', () => {
    const models = app.get(ModelSettings);
    expect(models.falGrant('local')).toBeUndefined();
    const h3Id = models.add('local', { provider: 'h3Turbo', apiKey: 'fal-h3-key' }).profiles.at(-1)!.id;
    models.select('local', 'video', h3Id);
    const klingId = models.add('local', { provider: 'kling', apiKey: 'fal-kling-key' }).profiles.at(-1)!.id;
    try {
      const preferred = models.falGrant('local', 'kling');
      expect(preferred).toBeTruthy();
      expect(models.resolveGrant(preferred!, 'video').provider).toBe('kling');
      const activeFallback = models.falGrant('local');
      expect(models.resolveGrant(activeFallback!, 'video').provider).toBe('h3Turbo');
    } finally {
      models.remove('local', klingId);
      models.remove('local', h3Id);
    }
  });

  it('POST /internal/model-media/motion-control 透出 403 失败阶段与余额提示', async () => {
    const models = app.get(ModelSettings);
    const falId = models.add('local', { provider: 'kling', apiKey: 'test-locked-key' }).profiles.at(-1)!.id;
    const grant = models.falGrant('local', 'kling')!;
    const http = global.fetch;
    const mockFetch = jest.spyOn(global, 'fetch').mockImplementation((url, init) => {
      if (String(url) === 'https://rest.alpha.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3') {
        return Promise.resolve(new Response(JSON.stringify({ detail: 'User is locked. Reason: Exhausted balance.' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        }));
      }
      if (String(url).startsWith('https://')) throw new Error(`unexpected upstream ${url}`);
      return http(url, init);
    });

    try {
      const res = await fetch(`${base}/internal/model-media/motion-control`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-studio-grant': grant },
        body: JSON.stringify({
          image: fakePng.toString('base64'),
          video: fakeMp4.toString('base64'),
          model: 'fal-ai/kling-video/v2.6/pro/motion-control',
        }),
      });
      expect(res.status).toBe(502);
      const data = await res.json() as { message: string };
      expect(data.message).toContain('[初始化素材上传]');
      expect(data.message).toContain('HTTP 403');
      expect(data.message).toContain('Exhausted balance');
      expect(data.message).toContain('余额不足');
    } finally {
      mockFetch.mockRestore();
      models.remove('local', falId);
    }
  });

  it('POST /internal/model-media/motion-control 上传首帧与视频至 fal 并轮询下载 MP4', async () => {
    const models = app.get(ModelSettings);
    const falId = models.add('local', { provider: 'kling', apiKey: 'test-fal-motion-key' }).profiles.at(-1)!.id;
    const grant = models.falGrant('local', 'kling')!;
    const http = global.fetch;
    const mockFetch = jest.spyOn(global, 'fetch').mockImplementation((url, init) => {
      const target = String(url);
      if (target === 'https://rest.alpha.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3') {
        const body = JSON.parse(String(init?.body)) as { file_name: string };
        const key = body.file_name === 'character.png' ? 'img' : 'vid';
        return Promise.resolve(Response.json({
          upload_url: `https://upload.fal.media/${key}`,
          file_url: `https://v3.fal.media/files/${key}`,
        }));
      }
      if (target === 'https://upload.fal.media/img' || target === 'https://upload.fal.media/vid') {
        expect(init?.method).toBe('PUT');
        return Promise.resolve(new Response('', { status: 200 }));
      }
      if (target === 'https://queue.fal.run/fal-ai/kling-video/v2.6/pro/motion-control') {
        expect(new Headers(init?.headers).get('authorization')).toBe('Key test-fal-motion-key');
        expect(JSON.parse(String(init?.body))).toMatchObject({
          image_url: 'https://v3.fal.media/files/img',
          video_url: 'https://v3.fal.media/files/vid',
          character_orientation: 'video',
          keep_original_sound: false,
        });
        return Promise.resolve(Response.json({ request_id: 'mc-req-1' }));
      }
      if (target === 'https://queue.fal.run/fal-ai/kling-video/requests/mc-req-1/status') {
        return Promise.resolve(Response.json({ status: 'COMPLETED' }));
      }
      if (target === 'https://queue.fal.run/fal-ai/kling-video/requests/mc-req-1') {
        return Promise.resolve(Response.json({ video: { url: 'https://v3b.fal.media/out-motion.mp4' } }));
      }
      if (target === 'https://v3b.fal.media/out-motion.mp4') {
        return Promise.resolve(new Response(new Uint8Array(fakeMp4)));
      }
      if (target.startsWith('https://')) throw new Error(`unexpected upstream ${target}`);
      return http(url, init);
    });

    try {
      const badModel = await fetch(`${base}/internal/model-media/motion-control`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-studio-grant': grant },
        body: JSON.stringify({
          image: fakePng.toString('base64'),
          video: fakeMp4.toString('base64'),
          model: 'bad/model',
        }),
      });
      expect(badModel.status).toBe(400);

      const res = await fetch(`${base}/internal/model-media/motion-control`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-studio-grant': grant },
        body: JSON.stringify({
          image: fakePng.toString('base64'),
          video: fakeMp4.toString('base64'),
          model: 'fal-ai/kling-video/v2.6/pro/motion-control',
          characterOrientation: 'video',
          keepOriginalSound: false,
          prompt: 'smooth dance',
        }),
      });
      expect(res.status).toBe(201);
      expect(Buffer.from(await res.arrayBuffer())).toEqual(fakeMp4);
    } finally {
      mockFetch.mockRestore();
      models.remove('local', falId);
    }
  });

  it('完整单轨动作复刻流程：建项、上传参考视频(含暗帧提醒)、首帧、动作驱动、合成与下载', async () => {
    const createRes = await fetch(`${base}/api/dance-clone`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '姜玲单轨复刻', characterId: charId, sceneId }),
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json() as { id: string };
    const id = created.id;

    const refRes = await fetch(`${base}/api/dance-clone/${id}/reference`, {
      method: 'PUT',
      headers: { 'content-type': 'video/mp4' },
      body: new Uint8Array(fakeMp4),
    });
    expect(refRes.status).toBe(200);
    const refProject = await refRes.json() as { reference?: { durationSec: number; warnings?: string[] } };
    expect(refProject.reference?.durationSec).toBe(12.5);
    expect(refProject.reference?.warnings?.length).toBe(1);
    expect(uploadedRefs.length).toBe(1);

    const upFrame = await fetch(`${base}/api/dance-clone/${id}/frame/a`, {
      method: 'PUT',
      headers: { 'content-type': 'image/png' },
      body: new Uint8Array(fakePng),
    });
    expect(upFrame.status).toBe(200);
    expect(uploadedFrames.length).toBe(1);

    const badTrack = await fetch(`${base}/api/dance-clone/${id}/frame/b/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'test' }),
    });
    expect(badTrack.status).toBe(400);

    const noFal = await fetch(`${base}/api/dance-clone/${id}/render/a`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(noFal.status).toBe(400);

    const models = app.get(ModelSettings);
    const falId = models.add('local', { provider: 'kling', apiKey: 'fal-dance-key' }).profiles.at(-1)!.id;
    try {
      const renderA = await fetch(`${base}/api/dance-clone/${id}/render/a`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ characterOrientation: 'video', motionPrompt: 'clean' }),
      });
      expect(renderA.status).toBe(201);
      expect(submittedEngineCalls.at(-1)?.grant).toBeTruthy();

      const compose = await fetch(`${base}/api/dance-clone/${id}/compose`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ coverTitle: '单轨舞蹈成片', keepAudio: 'none' }),
      });
      expect(compose.status).toBe(201);

      const detailRes = await fetch(`${base}/api/dance-clone/${id}`);
      expect(detailRes.status).toBe(200);
      const detail = await detailRes.json() as { jobStatuses: { compose?: { status: string } } };
      expect(detail.jobStatuses.compose?.status).toBe('succeeded');

      const mediaRes = await fetch(`${base}/api/dance-clone/${id}/media/final.mp4?download=1`);
      expect(mediaRes.status).toBe(200);
      expect(mediaRes.headers.get('content-disposition')).toContain('dance-clone.mp4');
      expect(Buffer.from(await mediaRes.arrayBuffer())).toEqual(fakeMp4);

      const delRes = await fetch(`${base}/api/dance-clone/${id}`, { method: 'DELETE' });
      expect(delRes.status).toBe(200);
    } finally {
      models.remove('local', falId);
    }
  });

  it('GET /api/dance-clone/outfits 与多图首帧生成参数持久化、/internal/model-media/image 多图 edits', async () => {
    const outfitsRes = await fetch(`${base}/api/dance-clone/outfits?category=${encodeURIComponent('春')}`);
    expect(outfitsRes.status).toBe(200);
    const outfits = await outfitsRes.json() as { total: number; items: Array<{ id: string }> };
    expect(outfits.total).toBe(1);
    expect(outfits.items[0].id).toBe('春/SPR-001.png');

    const imgRes = await fetch(`${base}/api/dance-clone/outfits/image?id=${encodeURIComponent('春/SPR-001.png')}&thumb=1`);
    expect(imgRes.status).toBe(200);
    expect(Buffer.from(await imgRes.arrayBuffer())).toEqual(fakePng);

    const createRes = await fetch(`${base}/api/dance-clone`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '多图首帧测试', characterId: charId, sceneId }),
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json() as { id: string };

    const emptyInvalid = await fetch(`${base}/api/dance-clone/${created.id}/frame/a/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        prompt: '',
        useReferenceFirst: false,
        usePortrait: false,
        useScene: false,
        outfitId: '',
      }),
    });
    expect(emptyInvalid.status).toBe(400);

    const genRes = await fetch(`${base}/api/dance-clone/${created.id}/frame/a/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        prompt: '',
        useReferenceFirst: true,
        usePortrait: true,
        useScene: true,
        outfitId: '春/SPR-001.png',
      }),
    });
    expect(genRes.status).toBe(201);
    const genData = await genRes.json() as {
      project: { frameOutfitId?: string; frameOptions?: Record<string, boolean> };
    };
    expect(genData.project.frameOutfitId).toBe('春/SPR-001.png');
    expect(genData.project.frameOptions).toEqual({
      useReferenceFirst: true,
      usePortrait: true,
      useScene: true,
      useOutfit: true,
    });
    expect(submittedEngineCalls.at(-1)?.body).toMatchObject({
      useReferenceFirst: true,
      usePortrait: true,
      useScene: true,
      outfitId: '春/SPR-001.png',
    });

    const models = app.get(ModelSettings);
    const imgModelId = models.add('local', { provider: 'gptImage', apiKey: 'test-img-key' }).profiles.at(-1)!.id;
    const grant = models.grant('local', 'image') ?? (() => {
      models.select('local', 'image', imgModelId);
      return models.grant('local', 'image')!;
    })();
    const http = global.fetch;
    const mockFetch = jest.spyOn(global, 'fetch').mockImplementation((url, init) => {
      if (String(url) === 'https://api.openai.com/v1/images/edits') {
        const form = init?.body as FormData;
        expect(form.getAll('image[]').length).toBe(3);
        return Promise.resolve(Response.json({ data: [{ b64_json: fakePng.toString('base64') }] }));
      }
      if (String(url).startsWith('https://')) throw new Error(`unexpected upstream ${url}`);
      return http(url, init);
    });
    try {
      const multiRes = await fetch(`${base}/internal/model-media/image`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-studio-grant': grant },
        body: JSON.stringify({
          prompt: 'compose frame',
          images: [fakePng.toString('base64'), fakePng.toString('base64'), fakePng.toString('base64')],
        }),
      });
      expect(multiRes.status).toBe(201);
      expect(Buffer.from(await multiRes.arrayBuffer())).toEqual(fakePng);
    } finally {
      mockFetch.mockRestore();
      models.remove('local', imgModelId);
      await fetch(`${base}/api/dance-clone/${created.id}`, { method: 'DELETE' });
    }
  });

  it('媒体读取接口允许高频 Range/轮询请求而不误触发 429', async () => {
    const createRes = await fetch(`${base}/api/dance-clone`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '媒体限流验证', characterId: charId }),
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json() as { id: string };

    try {
      for (let batch = 0; batch < 13; batch += 1) {
        const responses = await Promise.all(
          Array.from({ length: 10 }, () => fetch(`${base}/api/dance-clone/${created.id}/media/final.mp4`)),
        );
        for (const res of responses) {
          expect(res.status).toBe(200);
          await res.arrayBuffer();
        }
      }
    } finally {
      await fetch(`${base}/api/dance-clone/${created.id}`, { method: 'DELETE' });
    }
  });

  it('ModelSettings 锁定 fal 图片模型名且 falGrant 不受 fal 图片配置影响', () => {
    const models = app.get(ModelSettings);
    const seedreamId = models.add('local', {
      provider: 'seedream',
      model: 'custom/override-ignored',
      apiKey: 'fal-img-only-key',
    }).profiles.at(-1)!.id;
    try {
      const view = models.view('local');
      expect(view.providers.find((p) => p.id === 'seedream')?.fixed).toBe(true);
      expect(view.providers.find((p) => p.id === 'klingImage')?.fixed).toBe(true);
      expect(view.providers.find((p) => p.id === 'nanoBanana')?.fixed).toBe(true);
      expect(view.profiles.find((p) => p.id === seedreamId)?.model).toBe('fal-ai/bytedance/seedream/v4.5/edit');
      expect(models.falGrant('local')).toBeUndefined();
    } finally {
      models.remove('local', seedreamId);
    }
  });

  it('fal 图片代理支持 Seedream 4.5 / Kling Image O1 / Nano Banana 2 的多图编辑与纯文生图', async () => {
    const models = app.get(ModelSettings);
    const http = global.fetch;
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

    const runCase = async (opts: {
      provider: 'seedream' | 'klingImage' | 'nanoBanana';
      withRefs: boolean;
      expectedEndpoint: string;
      expectedRequestCheck: (body: Record<string, unknown>) => void;
      statusUrl: string;
      responseUrl: string;
      cdnBytes: Buffer;
      expectedMime: string;
      prompt?: string;
    }) => {
      const profileId = models.add('local', { provider: opts.provider, apiKey: 'test-fal-img-key' }).profiles.at(-1)!.id;
      models.select('local', 'image', profileId);
      const grant = models.grant('local', 'image')!;
      const mockFetch = jest.spyOn(global, 'fetch').mockImplementation((url, init) => {
        const target = String(url);
        if (target === 'https://rest.alpha.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3') {
          const parsed = JSON.parse(String(init?.body)) as { file_name: string };
          return Promise.resolve(Response.json({
            upload_url: `https://upload.fal.media/${parsed.file_name}`,
            file_url: `https://v3.fal.media/files/${parsed.file_name}`,
          }));
        }
        if (target.startsWith('https://upload.fal.media/')) {
          return Promise.resolve(new Response('', { status: 200 }));
        }
        if (target === `https://queue.fal.run/${opts.expectedEndpoint}`) {
          expect(new Headers(init?.headers).get('authorization')).toBe('Key test-fal-img-key');
          opts.expectedRequestCheck(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return Promise.resolve(Response.json({
            request_id: 'img-req-1',
            status_url: opts.statusUrl,
            response_url: opts.responseUrl,
          }));
        }
        if (target === opts.statusUrl) {
          return Promise.resolve(Response.json({ status: 'COMPLETED' }));
        }
        if (target === opts.responseUrl) {
          return Promise.resolve(Response.json({ images: [{ url: 'https://v3b.fal.media/out-img.bin' }] }));
        }
        if (target === 'https://v3b.fal.media/out-img.bin') {
          expect(new Headers(init?.headers).has('authorization')).toBe(false);
          return Promise.resolve(new Response(new Uint8Array(opts.cdnBytes)));
        }
        if (target.startsWith('https://')) throw new Error(`unexpected upstream ${target}`);
        return http(url, init);
      });

      try {
        const res = await fetch(`${base}/internal/model-media/image`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-studio-grant': grant },
          body: JSON.stringify({
            prompt: opts.prompt ?? 'Image 1 is pose. Image 2 is portrait.',
            ...(opts.withRefs ? { images: [fakePng.toString('base64'), fakePng.toString('base64')] } : {}),
          }),
        });
        expect(res.status).toBe(201);
        expect(res.headers.get('content-type')).toContain(opts.expectedMime);
        expect(Buffer.from(await res.arrayBuffer())).toEqual(opts.cdnBytes);
      } finally {
        mockFetch.mockRestore();
        models.remove('local', profileId);
      }
    };

    await runCase({
      provider: 'seedream',
      withRefs: true,
      expectedEndpoint: 'fal-ai/bytedance/seedream/v4.5/edit',
      expectedRequestCheck: (body) => {
        expect(body.image_urls).toEqual(['https://v3.fal.media/files/ref_1.png', 'https://v3.fal.media/files/ref_2.png']);
        expect(body.image_size).toBe('portrait_16_9');
      },
      statusUrl: 'https://queue.fal.run/fal-ai/bytedance/requests/img-req-1/status',
      responseUrl: 'https://queue.fal.run/fal-ai/bytedance/requests/img-req-1',
      cdnBytes: fakeJpeg,
      expectedMime: 'image/jpeg',
    });

    await runCase({
      provider: 'seedream',
      withRefs: false,
      expectedEndpoint: 'fal-ai/bytedance/seedream/v4.5/text-to-image',
      expectedRequestCheck: (body) => {
        expect(body.image_urls).toBeUndefined();
        expect(body.image_size).toBe('portrait_16_9');
      },
      statusUrl: 'https://queue.fal.run/fal-ai/bytedance/requests/img-req-1/status',
      responseUrl: 'https://queue.fal.run/fal-ai/bytedance/requests/img-req-1',
      cdnBytes: fakePng,
      expectedMime: 'image/png',
      prompt: '练舞室少女定妆照',
    });

    await runCase({
      provider: 'klingImage',
      withRefs: true,
      expectedEndpoint: 'fal-ai/kling-image/o1',
      expectedRequestCheck: (body) => {
        expect(body.prompt).toBe('@Image1 is pose. @Image2 is portrait.');
        expect(body.image_urls).toEqual(['https://v3.fal.media/files/ref_1.png', 'https://v3.fal.media/files/ref_2.png']);
        expect(body.aspect_ratio).toBe('9:16');
        expect(body.resolution).toBe('1K');
        expect(body.output_format).toBe('png');
      },
      statusUrl: 'https://queue.fal.run/fal-ai/kling-image/requests/img-req-1/status',
      responseUrl: 'https://queue.fal.run/fal-ai/kling-image/requests/img-req-1',
      cdnBytes: fakePng,
      expectedMime: 'image/png',
    });

    await runCase({
      provider: 'klingImage',
      withRefs: true,
      expectedEndpoint: 'fal-ai/kling-image/o1',
      expectedRequestCheck: (body) => {
        expect(body.prompt).toBe('Based on @Image1, @Image2: 保持角色站在室内练舞角');
      },
      statusUrl: 'https://queue.fal.run/fal-ai/kling-image/requests/img-req-1/status',
      responseUrl: 'https://queue.fal.run/fal-ai/kling-image/requests/img-req-1',
      cdnBytes: fakePng,
      expectedMime: 'image/png',
      prompt: '保持角色站在室内练舞角',
    });

    await runCase({
      provider: 'klingImage',
      withRefs: false,
      expectedEndpoint: 'fal-ai/kling-image/v3/text-to-image',
      expectedRequestCheck: (body) => {
        expect(body.image_urls).toBeUndefined();
        expect(body.aspect_ratio).toBe('9:16');
        expect(body.output_format).toBe('png');
      },
      statusUrl: 'https://queue.fal.run/fal-ai/kling-image/requests/img-req-1/status',
      responseUrl: 'https://queue.fal.run/fal-ai/kling-image/requests/img-req-1',
      cdnBytes: fakePng,
      expectedMime: 'image/png',
      prompt: '练舞室空镜',
    });

    await runCase({
      provider: 'nanoBanana',
      withRefs: true,
      expectedEndpoint: 'fal-ai/nano-banana-2/edit',
      expectedRequestCheck: (body) => {
        expect(body.image_urls).toEqual(['https://v3.fal.media/files/ref_1.png', 'https://v3.fal.media/files/ref_2.png']);
        expect(body.aspect_ratio).toBe('9:16');
        expect(body.resolution).toBe('1K');
        expect(body.output_format).toBe('png');
      },
      statusUrl: 'https://queue.fal.run/fal-ai/nano-banana-2/requests/img-req-1/status',
      responseUrl: 'https://queue.fal.run/fal-ai/nano-banana-2/requests/img-req-1',
      cdnBytes: fakePng,
      expectedMime: 'image/png',
    });

    await runCase({
      provider: 'nanoBanana',
      withRefs: false,
      expectedEndpoint: 'fal-ai/nano-banana-2',
      expectedRequestCheck: (body) => {
        expect(body.image_urls).toBeUndefined();
        expect(body.aspect_ratio).toBe('9:16');
        expect(body.resolution).toBe('1K');
        expect(body.output_format).toBe('png');
      },
      statusUrl: 'https://queue.fal.run/fal-ai/nano-banana-2/requests/img-req-1/status',
      responseUrl: 'https://queue.fal.run/fal-ai/nano-banana-2/requests/img-req-1',
      cdnBytes: fakePng,
      expectedMime: 'image/png',
      prompt: '纯文生图定妆照',
    });
  });

  it('GET /api/dance-clone/:id/frame-brief 返回外部 Agent 所需参考图清单与回传指令（托管模式隐藏宿主机路径）', async () => {
    const createRes = await fetch(`${base}/api/dance-clone`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Agent交接测试', characterId: charId, sceneId }),
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json() as { id: string };

    try {
      const updateRes = await fetch(`${base}/api/dance-clone/${created.id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          framePromptA: 'natural soft rim light',
          frameOutfitId: '春/SPR-001.png',
          frameOptions: {
            useReferenceFirst: true,
            usePortrait: true,
            useScene: true,
            useOutfit: true,
          },
        }),
      });
      expect(updateRes.status).toBe(200);

      const briefRes = await fetch(`${base}/api/dance-clone/${created.id}/frame-brief`);
      expect(briefRes.status).toBe(200);
      const brief = await briefRes.json() as {
        projectId: string;
        targetPath?: string;
        prompt: string;
        references: Array<{ key: string; index: number; localPath?: string; downloadUrl: string }>;
        upload: { method: string; url: string; requiresBearerAuth: boolean };
        agentPrompt: string;
      };
      expect(brief.projectId).toBe(created.id);
      expect(brief.targetPath).toBe('/abs/dance/frame_a.png');
      expect(brief.references.map((r) => r.key)).toEqual(['reference_first', 'portrait', 'outfit', 'scene']);
      expect(brief.references[0].localPath).toBe('/abs/dance/reference_first.png');
      expect(brief.references[0].downloadUrl).toContain(`/api/dance-clone/${created.id}/media/reference_first.png`);
      expect(brief.references[2].downloadUrl).toContain('/api/dance-clone/outfits/image?id=');
      expect(brief.upload.method).toBe('PUT');
      expect(brief.upload.url).toContain(`/api/dance-clone/${created.id}/frame/a`);
      expect(brief.upload.requiresBearerAuth).toBe(false);
      expect(brief.agentPrompt).toContain('/abs/dance/reference_first.png');
      expect(brief.agentPrompt).toContain(`curl -fS -X PUT "${brief.upload.url}"`);
    } finally {
      await fetch(`${base}/api/dance-clone/${created.id}`, { method: 'DELETE' });
    }

    // 托管模式下：使用 Bearer Token 鉴权并隐藏 localPath / targetPath
    process.env.STUDIO_MANAGED = '1';
    process.env.STUDIO_API_TOKEN = 'agent-handoff-token';
    process.env.STUDIO_API_USER = 'agent-user';
    const authHeaders = { authorization: 'Bearer agent-handoff-token' };
    try {
      const mCreate = await fetch(`${base}/api/dance-clone`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ title: '托管交接测试', characterId: charId }),
      });
      expect(mCreate.status).toBe(201);
      const mProject = await mCreate.json() as { id: string };
      try {
        const mBriefRes = await fetch(`${base}/api/dance-clone/${mProject.id}/frame-brief`, { headers: authHeaders });
        expect(mBriefRes.status).toBe(200);
        const mBrief = await mBriefRes.json() as {
          targetPath?: string;
          references: Array<{ localPath?: string; downloadUrl: string }>;
          upload: { requiresBearerAuth: boolean };
          agentPrompt: string;
        };
        expect(mBrief.targetPath).toBeUndefined();
        expect(mBrief.references.every((r) => r.localPath === undefined)).toBe(true);
        expect(mBrief.upload.requiresBearerAuth).toBe(true);
        expect(mBrief.agentPrompt).toContain('Authorization: Bearer <STUDIO_API_TOKEN>');
        expect(mBrief.agentPrompt).not.toContain('/abs/');
      } finally {
        await fetch(`${base}/api/dance-clone/${mProject.id}`, { method: 'DELETE', headers: authHeaders });
      }
    } finally {
      delete process.env.STUDIO_MANAGED;
      delete process.env.STUDIO_API_TOKEN;
      delete process.env.STUDIO_API_USER;
    }
  });

  it('服装缩略图接口允许高频翻页加载而不误触发 429', async () => {
    for (let batch = 0; batch < 15; batch += 1) {
      const responses = await Promise.all(
        Array.from({ length: 10 }, () =>
          fetch(`${base}/api/dance-clone/outfits/image?id=${encodeURIComponent('春/SPR-001.png')}&thumb=1`),
        ),
      );
      for (const res of responses) {
        expect(res.status).toBe(200);
        await res.arrayBuffer();
      }
    }
  });

  it('PUT /api/dance-clone/:id 与 generateFrame 支持仅持久化参考图勾选并在临时取消勾选服装时保留 frameOutfitId', async () => {
    const createRes = await fetch(`${base}/api/dance-clone`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '服装持久化测试', characterId: charId, sceneId }),
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json() as { id: string };

    try {
      const saveOutfit = await fetch(`${base}/api/dance-clone/${created.id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          frameOutfitId: '春/SPR-001.png',
          frameOptions: { useReferenceFirst: false, usePortrait: true, useScene: false, useOutfit: true },
        }),
      });
      expect(saveOutfit.status).toBe(200);
      const saved1 = await saveOutfit.json() as { frameOutfitId?: string; frameOptions?: Record<string, boolean> };
      expect(saved1.frameOutfitId).toBe('春/SPR-001.png');
      expect(saved1.frameOptions?.useOutfit).toBe(true);

      // 临时取消勾选服装（useOutfit=false）但保留 frameOutfitId 时，frameOutfitId 不应被清空
      const uncheckRes = await fetch(`${base}/api/dance-clone/${created.id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          frameOutfitId: '春/SPR-001.png',
          frameOptions: { useReferenceFirst: false, usePortrait: true, useScene: false, useOutfit: false },
        }),
      });
      expect(uncheckRes.status).toBe(200);
      const saved2 = await uncheckRes.json() as { frameOutfitId?: string; frameOptions?: Record<string, boolean> };
      expect(saved2.frameOutfitId).toBe('春/SPR-001.png');
      expect(saved2.frameOptions?.useOutfit).toBe(false);

      // 调用 generateFrame 临时不启用服装，依然保留已保存的 frameOutfitId
      const genWithoutOutfit = await fetch(`${base}/api/dance-clone/${created.id}/frame/a/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          prompt: '',
          useReferenceFirst: false,
          usePortrait: true,
          useScene: false,
          useOutfit: false,
          outfitId: '春/SPR-001.png',
        }),
      });
      expect(genWithoutOutfit.status).toBe(201);
      const genData = await genWithoutOutfit.json() as { project: { frameOutfitId?: string; frameOptions?: Record<string, boolean> } };
      expect(genData.project.frameOutfitId).toBe('春/SPR-001.png');
      expect(genData.project.frameOptions?.useOutfit).toBe(false);
      expect(submittedEngineCalls.at(-1)?.body).not.toHaveProperty('outfitId');

      // 显式清空 frameOutfitId: '' 才删除
      const clearRes = await fetch(`${base}/api/dance-clone/${created.id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          frameOutfitId: '',
          frameOptions: { useReferenceFirst: false, usePortrait: true, useScene: false, useOutfit: false },
        }),
      });
      expect(clearRes.status).toBe(200);
      const cleared = await clearRes.json() as { frameOutfitId?: string };
      expect(cleared.frameOutfitId).toBeUndefined();
    } finally {
      await fetch(`${base}/api/dance-clone/${created.id}`, { method: 'DELETE' });
    }
  });

  it('POST /api/dance-clone/:id/publish-copy 生成并持久化中英文发布文案，支持编辑清空、演示模式与 track_a 下载', async () => {
    const createRes = await fetch(`${base}/api/dance-clone`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '开灯关灯霹雳舞', characterId: charId, sceneId }),
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json() as { id: string };

    const models = app.get(ModelSettings);
    const textProfileId = models.add('local', { provider: 'openai', apiKey: 'test-text-key' }).profiles.at(-1)!.id;
    models.select('local', 'text', textProfileId);

    const http = global.fetch;
    let capturedPrompt = '';
    const mockFetch = jest.spyOn(global, 'fetch').mockImplementation((url, init) => {
      const target = String(url);
      if (target === 'https://api.openai.com/v1/chat/completions') {
        capturedPrompt = String(init?.body ?? '');
        const sse = [
          'data: {"choices":[{"delta":{"content":"{\\"zh\\":{\\"caption\\":\\"晚饭后练了一遍这段节奏，最后一个定点总算稳住了。\\","}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"\\"hashtags\\":[\\"日常练舞\\",\\"#卡点舞\\",\\"练舞室\\"]},"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"\\"en\\":{\\"caption\\":\\"Ran this groove one more time after dinner—finally nailed that last freeze.\\","}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"\\"hashtags\\":[\\"dancereel\\",\\"#onbeat\\",\\"studiovibes\\"]}}"}}]}\n\n',
          'data: [DONE]\n\n',
        ].join('');
        return Promise.resolve(new Response(sse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }));
      }
      if (target.startsWith('https://')) throw new Error(`unexpected upstream ${target}`);
      return http(url, init);
    });

    try {
      const genRes = await fetch(`${base}/api/dance-clone/${created.id}/publish-copy`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hint: '带一点互动提问' }),
      });
      expect(genRes.status).toBe(201);
      const genBody = await genRes.json() as {
        publishCopy: string;
        publishCopyEn: string;
        project: { publishCopy?: string; publishCopyEn?: string };
      };
      expect(capturedPrompt).toContain('带一点互动提问');
      expect(genBody.publishCopy).toBe('晚饭后练了一遍这段节奏，最后一个定点总算稳住了。\n\n#日常练舞 #卡点舞 #练舞室');
      expect(genBody.publishCopyEn).toBe('Ran this groove one more time after dinner—finally nailed that last freeze.\n\n#dancereel #onbeat #studiovibes');
      expect(genBody.project.publishCopy).toBe(genBody.publishCopy);
      expect(genBody.project.publishCopyEn).toBe(genBody.publishCopyEn);

      // PUT 编辑多行中英文文案并持久化
      const editRes = await fetch(`${base}/api/dance-clone/${created.id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          publishCopy: '第一行正文\r\n第二行补充 #街舞',
          publishCopyEn: 'Line one\r\nLine two #dance',
        }),
      });
      expect(editRes.status).toBe(200);
      const edited = await editRes.json() as { publishCopy?: string; publishCopyEn?: string };
      expect(edited.publishCopy).toBe('第一行正文\n第二行补充 #街舞');
      expect(edited.publishCopyEn).toBe('Line one\nLine two #dance');

      // 详情读取包含已保存中英文文案
      const detailRes = await fetch(`${base}/api/dance-clone/${created.id}`);
      expect(detailRes.status).toBe(200);
      const detail = await detailRes.json() as { project: { publishCopy?: string; publishCopyEn?: string } };
      expect(detail.project.publishCopy).toBe('第一行正文\n第二行补充 #街舞');
      expect(detail.project.publishCopyEn).toBe('Line one\nLine two #dance');

      // PUT 清空中英文文案
      const clearCopyRes = await fetch(`${base}/api/dance-clone/${created.id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ publishCopy: '', publishCopyEn: '' }),
      });
      expect(clearCopyRes.status).toBe(200);
      const cleared = await clearCopyRes.json() as { publishCopy?: string; publishCopyEn?: string };
      expect(cleared.publishCopy).toBeUndefined();
      expect(cleared.publishCopyEn).toBeUndefined();

      // track_a.mp4 下载带 dance-clone.mp4 附件名
      const trackDownload = await fetch(`${base}/api/dance-clone/${created.id}/media/track_a.mp4?download=1`);
      expect(trackDownload.status).toBe(200);
      expect(trackDownload.headers.get('content-disposition')).toContain('dance-clone.mp4');
      expect(Buffer.from(await trackDownload.arrayBuffer())).toEqual(fakeMp4);

      const audioDownload = await fetch(`${base}/api/dance-clone/${created.id}/media/reference_audio.m4a`);
      expect(audioDownload.status).toBe(200);
      expect(audioDownload.headers.get('content-type')).toBe('audio/mp4');
      expect(await audioDownload.text()).toBe('reference audio fixture');
    } finally {
      mockFetch.mockRestore();
      models.remove('local', textProfileId);
    }

    // 演示模式下回退生成中英文默认文案
    const prevDemo = process.env.LLM_DEMO_MODE;
    process.env.LLM_DEMO_MODE = '1';
    try {
      const demoRes = await fetch(`${base}/api/dance-clone/${created.id}/publish-copy`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(demoRes.status).toBe(201);
      const demoBody = await demoRes.json() as {
        publishCopy: string;
        publishCopyEn: string;
        project: { publishCopy?: string; publishCopyEn?: string };
      };
      expect(demoBody.publishCopy).toContain('开灯关灯霹雳舞');
      expect(demoBody.publishCopy).toContain('姜玲');
      expect(demoBody.publishCopy).toContain('#今日份跳舞');
      expect(demoBody.publishCopyEn).toContain('开灯关灯霹雳舞');
      expect(demoBody.publishCopyEn).toContain('#danceclip');
      expect(demoBody.project.publishCopy).toBe(demoBody.publishCopy);
      expect(demoBody.project.publishCopyEn).toBe(demoBody.publishCopyEn);
    } finally {
      if (prevDemo === undefined) delete process.env.LLM_DEMO_MODE;
      else process.env.LLM_DEMO_MODE = prevDemo;
      await fetch(`${base}/api/dance-clone/${created.id}`, { method: 'DELETE' });
    }
  });
});
