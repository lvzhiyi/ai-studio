import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeFlowStudio } from '../src/explainer-flow.ts';
import { bilingualSrt, editSubtitle, filmDuration } from '../src/explainer-subtitles.ts';

const cue = { startSec: 0, endSec: 1 / 24, zh: '听一下。', en: 'Listen.' };

test('双语 SRT 按完整时间轴舍入到毫秒，段落不累计舍入误差', () => {
  const segments = Array.from({ length: 24 }, () => ({ recordingDurationSec: 1 / 24, subtitles: [cue] }));
  segments.push({ recordingDurationSec: 8, subtitles: [{ ...cue, startSec: 5 / 24, endSec: 7.5 }] });
  const blocks = bilingualSrt(segments).trim().split('\n\n');
  assert.equal(blocks.length, 25);
  assert.equal(blocks[0], '1\n00:00:00,000 --> 00:00:00,042\n听一下。\nListen.');
  assert.equal(blocks.at(-1), '25\n00:00:01,208 --> 00:00:08,500\n听一下。\nListen.');
  assert.equal(filmDuration(206.5), '3:26.5');
  assert.equal(filmDuration(239.999), '4:00.0');
});

test('中英字幕或时码缺失、重叠和越界时不下载不完整的 SRT', () => {
  const seg = { recordingDurationSec: 1, subtitles: [cue] };
  for (const patch of [
    { recordingDurationSec: undefined }, { subtitles: [] }, { subtitles: [cue, cue] },
    { subtitles: [{ ...cue, zh: ' ' }] }, { subtitles: [{ ...cue, en: '' }] },
    { subtitles: [{ ...cue, endSec: 2 }] }, { subtitles: [{ ...cue, startSec: -1 }] },
    { subtitles: [{ ...cue, startSec: NaN }] }, { subtitles: [{ ...cue, endSec: 0 }] },
  ]) assert.equal(bilingualSrt([seg, { ...seg, ...patch }]), '');
});

test('单独改动字幕不改变原台词、本地音轨与 Flow / 演示镜头就绪状态', () => {
  const beat = { text: 'Listen.', tone: 'explain', pauseAfterMs: 0 };
  const segments = ['host', 'demo'].map(id => ({
    id, label: id, narration: beat.text, speechBeats: [beat],
    speechCues: [{ ...beat, startSec: 0, endSec: 8 }],
    recordingAsset: `seg_${id}_rec.wav`, recordingDurationSec: 8,
    recordingHasVideo: false, voiceProvider: 'local', subtitles: [cue],
    ...(id === 'host'
      ? { flowLayout: 'presenter', flowClips: [{ shotId: 's1', beatStart: 0, beatEnd: 0, asset: 'seg_host_flow_s1.mp4' }] }
      : { flowLayout: 'demo', brollKind: 'video', brollAsset: 'seg_demo_broll.mp4' }),
  }));
  const original = { segments, previewAsset: 'flow_studio.mp4' };
  assert.equal(summarizeFlowStudio(original).filmReady, true);
  const zh = editSubtitle(segments[0].subtitles, 0, 'zh', '仔细听。');
  const edited = [{ ...segments[0], subtitles: editSubtitle(zh, 0, 'en', 'Listen closely.') }, segments[1]];
  assert.deepEqual(edited[0].subtitles, [{ ...cue, zh: '仔细听。', en: 'Listen closely.' }]);
  assert.equal(segments[0].subtitles[0].zh, '听一下。');
  assert.equal(edited[0].narration, 'Listen.');
  const summary = summarizeFlowStudio({ segments: edited });
  assert.equal(summary.canRender, true);
  assert.equal(summary.filmReady, false);
  assert.equal(summary.voicedSegments, 2);
  assert.equal(summary.readyShots, 1);
  assert.equal(summary.segments[1].demoExempt, true);
});
