import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { StudioEngineAdapter } from '../agent/studio-engine.adapter';
import type { StudioRequest } from '../auth/session';
import { LlmService } from '../llm/llm.service';
import { ModelSettings } from '../llm/model-settings';
import { AvatarVideoService } from './avatar-video.service';
import { ExplainerController } from './explainer.controller';
import { ExplainerService } from './explainer.service';
import { ExplainerStore } from './explainer.store';
import type {
  ExplainerPackSummary,
  ExplainerProject,
  ExplainerSegment,
  FlowShotAlignment,
  SpeechBeat,
  SpeechCue,
} from './explainer.types';
import {
  FLOW_SHOT_MAX_CHARS,
  FLOW_SHOT_MAX_SEC,
  FLOW_STUDIO_PREVIEW_ASSET,
  buildVerifiedFlowExportClips,
  flowShotAssetName,
  flowVoiceFingerprint,
  isFlowSegmentDemoExempt,
  isValidBrollAsset,
  isValidFlowShotId,
  isValidRecordingAsset,
  markFlowClipsOutdated,
  ownsFlowShotAsset,
  parseFlowLayout,
  planSegmentFlowShots,
} from './flow-studio';
import { pcm16MonoToWav } from './guided-audio';
import { guidedPrompt } from './guided-script';
import { VolcengineTtsService } from './volcengine-tts.service';

describe('Flow Studio 纯规划与指纹模块', () => {
  test('无匹配 speechBeats 时退化为单句，cta 使用 closing 语气', () => {
    const seg: ExplainerSegment = {
      id: 'cta',
      role: 'cta',
      label: '收尾',
      narration: '你更看好哪一种方案？',
      visualType: 'talking_full',
      speechBeats: [{ text: '不匹配的句子', tone: 'explain', pauseAfterMs: 300 }],
    };
    const shots = planSegmentFlowShots(seg, 2);
    expect(shots).toHaveLength(1);
    expect(shots[0]).toMatchObject({
      shotIndex: 0,
      shotId: 's1',
      beatStart: 0,
      beatEnd: 0,
      targetStartSec: 0,
      fileName: '03_cta_s1.mp4',
    });
    expect(shots[0].cues).toHaveLength(1);
    expect(shots[0].cues[0].tone).toBe('closing');
  });

  test('估时模式按 7.5s 与 38 字贪心连续打包，单句超限独占一镜', () => {
    const longLine = '这是一句专门用来测试超过三十八个汉字上限时必须单独占据一个短镜头的长口播台词内容。';
    expect(longLine.replace(/\s/g, '').length).toBeGreaterThan(FLOW_SHOT_MAX_CHARS);
    const beats: SpeechBeat[] = [
      { text: '先看第一句。', tone: 'question', pauseAfterMs: 900 }, // 6/4.2 + 0.9 ≈ 2.33s, 6 chars
      { text: '接着第二句。', tone: 'explain', pauseAfterMs: 400 }, // 6/4.2 + 0.4 ≈ 1.83s, 6 chars -> 4.16s <= 7.5
      { text: longLine, tone: 'explain', pauseAfterMs: 400 }, // > 38 chars -> solo shot
      { text: '第三句很短。', tone: 'reaction', pauseAfterMs: 300 }, // 1.73s
      { text: '最后一句收尾。', tone: 'closing', pauseAfterMs: 1400 }, // 3.07s -> 4.80s <= 7.5
    ];
    const seg: ExplainerSegment = {
      id: 'hook',
      role: 'hook',
      label: '开场',
      narration: beats.map((b) => b.text).join(''),
      visualType: 'talking_full',
      speechBeats: beats,
    };

    const shots = planSegmentFlowShots(seg, 0);
    expect(shots.map((s) => [s.shotId, s.beatStart, s.beatEnd, s.fileName])).toEqual([
      ['s1', 0, 1, '01_hook_s1.mp4'],
      ['s2', 2, 2, '01_hook_s2.mp4'],
      ['s3', 3, 4, '01_hook_s3.mp4'],
    ]);
    expect(shots[0].targetStartSec).toBe(0);
    expect(shots[1].targetStartSec).toBeCloseTo(shots[0].targetEndSec, 2);
    expect(shots[2].targetStartSec).toBeCloseTo(shots[1].targetEndSec, 2);
  });

  test('实测 speechCues 模式精确计算起止与镜头内相对 cues，单句超时独占一镜', () => {
    const beats: SpeechBeat[] = [
      { text: '第一句提问？', tone: 'question', pauseAfterMs: 1200 },
      { text: '第二句点击运行。', tone: 'action', pauseAfterMs: 1200 },
      { text: '第三句观察结果变化。', tone: 'reaction', pauseAfterMs: 600 },
      { text: '第四句总结对比差异。', tone: 'emphasis', pauseAfterMs: 700 },
    ];
    const speechCues: SpeechCue[] = [
      { text: beats[0].text, tone: 'question', startSec: 0.1, endSec: 2.0 }, // dur = 3.2 - 0.1 = 3.1
      { text: beats[1].text, tone: 'action', startSec: 3.2, endSec: 5.5 }, // dur = 6.9 - 3.2 = 3.7 (3.1+3.7=6.8 <= 7.5)
      { text: beats[2].text, tone: 'reaction', startSec: 6.9, endSec: 12.8 }, // dur = 15.0 - 6.9 = 8.1 > 7.5 -> solo!
      { text: beats[3].text, tone: 'emphasis', startSec: 15.0, endSec: 17.5 }, // end = max(17.5, 18.4) = 18.4 -> dur = 3.4
    ];
    const seg: ExplainerSegment = {
      id: 'walkthrough_1',
      role: 'demo',
      label: '实操',
      narration: beats.map((b) => b.text).join(''),
      visualType: 'screen_walkthrough',
      speechBeats: beats,
      speechCues,
      recordingDurationSec: 18.4,
    };

    const shots = planSegmentFlowShots(seg, 1);
    expect(shots).toHaveLength(3);
    expect(shots[0]).toEqual({
      shotIndex: 0,
      shotId: 's1',
      beatStart: 0,
      beatEnd: 1,
      targetStartSec: 0,
      targetEndSec: 6.9,
      targetDurationSec: 6.9,
      cues: [
        { startSec: 0.1, endSec: 2.0, tone: 'question' },
        { startSec: 3.2, endSec: 5.5, tone: 'action' },
      ],
      fileName: '02_walkthrough_1_s1.mp4',
    });
    expect(shots[1]).toEqual({
      shotIndex: 1,
      shotId: 's2',
      beatStart: 2,
      beatEnd: 2,
      targetStartSec: 6.9,
      targetEndSec: 15.0,
      targetDurationSec: 8.1,
      cues: [{ startSec: 0, endSec: 5.9, tone: 'reaction' }],
      fileName: '02_walkthrough_1_s2.mp4',
    });
    expect(shots[2]).toEqual({
      shotIndex: 2,
      shotId: 's3',
      beatStart: 3,
      beatEnd: 3,
      targetStartSec: 15.0,
      targetEndSec: 18.4,
      targetDurationSec: 3.4,
      cues: [{ startSec: 0, endSec: 2.5, tone: 'emphasis' }],
      fileName: '02_walkthrough_1_s3.mp4',
    });

    // recordingOutdated 置位时退回估时模式
    const outdatedShots = planSegmentFlowShots({ ...seg, recordingOutdated: true }, 1);
    expect(outdatedShots[0].targetEndSec).not.toBe(6.9);
  });

  test('语音指纹对配音和台词全字段敏感，对排版和演示素材不敏感', () => {
    const base: ExplainerSegment = {
      id: 'hook',
      role: 'hook',
      label: '开场',
      narration: '你看这个对比。',
      visualType: 'talking_full',
      recordingAsset: 'seg_hook_rec.wav',
      recordingDurationSec: 3.2,
      voiceProvider: 'volcengine',
      voiceModelKey: 'key-1',
      voiceSpeedRatio: 1.05,
      speechBeats: [{ text: '你看这个对比。', tone: 'explain', pauseAfterMs: 320 }],
      speechCues: [{ text: '你看这个对比。', tone: 'explain', startSec: 0, endSec: 2.8 }],
      flowLayout: 'presenter',
    };
    const fp = flowVoiceFingerprint(base);
    expect(fp).toMatch(/^[a-f0-9]{64}$/);
    const visualChanged: ExplainerSegment = {
      ...base,
      flowLayout: 'left',
      brollAsset: 'seg_hook_broll.png',
      label: '改标题',
    };
    expect(flowVoiceFingerprint(visualChanged)).toBe(fp);
    expect(flowVoiceFingerprint({ ...base, recordingDurationSec: 3.3 })).not.toBe(fp);
    expect(flowVoiceFingerprint({ ...base, voiceProvider: 'local' })).not.toBe(fp);
    expect(flowVoiceFingerprint({ ...base, voiceModelKey: 'key-2' })).not.toBe(fp);
    expect(flowVoiceFingerprint({ ...base, voiceSpeedRatio: 1.0 })).not.toBe(fp);
    expect(flowVoiceFingerprint({ ...base, narration: '换一句。' })).not.toBe(fp);
    expect(flowVoiceFingerprint({ ...base, speechCues: [{ text: '你看这个对比。', tone: 'explain', startSec: 0, endSec: 2.9 }] })).not.toBe(fp);
  });

  test('辅助校验函数覆盖合法与非法边界', () => {
    expect(FLOW_SHOT_MAX_SEC).toBe(7.5);
    expect(FLOW_SHOT_MAX_CHARS).toBe(38);
    expect(parseFlowLayout('left')).toBe('left');
    expect(parseFlowLayout('invalid')).toBeUndefined();
    expect(isValidFlowShotId('s1')).toBe(true);
    expect(isValidFlowShotId('s12')).toBe(true);
    expect(isValidFlowShotId('s0')).toBe(false);
    expect(isValidFlowShotId('s100')).toBe(false);
    expect(isValidRecordingAsset('hook', 'seg_hook_rec.wav')).toBe(true);
    expect(isValidRecordingAsset('hook', 'seg_other_rec.wav')).toBe(false);
    expect(isValidBrollAsset('demo', 'seg_demo_broll.mp4')).toBe(true);
    expect(isValidBrollAsset('demo', '../seg_demo_broll.mp4')).toBe(false);
    expect(isFlowSegmentDemoExempt({ id: 'd', flowLayout: 'demo', brollAsset: 'seg_d_broll.png' })).toBe(true);
    expect(isFlowSegmentDemoExempt({ id: 'd', flowLayout: 'demo' })).toBe(false);
    expect(isFlowSegmentDemoExempt({ id: 'd', flowLayout: 'demo', cardTitle: '要点', cardItems: ['步骤一'] })).toBe(true);
    expect(isFlowSegmentDemoExempt({ id: 'd', flowLayout: 'demo', cardTitle: '体积', cardMetric: '1.2MB' })).toBe(true);
    expect(isFlowSegmentDemoExempt({ id: 'd', flowLayout: 'demo', cardTitle: '要点', cardItems: [' '] })).toBe(false);
    expect(isFlowSegmentDemoExempt({ id: 'd', flowLayout: 'left', cardTitle: '要点', cardItems: ['步骤一'] })).toBe(false);
    expect(isFlowSegmentDemoExempt({ id: 'd', flowLayout: 'left', brollAsset: 'seg_d_broll.png' })).toBe(false);
    expect(markFlowClipsOutdated(undefined)).toBeUndefined();
    expect(
      ownsFlowShotAsset(
        { segments: [{ id: 'hook', flowClips: [{ shotId: 's1', asset: 'seg_hook_flow_s1.mp4' }] }] } as unknown as ExplainerProject,
        'seg_hook_flow_s1.mp4',
      ),
    ).toBe(true);
    expect(
      ownsFlowShotAsset(
        { segments: [{ id: 'hook', flowClips: [{ shotId: 's1', asset: 'seg_hook_flow_s1.mp4' }] }] } as unknown as ExplainerProject,
        'seg_hook_flow_s2.mp4',
      ),
    ).toBe(false);
    expect(
      ownsFlowShotAsset({ segments: [] } as unknown as ExplainerProject, 'not_a_flow_asset.mp4'),
    ).toBe(false);
    expect(
      buildVerifiedFlowExportClips(
        {
          id: 'hook',
          role: 'hook',
          label: '开场',
          narration: '你好',
          visualType: 'talking_full',
          flowClips: [{ shotId: 's1', shotIndex: 0, beatStart: 0, beatEnd: 0, asset: 'seg_hook_flow_s1.mp4', durationSec: 2, voiceFingerprint: 'x', importedAt: '2026-01-01T00:00:00Z' }],
        },
        0,
      ),
    ).toEqual([]);
  });
});

describe('Flow Studio 服务端业务规则、安全校验与引擎透传', () => {
  const prevDir = process.env.EXPLAINER_DATA_DIR;
  const prevVoiceDir = process.env.VOLCENGINE_VOICE_DIR;
  const prevModelDir = process.env.MODEL_DATA_DIR;
  let dir: string;
  let voiceDir: string;
  let modelDir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'studio-flow-explainer-'));
    voiceDir = mkdtempSync(join(tmpdir(), 'studio-flow-voice-'));
    modelDir = mkdtempSync(join(tmpdir(), 'studio-flow-model-'));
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

  function makeAlignment(targetDurationSec: number, cuesCount: number): FlowShotAlignment {
    return {
      status: 'aligned',
      sourceDurationSec: targetDurationSec,
      targetDurationSec,
      ratio: 1,
      speedFactor: 1,
      matchedCues: cuesCount,
      totalCues: cuesCount,
      offsetSec: 0.02,
    };
  }

  function createHarness(options?: {
    llm?: Partial<Pick<LlmService, 'streamText'>>;
    engine?: Partial<StudioEngineAdapter>;
    volcengineTts?: Partial<VolcengineTtsService>;
    models?: ModelSettings;
  }) {
    const store = new ExplainerStore();
    const mockPack: ExplainerPackSummary = {
      presentationStyle: 'guided',
      flowStudio: true,
      previewAsset: FLOW_STUDIO_PREVIEW_ASSET,
      packDir: '/tmp/explainer/chatcut_pack',
      zipAsset: 'chatcut_pack.zip',
      arollAsset: 'aroll_merged.mp4',
      srtPath: '/tmp/explainer/chatcut_pack/subtitles.srt',
      scriptPath: '/tmp/explainer/chatcut_pack/script.md',
      promptPath: '/tmp/explainer/chatcut_pack/chatcut_prompt.txt',
      prompt: 'Flow 成片',
      cover6x7Path: null,
      totalDurationSec: 8.5,
      recordedCount: 2,
      segmentCount: 2,
      clips: [],
      files: [],
    };

    const engine = {
      uploadExplainerRecording: jest.fn(async (_scope: string, _id: string, segId: string, _body: Buffer, mime: string) => ({
        asset: mime === 'audio/wav' ? `seg_${segId}_rec.wav` : `seg_${segId}_rec.mp4`,
        hasVideo: mime !== 'audio/wav',
        durationSec: 4.5,
      })),
      uploadExplainerBroll: jest.fn(async (_scope: string, _id: string, segId: string, _body: Buffer, mime: string) => ({
        asset: mime.startsWith('video/') ? `seg_${segId}_broll.mp4` : `seg_${segId}_broll.png`,
        kind: mime.startsWith('video/') ? ('video' as const) : ('image' as const),
      })),
      deleteExplainerSegmentMedia: jest.fn(async () => ({ deleted: true })),
      synthesizeExplainerSegmentLocalTts: jest.fn(async (_scope: string, _id: string, segId: string, payload: { speechBeats?: SpeechBeat[] }) => {
        const beats = payload.speechBeats ?? [{ text: '默认', tone: 'explain' as const, pauseAfterMs: 300 }];
        let t = 0;
        const speechCues: SpeechCue[] = beats.map((b) => {
          const startSec = Math.round(t * 1000) / 1000;
          const endSec = Math.round((t + 2.2) * 1000) / 1000;
          t = endSec + Math.max(0.3, (b.pauseAfterMs ?? 300) / 1000);
          return { text: b.text, tone: b.tone, startSec, endSec };
        });
        return {
          asset: `seg_${segId}_rec.wav`,
          hasVideo: false,
          durationSec: Math.round(t * 1000) / 1000,
          provider: 'local' as const,
          speechCues,
        };
      }),
      uploadExplainerFlowShot: jest.fn(
        async (
          _scope: string,
          _id: string,
          segId: string,
          shotId: string,
          timing: { targetDurationSec: number; cues: Array<{ startSec: number; endSec: number }> },
        ) => ({
          asset: flowShotAssetName(segId, shotId),
          durationSec: timing.targetDurationSec,
          width: 1920,
          height: 1080,
          alignment: makeAlignment(timing.targetDurationSec, timing.cues.length),
        }),
      ),
      deleteExplainerFlowShot: jest.fn(async () => ({ deleted: true })),
      exportExplainerPack: jest.fn(async () => mockPack),
      generateExplainerCovers: jest.fn(async () => ({ version: 'a'.repeat(32), candidates: [] })),
      deleteExplainerWorkspace: jest.fn(async () => undefined),
      getExplainerLocalAvatarStatus: jest.fn(async () => ({
        available: true,
        cached: true,
        modelRepo: 'mlx-community/MuseTalk-1.5-fp16',
        hasDefaultPortrait: true,
        hasDefaultBaseVideo: true,
      })),
      generateExplainerSegmentLocalAvatar: jest.fn(async () => ({
        asset: 'seg_hook_rec.mp4',
        hasVideo: true,
        durationSec: 4,
      })),
      explainerMedia: jest.fn(async (_scope: string, _id: string, asset: string) => {
        return new Response(`media:${asset}`, { status: 200, headers: { 'content-length': String(asset.length + 6) } });
      }),
      ...options?.engine,
    } as unknown as StudioEngineAdapter;

    const realVolc = new VolcengineTtsService();
    const volcengineTts = options?.volcengineTts
      ? (Object.assign(realVolc, options.volcengineTts) as VolcengineTtsService)
      : realVolc;
    const service = new ExplainerService(
      store,
      engine,
      options?.llm as LlmService | undefined,
      undefined,
      volcengineTts,
      new AvatarVideoService(),
      undefined,
      options?.models,
    );
    const controller = new ExplainerController(service);
    // 历史工程的短片样例必须继续支持配音、导入和重剪。旧存档没有 longForm 键。
    const legacyProject = async (req: StudioRequest, input: Record<string, unknown>) => {
      const seed = await controller.create(req, { ...input, autoGenerate: false });
      const saved = store.save('local', { ...seed, longForm: undefined });
      return input.autoGenerate === false ? saved : controller.generateScript(req, saved.id, {});
    };
    return { store, engine, service, controller, mockPack, legacyProject };
  }

  function voiceModels() {
    const models = new ModelSettings();
    const added = models.add('local', {
      provider: 'volcengineVoice2',
      model: 'seed-icl-2.0',
      name: '火山克隆',
      apiKey: 'tok-flow-test',
      speakerId: 'speaker-flow-1',
      speedRatio: 1.0,
    });
    const voiceProfile = added.profiles.find((p) => p.kind === 'voice')!;
    models.select('local', 'voice', voiceProfile.id);
    return models;
  }

  test('flowStudio 开关校验与 16:9 / 非 live / guided 约束', async () => {
    const req = {} as StudioRequest;
    const { controller } = createHarness();

    // 9:16、live、非布尔值创建均 400
    await expect(
      controller.create(req, { topic: '竖屏禁止', formatPreset: 'short_9_16', flowStudio: true, autoGenerate: false }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      controller.create(req, { topic: '默认竖屏禁止', flowStudio: true, autoGenerate: false }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      controller.create(req, {
        topic: '真人禁止',
        formatPreset: 'tutorial_16_9',
        productionMode: 'live',
        flowStudio: true,
        autoGenerate: false,
      }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      controller.create(req, {
        topic: '类型错误',
        formatPreset: 'tutorial_16_9',
        flowStudio: 'true',
        autoGenerate: false,
      }),
    ).rejects.toThrow(BadRequestException);

    // 16:9 非 live 开启 flowStudio 强制 guided 与 trimSilence=false
    const created = await controller.create(req, {
      topic: 'Flow 实操演示',
      formatPreset: 'tutorial_16_9',
      presentationStyle: 'classic',
      trimSilence: true,
      flowStudio: true,
      autoGenerate: false,
    });
    expect(created).toMatchObject({
      formatPreset: 'tutorial_16_9',
      aspectRatio: '16:9',
      presentationStyle: 'guided',
      trimSilence: false,
      flowStudio: true,
    });
    expect(created.segments[0].speechBeats?.length).toBeGreaterThan(0);

    // 显式切回 classic 清除 flowStudio
    const backClassic = controller.update(req, created.id, { presentationStyle: 'classic' });
    expect(backClassic.flowStudio).toBeUndefined();
    expect(backClassic.presentationStyle).toBe('classic');

    // 从 classic 16:9 再次开启 flowStudio -> 强制 guided + trimSilence=false
    const reEnabled = controller.update(req, created.id, { flowStudio: true, trimSilence: true });
    expect(reEnabled.flowStudio).toBe(true);
    expect(reEnabled.presentationStyle).toBe('guided');
    expect(reEnabled.trimSilence).toBe(false);

    // 切到 9:16 自动清除 flowStudio；在 9:16 或 live 下显式传 flowStudio: true 抛 400
    const vertical = controller.update(req, created.id, { formatPreset: 'short_9_16' });
    expect(vertical.flowStudio).toBeUndefined();
    expect(() => controller.update(req, created.id, { flowStudio: true })).toThrow(BadRequestException);
    expect(() =>
      controller.update(req, created.id, { formatPreset: 'tutorial_16_9', productionMode: 'live', flowStudio: true }),
    ).toThrow(BadRequestException);

    // 回到 16:9 开启 flowStudio 后，切到 live 自动清除 flowStudio
    controller.update(req, created.id, { formatPreset: 'tutorial_16_9', flowStudio: true });
    const switchedLive = controller.update(req, created.id, { productionMode: 'live' });
    expect(switchedLive.flowStudio).toBeUndefined();
  });

  test('新项目启用 Flow 后统一时长要求，旧项目不迁移，不合格手写稿仅保存不配音', async () => {
    const req = {} as StudioRequest;
    const { controller, engine, store, legacyProject } = createHarness();
    const input = { topic: '放大照片', formatPreset: 'tutorial_16_9', autoGenerate: false, targetDuration: 60 };
    const draft = await controller.create(req, input);
    expect(draft.longForm).toBe(false);
    const strict = controller.update(req, draft.id, { flowStudio: true, longForm: false });
    expect(strict).toMatchObject({ targetDuration: 180, longForm: true, longFormIssue: expect.stringContaining('180 秒') });
    expect(store.get('local', draft.id).longForm).toBe(true);
    const bad = controller.update(req, draft.id, {
      targetDuration: 90, longForm: false, longFormIssue: '', presenterDurationSec: 100,
      segments: [{ ...strict.segments[0], narration: '你猜哪边更快？', flowLayout: 'demo', cardTitle: '' }],
    });
    expect(bad.targetDuration).toBe(180);
    expect(bad.presenterDurationSec).toBeUndefined();
    expect(bad.longFormIssue).toMatch(/第一段.*末段.*全屏演示.*40 秒/);
    await expect(controller.synthesizeVoice(req, draft.id, { strategy: 'volcengine_only' })).rejects.toThrow(/第一段/);
    await expect(controller.generateScript(req, draft.id, {})).rejects.toThrow(/保留原有口播稿/);
    expect(store.get('local', draft.id).segments).toEqual(bad.segments);
    expect(engine.synthesizeExplainerSegmentLocalTts).not.toHaveBeenCalled();
    expect(controller.update(req, draft.id, { flowStudio: false }).longFormIssue).toBeUndefined();
    const legacy = await legacyProject(req, input);
    expect(controller.update(req, legacy.id, { flowStudio: true }).longForm).toBeUndefined();
  });

  test('仅补写一次，完整保留超过 20 段的长稿，首次成片与再编辑均按实测验收', async () => {
    const req = {} as StudioRequest;
    const opening = { id: 'hook', role: 'hook', narration: '放大照片能看清小字吗？来看对照。', flowLayout: 'demo' };
    const closing = { id: 'cta', role: 'cta', narration: '字形对得上才算清楚。试试你的照片吧。', flowLayout: 'auto' };
    const body = Array.from({ length: 28 }, (_, i) => i % 3 === 1 && i < 24 ? {
      id: 'talk_' + i, role: 'value', visualType: 'talking_full', flowLayout: i === 1 ? 'split' : i === 4 ? 'pip' : 'presenter',
      narration: '第' + i + '处边缘的清晰度，要跟原图逐项核对。',
    } : {
      id: 'walk_' + i, role: 'demo', visualType: 'screen_walkthrough', flowLayout: 'demo',
      cardTitle: '检查文字', cardItems: ['笔画', '字形'],
      narration: '把第' + i + '张图片的文字放大，对照原图上相同位置的文字，逐个检查笔画有没有遗漏。',
    });
    let calls = 0;
    const streamText = jest.fn(async function* () {
      const segments = ++calls === 2 ? [opening, ...body, closing] : [opening, closing];
      yield JSON.stringify({ segments });
    });
    const { controller, store, mockPack, engine } = createHarness({ llm: { streamText } });
    const draft = await controller.create(req, {
      topic: '放大照片', formatPreset: 'tutorial_16_9', flowStudio: true, targetDuration: 90,
    });
    expect(streamText).toHaveBeenCalledTimes(2);
    const [messages] = streamText.mock.calls[1] as unknown as [Array<{ content: string }>];
    expect(messages[0].content).toMatch(/本人首帧.*全屏开口/);
    expect(messages[1].content).toContain('200 秒');
    expect(messages[2].content).toMatch(/180 秒.*40 秒/);
    expect(draft.longFormIssue).toBeUndefined();
    expect(draft.segments).toHaveLength(30);
    expect(draft.segments[0]).toMatchObject({ flowLayout: 'presenter', role: 'hook', visualType: 'talking_full' });
    expect(draft.segments.at(-1)).toMatchObject({ flowLayout: 'presenter', role: 'cta' });
    expect(draft.segments.at(-1)?.speechBeats?.at(-1)?.pauseAfterMs).toBeGreaterThanOrEqual(1400);
    await expect(controller.generateScript(req, draft.id, {})).rejects.toThrow(/保留原稿/);
    expect(store.get('local', draft.id).segments).toHaveLength(30);

    let offset = 0;
    const segments = draft.segments.map((seg, index) => {
      const durationSec = seg.flowLayout === 'demo' ? 7 : 4;
      const speechCues = seg.speechBeats!.map(({ text, tone }, n) => ({
        text, tone, startSec: n, endSec: n + .9,
      }));
      mockPack.clips.push({
        index, segId: seg.id, durationSec, startSec: offset, endSec: offset + durationSec,
        flowTimeline: [{ mode: seg.flowLayout, startSec: 0, endSec: durationSec }],
      } as ExplainerPackSummary['clips'][number]);
      offset += durationSec;
      return { ...seg, recordingAsset: 'seg_' + seg.id + '_rec.wav', speechCues,
        recordingDurationSec: durationSec, voiceProvider: 'local' as const };
    });
    const voiced = store.save('local', { ...draft, segments });
    expect(voiced.longFormIssue).toBeUndefined();
    expect(offset).toBe(180);
    mockPack.totalDurationSec = offset;
    const videoReq = { headers: { 'content-type': 'video/mp4' }, body: Buffer.from('mock') } as unknown as StudioRequest;
    for (const seg of segments.filter(s => s.flowLayout !== 'demo')) {
      await controller.uploadFlowShot(videoReq, draft.id, seg.id, 's1');
    }
    expect(engine.uploadExplainerFlowShot).toHaveBeenCalledWith('local', draft.id, 'hook', 's1',
      expect.objectContaining({ longForm: true }), expect.any(Buffer), 'video/mp4');
    await expect(controller.exportPack(req, draft.id)).rejects.toThrow(/未收到本人/);
    mockPack.longForm = true;
    mockPack.presenterDurationSec = 39.999;
    await expect(controller.exportPack(req, draft.id)).rejects.toThrow(/不足 40 秒/);
    mockPack.presenterDurationSec = 41;
    await expect(controller.exportPack(req, draft.id)).rejects.toThrow(/版式时间轴不符/);
    expect(store.get('local', draft.id).previewAsset).toBeUndefined();
    mockPack.presenterDurationSec = 40;
    const { project } = await controller.exportPack(req, draft.id);
    expect(engine.exportExplainerPack).toHaveBeenCalledWith('local', draft.id, expect.objectContaining({ longForm: true }));
    expect(project.presenterDurationSec).toBe(40);
    expect(project.flowTimeline?.[0].mode).toBe('presenter');
    const edited = controller.update(req, draft.id, {
      segments: project.segments.map(s => s.id === 'hook' ? { ...s, flowLayout: 'split' } : s),
    });
    expect(edited.presenterDurationSec).toBeUndefined();
    expect(edited.longFormIssue).toMatch(/第一段/);
  });

  test('generateScript 传入 guidedPrompt(targetDuration, flowStudio) 且去除圆形画中画提示，过滤 AI 伪造 flowClips', async () => {
    const req = {} as StudioRequest;
    const streamText = jest.fn(async function* () {
      yield JSON.stringify({
        coverTitle: 'Flow 实操',
        coverSubtitle: '',
        segments: [
          {
            id: 'hook',
            role: 'hook',
            label: '开场',
            visualType: 'talking_full',
            flowLayout: 'presenter',
            narration: '今天实测这个工具。你猜哪边更快？',
            speechBeats: [
              { text: '今天实测这个工具。', tone: 'explain', pauseAfterMs: 320 },
              { text: '你猜哪边更快？', tone: 'question', pauseAfterMs: 1100 },
            ],
            flowClips: [
              {
                shotId: 's1',
                shotIndex: 0,
                beatStart: 0,
                beatEnd: 1,
                asset: 'seg_hook_flow_s1.mp4',
                durationSec: 4,
                voiceFingerprint: 'ai-forged',
                importedAt: '2026-01-01T00:00:00Z',
              },
            ],
            recordingAsset: 'seg_hook_rec.wav',
          },
          {
            id: 'walkthrough_1',
            role: 'demo',
            label: '演示',
            visualType: 'screen_walkthrough',
            flowLayout: 'demo',
            narration: '点击运行按钮。结果出来了。',
            speechBeats: [
              { text: '点击运行按钮。', tone: 'action', pauseAfterMs: 1200 },
              { text: '结果出来了。', tone: 'reaction', pauseAfterMs: 550 },
            ],
          },
        ],
      });
    });

    const { controller } = createHarness({ llm: { streamText } });
    const flowProj = await controller.create(req, {
      topic: 'AI 工作流对比',
      formatPreset: 'tutorial_16_9',
      targetDuration: 180,
      flowStudio: true,
    });

    expect(streamText).toHaveBeenCalledTimes(2);
    expect(flowProj.longFormIssue).toMatch(/180 秒.*40 秒/);
    await expect(controller.synthesizeVoice(req, flowProj.id, {})).rejects.toThrow(/180 秒/);
    const [messages] = streamText.mock.calls[0] as unknown as [Array<{ role: string; content: string }>];
    expect(messages[0].content).toBe(guidedPrompt(200, true, true));
    expect(messages[1].content).not.toContain('左下角圆形人像画中画');
    expect(messages[1].content).toContain('Flow 数字人边操作边讲解');
    expect(messages[1].content).toContain('不使用圆形画中画');

    expect(flowProj.segments[0].flowLayout).toBe('presenter');
    expect(flowProj.segments[0].flowClips).toBeUndefined();
    expect(flowProj.segments[0].recordingAsset).toBeUndefined();
    expect(flowProj.segments[0].narration).toContain('AI 工作流对比');
    expect(flowProj.segments[0].narration).not.toContain('猜');
    expect(flowProj.segments[1]).toMatchObject({ flowLayout: 'auto', narration: '你猜哪边更快？' });
    expect(flowProj.segments[2].flowLayout).toBe('demo');

    // 对照：普通 16:9 guided 不传 flowStudio=true，仍保留原提示
    streamText.mockClear();
    await controller.create(req, {
      topic: '普通横屏对比',
      formatPreset: 'tutorial_16_9',
      targetDuration: 180,
      flowStudio: false,
    });
    const [normalMessages] = streamText.mock.calls[0] as unknown as [Array<{ role: string; content: string }>];
    expect(normalMessages[0].content).toBe(guidedPrompt(180, false));
    expect(normalMessages[1].content).toContain('左下角圆形人像画中画');
  });

  test('先克隆配音再按短镜头导入，保留 WAV/voiceProvider/speechBeats/speechCues/broll，拒绝 generateAvatar', async () => {
    const req = {} as StudioRequest;
    const models = voiceModels();
    const synthesize = jest.fn(async () => pcm16MonoToWav(Buffer.alloc(16000 * 2 * 3, 1), 16000)); // 3s per beat
    const { legacyProject, controller, engine, service } = createHarness({ models, volcengineTts: { synthesize } });

    const created = await legacyProject(req, {
      topic: '两镜分句实操',
      formatPreset: 'tutorial_16_9',
      flowStudio: true,
      autoGenerate: false,
    });

    // 精简为 2 段：hook（3 句，每句 3s + 停顿 -> 自动拆成 s1(0..1) 和 s2(2..2)），demo_seg（demo 全屏 + broll）
    const beatsHook: SpeechBeat[] = [
      { text: '先看左边效果。', tone: 'explain', pauseAfterMs: 500 }, // 3.5s
      { text: '再看右边变化。', tone: 'explain', pauseAfterMs: 500 }, // 3.5s -> 7.0s <= 7.5
      { text: '你发现区别了吗？', tone: 'question', pauseAfterMs: 1000 }, // 4.0s -> 新开 s2
    ];
    const beatsDemo: SpeechBeat[] = [
      { text: '这里直接点击导出。', tone: 'action', pauseAfterMs: 1100 },
    ];
    const prepped = controller.update(req, created.id, {
      segments: [
        {
          id: 'hook',
          role: 'hook',
          label: '开场对比',
          visualType: 'talking_full',
          flowLayout: 'left',
          narration: beatsHook.map((b) => b.text).join(''),
          speechBeats: beatsHook,
        },
        {
          id: 'demo_seg',
          role: 'demo',
          label: '全屏操作',
          visualType: 'screen_walkthrough',
          flowLayout: 'demo',
          narration: beatsDemo[0].text,
          speechBeats: beatsDemo,
        },
      ],
    });

    // 未配音前禁止导入 Flow 短镜头
    const videoReq = { ...req, headers: { 'content-type': 'video/mp4' }, body: Buffer.from('mp4-bytes') } as unknown as StudioRequest;
    await expect(controller.uploadFlowShot(videoReq, prepped.id, 'hook', 's1')).rejects.toThrow(/分句克隆配音/);

    // 上传演示素材 broll
    const brollRes = await controller.uploadBroll(
      { ...req, headers: { 'content-type': 'image/png' }, body: Buffer.from('png') } as unknown as StudioRequest,
      prepped.id,
      'hook',
    );
    await controller.uploadBroll(
      { ...req, headers: { 'content-type': 'video/mp4' }, body: Buffer.from('mp4') } as unknown as StudioRequest,
      prepped.id,
      'demo_seg',
    );
    expect(brollRes.project.segments[0].brollAsset).toBe('seg_hook_broll.png');

    // 先克隆配音（火山分句）
    const voiced = await controller.synthesizeVoice(req, prepped.id, { segIds: ['hook', 'demo_seg'] });
    expect(voiced.results.every((r) => r.status === 'ok')).toBe(true);
    const hookBefore = voiced.project.segments[0];
    expect(hookBefore.recordingAsset).toBe('seg_hook_rec.wav');
    expect(hookBefore.recordingHasVideo).toBe(false);
    expect(hookBefore.voiceProvider).toBe('volcengine');
    expect(hookBefore.speechCues).toHaveLength(3);

    // 确认规划产生 s1、s2 两镜
    const planned = planSegmentFlowShots(hookBefore, 0);
    expect(planned.map((p) => p.shotId)).toEqual(['s1', 's2']);

    // 拒绝超出规划范围的镜头号、非法镜头号、非法 MIME
    await expect(controller.uploadFlowShot(videoReq, prepped.id, 'hook', 's3')).rejects.toThrow(/超出当前段落规划范围/);
    await expect(controller.uploadFlowShot(videoReq, prepped.id, 'hook', 's0')).rejects.toThrow(BadRequestException);
    await expect(
      controller.uploadFlowShot(
        { ...req, headers: { 'content-type': 'image/png' }, body: Buffer.from('png') } as unknown as StudioRequest,
        prepped.id,
        'hook',
        's1',
      ),
    ).rejects.toThrow(BadRequestException);

    // 故意先传 s2 再传 s1，验证排序与字段完整保留
    const up2 = await controller.uploadFlowShot(videoReq, prepped.id, 'hook', 's2');
    expect(up2.shot.shotId).toBe('s2');
    expect(up2.shot.asset).toBe('seg_hook_flow_s2.mp4');
    expect(up2.shot.outdated).toBe(false);

    const up1 = await controller.uploadFlowShot(videoReq, prepped.id, 'hook', 's1');
    const hookAfter = up1.project.segments[0];
    expect(hookAfter.flowClips?.map((c) => c.shotId)).toEqual(['s1', 's2']);
    expect(hookAfter.recordingAsset).toBe('seg_hook_rec.wav');
    expect(hookAfter.recordingHasVideo).toBe(false);
    expect(hookAfter.recordingDurationSec).toBe(hookBefore.recordingDurationSec);
    expect(hookAfter.voiceProvider).toBe('volcengine');
    expect(hookAfter.voiceModelKey).toBe(hookBefore.voiceModelKey);
    expect(hookAfter.voiceSpeedRatio).toBe(hookBefore.voiceSpeedRatio);
    expect(hookAfter.speechBeats).toEqual(hookBefore.speechBeats);
    expect(hookAfter.speechCues).toEqual(hookBefore.speechCues);
    expect(hookAfter.brollAsset).toBe('seg_hook_broll.png');
    expect(hookAfter.brollKind).toBe('image');

    // 验证传给引擎的 timing 参数
    expect(engine.uploadExplainerFlowShot).toHaveBeenCalledWith(
      'local',
      prepped.id,
      'hook',
      's1',
      { targetDurationSec: planned[0].targetDurationSec, cues: planned[0].cues },
      Buffer.from('mp4-bytes'),
      'video/mp4',
    );

    // Flow 模式立即拒绝旧自动数字人覆盖
    await expect(controller.generateAvatar(req, prepped.id, { model: 'local_musetalk' })).rejects.toThrow(BadRequestException);
    expect(engine.generateExplainerSegmentLocalAvatar).not.toHaveBeenCalled();

    // 导出成片：demo_seg 为 flowLayout='demo' 且有 brollAsset，豁免人物短镜头；hook 两镜齐全 -> 成功！
    const exported = await controller.exportPack(req, prepped.id);
    expect(exported.project.previewAsset).toBe('flow_studio.mp4');
    expect(engine.exportExplainerPack).toHaveBeenCalledWith(
      'local',
      prepped.id,
      expect.objectContaining({
        flowStudio: true,
        presentationStyle: 'guided',
        segments: [
          expect.objectContaining({
            id: 'hook',
            flowLayout: 'left',
            recordingAsset: 'seg_hook_rec.wav',
            flowClips: [
              expect.objectContaining({
                shotId: 's1',
                shotIndex: 0,
                beatStart: 0,
                beatEnd: 1,
                asset: 'seg_hook_flow_s1.mp4',
                targetStartSec: planned[0].targetStartSec,
                targetEndSec: planned[0].targetEndSec,
              }),
              expect.objectContaining({
                shotId: 's2',
                shotIndex: 1,
                beatStart: 2,
                beatEnd: 2,
                asset: 'seg_hook_flow_s2.mp4',
                targetStartSec: planned[1].targetStartSec,
                targetEndSec: planned[1].targetEndSec,
              }),
            ],
          }),
          expect.objectContaining({
            id: 'demo_seg',
            flowLayout: 'demo',
            brollAsset: 'seg_demo_seg_broll.mp4',
            flowClips: [],
          }),
        ],
      }),
    );

    // 媒体代理允许已拥有短镜头与已生成 flow_studio.mp4，拒绝越权资产
    const resFlow = await service.openMedia('local', prepped.id, 'flow_studio.mp4', new AbortController().signal);
    expect(resFlow.status).toBe(200);
    const resShot = await service.openMedia('local', prepped.id, 'seg_hook_flow_s1.mp4', new AbortController().signal);
    expect(resShot.status).toBe(200);
    await expect(
      service.openMedia('local', prepped.id, 'seg_hook_flow_s3.mp4', new AbortController().signal),
    ).rejects.toThrow(NotFoundException);
    await expect(
      service.openMedia('local', prepped.id, 'seg_demo_seg_flow_s1.mp4', new AbortController().signal),
    ).rejects.toThrow(NotFoundException);

    // Controller 媒体下载响应头校验（flow-studio.mp4）
    const out = new PassThrough();
    const headers: Record<string, string> = {};
    let downloadName = '';
    const mockRes: PassThrough & {
      status: jest.Mock;
      type: jest.Mock;
      setHeader: jest.Mock;
      attachment: jest.Mock;
    } = Object.assign(out, {
      status: jest.fn(() => mockRes),
      type: jest.fn((t: string) => {
        headers['content-type'] = t;
        return mockRes;
      }),
      setHeader: jest.fn((k: string, v: string) => {
        headers[k.toLowerCase()] = v;
      }),
      attachment: jest.fn((name: string) => {
        downloadName = name;
      }),
    });
    await controller.media({ ...req, headers: {} } as StudioRequest, mockRes as never, prepped.id, 'flow_studio.mp4', '1');
    expect(headers['content-type']).toBe('video/mp4');
    expect(downloadName).toBe('flow-studio.mp4');

    const outShot = new PassThrough();
    const shotHeaders: Record<string, string> = {};
    const mockShotRes: PassThrough & {
      status: jest.Mock;
      type: jest.Mock;
      setHeader: jest.Mock;
      attachment: jest.Mock;
    } = Object.assign(outShot, {
      status: jest.fn(() => mockShotRes),
      type: jest.fn((t: string) => {
        shotHeaders['content-type'] = t;
        return mockShotRes;
      }),
      setHeader: jest.fn((k: string, v: string) => {
        shotHeaders[k.toLowerCase()] = v;
      }),
      attachment: jest.fn(),
    });
    await controller.media({ ...req, headers: {} } as StudioRequest, mockShotRes as never, prepped.id, 'seg_hook_flow_s1.mp4');
    expect(shotHeaders['content-type']).toBe('video/mp4');
    await expect(
      controller.media({ ...req, headers: {} } as StudioRequest, mockShotRes as never, prepped.id, 'seg_hook_flow_s0.mp4'),
    ).rejects.toThrow(NotFoundException);
    expect(() =>
      controller.uploadFlowShot(
        { ...req, headers: { 'content-type': 'video/mp4' }, body: Buffer.alloc(0) } as unknown as StudioRequest,
        prepped.id,
        'hook',
        's1',
      ),
    ).toThrow(BadRequestException);

    // 仅调整 flowLayout 会清除 previewAsset，但不令 flowClips 过期
    const layoutUpdated = controller.update(req, prepped.id, {
      segments: exported.project.segments.map((s) => (s.id === 'hook' ? { ...s, flowLayout: 'right' as const } : s)),
    });
    expect(layoutUpdated.previewAsset).toBeUndefined();
    expect(layoutUpdated.segments[0].flowClips?.every((c) => !c.outdated)).toBe(true);
    await expect(
      service.openMedia('local', prepped.id, 'flow_studio.mp4', new AbortController().signal),
    ).rejects.toThrow(NotFoundException);
  });

  test('配音重配、台词/分拍变更、误传 uploadRecording 与删除配音时的过期与清理规则', async () => {
    const req = {} as StudioRequest;
    const { legacyProject, controller, store, engine } = createHarness();

    const created = await legacyProject(req, {
      topic: '过期与清理测试',
      formatPreset: 'tutorial_16_9',
      flowStudio: true,
      autoGenerate: false,
    });
    const proj = controller.update(req, created.id, {
      segments: [
        {
          id: 'hook',
          role: 'hook',
          label: '开场',
          visualType: 'talking_full',
          flowLayout: 'presenter',
          narration: '第一句开场。第二句提问？',
          speechBeats: [
            { text: '第一句开场。', tone: 'explain', pauseAfterMs: 320 },
            { text: '第二句提问？', tone: 'question', pauseAfterMs: 1050 },
          ],
        },
      ],
    });
    await controller.uploadBroll(
      { ...req, headers: { 'content-type': 'image/png' }, body: Buffer.from('png') } as unknown as StudioRequest,
      proj.id,
      'hook',
    );
    await controller.synthesizeVoice(req, proj.id, { segIds: ['hook'], strategy: 'local_only' });
    const videoReq = { ...req, headers: { 'content-type': 'video/mp4' }, body: Buffer.from('mp4') } as unknown as StudioRequest;
    await controller.uploadFlowShot(videoReq, proj.id, 'hook', 's1');
    await controller.exportPack(req, proj.id);
    expect(store.get('local', proj.id).previewAsset).toBe('flow_studio.mp4');

    // 1. 修改 speechBeats（保持 narration 文本不变但调整停顿）-> flowClips 标过期 + previewAsset 清除
    const current1 = store.get('local', proj.id);
    const beatEdited = controller.update(req, proj.id, {
      segments: [
        {
          ...current1.segments[0],
          speechBeats: [
            { text: '第一句开场。', tone: 'explain', pauseAfterMs: 900 },
            { text: '第二句提问？', tone: 'question', pauseAfterMs: 1400 },
          ],
        },
      ],
    });
    expect(beatEdited.previewAsset).toBeUndefined();
    expect(beatEdited.segments[0].recordingOutdated).toBe(true);
    expect(beatEdited.segments[0].flowClips?.[0].outdated).toBe(true);
    await expect(controller.exportPack(req, proj.id)).rejects.toThrow(/开场（hook）/);

    // 2. 重新合成配音 -> flowClips 仍为 outdated=true，brollAsset 完整保留，previewAsset 清除
    const revoiced = await controller.synthesizeVoice(req, proj.id, {
      segIds: ['hook'],
      strategy: 'local_only',
      overwrite: true,
    });
    expect(revoiced.project.segments[0].recordingOutdated).toBeUndefined();
    expect(revoiced.project.segments[0].flowClips?.[0].outdated).toBe(true);
    expect(revoiced.project.segments[0].brollAsset).toBe('seg_hook_broll.png');
    expect(revoiced.project.segments[0].brollKind).toBe('image');

    // 重新导入镜头恢复有效，然后再次重配 -> 必须将有效镜头标为过期
    await controller.uploadFlowShot(videoReq, proj.id, 'hook', 's1');
    await controller.exportPack(req, proj.id);
    const revoicedAgain = await controller.synthesizeVoice(req, proj.id, {
      segIds: ['hook'],
      strategy: 'local_only',
      overwrite: true,
    });
    expect(revoicedAgain.project.previewAsset).toBeUndefined();
    expect(revoicedAgain.project.segments[0].flowClips?.[0].outdated).toBe(true);

    // 3. 重新导入后，误调 uploadRecording -> 标记 flowClips 过期并清 previewAsset
    await controller.uploadFlowShot(videoReq, proj.id, 'hook', 's1');
    await controller.exportPack(req, proj.id);
    const manualRec = await controller.uploadRecording(videoReq, proj.id, 'hook', '1');
    expect(manualRec.project.previewAsset).toBeUndefined();
    expect(manualRec.project.segments[0].flowClips?.[0].outdated).toBe(true);

    // 4. deleteFlowShot 删除单个镜头
    const afterDelShot = await controller.deleteFlowShot(req, proj.id, 'hook', 's1');
    expect(engine.deleteExplainerFlowShot).toHaveBeenCalledWith('local', proj.id, 'hook', 's1');
    expect(afterDelShot.project.segments[0].flowClips).toBeUndefined();

    // 5. 删除配音时同步清理本段 flowClips
    await controller.synthesizeVoice(req, proj.id, { segIds: ['hook'], strategy: 'local_only', overwrite: true });
    await controller.uploadFlowShot(videoReq, proj.id, 'hook', 's1');
    expect(store.get('local', proj.id).segments[0].flowClips).toHaveLength(1);
    const afterDelRec = await controller.deleteMedia(req, proj.id, 'hook', 'recording');
    expect(afterDelRec.project.segments[0].recordingAsset).toBeUndefined();
    expect(afterDelRec.project.segments[0].flowClips).toBeUndefined();
  });

  test('拒绝客户端伪造 flowClips / previewAsset / 非法 recordingAsset 与 brollAsset', async () => {
    const req = {} as StudioRequest;
    const { legacyProject, controller, store } = createHarness();

    const created = await legacyProject(req, {
      topic: '防伪造校验',
      formatPreset: 'tutorial_16_9',
      flowStudio: true,
      autoGenerate: false,
    });
    const seg = created.segments[0];

    // 尝试伪造 flowClips、previewAsset、非法 recordingAsset/brollAsset
    const forged = controller.update(req, created.id, {
      previewAsset: 'flow_studio.mp4',
      segments: [
        {
          ...seg,
          recordingAsset: '../other_user/seg_hook_rec.wav',
          recordingHasVideo: true,
          recordingDurationSec: 5,
          brollAsset: 'seg_other_broll.png',
          brollKind: 'image',
          flowClips: [
            {
              shotId: 's1',
              shotIndex: 0,
              beatStart: 0,
              beatEnd: 0,
              asset: 'seg_hook_flow_s1.mp4',
              durationSec: 4,
              voiceFingerprint: 'fake',
              outdated: false,
              importedAt: '2026-01-01T00:00:00Z',
            },
          ],
        },
      ],
    });
    expect(forged.previewAsset).toBeUndefined();
    expect(forged.segments[0].flowClips).toBeUndefined();
    expect(forged.segments[0].recordingAsset).toBeUndefined();
    expect(forged.segments[0].recordingHasVideo).toBeUndefined();
    expect(forged.segments[0].brollAsset).toBeUndefined();
    expect(forged.segments[0].brollKind).toBeUndefined();

    // 真实合成 + 导入 + 改词使镜头过期后，客户端不能通过 update 把 outdated 改回 false
    await controller.synthesizeVoice(req, created.id, { segIds: ['hook'], strategy: 'local_only' });
    const videoReq = { ...req, headers: { 'content-type': 'video/mp4' }, body: Buffer.from('mp4') } as unknown as StudioRequest;
    await controller.uploadFlowShot(videoReq, created.id, 'hook', 's1');
    const outdated = controller.update(req, created.id, {
      segments: [{ ...store.get('local', created.id).segments[0], narration: '改动后的新台词。' }],
    });
    expect(outdated.segments[0].flowClips?.[0].outdated).toBe(true);

    const tamper = controller.update(req, created.id, {
      segments: [
        {
          ...outdated.segments[0],
          flowClips: [{ ...outdated.segments[0].flowClips![0], outdated: false }],
        },
      ],
    });
    expect(tamper.segments[0].flowClips?.[0].outdated).toBe(true);
  });

  test('exportPack 缺失或过期镜头校验明确列出段落与镜头号，无录屏也无有效图卡的 demo 不豁免', async () => {
    const req = {} as StudioRequest;
    const { legacyProject, controller } = createHarness();

    const created = await legacyProject(req, {
      topic: '导出完整性测试',
      formatPreset: 'tutorial_16_9',
      flowStudio: true,
      autoGenerate: false,
    });
    const proj = controller.update(req, created.id, {
      segments: [
        {
          id: 'hook',
          role: 'hook',
          label: '开场',
          visualType: 'talking_full',
          flowLayout: 'presenter',
          narration: '第一句开场。',
          speechBeats: [{ text: '第一句开场。', tone: 'explain', pauseAfterMs: 300 }],
        },
        {
          id: 'demo_no_broll',
          role: 'demo',
          label: '无素材演示',
          visualType: 'screen_walkthrough',
          flowLayout: 'demo',
          narration: '点击这里运行。',
          speechBeats: [{ text: '点击这里运行。', tone: 'action', pauseAfterMs: 1100 }],
        },
      ],
    });

    // 均未配音
    await expect(controller.exportPack(req, proj.id)).rejects.toThrow(/开场（hook）.*无素材演示（demo_no_broll）/);

    // 无录屏且没有可读图卡时，仍需要主讲镜头。
    await controller.synthesizeVoice(req, proj.id, { segIds: ['hook', 'demo_no_broll'], strategy: 'local_only' });
    await expect(controller.exportPack(req, proj.id)).rejects.toThrow(/开场（hook） 缺少镜头 s1.*无素材演示（demo_no_broll） 缺少镜头 s1/);

    // 导入 hook 的 s1，仍缺 demo_no_broll 的 s1；给 demo_no_broll 上传 broll 后立即满足条件
    const videoReq = { ...req, headers: { 'content-type': 'video/mp4' }, body: Buffer.from('mp4') } as unknown as StudioRequest;
    await controller.uploadFlowShot(videoReq, proj.id, 'hook', 's1');
    await expect(controller.exportPack(req, proj.id)).rejects.toThrow(/无素材演示（demo_no_broll） 缺少镜头 s1/);

    await controller.uploadBroll(
      { ...req, headers: { 'content-type': 'image/png' }, body: Buffer.from('png') } as unknown as StudioRequest,
      proj.id,
      'demo_no_broll',
    );
    const exported = await controller.exportPack(req, proj.id);
    expect(exported.project.previewAsset).toBe('flow_studio.mp4');
  });

  test('自动出片时只为新 Flow 出镜稿分句，有完整图卡的演示保留配音且不消费人物镜头', async () => {
    const req = {} as StudioRequest;
    const text = '今天比较同一张图的细节，看看放大以后边缘有没有变化。';
    const speechBeats = [{ text, tone: 'explain', pauseAfterMs: 1200 }];
    const streamText = jest.fn(async function* () {
      yield JSON.stringify({
        segments: [
          { id: 'hook', role: 'hook', flowLayout: 'presenter', visualType: 'talking_full', narration: text, speechBeats },
          { id: 'walk', role: 'demo', flowLayout: 'demo', visualType: 'screen_walkthrough', narration: text,
            speechBeats, cardTitle: '比较细节', cardItems: ['放大边缘'] },
        ],
      });
    });
    const { legacyProject, controller, engine, store } = createHarness({ llm: { streamText } });
    const input = { topic: '比较细节', formatPreset: 'tutorial_16_9' };
    const original = await controller.create(req, { ...input, flowStudio: false });
    expect(original.segments[0].speechBeats).toEqual(speechBeats);
    const project = await legacyProject(req, { ...input, flowStudio: true });
    expect(project.segments[0].speechBeats).toHaveLength(2);
    expect(project.segments[1].speechBeats).toEqual(speechBeats);
    const id = project.id;
    const voiced = await controller.synthesizeVoice(req, id, { segIds: ['hook', 'walk'], strategy: 'local_only' });
    const videoReq = { ...req, headers: { 'content-type': 'video/mp4' }, body: Buffer.from('mp4') } as unknown as StudioRequest;
    const uploaded = await controller.uploadFlowShot(videoReq, id, 'hook', 's1');
    const [hook, walk] = voiced.project.segments;
    const oldShot = { ...uploaded.shot, outdated: true };
    store.save('local', {
      ...uploaded.project,
      segments: [
        { ...hook, flowClips: [uploaded.shot, { ...oldShot, shotId: 's2', asset: 'seg_hook_flow_s2.mp4' }] },
        { ...walk, flowClips: [{ ...oldShot, asset: 'seg_walk_flow_s1.mp4' }] },
      ],
    });
    const exported = await controller.exportPack(req, id);
    expect(exported.project.segments[0].flowClips).toHaveLength(2);
    expect(exported.project.segments[1].flowClips).toHaveLength(1);
    expect(engine.exportExplainerPack).toHaveBeenCalledWith('local', id, expect.objectContaining({
      segments: [
        expect.objectContaining({ flowClips: [expect.objectContaining({ shotId: 's1' })] }),
        expect.objectContaining({ flowLayout: 'demo', recordingAsset: 'seg_walk_rec.wav', brollAsset: null, flowClips: [] }),
      ],
    }));
    store.save('local', { ...exported.project, segments: [{ ...hook, flowClips: [oldShot] }, walk] });
    await expect(controller.exportPack(req, id)).rejects.toThrow(/镜头 s1 已过期/);
  });

  test('引擎错配 400 错误透传且不修改已有项目，上传期间改词触发 409', async () => {
    const req = {} as StudioRequest;
    const { legacyProject, controller, engine, store } = createHarness();

    const created = await legacyProject(req, {
      topic: '引擎错配透传',
      formatPreset: 'tutorial_16_9',
      flowStudio: true,
      autoGenerate: false,
    });
    const proj = controller.update(req, created.id, {
      segments: [
        {
          id: 'hook',
          role: 'hook',
          label: '开场',
          visualType: 'talking_full',
          narration: '你好，测试对时。',
          speechBeats: [{ text: '你好，测试对时。', tone: 'explain', pauseAfterMs: 320 }],
        },
      ],
    });
    await controller.synthesizeVoice(req, proj.id, { segIds: ['hook'], strategy: 'local_only' });
    const before = store.get('local', proj.id);

    // 引擎返回严重错配 400 -> 透传 BadRequestException，绝不污染项目
    jest
      .mocked(engine.uploadExplainerFlowShot)
      .mockRejectedValueOnce(new BadRequestException('Flow 视频原声与克隆语音停顿节奏严重错配（比例 2.40）'));
    const videoReq = { ...req, headers: { 'content-type': 'video/mp4' }, body: Buffer.from('bad-mp4') } as unknown as StudioRequest;
    await expect(controller.uploadFlowShot(videoReq, proj.id, 'hook', 's1')).rejects.toThrow(/严重错配/);
    expect(store.get('local', proj.id)).toEqual(before);

    // 上传期间该段台词被并发修改 -> 抛 ConflictException
    jest.mocked(engine.uploadExplainerFlowShot).mockImplementationOnce(async () => {
      controller.update(req, proj.id, {
        segments: [{ ...store.get('local', proj.id).segments[0], narration: '上传途中被改了词。' }],
      });
      return {
        asset: 'seg_hook_flow_s1.mp4',
        durationSec: 2.5,
        width: 1920,
        height: 1080,
        alignment: makeAlignment(2.5, 1),
      };
    });
    await expect(controller.uploadFlowShot(videoReq, proj.id, 'hook', 's1')).rejects.toThrow(ConflictException);
    expect(store.get('local', proj.id).segments[0].flowClips).toBeUndefined();
  });

  test('generateScript 重写脚本时保留合法媒体，台词变更使已有 flowClips 过期，并发上传多镜互不覆盖', async () => {
    const req = {} as StudioRequest;
    const streamText = jest
      .fn()
      .mockImplementationOnce(async function* () {
        yield JSON.stringify({
          coverTitle: '改词后',
          coverSubtitle: '',
          segments: [
            {
              id: 'hook',
              role: 'hook',
              label: '开场',
              visualType: 'talking_full',
              flowLayout: 'right',
              narration: '第一句改词了。',
              speechBeats: [{ text: '第一句改词了。', tone: 'explain', pauseAfterMs: 320 }],
            },
          ],
        });
      });
    const { legacyProject, controller, store } = createHarness({ llm: { streamText } });
    const created = await legacyProject(req, {
      topic: '并发与重生成测试',
      formatPreset: 'tutorial_16_9',
      flowStudio: true,
      autoGenerate: false,
    });
    const beats: SpeechBeat[] = [
      { text: '第一句长度适中。', tone: 'explain', pauseAfterMs: 1800 }, // 4.0s
      { text: '第二句接着讲完。', tone: 'explain', pauseAfterMs: 1800 }, // 4.0s -> 8.0s > 7.5s -> 2 shots
    ];
    const proj = controller.update(req, created.id, {
      segments: [
        {
          id: 'hook',
          role: 'hook',
          label: '开场',
          visualType: 'talking_full',
          flowLayout: 'left',
          narration: beats.map((b) => b.text).join(''),
          speechBeats: beats,
        },
      ],
    });
    await controller.uploadBroll(
      { ...req, headers: { 'content-type': 'image/png' }, body: Buffer.from('png') } as unknown as StudioRequest,
      proj.id,
      'hook',
    );
    await controller.synthesizeVoice(req, proj.id, { segIds: ['hook'], strategy: 'local_only' });

    // 并发上传 s1 和 s2 均成功，两个镜头都被保留
    const videoReq = { ...req, headers: { 'content-type': 'video/mp4' }, body: Buffer.from('mp4') } as unknown as StudioRequest;
    await Promise.all([
      controller.uploadFlowShot(videoReq, proj.id, 'hook', 's1'),
      controller.uploadFlowShot(videoReq, proj.id, 'hook', 's2'),
    ]);
    expect(store.get('local', proj.id).segments[0].flowClips?.map((c) => c.shotId)).toEqual(['s1', 's2']);

    // generateScript 改写了 hook 台词 -> 保留 WAV 和 broll，但 flowClips 全标过期且更新 flowLayout
    const regen = await controller.generateScript(req, proj.id, {});
    expect(regen.segments[0].recordingAsset).toBe('seg_hook_rec.wav');
    expect(regen.segments[0].brollAsset).toBe('seg_hook_broll.png');
    expect(regen.segments[0].flowLayout).toBe('right');
    expect(regen.segments[0].recordingOutdated).toBe(true);
    expect(regen.segments[0].flowClips?.every((c) => c.outdated === true)).toBe(true);
  });

  test('StudioEngineAdapter Flow 短镜头 HTTP 请求编码与状态码透传', async () => {
    const adapter = new StudioEngineAdapter(new ConfigService({ ENGINE_BASE_URL: 'http://127.0.0.1:8780' }));
    const timing = { targetDurationSec: 4.5, cues: [{ startSec: 0, endSec: 3.8, tone: 'explain' as const }] };

    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          asset: 'seg_hook_flow_s1.mp4',
          durationSec: 4.48,
          width: 1920,
          height: 1080,
          alignment: makeAlignment(4.5, 1),
        }),
        { status: 200 },
      ),
    );

    const ok = await adapter.uploadExplainerFlowShot('local', 'proj-1', 'hook', 's1', timing, Buffer.from('mp4'), 'video/mp4');
    expect(ok.asset).toBe('seg_hook_flow_s1.mp4');
    expect(fetchSpy).toHaveBeenCalledWith(
      `http://127.0.0.1:8780/api/explainer/local/proj-1/segments/hook/flow-shots/s1?timing=${encodeURIComponent(JSON.stringify(timing))}`,
      expect.objectContaining({ method: 'PUT', headers: { 'content-type': 'video/mp4' } }),
    );

    // 400 错误透传
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Flow 视频无音轨或近似静音' }), { status: 400 }));
    await expect(
      adapter.uploadExplainerFlowShot('local', 'proj-1', 'hook', 's1', timing, Buffer.from('mp4'), 'video/mp4'),
    ).rejects.toThrow(new BadRequestException('Flow 视频无音轨或近似静音'));

    // 413 过大、409 冲突、404 未加载接口、500 服务端异常
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ error: '超过 64MB' }), { status: 413 }));
    await expect(
      adapter.uploadExplainerFlowShot('local', 'proj-1', 'hook', 's1', timing, Buffer.from('mp4'), 'video/mp4'),
    ).rejects.toThrow(PayloadTooLargeException);

    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ error: '任务占用' }), { status: 409 }));
    await expect(
      adapter.uploadExplainerFlowShot('local', 'proj-1', 'hook', 's1', timing, Buffer.from('mp4'), 'video/mp4'),
    ).rejects.toThrow(ConflictException);

    fetchSpy.mockResolvedValueOnce(new Response('', { status: 404 }));
    await expect(
      adapter.uploadExplainerFlowShot('local', 'proj-1', 'hook', 's1', timing, Buffer.from('mp4'), 'video/mp4'),
    ).rejects.toThrow(BadGatewayException);

    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'ffmpeg 失败' }), { status: 500 }));
    await expect(
      adapter.uploadExplainerFlowShot('local', 'proj-1', 'hook', 's1', timing, Buffer.from('mp4'), 'video/mp4'),
    ).rejects.toThrow(BadGatewayException);

    // DELETE 成功与 404 幂等
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ deleted: true }), { status: 200 }));
    expect(await adapter.deleteExplainerFlowShot('local', 'proj-1', 'hook', 's1')).toEqual({ deleted: true });
    fetchSpy.mockResolvedValueOnce(new Response('', { status: 404 }));
    expect(await adapter.deleteExplainerFlowShot('local', 'proj-1', 'hook', 's1')).toEqual({ deleted: true });
    fetchSpy.mockResolvedValueOnce(new Response('', { status: 409 }));
    await expect(adapter.deleteExplainerFlowShot('local', 'proj-1', 'hook', 's1')).rejects.toThrow(ConflictException);
  });
});
