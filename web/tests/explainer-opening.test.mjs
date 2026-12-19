import assert from 'node:assert/strict';
import test from 'node:test';
import { arrangeOpening, suggestOpening } from '../src/explainer-opening.ts';
import { bilingualSrt } from '../src/explainer-subtitles.ts';
import { flowPresenterMarkers } from '../src/explainer-flow.ts';

function shot(id, narration, zh, role = 'demo') {
  return Object.freeze({
    id, role, label: id, narration, recordingAsset: id + '.wav', recordingDurationSec: 4,
    subtitles: [{ startSec: 0.25, endSec: 3.75, en: narration, zh }],
    brollAsset: id + '.mp4', visualType: 'screen_walkthrough',
    flowLayout: role === 'demo' ? 'demo' : 'split',
    ...(role !== 'demo' && { flowClips: [{ asset: id + '-host.mp4' }] }),
  });
}
const question = shot('ask', 'Close your eyes. Can you pick the right invoice?', '闭上眼睛。能选对发票吗？', 'hook');
const intro = shot('about', 'VoiceDesk can see your screen while you talk.', 'VoiceDesk 可以在你说话时读屏。');
const scene = shot('scene', 'Here are two folders.', '这里有两个文件夹。');
const testMove = shot('move', 'Choose the invoice marked March.', '选中三月发票。');
const cta = shot('end', 'Which voice tool would you use?', '你会用哪种语音工具？', 'cta');
const base = Object.freeze([question, scene, intro, testMove, cta]);
const plan = { lead: 'about', invitation: 'ask', before: 'move' };

test('先听到主题，互动跟随相关演示，保留所有原素材和片尾', () => {
  const suggestion = suggestOpening('VoiceDesk 语音操控', base);
  assert.deepEqual(suggestion, plan);
  const next = arrangeOpening(base, suggestion);
  assert.deepEqual(next, [intro, scene, question, testMove, cta]);
  for (const seg of next) assert.strictEqual(seg, base.find(s => s.id === seg.id));
  assert.deepEqual(flowPresenterMarkers(next).map(m => m.startSec), [8, 16]);
  assert.match(bilingualSrt(next), /00:00:08,250 --> 00:00:11,750\n闭上眼睛。能选对发票吗？\nClose your eyes/);
  assert.deepEqual(suggestOpening('VoiceDesk 语音操控', next), plan);
  assert.strictEqual(arrangeOpening(next, plan), next);
});

test('已点明主题的开场问句、无关素材、无演示的稿件不会擅自重排', () => {
  const lead = shot('topic', 'Can VoiceDesk move the right file?', 'VoiceDesk 能移对文件吗？', 'hook');
  for (const [topic, list] of [
    ['VoiceDesk', [lead, intro, question, testMove, cta]],
    ['声音降噪', base],
    ['别的主题', [question, cta]], ['无稿件', []],
  ]) assert.strictEqual(arrangeOpening(list, suggestOpening(topic, list)), list);
});

test('中文主题可从译文识别。仅前移主题时，其余顺序不变', () => {
  const edit = suggestOpening('操作时如何读屏', base);
  assert.equal(edit.lead, intro.id);
  assert.deepEqual(arrangeOpening(base, { lead: 'about', invitation: '', before: '' }),
    [intro, question, scene, testMove, cta]);
});

test('新稿直接显示演示前的互动问题，片尾邀请不参与调序', () => {
  const prompt = { ...question, label: '对照提问', narration: '只改一个设置，哪次漏掉的要求更少？', subtitles: [] };
  const list = [intro, scene, prompt, testMove, cta];
  const choices = suggestOpening('VoiceDesk', list);
  assert.deepEqual(choices, plan);
  assert.strictEqual(arrangeOpening(list, choices), list);
});

test('不完整、重复、已失效或误选片尾的配置不丢段落也不改顺序', () => {
  for (const patch of [{ lead: '' }, { lead: 'end' }, { invitation: 'about' }, { invitation: '' },
    { before: 'end' }, { before: 'ask' }, { before: 'about' }, { before: 'missing' }]) {
    assert.strictEqual(arrangeOpening(base, { ...plan, ...patch }), base);
  }
});

test('新长片不能建议把全屏演示调到本人开场之前', () => {
  assert.equal(suggestOpening('VoiceDesk 语音操控', base, true).lead, question.id);
  assert.equal(suggestOpening('VoiceDesk 语音操控', base).lead, intro.id);
});
