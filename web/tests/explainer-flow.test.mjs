import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FLOW_LAYOUT_KEYS,
  FLOW_LAYOUT_LABELS,
  FLOW_SHOT_MAX_BYTES,
  FLOW_SHOT_MAX_CHARS,
  FLOW_SHOT_MAX_SEC,
  FLOW_STUDIO_URL,
  flowLayoutHint,
  flowPresenterMarkers,
  longFormTiming,
  flowShotFileIssue,
  flowShots,
  formatFlowBatchPrompts,
  matchFlowShotFiles,
  matchesNarration,
  planFlowStudioShots,
  summarizeFlowStudio,
} from '../src/explainer-flow.ts';

test('新旧版式独立可选，双轨导入切换分屏、画中画和全屏不改变素材', () => {
  assert.deepEqual(FLOW_LAYOUT_KEYS, ['auto', 'presenter', 'split', 'pip', 'demo', 'left', 'right']);
  assert.equal(FLOW_LAYOUT_LABELS.split, '左右分屏');
  assert.equal(FLOW_LAYOUT_LABELS.pip, '角落画中画');
  const text = 'Watch the clock. The model has not finished generating the answer yet.';
  const beat = { text, tone: 'reaction', pauseAfterMs: 300 };
  const cue = { text, tone: 'reaction', startSec: .3, endSec: 7.8 };
  const clip = { shotId: 's1', beatStart: 0, beatEnd: 0, durationSec: 8, asset: 'seg_hook_flow_s1.mp4' };
  const seg = makeReadyVoiceSegment('hook', [beat], [cue], {
    recordingDurationSec: 8, brollAsset: 'seg_hook_broll.mp4', flowClips: [clip],
    subtitles: [{ startSec: .3, endSec: 7.8, zh: '注意时间，模型还在生成回答。', en: text }],
  });
  for (const flowLayout of FLOW_LAYOUT_KEYS) {
    const mixed = { ...seg, flowLayout };
    const summary = summarizeFlowStudio({ segments: [mixed], previewAsset: 'flow_studio.mp4' });
    assert.equal(summary.filmReady, true);
    assert.equal(summary.exemptShots, flowLayout === 'demo' ? 1 : 0);
    const { shot, clip: original } = summary.shots[0];
    assert.equal(original, clip);
    assert.equal(shot.flowLayout, flowLayout);
    assert.match(shot.prompt, /自然英语/);
    if (flowLayout === 'split') assert.match(shot.prompt, /人物居中.*双肩/);
    if (flowLayout === 'pip') assert.match(shot.prompt, /头肩近景.*面部居中/);
    if (flowLayout === 'pip' || flowLayout === 'split') {
      assert.match(flowLayoutHint({ flowLayout }), /上传演示素材/);
      assert.doesNotMatch(flowLayoutHint(mixed), /上传演示素材/);
      assert.equal(summarizeFlowStudio({ segments: [{ ...mixed, flowClips: [] }] }).canRender, false);
    }
  }
});

test('出镜定位使用剪辑后的段长，跳过全屏演示、失效和无出镜的段落', () => {
  const segment = { id: 'a', label: '开场', flowLayout: 'presenter', recordingDurationSec: 187 / 24, flowClips: [{ durationSec: 8 }] };
  const markers = flowPresenterMarkers([
    segment,
    { ...segment, id: 'b', flowLayout: 'demo', recordingDurationSec: 1 },
    { ...segment, id: 'c', flowClips: [], recordingDurationSec: 1 },
    { ...segment, id: 'd', flowClips: [{ outdated: true }], recordingDurationSec: 2 },
    { ...segment, id: 'e', label: '点评', flowLayout: 'split' },
  ]);
  assert.deepEqual(markers, [
    { id: 'a', label: '开场', layout: 'presenter', startSec: 0, durationSec: 187 / 24 },
    { id: 'e', label: '点评', layout: 'split', startSec: 187 / 24 + 4, durationSec: 187 / 24 },
  ]);
  const auto = [{ ...segment, flowLayout: 'auto' }];
  assert.deepEqual(flowPresenterMarkers(auto), []);
  assert.deepEqual(flowPresenterMarkers(auto, [
    { segId: 'a', mode: 'split', startSec: 0, endSec: 2 },
    { segId: 'a', mode: 'demo', startSec: 2, endSec: 5 },
    { segId: 'a', mode: 'pip', startSec: 5, endSec: 7.8 },
  ]), [
    { id: 'a', label: '开场', layout: 'split', startSec: 0, durationSec: 2 },
    { id: 'a', label: '开场', layout: 'pip', startSec: 5, durationSec: 7.8 - 5 },
  ]);
});

test('镜头分组计入开口前的留白，改词立即隐藏旧成片', () => {
  const beats = ['猜一下？', '看这里。'].map(text => ({ text, tone: 'explain', pauseAfterMs: 500 }));
  const cues = beats.map((b, i) => ({ ...b, startSec: i ? 4.2 : .8, endSec: i ? 7.7 : 3.7 }));
  const seg = makeReadyVoiceSegment('hook', beats, cues, { recordingDurationSec: 8.2 });
  assert.deepEqual(planFlowStudioShots([seg]).map(s => s.durationSec), [4.2, 4]);
  const stale = summarizeFlowStudio({ previewAsset: 'flow_studio.mp4',
    segments: [{ ...seg, narration: '换个问题。', flowLayout: 'demo', brollAsset: 'seg_hook_broll.png' }] });
  assert.equal(stale.filmReady, false);
  assert.equal(stale.outdatedVoiceSegments, 1);
});

function makeSegment(id, extra = {}) {
  return {
    id,
    role: 'demo',
    label: id,
    narration: '先看一下结果。',
    visualType: 'screen_walkthrough',
    ...extra,
  };
}

function makeReadyVoiceSegment(id, beats, cues, extra = {}) {
  const narration = beats.map((b) => b.text).join('');
  const lastEnd = cues.length ? cues[cues.length - 1].endSec : 2;
  return makeSegment(id, {
    narration,
    speechBeats: beats,
    speechCues: cues,
    recordingAsset: `seg_${id}_rec.wav`,
    recordingHasVideo: false,
    recordingDurationSec: extra.recordingDurationSec ?? lastEnd,
    recordingOutdated: false,
    voiceProvider: 'local',
    ...extra,
  });
}

test('短镜头确定性规划：估时模式按 7.5s 与 38 字贪心打包，单句超限独占一镜', () => {
  assert.equal(FLOW_SHOT_MAX_SEC, 7.5);
  assert.equal(FLOW_SHOT_MAX_CHARS, 38);
  assert.equal(FLOW_STUDIO_URL, 'https://labs.google/fx/tools/flow');

  const seg1 = makeSegment('hook', {
    role: 'hook',
    label: '开场提问',
    narration: '你有没有试过？先点这里看结果。再看右边参数变化，这一步很关键。',
    speechBeats: [
      { text: '你有没有试过？', tone: 'question', pauseAfterMs: 600 }, // 7 chars -> 1.667 + 0.6 = 2.267s
      { text: '先点这里看结果。', tone: 'action', pauseAfterMs: 500 }, // 8 chars -> 1.905 + 0.5 = 2.405s (acc: 4.67s, 15 chars)
      { text: '再看右边参数变化，这一步很关键。', tone: 'emphasis', pauseAfterMs: 800 }, // 16 chars -> 3.81 + 0.8 = 4.61s (>7.5 -> new shot)
    ],
  });
  const longText = '这是一句超过三十八个字的非常长而且没有拆分的单条台词用来验证超限单句必须独占一个短镜头而不会被丢弃。';
  assert.ok(longText.length > FLOW_SHOT_MAX_CHARS);
  const seg2 = makeSegment('cta', {
    role: 'cta',
    label: '结尾总结',
    narration: longText,
    // speechBeats 缺失或与 narration 不一致时退化为单句
    speechBeats: [{ text: '旧台词', tone: 'explain', pauseAfterMs: 0 }],
  });

  const shots = planFlowStudioShots({ aspectRatio: '16:9', segments: [seg1, seg2] });
  assert.equal(shots.length, 3);

  assert.equal(shots[0].segId, 'hook');
  assert.equal(shots[0].segOrder, '01');
  assert.equal(shots[0].shotIndex, 0);
  assert.equal(shots[0].shotId, 's1');
  assert.equal(shots[0].beatStart, 0);
  assert.equal(shots[0].beatEnd, 1);
  assert.equal(shots[0].line, '你有没有试过？先点这里看结果。');
  assert.equal(shots[0].fileName, '01_hook_s1.mp4');
  assert.equal(shots[0].hasRealTiming, false);
  assert.ok(shots[0].durationSec <= FLOW_SHOT_MAX_SEC);

  assert.equal(shots[1].segId, 'hook');
  assert.equal(shots[1].shotIndex, 1);
  assert.equal(shots[1].shotId, 's2');
  assert.equal(shots[1].beatStart, 2);
  assert.equal(shots[1].beatEnd, 2);
  assert.equal(shots[1].fileName, '01_hook_s2.mp4');

  assert.equal(shots[2].segId, 'cta');
  assert.equal(shots[2].segOrder, '02');
  assert.equal(shots[2].shotId, 's1');
  assert.equal(shots[2].fileName, '02_cta_s1.mp4');
  assert.equal(shots[2].beats[0].tone, 'closing');
  assert.equal(shots[2].line, longText);

  // 直接传 segments 数组与传 project 对象规划结果完全一致
  const fromArray = planFlowStudioShots([seg1, seg2]);
  assert.deepEqual(
    fromArray.map((s) => [s.fileName, s.beatStart, s.beatEnd, s.durationSec]),
    shots.map((s) => [s.fileName, s.beatStart, s.beatEnd, s.durationSec]),
  );
});

test('短镜头确定性规划：实测 speechCues 模式按真实起止时间分镜，配音过期时退回估时', () => {
  const beats = [
    { text: '先看左上角按钮。', tone: 'action', pauseAfterMs: 400 },
    { text: '点开后立刻生效。', tone: 'reaction', pauseAfterMs: 400 },
    { text: '速度直接快了一倍。', tone: 'emphasis', pauseAfterMs: 500 },
  ];
  const cues = [
    { text: beats[0].text, startSec: 0.1, endSec: 2.8, tone: 'action' },   // dur = 3.2 - 0.1 = 3.1s
    { text: beats[1].text, startSec: 3.2, endSec: 6.4, tone: 'reaction' }, // dur = 7.0 - 3.2 = 3.8s -> acc 6.9s <= 7.5
    { text: beats[2].text, startSec: 7.0, endSec: 10.2, tone: 'emphasis' }, // dur = 10.6 - 7.0 = 3.6s -> new shot
  ];
  const seg = makeReadyVoiceSegment('demo', beats, cues, { recordingDurationSec: 10.6 });

  const shots = planFlowStudioShots([seg]);
  assert.equal(shots.length, 2);
  assert.equal(shots[0].hasRealTiming, true);
  assert.equal(shots[0].shotId, 's1');
  assert.equal(shots[0].beatStart, 0);
  assert.equal(shots[0].beatEnd, 1);
  assert.equal(shots[0].targetStartSec, 0);
  assert.equal(shots[0].targetEndSec, 7.0);
  assert.equal(shots[0].durationSec, 7);

  assert.equal(shots[1].hasRealTiming, true);
  assert.equal(shots[1].shotId, 's2');
  assert.equal(shots[1].beatStart, 2);
  assert.equal(shots[1].beatEnd, 2);
  assert.equal(shots[1].targetStartSec, 7.0);
  assert.equal(shots[1].targetEndSec, 10.6);
  assert.equal(shots[1].durationSec, 3.6);

  // 配音过期时不得使用旧 cues，必须退回估时
  const outdatedSeg = { ...seg, recordingOutdated: true };
  const outdatedShots = planFlowStudioShots([outdatedSeg]);
  assert.equal(outdatedShots[0].hasRealTiming, false);
  assert.equal(outdatedShots[0].targetStartSec, undefined);

  // 首句开口前留白计入首镜总长（与服务端 planSegmentFlowShots 边界完全一致）
  const leadingBeats = [
    { text: '第一句。', tone: 'explain', pauseAfterMs: 0 },
    { text: '第二句。', tone: 'explain', pauseAfterMs: 0 },
  ];
  const leadingCues = [
    { text: '第一句。', startSec: 0.4, endSec: 3.5, tone: 'explain' }, // 0..4.0 = 4.0s
    { text: '第二句。', startSec: 4.0, endSec: 7.4, tone: 'explain' }, // 4.0..7.6 = 3.6s -> 4.0 + 3.6 = 7.6 > 7.5 拆两镜
  ];
  const leadingSeg = makeReadyVoiceSegment('lead', leadingBeats, leadingCues, { recordingDurationSec: 7.6 });
  const leadingShots = planFlowStudioShots([leadingSeg]);
  assert.equal(leadingShots.length, 2);
  assert.equal(leadingShots[0].targetStartSec, 0);
  assert.equal(leadingShots[0].targetEndSec, 4);
  assert.equal(leadingShots[1].targetStartSec, 4);
  assert.equal(leadingShots[1].targetEndSec, 7.6);
});

test('提示词包含精确台词、手势与视线指引（含 left/right 演示侧与 presenter/demo 构图）及纯净音频约束', () => {
  const segLeft = makeSegment('left_demo', {
    label: '左侧演示',
    flowLayout: 'left',
    narration: '你看左边这个面板。',
    speechBeats: [{ text: '你看左边这个面板。', tone: 'explain', pauseAfterMs: 700 }],
  });
  const segRight = makeSegment('right_demo', {
    label: '右侧演示',
    flowLayout: 'right',
    narration: '点一下右侧这个开关。',
    speechBeats: [{ text: '点一下右侧这个开关。', tone: 'action', pauseAfterMs: 500 }],
  });
  const segPresenter = makeSegment('host', {
    label: '主讲全屏',
    flowLayout: 'presenter',
    narration: '为什么大家都在换这套工具？',
    speechBeats: [{ text: '为什么大家都在换这套工具？', tone: 'question', pauseAfterMs: 900 }],
  });
  const segDemo = makeSegment('screen', {
    label: '演示全屏',
    flowLayout: 'demo',
    narration: '看实际生成速度。',
    speechBeats: [{ text: '看实际生成速度。', tone: 'reaction', pauseAfterMs: 300 }],
  });

  const shots = planFlowStudioShots([segLeft, segRight, segPresenter, segDemo]);
  assert.equal(shots.length, 4);

  // left: 演示区在左侧 -> 提示词明确示意画面左侧演示区
  assert.match(shots[0].prompt, /你看左边这个面板。/);
  assert.match(shots[0].prompt, /左侧演示/);
  assert.match(shots[0].prompt, /自然抬手或转头示意画面左侧演示区/);
  assert.match(shots[0].prompt, /停顿约 0\.7 秒/);
  assert.match(shots[0].prompt, /禁止配乐、字幕或任何画面文字/);

  // right: 演示区在右侧 -> 提示词明确示意画面右侧演示区
  assert.match(shots[1].prompt, /点一下右侧这个开关。/);
  assert.match(shots[1].prompt, /右侧演示/);
  assert.match(shots[1].prompt, /自然抬手或转头示意画面右侧演示区/);

  // presenter: 正面半身中景 + 提问手势
  assert.match(shots[2].prompt, /正面半身中景/);
  assert.match(shots[2].prompt, /挑眉提问/);

  // demo: 标注可选或简短过渡
  assert.match(shots[3].prompt, /过渡/);
  assert.match(shots[3].prompt, /可选/);

  // 原有 flowShots / matchesNarration 保持兼容
  assert.equal(matchesNarration(segPresenter), true);
  assert.equal(flowShots(segPresenter).length, 1);
});

test('批量提示词格式包含确定文件名、台词与完整提示词，空数组返回空串', () => {
  assert.equal(formatFlowBatchPrompts([]), '');
  const shots = planFlowStudioShots([
    makeSegment('hook', { label: '开场', narration: '先看结果。' }),
    makeSegment('step1', { label: '实操', narration: '点击启动。', flowLayout: 'right' }),
  ]);
  const text = formatFlowBatchPrompts(shots);
  assert.match(text, /【01_hook_s1\.mp4】/);
  assert.match(text, /台词：先看结果。/);
  assert.match(text, /【02_step1_s1\.mp4】/);
  assert.match(text, /台词：点击启动。/);
  assert.match(text, /提示词：/);
  assert.match(text, /---/);
});

test('确定文件名批量匹配：支持四级优先级与大小写/空白忽略，冲突与未匹配绝不按顺序盲猜', () => {
  const shots = planFlowStudioShots([
    makeSegment('hook', {
      label: '开场',
      narration: '第一句台词很长用来保证切分第一镜一二三四五六七八九十。第二句单独成镜。',
      speechBeats: [
        { text: '第一句台词很长用来保证切分第一镜一二三四五六七八九十。', tone: 'question', pauseAfterMs: 2500 },
        { text: '第二句单独成镜。', tone: 'explain', pauseAfterMs: 0 },
      ],
    }),
    makeSegment('demo', { label: '演示', narration: '打开设置并运行。' }),
    makeSegment('cta', { label: '总结', narration: '评论区告诉我。' }),
  ]);
  assert.equal(shots.length, 4);
  // 01_hook_s1.mp4, 01_hook_s2.mp4, 02_demo_s1.mp4, 03_cta_s1.mp4

  const files = [
    { name: '  01_HOOK_S1 .MP4 ', size: 1024 },   // 优先级 1：规范名 + 大小写/空格
    { name: 'seg_hook_flow_s2.mov', size: 2048 }, // 优先级 2：资产名
    { name: 'DEMO_S1.WEBM', size: 3072 },         // 优先级 3：segId_shotId（全项目唯一）
    { name: '03_s1.mp4', size: 4096 },            // 优先级 4：segOrder_shotId（全项目唯一）
    { name: 'random_clip_1.mp4', size: 1024 },    // 未匹配：绝不盲猜
    { name: '01_hook_s1.png', size: 1024 },       // 非支持扩展名 -> 未匹配
  ];

  const result = matchFlowShotFiles(files, shots);
  assert.equal(result.duplicates.length, 0);
  assert.deepEqual(
    result.matched.map((item) => [item.file.name.trim(), item.shot.fileName]),
    [
      ['01_HOOK_S1 .MP4', '01_hook_s1.mp4'],
      ['seg_hook_flow_s2.mov', '01_hook_s2.mp4'],
      ['DEMO_S1.WEBM', '02_demo_s1.mp4'],
      ['03_s1.mp4', '03_cta_s1.mp4'],
    ],
  );
  assert.deepEqual(result.unmatched.map((f) => f.name), ['random_clip_1.mp4', '01_hook_s1.png']);

  // 冲突：两个文件指向同一镜头 -> 全部进入 duplicates，不盲选其一
  const conflict = matchFlowShotFiles(
    [
      { name: '01_hook_s1.mp4', size: 100 },
      { name: 'hook_s1.mov', size: 200 },
      { name: '02_demo_s1.mp4', size: 300 },
    ],
    shots,
  );
  assert.deepEqual(conflict.matched.map((m) => m.shot.fileName), ['02_demo_s1.mp4']);
  assert.equal(conflict.duplicates.length, 2);
  assert.deepEqual(conflict.duplicates.map((d) => d.fileName), ['01_hook_s1.mp4', 'hook_s1.mov']);
  assert.match(conflict.duplicates[0].reason, /01_hook_s1\.mp4/);

  // 项目内重名 segId 时，优先级 3 不唯一不得盲猜，仅允许完整规范名匹配
  const dupIdShots = planFlowStudioShots([
    makeSegment('dup', { label: '段一', narration: '段一。' }),
    makeSegment('dup', { label: '段二', narration: '段二。' }),
  ]);
  const ambiguous = matchFlowShotFiles(
    [{ name: 'dup_s1.mp4' }, { name: '02_dup_s1.mp4' }],
    dupIdShots,
  );
  assert.deepEqual(ambiguous.matched.map((m) => m.shot.fileName), ['02_dup_s1.mp4']);
  assert.equal(ambiguous.duplicates.length, 1);
  assert.equal(ambiguous.duplicates[0].fileName, 'dup_s1.mp4');

  // 单文件校验：空文件、超 64MB、非支持格式
  assert.match(flowShotFileIssue({ name: '01_hook_s1.mp4', size: 0 }), /空/);
  assert.match(flowShotFileIssue({ name: '01_hook_s1.mp4', size: FLOW_SHOT_MAX_BYTES + 1 }), /64 MB/);
  assert.match(flowShotFileIssue({ name: '01_hook_s1.avi', size: 100 }), /MP4/);
  assert.equal(flowShotFileIssue({ name: '01_hook_s1.MOV', size: 1024 }), '');
});

test('状态统计：覆盖未配音、缺失、过期、对时提醒、demo 豁免与 flow_studio.mp4 成片就绪', () => {
  const seg1Beats = [{ text: '先看开场。', tone: 'question', pauseAfterMs: 400 }];
  const seg1Cues = [{ text: '先看开场。', startSec: 0, endSec: 2.0, tone: 'question' }];
  const seg2Beats = [{ text: '直接看全屏录屏效果。', tone: 'action', pauseAfterMs: 300 }];
  const seg2Cues = [{ text: '直接看全屏录屏效果。', startSec: 0, endSec: 2.8, tone: 'action' }];
  const seg3Beats = [{ text: '最后总结一下。', tone: 'closing', pauseAfterMs: 0 }];
  const seg3Cues = [{ text: '最后总结一下。', startSec: 0, endSec: 2.2, tone: 'closing' }];

  // 场景 1：混合状态（段1未配音、段2配音就绪但缺镜头、段3镜头过期）
  const partialProject = {
    aspectRatio: '16:9',
    previewAsset: 'guided_preview.mp4',
    segments: [
      makeSegment('hook', { label: '开场', narration: '先看开场。', speechBeats: seg1Beats }),
      makeReadyVoiceSegment('demo', seg2Beats, seg2Cues, { label: '演示', flowLayout: 'demo' }), // 无 brollAsset -> 不豁免！
      makeReadyVoiceSegment('cta', seg3Beats, seg3Cues, {
        label: '结尾',
        flowClips: [
          {
            shotId: 's1',
            shotIndex: 0,
            beatStart: 0,
            beatEnd: 0,
            asset: 'seg_cta_flow_s1.mp4',
            durationSec: 2.3,
            voiceFingerprint: 'fp-old',
            outdated: true,
            importedAt: '2026-12-18T10:00:00Z',
          },
        ],
      }),
    ],
  };

  const s1 = summarizeFlowStudio(partialProject);
  assert.equal(s1.totalSegments, 3);
  assert.equal(s1.voicedSegments, 2);
  assert.equal(s1.missingVoiceSegments, 1);
  assert.equal(s1.outdatedVoiceSegments, 0);
  assert.equal(s1.requiredShots, 3);
  assert.equal(s1.exemptShots, 0);
  assert.equal(s1.missingShots, 2);
  assert.equal(s1.outdatedShots, 1);
  assert.equal(s1.canRender, false);
  assert.equal(s1.filmReady, false);
  assert.ok(s1.missingItems.some((item) => item.kind === 'voice_missing' && item.segId === 'hook'));
  assert.ok(s1.missingItems.some((item) => item.kind === 'shot_missing' && item.fileName === '02_demo_s1.mp4'));
  assert.ok(s1.missingItems.some((item) => item.kind === 'shot_outdated' && item.fileName === '03_cta_s1.mp4'));

  // 场景 2：全部配音完成，段1 aligned，段2 demo+brollAsset 豁免人物镜头，段3 warning 对时提醒，previewAsset 为 flow_studio.mp4
  const readyProject = {
    aspectRatio: '16:9',
    previewAsset: 'flow_studio.mp4',
    segments: [
      makeReadyVoiceSegment('hook', seg1Beats, seg1Cues, {
        label: '开场',
        flowClips: [
          {
            shotId: 's1',
            shotIndex: 0,
            beatStart: 0,
            beatEnd: 0,
            asset: 'seg_hook_flow_s1.mp4',
            durationSec: 2.05,
            voiceFingerprint: 'fp-1',
            outdated: false,
            alignment: {
              status: 'aligned',
              sourceDurationSec: 2.05,
              targetDurationSec: 2.0,
              ratio: 1.025,
              speedFactor: 1.025,
              matchedCues: 1,
              totalCues: 1,
            },
            importedAt: '2026-12-18T10:10:00Z',
          },
        ],
      }),
      makeReadyVoiceSegment('demo', seg2Beats, seg2Cues, {
        label: '演示',
        flowLayout: 'demo',
        brollAsset: 'seg_demo_broll.mp4',
        brollKind: 'video',
      }),
      makeReadyVoiceSegment('cta', seg3Beats, seg3Cues, {
        label: '结尾',
        flowClips: [
          {
            shotId: 's1',
            shotIndex: 0,
            beatStart: 0,
            beatEnd: 0,
            asset: 'seg_cta_flow_s1.mp4',
            durationSec: 2.6,
            voiceFingerprint: 'fp-3',
            outdated: false,
            alignment: {
              status: 'warning',
              sourceDurationSec: 2.6,
              targetDurationSec: 2.2,
              ratio: 1.18,
              speedFactor: 1.18,
              matchedCues: 1,
              totalCues: 1,
              message: '停顿略长，已温和对时',
            },
            importedAt: '2026-12-18T10:12:00Z',
          },
        ],
      }),
    ],
  };

  const s2 = summarizeFlowStudio(readyProject);
  assert.equal(s2.voicedSegments, 3);
  assert.equal(s2.missingVoiceSegments, 0);
  assert.equal(s2.outdatedVoiceSegments, 0);
  assert.equal(s2.totalPlannedShots, 3);
  assert.equal(s2.exemptShots, 1);
  assert.equal(s2.requiredShots, 2);
  assert.equal(s2.alignedShots, 1);
  assert.equal(s2.warningShots, 1);
  assert.equal(s2.readyShots, 2);
  assert.equal(s2.missingShots, 0);
  assert.equal(s2.outdatedShots, 0);
  assert.equal(s2.missingItems.length, 0);
  assert.equal(s2.canRender, true);
  assert.equal(s2.filmReady, true);
  assert.equal(s2.segments[1].demoExempt, true);
  assert.equal(s2.segments[1].shots[0].status, 'exempt');

  // 场景 3：演示豁免段和已移出规划的多余旧镜头不再阻断合成
  const demoWithStaleClip = {
    ...readyProject,
    segments: readyProject.segments.map((seg) =>
      seg.id === 'demo'
        ? {
            ...seg,
            flowClips: [
              {
                shotId: 's1',
                shotIndex: 0,
                beatStart: 0,
                beatEnd: 0,
                asset: 'seg_demo_flow_s1.mp4',
                durationSec: 2.5,
                voiceFingerprint: 'old',
                outdated: true,
                importedAt: '2026-12-18T10:00:00Z',
              },
            ],
          }
        : seg,
    ),
  };
  const s3 = summarizeFlowStudio(demoWithStaleClip);
  assert.equal(s3.outdatedShots, 0);
  assert.equal(s3.canRender, true);
  assert.equal(s3.filmReady, true);
  const fullCard = (cardItems) => summarizeFlowStudio({
    ...demoWithStaleClip,
    segments: demoWithStaleClip.segments.map(seg => seg.id === 'demo'
      ? { ...seg, brollAsset: undefined, cardTitle: '实际步骤', cardItems }
      : { ...seg, flowClips: [...seg.flowClips, { ...seg.flowClips[0], shotId: 's9', outdated: true }] }),
  });
  assert.equal(fullCard(['先看结果']).canRender, true);
  assert.equal(fullCard(['  ']).canRender, false);

  // 场景 4：beatStart/beatEnd 漂移的旧镜头自动标为过期，且非规范 brollAsset 不触发 demo 豁免
  const driftedProject = {
    ...readyProject,
    segments: readyProject.segments.map((seg) =>
      seg.id === 'hook'
        ? { ...seg, flowClips: [{ ...seg.flowClips[0], beatEnd: 1 }] }
        : seg.id === 'demo'
          ? { ...seg, brollAsset: 'custom_other.mp4' }
          : seg,
    ),
  };
  const s4 = summarizeFlowStudio(driftedProject);
  assert.equal(s4.outdatedShots, 1);
  assert.equal(s4.exemptShots, 0);
  assert.equal(s4.missingShots, 1);
  assert.equal(s4.canRender, false);
  assert.equal(s4.filmReady, false);
});

test('出镜预算只计确定显示的主持人，区分估算、录音排镜与成片实测', () => {
  const segments = ['presenter', 'split', 'pip', 'demo', 'auto'].map((flowLayout, i) => ({
    id: String(i), flowLayout, narration: '来看这组实测数据。', brollAsset: 'demo.mp4',
    recordingDurationSec: [16, 16, 8, 100, 40][i],
  }));
  const summary = { voicedSegments: 5, segments: segments.map(() => ({ shots: [] })) };
  assert.deepEqual(longFormTiming({ segments }, summary), { phase: '按配音排镜', total: 180, presenter: 40 });
  assert.equal(longFormTiming({ segments }, { ...summary, voicedSegments: 3 }).phase, '按稿估算');
  summary.segments[0].shots.push({ shot: { durationSec: 8 }, clip: { durationSec: 7.5 } });
  assert.equal(longFormTiming({ segments }, summary).presenter, 39.5);
  const actual = { segments, presenterDurationSec: 43, flowTimeline: [{ endSec: 181 }] };
  assert.deepEqual(longFormTiming(actual, { ...summary, filmReady: true }),
    { phase: '成片实测', total: 181, presenter: 43 });
});

test('长篇手工拍摄提示也保留本人首帧和首尾指导，不改普通项目', () => {
  const segments = ['hook', 'cta'].map(role => ({
    id: role, role, flowLayout: 'presenter', visualType: 'talking_full',
    narration: role === 'hook' ? '语音操作能打开文件吗？' : '测试打开了。你也试试。',
  }));
  const strict = summarizeFlowStudio({ segments, longForm: true });
  assert.match(strict.shots[0].shot.prompt, /本人照片作为起始帧.*点明主题/);
  assert.match(strict.shots.at(-1).shot.prompt, /回应开场问题/);
  assert.doesNotMatch(summarizeFlowStudio({ segments }).shots[0].shot.prompt, /本人照片作为起始帧/);
});
