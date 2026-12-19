import type { ExplainerProject, ExplainerSegment } from './explainer.types';
import { assertLongFormDuration, assertLongFormScript, isGuaranteedPresenter } from './long-form';

function project(): ExplainerProject {
  const segments: ExplainerSegment[] = [
    { id: 'hook', label: '主题', narration: '照片放大后还能读清小字吗？来看实测。', role: 'hook', visualType: 'talking_full', flowLayout: 'presenter' },
    { id: 'demo', label: '演示', narration: '比较字形。', role: 'demo', visualType: 'screen_walkthrough', flowLayout: 'demo', brollAsset: 'seg_demo_broll.mp4' },
    { id: 'cta', label: '结论', narration: '笔画对得上才算清楚。试试你自己的照片。', role: 'cta', visualType: 'talking_full', flowLayout: 'presenter' },
  ];
  for (const s of segments) {
    const text = s.narration;
    s.recordingAsset = 'seg_' + s.id + '_rec.wav';
    s.voiceProvider = 'local';
    s.recordingDurationSec = s.role === 'demo' ? 140 : 20;
    s.speechBeats = [{ text, tone: 'explain', pauseAfterMs: 1400 }];
    s.speechCues = [{ text, tone: 'explain', startSec: 0, endSec: 18 }];
  }
  return {
    owner: 'local', id: 'test', title: 'Enlarging photos', topic: '放大照片', segments, mode: 'voice_clone',
    targetDuration: 180, longForm: true, flowStudio: true, trimSilence: false,
    coverTitle: '', coverSubtitle: '', createdAt: '', updatedAt: '',
  };
}

describe('长篇出镜讲解稿', () => {
  test('首尾必须实际说出主题、引导和结论，role、标题和版式不能替代口播', () => {
    const p = project();
    expect(() => assertLongFormScript(p)).not.toThrow();
    for (const narration of [
      '看看这个。你知道结果吗？', '照片放大以后能看清小字。', '放大照片，猜猜哪张更好看？', '照片实测。准备好了吗？',
    ]) {
      const bad = project();
      bad.segments[0].narration = narration;
      expect(() => assertLongFormScript(bad)).toThrow(/第一段/);
    }
    for (const narration of ['今天就到这里。', '请试试你的照片。', '小字还是发虚。请点赞关注。']) {
      const bad = project();
      bad.segments[2].narration = narration;
      expect(() => assertLongFormScript(bad)).toThrow(/末段/);
    }
    p.segments[2].speechBeats![0].pauseAfterMs = 500;
    expect(() => assertLongFormScript(p)).toThrow(/停顿/);
    p.longForm = undefined;
    expect(() => assertLongFormScript(p)).not.toThrow();
  });

  test('英文回填按原声或同段双语字幕检查，兼容保留备用演示轨的全屏主讲', () => {
    const p = project();
    p.delivery = { sourceKey: 'test', revision: '1', durationSec: 180, importedAt: '' };
    for (const s of [p.segments[0], p.segments[2]]) {
      const zh = s.narration;
      const en = s.role === 'hook' ? 'Can you read the fine print? Watch the test.' : 'The letters stay sharp. Try your own picture.';
      s.visualType = 'screen_walkthrough';
      s.subtitles = [{ startSec: 0, endSec: 19.9, en, zh }];
      s.narration = s.speechBeats![0].text = s.speechCues![0].text = en;
      s.speechBeats![0].pauseAfterMs = 0;
    }
    expect(() => assertLongFormScript(p)).not.toThrow();
    p.segments[0].subtitles = [];
    expect(() => assertLongFormScript(p)).toThrow(/第一段/);
    p.title = 'Fine print';
    expect(() => assertLongFormScript(p)).not.toThrow();
  });

  test('只把确定可见的出镜计入预估，精确检查上下限', () => {
    const s = project().segments[0];
    expect(isGuaranteedPresenter({ ...s, flowLayout: 'auto' })).toBe(true);
    expect(isGuaranteedPresenter({ ...s, flowLayout: 'auto', brollAsset: 'seg_hook_broll.mp4' })).toBe(false);
    expect(isGuaranteedPresenter({ ...s, flowLayout: 'left' })).toBe(false);
    expect(() => assertLongFormDuration(180, 40)).not.toThrow();
    expect(() => assertLongFormDuration(180 - 1 / 24, 40)).toThrow(/180 秒/);
    expect(() => assertLongFormDuration(180, 40 - 1 / 24)).toThrow(/40 秒/);
    expect(() => assertLongFormDuration(NaN, Infinity)).toThrow(/180 秒.*40 秒/);
  });
});
