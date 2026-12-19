import type {
  ExplainerProject,
  ExplainerSegment,
  FlowShotClip,
  SpeechBeat,
  SpeechCue,
} from './explainer.types';
import * as flowStudio from './flow-studio';
import {
  FLOW_SHOT_MAX_CHARS,
  FLOW_SHOT_MAX_SEC,
  buildVerifiedFlowExportClips,
  flowShotAssetName,
  flowVoiceFingerprint,
  planSegmentFlowShots,
} from './flow-studio';
import { planAutoShots } from './flow-auto-plan';

interface VoicedSegmentOptions extends Partial<ExplainerSegment> {
  id: string;
  beats: Array<{
    text: string;
    tone: SpeechBeat['tone'];
    pauseAfterMs: number;
    speechSec?: number;
  }>;
  leadInSec?: number;
}

function makeVoicedSegment(opts: VoicedSegmentOptions): ExplainerSegment {
  const { id, beats, leadInSec = 0, ...rest } = opts;
  const speechBeats: SpeechBeat[] = beats.map(({ text, tone, pauseAfterMs }) => ({
    text,
    tone,
    pauseAfterMs,
  }));
  const speechCues: SpeechCue[] = [];
  let cursor = leadInSec;
  for (const beat of beats) {
    const startSec = Math.round(cursor * 1000) / 1000;
    const speakDur = beat.speechSec ?? Math.max(0.8, beat.text.replace(/\s/g, '').length / 4.2);
    const endSec = Math.round((startSec + speakDur) * 1000) / 1000;
    speechCues.push({ text: beat.text, tone: beat.tone, startSec, endSec });
    cursor = endSec + beat.pauseAfterMs / 1000;
  }
  const recordingDurationSec = Math.round(cursor * 1000) / 1000;

  return {
    id,
    role: 'value',
    label: `段落_${id}`,
    narration: speechBeats.map((b) => b.text).join(''),
    visualType: 'talking_full',
    flowLayout: 'presenter',
    recordingAsset: `seg_${id}_rec.wav`,
    recordingHasVideo: false,
    recordingDurationSec,
    voiceProvider: 'volcengine',
    voiceModelKey: 'volc:seed-icl-2.0:spk-1',
    voiceSpeedRatio: 1.0,
    speechBeats,
    speechCues,
    ...rest,
  };
}

function makeProject(segments: ExplainerSegment[], overrides?: Partial<ExplainerProject>): ExplainerProject {
  return {
    id: 'proj-flow-auto-1',
    owner: 'local',
    title: 'Flow 自动成片测试项目',
    topic: '测试自动口播规划',
    mode: 'voice_clone',
    productionMode: 'avatar',
    formatPreset: 'tutorial_16_9',
    aspectRatio: '16:9',
    presentationStyle: 'guided',
    flowStudio: true,
    targetDuration: 180,
    trimSilence: false,
    coverTitle: '自动口播测试',
    coverSubtitle: '',
    segments,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeValidClip(
  seg: ExplainerSegment,
  segIndex: number,
  shotId: string,
  overrides?: Partial<FlowShotClip>,
): FlowShotClip {
  const planned = planSegmentFlowShots(seg, segIndex).find((s) => s.shotId === shotId);
  if (!planned) throw new Error(`shot ${shotId} not found in test fixture`);
  return {
    shotId: planned.shotId,
    shotIndex: planned.shotIndex,
    beatStart: planned.beatStart,
    beatEnd: planned.beatEnd,
    asset: flowShotAssetName(seg.id, planned.shotId),
    durationSec: planned.targetDurationSec,
    width: 1920,
    height: 1080,
    voiceFingerprint: flowVoiceFingerprint(seg),
    outdated: false,
    alignment: {
      status: 'aligned',
      sourceDurationSec: planned.targetDurationSec,
      targetDurationSec: planned.targetDurationSec,
      ratio: 1,
      speedFactor: 1,
      matchedCues: planned.cues.length,
      totalCues: planned.cues.length,
      offsetSec: 0.01,
    },
    importedAt: '2026-01-01T00:05:00.000Z',
    ...overrides,
  };
}

describe('Flow 自动规划模块 (planAutoShots)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function longProject() {
    const segments = Array.from({ length: 28 }, (_, index) => {
      const first = index === 0, last = index === 27;
      const host = index < 7 || last;
      const id = 'segment' + index;
      const text = first ? '自动口播能让演示更清楚吗？一起看两组对照。'
        : last ? '对照中自动口播保留了全部操作。请试试你的画面。'
        : host ? `第${index}步，我们把同一句讲解放到演示前后，比较效果。`
        : `演示第${index}步，拖动讲解起点，让光标点击和这句话的最后几个字对齐。`;
      const pause = last ? 1200 : 300;
      return makeVoicedSegment({
        id,
        role: first ? 'hook' : last ? 'cta' : host ? 'value' : 'demo',
        flowLayout: first || last ? 'presenter' : !host ? 'demo' : index % 2 ? 'pip' : 'split',
        ...(first || last ? {} : { brollAsset: `seg_${id}_broll.mp4` }),
        beats: [{ text, tone: first ? 'question' : last ? 'closing' : 'explain', pauseAfterMs: pause, speechSec: (host ? 5 : 7) - pause / 1000 }],
      });
    });
    return makeProject(segments, { longForm: true });
  }

  test('长片实测恰好 180 秒和 40 秒达标，首镜锁定本人照片，演示免拍，旧缓存不混用', () => {
    const project = longProject();
    const shots = planAutoShots(project);
    expect(shots).toHaveLength(8);
    expect(shots[0].prompt).toMatch(/本人照片作为第一帧.*点明本期主题/);
    expect(shots.at(-1)?.prompt).toContain('最后自然停住');
    expect(shots[0].key).not.toEqual(planAutoShots({ ...project, longForm: undefined })[0].key);
    project.segments[8].recordingDurationSec! -= .001;
    expect(() => planAutoShots(project)).toThrow(/180/);
  });

  test('原生回填的 119 帧和 121 帧合计 10 秒，恰好 40 秒不按毫秒误扣，少一帧仍拒绝', () => {
    const project = longProject();
    project.delivery = { sourceKey: 'native', revision: 'one', durationSec: 180, importedAt: project.createdAt };
    for (const [index, frames] of [[1, 119], [2, 121]]) {
      const seg = project.segments[index];
      seg.recordingDurationSec = frames / 24;
      seg.flowClips = [makeValidClip(seg, index, 's1', { durationSec: frames / 24 })];
    }
    expect(planAutoShots(project).filter(shot => shot.ready)).toHaveLength(2);
    project.segments[2].flowClips![0].durationSec -= 1 / 24;
    expect(() => planAutoShots(project)).toThrow(/40/);
  });

  test('原声分屏和画中画按原片替换配音时长，原片有长有短时按实际合计验收', () => {
    const project = longProject();
    project.flowNativeVoice = true;
    for (const [index, frames] of [[1, 119], [2, 121]]) {
      const seg = project.segments[index];
      seg.flowClips = [makeValidClip(seg, index, 's1', { durationSec: frames / 24 })];
    }
    expect(planAutoShots(project).filter(shot => shot.ready)).toHaveLength(2);
    project.segments[2].flowClips![0].durationSec -= 1 / 24;
    expect(() => planAutoShots(project)).toThrow(/180.*40/);
  });

  test('不能按 8 秒名义片长或演示全屏计算出镜，双轨自动版式也不承诺可见', () => {
    const project = longProject();
    const seg = project.segments[1];
    seg.flowClips = [makeValidClip(seg, 1, 's1', { durationSec: 4.999 })];
    expect(() => planAutoShots(project)).toThrow(/40/);
    seg.flowClips[0].outdated = true;
    expect(planAutoShots(project)[1].ready).toBe(false);
    seg.flowLayout = 'auto';
    expect(() => planAutoShots(project)).toThrow(/40/);
    seg.flowLayout = 'demo';
    expect(() => planAutoShots(project)).toThrow(/40/);
  });

  test('长片不能靠估算代替实测，也不接受负时间、重叠或超出配音文件的分句', () => {
    const project = longProject();
    const demo = project.segments[8];
    delete demo.recordingDurationSec;
    expect(() => planAutoShots(project)).toThrow(/实测/);
    demo.recordingDurationSec = 7;
    const cue = demo.speechCues![0];
    cue.startSec = -1;
    expect(() => planAutoShots(project)).toThrow(/时间轴/);
    cue.startSec = 0;
    cue.endSec = 7.05;
    expect(() => planAutoShots(project)).toThrow(/时间轴/);
    cue.endSec = 6;
    demo.speechCues!.push({ ...cue, startSec: 5.95, endSec: 6.9 });
    demo.speechBeats!.push({ ...demo.speechBeats![0] });
    demo.narration += demo.narration;
    expect(() => planAutoShots(project)).toThrow(/时间轴/);
  });

  test('点题、互动和片尾邀请的表演指令跟随原台词，片尾问号不会误触发猜题', () => {
    const segments = [
      makeVoicedSegment({ id: 'hook', role: 'hook', beats: [
        { text: '这次比较两张显卡的速度。', tone: 'explain', pauseAfterMs: 400, speechSec: 3 },
      ] }),
      makeVoicedSegment({ id: 'vote', role: 'value', beats: [
        { text: '你猜哪边更快？', tone: 'question', pauseAfterMs: 1200, speechSec: 2 },
      ] }),
      makeVoicedSegment({ id: 'cta', role: 'cta', beats: [
        { text: '想试试自己的显卡吗？', tone: 'closing', pauseAfterMs: 1400, speechSec: 3 },
      ] }),
    ];
    const shots = planAutoShots(makeProject(segments));
    expect(shots[0].prompt).toContain('交代本期主题');
    expect(shots[1].prompt).toContain('给观众思考的时间');
    expect(shots[2].prompt).toContain('最后自然停住');
    expect(shots[2].prompt).not.toContain('挑眉提问');
    shots.forEach((s, i) => expect(s.prompt).toContain(segments[i].narration));
  });

  test('正常多段规划：拆镜、fileName 保留原始段序号、durationSec 与 key 格式正确', () => {
    const hook = makeVoicedSegment({
      id: 'hook',
      role: 'hook',
      label: '开场对比',
      flowLayout: 'presenter',
      beats: [
        { text: '先看左边这条对比结果。', tone: 'explain', pauseAfterMs: 400, speechSec: 2.6 },
        { text: '再看右边输出速度变化。', tone: 'emphasis', pauseAfterMs: 500, speechSec: 2.8 },
        { text: '你发现差距出在哪里吗？', tone: 'question', pauseAfterMs: 1000, speechSec: 2.6 },
      ],
    });
    const demoExempt = makeVoicedSegment({
      id: 'demo_screen',
      role: 'demo',
      label: '全屏录屏',
      visualType: 'screen_walkthrough',
      flowLayout: 'demo',
      brollAsset: 'seg_demo_screen_broll.mp4',
      brollKind: 'video',
      beats: [{ text: '这里直接点击运行即可完成全流程导出。', tone: 'action', pauseAfterMs: 800, speechSec: 3.5 }],
    });
    const cta = makeVoicedSegment({
      id: 'cta',
      role: 'cta',
      label: '收尾互动',
      flowLayout: 'right',
      beats: [{ text: '你更常用哪套工作流？评论区告诉我。', tone: 'closing', pauseAfterMs: 900, speechSec: 3.4 }],
    });

    const project = makeProject([hook, demoExempt, cta]);
    const shots = planAutoShots(project);

    expect(shots).toHaveLength(3);
    expect(shots.map((s) => ({ segId: s.segId, shotId: s.shotId, fileName: s.fileName, ready: s.ready }))).toEqual([
      { segId: 'hook', shotId: 's1', fileName: '01_hook_s1.mp4', ready: false },
      { segId: 'hook', shotId: 's2', fileName: '01_hook_s2.mp4', ready: false },
      { segId: 'cta', shotId: 's1', fileName: '03_cta_s1.mp4', ready: false },
    ]);

    expect(shots[0].durationSec).toBe(6.3);
    expect(shots[1].durationSec).toBe(3.6);
    expect(shots[2].durationSec).toBe(4.3);
    for (const shot of shots) {
      expect(shot.key).toMatch(/^[0-9a-f]{20}$/);
    }
    expect(new Set(shots.map((s) => s.key)).size).toBe(3);
  });

  test('全部段落均为有效演示豁免段时返回空数组', () => {
    const demoPng = makeVoicedSegment({
      id: 'd1',
      role: 'demo',
      label: '截图演示',
      visualType: 'screen_walkthrough',
      flowLayout: 'demo',
      brollAsset: 'seg_d1_broll.png',
      brollKind: 'image',
      beats: [{ text: '看这张架构图。', tone: 'explain', pauseAfterMs: 500, speechSec: 2.0 }],
    });
    const demoMp4 = makeVoicedSegment({
      id: 'd2',
      role: 'demo',
      label: '录屏演示',
      visualType: 'screen_walkthrough',
      flowLayout: 'demo',
      brollAsset: 'seg_d2_broll.mp4',
      brollKind: 'video',
      // 演示豁免段不生成 Flow 视频，单句超过 7.5s 也不阻塞规划
      beats: [{ text: '这段是完整录屏演示不需要人物镜头。', tone: 'action', pauseAfterMs: 1000, speechSec: 8.2 }],
    });
    expect(planAutoShots(makeProject([demoPng, demoMp4]))).toEqual([]);
  });

  test('演示豁免规则：仅跳过 flowLayout=demo 且有合法 broll 的段落，无 broll 或非法 broll 不跳过', () => {
    const demoNoBroll = makeVoicedSegment({
      id: 'demo_empty',
      role: 'demo',
      label: '无素材演示',
      visualType: 'screen_walkthrough',
      flowLayout: 'demo',
      beats: [{ text: '点击这里启动任务。', tone: 'action', pauseAfterMs: 600, speechSec: 2.2 }],
    });
    const demoBadBroll = makeVoicedSegment({
      id: 'demo_bad',
      role: 'demo',
      label: '非法素材名演示',
      visualType: 'screen_walkthrough',
      flowLayout: 'demo',
      brollAsset: '../seg_demo_bad_broll.png',
      beats: [{ text: '核对一下控制台输出。', tone: 'reaction', pauseAfterMs: 500, speechSec: 2.3 }],
    });
    const demoOtherSegBroll = makeVoicedSegment({
      id: 'demo_wrong_id',
      role: 'demo',
      label: '错段素材演示',
      visualType: 'screen_walkthrough',
      flowLayout: 'demo',
      brollAsset: 'seg_other_broll.mp4',
      beats: [{ text: '查看任务状态变化。', tone: 'explain', pauseAfterMs: 400, speechSec: 2.0 }],
    });
    const leftWithBroll = makeVoicedSegment({
      id: 'left_broll',
      role: 'demo',
      label: '左侧演示卡',
      visualType: 'screen_walkthrough',
      flowLayout: 'left',
      brollAsset: 'seg_left_broll_broll.png',
      brollKind: 'image',
      beats: [{ text: '左边卡片展示了对比数据。', tone: 'explain', pauseAfterMs: 400, speechSec: 2.6 }],
    });

    const shots = planAutoShots(makeProject([demoNoBroll, demoBadBroll, demoOtherSegBroll, leftWithBroll]));
    expect(shots.map((s) => s.segId)).toEqual(['demo_empty', 'demo_bad', 'demo_wrong_id', 'left_broll']);
    expect(shots[0].prompt).toContain('自然引导观众关注演示内容');
    expect(shots[0].prompt).toContain('简短过渡即可，眼神与手势自然把注意力引向演示画面');

    // 验证完全委托给 flow-studio.ts 的 isFlowSegmentDemoExempt，便于外部扩展豁免规则（如内容信息卡）自动生效
    const spy = jest.spyOn(flowStudio, 'isFlowSegmentDemoExempt').mockImplementation((seg) => seg.id === 'demo_empty');
    const delegated = planAutoShots(makeProject([demoNoBroll, leftWithBroll]));
    expect(spy).toHaveBeenCalledTimes(2);
    expect(delegated.map((s) => s.segId)).toEqual(['left_broll']);
  });

  test('项目与克隆配音校验：空段落、空台词、未配音、过期配音、非 WAV、缺 speechCues 均报错且不泄漏台词', () => {
    expect(() => planAutoShots(makeProject([]))).toThrow(/没有可规划的口播段落/);
    expect(() => planAutoShots(null as unknown as ExplainerProject)).toThrow(/没有可规划的口播段落/);

    const secretText = '这是一句绝不能出现在报错里的私密台词内容。';

    // 空台词段落（含无标题兜底格式）
    const emptyNarration = makeVoicedSegment({
      id: 'blank',
      label: '',
      narration: '   ',
      beats: [{ text: '   ', tone: 'explain', pauseAfterMs: 0, speechSec: 1.0 }],
    });
    expect(() => planAutoShots(makeProject([emptyNarration]))).toThrow(/第 1 段（blank）：口播台词为空/);

    // 未配音
    const unvoiced = makeVoicedSegment({
      id: 'hook',
      label: '开场',
      beats: [{ text: secretText, tone: 'explain', pauseAfterMs: 300, speechSec: 3.0 }],
      recordingAsset: undefined,
      voiceProvider: undefined,
    });
    let errMsg = '';
    try {
      planAutoShots(makeProject([unvoiced]));
    } catch (err) {
      errMsg = (err as Error).message;
    }
    expect(errMsg).toMatch(/第 1 段「开场」（hook）/);
    expect(errMsg).toMatch(/分句克隆配音/);
    expect(errMsg).not.toContain(secretText);

    // 过期配音
    const outdatedVoice = makeVoicedSegment({
      id: 'value',
      label: '核心观点',
      beats: [{ text: secretText, tone: 'explain', pauseAfterMs: 300, speechSec: 3.0 }],
      recordingOutdated: true,
    });
    expect(() => planAutoShots(makeProject([outdatedVoice]))).toThrow(/第 1 段「核心观点」（value）.*重新合成克隆配音/);

    // 录屏/视频配音而非分句克隆 WAV
    const videoRecording = makeVoicedSegment({
      id: 'rec_mp4',
      label: '视频录制',
      beats: [{ text: secretText, tone: 'explain', pauseAfterMs: 300, speechSec: 3.0 }],
      recordingAsset: 'seg_rec_mp4_rec.mp4',
      recordingHasVideo: true,
    });
    expect(() => planAutoShots(makeProject([videoRecording]))).toThrow(/第 1 段「视频录制」（rec_mp4）.*分句克隆配音/);

    // 缺少 speechCues 或与 speechBeats 不匹配
    const missingCues = makeVoicedSegment({
      id: 'no_cues',
      label: '缺时间轴',
      beats: [{ text: secretText, tone: 'explain', pauseAfterMs: 300, speechSec: 3.0 }],
      speechCues: undefined,
    });
    expect(() => planAutoShots(makeProject([missingCues]))).toThrow(/第 1 段「缺时间轴」（no_cues）.*speechCues/);

    const mismatchedBeats = makeVoicedSegment({
      id: 'mismatch',
      label: '分句不一致',
      beats: [{ text: secretText, tone: 'explain', pauseAfterMs: 300, speechSec: 3.0 }],
      narration: '改过之后的台词文本。',
    });
    expect(() => planAutoShots(makeProject([mismatchedBeats]))).toThrow(/第 1 段「分句不一致」（mismatch）.*speechCues/);

    // 即使是 demo-exempt 段，未配音或配音过期仍必须报错
    const unvoicedDemo = makeVoicedSegment({
      id: 'demo_unvoiced',
      label: '未配音演示',
      flowLayout: 'demo',
      brollAsset: 'seg_demo_unvoiced_broll.mp4',
      recordingAsset: undefined,
      beats: [{ text: secretText, tone: 'action', pauseAfterMs: 500, speechSec: 2.0 }],
    });
    expect(() => planAutoShots(makeProject([unvoicedDemo]))).toThrow(/第 1 段「未配音演示」（demo_unvoiced）.*分句克隆配音/);

    // 空白分句独占一镜时给出明确报错
    const blankBeatSeg = makeVoicedSegment({
      id: 'blank_beat',
      label: '空白分句',
      beats: [
        { text: '   ', tone: 'explain', pauseAfterMs: 0, speechSec: 5.0 },
        { text: '第二句正常台词。', tone: 'explain', pauseAfterMs: 300, speechSec: 3.5 },
      ],
    });
    expect(() => planAutoShots(makeProject([blankBeatSeg]))).toThrow(/第 1 段「空白分句」（blank_beat） 镜头 s1：台词为空/);
  });

  test('过长单句报错：超过 7.5 秒、超过 38 字或同时超限时抛错，且临界值 7.5s / 38 字通过', () => {
    const exact38Chars = '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四五六七八';
    expect(exact38Chars.length).toBe(FLOW_SHOT_MAX_CHARS);

    // 临界值 7.5s 且 38 字 -> 正常通过
    const boundarySeg = makeVoicedSegment({
      id: 'boundary',
      label: '边界段',
      beats: [{ text: exact38Chars, tone: 'explain', pauseAfterMs: 500, speechSec: 7.0 }],
    });
    const boundaryShots = planAutoShots(makeProject([boundarySeg]));
    expect(boundaryShots).toHaveLength(1);
    expect(boundaryShots[0].durationSec).toBe(FLOW_SHOT_MAX_SEC);

    // 超时 (> 7.5s) 但字数合法
    const secretSlow = '这一句虽然字数不多但是说得特别慢。';
    const slowSeg = makeVoicedSegment({
      id: 'slow',
      label: '超时段',
      beats: [
        { text: '第一句正常。', tone: 'explain', pauseAfterMs: 400, speechSec: 2.0 },
        { text: secretSlow, tone: 'explain', pauseAfterMs: 1100, speechSec: 7.0 }, // 8.1s > 7.5s
      ],
    });
    let slowErr = '';
    try {
      planAutoShots(makeProject([slowSeg]));
    } catch (err) {
      slowErr = (err as Error).message;
    }
    expect(slowErr).toMatch(/第 1 段「超时段」（slow） 镜头 s2 过长/);
    expect(slowErr).toMatch(/8\.1 秒超过单镜上限 7\.5 秒/);
    expect(slowErr).toMatch(/拆分为更短的句子/);
    expect(slowErr).not.toContain(secretSlow);

    // 超字数 (> 38 字，去空白计字) 但时长合法
    const over38Chars = `${exact38Chars}九`;
    expect(over38Chars.length).toBe(39);
    const verboseSeg = makeVoicedSegment({
      id: 'verbose',
      label: '超字段',
      beats: [{ text: `  ${over38Chars.slice(0, 20)}   ${over38Chars.slice(20)} `, tone: 'explain', pauseAfterMs: 200, speechSec: 6.5 }],
    });
    let verboseErr = '';
    try {
      planAutoShots(makeProject([verboseSeg]));
    } catch (err) {
      verboseErr = (err as Error).message;
    }
    expect(verboseErr).toMatch(/第 1 段「超字段」（verbose） 镜头 s1 过长/);
    expect(verboseErr).toMatch(/39 字超过单镜上限 38 字/);
    expect(verboseErr).not.toContain(exact38Chars);

    // 同时超时与超字数
    const bothSeg = makeVoicedSegment({
      id: 'both',
      label: '双超段',
      beats: [{ text: `${exact38Chars}九十`, tone: 'explain', pauseAfterMs: 1000, speechSec: 7.2 }],
    });
    expect(() => planAutoShots(makeProject([bothSeg]))).toThrow(/8\.2 秒超过单镜上限 7\.5 秒，单句字数 40 字超过单镜上限 38 字/);
  });

  test('20 位小写 hex key 稳定性：导入/删除/过期/元信息变更不影响 key，改项目/镜头/配音/提示词必变 key', () => {
    const seg = makeVoicedSegment({
      id: 'hook',
      label: '开场',
      flowLayout: 'left',
      beats: [
        { text: '先看左边这条对比。', tone: 'action', pauseAfterMs: 400, speechSec: 2.2 },
        { text: '结果很直观吧？', tone: 'reaction', pauseAfterMs: 600, speechSec: 1.8 },
      ],
    });
    const baseProject = makeProject([seg]);
    const baseShot = planAutoShots(baseProject)[0];
    expect(baseShot.key).toMatch(/^[0-9a-f]{20}$/);

    // 1. 导入镜头、设为过期、删除镜头、更新 previewAsset / updatedAt / lastPackExportedAt -> key 100% 不变
    const validClip = makeValidClip(seg, 0, 's1');
    const afterImport = makeProject([{ ...seg, flowClips: [validClip] }], {
      updatedAt: '2026-02-01T10:00:00.000Z',
    });
    const afterExport = makeProject([{ ...seg, flowClips: [validClip] }], {
      previewAsset: 'flow_studio.mp4',
      lastPackExportedAt: '2026-02-01T10:05:00.000Z',
      updatedAt: '2026-02-01T10:05:00.000Z',
    });
    const afterOutdatedClip = makeProject([{ ...seg, flowClips: [{ ...validClip, outdated: true, importedAt: '2026-03-01T00:00:00.000Z' }] }], {
      updatedAt: '2026-03-01T00:00:00.000Z',
    });
    const afterDelete = makeProject([{ ...seg, flowClips: undefined }], {
      previewAsset: undefined,
      updatedAt: '2026-03-02T00:00:00.000Z',
    });

    expect(planAutoShots(afterImport)[0].key).toBe(baseShot.key);
    expect(planAutoShots(afterExport)[0].key).toBe(baseShot.key);
    expect(planAutoShots(afterOutdatedClip)[0].key).toBe(baseShot.key);
    expect(planAutoShots(afterDelete)[0].key).toBe(baseShot.key);

    // 2. 修改项目 ID -> key 必变
    expect(planAutoShots(makeProject([seg], { id: 'proj-flow-auto-2' }))[0].key).not.toBe(baseShot.key);

    // 3. 修改段落 ID（或段序号影响 fileName）-> key 必变
    const renamedSeg = makeVoicedSegment({
      id: 'hook_v2',
      label: '开场',
      flowLayout: 'left',
      beats: [
        { text: '先看左边这条对比。', tone: 'action', pauseAfterMs: 400, speechSec: 2.2 },
        { text: '结果很直观吧？', tone: 'reaction', pauseAfterMs: 600, speechSec: 1.8 },
      ],
    });
    expect(planAutoShots(makeProject([renamedSeg]))[0].key).not.toBe(baseShot.key);

    const movedSegProject = makeProject([
      makeVoicedSegment({
        id: 'intro_demo',
        flowLayout: 'demo',
        brollAsset: 'seg_intro_demo_broll.png',
        beats: [{ text: '过场。', tone: 'explain', pauseAfterMs: 200, speechSec: 1.0 }],
      }),
      seg,
    ]);
    expect(planAutoShots(movedSegProject)[0].key).not.toBe(baseShot.key);

    // 4. 修改配音属性（provider / modelKey / speedRatio / duration / cues）-> key 必变
    expect(planAutoShots(makeProject([{ ...seg, voiceProvider: 'local' }]))[0].key).not.toBe(baseShot.key);
    expect(planAutoShots(makeProject([{ ...seg, voiceModelKey: 'volc:seed-icl-2.0:spk-2' }]))[0].key).not.toBe(baseShot.key);
    expect(planAutoShots(makeProject([{ ...seg, voiceSpeedRatio: 1.1 }]))[0].key).not.toBe(baseShot.key);
    expect(planAutoShots(makeProject([{ ...seg, recordingDurationSec: (seg.recordingDurationSec ?? 5) + 0.2 }]))[0].key).not.toBe(
      baseShot.key,
    );

    // 5. 修改提示词相关项（flowLayout / aspectRatio / tone / 语速实测时长）-> key 必变
    expect(planAutoShots(makeProject([{ ...seg, flowLayout: 'right' }]))[0].key).not.toBe(baseShot.key);
    expect(planAutoShots(makeProject([seg], { aspectRatio: '9:16' }))[0].key).not.toBe(baseShot.key);

    const toneChangedSeg = makeVoicedSegment({
      id: 'hook',
      label: '开场',
      flowLayout: 'left',
      beats: [
        { text: '先看左边这条对比。', tone: 'emphasis', pauseAfterMs: 400, speechSec: 2.2 },
        { text: '结果很直观吧？', tone: 'reaction', pauseAfterMs: 600, speechSec: 1.8 },
      ],
    });
    expect(planAutoShots(makeProject([toneChangedSeg]))[0].key).not.toBe(baseShot.key);

    const fasterSeg = makeVoicedSegment({
      id: 'hook',
      label: '开场',
      flowLayout: 'left',
      beats: [
        { text: '先看左边这条对比。', tone: 'action', pauseAfterMs: 400, speechSec: 1.4 },
        { text: '结果很直观吧？', tone: 'reaction', pauseAfterMs: 600, speechSec: 1.2 },
      ],
    });
    expect(planAutoShots(makeProject([fasterSeg]))[0].key).not.toBe(baseShot.key);
  });

  test('中文提示词内容：构图留白、六种语气手势、侧边指向、停顿提示、精确台词与三档语速提示', () => {
    // left 布局 + action / reaction + 多句停顿 + 默认 aspectRatio 16:9
    const leftActionSeg = makeVoicedSegment({
      id: 's_left',
      label: '左卡实操',
      flowLayout: 'left',
      beats: [
        { text: '先点击这里运行。', tone: 'action', pauseAfterMs: 800, speechSec: 2.0 },
        { text: '马上就能看到结果变化。', tone: 'reaction', pauseAfterMs: 500, speechSec: 2.4 },
      ],
    });
    // left 布局但无 action/reaction -> 补充指向左侧演示区动作
    const leftExplainSeg = makeVoicedSegment({
      id: 's_left_exp',
      label: '左卡讲解',
      flowLayout: 'left',
      beats: [{ text: '这段重点讲清底层原理。', tone: 'explain', pauseAfterMs: 1200, speechSec: 2.5 }],
    });
    // right 布局 + reaction / emphasis + 补充右侧演示区动作
    const rightExplainSeg = makeVoicedSegment({
      id: 's_right_exp',
      label: '右卡强调',
      flowLayout: 'right',
      beats: [
        { text: '记住这个关键指标。', tone: 'emphasis', pauseAfterMs: 40, speechSec: 2.5 }, // < 50ms -> 0.1s 停顿
      ],
    });
    // right 布局 + action / reaction
    const rightActionSeg = makeVoicedSegment({
      id: 's_right_act',
      label: '右卡操作',
      flowLayout: 'right',
      beats: [
        { text: '点右边这个导出按钮。', tone: 'action', pauseAfterMs: 0, speechSec: 2.4 },
        { text: '你看渲染立刻完成。', tone: 'reaction', pauseAfterMs: 0, speechSec: 2.0 },
      ],
    });
    // auto 留出可以独立裁切的居中主持人，演示位置由合成器按内容决定。
    const autoEvenDemo = makeVoicedSegment({
      id: 's_auto_even',
      visualType: 'screen_walkthrough',
      flowLayout: 'auto',
      beats: [
        { text: '直接看操作界面。', tone: 'action', pauseAfterMs: 0, speechSec: 1.5 }, // 8/1.5 = 5.3 -> 稍快紧凑
      ],
    });
    const autoOddDemo = makeVoicedSegment({
      id: 's_auto_odd',
      visualType: 'talking_full',
      brollAsset: 'seg_s_auto_odd_broll.png',
      flowLayout: undefined,
      beats: [
        { text: '我们慢慢拆解一下。', tone: 'reaction', pauseAfterMs: 0, speechSec: 3.5 }, // 9/3.5 = 2.6 -> 偏慢从容
      ],
    });
    const autoCenter = makeVoicedSegment({
      id: 's_auto_center',
      visualType: 'talking_full',
      flowLayout: 'auto',
      beats: [
        { text: '你觉得这个方案怎么样？', tone: 'explain', pauseAfterMs: 600, speechSec: 2.2 }, // 问号强制 question
        { text: '还有更好思路吗？', tone: 'question', pauseAfterMs: 0, speechSec: 1.6 }, // 同 tone 去重
        { text: '欢迎留言交流。', tone: 'closing', pauseAfterMs: 0, speechSec: 1.6 },
      ],
    });
    // 退化 cue (endSec === startSec) 时回退 durationSec 计算语速
    const zeroCueSeg = makeVoicedSegment({
      id: 's_zero_cue',
      flowLayout: 'presenter',
      beats: [{ text: '这是一句测试回退语速的短台词。', tone: 'explain', pauseAfterMs: 0, speechSec: 3.2 }],
      speechCues: [{ text: '这是一句测试回退语速的短台词。', tone: 'explain', startSec: 0, endSec: 0 }],
      recordingDurationSec: 3.5,
    });

    const project = makeProject(
      [
        leftActionSeg,
        leftExplainSeg,
        rightExplainSeg,
        rightActionSeg,
        autoEvenDemo,
        autoOddDemo,
        autoCenter,
        zeroCueSeg,
      ],
      { aspectRatio: undefined },
    );

    const shots = planAutoShots(project);
    expect(shots).toHaveLength(8);

    // 0: left + action + reaction + 多句停顿 + 平稳语速 (19 chars / 4.4s ≈ 4.3)
    expect(shots[0].prompt).toContain('16:9，沿用参考图人物、服装与灯光，安静的科技工作室，背景轻微虚化，固定机位');
    expect(shots[0].prompt).toContain('人物略偏画面右侧构图（为左侧演示卡片留出空间）');
    expect(shots[0].prompt).toContain('自然抬手或转头示意画面左侧演示区');
    expect(shots[0].prompt).toContain('先看向画面左侧演示区的变化');
    expect(shots[0].prompt).toContain('停顿提示：第1句后停顿约 0.8 秒，第2句后停顿约 0.5 秒');
    expect(shots[0].prompt).toContain('用自然普通话完整清晰地说：“先点击这里运行。马上就能看到结果变化。”');
    expect(shots[0].prompt.match(/先点击这里运行。/g)).toHaveLength(1);
    const adjusted = { ...leftActionSeg, speechBeats: leftActionSeg.speechBeats!.map(b => ({ ...b, pauseAfterMs: 1800 })) };
    expect(planAutoShots(makeProject([adjusted]))[0].prompt).toContain('第1句后停顿约 0.8 秒');
    expect(shots[0].prompt).toContain('目标时长约 5.7 秒，共 19 字，语速平稳自然');
    expect(shots[0].prompt).toContain('请贴合配音语速与停顿节奏');
    expect(shots[0].prompt).toContain('禁止配乐、字幕或任何画面文字');

    // 1: left + explain -> 补充左侧示意 + 单句句末停顿
    expect(shots[1].prompt).toContain('讲到重点时自然抬手或转头示意画面左侧演示区');
    expect(shots[1].prompt).toContain('句末自然停顿约 1.2 秒');

    // 2: right + emphasis -> 补充右侧示意 + 微小停顿下限 0.1 秒
    expect(shots[2].prompt).toContain('人物略偏画面左侧构图（为右侧演示卡片留出空间）');
    expect(shots[2].prompt).toContain('在关键字上放慢，用一次小幅手势强调');
    expect(shots[2].prompt).toContain('讲到重点时自然抬手或转头示意画面右侧演示区');
    expect(shots[2].prompt).toContain('句末自然停顿约 0.1 秒');

    // 3: right + action + reaction -> 已有右侧演示区动作，不重复追加
    expect(shots[3].prompt).toContain('自然抬手或转头示意画面右侧演示区');
    expect(shots[3].prompt).toContain('先看向画面右侧演示区的变化');
    expect(shots[3].prompt).not.toContain('讲到重点时自然抬手或转头示意画面右侧演示区');

    // 4: auto + 实操 -> 居中 + 稍快紧凑语速
    expect(shots[4].prompt).toContain('人物居中');
    expect(shots[4].prompt).toContain('自然抬手并转头看向演示方向');
    expect(shots[4].prompt).toContain('语速稍快紧凑');

    // 5: auto + broll -> 居中 + 偏慢从容语速
    expect(shots[5].prompt).toContain('人物居中');
    expect(shots[5].prompt).toContain('先看向演示画面变化');
    expect(shots[5].prompt).toContain('语速偏慢从容');

    // 6: auto talking_full 无 broll -> 居中 + 问号触发 question 且相同语气去重 + closing
    expect(shots[6].prompt).toContain('正面半身中景，人物居中');
    expect(shots[6].prompt.match(/挑眉提问/g)).toHaveLength(1);
    expect(shots[6].prompt).toContain('直视镜头，轻轻点头');

    // 7: 退化 cue 回退到 durationSec (15 / 3.5 ≈ 4.3 字/秒)
    expect(shots[7].prompt).toContain('目标时长约 3.5 秒，共 15 字，语速平稳自然（约每秒 4.3 字）');
  });

  test('分屏和角落画中画各自拍单人居中镜头，只有全屏演示豁免人物', () => {
    const seg = makeVoicedSegment({
      id: 'walk', brollAsset: 'seg_walk_broll.mp4',
      beats: [{ text: '看刚才的变化。', tone: 'reaction', pauseAfterMs: 300, speechSec: 2 }],
    });
    const shots = planAutoShots(makeProject([
      { ...seg, flowLayout: 'split' },
      { ...seg, id: 'watch', brollAsset: 'seg_watch_broll.mp4', recordingAsset: 'seg_watch_rec.wav', flowLayout: 'pip' },
      { ...seg, id: 'read', brollAsset: 'seg_read_broll.mp4', recordingAsset: 'seg_read_rec.wav', flowLayout: 'demo' },
    ]));
    expect(shots).toHaveLength(2);
    const [split, pip] = shots;
    expect(split.prompt).toContain('人物居中，双肩完整入画');
    expect(split.prompt).toContain('画面右侧演示区');
    expect(pip.prompt).toContain('头肩近景，面部居中');
  });

  test('ready 判定边界与 buildVerifiedFlowExportClips 严格一致', () => {
    const baseSeg = makeVoicedSegment({
      id: 'hook',
      label: '两镜段落',
      flowLayout: 'presenter',
      beats: [
        { text: '第一句开场白。', tone: 'explain', pauseAfterMs: 1200, speechSec: 3.5 }, // 4.7s
        { text: '第二句接着讲。', tone: 'explain', pauseAfterMs: 1000, speechSec: 3.2 }, // 4.2s -> 拆为 s1, s2
      ],
    });

    const cases: Array<{ name: string; clips: FlowShotClip[] | undefined; expectedReady: [boolean, boolean] }> = [
      {
        name: '无任何已导入镜头',
        clips: undefined,
        expectedReady: [false, false],
      },
      {
        name: 's1 aligned 且 s2 warning（均有效）',
        clips: [
          makeValidClip(baseSeg, 0, 's1'),
          makeValidClip(baseSeg, 0, 's2', {
            alignment: {
              status: 'warning',
              sourceDurationSec: 4.9,
              targetDurationSec: 4.2,
              ratio: 1.17,
              speedFactor: 1.17,
              matchedCues: 1,
              totalCues: 1,
              message: '略偏慢，已温和对齐',
            },
          }),
        ],
        expectedReady: [true, true],
      },
      {
        name: 's1 outdated=true，s2 正常',
        clips: [makeValidClip(baseSeg, 0, 's1', { outdated: true }), makeValidClip(baseSeg, 0, 's2')],
        expectedReady: [false, true],
      },
      {
        name: 's1 voiceFingerprint 不匹配',
        clips: [makeValidClip(baseSeg, 0, 's1', { voiceFingerprint: '0'.repeat(64) }), makeValidClip(baseSeg, 0, 's2')],
        expectedReady: [false, true],
      },
      {
        name: 's1 beatStart 不匹配，s2 beatEnd 不匹配',
        clips: [
          makeValidClip(baseSeg, 0, 's1', { beatStart: 1 }),
          makeValidClip(baseSeg, 0, 's2', { beatEnd: 0 }),
        ],
        expectedReady: [false, false],
      },
      {
        name: 's1 asset 文件名不对',
        clips: [
          makeValidClip(baseSeg, 0, 's1', { asset: 'seg_hook_flow_s2.mp4' }),
          makeValidClip(baseSeg, 0, 's2'),
        ],
        expectedReady: [false, true],
      },
    ];

    for (const tc of cases) {
      const seg: ExplainerSegment = { ...baseSeg, flowClips: tc.clips };
      const shots = planAutoShots(makeProject([seg]));
      expect(shots.map((s) => s.ready)).toEqual(tc.expectedReady);

      // 与 flow-studio.ts 的 buildVerifiedFlowExportClips 严格一致
      const verifiedIds = new Set(buildVerifiedFlowExportClips(seg, 0).map((c) => c.shotId));
      for (const shot of shots) {
        expect(shot.ready).toBe(verifiedIds.has(shot.shotId));
      }
    }
  });
});
