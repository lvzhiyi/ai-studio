import assert from 'node:assert/strict';
import test from 'node:test';
import { cloneVoiceIssue, flowMixLocked, flowVoiceMatches, resolveFlowVoice } from '../src/explainer-flow-voice.ts';

const mine = { id: 'mine', name: '主讲人', mode: 'clone', ref_audio: '/ref.wav', ref_text: '参考音色' };
const other = { ...mine, id: 'other', name: '另一音色' };
const setup = { clones: [mine, other], defaultId: mine.id, hasCloud: true };

test('新建 Flow 优先采用本机默认克隆，清空默认后才使用当前云端音色', () => {
  const voice = resolveFlowVoice(setup);
  assert.equal(voice.asset, mine);
  assert.equal(voice.isDefault, true);
  assert.equal(voice.cloud, false);
  assert.equal(voice.ready, true);
  const cleared = resolveFlowVoice({ ...setup, defaultId: null });
  assert.equal(cleared.voiceId, '');
  assert.equal(cleared.cloud, true);
  assert.equal(cleared.isDefault, false);
  assert.equal(resolveFlowVoice({ ...setup, defaultId: null, hasCloud: false }).ready, false);
});

test('本期手动选择优先，默认配置迟到、刷新或取消时不覆盖选择', () => {
  for (const defaultId of [undefined, mine.id, null]) {
    const choice = resolveFlowVoice({ ...setup, selectedId: other.id, defaultId });
    assert.equal(choice.voiceId, other.id);
    assert.equal(choice.ready, true);
    assert.equal(choice.cloud, false);
    assert.equal(choice.isDefault, false);
  }
  assert.equal(resolveFlowVoice({ ...setup, selectedId: other.id, defaultId: other.id }).isDefault, true);
});

test('音色缺失、模式不符或参考材料不全均提示修复，不能改用云端或其它资产', () => {
  for (const [asset, expected] of [
    [undefined, /不可用/],
    [{ ...mine, mode: 'builtin' }, /克隆/],
    [{ ...mine, ref_audio: null }, /参考音频/],
    [{ ...mine, ref_text: '   ' }, /文本/],
  ]) {
    assert.match(cloneVoiceIssue(asset), expected);
    const choice = resolveFlowVoice({ ...setup, clones: asset ? [asset, other] : [other] });
    assert.equal(choice.voiceId, mine.id);
    assert.equal(choice.ready, false);
    assert.equal(choice.cloud, false);
    assert.match(choice.issue, expected);
  }
});

test('只锁定已绑定音色或长篇的回填项目，保留新建项目和历史普通项目的配音入口', () => {
  assert.equal(flowMixLocked({ delivery: {}, voiceId: mine.id }), true);
  assert.equal(flowMixLocked({ delivery: {}, longForm: true }), true);
  assert.equal(flowMixLocked({ delivery: {} }), false);
  assert.equal(flowMixLocked({ flowNativeVoice: true, longForm: true, voiceId: mine.id }), false);
});

test('回读项目需同时匹配所选音色和出镜原声设置，防止脚本创建期间默认值被改写', () => {
  const choice = resolveFlowVoice(setup);
  assert.equal(flowVoiceMatches(choice, { voiceId: mine.id, flowNativeVoice: true }), true);
  assert.equal(flowVoiceMatches(choice, { voiceId: mine.id }), false);
  assert.equal(flowVoiceMatches(choice, { voiceId: other.id, flowNativeVoice: true }), false);
  const cloud = resolveFlowVoice({ ...setup, defaultId: null });
  assert.equal(flowVoiceMatches(cloud, {}), true);
  assert.equal(flowVoiceMatches(cloud, { voiceId: mine.id, flowNativeVoice: true }), false);
});
