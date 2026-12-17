import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { getStorageToken, ThrottlerStorageService } from '@nestjs/throttler';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppModule } from '../app.module';
import { configureApp } from '../app.setup';
import { addAccount } from '../auth/accounts';
import { LlmService, UpstreamError } from '../llm/llm.service';
import { VlogStore, type Diary, type Episode, type VlogProject } from '../vlog/vlog.store';
import { VlogController } from '../vlog/vlog.controller';
import { ConfigService } from '@nestjs/config';
import { RunStore, RunView } from './run-store';

describe('托管工作台', () => {
  let engine: Server;
  let app: NestExpressApplication;
  let base: string;
  let dir: string;
  let a: RunView;
  let b: RunView;
  let alice: string;
  let bob: string;
  const job = '1130-120000-abcd';
  const purged: string[] = [];
  const jobQueries: string[] = [];
  const aliceScope = createHash('sha256').update('alice').digest('hex');
  const roleId = 'a'.repeat(32);
  const voiceId = 'c'.repeat(32);
  const scene = { id: 'b'.repeat(32), name: '茶室', description: '木桌和朝东的窗户' };
  let deleteStatus = 200;
  const request = (path: string, cookie?: string, method = 'GET', data?: unknown, extra?: Record<string, string>) => fetch(base + path, {
    method, headers: { ...(cookie && { cookie }), ...(data !== undefined && { 'content-type': 'application/json' }), ...extra },
    body: data === undefined ? undefined : JSON.stringify(data),
  });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'studio-workspace-'));
    const passwordA = await addAccount('alice', dir);
    const passwordB = await addAccount('bob', dir);
    process.env.STUDIO_MANAGED = '1';
    process.env.ACCOUNT_DATA_DIR = dir;
    process.env.VLOG_DATA_DIR = join(dir, 'vlog');
    process.env.MODEL_DATA_DIR = join(dir, 'models');
    process.env.LLM_DEMO_MODE = '1';
    process.env.RATE_LIMIT_PER_MINUTE = '100';
    engine = createServer((req, res) => {
      const path = req.url?.split('?')[0];
      if (path === `/api/assets/${aliceScope}/scenes`) {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify([scene]));
        return;
      }
      if (path === `/api/assets/${aliceScope}/voices/${voiceId}/reference` && req.method === 'PUT') {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ id: voiceId, name: '自定义声线', mode: 'clone', type: req.headers['content-type'], size: Buffer.concat(chunks).length }));
        });
        return;
      }
      if (path === `/api/assets/${aliceScope}/voices/${voiceId}/design` && req.method === 'POST') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ id: job, status: 'queued' }));
        return;
      }
      if (path === '/api/character-refs') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({
          categories: [{ name: 'face', count: 1 }],
          total: 1,
          offset: 0,
          limit: 36,
          items: [{ id: 'face/f001.png', category: 'face', name: 'f001' }],
        }));
        return;
      }
      if (path === '/api/character-refs/image') {
        res.setHeader('Content-Type', 'image/jpeg');
        res.end('ref-thumb');
        return;
      }
      if (path === `/api/characters/${aliceScope}/${roleId}/portrait-reference`) {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          res.setHeader('Content-Type', 'application/json');
          const rawBody = Buffer.concat(chunks);
          if (req.headers['content-type'] === 'application/json') {
            const parsed = JSON.parse(rawBody.toString('utf8')) as { refId?: string };
            if (parsed.refId === '../bad.png') { res.writeHead(400).end(JSON.stringify({ error: '找不到指定的人物参考图' })); return; }
            res.end(JSON.stringify({ id: job, status: 'queued', refId: parsed.refId }));
            return;
          }
          const bytes = [...rawBody];
          if (bytes[0] === 1) { res.writeHead(400).end('{}'); return; }
          if (bytes[0] === 2) { res.writeHead(422).end('{}'); return; }
          res.end(JSON.stringify({ type: req.headers['content-type'], bytes }));
        });
        return;
      }
      if (path?.startsWith('/api/characters/')) {
        res.setHeader('Content-Type', 'application/json');
        if (path.startsWith(`/api/characters/${aliceScope}/${roleId}`)) {
          res.end(JSON.stringify({ path, method: req.method }));
          return;
        }
        res.end(JSON.stringify(path === `/api/characters/${aliceScope}` ? [{ id: roleId, name: '角色甲', look: '短发', voice: 'test', emotion: '', portrait: null }] : []));
        return;
      }
      if (req.method === 'DELETE' && path?.startsWith('/api/projects/')) {
        if (deleteStatus !== 200) { res.writeHead(deleteStatus).end('{}'); return; }
        purged.push(path);
        res.end('{}');
        return;
      }
      if (path?.startsWith('/files/')) {
        if (path.startsWith(`/files/_characters/${aliceScope}/${roleId}/`)) { res.end('media'); return; }
        if (path === `/files/_assets/${aliceScope}/voices/${voiceId}/ref.wav`) { res.end('ref-wav'); return; }
        expect(path).toBe(`/files/agent/${a.file.slice(0, -5)}/preview.mp4`);
        res.writeHead(206, { 'Content-Range': 'bytes 0-3/8', 'Accept-Ranges': 'bytes', 'Content-Length': 4 });
        res.end('test');
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      if (path === '/api/storyboards') res.end(JSON.stringify([{ file: a.file }, { file: b.file }]));
      else if (path === '/api/jobs') {
        jobQueries.push(req.url || '');
        res.end(JSON.stringify([
          { id: job, project: a.file },
          { id: 'unowned-job', project: 'agent-run-00000000-0000-0000-0000-000000000000.json' },
        ]));
      }
      else if (path?.startsWith(`/api/jobs/${job}`)) res.end(JSON.stringify({ id: job, project: a.file }));
      else if (path?.startsWith('/api/storyboards/') && req.method === 'PUT') {
        let data = '';
        req.on('data', (chunk) => { data += chunk; });
        req.on('end', () => res.end(data));
      } else res.end(JSON.stringify({ file: a.file }));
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
    const store = app.get(RunStore);
    const input = { title: '同名项目', story: '测试故事', file: '', characters: [] };
    a = store.create(input, undefined, 'alice');
    b = store.create(input, undefined, 'bob');
    for (const run of [a, b]) store.finish(run.id, { status: 'succeeded', tools: [] });
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
    const login = async (username: string, password: string) => {
      const response = await request('/session', undefined, 'POST', { username, password }, { origin: base });
      expect(response.status).toBe(201);
      expect(response.headers.get('set-cookie')).toContain('HttpOnly');
      expect(response.headers.get('set-cookie')).toContain('SameSite=Strict');
      return response.headers.get('set-cookie')!.split(';')[0];
    };
    alice = await login('alice', passwordA);
    bob = await login('bob', passwordB);
  });

  afterAll(async () => {
    await app?.close();
    if (engine) await new Promise<void>((resolve) => engine.close(() => resolve()));
    if (dir) await rm(dir, { recursive: true, force: true });
    for (const key of ['STUDIO_MANAGED', 'ACCOUNT_DATA_DIR', 'VLOG_DATA_DIR', 'ENGINE_BASE_URL', 'RATE_LIMIT_PER_MINUTE']) delete process.env[key];
  });

  it('模型由账号独立保存、切换和移除，媒体回调只接受对应类别的签名', async () => {
    const { ModelSettings } = await import('../llm/model-settings');
    const models = app.get(ModelSettings);
    const root = '/api/models';
    expect((await request(root)).status).toBe(401);
    const apiKey = 'test-model-key';
    const response = await request(root, alice, 'POST', { provider: 'gptImage', apiKey });
    expect(response.status).toBe(201);
    type View = ReturnType<typeof models.view>;
    const saved = await response.json() as View;
    const id = saved.profiles[0].id;
    expect(JSON.stringify(saved)).not.toContain(apiKey);
    expect(saved.active).toEqual({});
    expect((await (await request(root, bob)).json() as View).profiles).toEqual([]);
    expect((await request(`${root}/active/image`, bob, 'PUT', { id })).status).toBe(404);
    expect((await request(`${root}/active/image`, alice, 'PUT', { id })).status).toBe(200);
    const grant = models.grant(aliceScope, 'image')!;
    const image = Buffer.from('89504e470d0a1a0a', 'hex');
    const http = global.fetch;
    const provider = jest.spyOn(global, 'fetch').mockImplementation((url, init) => {
      if (url === 'https://api.openai.com/v1/images/generations') {
        expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${apiKey}`);
        return Promise.resolve(Response.json({ data: [{ b64_json: image.toString('base64') }] }));
      }
      if (url === 'https://api.openai.com/v1/images/edits') {
        expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${apiKey}`);
        const form = init?.body as FormData;
        expect(form.get('model')).toBe(saved.profiles[0].model);
        expect(form.get('image')).toBeInstanceOf(Blob);
        return Promise.resolve(Response.json({ data: [{ b64_json: image.toString('base64') }] }));
      }
      return http(url, init);
    });
    try {
      const generate = (kind: string, ref?: string) => request(`/internal/model-media/${kind}`, undefined, 'POST', { prompt: '茶室', image: ref }, { 'x-studio-grant': grant });
      expect((await generate('video')).status).toBe(404);
      const output = await generate('image');
      expect(output.status).toBe(201);
      expect(Buffer.from(await output.arrayBuffer())).toEqual(image);
      const edited = await generate('image', image.toString('base64'));
      expect(edited.status).toBe(201);
      expect(Buffer.from(await edited.arrayBuffer())).toEqual(image);
      expect((await request(`${root}/${id}`, alice, 'DELETE')).status).toBe(200);
      expect((await generate('image')).status).toBe(404);
      expect((await (await request(root, alice)).json() as View).active).toEqual({});
    } finally {
      provider.mockRestore();
    }
  });

  it('引擎拆分镜与看图质检使用已选文字模型的授权', async () => {
    const { ModelSettings } = await import('../llm/model-settings');
    const models = app.get(ModelSettings);
    const baseUrl = 'https://relay.example.com/compatible/v1';
    const body = { provider: 'openaiCompatible', model: 'test-vision-model', apiKey: 'test-text-grant-key', baseUrl: `${baseUrl}/` };
    expect((await request('/api/models', alice, 'POST', body)).status).toBe(400);
    process.env.STUDIO_TEXT_BASE_URL_ALLOWLIST = baseUrl;
    const created = await request('/api/models', alice, 'POST', body);
    expect(created.status).toBe(201);
    const view = await created.json() as ReturnType<typeof models.view>;
    const { id } = view.profiles.at(-1)!;
    expect(view.profiles.at(-1)).toMatchObject({ baseUrl, model: body.model });
    expect(JSON.stringify(view)).not.toContain(body.apiKey);
    models.select(aliceScope, 'text', id);
    const grant = models.grant(aliceScope, 'text')!;
    const messages = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,dGVzdA==' } }] }];
    const http = global.fetch;
    const upstream = jest.fn(() => Response.json({ choices: [{ message: { content: '{}' } }] }));
    const mock = jest.spyOn(global, 'fetch').mockImplementation((url, init) => {
      if (url === `${baseUrl}/chat/completions`) {
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-text-grant-key');
        expect(JSON.parse(String(init?.body))).toEqual({ model: 'test-vision-model', messages });
        return Promise.resolve(upstream());
      }
      if (String(url).startsWith('https://')) throw new Error('unexpected upstream');
      return http(url, init);
    });
    const send = (token: string) => request('/internal/model-media/text', undefined, 'POST',
      { model: 'must-not-override', messages }, { 'x-studio-grant': token });
    try {
      expect((await send('invalid')).status).toBe(404);
      const response = await send(grant);
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({ choices: [{ message: { content: '{}' } }] });
      expect(upstream).toHaveBeenCalledTimes(1);
    } finally {
      mock.mockRestore();
      models.remove(aliceScope, id);
      delete process.env.STUDIO_TEXT_BASE_URL_ALLOWLIST;
    }
  });

  it.each(['openaiResponses', 'jidianResponses'])('旧生图线路 %s 不再接单，使用本地图片模型', async (provider) => {
    const { ModelSettings } = await import('../llm/model-settings');
    const models = app.get(ModelSettings);
    const file = join(dir, 'models', `${aliceScope}.json`);
    const id = models.add(aliceScope, { provider: 'gptImage', apiKey: 'test-image-key' }).profiles.at(-1)!.id;
    models.select(aliceScope, 'image', id);
    const oldGrant = models.grant(aliceScope, 'image')!;
    const { readFile } = await import('node:fs/promises');
    const state = JSON.parse(await readFile(file, 'utf8'));
    state.profiles.find((profile: { id: string }) => profile.id === id).provider = provider;
    await writeFile(file, JSON.stringify(state));
    try {
      const view = models.view(aliceScope);
      expect(view.active.image).toBeUndefined();
      expect(view.profiles.some(profile => profile.id === id)).toBe(false);
      expect(models.grant(aliceScope, 'image')).toBeUndefined();
      expect((await request('/api/models', alice, 'POST', { provider, apiKey: 'test-image-key' })).status).toBe(400);
      expect((await request('/api/models/active/image', alice, 'PUT', { id })).status).toBe(404);
      expect((await request('/internal/model-media/image', undefined, 'POST', { prompt: '茶室' },
        { 'x-studio-grant': oldGrant })).status).toBe(404);
    } finally {
      models.remove(aliceScope, id);
    }
  });

  it('远端视频提交到 fal 队列并取回 MP4，不把密钥发送到素材 CDN', async () => {
    const { ModelSettings } = await import('../llm/model-settings');
    const models = app.get(ModelSettings);
    const view = models.add(aliceScope, { provider: 'h3', apiKey: 'test-fal-key' });
    const id = view.profiles.at(-1)!.id;
    models.select(aliceScope, 'video', id);
    const grant = models.grant(aliceScope, 'video')!;
    const mp4 = Buffer.from('0000001866747970', 'hex');
    const http = global.fetch;
    const provider = jest.spyOn(global, 'fetch').mockImplementation((url, init) => {
      if (url === 'https://queue.fal.run/minimax/h3-max/reference-to-video') {
        expect(new Headers(init?.headers).get('authorization')).toBe('Key test-fal-key');
        expect(JSON.parse(String(init?.body))).toMatchObject({ image_url: expect.stringMatching(/^data:image\/png;base64,/), resolution: '768P' });
        return Promise.resolve(Response.json({ request_id: 'test-id' }));
      }
      if (url === 'https://queue.fal.run/minimax/h3-max/requests/test-id/status') return Promise.resolve(Response.json({ status: 'COMPLETED' }));
      if (url === 'https://queue.fal.run/minimax/h3-max/requests/test-id') return Promise.resolve(Response.json({ video: { url: 'https://v3b.fal.media/test.mp4' } }));
      if (url === 'https://v3b.fal.media/test.mp4') {
        expect(new Headers(init?.headers).has('authorization')).toBe(false);
        return Promise.resolve(new Response(new Uint8Array(mp4)));
      }
      if (String(url).startsWith('https://')) throw new Error('unexpected upstream');
      return http(url, init);
    });
    try {
      const output = await request('/internal/model-media/video', undefined, 'POST',
        { prompt: '轻轻转头', image: Buffer.from('89504e470d0a1a0a', 'hex').toString('base64'), duration: 5, seed: 42 }, { 'x-studio-grant': grant });
      expect(output.status).toBe(201);
      expect(Buffer.from(await output.arrayBuffer())).toEqual(mp4);
    } finally {
      provider.mockRestore();
      models.remove(aliceScope, id);
    }
  });

  it('Kling 2.6 Pro 支持按请求时长发送 5s 或 10s，并按当前视频模型上限校验片段渲染', async () => {
    const { ModelSettings } = await import('../llm/model-settings');
    const models = app.get(ModelSettings);
    const klingId = models.add(aliceScope, { provider: 'kling', apiKey: 'test-kling-key' }).profiles.at(-1)!.id;
    const h3Id = models.add(aliceScope, { provider: 'h3', apiKey: 'test-h3-key' }).profiles.at(-1)!.id;
    models.select(aliceScope, 'video', klingId);
    const grant = models.grant(aliceScope, 'video')!;
    const mp4 = Buffer.from('0000001866747970', 'hex');
    const submittedDurations: string[] = [];
    const submittedAudioFlags: boolean[] = [];
    const http = global.fetch;
    const provider = jest.spyOn(global, 'fetch').mockImplementation((url, init) => {
      if (url === 'https://queue.fal.run/fal-ai/kling-video/v2.6/pro/image-to-video') {
        const payload = JSON.parse(String(init?.body)) as { duration: string; generate_audio: boolean };
        submittedDurations.push(payload.duration);
        submittedAudioFlags.push(payload.generate_audio);
        return Promise.resolve(Response.json({ request_id: 'kling-req-1' }));
      }
      if (url === 'https://queue.fal.run/fal-ai/kling-video/requests/kling-req-1/status') {
        return Promise.resolve(Response.json({ status: 'COMPLETED' }));
      }
      if (url === 'https://queue.fal.run/fal-ai/kling-video/requests/kling-req-1') {
        return Promise.resolve(Response.json({ video: { url: 'https://v3b.fal.media/kling.mp4' } }));
      }
      if (url === 'https://v3b.fal.media/kling.mp4') {
        return Promise.resolve(new Response(new Uint8Array(mp4)));
      }
      if (String(url).startsWith('https://')) throw new Error(`unexpected upstream ${url}`);
      return http(url, init);
    });
    const engineAdapter = app.get((await import('./studio-engine.adapter')).StudioEngineAdapter);
    const handoffSpy = jest.spyOn(engineAdapter, 'handoff').mockResolvedValue({ file: '', shotCount: 1, job: null });
    const submitVlogSpy = jest.spyOn(engineAdapter, 'submitVlog').mockResolvedValue({ id: 'k-job-1', status: 'queued', stage: null, progress: null });
    try {
      const png = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
      expect((await request('/internal/model-media/video', undefined, 'POST', { prompt: '挥手', image: png, duration: 8 }, { 'x-studio-grant': grant })).status).toBe(201);
      expect((await request('/internal/model-media/video', undefined, 'POST', { prompt: '眨眼', image: png, duration: 4 }, { 'x-studio-grant': grant })).status).toBe(201);
      expect(submittedDurations).toEqual(['10', '5']);
      expect(submittedAudioFlags).toEqual([true, true]);

      const project = await (await request('/api/vlogs', alice, 'POST', { title: '单段长镜', characterId: roleId })).json() as VlogProject;
      const episode = await (await request(`/api/vlogs/${project.id}/episodes`, alice, 'POST', { segmentMode: 'single' })).json() as Episode;
      expect(episode.beats).toHaveLength(1);
      expect(episode.beats[0].seconds).toBe(8);

      // Kling 上限 10s，8s 片段应放行
      expect((await request(`/api/vlogs/${project.id}/episodes/${episode.id}/render`, alice, 'POST', { shot: 1, revision: 0 })).status).toBe(201);
      // 切到 H3（上限 5s）后，8s 片段应被拒绝
      models.select(aliceScope, 'video', h3Id);
      const blocked = await request(`/api/vlogs/${project.id}/episodes/${episode.id}/render`, alice, 'POST', { shot: 1, revision: 0 });
      expect(blocked.status).toBe(400);
      expect(((await blocked.json()) as { message: string }).message).toContain('5 秒');
    } finally {
      provider.mockRestore();
      handoffSpy.mockRestore();
      submitVlogSpy.mockRestore();
      models.select(aliceScope, 'video', 'local');
      models.remove(aliceScope, klingId);
      models.remove(aliceScope, h3Id);
    }
  });

  it('MiniMax H3 Max Turbo 支持 15 秒上限并钳制请求时长不超过 15 秒', async () => {
    const { ModelSettings } = await import('../llm/model-settings');
    const models = app.get(ModelSettings);
    const id = models.add(aliceScope, { provider: 'h3Turbo', apiKey: 'test-fal-key' }).profiles.at(-1)!.id;
    models.select(aliceScope, 'video', id);
    expect(models.videoMaxDuration(aliceScope)).toBe(15);
    const grant = models.grant(aliceScope, 'video')!;
    const [grantClaim, grantSig] = grant.split('.');
    expect(grantClaim.length).toBeLessThanOrEqual(512);
    expect(grantSig).toHaveLength(43);
    const decodedGrant = JSON.parse(Buffer.from(grantClaim, 'base64url').toString('utf8')) as Record<string, unknown>;
    expect(decodedGrant).toMatchObject({
      label: 'fal · MiniMax H3 Max Turbo',
      model: 'minimax/h3-max-turbo/image-to-video',
    });
    expect(JSON.stringify(decodedGrant)).not.toContain('test-fal-key');
    expect(models.resolveGrant(grant, 'video').model).toBe('minimax/h3-max-turbo/image-to-video');

    const longTextId = models.add(aliceScope, {
      provider: 'deepseek',
      name: '超长自定义名称'.repeat(8),
      model: 'very-long-model-identifier-'.repeat(5),
      apiKey: 'test-long-key',
    }).profiles.at(-1)!.id;
    models.select(aliceScope, 'text', longTextId);
    const longGrant = models.grant(aliceScope, 'text')!;
    expect(longGrant.split('.')[0].length).toBeLessThanOrEqual(512);
    expect(models.resolveGrant(longGrant, 'text').apiKey).toBe('test-long-key');
    models.select(aliceScope, 'text', 'local');
    models.remove(aliceScope, longTextId);
    const mp4 = Buffer.from('0000001866747970', 'hex');
    const submittedPayloads: Array<Record<string, unknown>> = [];
    const http = global.fetch;
    const provider = jest.spyOn(global, 'fetch').mockImplementation((url, init) => {
      if (/^https:\/\/queue\.fal\.run\/minimax\/h3-max-turbo\/(image|text|reference)-to-video$/.test(String(url))) {
        expect(new Headers(init?.headers).get('authorization')).toBe('Key test-fal-key');
        const payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
        submittedPayloads.push(payload);
        expect(url).toBe(`https://queue.fal.run/minimax/h3-max-turbo/${['image','text','reference'][submittedPayloads.length - 1]}-to-video`);
        return Promise.resolve(Response.json({ request_id: `turbo-req-${submittedPayloads.length}` }));
      }
      if (url === 'https://queue.fal.run/minimax/h3-max-turbo/requests/turbo-req-1/status'
        || url === 'https://queue.fal.run/minimax/h3-max-turbo/requests/turbo-req-2/status' || url === 'https://queue.fal.run/minimax/h3-max-turbo/requests/turbo-req-3/status') {
        return Promise.resolve(Response.json({ status: 'COMPLETED' }));
      }
      if (url === 'https://queue.fal.run/minimax/h3-max-turbo/requests/turbo-req-1'
        || url === 'https://queue.fal.run/minimax/h3-max-turbo/requests/turbo-req-2' || url === 'https://queue.fal.run/minimax/h3-max-turbo/requests/turbo-req-3') {
        return Promise.resolve(Response.json({ video: { url: 'https://v3b.fal.media/h3-turbo.mp4' } }));
      }
      if (url === 'https://v3b.fal.media/h3-turbo.mp4') {
        expect(new Headers(init?.headers).has('authorization')).toBe(false);
        return Promise.resolve(new Response(new Uint8Array(mp4)));
      }
      if (String(url).startsWith('https://')) throw new Error(`unexpected upstream ${url}`);
      return http(url, init);
    });
    try {
      const png = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
      const first = await request('/internal/model-media/video', undefined, 'POST',
        { prompt: '推镜头微笑', image: png, duration: 12, seed: 7 }, { 'x-studio-grant': grant });
      expect(first.status).toBe(201);
      expect(Buffer.from(await first.arrayBuffer())).toEqual(mp4);

      const second = await request('/internal/model-media/video', undefined, 'POST',
        { prompt: '缓慢环顾四周', duration: 15 }, { 'x-studio-grant': grant });
      expect(second.status).toBe(201);
      expect(Buffer.from(await second.arrayBuffer())).toEqual(mp4);

      expect(submittedPayloads[0]).toMatchObject({
        prompt: '推镜头微笑',
        image_url: expect.stringMatching(/^data:image\/png;base64,/),
        duration: 12.05,
        resolution: '768P',
        prompt_expansion_mode: 'disabled',
        seed: 7,
      });
      expect(submittedPayloads[1]).toMatchObject({
        prompt: '缓慢环顾四周',
        aspect_ratio: '9:16',
        duration: 15,
        resolution: '768P',
        prompt_expansion_mode: 'disabled',
      });
      expect(submittedPayloads[1]).not.toHaveProperty('image_url');
      const character = await request('/internal/model-media/video', undefined, 'POST',
        { prompt: '对镜说话', image: png, characterReference: true, duration: 10 }, { 'x-studio-grant': grant });
      expect(character.status).toBe(201);
      expect(submittedPayloads[2]).toMatchObject({ reference_image_urls: [`data:image/png;base64,${png}`], aspect_ratio: '9:16' });
      expect(submittedPayloads[2]).not.toHaveProperty('image_url');
    } finally {
      provider.mockRestore();
      models.select(aliceScope, 'video', 'local');
      models.remove(aliceScope, id);
    }
  });

  it('支持复用 fal 视频授权执行远端音色转换，并校验 WAV 输入与域名', async () => {
    const { ModelSettings } = await import('../llm/model-settings');
    const models = app.get(ModelSettings);
    const id = models.add(aliceScope, { provider: 'h3Turbo', apiKey: 'test-fal-vc-key' }).profiles.at(-1)!.id;
    models.select(aliceScope, 'video', id);
    const grant = models.grant(aliceScope, 'video')!;
    const wavHeader = Buffer.concat([
      Buffer.from('RIFF', 'ascii'),
      Buffer.alloc(4),
      Buffer.from('WAVE', 'ascii'),
      Buffer.from('fmt ', 'ascii'),
    ]);
    const mockConverted = Buffer.concat([wavHeader, Buffer.from([1, 2, 3, 4])]);
    const submittedBodies: Array<Record<string, unknown>> = [];
    const http = global.fetch;
    const provider = jest.spyOn(global, 'fetch').mockImplementation((url, init) => {
      if (url === 'https://queue.fal.run/resemble-ai/chatterboxhd/speech-to-speech') {
        expect(new Headers(init?.headers).get('authorization')).toBe('Key test-fal-vc-key');
        submittedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Promise.resolve(Response.json({ request_id: 'vc-req-1' }));
      }
      if (url === 'https://queue.fal.run/resemble-ai/chatterboxhd/requests/vc-req-1/status') {
        return Promise.resolve(Response.json({ status: 'COMPLETED' }));
      }
      if (url === 'https://queue.fal.run/resemble-ai/chatterboxhd/requests/vc-req-1') {
        return Promise.resolve(Response.json({ audio: { url: 'https://v3b.fal.media/converted.wav' } }));
      }
      if (url === 'https://v3b.fal.media/converted.wav') {
        expect(new Headers(init?.headers).has('authorization')).toBe(false);
        return Promise.resolve(new Response(new Uint8Array(mockConverted)));
      }
      if (String(url).startsWith('https://')) throw new Error(`unexpected upstream ${url}`);
      return http(url, init);
    });
    try {
      const wavB64 = wavHeader.toString('base64');
      expect((await request('/internal/model-media/voice-convert', undefined, 'POST',
        { sourceAudio: wavB64, targetAudio: wavB64 })).status).toBe(404);
      expect((await request('/internal/model-media/voice-convert', undefined, 'POST',
        { sourceAudio: 'bm90LWEtd2F2', targetAudio: wavB64 }, { 'x-studio-grant': grant })).status).toBe(400);

      const ok = await request('/internal/model-media/voice-convert', undefined, 'POST',
        { sourceAudio: wavB64, targetAudio: wavB64, highQuality: true }, { 'x-studio-grant': grant });
      expect(ok.status).toBe(201);
      expect(Buffer.from(await ok.arrayBuffer())).toEqual(mockConverted);
      expect(submittedBodies).toHaveLength(1);
      expect(submittedBodies[0]).toMatchObject({
        source_audio_url: expect.stringMatching(/^data:audio\/wav;base64,/),
        target_voice_audio_url: expect.stringMatching(/^data:audio\/wav;base64,/),
        high_quality_audio: true,
      });
    } finally {
      provider.mockRestore();
      models.select(aliceScope, 'video', 'local');
      models.remove(aliceScope, id);
    }
  });

  it('文字模型仅在账号主动选择后切到远端，切回本地不发送服务商密钥', async () => {
    const { ModelSettings } = await import('../llm/model-settings');
    const models = app.get(ModelSettings);
    const { profiles } = models.add(aliceScope, { provider: 'deepseek', apiKey: 'test-text-key' });
    const id = profiles.at(-1)!.id;
    const config = new ConfigService({ LLM_DEMO_MODE: '0', LOCAL_LLM_BASE_URL: 'http://127.0.0.1:1234/v1' });
    const llm = new LlmService(config, models);
    const provider = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response('data: [DONE]\n\n'));
    const generate = async () => {
      const stream = llm.streamVlog([{ role: 'user', content: '泡茶' }], AbortSignal.timeout(1000), aliceScope)!;
      await stream.next();
    };
    try {
      await generate();
      expect(provider.mock.calls.at(-1)?.[0]).toBe('http://127.0.0.1:1234/v1/chat/completions');
      models.select(aliceScope, 'text', id);
      await generate();
      expect(provider.mock.calls.at(-1)?.[0]).toBe('https://api.deepseek.com/v1/chat/completions');
      expect(new Headers(provider.mock.calls.at(-1)?.[1]?.headers).get('Authorization')).toBe('Bearer test-text-key');
      models.select(aliceScope, 'text', 'local');
      await generate();
      expect(provider.mock.calls.at(-1)?.[0]).toBe('http://127.0.0.1:1234/v1/chat/completions');
      expect(new Headers(provider.mock.calls.at(-1)?.[1]?.headers).has('Authorization')).toBe(false);
    } finally {
      provider.mockRestore();
      models.remove(aliceScope, id);
    }
  });

  it('后台只在合成成功后自动记忆，同一角色的另一档连载可续写', async () => {
    const root = '/api/vlogs';
    expect((await request(root)).status).toBe(401);
    expect((await request(root, bob, 'POST', { title: '测试连载', characterId: roleId })).status).toBe(404);
    const created = await request(root, alice, 'POST', { title: '测试连载', characterId: roleId });
    expect(created.status).toBe(201);
    const project = await created.json() as VlogProject;
    const path = `${root}/${project.id}`;
    expect(await (await request(root, bob)).json()).toEqual([]);
    expect((await request(path, bob)).status).toBe(404);
    expect((await request(`${path}/diary`, bob, 'PUT', {})).status).toBe(404);

    const legacyDirectory = join(dir, 'vlog', aliceScope, 'characters', roleId);
    const legacyEvent = { episodeId: 'c36148ea-574e-448f-adec-5766ceac9889', at: '2026-11-28T16:00:00.000Z', text: '买了一把伞' };
    await mkdir(legacyDirectory, { recursive: true });
    await writeFile(join(legacyDirectory, 'character_diary.json'), JSON.stringify({
      version: 1, city: '杭州', pet: '一只猫', wardrobe: '蓝色雨衣', current: '', events: [legacyEvent],
    }));
    const existingEntries = [
      { id: legacyEvent.episodeId, at: legacyEvent.at, text: legacyEvent.text, kind: 'event' },
      { id: 'legacy-city', kind: 'setting', text: '居住城市：杭州' },
      { id: 'legacy-pet', kind: 'setting', text: '宠物：一只猫' },
      { id: 'legacy-wardrobe', kind: 'setting', text: '衣橱清单：蓝色雨衣' },
    ];
    const first = await (await request(`${path}/episodes`, alice, 'POST', { topic: '下雨' })).json() as Episode;
    expect(first.source).toBe('demo');
    expect(first.beats.filter((item: { type: string }) => item.type === 'selfie')).toHaveLength(2);
    expect(first.beats).toHaveLength(3);
    expect(first.snapshot.diary).toEqual({ version: 1, entries: existingEntries });
    const editPath = `${path}/episodes/${first.id}`;
    const edit = { revision: 0, beats: first.beats.map((beat, i) => i === 0 ? { ...beat, seconds: 9 } : beat), event: '昨天出门忘了带伞' };
    expect((await request(editPath, alice, 'PUT', { ...edit, beats: first.beats.map((beat: object) => ({ ...beat, seconds: 61 })) })).status).toBe(400);
    expect((await request(editPath, alice, 'PUT', { ...edit, beats: first.beats.slice(0, 2) })).status).toBe(400);
    expect((await request(editPath, alice, 'PUT', edit)).status).toBe(200);
    expect((await request(editPath, alice, 'PUT', edit)).status).toBe(409);
    expect((await (await request(path, alice)).json() as { diary: Diary }).diary.entries).toEqual(existingEntries);
    const store = app.get(VlogStore);
    const controller = app.get(VlogController);
    const engine = app.get((await import('./studio-engine.adapter')).StudioEngineAdapter);
    const status = jest.spyOn(engine, 'previewStatus');
    const model = jest.spyOn(app.get(LlmService), 'streamVlog');
    try {
      const exportTask = { requestId: 'export-retry', jobId: 'retry-job' };
      store.updateRender(aliceScope, project.id, first.id, { shots: {}, export: { requestId: 'failed-export', jobId: 'failed-job' } });
      status.mockResolvedValue({ id: 'failed-job', status: 'failed', stage: null, progress: null });
      await controller['sweepMemory']();
      expect(store.diary(aliceScope, roleId).entries).toEqual(existingEntries);
      store.updateRender(aliceScope, project.id, first.id, { shots: {}, export: exportTask });
      status.mockResolvedValue({ id: 'retry-job', status: 'running', stage: null, progress: null });
      await controller['sweepMemory']();
      expect(store.diary(aliceScope, roleId).entries).toEqual(existingEntries);

      expect((await request(`${path}/diary`, alice, 'PUT', { version: 1, corrections: [{ id: 'legacy-pet', text: '家里有一只橘猫' }] })).status).toBe(200);
      status.mockResolvedValue({ id: 'retry-job', status: 'succeeded', stage: null, progress: null });
      await controller['sweepMemory']();
      await controller['sweepMemory']();
      const recorded = store.diary(aliceScope, roleId);
      expect(recorded.version).toBe(3);
      expect(recorded.entries[0]).toMatchObject({ id: first.id, text: edit.event, kind: 'event' });
      expect(recorded.entries.slice(1)).toEqual(existingEntries.map((entry) => entry.id === 'legacy-pet' ? { ...entry, text: '家里有一只橘猫' } : entry));
      expect((await request(editPath, alice, 'PUT', { ...edit, revision: 1 })).status).toBe(409);

      const other = await (await request(root, alice, 'POST', { title: '同角色新连载', characterId: roleId })).json() as VlogProject;
      const otherPath = `${root}/${other.id}/episodes`;
      model.mockImplementation(async function* (messages) {
        const { memory } = JSON.parse(messages[1].content);
        expect(memory.recentEvents[0].text).toBe(edit.event);
        expect(memory.settings).toContainEqual({ id: 'legacy-pet', kind: 'setting', text: '家里有一只橘猫' });
        expect(JSON.parse(messages[1].content).scene).toEqual(scene);
        yield JSON.stringify({ topic: '今天带伞了', beats: first.beats.map((beat: object, i: number) => i ? beat : { ...beat, continuity: edit.event }) });
      });
      const second = await (await request(otherPath, alice, 'POST', { topic: '', sceneId: scene.id, characterId: roleId })).json() as Episode;
      expect(second).toMatchObject({ source: 'model', topic: '今天带伞了' });
      expect(second.snapshot.scene).toEqual(scene);
      expect((await request(`${path}/episodes`, alice, 'POST', { sceneId: 'c'.repeat(32) })).status).toBe(404);
      expect((await request(`${path}/episodes`, alice, 'POST', { characterId: 'c'.repeat(32) })).status).toBe(400);
      expect(second.beats[0].continuity).toBe(edit.event);
      model.mockImplementation(async function* () { yield 'invalid'; });
      expect((await request(`${path}/episodes`, alice, 'POST', {})).status).toBe(502);
      const restarted = new VlogStore(new ConfigService({ VLOG_DATA_DIR: join(dir, 'vlog') }));
      expect(restarted.project(aliceScope, other.id).episodes.map((item) => item.id)).toEqual([second.id]);
      expect(restarted.diary(aliceScope, roleId)).toEqual(recorded);
      expect((await request(`${editPath}?revision=1`, alice, 'DELETE')).status).toBe(200);
      expect(restarted.diary(aliceScope, roleId)).toEqual(recorded);
      expect((await request(`${editPath}/render`, alice)).status).toBe(404);
      expect(purged.pop()).toBe(`/api/projects/agent-run-${first.id}.json`);
    } finally { model.mockRestore(); status.mockRestore(); }
  });

  it('先保存三个候选故事，再只为选中的故事生成可编辑节拍', async () => {
    const root = '/api/vlogs';
    const project = await (await request(root, alice, 'POST', { title: '故事三选一', characterId: roleId })).json() as VlogProject;
    const path = `${root}/${project.id}`;
    const choices = [
      { title: '下班泡茶', story: '我在茶室给自己泡壶茶。', sceneId: scene.id },
      { title: '新茶试喝', story: '我把今天买的茶打开，闻到一点柑橘香。', sceneId: null },
      { title: '雨衣派上用场', story: '下班下雨，我从包里翻出雨衣。', sceneId: null },
    ];
    const beat = { type: 'pov', seconds: 5, scene: '茶室，窗边侧光', action: '低头拍茶叶', line: '我先闻闻。' };
    const model = jest.spyOn(app.get(LlmService), 'streamVlog');
    try {
      model.mockImplementationOnce(async function* (messages) {
        expect(messages[0].content).toContain('第一人称');
        expect(JSON.parse(messages[1].content)).toMatchObject({
          character: { name: '角色甲', look: '短发' }, scenes: [scene], inspiration: '下班',
          memory: { settings: expect.any(Array), recentEvents: expect.any(Array) },
        });
        yield JSON.stringify({ stories: choices });
      });
      expect((await request(`${path}/stories`, bob, 'POST', {})).status).toBe(404);
      const response = await request(`${path}/stories`, alice, 'POST', { inspiration: '下班' });
      expect(response.status).toBe(201);
      const batch = await response.json() as { id: string; stories: unknown[] };
      const detail = await (await request(path, alice)).json() as { project: VlogProject };
      expect(detail.project).toMatchObject({ storyBatch: batch, episodes: [] });
      expect(batch.stories).toEqual(choices.map(({ sceneId, ...story }) => ({ ...story, ...(sceneId && { scene }) })));
      const remove = `${path}/stories/${batch.id}/1`;
      expect((await request(remove, bob, 'DELETE')).status).toBe(404);
      const removed = await request(remove, alice, 'DELETE');
      expect(removed.status).toBe(200);
      const { batch: remaining } = await removed.json() as { batch: { id: string; stories: unknown[] } };
      expect(remaining.id).not.toBe(batch.id);
      expect(remaining.stories).toEqual([batch.stories[0], batch.stories[2]]);
      expect(await (await request(path, alice)).json()).toMatchObject({ project: { storyBatch: remaining } });
      expect((await request(remove, alice, 'DELETE')).status).toBe(409);
      const selection = { storyBatchId: remaining.id, storyIndex: 0 };
      expect((await request(`${path}/episodes`, alice, 'POST', { ...selection, storyIndex: 3 })).status).toBe(400);
      model.mockImplementationOnce(async function* () { yield 'invalid'; });
      expect((await request(`${path}/episodes`, alice, 'POST', selection)).status).toBe(502);
      model.mockImplementationOnce(async function* (messages) {
        expect(JSON.parse(messages[1].content)).toMatchObject({ topic: choices[0].title, story: choices[0].story, scene });
        expect(messages[0].content).not.toContain('第 1 和第 4 段');
        yield JSON.stringify({ beats: [5, 4, 5, 5, 4, 5].map((seconds) => ({ ...beat, seconds })) });
      });
      const drafted = await request(`${path}/episodes`, alice, 'POST', selection);
      expect(drafted.status).toBe(201);
      const episode = await drafted.json() as Episode;
      expect(episode).toMatchObject({ topic: choices[0].title, story: choices[0].story, snapshot: { scene } });
      expect(episode.beats).toHaveLength(6);
      expect(episode.beats.every((item) => item.type === 'pov')).toBe(true);
      expect(episode.beats.map((item) => item.seconds)).toEqual([5, 4, 5, 5, 4, 5]);
      const { seconds: _ignoredSeconds, ...beatFields } = beat;
      expect(episode.beats).toEqual(Array.from({ length: 6 }, () => expect.objectContaining(beatFields)));
      expect((await request(`${path}/episodes/${episode.id}`, alice, 'PUT', { revision: 0, event: '', beats: episode.beats })).status).toBe(200);
      expect((await request(`${path}/episodes`, alice, 'POST', selection)).status).toBe(409);
      const episodePath = `${path}/episodes/${episode.id}`;
      expect((await request(`${episodePath}?revision=1`, bob, 'DELETE')).status).toBe(404);
      expect((await request(`${episodePath}?revision=0`, alice, 'DELETE')).status).toBe(409);
      expect((await request(`${episodePath}?revision=1`, alice, 'DELETE')).status).toBe(200);
      expect(await (await request(path, alice)).json()).toMatchObject({ project: { episodes: [] } });
      expect(model).toHaveBeenCalledTimes(3);
    } finally { model.mockRestore(); }
  });

  it('空白故事可独立保存，失败后可重试，成功时保留手写正文和候选故事', async () => {
    const project = await (await request('/api/vlogs', alice, 'POST', { title: '手写故事', characterId: roleId })).json() as VlogProject;
    const path = `/api/vlogs/${project.id}`;
    const draftPath = `${path}/manual-story`;
    const save = (body: object) => request(draftPath, alice, 'PUT', body);
    const generate = (id: string) => request(`${path}/episodes`, alice, 'POST', { manualStoryId: id });
    const blank = { title: '', story: '' };
    const model = jest.spyOn(app.get(LlmService), 'streamVlog');
    try {
      expect((await request(draftPath, bob, 'PUT', blank)).status).toBe(404);
      const created = await save(blank);
      expect(created.status).toBe(200);
      const draft = await created.json() as { id: string };
      expect(await (await request(path, alice)).json()).toMatchObject({ project: { manualStory: { ...blank, id: draft.id } } });
      expect((await generate(draft.id)).status).toBe(400);
      expect(model).not.toHaveBeenCalled();
      const story = '下班回家路上随手拍';
      const edited = await (await save({ ...draft, title: '', story })).json() as { id: string };
      const candidate = app.get(VlogStore).saveStories(aliceScope, project.id, [{ title: '另一件小事', story: '我去买菜。' }]);
      expect((await save({ ...draft, ...blank })).status).toBe(409);
      expect((await generate(draft.id)).status).toBe(409);
      model.mockImplementationOnce(async function* () { throw new UpstreamError(401); });
      const rejected = await generate(edited.id);
      expect(rejected.status).toBe(502);
      expect(await rejected.json()).toMatchObject({ message: expect.stringContaining('文字模型认证失败（401）') });
      model.mockImplementationOnce(async function* () { yield 'invalid'; });
      expect((await generate(edited.id)).status).toBe(502);
      expect(await (await request(path, alice)).json()).toMatchObject({ project: { manualStory: { ...edited, story } } });
      model.mockImplementationOnce(async function* (messages) {
        expect(JSON.parse(messages[1].content)).toMatchObject({ topic: '', story });
        yield JSON.stringify({ topic: '雨后早餐', beats: Array(6).fill({ type: 'pov', seconds: 5, scene: '窗边', action: '拍窗外' }) });
      });
      const generated = await generate(edited.id);
      expect(generated.status).toBe(201);
      expect(await generated.json()).toMatchObject({ topic: '雨后早餐', story });
      const detail = await (await request(path, alice)).json() as { project: VlogProject };
      expect(detail.project.manualStory).toBeUndefined();
      expect(detail.project.storyBatch).toEqual(candidate);
      expect((await generate(edited.id)).status).toBe(409);
      const another = await (await save(blank)).json() as { id: string };
      expect((await request(`${draftPath}/${another.id}`, alice, 'DELETE')).status).toBe(200);
    } finally { model.mockRestore(); }
  });

  it('逐段生成、重做与合成只操作当前期，下载也检查归属', async () => {
    const engine = app.get((await import('./studio-engine.adapter')).StudioEngineAdapter);
    const handoff = jest.spyOn(engine, 'handoff').mockResolvedValue({ file: '', shotCount: 3, job: null });
    const submitted = jest.spyOn(engine, 'submitVlog').mockImplementation(async (_file, requestId) => ({
      id: requestId, status: 'succeeded', stage: null, progress: null,
    }));
    const status = jest.spyOn(engine, 'previewStatus').mockImplementation(async (id) => ({ id, status: 'succeeded', stage: null, progress: null }));
    const media = jest.spyOn(engine, 'vlogMedia').mockImplementation(async () => new Response('video'));
    try {
      const project = await (await request('/api/vlogs', alice, 'POST', { title: '成片验收', characterId: roleId })).json() as VlogProject;
      const episode = await (await request(`/api/vlogs/${project.id}/episodes`, alice, 'POST', { sceneId: scene.id })).json() as Episode;
      expect(episode.beats.every((beat) => beat.sceneAssetId === scene.id)).toBe(true);
      const path = `/api/vlogs/${project.id}/episodes/${episode.id}`;
      const render = (shot: number | null, redo = false) => request(`${path}/render`, alice, 'POST', { shot, redo, revision: 0 });
      expect((await request(`${path}/render`, bob, 'POST', { shot: 1, revision: 0 })).status).toBe(404);
      expect((await request(`${path}/render`, alice, 'POST', { shot: 1, revision: 9 })).status).toBe(409);
      expect((await render(0)).status).toBe(400);
      expect((await render(4)).status).toBe(400);
      expect((await request(`${path}/video/nope`, alice)).status).toBe(404);
      expect((await render(null)).status).toBe(409);
      for (let i = 1; i <= 3; i++) expect((await render(i)).status).toBe(201);
      deleteStatus = 409;
      expect((await request(`${path}?revision=0`, alice, 'DELETE')).status).toBe(409);
      deleteStatus = 200;
      expect(handoff).toHaveBeenCalledTimes(1);
      const storyboard = handoff.mock.calls[0][0].storyboard as { shots: Array<{ image: string }> };
      expect(storyboard.shots.every((shot) => shot.image.includes(scene.description))).toBe(true);
      expect(submitted).toHaveBeenCalledTimes(3);
      expect((await render(1)).status).toBe(201);
      expect(submitted).toHaveBeenCalledTimes(3);
      expect((await render(null)).status).toBe(201);
      const state = await (await request(`${path}/render`, alice)).json();
      expect(state).toMatchObject({ locked: true, export: { status: 'succeeded' } });
      expect((await request(`${path}/video/download`, bob)).status).toBe(404);
      expect(await (await request(`${path}/video/3`, alice)).text()).toBe('video');
      const response = await request(`${path}/video/download`, alice);
      expect(response.headers.get('content-disposition')).toContain('character-vlog.mp4');
      expect(await response.text()).toBe('video');
      status.mockImplementationOnce(async (id) => ({ id, status: 'queued', stage: null, progress: null }));
      expect((await render(3, true)).status).toBe(409);
      expect((await render(3, true)).status).toBe(201);
      const prompts = await (await request(`${path}/prompts`, alice, 'POST', { beats: episode.beats })).json() as string[];
      expect(prompts[2]).toContain('【本段镜头】');
      expect(submitted).toHaveBeenLastCalledWith(`agent-run-${episode.id}.json`, expect.any(String), 3, true, expect.anything(), aliceScope, prompts[2]);
      expect((await request(`${path}/video/download`, alice)).status).toBe(404);
      expect((await request(`${path}?revision=0`, alice, 'DELETE')).status).toBe(200);
      expect((await request(`${path}/render`, alice)).status).toBe(404);
      expect(purged.pop()).toBe(`/api/projects/agent-run-${episode.id}.json`);
    } finally { deleteStatus = 200; handoff.mockRestore(); submitted.mockRestore(); status.mockRestore(); media.mockRestore(); }
  });

  it('参考图上传经过登录校验，并按当前账号转发原始图片', async () => {
    const url = `${base}/api/characters/local/${roleId}/portrait-reference`;
    const upload = (cookie?: string, bytes = [10, 20, 30]) => fetch(url, {
      method: 'POST', headers: { 'content-type': 'image/png', ...(cookie && { cookie }) },
      body: new Uint8Array(bytes),
    });
    expect((await upload()).status).toBe(401);
    const response = await upload(alice);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ type: 'image/png', bytes: [10, 20, 30] });
    expect((await upload(alice, [1])).status).toBe(400);
    expect((await upload(alice, [2])).status).toBe(400);
    const invalid = await fetch(url, { method: 'POST', headers: { cookie: alice } });
    expect(invalid.status).toBe(400);
    const badImage = await fetch(url, {
      method: 'POST', headers: { cookie: alice, 'content-type': 'image/png' }, body: new Uint8Array(5 * 1024 * 1024 + 1),
    });
    expect(badImage.status).toBe(413);

    expect((await fetch(`${base}/api/character-refs`)).status).toBe(401);
    const refsRes = await request('/api/character-refs?category=face', alice);
    expect(refsRes.status).toBe(200);
    expect(await refsRes.json()).toMatchObject({ total: 1, items: [{ id: 'face/f001.png' }] });
    const refImgRes = await request(`/api/character-refs/image?id=${encodeURIComponent('face/f001.png')}&thumb=1`, alice);
    expect(refImgRes.status).toBe(200);
    expect(await refImgRes.text()).toBe('ref-thumb');

    const libRefRes = await request(`/api/characters/local/${roleId}/portrait-reference?view=half`, alice, 'POST', { refId: 'face/f001.png' });
    expect(libRefRes.status).toBe(201);
    expect(await libRefRes.json()).toMatchObject({ status: 'queued', refId: 'face/f001.png' });
    expect((await request(`/api/characters/local/${roleId}/portrait-reference`, alice, 'POST', { refId: '../bad.png' })).status).toBe(400);
    expect((await request(`/api/characters/local/${roleId}/portrait-reference`, alice, 'POST', {})).status).toBe(400);
  });

  it('托管角色库可连续上传十个角度并读取各自的图片', async () => {
    const rolePath = `/api/characters/local/${roleId}`;
    const mediaPath = `/files/_characters/${aliceScope}/${roleId}`;
    const views = ['half', 'slight-left', 'three-quarter-left', 'three-quarter-right', 'side', 'profile-right',
      'full', 'full-side-left', 'full-side-right', 'full-back'];
    for (const view of views) {
      const upload = await fetch(`${base}${rolePath}/portrait-upload?view=${view}`, {
        method: 'PUT', headers: { cookie: alice, 'content-type': 'image/png' }, body: new Uint8Array([10]),
      });
      expect(upload.status).toBe(200);
      const filename = view === 'half' ? 'portrait.png' : `portrait-${view}.png`;
      expect(await (await request(`${mediaPath}/${filename}`, alice)).text()).toBe('media');
    }
    expect((await request(`${rolePath}/portrait?view=full-back`, alice, 'POST', {})).status).toBe(201);
    expect((await request(`${rolePath}/portrait?view=unknown`, alice, 'POST', {})).status).toBe(400);
    expect((await request(`${mediaPath}/portrait-full-back.png`, bob)).status).toBe(404);
    expect((await request(`${mediaPath}/portrait-unknown.png`, alice)).status).toBe(404);
  });

  it('登录后只列出自己的项目；所有项目、任务、素材入口都检查所属账号', async () => {
    const file = `/files/agent/${a.file.slice(0, -5)}/preview.mp4?download=1`;
    expect((await request('/api/storyboards')).status).toBe(401);
    expect(await (await request('/api/storyboards', alice)).json()).toEqual([{ file: a.file }]);
    expect(await (await request('/api/storyboards', bob)).json()).toEqual([{ file: b.file }]);
    expect(await (await request('/api/jobs', bob)).json()).toEqual([]);
    expect(a.file).not.toBe(b.file);
    for (const [path, method = 'GET'] of [
      [`/runs/${a.id}`], [`/runs/${a.id}/preview`, 'POST'], [`/runs/${a.id}/retry`, 'POST'],
      [`/runs/${a.id}/stream`, 'POST'], [`/api/projects/${a.file}`], [`/api/storyboards/${a.file}`],
      [`/api/storyboards/${a.file}`, 'PUT'], [`/api/projects/${a.file}/subtitles.vtt`],
      [`/api/projects/${a.file}/runs/report`], [`/api/jobs/${job}`], [`/api/jobs/${job}/cancel`, 'POST'], [file],
    ]) {
      const body = path.endsWith('/retry') ? { retryOf: a.updatedAt } : {};
      expect((await request(path, bob, method, method === 'GET' ? undefined : body)).status).toBe(404);
    }
    expect((await request('/runs', bob, 'POST', { requestId: a.id, story: '另一个账号提交的独立测试故事。' })).status).toBe(404);
    expect((await request(file)).status).toBe(401);
    const video = await request(file, alice, 'GET', undefined, { range: 'bytes=0-3' });
    expect(video.status).toBe(206);
    expect(video.headers.get('content-range')).toBe('bytes 0-3/8');
    expect(video.headers.get('content-disposition')).toContain('attachment');
    expect(video.headers.get('cache-control')).toBe('no-store');
    expect(await video.text()).toBe('test');
  });

  it('GET /api/jobs 转发并钳制 limit 参数，同时保持账号隔离', async () => {
    expect((await request('/api/jobs?limit=200')).status).toBe(401);

    jobQueries.length = 0;
    const defaultRes = await request('/api/jobs', alice);
    expect(defaultRes.status).toBe(200);
    expect(await defaultRes.json()).toEqual([{ id: job, project: a.file }]);
    const defaultParams = new URL(jobQueries.pop()!, 'http://127.0.0.1').searchParams;
    expect(defaultParams.getAll('project')).toEqual([a.file]);
    expect(defaultParams.has('limit')).toBe(false);

    const limitRes = await request('/api/jobs?limit=200', alice);
    expect(limitRes.status).toBe(200);
    expect(await limitRes.json()).toEqual([{ id: job, project: a.file }]);
    const limitParams = new URL(jobQueries.pop()!, 'http://127.0.0.1').searchParams;
    expect(limitParams.getAll('project')).toEqual([a.file]);
    expect(limitParams.get('limit')).toBe('200');

    const bobRes = await request('/api/jobs?limit=200', bob);
    expect(bobRes.status).toBe(200);
    expect(await bobRes.json()).toEqual([]);
    const bobParams = new URL(jobQueries.pop()!, 'http://127.0.0.1').searchParams;
    expect(bobParams.getAll('project')).toEqual([b.file]);
    expect(bobParams.get('limit')).toBe('200');

    for (const [raw, expected] of [['0', '1'], ['999', '500'], ['abc', null], ['-5', null]] as const) {
      const res = await request(`/api/jobs?limit=${encodeURIComponent(raw)}`, alice);
      expect(res.status).toBe(200);
      const params = new URL(jobQueries.pop()!, 'http://127.0.0.1').searchParams;
      expect(params.get('limit')).toBe(expected);
    }
  });

  it('本地引用不会传入引擎，退出后会话失效', async () => {
    const path = `/api/storyboards/${a.file}`;
    const data = { title: '分镜修改', characters: { a: { look: '人物外貌', ref: 'local.png' } }, shots: [{ id: 1, image: '{a}' }] };
    const allowed = await request(path, alice, 'PUT', { data });
    expect(allowed.status).toBe(200);
    expect(JSON.stringify(await allowed.json())).not.toContain('local.png');
    expect((await request(path, alice, 'PUT', { data }, { origin: 'http://example.test' })).status).toBe(401);
    expect(await (await request('/api/characters/local', alice)).json()).toEqual([expect.objectContaining({ id: roleId, name: '角色甲' })]);
    expect(await (await request('/api/characters/local', bob)).json()).toEqual([]);
    const rolePath = `/api/characters/local/${roleId}`;
    expect((await request('/api/characters/local', alice, 'POST', { name: '甲' })).status).toBe(201);
    expect((await request(rolePath, alice, 'PUT', { name: '乙' })).status).toBe(200);
    expect((await request(`${rolePath}/portrait`, alice, 'POST', {})).status).toBe(201);
    expect((await request(`${rolePath}/sample`, alice, 'POST', { line: '测试' })).status).toBe(201);
    expect((await request(`${rolePath}/unknown`, alice, 'POST', {})).status).toBe(404);
    expect((await request('/api/characters/local/invalid/portrait', alice, 'POST', {})).status).toBe(404);
    expect((await request(`${rolePath}/jobs/${job}`, alice)).status).toBe(200);
    expect((await request(`${rolePath}/jobs/invalid`, alice)).status).toBe(404);
    expect((await request(`/files/_characters/${aliceScope}/${roleId}/portrait.png`, bob)).status).toBe(404);
    expect((await request(`/files/_characters/${aliceScope}/${roleId}/profile.json`, alice)).status).toBe(404);
    expect(await (await request(`/files/_characters/${aliceScope}/${roleId}/sample.wav`, alice)).text()).toBe('media');
    expect(await (await request(`/files/_characters/${aliceScope}/${roleId}/portrait.png`, alice)).text()).toBe('media');
    const alias = `role_${roleId}`;
    const bound = { ...data, characters: { [alias]: { look: '角色外貌', library_id: roleId } }, shots: [{ id: 1, image: 'test', speaker: alias }] };
    expect((await request(`/runs/${a.id}/storyboard`, alice, 'PUT', { data: bound })).status).toBe(200);
    expect((await request(`/runs/${a.id}/storyboard`, alice, 'PUT', { data: { ...bound, characters: { bad: { look: '甲', library_id: roleId } } } })).status).toBe(400);
    expect((await request(`/runs/${a.id}/storyboard`, alice, 'PUT', { data: { ...bound, shots: [{ id: 1, image: 'test', speaker: 'missing' }] } })).status).toBe(400);
    expect((await request(`/runs/${a.id}`, bob, 'DELETE')).status).toBe(404);
    expect(purged).toEqual([]);
    for (const [upstream, expected] of [[409, 409], [400, 400], [500, 502]]) {
      deleteStatus = upstream;
      expect((await request(`/runs/${a.id}`, alice, 'DELETE')).status).toBe(expected);
    }
    deleteStatus = 200;
    expect((await request(`/runs/${a.id}`, alice, 'DELETE')).status).toBe(200);
    expect(purged).toEqual([`/api/projects/${a.file}`]);
    expect((await request(`/runs/${a.id}`, alice)).status).toBe(404);
    expect((await request(`/runs/${b.id}`, bob)).status).toBe(200);
    // 音色参考音频上传、捏音色与参考干声读取在登出前验证
    const refUrl = `/api/assets/local/voices/${voiceId}/reference`;
    const wav = new Uint8Array([82, 73, 70, 70, 0, 0, 0, 0]);
    const uploaded = await fetch(base + refUrl, {
      method: 'PUT',
      headers: { cookie: alice, 'content-type': 'audio/wav' },
      body: wav,
    });
    expect(uploaded.status).toBe(200);
    expect(await uploaded.json()).toMatchObject({ id: voiceId, mode: 'clone', type: 'audio/wav', size: wav.length });

    const badMime = await fetch(base + refUrl, {
      method: 'PUT',
      headers: { cookie: alice, 'content-type': 'text/plain' },
      body: wav,
    });
    expect(badMime.status).toBe(400);

    const designRes = await request(`/api/assets/local/voices/${voiceId}/design`, alice, 'POST', {
      design_prompt: '温柔女声',
      ref_text: '样句',
      lang_code: 'chinese',
    });
    expect(designRes.status).toBe(201);
    expect(await designRes.json()).toEqual({ id: job, status: 'queued' });

    expect(await (await request(`/files/_assets/${aliceScope}/voices/${voiceId}/ref.wav`, alice)).text()).toBe('ref-wav');
    expect((await request(`/files/_assets/${aliceScope}/voices/${voiceId}/ref.wav`, bob)).status).toBe(404);

    const { renderStoryboard } = await import('../vlog/vlog-prompt');
    const baseEpisode: Episode = {
      id: 'ep-1',
      revision: 1,
      topic: '克隆音色 Vlog',
      event: '日常',
      source: 'demo',
      filmingStyle: '自然手持',
      snapshot: {
        character: {
          id: roleId,
          name: '女主',
          look: 'young woman',
          voice: '',
          emotion: '',
          voice_id: voiceId,
          voice_name: '温柔自定义声线',
          voice_mode: 'clone',
          voice_ref: `/files/_assets/${aliceScope}/voices/${voiceId}/ref.wav?v=123`,
          voice_ref_text: '参考样句文本',
          portrait: null,
        },
        diary: { version: 1, entries: [] },
      },
      beats: [{
        type: 'selfie',
        seconds: 4,
        scene: 'By window',
        detail: 'Morning light',
        action: 'Smiles at camera',
        line: '早上好',
        sound: 'Quiet room',
        continuity: '',
      }],
      createdAt: '2026-01-01T00:00:00Z',
    };
    const sb = renderStoryboard(baseEpisode, aliceScope, 'zh');
    expect(sb.defaults).toEqual({
      voice: '温柔自定义声线',
      voice_ref: `output/_assets/${aliceScope}/voices/${voiceId}/ref.wav`,
      voice_ref_text: '参考样句文本',
      language: 'zh',
    });

    const crossEpisode: Episode = {
      ...baseEpisode,
      snapshot: {
        ...baseEpisode.snapshot,
        character: {
          ...baseEpisode.snapshot.character,
          voice_ref: `/files/_assets/${'f'.repeat(64)}/voices/${voiceId}/ref.wav`,
        },
      },
    };
    expect(renderStoryboard(crossEpisode, aliceScope, 'zh').defaults).toEqual({ voice: '', language: 'zh' });

    expect((await request('/session/logout', alice, 'POST')).status).toBe(201);
    expect((await request(path, alice)).status).toBe(401);
  });
});
