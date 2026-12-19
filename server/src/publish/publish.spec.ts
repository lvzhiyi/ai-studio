import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { getStorageToken, ThrottlerStorageService } from '@nestjs/throttler';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppModule } from '../app.module';
import { configureApp } from '../app.setup';
import { DanceCloneStore } from '../dance/dance-clone.store';
import { VlogStore, type Character } from '../vlog/vlog.store';
import { PLATFORM_SPECS, PlatformSpecValidator } from './platform-spec.validator';
import type { PublishMediaAsset, PublishPack, PublishPlatformVariant } from './publish.types';

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);
const FAKE_MP4 = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex');
const FAKE_M4A = Buffer.from('00000018667479704d344120000000004d34412069736f6d', 'hex');

describe('PublishModule（P0-5 & 发布中心 Phase 1）', () => {
  describe('PlatformSpecValidator 7 平台规则校验', () => {
    const validator = new PlatformSpecValidator();
    const baseVideo: PublishMediaAsset = {
      id: 'vid-1',
      role: 'master_video',
      relPath: 'agent/agent-run-1/preview.mp4',
      mimeType: 'video/mp4',
      width: 1080,
      height: 1920,
      durationSec: 18,
      fps: 30,
      sizeBytes: 2048,
    };

    function makeVariant(platform: PublishPlatformVariant['platform'], patch: Partial<PublishPlatformVariant> = {}): PublishPlatformVariant {
      const spec = PLATFORM_SPECS[platform];
      return {
        id: 'var-1',
        platform,
        accessMode: 'manual_pack',
        mediaKind: 'video',
        language: spec.defaultLanguage,
        title: '橘座今天早饭晚了三分钟',
        caption: '今天认真监工的一天。',
        hashtags: ['萌宠日常', '橘猫', 'Vlog'],
        expectedCoverRatio: spec.recommendedCoverRatio,
        videoAssetId: 'vid-1',
        validation: { passed: true, errors: [], warnings: [] },
        status: 'draft',
        updatedAt: '2026-12-12T00:00:00.000Z',
        ...patch,
      };
    }

    it('校验视频号 6-16 字短标题与 3s 时长', () => {
      expect(validator.validateVariant(makeVariant('channels_video', { title: '太短了' }), [baseVideo]).passed).toBe(false);
      expect(validator.validateVariant(makeVariant('channels_video', { title: '这个视频号短标题超过了十六个字的限制' }), [baseVideo]).passed).toBe(false);
      expect(validator.validateVariant(makeVariant('channels_video', { title: '橘猫早饭晚了三分钟' }), [baseVideo]).passed).toBe(true);
      expect(validator.validateVariant(makeVariant('channels_video', { title: '橘猫早饭晚了三分钟' }), [{ ...baseVideo, durationSec: 2 }]).passed).toBe(false);
    });

    it('校验抖音 <= 30 字标题与 <= 5 个标签', () => {
      expect(validator.validateVariant(makeVariant('douyin', { title: '一'.repeat(31) }), [baseVideo]).passed).toBe(false);
      expect(validator.validateVariant(makeVariant('douyin', { hashtags: ['1', '2', '3', '4', '5', '6'] }), [baseVideo]).passed).toBe(false);
      expect(validator.validateVariant(makeVariant('douyin', { title: '刚刚好三十个字以内的抖音标题' }), [baseVideo]).passed).toBe(true);
    });

    it('校验小红书 <= 20 字标题、含话题正文 <= 1000 字及 <15s 黄牌提示', () => {
      expect(validator.validateVariant(makeVariant('xiaohongshu', { title: '超过二十个字的小红书标题绝对不能通过校验测试' }), [baseVideo]).passed).toBe(false);
      const shortWarn = validator.validateVariant(
        makeVariant('xiaohongshu', { title: '十个字的小红书标题' }),
        [{ ...baseVideo, durationSec: 10 }],
      );
      expect(shortWarn.passed).toBe(true);
      expect(shortWarn.warnings.some((w) => w.includes('15'))).toBe(true);
      const longBody = validator.validateVariant(
        makeVariant('xiaohongshu', { title: '合规标题', caption: '文'.repeat(995), hashtags: ['标签很长测试'] }),
        [baseVideo],
      );
      expect(longBody.passed).toBe(false);
    });

    it('校验快手与 B 站规则', () => {
      expect(validator.validateVariant(makeVariant('kuaishou', { title: '一'.repeat(31) }), [baseVideo]).passed).toBe(false);
      const ksWarn = validator.validateVariant(makeVariant('kuaishou', { caption: '字'.repeat(120) }), [baseVideo]);
      expect(ksWarn.passed).toBe(true);
      expect(ksWarn.warnings.some((w) => w.includes('100'))).toBe(true);

      expect(validator.validateVariant(makeVariant('bilibili', { title: 'B'.repeat(81) }), [baseVideo]).passed).toBe(false);
      expect(validator.validateVariant(makeVariant('bilibili', { hashtags: Array.from({ length: 11 }, (_, i) => `t${i}`) }), [baseVideo]).passed).toBe(false);
    });

    it('校验 YouTube Shorts 禁 <>、时长<=180s、竖屏要求与 TikTok UTF-16 <= 2200', () => {
      expect(validator.validateVariant(makeVariant('youtube_shorts', { title: 'Bad <script> title' }), [baseVideo]).passed).toBe(false);
      expect(validator.validateVariant(makeVariant('youtube_shorts', { title: 'Clean Shorts' }), [{ ...baseVideo, durationSec: 185 }]).passed).toBe(false);
      expect(validator.validateVariant(makeVariant('youtube_shorts', { title: 'Clean Shorts' }), [{ ...baseVideo, width: 1920, height: 1080 }]).passed).toBe(false);
      expect(validator.validateVariant(makeVariant('youtube_shorts', { title: 'Clean Shorts' }), [baseVideo]).passed).toBe(true);

      const overTikTok = validator.validateVariant(makeVariant('tiktok', { title: 'Hi', caption: '😀'.repeat(1102) }), [baseVideo]);
      expect(overTikTok.passed).toBe(false);
    });
  });

  describe('HTTP 端到端链路与流式 ZIP 导出', () => {
    let dir: string;
    let engine: Server;
    let llmServer: Server;
    let app: NestExpressApplication;
    let baseUrl: string;
    let vlogStore: VlogStore;
    let danceStore: DanceCloneStore;
    let llmMode: 'ok' | 'down' = 'ok';
    let transcodeDone = false;

    const envKeys = [
      'ENGINE_BASE_URL',
      'RUN_DATA_DIR',
      'VLOG_DATA_DIR',
      'DANCE_DATA_DIR',
      'PUBLISH_DATA_DIR',
      'COST_DATA_DIR',
      'MODEL_DATA_DIR',
      'LOCAL_LLM_BASE_URL',
      'LOCAL_LLM_MODEL',
      'VLOG_LLM_BASE_URL',
      'VLOG_LLM_MODEL',
      'LLM_API_KEY',
      'LLM_BASE_URL',
      'LLM_MODEL',
      'LLM_DEMO_MODE',
      'RATE_LIMIT_PER_MINUTE',
    ];
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

    beforeAll(async () => {
      dir = await mkdtemp(join(tmpdir(), 'studio-publish-'));
      const enginePortPromise = new Promise<number>((resolve) => {
        engine = createServer((req, res) => {
          const urlPath = req.url?.split('?')[0] ?? '';
          const chunks: Buffer[] = [];
          req.on('data', (c) => chunks.push(c));
          req.on('end', () => {
            const rawBody = Buffer.concat(chunks).toString('utf8');
            const parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

            if (req.method === 'POST' && urlPath === '/api/media/probe') {
              const rel = String(parsed.sourceRelPath || '');
              res.setHeader('Content-Type', 'application/json');
              if (rel.endsWith('preview.mp4') || rel.endsWith('final.mp4') || rel.includes('video_1080x1920.mp4')) {
                const is1080 = rel.includes('1080x1920') || rel.endsWith('preview.mp4');
                res.end(JSON.stringify({
                  kind: 'video',
                  relPath: rel,
                  width: is1080 ? 1080 : 720,
                  height: is1080 ? 1920 : 1280,
                  durationSec: 18.2,
                  fps: 30,
                  bitrateKbps: 6000,
                  videoCodec: 'h264',
                  audioCodec: 'aac',
                  audioSampleRate: 48000,
                  hasAudio: true,
                  sizeBytes: FAKE_MP4.length,
                }));
                return;
              }
              if (rel.endsWith('reference_audio.m4a')) {
                res.end(JSON.stringify({
                  kind: 'audio',
                  relPath: rel,
                  durationSec: 18.2,
                  bitrateKbps: 128,
                  audioCodec: 'aac',
                  audioSampleRate: 44100,
                  hasAudio: true,
                  sizeBytes: FAKE_M4A.length,
                }));
                return;
              }
              if (rel.endsWith('cover.png')) {
                res.end(JSON.stringify({
                  kind: 'image',
                  relPath: rel,
                  width: 1080,
                  height: 1920,
                  hasAudio: false,
                  sizeBytes: PNG_1X1.length,
                }));
                return;
              }
              res.statusCode = 404;
              res.end(JSON.stringify({ error: 'not found' }));
              return;
            }

            if (req.method === 'POST' && urlPath === '/api/media/adapt-cover') {
              const outRel = String(parsed.outputRelPath || '');
              const ratio = String(parsed.ratio || '9:16');
              const dims: Record<string, [number, number]> = {
                '6:7': [1080, 1260],
                '3:4': [1080, 1440],
                '16:9': [1920, 1080],
                '4:3': [1200, 900],
                '9:16': [1080, 1920],
              };
              const [width, height] = dims[ratio] ?? [1080, 1920];
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({
                relPath: outRel,
                url: `/files/${outRel}`,
                ratio,
                width,
                height,
                sizeBytes: PNG_1X1.length,
              }));
              return;
            }

            if (req.method === 'POST' && urlPath === '/api/media/check-spec') {
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({
                passed: true,
                needsTranscode: true,
                issues: [],
                warnings: ['分辨率待升采至 1080x1920'],
                metrics: { kind: 'video', width: 720, height: 1280, durationSec: 18.2, fps: 30, hasAudio: true, sizeBytes: FAKE_MP4.length },
              }));
              return;
            }

            if (req.method === 'POST' && urlPath === '/api/media/transcode-spec') {
              res.statusCode = 201;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({
                id: 'job-transcode-1',
                status: 'queued',
                stage: '规格转码',
                progress: null,
                outputRelPath: parsed.outputRelPath,
              }));
              return;
            }

            if (req.method === 'GET' && urlPath === '/api/jobs/job-transcode-1') {
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({
                id: 'job-transcode-1',
                status: transcodeDone ? 'succeeded' : 'running',
                stage: '规格转码',
                progress: null,
              }));
              return;
            }

            if (req.method === 'GET' && urlPath.startsWith('/files/')) {
              if (urlPath.endsWith('.png')) {
                res.setHeader('Content-Type', 'image/png');
                res.end(PNG_1X1);
                return;
              }
              if (urlPath.endsWith('.m4a')) {
                res.setHeader('Content-Type', 'audio/mp4');
                res.end(FAKE_M4A);
                return;
              }
              if (urlPath.endsWith('.mp4')) {
                res.setHeader('Content-Type', 'video/mp4');
                res.end(FAKE_MP4);
                return;
              }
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

      const llmPortPromise = new Promise<number>((resolve) => {
        llmServer = createServer((req, res) => {
          if (llmMode === 'down') {
            res.statusCode = 503;
            res.end(JSON.stringify({ error: 'unavailable' }));
            return;
          }
          res.setHeader('Content-Type', 'text/event-stream');
          const content = JSON.stringify({
            channels_video: {
              title: '橘座监工晚了三分钟',
              caption: '今天橘座准时催饭，结果被晚点三分钟气到原地监工。',
              hashtags: ['橘猫日记', '萌宠日常', '视频号推荐'],
            },
            douyin: {
              title: '猫主子早饭晚了三分钟会怎样？',
              caption: '全程盯紧猫碗的眼神也太真实了！',
              hashtags: ['萌宠', '橘猫'],
            },
            xiaohongshu: {
              title: '早饭晚三分钟的橘座太好笑',
              caption: '家人们谁懂啊，才晚三分钟就被眼神锁定了。',
              hashtags: ['萌宠日常', '猫咪', '搞笑宠物'],
            },
            kuaishou: {
              title: '橘座在线催早饭实录',
              caption: '老铁们看看这眼神有多委屈。',
              hashtags: ['萌宠', '橘猫'],
            },
            bilibili: {
              title: '当橘猫的早饭晚了三分钟，全程高压监工',
              caption: '记录橘座每日清晨催饭现场，喜欢的话欢迎一键三连！',
              hashtags: ['猫咪', '萌宠日常', 'Vlog', '橘猫', '日常记录'],
            },
            youtube_shorts: {
              title: 'Orange Cat Supervises Late Breakfast #Shorts',
              caption: 'Three minutes late and the boss is staring me down. #Shorts',
              hashtags: ['Shorts', 'Cat', 'PetVlog'],
            },
            tiktok: {
              title: 'When breakfast is 3 mins late',
              caption: 'Silent orange cat judgement hits hard.',
              hashtags: ['catsoftiktok', 'orangecat', 'fyp'],
            },
          });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
          res.end('data: [DONE]\n\n');
        });
        llmServer.listen(0, '127.0.0.1', () => {
          const addr = llmServer.address();
          resolve(typeof addr === 'object' && addr ? addr.port : 0);
        });
      });

      const [enginePort, llmPort] = await Promise.all([enginePortPromise, llmPortPromise]);
      process.env.ENGINE_BASE_URL = `http://127.0.0.1:${enginePort}`;
      process.env.RUN_DATA_DIR = join(dir, 'runs');
      process.env.VLOG_DATA_DIR = join(dir, 'vlog');
      process.env.DANCE_DATA_DIR = join(dir, 'dance');
      process.env.PUBLISH_DATA_DIR = join(dir, 'publish');
      process.env.COST_DATA_DIR = join(dir, 'cost');
      process.env.MODEL_DATA_DIR = join(dir, 'models');
      process.env.LOCAL_LLM_BASE_URL = `http://127.0.0.1:${llmPort}/v1`;
      process.env.LOCAL_LLM_MODEL = 'mock-chat';
      process.env.VLOG_LLM_BASE_URL = `http://127.0.0.1:${llmPort}/v1`;
      process.env.VLOG_LLM_MODEL = 'mock-chat';
      process.env.LLM_API_KEY = 'sk-mock';
      process.env.LLM_DEMO_MODE = '0';
      process.env.RATE_LIMIT_PER_MINUTE = '200';

      const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(getStorageToken())
        .useValue(new ThrottlerStorageService())
        .compile();

      app = moduleRef.createNestApplication<NestExpressApplication>();
      configureApp(app);
      await app.listen(0, '127.0.0.1');
      baseUrl = await app.getUrl();
      vlogStore = app.get(VlogStore);
      danceStore = app.get(DanceCloneStore);
    });

    afterAll(async () => {
      await app?.close();
      engine?.close();
      llmServer?.close();
      await rm(dir, { recursive: true, force: true });
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    it('拒绝 Drama 导入，支持 Vlog 与 DanceClone 导入、LLM 适配、模型兜底、封面/转码适配及流式 ZIP 校验', async () => {
      const char: Character = {
        id: '11111111111111111111111111111111',
        name: '橘座',
        look: 'Orange tabby',
        voice: 'Dylan',
        emotion: 'calm',
        portrait: 'portrait.png',
      };
      const vlogProj = vlogStore.create('local', '橘座监工日记', char, {
        niche: '萌宠',
        platforms: ['channels_video', 'douyin', 'xiaohongshu', 'kuaishou', 'bilibili', 'youtube_shorts', 'tiktok'],
        language: 'zh',
        cadenceDays: 2,
        status: 'active',
      });
      const ep = vlogStore.addEpisode('local', vlogProj.id, {
        topic: '早饭晚了三分钟',
        story: '今天早饭晚了三分钟，橘座全程盯着我。',
        publishMeta: { caption: '橘座清晨催饭现场', hashtags: ['萌宠日常', '橘猫'] },
        beats: [{ type: 'selfie', seconds: 5, scene: '厨房', detail: '', action: '盯着猫碗', line: '两脚兽怎么还不倒猫粮', sound: '', continuity: '' }],
        event: '催早饭',
        source: 'model',
        snapshot: { character: char, diary: { version: 0, entries: [] } },
      });

      const danceProj = danceStore.create('local', {
        title: '街舞卡点复刻',
        characterId: char.id,
        characterName: char.name,
        motionModel: 'fal-ai/kling-video/v2.6/pro/motion-control',
        characterOrientation: 'video',
        keepAudio: 'reference',
        framePromptA: 'vertical dance',
        motionPrompt: 'hiphop groove',
        coverTitle: '卡点挑战',
        coverSubtitle: '动作复刻',
        publishCopy: '跟着节拍一起跳起来！\n\n#街舞 #卡点',
        publishCopyEn: 'Hit every beat cleanly!\n\n#dance #onbeat',
      });

      // 1. Specs 列表包含 7 个平台
      const specsRes = await fetch(`${baseUrl}/api/publish/specs`);
      expect(specsRes.status).toBe(200);
      const specsBody = (await specsRes.json()) as { items: Array<{ platform: string }> };
      expect(specsBody.items.map((i) => i.platform)).toEqual([
        'channels_video',
        'douyin',
        'xiaohongshu',
        'kuaishou',
        'bilibili',
        'youtube',
        'youtube_shorts',
        'tiktok',
      ]);

      // 2. 拒绝 drama 导入
      const dramaRes = await fetch(`${baseUrl}/api/publish/packs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceKind: 'drama', projectId: vlogProj.id }),
      });
      expect(dramaRes.status).toBe(400);

      // 3. 从 Vlog 导入创建 PublishPack
      const vlogPackRes = await fetch(`${baseUrl}/api/publish/packs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceKind: 'vlog', projectId: vlogProj.id, episodeId: ep.id }),
      });
      expect(vlogPackRes.status).toBe(201);
      const vlogPack = (await vlogPackRes.json()) as PublishPack;
      expect(vlogPack.variants).toHaveLength(7);
      expect(vlogPack.masterAssets.some((a) => a.role === 'master_video')).toBe(true);

      // 4. 调用 LLM 适配 7 平台文案
      llmMode = 'ok';
      const adaptRes = await fetch(`${baseUrl}/api/publish/packs/${vlogPack.id}/adapt-copy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hint: '突出搞笑反差感' }),
      });
      expect(adaptRes.status).toBe(201);
      const adapted = (await adaptRes.json()) as { pack: PublishPack; source: string; adaptedPlatforms: string[] };
      expect(adapted.source).toBe('model');
      expect(adapted.adaptedPlatforms).toHaveLength(7);
      expect(adapted.pack.variants.every((v) => v.validation.passed)).toBe(true);

      // 5. 模型不可用时兜底规则生成文案
      llmMode = 'down';
      const fallbackRes = await fetch(`${baseUrl}/api/publish/packs/${vlogPack.id}/adapt-copy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ platforms: ['channels_video', 'xiaohongshu'] }),
      });
      expect(fallbackRes.status).toBe(201);
      const fallbackBody = (await fallbackRes.json()) as { pack: PublishPack; source: string };
      expect(fallbackBody.source).toBe('fallback');
      const chVar = fallbackBody.pack.variants.find((v) => v.platform === 'channels_video')!;
      expect([...chVar.title].length).toBeGreaterThanOrEqual(6);
      expect([...chVar.title].length).toBeLessThanOrEqual(16);

      // 5b. 无文本模型 / Demo 模式（streamText 返回 null）兜底
      process.env.LLM_DEMO_MODE = '1';
      const demoRes = await fetch(`${baseUrl}/api/publish/packs/${vlogPack.id}/adapt-copy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ platforms: ['douyin'] }),
      });
      process.env.LLM_DEMO_MODE = '0';
      expect(demoRes.status).toBe(201);
      const demoBody = (await demoRes.json()) as { pack: PublishPack; source: string };
      expect(demoBody.source).toBe('fallback');

      // 6. 调用 Engine 适配视频号 6:7 封面
      const coverRes = await fetch(`${baseUrl}/api/publish/packs/${vlogPack.id}/adapt-media`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ platform: 'channels_video', kind: 'cover', ratio: '6:7' }),
      });
      expect(coverRes.status).toBe(201);
      const coverBody = (await coverRes.json()) as { pack: PublishPack; coverAsset: PublishMediaAsset };
      expect(coverBody.coverAsset.width).toBe(1080);
      expect(coverBody.coverAsset.height).toBe(1260);
      expect(coverBody.coverAsset.ratio).toBe('6:7');

      // 7. 从 DanceClone 导入 + 提交视频转码并在完成后自动关联
      const dancePackRes = await fetch(`${baseUrl}/api/publish/packs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceKind: 'dance_clone', projectId: danceProj.id }),
      });
      expect(dancePackRes.status).toBe(201);
      const dancePack = (await dancePackRes.json()) as PublishPack;
      expect(dancePack.masterAssets.some((a) => a.role === 'audio')).toBe(true);
      expect(dancePack.variants.some((v) => v.platform === 'tiktok')).toBe(true);

      const mediaVideoRes = await fetch(`${baseUrl}/api/publish/packs/${dancePack.id}/adapt-media`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ platform: 'channels_video', kind: 'video' }),
      });
      expect(mediaVideoRes.status).toBe(201);
      const mediaVideoBody = (await mediaVideoRes.json()) as { transcodeJob?: { id: string } };
      expect(mediaVideoBody.transcodeJob?.id).toBe('job-transcode-1');

      transcodeDone = true;
      const syncedPack = (await (await fetch(`${baseUrl}/api/publish/packs/${dancePack.id}`)).json()) as PublishPack;
      const danceChVar = syncedPack.variants.find((v) => v.platform === 'channels_video')!;
      expect(danceChVar.transcodeJobId).toBeUndefined();
      const chVideo = syncedPack.masterAssets.find((a) => a.id === danceChVar.videoAssetId)!;
      expect(chVideo.role).toBe('platform_video');
      expect(chVideo.width).toBe(1080);

      // 8. 人工编辑变体与标记已发布，触发 status 校验与状态流转
      const xhsVar = vlogPack.variants.find((v) => v.platform === 'xiaohongshu')!;
      const badEdit = await fetch(`${baseUrl}/api/publish/packs/${vlogPack.id}/variants/${xhsVar.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '这个小红书标题明显超过二十个字会立刻触发校验报错' }),
      });
      expect(badEdit.status).toBe(200);
      const badPack = (await badEdit.json()) as PublishPack;
      expect(badPack.variants.find((v) => v.id === xhsVar.id)!.validation.passed).toBe(false);

      const pubEdit = await fetch(`${baseUrl}/api/publish/packs/${vlogPack.id}/variants/${xhsVar.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '早饭晚三分钟的橘座',
          status: 'published_manual',
          externalUrl: 'https://www.xiaohongshu.com/explore/123',
        }),
      });
      expect(pubEdit.status).toBe(200);
      const pubPack = (await pubEdit.json()) as PublishPack;
      expect(pubPack.status).toBe('partially_done');

      // 9. 代理流式读取资产
      const assetStreamRes = await fetch(`${baseUrl}/api/publish/packs/${vlogPack.id}/assets/${coverBody.coverAsset.id}`);
      expect(assetStreamRes.status).toBe(200);
      expect(Buffer.from(await assetStreamRes.arrayBuffer())).toEqual(PNG_1X1);

      // 10. 流式 ZIP 导出（全量包 + 单平台包）并使用 Python zipfile 验证真实可读与 CRC 完整性
      const zipRes = await fetch(`${baseUrl}/api/publish/packs/${vlogPack.id}/export`);
      expect(zipRes.status).toBe(200);
      expect(zipRes.headers.get('content-type')).toContain('application/zip');
      const zipBytes = Buffer.from(await zipRes.arrayBuffer());
      const zipPath = join(dir, 'full-pack.zip');
      await writeFile(zipPath, zipBytes);

      const inspected = execFileSync(
        'python3',
        [
          '-c',
          [
            'import json, sys, zipfile',
            'with zipfile.ZipFile(sys.argv[1], "r") as z:',
            '    assert z.testzip() is None',
            '    names = z.namelist()',
            '    manifest = json.loads(z.read("manifest.json").decode("utf-8"))',
            '    ch_copy = z.read("01-微信视频号/发布文案.txt").decode("utf-8")',
            '    video_bytes = z.read("00-母版视频.mp4")',
            '    cover_bytes = z.read("01-微信视频号/封面_6x7_1080x1260.png")',
            '    print(json.dumps({"names": names, "packId": manifest["packId"], "hasTitle": "【标题】" in ch_copy, "videoLen": len(video_bytes), "coverLen": len(cover_bytes)}, ensure_ascii=False))',
          ].join('\n'),
          zipPath,
        ],
        { encoding: 'utf8' },
      );
      const parsedZip = JSON.parse(inspected) as {
        names: string[];
        packId: string;
        hasTitle: boolean;
        videoLen: number;
        coverLen: number;
      };
      expect(parsedZip.packId).toBe(vlogPack.id);
      expect(parsedZip.hasTitle).toBe(true);
      expect(parsedZip.videoLen).toBe(FAKE_MP4.length);
      expect(parsedZip.coverLen).toBe(PNG_1X1.length);
      expect(parsedZip.names).toContain('01-微信视频号/封面_6x7_1080x1260.png');
      expect(parsedZip.names).toContain('03-小红书/发布文案.txt');

      // 单平台导出（小红书单包应自带视频）
      const singleZipRes = await fetch(`${baseUrl}/api/publish/packs/${vlogPack.id}/export?platform=xiaohongshu`);
      expect(singleZipRes.status).toBe(200);
      const singleZipPath = join(dir, 'xhs-pack.zip');
      await writeFile(singleZipPath, Buffer.from(await singleZipRes.arrayBuffer()));
      const singleNames = JSON.parse(
        execFileSync(
          'python3',
          ['-c', 'import json, sys, zipfile; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print(json.dumps(z.namelist(), ensure_ascii=False))', singleZipPath],
          { encoding: 'utf8' },
        ),
      ) as string[];
      expect(singleNames).toContain('manifest.json');
      expect(singleNames).toContain('03-小红书/发布文案.txt');
      expect(singleNames.some((n) => n.startsWith('03-小红书/视频'))).toBe(true);

      // 11. manifest JSON 查询与删除清理
      const manifestRes = await fetch(`${baseUrl}/api/publish/packs/${vlogPack.id}/export?format=manifest`);
      expect(manifestRes.status).toBe(200);
      const delRes = await fetch(`${baseUrl}/api/publish/packs/${vlogPack.id}`, { method: 'DELETE' });
      expect(delRes.status).toBe(200);
    });
  });
});
