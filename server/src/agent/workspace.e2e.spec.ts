import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppModule } from '../app.module';
import { configureApp } from '../app.setup';
import { addAccount } from '../auth/accounts';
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
    engine = createServer((req, res) => {
      const path = req.url?.split('?')[0];
      if (path?.startsWith('/files/')) {
        expect(path).toBe(`/files/agent/${a.file.slice(0, -5)}/preview.mp4`);
        res.writeHead(206, { 'Content-Range': 'bytes 0-3/8', 'Accept-Ranges': 'bytes', 'Content-Length': 4 });
        res.end('test');
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      if (path === '/api/storyboards') res.end(JSON.stringify([{ file: a.file }, { file: b.file }]));
      else if (path === '/api/jobs') res.end(JSON.stringify([{ id: job, project: a.file }]));
      else if (path?.startsWith(`/api/jobs/${job}`)) res.end(JSON.stringify({ id: job, project: a.file }));
      else if (path?.startsWith('/api/storyboards/') && req.method === 'PUT') {
        let data = '';
        req.on('data', (chunk) => { data += chunk; });
        req.on('end', () => res.end(data));
      } else res.end(JSON.stringify({ file: a.file }));
    });
    await new Promise<void>((resolve) => engine.listen(0, '127.0.0.1', resolve));
    process.env.ENGINE_BASE_URL = `http://127.0.0.1:${(engine.address() as { port: number }).port}`;
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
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
    for (const key of ['STUDIO_MANAGED', 'ACCOUNT_DATA_DIR', 'ENGINE_BASE_URL']) delete process.env[key];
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

  it('本地引用不会传入引擎，退出后会话失效', async () => {
    const path = `/api/storyboards/${a.file}`;
    const data = { title: '分镜修改', characters: { a: { look: '人物外貌', ref: 'local.png' } }, shots: [{ id: 1, image: '{a}' }] };
    const allowed = await request(path, alice, 'PUT', { data });
    expect(allowed.status).toBe(200);
    expect(JSON.stringify(await allowed.json())).not.toContain('local.png');
    expect((await request(path, alice, 'PUT', { data }, { origin: 'http://example.test' })).status).toBe(401);
    expect((await request('/session/logout', alice, 'POST')).status).toBe(201);
    expect((await request(path, alice)).status).toBe(401);
  });
});
