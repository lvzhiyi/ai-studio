import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppModule } from '../app.module';
import { configureApp } from '../app.setup';
import { DancePoolStore } from './dance-pool.store';

describe('动作选材池（Dance Pool）与一键转入复刻', () => {
  let engine: Server;
  let app: NestExpressApplication;
  let base: string;
  let dir: string;
  const savedEnv: Record<string, string | undefined> = {};
  const charId = 'a'.repeat(32);
  const charId2 = 'c'.repeat(32);
  const sceneId = 'b'.repeat(32);
  const fakeMp4 = Buffer.from('00000018667479706d703432', 'hex');

  let lastBatch: { batchId: string; items: Array<{ id: string; url: string }> } | null = null;
  let batchPolls = 0;
  const promotedCalls: Array<{ itemId: string; projectId: string }> = [];
  const deletedPoolIds: string[] = [];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'studio-dance-pool-'));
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

        if (request.method === 'GET' && path === '/api/characters/local') {
          res.end(JSON.stringify([
            { id: charId, name: '姜玲', look: 'Black hair', voice: 'Serena', emotion: '', portrait: null },
            { id: charId2, name: '林霞', look: 'Long hair', voice: 'Serena', emotion: '', portrait: null },
          ]));
          return;
        }
        if (request.method === 'GET' && path === '/api/assets/local/scenes') {
          res.end(JSON.stringify([{ id: sceneId, name: '极简灰墙练舞角', description: 'Warm gray wall' }]));
          return;
        }
        if (request.method === 'POST' && path === '/api/dance-pool/local/import-urls') {
          lastBatch = JSON.parse(raw.toString('utf8'));
          res.statusCode = 201;
          res.end(JSON.stringify({ id: 'pool-job-1', status: 'queued', stage: null, progress: null }));
          return;
        }
        if (request.method === 'GET' && path.startsWith('/api/dance-pool/local/import-batch/')) {
          batchPolls += 1;
          res.end(JSON.stringify({
            batchId: lastBatch?.batchId,
            items: (lastBatch?.items ?? []).map((it) => it.url.endsWith('/unavailable') ? {
              ...it,
              status: 'failed',
              error: '视频下载失败',
            } : ({
              id: it.id,
              url: it.url,
              status: 'ready',
              analysis: {
                title: 'IG 轻动作参考',
                verdict: 'pass',
                score: 95,
                warnings: [],
                metrics: {
                  durationSec: 11.5,
                  origDurationSec: 11.5,
                  origWidth: 1080,
                  origHeight: 1920,
                  width: 720,
                  height: 1280,
                  fps: 30,
                  sceneCuts: 0,
                  hasDarkFlash: false,
                  faceChecked: true,
                  faceCoverage: 1.0,
                  maxFaces: 1,
                  avgFaceHeight: 0.16,
                  sourceHasAudio: true,
                },
              },
            })),
          }));
          return;
        }
        if (request.method === 'PUT' && /^\/api\/dance-pool\/local\/[^/]+\/upload$/.test(path)) {
          const id = path.split('/')[4];
          res.end(JSON.stringify({
            id,
            title: '本地参考',
            verdict: 'warn',
            score: 85,
            warnings: ['检测到 1 次切镜，建议预览确认画面衔接'],
            metrics: {
              durationSec: 9.0,
              origDurationSec: 9.0,
              origWidth: 720,
              origHeight: 1280,
              width: 720,
              height: 1280,
              fps: 30,
              sceneCuts: 1,
              hasDarkFlash: false,
              faceChecked: false,
              faceCoverage: null,
              maxFaces: null,
              avgFaceHeight: null,
              sourceHasAudio: false,
            },
          }));
          return;
        }
        if (request.method === 'POST' && /^\/api\/dance-pool\/local\/[^/]+\/promote\/[^/]+$/.test(path)) {
          const parts = path.split('/');
          promotedCalls.push({ itemId: parts[4], projectId: parts[6] });
          res.end(JSON.stringify({
            durationSec: 11.5,
            width: 720,
            height: 1280,
            fps: 30,
            hasAudio: false,
            warnings: [],
          }));
          return;
        }
        if (request.method === 'GET' && /^\/api\/dance-pool\/local\/[^/]+\/media\/normalized\.mp4$/.test(path)) {
          res.setHeader('Content-Type', 'video/mp4');
          res.end(fakeMp4);
          return;
        }
        if (request.method === 'DELETE' && /^\/api\/dance-pool\/local\/[^/]+$/.test(path)) {
          deletedPoolIds.push(path.split('/')[4]);
          res.end(JSON.stringify({ deleted: true }));
          return;
        }
        res.statusCode = 404;
        res.end('{}');
      });
    });

    await new Promise<void>((resolve) => engine.listen(0, '127.0.0.1', resolve));
    const addr = engine.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    process.env.ENGINE_BASE_URL = `http://127.0.0.1:${port}`;

    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    configureApp(app);
    await app.init();
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
  });

  afterAll(async () => {
    await app?.close();
    await new Promise<void>((resolve) => engine.close(() => resolve()));
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });

  it('批量导入链接去重、状态同步、一键转入复刻项目、流式预览与删除', async () => {
    // 1. Reject disallowed host
    const badRes = await fetch(`${base}/api/dance-pool/import-urls`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls: ['https://127.0.0.1/reel/abc'] }),
    });
    expect(badRes.status).toBe(400);

    // 2. Import 1 valid IG link + duplicate query variant in same batch
    const importRes = await fetch(`${base}/api/dance-pool/import-urls`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        urls: [
          'https://www.instagram.com/reel/Cxyz123/?igsh=abc',
          'https://www.instagram.com/reel/Cxyz123/?utm_source=ig',
        ],
      }),
    });
    expect(importRes.status).toBe(201);
    const imported = await importRes.json() as {
      created: Array<{ id: string; sourceUrl: string; status: string }>;
      skipped: Array<{ url: string; reason: string }>;
      job: { id: string } | null;
    };
    expect(imported.created).toHaveLength(1);
    expect(imported.created[0].sourceUrl).toBe('https://www.instagram.com/reel/Cxyz123');
    expect(imported.skipped).toHaveLength(1);
    expect(imported.job?.id).toBe('pool-job-1');

    // 3. Second import of same URL skips without creating duplicates
    const dupRes = await fetch(`${base}/api/dance-pool/import-urls`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls: ['https://www.instagram.com/reel/Cxyz123'] }),
    });
    expect(dupRes.status).toBe(201);
    const dupBody = await dupRes.json() as { created: unknown[]; skipped: unknown[]; job: null };
    expect(dupBody.created).toHaveLength(0);
    expect(dupBody.skipped).toHaveLength(1);
    expect(dupBody.job).toBeNull();

    const itemId = imported.created[0].id;
    const updateVlog = (isVlog: unknown) => fetch(`${base}/api/dance-pool/${itemId}/vlog`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isVlog }),
    });
    expect((await updateVlog('true')).status).toBe(400);
    const marked = await updateVlog(true);
    expect(marked.status).toBe(200);
    expect(await marked.json()).toMatchObject({ id: itemId, isVlog: true });

    // 4. List reconciles batch status from engine to ready and keeps the Vlog label.
    const listRes = await fetch(`${base}/api/dance-pool`);
    expect(listRes.status).toBe(200);
    const items = await listRes.json() as Array<{ id: string; status: string; verdict?: string; score?: number }>;
    expect(batchPolls).toBeGreaterThanOrEqual(1);
    const readyItem = items.find((i) => i.id === itemId)!;
    expect(readyItem).toMatchObject({ isVlog: true, sourcePlatform: 'instagram' });
    expect(readyItem.status).toBe('ready');
    expect(readyItem.verdict).toBe('pass');
    expect(readyItem.score).toBe(95);
    const unmarked = await updateVlog(false);
    expect(unmarked.status).toBe(200);
    expect(await unmarked.json()).toMatchObject({ verdict: 'pass', score: 95 });
    const reloaded = await (await fetch(`${base}/api/dance-pool`)).json() as Array<{ id: string }>;
    expect(reloaded.find((i) => i.id === itemId)).not.toHaveProperty('isVlog');

    // 5. Promote ready item into new dance-clone project with empty body (defaults to first role)
    const promoRes = await fetch(`${base}/api/dance-pool/${itemId}/promote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(promoRes.status).toBe(201);
    const promo = await promoRes.json() as {
      project: { id: string; characterId: string; keepAudio: string; reference?: { hasAudio: boolean; durationSec: number } };
      item: { promotedProjectId?: string };
    };
    expect(promo.project.characterId).toBe(charId);
    expect(promo.project.keepAudio).toBe('none');
    expect(promo.project.reference?.hasAudio).toBe(false);
    expect(promo.project.reference?.durationSec).toBe(11.5);
    expect(promo.item.promotedProjectId).toBe(promo.project.id);
    expect(promotedCalls).toEqual([{ itemId, projectId: promo.project.id }]);

    // 5b. Switch character & scene on the dance-clone project in workspace
    const updRes = await fetch(`${base}/api/dance-clone/${promo.project.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ characterId: charId2, sceneId }),
    });
    expect(updRes.status).toBe(200);
    const updatedProj = await updRes.json() as { characterId: string; characterName: string; sceneId?: string };
    expect(updatedProj.characterId).toBe(charId2);
    expect(updatedProj.characterName).toBe('林霞');
    expect(updatedProj.sceneId).toBe(sceneId);

    // 6. Local upload + apply pool item to existing project + media stream + delete
    const upRes = await fetch(`${base}/api/dance-pool/upload?title=local_clip`, {
      method: 'POST',
      headers: { 'Content-Type': 'video/mp4' },
      body: fakeMp4,
    });
    expect(upRes.status).toBe(201);
    const uploaded = await upRes.json() as { id: string; verdict: string; score: number };
    expect(uploaded).toMatchObject({ sourcePlatform: 'local' });
    expect(uploaded.verdict).toBe('warn');
    expect(uploaded.score).toBe(85);

    const applyRes = await fetch(`${base}/api/dance-pool/${uploaded.id}/promote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: promo.project.id }),
    });
    expect(applyRes.status).toBe(201);
    const applied = await applyRes.json() as { project: { id: string }; item: { promotedProjectId?: string } };
    expect(applied.project.id).toBe(promo.project.id);
    expect(applied.item.promotedProjectId).toBe(promo.project.id);

    const mediaRes = await fetch(`${base}/api/dance-pool/${itemId}/media/normalized.mp4`);
    expect(mediaRes.status).toBe(200);
    expect(Buffer.from(await mediaRes.arrayBuffer())).toEqual(fakeMp4);

    const delRes = await fetch(`${base}/api/dance-pool/${itemId}`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    expect(deletedPoolIds).toContain(itemId);
  });

  it('通过上传记录抖音原帖来源，同时沿用旧素材的作品链接识别平台', async () => {
    const store = app.get(DancePoolStore);
    const tiktok = store.create('local', {
      title: '已有的 TikTok 素材',
      sourceType: 'url',
      sourceUrl: 'https://vm.tiktok.com/example',
      status: 'ready',
    });
    const upload = (sourceUrl: string) => fetch(
      `${base}/api/dance-pool/upload?sourceUrl=${encodeURIComponent(sourceUrl)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'video/mp4' },
        body: fakeMp4,
      },
    );

    expect((await upload('https://douyin.com.example.com/video/123456')).status).toBe(400);
    const response = await upload('https://v.douyin.com/Example12/?share_token=example');
    expect(response.status).toBe(201);
    const item = await response.json() as { id: string };
    expect(item).toMatchObject({
      sourceType: 'upload',
      sourcePlatform: 'douyin',
      sourceUrl: 'https://v.douyin.com/Example12',
    });
    const list = await (await fetch(`${base}/api/dance-pool`)).json() as unknown[];
    expect(list).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: item.id, sourcePlatform: 'douyin' }),
      expect.objectContaining({ id: tiktok.id, sourcePlatform: 'tiktok' }),
    ]));
  });

  it('清理新旧拉取失败的记录与媒体目录，保留同批成功的素材', async () => {
    const store = app.get(DancePoolStore);
    const legacy = store.create('local', {
      title: '旧的失败项',
      sourceType: 'url',
      status: 'failed',
    });
    const failedUrl = 'https://www.instagram.com/reel/unavailable';
    const importResponse = await fetch(`${base}/api/dance-pool/import-urls`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls: [failedUrl, 'https://www.instagram.com/reel/working'] }),
    });
    expect(importResponse.status).toBe(201);
    const { created: [failed, ready] } = await importResponse.json() as { created: Array<{ id: string }> };

    const responses = await Promise.all([
      fetch(`${base}/api/dance-pool`),
      fetch(`${base}/api/dance-pool`),
    ]);
    for (const response of responses) {
      expect(response.status).toBe(200);
      const items = await response.json() as Array<{ id: string; status: string; score?: number }>;
      expect(items.map((item) => item.id)).not.toContain(legacy.id);
      expect(items.map((item) => item.id)).not.toContain(failed.id);
      expect(items).toContainEqual(expect.objectContaining({ id: ready.id, status: 'ready', score: 95 }));
    }
    expect(store.list('local').map((item) => item.id)).not.toContain(failed.id);
    expect(store.list('local').map((item) => item.id)).not.toContain(legacy.id);
    expect(deletedPoolIds).toEqual(expect.arrayContaining([legacy.id, failed.id]));
    expect(deletedPoolIds).not.toContain(ready.id);
  });
});
