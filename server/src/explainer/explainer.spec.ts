import { pcm16MonoToWav } from './guided-audio';
import type { PublishPackStore } from '../publish/publish-pack.store';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { ConfigService } from '@nestjs/config';
import { StudioEngineAdapter } from '../agent/studio-engine.adapter';
import type { StudioRequest } from '../auth/session';
import { BudgetExceededException } from '../cost/cost.types';
import { LlmService, UpstreamError } from '../llm/llm.service';
import { ModelSettings } from '../llm/model-settings';
import { AvatarVideoService } from './avatar-video.service';
import type { ChatCutMcpClient } from './chatcut-mcp.client';
import { ColabAvatarService } from './colab-avatar.service';
import { ExplainerController } from './explainer.controller';
import { ExplainerService } from './explainer.service';
import { ExplainerStore } from './explainer.store';
import type { ExplainerPackSummary } from './explainer.types';
import { VolcengineTtsService } from './volcengine-tts.service';

describe('ExplainerModule 口播工坊', () => {
  const prevDir = process.env.EXPLAINER_DATA_DIR;
  const prevVoiceDir = process.env.VOLCENGINE_VOICE_DIR;
  const prevModelDir = process.env.MODEL_DATA_DIR;
  let dir: string;
  let voiceDir: string;
  let modelDir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'studio-explainer-'));
    voiceDir = mkdtempSync(join(tmpdir(), 'studio-explainer-voice-'));
    modelDir = mkdtempSync(join(tmpdir(), 'studio-explainer-model-'));
    process.env.EXPLAINER_DATA_DIR = dir;
    process.env.VOLCENGINE_VOICE_DIR = voiceDir;
    process.env.MODEL_DATA_DIR = modelDir;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (prevDir === undefined) delete process.env.EXPLAINER_DATA_DIR;
    else process.env.EXPLAINER_DATA_DIR = prevDir;
    if (prevVoiceDir === undefined) delete process.env.VOLCENGINE_VOICE_DIR;
    else process.env.VOLCENGINE_VOICE_DIR = prevVoiceDir;
    if (prevModelDir === undefined) delete process.env.MODEL_DATA_DIR;
    else process.env.MODEL_DATA_DIR = prevModelDir;
    rmSync(dir, { recursive: true, force: true });
    rmSync(voiceDir, { recursive: true, force: true });
    rmSync(modelDir, { recursive: true, force: true });
  });

  function createHarness(options?: {
    llm?: Partial<Pick<LlmService, 'streamText'>>;
    engine?: Partial<StudioEngineAdapter>;
    chatcut?: Partial<Pick<ChatCutMcpClient, 'getStatus' | 'createAndPopulateProject' | 'openProject'>>;
    volcengineTts?: Partial<VolcengineTtsService>;
    avatarVideo?: Partial<Pick<AvatarVideoService, 'status' | 'generate'>>;
    colab?: Pick<ColabAvatarService, 'status' | 'generate'>;
    models?: ModelSettings;
    publishes?: PublishPackStore;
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
      uploadExplainerFlowShot: jest.fn(
        async (_scope: string, _id: string, segId: string, shotId: string, timing: { targetDurationSec: number; cues: unknown[] }) => ({
          asset: `seg_${segId}_flow_${shotId}.mp4`,
          durationSec: timing.targetDurationSec,
          width: 1920,
          height: 1080,
          alignment: {
            status: 'aligned' as const,
            sourceDurationSec: timing.targetDurationSec,
            targetDurationSec: timing.targetDurationSec,
            ratio: 1,
            speedFactor: 1,
            matchedCues: timing.cues.length,
            totalCues: timing.cues.length,
            offsetSec: 0,
          },
        }),
      ),
      deleteExplainerFlowShot: jest.fn(async () => ({ deleted: true })),
      synthesizeExplainerSegmentLocalTts: jest.fn(async (_scope: string, _id: string, segId: string) => ({
        asset: `seg_${segId}_rec.wav`,
        hasVideo: false,
        durationSec: 3.5,
        provider: 'local' as const,
      })),
      exportExplainerPack: jest.fn(async () => mockPack),
      generateExplainerCovers: jest.fn(async () => ({ version: 'a'.repeat(32), candidates: [] })),
      uploadExplainerCoverSource: jest.fn(async () => ({ asset: 'cover_source.png' })),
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
      options?.colab as ColabAvatarService | undefined,
      options?.models,
      options?.publishes,
    );
    const controller = new ExplainerController(service);
    return { store, engine, chatcut, volcengineTts, avatarVideo, service, controller, mockPack };
  }

  test('归档只隐藏工坊列表项，保留详情、发布来源和 ChatCut 关联', async () => {
    const { controller, store } = createHarness({ chatcut: {} });
    const req = {} as StudioRequest;
    const old = await controller.create(req, { topic: '旧版', autoGenerate: false });
    const current = await controller.create(req, { topic: '新版', autoGenerate: false });
    const archived = store.save(old.owner, {
      ...old, archivedAt: new Date().toISOString(), chatcutProjectId: 'cc-old',
    });

    expect(controller.list(req)).toEqual([current]);
    expect(store.list(old.owner)).toHaveLength(2);
    expect(store.get(old.owner, old.id)).toEqual(archived);
    expect((await controller.detail(req, old.id)).project).toEqual(archived);
    expect(await controller.openInChatCut(req, old.id)).toEqual({ opened: true, projectId: 'cc-old' });
  });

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

    // 详情查询
    const detail = await controller.detail(reqA, created.id);
    expect(detail.project.id).toBe(created.id);

    // 更新和删除
    const updated = controller.update(reqA, created.id, { trimSilence: false, mode: 'voice_clone' });
    expect(updated.trimSilence).toBe(false);
    expect(updated.mode).toBe('voice_clone');

    const removed = await controller.remove(reqA, created.id);
    expect(removed).toEqual({ deleted: true });
    expect(controller.list(reqA)).toHaveLength(0);
  });

  test.each([
    { formatPreset: 'short_9_16', presentationStyle: 'classic', flowStudio: false },
    { formatPreset: 'tutorial_16_9', presentationStyle: 'classic', flowStudio: false },
    { formatPreset: 'tutorial_16_9', presentationStyle: 'guided', flowStudio: false },
    { formatPreset: 'tutorial_16_9', presentationStyle: 'guided', flowStudio: true },
  ])('自动出稿与本地草稿一致点题，互动放在实操前，片尾有判断和邀请 $formatPreset $presentationStyle Flow=$flowStudio',
    async options => {
      const streamText = jest.fn(() => null);
      const { controller } = createHarness({ llm: { streamText } });
      const req = {} as StudioRequest;
      const topic = '本地音乐生成';
      const draft = await controller.create(req, { ...options, topic, autoGenerate: false });
      expect(streamText).not.toHaveBeenCalled();
      const fallback = await controller.generateScript(req, draft.id, {});
      const [messages] = streamText.mock.calls[0] as unknown as [Array<{ content: string }>];
      expect(messages[0].content).toContain('核心问题');
      expect(messages[0].content).toContain('互动紧贴对应演示之前');
      expect(messages[0].content).toContain('收尾先用演示证据回扣');
      expect(fallback.segments.map(s => s.narration)).toEqual(draft.segments.map(s => s.narration));
      const { segments } = fallback;
      expect(segments[0].narration).toContain(topic);
      if (options.flowStudio) expect(segments[0].narration).toMatch(/？.*看/);
      const i = segments.findIndex((s, index) => index > 0 && s.narration.includes('？'));
      expect(i).toBeGreaterThan(0);
      expect(segments[i + 1].role).toBe('demo');
      expect(segments.at(-1)?.narration).toMatch(/满足|打上|漏项/);
      expect(segments.at(-1)?.narration).toContain('试');
      if (options.flowStudio) {
        expect(segments[0].flowLayout).toBe('presenter');
        expect(segments[i].speechBeats?.[0].tone).toBe('question');
        expect(segments[i + 1].flowLayout).toBe('demo');
        expect(segments.at(-1)?.speechBeats?.at(-1)?.tone).toBe('closing');
      }
      const core = '24GB 显存能跑 950 亿参数模型吗？';
      const direct = await controller.create(req, { ...options, topic: core, autoGenerate: false });
      expect(direct.segments[0].narration).toBe(options.flowStudio ? core + '来看对照。' : core);
    });

  test('只调序新生成的独立互动，原有媒体和手写稿均不自动移动，停顿跟随原分镜', async () => {
    const question = { id: 'ask', role: 'value', beforeDemoId: 'speed', narration: '猜猜哪边更快？',
      visualType: 'talking_full', speechBeats: [{ text: '猜猜哪边更快？', tone: 'question', pauseAfterMs: 1290 }] };
    const source = [
      { id: 'hook', role: 'hook', narration: '两张显卡的速度差多少？', visualType: 'talking_full' },
      question,
      { id: 'load', role: 'demo', narration: '先核对显存占用。', visualType: 'screen_walkthrough' },
      { id: 'speed', role: 'demo', narration: '比较速度读数。', visualType: 'screen_walkthrough' },
      { id: 'cta', role: 'cta', narration: '看速度差，试试你的显卡吧。', visualType: 'talking_full' },
    ];
    const streamText = jest.fn(async function* () { yield JSON.stringify({ segments: source }); });
    const { controller, store } = createHarness({
      llm: { streamText },
      engine: { uploadExplainerBroll: async () => ({ asset: 'seg_speed_broll.mp4', kind: 'video' }) },
    });
    const req = {} as StudioRequest;
    const seed = await controller.create(req, { topic: '显卡速度对比', formatPreset: 'tutorial_16_9', flowStudio: true, autoGenerate: false });
    store.save('local', { ...seed, longForm: undefined }); // 旧短片
    const created = await controller.generateScript(req, seed.id, {});
    expect(created.segments.map(s => s.id)).toEqual(['hook', 'load', 'ask', 'speed', 'cta']);
    expect(created.segments[2].speechBeats).toEqual(question.speechBeats);
    expect(created.segments[2]).not.toHaveProperty('beforeDemoId');
    const edited = controller.update(req, created.id, { segments: source });
    expect(edited.segments.map(s => s.id)).toEqual(source.map(s => s.id));
    await controller.uploadBroll(
      { headers: { 'content-type': 'video/mp4' }, body: Buffer.from('mock') } as unknown as StudioRequest,
      created.id, 'speed',
    );
    const next = await controller.generateScript(req, created.id, {});
    expect(next.segments.map(s => s.id)).toEqual(source.map(s => s.id));
    expect(next.segments[3]).toMatchObject({ id: 'speed', brollAsset: 'seg_speed_broll.mp4' });
    expect(next.segments[1].speechBeats).toEqual(question.speechBeats);
    expect(streamText).toHaveBeenCalledTimes(2);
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

    // 更新段落并透传 exportPack
    const updated = controller.update(req, created.id, {
      themeAccent: 'amber',
      segments: created.segments.map((s) =>
        s.id === 'walkthrough_1' ? { ...s, calloutBox: { x: 0.1, y: 0.2, w: 0.5, h: 0.4, label: '重点区域' } } : s,
      ),
    });
    expect(updated.themeAccent).toBe('amber');
    expect(updated.segments).toHaveLength(9);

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

  test('不传 strategy 时严格跟随模型管理选定声音模型，并支持单段覆盖重合成', async () => {
    const req = {} as StudioRequest;
    const models = new ModelSettings();
    const added = models.add('local', {
      provider: 'volcengineVoice2',
      model: 'seed-icl-2.0',
      name: '火山 2.0',
      apiKey: 'tok-v3',
      appId: 'app-12345',
      speakerId: 'S_5YSOBVvj2',
      speedRatio: 1.1,
    });
    const voiceProfileId = added.profiles.find((p) => p.kind === 'voice')!.id;

    const synthesizeLocalMock = jest
      .fn()
      .mockResolvedValue({ asset: 'seg_hook_rec.wav', hasVideo: false, durationSec: 2.8, provider: 'local' });
    const synthesizeVolcMock = jest
      .fn()
      .mockResolvedValueOnce(Buffer.from('RIFF-v3-wav'))
      .mockRejectedValueOnce(new Error('火山引擎声音合成失败（HTTP 401 · code=45000010 · 鉴权失败）'));
    const startExternalJob = jest.fn(async () => ({ id: 'job-voice-1' }));
    const updateExternalJob = jest.fn(async () => undefined);

    const { controller } = createHarness({
      llm: { streamText: () => null },
      engine: {
        synthesizeExplainerSegmentLocalTts: synthesizeLocalMock,
        startExternalJob,
        updateExternalJob,
      },
      volcengineTts: { synthesize: synthesizeVolcMock },
      models,
    });

    const proj = await controller.create(req, {
      topic: '模型管理统一路由测试',
      mode: 'voice_clone',
      autoGenerate: false,
    });

    // 1. 默认未选远端声音模型 -> 仅走本地（即使本地失败也不自动兜底）
    const localRes = await controller.synthesizeVoice(req, proj.id, { segIds: ['hook'] });
    expect(localRes.results).toEqual([{ segId: 'hook', status: 'ok', provider: 'local', durationSec: 2.8 }]);
    expect(localRes.jobId).toBe('job-voice-1');
    expect(synthesizeVolcMock).not.toHaveBeenCalled();

    // 2. 在模型管理切换为火山引擎 2.0 -> 仅走火山引擎，单段 overwrite=true 可重合成 hook 并上报任务日志
    models.select('local', 'voice', voiceProfileId);
    const volcRes = await controller.synthesizeVoice(req, proj.id, { segIds: ['hook'], overwrite: true });
    expect(volcRes.results).toEqual([{ segId: 'hook', status: 'ok', provider: 'volcengine', durationSec: 4.2 }]);
    expect(volcRes.jobId).toBe('job-voice-1');
    expect(synthesizeLocalMock).toHaveBeenCalledTimes(1);
    expect(synthesizeVolcMock).toHaveBeenCalledTimes(1);
    expect(volcRes.project.segments.find((s) => s.id === 'hook')?.voiceProvider).toBe('volcengine');
    expect(volcRes.project.segments.find((s) => s.id === 'hook')?.voiceSpeedRatio).toBe(1.1);

    // 3. 合成失败时向任务中心写入详细错误日志并标记 failed（且不打印台词全文）
    const failRes = await controller.synthesizeVoice(req, proj.id, { segIds: ['hook'], overwrite: true });
    expect(failRes.results[0]).toMatchObject({ segId: 'hook', status: 'failed' });
    expect(startExternalJob).toHaveBeenCalledTimes(3);
    expect(updateExternalJob).toHaveBeenLastCalledWith(
      'job-voice-1',
      expect.objectContaining({
        status: 'failed',
      }),
    );
    const allLogs = updateExternalJob.mock.calls.map((c) => JSON.stringify(c)).join('\n');
    expect(allLogs).toContain('HTTP 401');
    expect(allLogs).not.toContain('tok-v3');
  });

  test('封面设计限定来源为本项目合法段落，焦点和模板不可越界，上传状态不能伪造', async () => {
    const req = {} as StudioRequest;
    const { controller } = createHarness();
    const design = { template: 'metric', source: 'recording:hook', highlight: '3 步', locked: false };
    const input = { topic: '口播测试', autoGenerate: false };
    await expect(controller.create(req, { ...input, coverDesign: { ...design, template: 'custom' } }))
      .rejects.toThrow(BadRequestException);
    const project = await controller.create(req, { ...input, hasCoverSource: true });
    expect(project.coverSubtitle).toEqual('');
    expect(project.hasCoverSource).toBeUndefined();
    const id = project.id;
    for (const coverDesign of [
      null, [], {}, { ...design, path: '../any' }, { ...design, locked: 'true' }, { ...design, highlight: 'a'.repeat(25) },
      ...['../portrait', 'broll:unknown', 'recording:../demo', 'upload:hook', 'portrait.png', 1].map(source => ({ ...design, source })),
      ...[null, {}, { x: 1.1, y: 0 }, { x: 1, y: -1 }, { x: NaN, y: 1 }, { x: 1, y: '1' },
        { x: 0, y: 1, z: 2 }].map(focalPoint => ({ ...design, focalPoint })),
    ]) {
      expect(() => controller.update(req, id, { coverDesign })).toThrow(BadRequestException);
    }
    for (const source of ['auto', 'portrait', 'upload', 'broll:demo', 'recording:hook']) {
      const coverDesign = { ...design, source, focalPoint: { x: 0, y: 1 } };
      const saved = controller.update(req, id, { coverDesign, hasCoverSource: true });
      expect(saved.coverDesign).toEqual(coverDesign);
      expect(saved.hasCoverSource).toBeUndefined();
    }
    const trimmed = controller.update(req, id, { segments: project.segments.slice(1) });
    expect(trimmed.coverDesign).toEqual({ ...design, source: 'auto' });
  });

  test.each(['short_9_16', 'tutorial_16_9'])('%s 重写脚本尊重封面锁定，解锁后允许模型留空副标题', async formatPreset => {
    const req = {} as StudioRequest;
    const streamText = jest.fn(async function* () {
      yield JSON.stringify({ coverTitle: '生成标题', coverSubtitle: '', segments: [{ id: 'hook', narration: '新稿' }] });
    });
    const { controller } = createHarness({ llm: { streamText } });
    const coverDesign = { template: 'portrait', source: 'recording:hook', highlight: '定稿', locked: true };
    const copy = { coverTitle: '定稿', coverSubtitle: '手填', coverDesign };
    const project = await controller.create(req, { topic: '脚本重写', formatPreset, ...copy });
    expect(project).toMatchObject(copy);
    expect(project.segments[0].narration).toBe('新稿');
    controller.update(req, project.id, { coverDesign: { ...coverDesign, locked: false } });
    const updated = await controller.generateScript(req, project.id, {});
    expect(updated).toMatchObject({ coverTitle: '生成标题', coverSubtitle: '' });
    expect(streamText).toHaveBeenCalledTimes(2);
  });

  test('脚本重写不能静默替换已锁定的来源段，解锁后可恢复自动选图', async () => {
    const req = {} as StudioRequest;
    const streamText = jest.fn(async function* () {
      yield JSON.stringify({ segments: [{ id: 'hook', narration: '新稿' }] });
    });
    const { controller } = createHarness({ llm: { streamText } });
    const coverDesign = { template: 'product', source: 'broll:demo', highlight: '', locked: true };
    const project = await controller.create(req, { topic: '来源段落', coverDesign, autoGenerate: false });
    await expect(controller.generateScript(req, project.id, {})).rejects.toThrow(ConflictException);
    expect((await controller.detail(req, project.id)).project).toEqual(project);
    controller.update(req, project.id, { coverDesign: { ...coverDesign, locked: false } });
    const updated = await controller.generateScript(req, project.id, {});
    expect(updated.coverDesign?.source).toBe('auto');
  });

  test('精剪导出复用当前账号同项目发布包的已选封面版本', async () => {
    const list = jest.fn();
    const { controller, engine } = createHarness({ publishes: { list } as unknown as PublishPackStore });
    const req = {} as StudioRequest;
    const { id } = await controller.create(req, { topic: '测试同步', autoGenerate: false });
    const selected = {
      cover: { coverTitle: '定稿标题', coverSubtitle: '定稿副标题', coverDesign: { template: 'metric' } },
      covers: { version: 'b'.repeat(32) },
    };
    list.mockReturnValue([
      { id: 'other', source: { kind: 'explainer', projectId: 'other' }, explainer: selected },
      { id: 'chosen', source: { kind: 'explainer', projectId: id }, explainer: selected },
    ]);
    await controller.exportPack(req, id);
    expect(list).toHaveBeenCalledWith('local');
    expect(engine.exportExplainerPack).toHaveBeenCalledWith('local', id, expect.objectContaining({
      coverTitle: '定稿标题', coverSubtitle: '定稿副标题',
      publishCover: { packId: 'chosen', version: 'b'.repeat(32), template: 'metric' },
    }));
  });

  test('封面预览与导出共享已保存数据，上传仅更新本账号底图状态，异步导出保护新编辑', async () => {
    const req = {} as StudioRequest;
    const { controller, engine, mockPack } = createHarness({ chatcut: {} });
    const { id } = await controller.create(req, { topic: '上传底图', autoGenerate: false });
    const upload = { body: Buffer.from('image'), headers: { 'content-type': 'image/png' } } as StudioRequest;
    const outsider = { ...upload, studioUser: 'other' } as StudioRequest;
    expect(() => controller.uploadCoverSource({ headers: {} } as StudioRequest, id)).toThrow(BadRequestException);
    await expect(controller.uploadCoverSource(outsider, id)).rejects.toThrow(NotFoundException);
    await expect(controller.generateCovers(outsider, id)).rejects.toThrow(NotFoundException);
    expect(engine.uploadExplainerCoverSource).not.toHaveBeenCalled();
    expect(engine.generateExplainerCovers).not.toHaveBeenCalled();
    const coverDesign = { template: 'product', source: 'upload', highlight: '主图', locked: true };
    jest.mocked(engine.uploadExplainerCoverSource).mockImplementationOnce(async () => {
      controller.update(req, id, { coverTitle: '新主图', coverDesign });
      return { asset: 'cover_source.png' };
    });
    const { project } = await controller.uploadCoverSource(upload, id);
    expect(project).toMatchObject({ coverTitle: '新主图', coverDesign, hasCoverSource: true });
    expect(engine.uploadExplainerCoverSource).toHaveBeenCalledWith('local', id, upload.body, 'image/png');
    const result = await controller.generateCovers(req, id);
    expect(result.version).toEqual('a'.repeat(32));
    expect((await controller.detail(req, id)).project).toEqual(project);
    const payload = jest.mocked(engine.generateExplainerCovers).mock.calls[0][2];
    expect(payload).toMatchObject({ coverDesign, coverTitle: project.coverTitle, themeAccent: project.themeAccent });
    await controller.sendToChatCut(req, id);
    expect(engine.exportExplainerPack).toHaveBeenCalledWith('local', id, payload);
    jest.mocked(engine.exportExplainerPack).mockImplementationOnce(async () => {
      controller.update(req, id, { coverTitle: '导出时的新标题' });
      return mockPack;
    });
    await expect(controller.exportPack(req, id)).rejects.toThrow(ConflictException);
    expect((await controller.detail(req, id)).project.coverTitle).toBe('导出时的新标题');
  });

  test('未铺入任何片段时保留讲解预览，不将空工程标记为已同步', async () => {
    const { controller, mockPack } = createHarness({ chatcut: {
      createAndPopulateProject: async () => ({
        chatcutProjectId: 'empty-project', importedCount: 2, placedClips: 0,
        markersAdded: 1, captionsImported: true, warnings: ['铺轨失败'],
      }),
    } });
    const req = {} as StudioRequest;
    const { id } = await controller.create(req, { topic: '空工程', formatPreset: 'tutorial_16_9', autoGenerate: false });
    mockPack.previewAsset = 'guided_preview.mp4';
    await expect(controller.sendToChatCut(req, id)).rejects.toThrow('时间线');
    const { project } = await controller.detail(req, id);
    expect(project.chatcutSyncedAt).toBeUndefined();
    expect(project.previewAsset).toBe('guided_preview.mp4');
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

    const version = 'b'.repeat(32);
    for (const asset of [
      'chatcut_pack.zip', 'aroll_merged.mp4', 'cover.png', 'cover_6_7.png', 'cover_16_9.png', 'cover_3_4.png',
      'cover_source.png', `cover_${version}_product_3_4.png`, `cover_${version}_portrait_9_16.png`, `cover_${version}_metric_16_9.png`,
    ]) {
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
    for (const asset of [
      '../cover_source.png', 'cover_b_product_3_4.png', `cover_${version}_custom_3_4.png`,
      `cover_${version}_product_4_3.png`, `cover_${version}_portrait_6_7.png.bak`,
    ]) {
      await expect(harness.controller.media(req, {} as import('express').Response, proj.id, asset))
        .rejects.toThrow(NotFoundException);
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
    expect(generateMock).toHaveBeenCalledWith('local', expect.objectContaining({
      segId: 'hook', prompt: expect.stringContaining('交代本期主题'),
    }));
    expect(engine.uploadExplainerSegmentAvatarVideo).toHaveBeenCalledWith(
      'local', proj.id, 'hook', Buffer.from('mp4:hook'), 'video/mp4', true,
    );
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
    // 新建横屏教程默认保护讲解停顿，旧版参数另外验证。
    const defaults = { enhance: true, shortenPauses: false, tempo: 1 };
    expect(engine.generateExplainerSegmentLocalAvatar).toHaveBeenCalledWith('local', proj2.id, 'hook', defaults);
    expect(localGen.project.localAvatarOptions).toEqual(defaults);
    expect(localGen.project.segments[0].localAvatarOptions).toEqual(defaults);

    // 移除底片视频
    const delVid = await controller.deleteAvatarBaseVideo(req, proj2.id);
    expect(delVid.project.avatarBaseVideoAsset).toBeUndefined();
  });

  test('本机分身优先使用本次参数，记住项目设置，合片和导出只按成功生成的段落快照跳过二次裁停顿', async () => {
    const req = {} as StudioRequest;
    const { controller, engine } = createHarness();
    const original = { enhance: true, shortenPauses: true, tempo: 0.9 };
    const changed = { enhance: false, shortenPauses: false, tempo: 1.25 };
    const { id } = await controller.create(req, { topic: '本机节奏', autoGenerate: false, localAvatarOptions: original });
    await controller.applyDefaultAvatar(req, id);
    await controller.synthesizeVoice(req, id, { strategy: 'local_only' });
    const first = await controller.generateAvatar(req, id, { segIds: ['hook'] });
    expect(first.project.segments[0].localAvatarOptions).toEqual(original);
    const second = await controller.generateAvatar(req, id, { segIds: ['value'], localAvatarOptions: changed });
    expect(second.project.localAvatarOptions).toEqual(changed);
    expect(second.project.segments[1].localAvatarOptions).toEqual(changed);
    const third = await controller.generateAvatar(req, id, { segIds: ['demo'] });
    expect(engine.generateExplainerSegmentLocalAvatar).toHaveBeenCalledWith('local', id, 'demo', changed);

    const edited = controller.update(req, id, {
      localAvatarOptions: original,
      segments: third.project.segments.map(s => ({ ...s, localAvatarOptions: changed, sourceAudioDurationSec: 99 })),
    });
    expect(edited.segments[0].localAvatarOptions).toEqual(original);
    expect(edited.segments[0].sourceAudioDurationSec).toBeUndefined();
    expect(edited.segments[3].localAvatarOptions).toBeUndefined();
    expect((await controller.generateScript(req, id, {})).segments[0].localAvatarOptions).toEqual(original);
    await controller.exportPack(req, id);
    const segments = jest.mocked(engine.exportExplainerPack).mock.calls[0][2].segments;
    expect(segments.filter(s => s.localPausesShortened).map(s => s.id)).toEqual(['hook']);
    expect(segments[1]).not.toHaveProperty('localPausesShortened');
    expect(segments[0]).not.toHaveProperty('localAvatarOptions');
    await controller.generateAvatar(req, id, { segIds: ['value'], overwrite: true });
    expect(engine.generateExplainerSegmentLocalAvatar).toHaveBeenLastCalledWith('local', id, 'value', original);
    expect(engine.explainerMedia).toHaveBeenLastCalledWith('local', id, 'seg_value_rec.wav', expect.anything());
  });

  test('本机分身参数严格验证并与云端隔离', async () => {
    const req = {} as StudioRequest;
    const { controller, engine } = createHarness();
    const valid = { enhance: false, shortenPauses: true, tempo: 1.1 };
    const { id } = await controller.create(req, { topic: '参数校验', autoGenerate: false });
    await controller.applyDefaultAvatar(req, id);
    for (const localAvatarOptions of [
      null, true, [], {}, { ...valid, enhance: 1 }, { ...valid, shortenPauses: 'false' },
      { ...valid, unknown: 1 }, ...['1.2', NaN, Infinity, 0.899, 1.251].map(tempo => ({ ...valid, tempo })),
    ]) {
      expect(() => controller.update(req, id, { localAvatarOptions })).toThrow(BadRequestException);
      await expect(controller.generateAvatar(req, id, { localAvatarOptions })).rejects.toThrow(BadRequestException);
    }
    await expect(controller.generateAvatar(req, id, { model: 'kling_avatar_v2_std', localAvatarOptions: valid }))
      .rejects.toThrow('仅适用于 MuseTalk');
    expect(engine.generateExplainerSegmentLocalAvatar).not.toHaveBeenCalled();
  });

  test('本机重生成失败不伪造快照，推理期间的项目修改不会被覆盖', async () => {
    const req = {} as StudioRequest;
    const { controller, engine } = createHarness();
    const { id } = await controller.create(req, { topic: '生成中编辑', autoGenerate: false });
    await controller.applyDefaultAvatar(req, id);
    await controller.synthesizeVoice(req, id, { strategy: 'local_only' });
    const saved = await controller.generateAvatar(req, id, { segIds: ['hook'] });
    const options = { enhance: false, shortenPauses: false, tempo: 1.2 };
    const input = { model: 'local_musetalk', segIds: ['hook'], localAvatarOptions: options, overwrite: true };
    const generate = jest.mocked(engine.generateExplainerSegmentLocalAvatar);
    generate.mockRejectedValueOnce(new Error('本机推理失败'));
    const failed = await controller.generateAvatar(req, id, input);
    expect(failed.results[0].status).toBe('failed');
    expect(failed.project.localAvatarOptions).toEqual(options);
    expect(failed.project.segments[0]).toEqual(saved.project.segments[0]);
    generate.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      controller.update(req, id, { title: '推理期间新标题', localAvatarOptions: saved.project.localAvatarOptions });
      return { asset: 'seg_hook_rec.mp4', hasVideo: true, durationSec: 3 };
    });
    const stale = await controller.generateAvatar(req, id, input);
    expect(stale.results[0].message).toContain('项目已更新');
    expect(stale.project.title).toBe('推理期间新标题');
    expect(stale.project.localAvatarOptions).toEqual(saved.project.localAvatarOptions);
    expect(stale.project.segments[0]).toEqual(saved.project.segments[0]);
  });

  test('按原 WAV 时长切换云端，成功换模型、覆盖或删除声音后清空本机快照', async () => {
    const req = {} as StudioRequest;
    const colab = { status: jest.fn(), generate: jest.fn() };
    const fal = jest.fn().mockResolvedValue({ video: Buffer.from('mp4') });
    const { controller, engine } = createHarness({
      colab,
      avatarVideo: { generate: fal },
      volcengineTts: { synthesize: jest.fn(async () => Buffer.from('wav')) },
    });
    const { id } = await controller.create(req, { topic: '配音更新', autoGenerate: false });
    await controller.applyDefaultAvatar(req, id);
    await controller.synthesizeVoice(req, id, { strategy: 'local_only' });
    jest.mocked(engine.generateExplainerSegmentLocalAvatar).mockImplementation(async (_scope, _id, segId) => ({
      asset: `seg_${segId}_rec.mp4`, hasVideo: true, durationSec: 55, sourceAudioDurationSec: 65,
    }));
    const local = await controller.generateAvatar(req, id, { scope: 'all_on_camera' });
    expect(local.project.segments[0]).toMatchObject({ recordingDurationSec: 55, sourceAudioDurationSec: 65 });
    const replace = { segIds: ['hook'], overwrite: true };
    const tooLong = await controller.generateAvatar(req, id, { ...replace, model: 'colab_latentsync', colabConfirmed: true });
    expect(tooLong.results[0].message).toContain('60 秒');
    expect(colab.generate).not.toHaveBeenCalled();
    await controller.generateAvatar(req, id, { ...replace, model: 'kling_avatar_v2_std' });
    expect(fal).toHaveBeenCalledWith('local', expect.objectContaining({ durationSec: 65 }));
    await controller.synthesizeVoice(req, id, { segIds: ['value'], strategy: 'local_only', overwrite: true });
    await controller.synthesizeVoice(req, id, { segIds: ['demo'], strategy: 'volcengine_only', overwrite: true });
    await controller.uploadRecording(
      { headers: { 'content-type': 'audio/wav' }, body: Buffer.from('wav') } as StudioRequest, id, 'pitfall',
    );
    const { project } = await controller.deleteMedia(req, id, 'cta', 'recording');
    expect(project.localAvatarOptions).toEqual(local.project.localAvatarOptions);
    for (const seg of project.segments) {
      expect(seg.localAvatarOptions).toBeUndefined();
      expect(seg.sourceAudioDurationSec).toBeUndefined();
    }
  });

  test('本地 LatentSync 使用独立状态和本地队列，保留原 WAV 时长和 MuseTalk 画面偏好', async () => {
    const req = {} as StudioRequest;
    const model = 'local_latentsync';
    const latentsync = { available: true, cached: true, modelRepo: 'mlpupil/latentsync-1.6-mlx', reason: null };
    const colab = { generate: jest.fn(), status: jest.fn() };
    const fal = jest.fn();
    const generate = jest.fn().mockResolvedValue({
      asset: 'seg_hook_rec.mp4', hasVideo: true, durationSec: 48, sourceAudioDurationSec: 60,
    });
    const { controller, engine, store } = createHarness({
      avatarVideo: { generate: fal }, colab,
      engine: {
        startExternalJob: jest.fn(),
        getExplainerLocalAvatarStatus: jest.fn(async () => ({
          available: false, cached: false, modelRepo: 'MuseTalk', hasDefaultBaseVideo: true,
          hasDefaultPortrait: true, latentsync,
        })),
        generateExplainerSegmentLocalLatentSync: generate,
      },
    });
    const status = await controller.avatarStatus(req);
    expect(status.local.latentsync).toEqual(latentsync);
    expect(status.defaultModel).toBe('local_musetalk');
    expect(status.models.find(m => m.id === model)).toMatchObject({
      provider: 'local', pricePerSecUsd: 0, maxDurationSec: 60, endpoint: `local/${latentsync.modelRepo}`,
    });
    const localAvatarOptions = { enhance: true, shortenPauses: true, tempo: 1.2 };
    const { id } = await controller.create(req, { topic: '本地时序口型', autoGenerate: false, localAvatarOptions });
    await controller.applyDefaultAvatar(req, id);
    await controller.synthesizeVoice(req, id, { strategy: 'local_only' });
    const options = { ...localAvatarOptions, enhance: false };
    const saved = controller.update(req, id, { avatarModel: model, localAvatarOptions: options });
    expect(saved.localAvatarOptions).toEqual(options);
    controller.update(req, id, { localAvatarOptions });
    const input = { segIds: ['hook'], overwrite: true, localAvatarOptions: options };
    const { project } = await controller.generateAvatar(req, id, input);
    expect(engine.startExternalJob).toHaveBeenCalledWith(expect.objectContaining({ kind: 'explainer-avatar', queue: 'local' }));
    expect(generate).toHaveBeenCalledWith('local', id, 'hook', options);
    expect(project.localAvatarOptions).toEqual(localAvatarOptions);
    const edited = controller.update(req, id, { segments: project.segments });
    expect(edited.segments[0]).toMatchObject({
      avatarModel: model, sourceAudioDurationSec: 60, recordingDurationSec: 48, localAvatarOptions: options,
    });
    await controller.exportPack(req, id);
    expect(jest.mocked(engine.exportExplainerPack).mock.calls[0][2].segments[0].localPausesShortened).toBe(true);
    generate.mockRejectedValueOnce(new Error('推理失败'));
    const failed = await controller.generateAvatar(req, id, { ...input, model });
    expect(failed.results[0].status).toBe('failed');
    expect(failed.project.segments[0]).toEqual(edited.segments[0]);
    const long = store.get('local', id);
    long.segments[0].sourceAudioDurationSec = 60.01;
    store.save('local', long);
    expect((await controller.generateAvatar(req, id, input)).results[0].message).toContain('60 秒');
    expect(generate).toHaveBeenCalledTimes(2);
    expect(engine.generateExplainerSegmentLocalAvatar).not.toHaveBeenCalled();
    expect(engine.uploadExplainerSegmentAvatarVideo).not.toHaveBeenCalled();
    expect(colab.status).not.toHaveBeenCalled();
    expect(colab.generate).not.toHaveBeenCalled();
    expect(fal).not.toHaveBeenCalled();
    await controller.generateAvatar(req, id, { segIds: ['hook'], overwrite: true, model: 'local_musetalk' });
    expect(engine.generateExplainerSegmentLocalAvatar).toHaveBeenCalledWith('local', id, 'hook', localAvatarOptions);
  });

  test('本地 LatentSync 拒绝纯照片、旧版引擎、未就绪环境及缺少权重，未知模型不回退云端', async () => {
    const req = {} as StudioRequest;
    const fal = jest.fn();
    const generate = jest.fn();
    const { controller, engine } = createHarness({
      avatarVideo: { generate: fal }, engine: { generateExplainerSegmentLocalLatentSync: generate },
    });
    const { id } = await controller.create(req, { topic: '本地状态', autoGenerate: false });
    await controller.uploadAvatarPortrait({ headers: { 'content-type': 'image/png' }, body: Buffer.from('png') } as StudioRequest, id);
    const input = { model: 'local_latentsync', segIds: ['hook'] };
    await expect(controller.generateAvatar(req, id, input)).rejects.toThrow('动态底片');
    await controller.applyDefaultAvatar(req, id);
    await controller.synthesizeVoice(req, id, { strategy: 'local_only' });
    expect((await controller.avatarStatus(req)).local.latentsync).toMatchObject({ available: false, cached: false });
    await expect(controller.generateAvatar(req, id, input)).rejects.toThrow('未提供本地 LatentSync 状态');
    const local = await engine.getExplainerLocalAvatarStatus('local');
    for (const available of [true, false]) {
      const latentsync = { available, cached: !available, modelRepo: 'local', reason: '环境或权重缺失' };
      jest.mocked(engine.getExplainerLocalAvatarStatus).mockResolvedValueOnce({ ...local, latentsync });
      await expect(controller.generateAvatar(req, id, input)).rejects.toThrow('环境或权重缺失');
    }
    controller.update(req, id, { avatarModel: 'kling_avatar_v2_std' });
    await expect(controller.generateAvatar(req, id, { model: 'local_unknown' })).rejects.toThrow('不支持');
    expect(generate).not.toHaveBeenCalled();
    expect(engine.generateExplainerSegmentLocalAvatar).not.toHaveBeenCalled();
    expect(fal).not.toHaveBeenCalled();
  });

  test('Colab 需主动探活和确认，只发送动态底片和 WAV。生成后可以用原配音切回 MuseTalk', async () => {
    const req = {} as StudioRequest;
    const colab = {
      status: jest.fn(async () => ({ available: true })),
      generate: jest.fn(async () => Buffer.from('silent-mp4')),
    };
    const fal = jest.fn();
    const { controller, engine } = createHarness({ colab, avatarVideo: { generate: fal } });
    const status = await controller.avatarStatus(req);
    expect(status.models.find(m => m.id === 'colab_latentsync')).toMatchObject({ provider: 'colab' });
    expect(status.configured).toBe(false);
    expect(colab.status).not.toHaveBeenCalled();
    expect((await controller.avatarStatus(req, '1')).colab?.available).toBe(true);
    const { id } = await controller.create(req, { topic: '选择口型模型', autoGenerate: false });
    const model = 'colab_latentsync';
    const input = { model, segIds: ['hook'], colabConfirmed: true };
    await controller.uploadAvatarPortrait(
      { headers: { 'content-type': 'image/png' }, body: Buffer.from('png') } as StudioRequest, id,
    );
    await expect(controller.generateAvatar(req, id, input)).rejects.toThrow('动态底片');
    await controller.applyDefaultAvatar(req, id);
    await controller.deleteAvatarPortrait(req, id);
    await controller.synthesizeVoice(req, id, { strategy: 'local_only' });
    expect(controller.update(req, id, { avatarModel: model }).avatarModel).toBe(model);
    await expect(controller.generateAvatar(req, id, { model })).rejects.toThrow('确认上传');
    await expect(controller.generateAvatar(req, id, { colabConfirmed: true })).rejects.toThrow('明确选择');
    expect(colab.generate).not.toHaveBeenCalled();
    const { project, results } = await controller.generateAvatar(req, id, input);
    expect(results).toEqual([expect.objectContaining({ status: 'ok', model })]);
    expect(project.segments[0]).toMatchObject({ recordingAsset: 'seg_hook_rec.mp4', avatarModel: model });
    expect(colab.generate).toHaveBeenCalledWith('local', Buffer.from('asset:avatar_base.mp4'), Buffer.from('asset:seg_hook_rec.wav'));
    expect(engine.uploadExplainerSegmentAvatarVideo).toHaveBeenCalledWith('local', id, 'hook', Buffer.from('silent-mp4'), 'video/mp4', false);
    expect((await controller.generateAvatar(req, id, input)).results[0].status).toBe('skipped');
    const local = await controller.generateAvatar(req, id, { model: 'local_musetalk', segIds: ['hook'], overwrite: true });
    expect(local.project.segments[0].avatarModel).toBe('local_musetalk');
    expect(engine.generateExplainerSegmentLocalAvatar).toHaveBeenCalledTimes(1);
    expect(colab.generate).toHaveBeenCalledTimes(1);
    expect(fal).not.toHaveBeenCalled();
  });

  test('Colab 失败、超长配音和推理中编辑项目都不会覆盖既有片段或改用其他模型', async () => {
    const req = {} as StudioRequest;
    const generate = jest.fn().mockRejectedValueOnce(new Error('Colab 已断开'));
    const { controller, engine, store } = createHarness({ colab: { generate, status: jest.fn() } });
    const { id } = await controller.create(req, { topic: '保护既有片段', autoGenerate: false });
    await controller.applyDefaultAvatar(req, id);
    await controller.synthesizeVoice(req, id, { strategy: 'local_only' });
    await controller.generateAvatar(req, id, { model: 'local_musetalk', segIds: ['hook'] });
    const input = { model: 'colab_latentsync', segIds: ['hook'], colabConfirmed: true, overwrite: true };
    const failed = await controller.generateAvatar(req, id, input);
    expect(failed.results[0]).toMatchObject({ status: 'failed', message: 'Colab 已断开' });
    expect(failed.project.segments[0].avatarModel).toBe('local_musetalk');
    generate.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      controller.update(req, id, { title: '生成过程中更新' });
      return Buffer.from('mp4');
    });
    const stale = await controller.generateAvatar(req, id, input);
    expect(stale.results[0].message).toContain('项目已更新');
    const changed = store.get('local', id);
    expect(changed.title).toBe('生成过程中更新');
    changed.segments[0].recordingDurationSec = 65;
    store.save('local', changed);
    expect((await controller.generateAvatar(req, id, input)).results[0].message).toContain('60 秒');
    expect(generate).toHaveBeenCalledTimes(2);
    expect(engine.uploadExplainerSegmentAvatarVideo).not.toHaveBeenCalled();
    expect(engine.generateExplainerSegmentLocalAvatar).toHaveBeenCalledTimes(1);
  });

  test('previewVolcengineVoice 校验参数并按指定 profileId 与语速返回 WAV', async () => {
    const synthesizeMock = jest.fn(async () => Buffer.from('RIFF-preview-wav'));
    const { service } = createHarness({
      volcengineTts: { synthesize: synthesizeMock },
    });

    await expect(service.previewVolcengineVoice('local', { text: '   ' })).rejects.toThrow(BadRequestException);
    await expect(
      service.previewVolcengineVoice('local', { text: '试听', profileId: '../bad' }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      service.previewVolcengineVoice('local', { text: '试听', speedRatio: 2.5 }),
    ).rejects.toThrow(BadRequestException);

    const wav = await service.previewVolcengineVoice('local', {
      text: '你好，这是一段语速试听。',
      profileId: 'voice-profile-1',
      speedRatio: 1.15,
    });
    expect(wav.equals(Buffer.from('RIFF-preview-wav'))).toBe(true);
    expect(synthesizeMock).toHaveBeenCalledWith('local', '你好，这是一段语速试听。', {
      profileId: 'voice-profile-1',
      speedRatio: 1.15,
      signal: undefined,
    });
  });

  async function voiceCheckHarness() {
    const req = {} as StudioRequest;
    const models = new ModelSettings();
    const profile = models.add('local', {
      provider: 'volcengineVoice2', name: '火山', model: 'seed-icl-2.0',
      speakerId: 'speaker-a', speedRatio: 1.2, apiKey: 'test-only-token',
    }).profiles[0];
    models.select('local', 'voice', profile.id);
    const synthesize = jest.fn(async () => Buffer.from('RIFF-test'));
    const harness = createHarness({ models, volcengineTts: { synthesize } });
    const { id } = await harness.controller.create(req, { topic: '生成前配音检查', autoGenerate: false });
    return { ...harness, req, id, models, profile, synthesize };
  }

  test('自动讲解从脚本到云端分句、时间轴配音、导出预览，改词后阻止旧声音复用', async () => {
    const { models, req } = await voiceCheckHarness();
    const source = [
      { text: '今天用猜图来测识别速度。', tone: 'explain', pauseAfterMs: 1300 },
      { text: '看右边的计时器。', tone: 'reaction', pauseAfterMs: 580 },
    ];
    const streamText = jest.fn(async function* () {
      yield JSON.stringify({ segments: [{ id: 'hook', role: 'hook', visualType: 'talking_full',
        speechBeats: source, recordingAsset: 'seg_hook_rec.mp4', recordingHasVideo: true }] });
    });
    const synthesize = jest.fn(async () => pcm16MonoToWav(Buffer.alloc(48000, 1)));
    const { controller, mockPack, engine, service } = createHarness({ models, llm: { streamText }, volcengineTts: { synthesize } });
    const project = await controller.create(req, { topic: '猜图', formatPreset: 'tutorial_16_9' });
    expect(JSON.stringify(streamText.mock.calls)).toContain('禁止虚构');
    expect(project).toMatchObject({ presentationStyle: 'guided', trimSilence: false, localAvatarOptions: { shortenPauses: false, tempo: 1 } });
    expect(project.segments[0].recordingAsset).toBeUndefined();
    expect(project.segments[0].speechBeats).toEqual(source);
    const { id } = project;
    const segIds = ['hook'];
    const check = controller.checkVoice(req, id, { segIds });
    expect(check.speedRatio).toBe(1.05);
    const voice = await controller.synthesizeVoice(req, id, {
      segIds, expectedVoiceKey: check.key, expectedUpdatedAt: project.updatedAt, overwrite: false,
    });
    expect(voice.results[0].status).toBe('ok');
    expect(synthesize).toHaveBeenCalledTimes(2);
    const seg = voice.project.segments[0];
    expect(seg.speechCues?.[1]).toMatchObject({ startSec: 2.3, endSec: 3.3, tone: 'reaction' });
    expect(seg.voiceSpeedRatio).toBe(1.05);
    expect(controller.checkVoice(req, id, { segIds }).mismatches).toEqual([]);
    const saved = controller.update(req, id, { segments: [{ ...seg, speechCues: [] }], trimSilence: true });
    expect(saved.segments[0].speechCues).toEqual(seg.speechCues);
    expect(saved.trimSilence).toBe(false);
    mockPack.previewAsset = 'guided_preview.mp4';
    expect((await controller.exportPack(req, id)).project.previewAsset).toBe('guided_preview.mp4');
    expect(engine.exportExplainerPack).toHaveBeenCalledWith('local', id, expect.objectContaining({
      presentationStyle: 'guided', segments: [expect.objectContaining({ speechCues: seg.speechCues, brollAsset: null })],
    }));
    const edit = controller.update(req, id, { segments: [{ ...seg, narration: '换一个问题？' }] });
    expect(edit.previewAsset).toBeUndefined();
    await expect(service.openMedia('local', id, 'guided_preview.mp4', new AbortController().signal)).rejects.toThrow('已失效');
    expect(edit.segments[0].recordingOutdated).toBe(true);
    expect(edit.segments[0].speechCues).toBeUndefined();
    expect(controller.checkVoice(req, id, { segIds }).mismatches[0].reason).toContain('台词');
    await expect(controller.exportPack(req, id)).rejects.toThrow('重配');
    await expect(controller.generateAvatar(req, id, { expectedUpdatedAt: 'old' })).rejects.toThrow('已更新');
    const fixed = await controller.synthesizeVoice(req, id, {
      segIds, overwrite: true, expectedVoiceKey: check.key, expectedUpdatedAt: edit.updatedAt,
    });
    expect(fixed.project.segments[0].recordingOutdated).toBeUndefined();
    controller.update(req, id, { segments: [{ ...fixed.project.segments[0], visualType: 'concept_visual', pipCamera: true }] });
    const upload = await controller.uploadRecording(
      { ...req, headers: { 'content-type': 'video/mp4' }, body: Buffer.from('mock') } as unknown as StudioRequest, id, 'hook', '1');
    expect(upload.project.segments[0]).toMatchObject({ visualType: 'talking_full', pipCamera: false, fullScreenRecording: true });
    expect(upload.project.segments[0].speechCues).toBeUndefined();
    expect(upload.project.segments[0].voiceProvider).toBeUndefined();
    expect(controller.checkVoice(req, id, { segIds }).mismatches).toEqual([]);
  });

  test('原声出镜视频在竖屏时间线不被原演示素材遮挡', async () => {
    const { controller, chatcut, mockPack } = createHarness({ chatcut: {} });
    const req = {} as StudioRequest;
    const { id } = await controller.create(req, { topic: '原声短片', formatPreset: 'short_9_16', autoGenerate: false });
    const video = { headers: { 'content-type': 'video/mp4' }, body: Buffer.from('mock') } as unknown as StudioRequest;
    const audio = { ...video, headers: { 'content-type': 'audio/wav' } } as unknown as StudioRequest;
    await expect(controller.uploadRecording(audio, id, 'hook', '1')).rejects.toThrow('带原声');
    const imported = await controller.uploadRecording(video, id, 'hook', '1');
    expect(imported.project.segments[0].visualType).toBe('talking_head');
    controller.update(req, id, { segments: imported.project.segments });
    mockPack.clips[0].broll = { kind: 'image', fileName: 'hook.png', relPath: 'broll/hook.png', absPath: '/tmp/hook.png' };
    const result = await controller.sendToChatCut(req, id);
    expect(chatcut?.createAndPopulateProject).toHaveBeenCalledWith(expect.objectContaining({
      pack: expect.objectContaining({ clips: [expect.objectContaining({ broll: null })] }),
    }));
    expect(result.pack.clips[0].broll?.fileName).toBe('hook.png');
  });

  test('经典横屏不动原节奏，切换后本地合成使用分句，竖屏不启用横屏预览', async () => {
    const req = {} as StudioRequest;
    const { controller, engine } = createHarness();
    const classic = await controller.create(req, {
      topic: '保留旧稿', presentationStyle: 'classic', formatPreset: 'tutorial_16_9', autoGenerate: false,
    });
    expect(classic.trimSilence).toBe(true);
    expect(classic.segments[0].speechBeats).toBeUndefined();
    const guided = controller.update(req, classic.id, { presentationStyle: 'guided' });
    const segIds = ['hook'];
    const result = await controller.synthesizeVoice(req, classic.id, { segIds });
    expect(engine.synthesizeExplainerSegmentLocalTts).toHaveBeenCalledWith('local', classic.id, 'hook',
      expect.objectContaining({ speechBeats: guided.segments[0].speechBeats }));
    expect(result.project.segments[0].recordingAsset).toBeDefined();
    expect(controller.checkVoice(req, classic.id, { segIds }).mismatches[0].reason).toContain('缺少讲解节奏');
    const vertical = controller.update(req, classic.id, { formatPreset: 'short_9_16' });
    expect(vertical.presentationStyle).toBe('classic');
    expect(vertical.segments[0].speechBeats).toBeUndefined();
  });

  test('分身生成前只重配目标中来源或语速不符的段落，保留匹配的视频和手录音频', async () => {
    const { req, id, controller, store, engine, synthesize } = await voiceCheckHarness();
    await controller.synthesizeVoice(req, id, { segIds: ['hook', 'pitfall'] });
    await controller.synthesizeVoice(req, id, { segIds: ['value', 'cta'], strategy: 'local_only' });
    await controller.synthesizeVoice(req, id, { segIds: ['demo'], speedRatio: 1.05 });
    await controller.applyDefaultAvatar(req, id);
    await controller.generateAvatar(req, id, { segIds: ['hook', 'value', 'demo'], model: 'local_musetalk' });
    await controller.uploadRecording(
      { ...req, headers: { 'content-type': 'audio/wav' }, body: Buffer.from('wav') } as unknown as StudioRequest,
      id, 'pitfall',
    );
    const before = store.get('local', id);
    const segIds = ['hook', 'value', 'demo', 'pitfall', 'value'];
    synthesize.mockClear();
    jest.mocked(engine.uploadExplainerRecording).mockClear();
    const check = controller.checkVoice(req, id, { segIds, updatedAt: before.updatedAt });
    expect(check).toMatchObject({ provider: 'volcengine', speedRatio: 1.2 });
    expect(check.mismatches.map(m => m.segId)).toEqual(['value', 'demo']);
    expect(check.mismatches[0].reason).toContain('本地');
    expect(check.mismatches[1].reason).toContain('1.05');
    expect(synthesize).not.toHaveBeenCalled();
    expect(store.get('local', id)).toEqual(before);

    const revoice = (segId: string) => controller.synthesizeVoice(req, id, {
      segIds: [segId], overwrite: true, expectedVoiceKey: check.key,
    });
    for (const { segId } of check.mismatches) {
      expect((await revoice(segId)).results[0]).toMatchObject({ segId, status: 'ok', provider: 'volcengine' });
    }
    expect(controller.checkVoice(req, id, { segIds }).mismatches).toEqual([]);
    // 重放旧确认、误传手录或已匹配段落都不能再次扣费。
    for (const segId of ['value', 'pitfall', 'hook']) {
      expect((await revoice(segId)).results[0].status).toBe('failed');
    }
    expect(synthesize).toHaveBeenCalledTimes(2);
    expect(jest.mocked(engine.uploadExplainerRecording).mock.calls.map(call => call[2])).toEqual(['value', 'demo']);
    const untouched = ['hook', 'pitfall', 'cta'];
    expect(store.get('local', id).segments.filter(s => untouched.includes(s.id)))
      .toEqual(before.segments.filter(s => untouched.includes(s.id)));
  });

  test('弹窗期间项目变更时，不用旧页面覆盖项目或发起重配', async () => {
    const { req, id, controller, store, synthesize } = await voiceCheckHarness();
    const segIds = ['hook'];
    await controller.synthesizeVoice(req, id, { segIds, strategy: 'local_only' });
    const before = store.get('local', id);
    const check = controller.checkVoice(req, id, { segIds });
    const expectedUpdatedAt = '2000-01-01T00:00:00.000Z';
    expect(() => controller.checkVoice(req, id, { segIds, updatedAt: expectedUpdatedAt })).toThrow('项目已更新');
    expect(() => controller.update(req, id, { expectedUpdatedAt, title: '旧页面' })).toThrow('项目已更新');
    await expect(controller.synthesizeVoice(req, id, {
      segIds, overwrite: true, expectedVoiceKey: check.key, expectedUpdatedAt,
    })).rejects.toThrow('项目已更新');
    expect(synthesize).not.toHaveBeenCalled();
    expect(store.get('local', id)).toEqual(before);
  });

  test('历史配音按已知来源与语速比较，脚本保存不能伪造配音快照', async () => {
    const { req, id, controller, store } = await voiceCheckHarness();
    await controller.synthesizeVoice(req, id, { segIds: ['hook', 'pitfall'] });
    await controller.synthesizeVoice(req, id, { segIds: ['value'], strategy: 'local_only' });
    await controller.synthesizeVoice(req, id, { segIds: ['demo'], speedRatio: 1.1 });
    const legacy = store.get('local', id);
    for (const seg of legacy.segments) if (seg.id !== 'pitfall') delete seg.voiceModelKey;
    store.save('local', legacy);
    const edited = controller.update(req, id, {
      segments: legacy.segments.map(s => ({
        ...s, voiceProvider: 'volcengine', voiceModelKey: 'forged', voiceSpeedRatio: 1.2,
      })),
    });
    for (const seg of edited.segments) {
      const original = legacy.segments.find(s => s.id === seg.id)!;
      expect(seg.voiceProvider).toBe(original.voiceProvider);
      expect(seg.voiceSpeedRatio).toBe(original.voiceSpeedRatio);
      expect(seg.voiceModelKey).toBe(original.voiceModelKey);
    }
    const check = controller.checkVoice(req, id, { segIds: edited.segments.map(s => s.id) });
    expect(check.mismatches.map(m => m.segId)).toEqual(['value', 'demo']);
  });

  test('同一配置改模型或音色会失配，改名不影响，确认后改设置阻止旧请求', async () => {
    const { req, id, controller, models, profile, synthesize } = await voiceCheckHarness();
    const segIds = ['hook'];
    await controller.synthesizeVoice(req, id, { segIds });
    synthesize.mockClear();
    const check = () => controller.checkVoice(req, id, { segIds });
    models.update('local', profile.id, { name: '新名称' });
    expect(check().mismatches).toEqual([]);
    models.update('local', profile.id, { speakerId: 'speaker-b' });
    const changed = check();
    expect(changed.mismatches.map(m => m.segId)).toEqual(segIds);
    expect(JSON.stringify(changed)).not.toMatch(/speaker-[ab]|test-only-token/);
    models.update('local', profile.id, { speakerId: 'speaker-a', model: 'other-model' });
    expect(check().mismatches.map(m => m.segId)).toEqual(segIds);
    const input = { segIds, expectedVoiceKey: changed.key, overwrite: true };
    await expect(controller.synthesizeVoice(req, id, input)).rejects.toThrow(BadRequestException);
    const newKey = check().key;
    models.update('local', profile.id, { speedRatio: 1.1 });
    await expect(controller.synthesizeVoice(req, id, { ...input, expectedVoiceKey: newKey })).rejects.toThrow(BadRequestException);
    expect(synthesize).not.toHaveBeenCalled();
  });

  test('切回本地后按选定的内置音色或音色资产检查，后期倍速不影响原始配音', async () => {
    const { req, id, controller, models, synthesize } = await voiceCheckHarness();
    const segIds = ['hook'];
    await controller.synthesizeVoice(req, id, { segIds });
    models.select('local', 'voice', 'local');
    const local = controller.checkVoice(req, id, { segIds });
    expect(local).toMatchObject({ provider: 'local', speedRatio: 1, mismatches: [{ segId: 'hook' }] });
    const revoice = (expectedVoiceKey: string) =>
      controller.synthesizeVoice(req, id, { segIds, expectedVoiceKey, overwrite: true });
    expect((await revoice(local.key)).results[0]).toMatchObject({ provider: 'local', status: 'ok' });
    controller.update(req, id, { localAvatarOptions: { enhance: true, shortenPauses: true, tempo: 1.2 } });
    expect(controller.checkVoice(req, id, { segIds }).mismatches).toEqual([]);
    expect(controller.checkVoice(req, id, { segIds, builtinVoice: 'Serena' }).mismatches).toHaveLength(1);
    const asset = controller.checkVoice(req, id, { segIds, voiceId: 'asset-a' });
    expect(asset.mismatches).toHaveLength(1);
    controller.update(req, id, { voiceId: 'asset-a' });
    expect((await revoice(asset.key)).results[0].status).toBe('ok');
    expect(controller.checkVoice(req, id, { segIds, builtinVoice: 'Serena' }).mismatches).toEqual([]);
    expect(controller.checkVoice(req, id, { segIds, voiceId: 'asset-b' }).mismatches).toHaveLength(1);
    expect(synthesize).toHaveBeenCalledTimes(1);
  });

  test('分段 voiceSpeedRatio 在火山合成、手动更新、重新上传和删除录音时保持一致', async () => {
    const req = {} as StudioRequest;
    const models = new ModelSettings();
    const added = models.add('local', {
      provider: 'volcengineVoice2',
      model: 'seed-icl-2.0',
      name: '火山 2.0',
      apiKey: 'tok-v3',
      speakerId: 'S_5YSOBVvj2',
      speedRatio: 1.2,
    });
    const voiceProfileId = added.profiles.find((p) => p.kind === 'voice')!.id;
    models.select('local', 'voice', voiceProfileId);

    const { controller } = createHarness({
      llm: { streamText: () => null },
      volcengineTts: { synthesize: jest.fn(async () => Buffer.from('RIFF-volc-wav')) },
      models,
    });

    const proj = await controller.create(req, { topic: '语速记录测试', autoGenerate: false });

    // 1. 火山合成记录当前模型语速 1.2；显式传 speedRatio 时记录覆盖值
    const res1 = await controller.synthesizeVoice(req, proj.id, { segIds: ['hook'] });
    expect(res1.project.segments.find((s) => s.id === 'hook')?.voiceSpeedRatio).toBe(1.2);
    const res2 = await controller.synthesizeVoice(req, proj.id, { segIds: ['value'], speedRatio: 1.35 });
    expect(res2.project.segments.find((s) => s.id === 'value')?.voiceSpeedRatio).toBe(1.35);

    // 2. update 保留合法 voiceSpeedRatio，忽略越界值
    const updated = controller.update(req, proj.id, {
      segments: res2.project.segments.map((s) =>
        s.id === 'demo' ? { ...s, voiceSpeedRatio: 9.9 } : s,
      ),
    });
    expect(updated.segments.find((s) => s.id === 'hook')?.voiceSpeedRatio).toBe(1.2);
    expect(updated.segments.find((s) => s.id === 'value')?.voiceSpeedRatio).toBe(1.35);
    expect(updated.segments.find((s) => s.id === 'demo')?.voiceSpeedRatio).toBeUndefined();

    // 3. 本地重合成、人工覆盖录音、删除录音都会清除 voiceSpeedRatio
    const localOverride = await controller.synthesizeVoice(req, proj.id, {
      segIds: ['hook'],
      strategy: 'local_only',
      overwrite: true,
    });
    expect(localOverride.project.segments.find((s) => s.id === 'hook')?.voiceSpeedRatio).toBeUndefined();

    const uploaded = await controller.uploadRecording(
      { ...req, headers: { 'content-type': 'audio/wav' }, body: Buffer.from('wav') } as unknown as StudioRequest,
      proj.id,
      'value',
    );
    expect(uploaded.project.segments.find((s) => s.id === 'value')?.voiceSpeedRatio).toBeUndefined();

    const resAgain = await controller.synthesizeVoice(req, proj.id, { segIds: ['value'], overwrite: true });
    expect(resAgain.project.segments.find((s) => s.id === 'value')?.voiceSpeedRatio).toBe(1.2);
    const deleted = await controller.deleteMedia(req, proj.id, 'value', 'recording');
    expect(deleted.project.segments.find((s) => s.id === 'value')?.voiceSpeedRatio).toBeUndefined();
  });

  test('exportPack 上报 explainer-export 任务状态且日志不含脚本台词，失败时上报脱敏错误并原样抛出', async () => {
    const req = {} as StudioRequest;
    const startExternalJob = jest.fn(async () => ({ id: 'job-export-1' }));
    const updateExternalJob = jest.fn(async () => undefined);
    const { controller, engine, mockPack } = createHarness({
      llm: { streamText: () => null },
      engine: { startExternalJob, updateExternalJob },
    });

    const proj = await controller.create(req, {
      topic: '导出任务日志测试',
      autoGenerate: false,
    });

    // 1. 无预览成片导出成功
    await controller.exportPack(req, proj.id);
    expect(startExternalJob).toHaveBeenCalledWith({
      kind: 'explainer-export',
      title: `${proj.title} · 导出素材包与预览`,
      argv: ['explainer-export', proj.id],
      project: `explainer:local:${proj.id}:export`,
      queue: 'local',
      lines: [expect.stringMatching(/^\[\d{2}:\d{2}:\d{2}\] 导出：开始打包素材与预览$/)],
    });
    expect(updateExternalJob).toHaveBeenCalledWith('job-export-1', {
      stage: '打包导出',
      status: 'succeeded',
      lines: [expect.stringMatching(/^\[\d{2}:\d{2}:\d{2}\] 导出：打包完成（已录制 1\/1 段 · 仅素材包）$/)],
    });

    // 2. 含预览成片导出成功 & 日志不包含台词/prompt
    updateExternalJob.mockClear();
    mockPack.previewAsset = 'guided_preview.mp4';
    await controller.exportPack(req, proj.id);
    expect(updateExternalJob).toHaveBeenCalledWith('job-export-1', {
      stage: '打包导出',
      status: 'succeeded',
      lines: [expect.stringMatching(/^\[\d{2}:\d{2}:\d{2}\] 导出：打包完成（已录制 1\/1 段 · 含预览成片）$/)],
    });
    const allLogs = JSON.stringify([startExternalJob.mock.calls, updateExternalJob.mock.calls]);
    for (const secret of [proj.segments[0].narration, mockPack.prompt, '第一句话']) {
      expect(allLogs).not.toContain(secret);
    }

    // 3. HttpException 失败上报其 message 并原样抛出
    updateExternalJob.mockClear();
    const httpErr = new BadRequestException('缺少音频文件');
    jest.mocked(engine.exportExplainerPack).mockRejectedValueOnce(httpErr);
    await expect(controller.exportPack(req, proj.id)).rejects.toBe(httpErr);
    expect(updateExternalJob).toHaveBeenCalledWith('job-export-1', {
      stage: '打包导出',
      status: 'failed',
      lines: [expect.stringMatching(/^\[\d{2}:\d{2}:\d{2}\] 导出：打包失败（缺少音频文件）$/)],
    });

    // 4. 非 HttpException 失败上报脱敏文案并原样抛出
    updateExternalJob.mockClear();
    const rawErr = new Error('internal /secret/path leak');
    jest.mocked(engine.exportExplainerPack).mockRejectedValueOnce(rawErr);
    await expect(controller.exportPack(req, proj.id)).rejects.toBe(rawErr);
    expect(updateExternalJob).toHaveBeenCalledWith('job-export-1', {
      stage: '打包导出',
      status: 'failed',
      lines: [expect.stringMatching(/^\[\d{2}:\d{2}:\d{2}\] 导出：打包失败（导出失败）$/)],
    });
    expect(JSON.stringify(updateExternalJob.mock.calls)).not.toContain('internal /secret/path leak');

    // 5. startExternalJob 返回 null 时跳过 updateExternalJob
    startExternalJob.mockResolvedValue(null as unknown as { id: string });
    updateExternalJob.mockClear();
    await controller.exportPack(req, proj.id);
    jest.mocked(engine.exportExplainerPack).mockRejectedValueOnce(rawErr);
    await expect(controller.exportPack(req, proj.id)).rejects.toBe(rawErr);
    expect(updateExternalJob).not.toHaveBeenCalled();
  });

  test('Flow 数字人模式与旧横屏引导模式互不干扰：主链路克隆配音、导入短镜头、导出 flow_studio.mp4 与防覆盖', async () => {
    const req = {} as StudioRequest;
    const streamText = jest.fn(async function* () {
      yield JSON.stringify({
        coverTitle: 'Flow 演示',
        coverSubtitle: '',
        segments: [
          {
            id: 'hook',
            role: 'hook',
            label: '开场',
            visualType: 'talking_full',
            flowLayout: 'presenter',
            narration: '今天带你看一个新工具。你猜结果怎么样？',
            speechBeats: [
              { text: '今天带你看一个新工具。', tone: 'explain', pauseAfterMs: 320 },
              { text: '你猜结果怎么样？', tone: 'question', pauseAfterMs: 1100 },
            ],
          },
        ],
      });
    });
    const { controller, engine, mockPack, service, store } = createHarness({
      llm: { streamText },
      engine: {
        synthesizeExplainerSegmentLocalTts: jest.fn(async (_scope: string, _id: string, segId: string) => ({
          asset: `seg_${segId}_rec.wav`,
          hasVideo: false,
          durationSec: 5.4,
          provider: 'local' as const,
          speechCues: [
            { text: '今天带你看一个新工具。', tone: 'explain' as const, startSec: 0, endSec: 2.1 },
            { text: '你猜结果怎么样？', tone: 'question' as const, startSec: 2.5, endSec: 4.3 },
          ],
        })),
      },
    });

    const seed = await controller.create(req, {
      autoGenerate: false,
      topic: 'Flow 数字人联调',
      formatPreset: 'tutorial_16_9',
      flowStudio: true,
    });
    store.save('local', { ...seed, longForm: undefined }); // 旧短片
    const created = await controller.generateScript(req, seed.id, {});
    expect(created).toMatchObject({ flowStudio: true, presentationStyle: 'guided', trimSilence: false });
    expect(created.segments[0].flowLayout).toBe('presenter');

    const voiced = await controller.synthesizeVoice(req, created.id, { segIds: ['hook'], strategy: 'local_only' });
    expect(voiced.results[0].status).toBe('ok');

    await expect(controller.generateAvatar(req, created.id, { model: 'local_musetalk' })).rejects.toThrow(BadRequestException);

    const videoReq = { ...req, headers: { 'content-type': 'video/mp4' }, body: Buffer.from('flow-mp4') } as unknown as StudioRequest;
    const imported = await controller.uploadFlowShot(videoReq, created.id, 'hook', 's1');
    expect(imported.shot.asset).toBe('seg_hook_flow_s1.mp4');
    expect(imported.project.segments[0].recordingAsset).toBe('seg_hook_rec.wav');

    mockPack.previewAsset = 'flow_studio.mp4';
    const exported = await controller.exportPack(req, created.id);
    expect(exported.project.previewAsset).toBe('flow_studio.mp4');
    expect(engine.exportExplainerPack).toHaveBeenCalledWith(
      'local',
      created.id,
      expect.objectContaining({
        flowStudio: true,
        segments: [
          expect.objectContaining({
            id: 'hook',
            flowLayout: 'presenter',
            flowClips: [expect.objectContaining({ shotId: 's1', asset: 'seg_hook_flow_s1.mp4' })],
          }),
        ],
      }),
    );

    const mediaResp = await service.openMedia('local', created.id, 'flow_studio.mp4', new AbortController().signal);
    expect(mediaResp.status).toBe(200);

    // 关闭 Flow 模式清除 previewAsset 并恢复常规引导导出
    const turnedOff = controller.update(req, created.id, { flowStudio: false });
    expect(turnedOff.flowStudio).toBeUndefined();
    expect(turnedOff.previewAsset).toBeUndefined();
    await expect(
      service.openMedia('local', created.id, 'flow_studio.mp4', new AbortController().signal),
    ).rejects.toThrow(NotFoundException);
  });
});
