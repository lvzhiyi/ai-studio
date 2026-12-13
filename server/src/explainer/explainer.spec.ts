import { BadRequestException } from '@nestjs/common';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { ConfigService } from '@nestjs/config';
import { StudioEngineAdapter } from '../agent/studio-engine.adapter';
import type { StudioRequest } from '../auth/session';
import { BudgetExceededException } from '../cost/cost.types';
import { LlmService, UpstreamError } from '../llm/llm.service';
import { AvatarVideoService } from './avatar-video.service';
import type { ChatCutMcpClient } from './chatcut-mcp.client';
import { ExplainerController } from './explainer.controller';
import { ExplainerService } from './explainer.service';
import { ExplainerStore } from './explainer.store';
import type { ExplainerPackSummary } from './explainer.types';
import { VolcengineTtsService } from './volcengine-tts.service';

describe('ExplainerModule 口播工坊', () => {
  const prevDir = process.env.EXPLAINER_DATA_DIR;
  const prevVoiceDir = process.env.VOLCENGINE_VOICE_DIR;
  let dir: string;
  let voiceDir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'studio-explainer-'));
    voiceDir = mkdtempSync(join(tmpdir(), 'studio-explainer-voice-'));
    process.env.EXPLAINER_DATA_DIR = dir;
    process.env.VOLCENGINE_VOICE_DIR = voiceDir;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (prevDir === undefined) delete process.env.EXPLAINER_DATA_DIR;
    else process.env.EXPLAINER_DATA_DIR = prevDir;
    if (prevVoiceDir === undefined) delete process.env.VOLCENGINE_VOICE_DIR;
    else process.env.VOLCENGINE_VOICE_DIR = prevVoiceDir;
    rmSync(dir, { recursive: true, force: true });
    rmSync(voiceDir, { recursive: true, force: true });
  });

  function createHarness(options?: {
    llm?: Partial<Pick<LlmService, 'streamText'>>;
    engine?: Partial<StudioEngineAdapter>;
    chatcut?: Partial<Pick<ChatCutMcpClient, 'getStatus' | 'createAndPopulateProject' | 'openProject'>>;
    volcengineTts?: Partial<VolcengineTtsService>;
    avatarVideo?: Partial<Pick<AvatarVideoService, 'status' | 'generate'>>;
  }) {
    const store = new ExplainerStore();
    const mockPack: ExplainerPackSummary = {
      packDir: '/tmp/explainer/chatcut_pack',
      zipAsset: 'chatcut_pack.zip',
      arollAsset: 'aroll_merged.mp4',
      srtPath: '/tmp/explainer/chatcut_pack/subtitles.srt',
      scriptPath: '/tmp/explainer/chatcut_pack/script.md',
      promptPath: '/tmp/explainer/chatcut_pack/chatcut_prompt.txt',
      prompt: '请帮我精剪口播成片',
      cover6x7Path: '/tmp/explainer/chatcut_pack/cover_6_7.png',
      totalDurationSec: 4.2,
      recordedCount: 1,
      segmentCount: 1,
      clips: [
        {
          index: 1,
          segId: 'hook',
          role: 'hook',
          label: '3 秒钩子',
          narration: '第一句话',
          visualType: 'talking_head',
          pipCamera: false,
          callout: '重点',
          cardTitle: '',
          cardMetric: '',
          cardItems: [],
          kind: 'video',
          relPath: 'clips/01_hook.mp4',
          absPath: '/tmp/explainer/chatcut_pack/clips/01_hook.mp4',
          durationSec: 4.2,
          startSec: 0,
          endSec: 4.2,
          broll: null,
        },
      ],
      files: [{ relPath: 'clips/01_hook.mp4', sizeBytes: 1024 }],
    };

    const engine = {
      uploadExplainerRecording: jest.fn(async (_scope: string, _id: string, segId: string, _body: Buffer, mime: string) => ({
        asset: mime === 'audio/wav' ? `seg_${segId}_rec.wav` : `seg_${segId}_rec.mp4`,
        hasVideo: mime !== 'audio/wav',
        durationSec: 4.2,
      })),
      uploadExplainerBroll: jest.fn(async () => ({ asset: 'seg_demo_broll.png', kind: 'image' as const })),
      deleteExplainerSegmentMedia: jest.fn(async () => ({ deleted: true })),
      synthesizeExplainerSegmentLocalTts: jest.fn(async (_scope: string, _id: string, segId: string) => ({
        asset: `seg_${segId}_rec.wav`,
        hasVideo: false,
        durationSec: 3.5,
        provider: 'local' as const,
      })),
      submitExplainerCompose: jest.fn(async () => ({ id: 'job-123', status: 'queued', stage: null, progress: null })),
      exportExplainerPack: jest.fn(async () => mockPack),
      previewStatus: jest.fn(async () => ({ id: 'job-123', status: 'succeeded', stage: '口播合片', progress: [3, 3] })),
      deleteExplainerWorkspace: jest.fn(async () => undefined),
      uploadExplainerAvatarPortrait: jest.fn(async () => ({ asset: 'avatar_portrait.png', width: 1280, height: 720 })),
      setExplainerAvatarFromCharacter: jest.fn(async (_scope: string, _id: string, charId: string) => ({
        asset: 'avatar_portrait.png',
        characterId: charId,
        width: 1024,
        height: 1024,
      })),
      deleteExplainerAvatarPortrait: jest.fn(async () => ({ deleted: true })),
      uploadExplainerSegmentAvatarVideo: jest.fn(async (_scope: string, _id: string, segId: string) => ({
        asset: `seg_${segId}_rec.mp4`,
        hasVideo: true,
        durationSec: 4.5,
      })),
      getExplainerLocalAvatarStatus: jest.fn(async () => ({
        available: true,
        cached: true,
        modelRepo: 'mlx-community/MuseTalk-1.5-fp16',
        hasDefaultPortrait: false,
        hasDefaultBaseVideo: false,
      })),
      uploadExplainerAvatarBaseVideo: jest.fn(async () => ({
        asset: 'avatar_base.mp4',
        durationSec: 8.4,
        width: 1280,
        height: 720,
        portraitAsset: 'avatar_portrait.png',
        hasDefaultBaseVideo: true,
      })),
      deleteExplainerAvatarBaseVideo: jest.fn(async () => ({ deleted: true })),
      saveExplainerDefaultAvatar: jest.fn(async () => ({
        hasDefaultPortrait: true,
        hasDefaultBaseVideo: true,
      })),
      applyExplainerDefaultAvatar: jest.fn(async () => ({
        portraitAsset: 'avatar_portrait.png',
        baseVideoAsset: 'avatar_base.mp4',
        baseVideoDurationSec: 8.4,
      })),
      generateExplainerSegmentLocalAvatar: jest.fn(async (_scope: string, _id: string, segId: string) => ({
        asset: `seg_${segId}_rec.mp4`,
        hasVideo: true,
        durationSec: 4.1,
        sourceKind: 'video' as const,
      })),
      explainerMedia: jest.fn(async (_scope: string, _id: string, asset: string) => {
        return new Response(`asset:${asset}`, { status: 200, headers: { 'content-length': String(asset.length + 6) } });
      }),
      ...options?.engine,
    } as unknown as StudioEngineAdapter;
    const chatcut = options?.chatcut
      ? ({
          getStatus: jest.fn(async () => ({
            state: 'ready' as const,
            installed: true,
            launcherExists: true,
            toolCount: 99,
            message: 'ChatCut Desktop 已就绪（99 个工具可用）。',
          })),
          createAndPopulateProject: jest.fn(async () => ({
            chatcutProjectId: 'cc-proj-1',
            timelineId: 'tl-1',
            importedCount: 4,
            placedClips: 1,
            markersAdded: 1,
            captionsImported: true,
            warnings: [],
          })),
          openProject: jest.fn(async (pid: string) => ({ opened: true, projectId: pid })),
          ...options.chatcut,
        } as unknown as ChatCutMcpClient)
      : undefined;
    const realVolc = new VolcengineTtsService();
    const volcengineTts = options?.volcengineTts
      ? (Object.assign(realVolc, options.volcengineTts) as VolcengineTtsService)
      : realVolc;
    const realAvatar = new AvatarVideoService();
    const avatarVideo = options?.avatarVideo
      ? (Object.assign(realAvatar, options.avatarVideo) as AvatarVideoService)
      : realAvatar;
    const service = new ExplainerService(
      store,
      engine,
      options?.llm as LlmService | undefined,
      chatcut,
      volcengineTts,
      avatarVideo,
    );
    const controller = new ExplainerController(service);
    return { store, engine, chatcut, volcengineTts, avatarVideo, service, controller, mockPack };
  }

  test('创建、AI 脚本生成、实测体验融合、媒体上传/删除、合成同步与账号隔离', async () => {
    const streamText = jest
      .fn()
      // create autoGenerate
      .mockImplementationOnce(async function* () {
        yield JSON.stringify({
          coverTitle: '真能平替吗',
          coverSubtitle: 'GitHub 周榜实测',
          segments: [
            {
              id: 'hook',
              role: 'hook',
              label: '3 秒钩子',
              narration: '这两天爆火的开源工具，真能替代剪映吗？',
              visualType: 'talking_head',
              callout: '实测结论',
              cardKind: 'metric',
              cardTitle: 'GitHub 热榜',
              cardMetric: '+5,200 ⭐',
              cardItems: ['一周爆涨五千星'],
            },
            {
              id: 'demo',
              role: 'demo',
              label: '核心玩法',
              narration: '只要一行命令就能把脚本变成竖屏成片。',
              visualType: 'info_card',
              cardKind: 'bullets',
              cardTitle: '三步上手',
              cardItems: ['选主题', '录口播', '出成片'],
            },
            {
              id: 'pitfall',
              role: 'pitfall',
              label: '局限避坑',
              narration: '目前对超长多镜头支持一般。',
              visualType: 'info_card',
              cardKind: 'pitfalls',
              cardTitle: '避坑提示',
              cardItems: ['适合口播类', '不适合电影级精剪'],
            },
          ],
        });
      })
      // polishWithTake
      .mockImplementationOnce(async function* () {
        yield JSON.stringify({
          segments: [
            {
              id: 'pitfall',
              narration: '我实测下来发现中文长句断句偶尔需要手动微调，但省掉八成剪辑时间。',
              cardItems: ['省掉八成剪辑时间', '中文长句需微调'],
            },
          ],
        });
      });

    const { controller, engine } = createHarness({ llm: { streamText } });
    const reqA = {} as StudioRequest;
    const reqB = { studioUser: 'user-b' } as StudioRequest;

    const created = await controller.create(reqA, {
      topic: 'GitHub 爆火的 AI 剪辑工具值不值得用',
      context: '本周新增 5200 star',
      mode: 'talking_head',
      targetDuration: 60,
      sourceUrls: [{ title: 'GitHub Repo', url: 'https://github.com/a/b', platform: 'GitHub' }],
    });

    expect(created.scriptSource).toBe('ai');
    expect(created.coverTitle).toBe('真能平替吗');
    expect(created.segments).toHaveLength(3);
    expect(controller.list(reqA)).toHaveLength(1);
    expect(controller.list(reqB)).toHaveLength(0);

    // 融入个人实测
    const polished = await controller.polish(reqA, created.id, {
      personalTake: '中文长句断句偶尔需要微调，但真的省掉八成时间',
    });
    expect(polished.personalTake).toContain('省掉八成时间');
    expect(polished.segments.find((s) => s.id === 'pitfall')?.narration).toContain('省掉八成剪辑时间');

    // 上传录制视频与演示截图
    const recRes = await controller.uploadRecording(
      { ...reqA, headers: { 'content-type': 'video/webm' }, body: Buffer.from('fake-webm') } as unknown as StudioRequest,
      created.id,
      'hook',
    );
    expect(recRes.uploaded).toMatchObject({ asset: 'seg_hook_rec.mp4', hasVideo: true });
    expect(recRes.project.segments[0].recordingAsset).toBe('seg_hook_rec.mp4');

    const brollRes = await controller.uploadBroll(
      { ...reqA, headers: { 'content-type': 'image/png' }, body: Buffer.from('fake-png') } as unknown as StudioRequest,
      created.id,
      'demo',
    );
    expect(brollRes.project.segments[1].visualType).toBe('screen_demo');
    expect(brollRes.project.segments[1].brollAsset).toBe('seg_demo_broll.png');

    // 删除演示素材
    const afterDel = await controller.deleteMedia(reqA, created.id, 'demo', 'broll');
    expect(afterDel.project.segments[1].brollAsset).toBeUndefined();

    // 提交合成并在 detail 同步完成态
    const composed = await controller.compose(reqA, created.id);
    expect(composed.job.id).toBe('job-123');
    expect(engine.submitExplainerCompose).toHaveBeenCalledTimes(1);

    const detail = await controller.detail(reqA, created.id);
    expect(detail.renderTask?.status).toBe('succeeded');
    expect(detail.project.finalReady).toBe(true);

    // 更新和删除
    const updated = controller.update(reqA, created.id, { trimSilence: false, mode: 'voice_clone' });
    expect(updated.trimSilence).toBe(false);
    expect(updated.mode).toBe('voice_clone');

    const removed = await controller.remove(reqA, created.id);
    expect(removed).toEqual({ deleted: true });
    expect(controller.list(reqA)).toHaveLength(0);
  });

  test('无模型或上游异常时结构化模板兜底，BudgetExceededException 直接透传', async () => {
    const req = {} as StudioRequest;

    // 1. 无可用文字模型时兜底 5 段模板
    const noModel = createHarness({ llm: { streamText: () => null } });
    const p1 = await noModel.controller.create(req, { topic: '端侧大模型突破', mode: 'voice_clone', targetDuration: 90 });
    expect(p1.scriptSource).toBe('fallback');
    expect(p1.segments).toHaveLength(5);
    expect(p1.segments.map((s) => s.role)).toEqual(['hook', 'value', 'demo', 'pitfall', 'cta']);

    // 2. 上游报错时兜底
    const errHarness = createHarness({
      llm: {
        streamText: () =>
          (async function* () {
            throw new UpstreamError(502);
          })(),
      },
    });
    const p2 = await errHarness.controller.create(req, { topic: '开源 Agent 框架评测', autoGenerate: false });
    const regen = await errHarness.controller.generateScript(req, p2.id, { mode: 'talking_head', targetDuration: 60 });
    expect(regen.scriptSource).toBe('fallback');

    // 3. 预算熔断异常透传
    const budgetHarness = createHarness({
      llm: {
        streamText: () =>
          (async function* () {
            throw new BudgetExceededException('日预算已达上限', 'daily', 5, 5);
          })(),
      },
    });
    await expect(budgetHarness.controller.create(req, { topic: '测试预算熔断' })).rejects.toThrow('日预算已达上限');
  });

  test('16:9 秋芝风深度教程预设（3 章节 + 9 段结构）、字段更新与参数透传', async () => {
    const req = {} as StudioRequest;
    const { controller, engine } = createHarness({ llm: { streamText: () => null } });

    const created = await controller.create(req, {
      topic: 'OpenAI Agent SDK 深度实操教程',
      formatPreset: 'tutorial_16_9',
      themeAccent: 'cyan',
      targetDuration: 300,
    });

    expect(created.formatPreset).toBe('tutorial_16_9');
    expect(created.aspectRatio).toBe('16:9');
    expect(created.targetDuration).toBe(300);
    expect(created.themeAccent).toBe('cyan');
    expect(created.chapters).toHaveLength(3);
    expect(created.segments).toHaveLength(9);
    expect(created.segments.map((s) => s.visualType)).toEqual([
      'talking_full',
      'split_agenda',
      'knowledge_graph',
      'chapter_bumper',
      'screen_walkthrough',
      'chapter_bumper',
      'screen_walkthrough',
      'knowledge_graph',
      'talking_full',
    ]);
    expect(created.segments[4].screenTask).toBeTruthy();
    expect(created.segments[4].calloutBox).toBeDefined();
    expect(created.segments[2].graphNodes?.length).toBeGreaterThanOrEqual(2);

    // 上传静音录屏到 screen_walkthrough 不应覆盖 visualType 为 screen_demo
    const brollRes = await controller.uploadBroll(
      { ...req, headers: { 'content-type': 'video/mp4' }, body: Buffer.from('fake-mp4') } as unknown as StudioRequest,
      created.id,
      'walkthrough_1',
    );
    expect(brollRes.project.segments[4].visualType).toBe('screen_walkthrough');

    // 更新段落并透传 compose / exportPack
    const updated = controller.update(req, created.id, {
      themeAccent: 'amber',
      segments: created.segments.map((s) =>
        s.id === 'walkthrough_1' ? { ...s, calloutBox: { x: 0.1, y: 0.2, w: 0.5, h: 0.4, label: '重点区域' } } : s,
      ),
    });
    expect(updated.themeAccent).toBe('amber');
    expect(updated.segments).toHaveLength(9);

    await controller.compose(req, created.id);
    expect(engine.submitExplainerCompose).toHaveBeenCalledWith(
      'local',
      created.id,
      expect.objectContaining({
        formatPreset: 'tutorial_16_9',
        aspectRatio: '16:9',
        themeAccent: 'amber',
        chapters: expect.any(Array),
      }),
    );

    await controller.exportPack(req, created.id);
    expect(engine.exportExplainerPack).toHaveBeenCalledWith(
      'local',
      created.id,
      expect.objectContaining({
        formatPreset: 'tutorial_16_9',
        aspectRatio: '16:9',
        themeAccent: 'amber',
      }),
    );
  });

  test('声音克隆接口：本地 Qwen3-TTS 优先 -> 火山引擎自动回退、策略切换与火山引擎配置管理', async () => {
    const req = {} as StudioRequest;
    const synthesizeLocalMock = jest
      .fn()
      // 第 1 段成功
      .mockResolvedValueOnce({ asset: 'seg_hook_rec.wav', hasVideo: false, durationSec: 3.1, provider: 'local' })
      // 第 2 段本地失败 -> 回退火山引擎
      .mockRejectedValueOnce(new Error('local tts unavailable'))
      // 第 4 段本地失败且火山引擎也失败 -> 局部失败隔离继续
      .mockRejectedValueOnce(new Error('local tts unavailable'));

    const synthesizeVolcMock = jest
      .fn()
      .mockResolvedValueOnce(Buffer.from('RIFF-volc-wav'))
      .mockRejectedValueOnce(new Error('volc quota exceeded'));

    const { controller, engine } = createHarness({
      llm: { streamText: () => null },
      engine: { synthesizeExplainerSegmentLocalTts: synthesizeLocalMock },
      volcengineTts: { synthesize: synthesizeVolcMock },
    });

    // 火山引擎配置接口
    expect(controller.volcengineVoiceStatus(req)).toEqual({
      configured: false,
      source: 'none',
      cluster: 'volcano_icl',
    });
    const savedVoice = controller.saveVolcengineVoice(req, {
      appId: 'app-998877',
      accessToken: 'secret-token-1',
      speakerId: 'S_demo_1',
    });
    expect(savedVoice).toMatchObject({
      configured: true,
      source: 'user',
      appIdMasked: 'app***877',
      speakerId: 'S_demo_1',
    });

    const proj = await controller.create(req, {
      topic: '配音回退测试',
      mode: 'voice_clone',
      autoGenerate: false,
    });
    // 给第 3 段预先录好音，验证默认不覆盖（skipped）
    await controller.uploadRecording(
      { ...req, headers: { 'content-type': 'video/webm' }, body: Buffer.from('rec') } as unknown as StudioRequest,
      proj.id,
      'demo',
    );

    const res = await controller.synthesizeVoice(req, proj.id, {
      segIds: ['hook', 'value', 'demo', 'pitfall'],
      strategy: 'local_first',
    });

    expect(res.results).toEqual([
      { segId: 'hook', status: 'ok', provider: 'local', durationSec: 3.1 },
      { segId: 'value', status: 'ok', provider: 'volcengine', durationSec: 4.2 },
      { segId: 'demo', status: 'skipped', message: '已有录制或配音' },
      { segId: 'pitfall', status: 'failed', message: '本地 TTS 失败（local tts unavailable）；火山引擎兜底失败（volc quota exceeded）' },
    ]);
    expect(res.project.segments.find((s) => s.id === 'hook')?.voiceProvider).toBe('local');
    expect(res.project.segments.find((s) => s.id === 'value')?.voiceProvider).toBe('volcengine');
    expect(engine.uploadExplainerRecording).toHaveBeenCalledWith(
      'local',
      proj.id,
      'value',
      Buffer.from('RIFF-volc-wav'),
      'audio/wav',
    );

    // 删除火山引擎配置
    expect(controller.deleteVolcengineVoice(req)).toMatchObject({ configured: false, source: 'none' });
  });

  test('路线 A 素材包导出、ChatCut Desktop 状态与一键同步、以及新媒体资产下载路由', async () => {
    const emptyPackHarness = createHarness({
      engine: {
        exportExplainerPack: jest.fn(async () => ({
          packDir: '/tmp/empty',
          zipAsset: 'chatcut_pack.zip',
          arollAsset: null,
          srtPath: '/tmp/empty/subtitles.srt',
          scriptPath: '/tmp/empty/script.md',
          promptPath: '/tmp/empty/chatcut_prompt.txt',
          prompt: 'prompt',
          cover6x7Path: null,
          totalDurationSec: 0,
          recordedCount: 0,
          segmentCount: 1,
          clips: [
            {
              index: 1,
              segId: 'hook',
              role: 'hook',
              label: '3 秒钩子',
              narration: 'hi',
              visualType: 'talking_head',
              pipCamera: false,
              callout: '',
              cardTitle: '',
              cardMetric: '',
              cardItems: [],
              kind: 'none' as const,
              relPath: null,
              absPath: null,
              durationSec: 0,
              startSec: 0,
              endSec: 0,
              broll: null,
            },
          ],
          files: [],
        })),
      },
      chatcut: {},
    });
    const req = {} as StudioRequest;
    const pEmpty = await emptyPackHarness.controller.create(req, { topic: '未录制拦截测试', autoGenerate: false });
    await expect(emptyPackHarness.controller.sendToChatCut(req, pEmpty.id)).rejects.toThrow(BadRequestException);

    // 正常导出与联动
    const harness = createHarness({ chatcut: {} });
    const proj = await harness.controller.create(req, { topic: 'ChatCut 联动测试', autoGenerate: false });

    const status = await harness.controller.chatcutStatus();
    expect(status.state).toBe('ready');
    expect(status.toolCount).toBe(99);

    const exported = await harness.controller.exportPack(req, proj.id);
    expect(exported.pack.zipAsset).toBe('chatcut_pack.zip');
    expect(exported.project.lastPackExportedAt).toBeTruthy();

    const sent = await harness.controller.sendToChatCut(req, proj.id);
    expect(sent.chatcut.chatcutProjectId).toBe('cc-proj-1');
    expect(sent.project.chatcutProjectId).toBe('cc-proj-1');
    expect(sent.project.chatcutSyncedAt).toBeTruthy();

    const opened = await harness.controller.openInChatCut(req, proj.id);
    expect(opened).toEqual({ opened: true, projectId: 'cc-proj-1' });

    // 验证新下载媒体路由：chatcut_pack.zip、aroll_merged.mp4 与 cover_16_9.png
    for (const asset of ['chatcut_pack.zip', 'aroll_merged.mp4', 'cover_16_9.png'] as const) {
      const headers = new Map<string, string>();
      let statusCode = 200;
      const chunks: Buffer[] = [];
      const streamRes = new PassThrough();
      streamRes.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      const mockRes = Object.assign(streamRes, {
        status: jest.fn((code: number): PassThrough => {
          statusCode = code;
          return streamRes;
        }),
        type: jest.fn((): PassThrough => streamRes),
        setHeader: jest.fn((k: string, v: string) => headers.set(k.toLowerCase(), v)),
        attachment: jest.fn((name: string) => headers.set('content-disposition', name)),
      });
      await harness.controller.media(
        { headers: {} } as unknown as StudioRequest,
        mockRes as unknown as import('express').Response,
        proj.id,
        asset,
        '1',
      );
      expect(statusCode).toBe(200);
      expect(headers.get('content-disposition')).toBeTruthy();
      expect(Buffer.concat(chunks).toString('utf8')).toBe(`asset:${asset}`);
    }
  });

  test('StudioEngineAdapter 长耗时接口（本地配音与素材包导出）不受默认 10s ENGINE_TIMEOUT_MS 截断', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(
      (_url, init) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            resolve(
              new Response(
                JSON.stringify({ asset: 'seg_hook_rec.wav', hasVideo: false, durationSec: 2.1, provider: 'local' }),
                { status: 200, headers: { 'content-type': 'application/json' } },
              ),
            );
          }, 60);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        }),
    );

    const adapter = new StudioEngineAdapter(
      new ConfigService({ ENGINE_BASE_URL: 'http://127.0.0.1:8780', ENGINE_TIMEOUT_MS: '20' }),
    );
    const ttsRes = await adapter.synthesizeExplainerSegmentLocalTts('local', 'id-1', 'hook', { narration: '测试' });
    expect(ttsRes).toMatchObject({ asset: 'seg_hook_rec.wav', provider: 'local' });

    const packRes = await adapter.exportExplainerPack('local', 'id-1', {
      title: 'T',
      topic: 'Topic',
      coverTitle: 'C',
      coverSubtitle: 'S',
      trimSilence: true,
      segments: [],
    });
    expect(packRes).toBeDefined();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  test('已有 AI 口播稿再次生成失败时不覆盖原有 AI 段落，且平衡括号 JSON 提取忽略尾部注释大括号', async () => {
    const { extractJsonObject } = await import('../intelligence/ai-research');
    const extracted = extractJsonObject('前面说明 {"a": 1, "text": "{escaped}"} 尾部附注 {ignore me}');
    expect(extracted).toEqual({ a: 1, text: '{escaped}' });

    const req = {} as StudioRequest;
    const streamText = jest
      .fn()
      .mockImplementationOnce(async function* () {
        yield JSON.stringify({
          coverTitle: '1.2MB 3D 引擎',
          coverSubtitle: '实操教程',
          chapters: [{ id: 'ch1', badge: '步骤 1', title: '开场与原理', items: ['痛点拆解'] }],
          segments: [
            {
              id: 'hook',
              role: 'hook',
              chapterId: 'ch1',
              label: '开篇钩子',
              visualType: 'talking_full',
              narration: '这是原有高质量 AI 口播稿，不允许被模板覆盖。',
              callout: '1.2MB',
            },
          ],
        });
      })
      .mockImplementationOnce(async function* () {
        throw new UpstreamError(502);
      });

    const { controller } = createHarness({ llm: { streamText } });
    const created = await controller.create(req, {
      topic: '仅1.2MB的3D引擎，AI建模开始绕开Blender',
      formatPreset: 'tutorial_16_9',
    });
    expect(created.scriptSource).toBe('ai');
    expect(created.segments[0].narration).toBe('这是原有高质量 AI 口播稿，不允许被模板覆盖。');

    await expect(controller.generateScript(req, created.id, { formatPreset: 'tutorial_16_9' })).rejects.toThrow(
      /已保留原有 AI 口播稿/,
    );
    const reloaded = await controller.detail(req, created.id);
    expect(reloaded.project.scriptSource).toBe('ai');
    expect(reloaded.project.segments[0].narration).toBe('这是原有高质量 AI 口播稿，不允许被模板覆盖。');
  });

  test('数字分身形象管理、key_presenter 范围筛选与分身口型视频生成入库', async () => {
    const req = {} as StudioRequest;
    const generateMock = jest.fn(async (_owner: string, opts: { segId: string; model: string }) => ({
      video: Buffer.from(`mp4:${opts.segId}`),
      endpoint: 'fal-ai/kling-video/ai-avatar/v2/standard',
      model: 'kling_avatar_v2_std' as const,
    }));
    const { controller, engine } = createHarness({
      llm: { streamText: () => null },
      avatarVideo: {
        status: () => ({
          configured: true,
          providerLabel: 'fal Kling',
          defaultModel: 'local_musetalk',
          local: {
            available: false,
            cached: false,
            modelRepo: 'mlx-community/MuseTalk-1.5-fp16',
            hasDefaultPortrait: false,
            hasDefaultBaseVideo: false,
          },
          models: [],
        }),
        generate: generateMock,
      },
    });

    const st = await controller.avatarStatus(req);
    expect(st.configured).toBe(true);
    expect(st.defaultModel).toBe('local_musetalk');
    expect(st.local.available).toBe(true);

    const proj = await controller.create(req, {
      topic: '16:9 数字分身教程验证',
      formatPreset: 'tutorial_16_9',
      mode: 'voice_clone',
      autoGenerate: false,
    });

    // 上传与角色套用形象
    const upImg = await controller.uploadAvatarPortrait(
      { ...req, headers: { 'content-type': 'image/png' }, body: Buffer.from('png') } as unknown as StudioRequest,
      proj.id,
    );
    expect(upImg.project.avatarImageAsset).toBe('avatar_portrait.png');

    const charImg = await controller.setAvatarFromCharacter(req, proj.id, { characterId: 'b'.repeat(32) });
    expect(charImg.project.avatarCharacterId).toBe('b'.repeat(32));

    // 先对全段合成克隆声音（生成 seg_*_rec.wav）
    await controller.synthesizeVoice(req, proj.id, { strategy: 'local_only' });

    // 仅生成核心出镜段（16:9 默认 hook / agenda / cta 共 3 段，跳过图谱/过场/录屏）
    const keyRes = await controller.generateAvatar(req, proj.id, {
      model: 'kling_avatar_v2_std',
      scope: 'key_presenter',
    });
    expect(generateMock).toHaveBeenCalledTimes(3);
    expect(keyRes.results.filter((r) => r.status === 'ok').map((r) => r.segId)).toEqual(['hook', 'agenda', 'cta']);
    expect(keyRes.project.segments.find((s) => s.id === 'hook')).toMatchObject({
      recordingAsset: 'seg_hook_rec.mp4',
      recordingHasVideo: true,
      avatarModel: 'kling_avatar_v2_std',
    });

    // 单段指定 knowledge_graph 段生成，自动打开 pipCamera
    const graphRes = await controller.generateAvatar(req, proj.id, {
      segIds: ['graph_intro'],
      model: 'kling_avatar_v2_std',
    });
    expect(graphRes.results[0]).toMatchObject({ segId: 'graph_intro', status: 'ok' });
    expect(graphRes.project.segments.find((s) => s.id === 'graph_intro')?.pipCamera).toBe(true);
    expect(engine.uploadExplainerSegmentAvatarVideo).toHaveBeenCalledTimes(4);

    // 移除分身形象
    const delRes = await controller.deleteAvatarPortrait(req, proj.id);
    expect(delRes.project.avatarImageAsset).toBeUndefined();
    expect(delRes.project.avatarCharacterId).toBeUndefined();
  });

  test('未配置 fal.ai 时默认走本地免费 MuseTalk，且支持动态底片与全局默认复用', async () => {
    const req = {} as StudioRequest;
    const cloudGenerateSpy = jest.fn();
    const { controller, engine } = createHarness({
      llm: { streamText: () => null },
      avatarVideo: {
        status: () => ({
          configured: false,
          defaultModel: 'local_musetalk',
          local: {
            available: true,
            cached: true,
            modelRepo: 'mlx-community/MuseTalk-1.5-fp16',
            hasDefaultPortrait: false,
            hasDefaultBaseVideo: false,
          },
          models: [],
        }),
        generate: cloudGenerateSpy,
      },
    });

    const proj1 = await controller.create(req, {
      topic: '本地免费数字分身测试',
      formatPreset: 'tutorial_16_9',
      mode: 'voice_clone',
      autoGenerate: false,
    });

    // 上传动态底片并存为默认
    const upVid = await controller.uploadAvatarBaseVideo(
      { ...req, headers: { 'content-type': 'video/mp4' }, body: Buffer.from('mp4') } as unknown as StudioRequest,
      proj1.id,
      '1',
    );
    expect(upVid.project.avatarBaseVideoAsset).toBe('avatar_base.mp4');
    expect(upVid.project.avatarBaseVideoDurationSec).toBe(8.4);
    expect(upVid.project.avatarImageAsset).toBe('avatar_portrait.png');

    // 保存/套用全局默认到新项目
    const defSaved = await controller.saveDefaultAvatar(req, proj1.id);
    expect(defSaved.hasDefaultBaseVideo).toBe(true);

    const proj2 = await controller.create(req, {
      topic: '第二期一键套用默认底片',
      formatPreset: 'tutorial_16_9',
      mode: 'voice_clone',
      autoGenerate: false,
    });
    const applied = await controller.applyDefaultAvatar(req, proj2.id);
    expect(applied.project.avatarBaseVideoAsset).toBe('avatar_base.mp4');

    await controller.synthesizeVoice(req, proj2.id, { strategy: 'local_only' });

    // 不传 model 默认走 local_musetalk，绝不触发云端 fal.ai
    const localGen = await controller.generateAvatar(req, proj2.id, { scope: 'key_presenter' });
    expect(cloudGenerateSpy).not.toHaveBeenCalled();
    expect(engine.generateExplainerSegmentLocalAvatar).toHaveBeenCalledTimes(3);
    expect(localGen.results.filter((r) => r.status === 'ok').map((r) => r.segId)).toEqual(['hook', 'agenda', 'cta']);
    expect(localGen.project.avatarModel).toBe('local_musetalk');
    expect(localGen.project.segments.find((s) => s.id === 'hook')?.avatarModel).toBe('local_musetalk');

    // 移除底片视频
    const delVid = await controller.deleteAvatarBaseVideo(req, proj2.id);
    expect(delVid.project.avatarBaseVideoAsset).toBeUndefined();
  });
});
