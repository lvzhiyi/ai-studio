import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareExplainerVoice, produceExplainer, avatarTiming, voiceSpeed } from '../src/explainer-production.ts';
import { flowShots, matchesNarration } from '../src/explainer-flow.ts';

const segment = (id, extra = {}) => ({ id, label: id, narration: '试一下。', visualType: 'talking_full', ...extra });
const project = (...segments) => ({ id: 'demo', updatedAt: '1', segments });
const baseOptions = () => ({
  destination: 'pack', signal: new AbortController().signal, progress() {},
  confirm: async () => { throw new Error('不应弹窗'); },
});
const presenter = {
  model: { id: 'local_musetalk', provider: 'local', maxDurationSec: 60 },
  scope: 'key_presenter', localAvatarOptions: { enhance: true, shortenPauses: false, tempo: 1 },
};

function fixture(initial) {
  let current = initial;
  const calls = [];
  const completePack = () => ({ segmentCount: current.segments.length, recordedCount: current.segments.length });
  const change = patch => { current = { ...current, ...patch, updatedAt: String(+current.updatedAt + 1) }; };
  const render = (step, body, patch) => {
    assert.equal(body.expectedUpdatedAt, current.updatedAt);
    const [segId] = body.segIds;
    calls.push([step, body]);
    change({ segments: current.segments.map(seg => seg.id === segId ? { ...seg, ...patch } : seg) });
    return { project: current, results: [{ segId, status: 'ok' }] };
  };
  const api = {
    async checkVoice(p, ids) {
      assert.equal(p.updatedAt, current.updatedAt);
      assert.deepEqual(ids, p.segments.map(seg => seg.id));
      return { key: 'test', mismatches: p.segments.filter(s => s.recordingOutdated).map(seg => ({ segId: seg.id })) };
    },
    async synthesizeVoice(id, body) {
      assert.equal(body.expectedVoiceKey, 'test');
      return render('tts', body, {
        recordingAsset: 'clip.wav', recordingHasVideo: false, recordingDurationSec: 2.5,
        recordingOutdated: false, voiceProvider: 'local',
      });
    },
    async applyDefaultAvatar() {
      calls.push(['default']);
      change({ avatarImageAsset: 'avatar.png' });
      return { project: current };
    },
    async generateAvatar(id, body) {
      assert.equal(body.overwrite, false);
      return render('avatar', body, { recordingAsset: 'avatar.mp4', recordingHasVideo: true });
    },
    async exportPack() {
      calls.push(['pack']);
      return { project: current, pack: { ...completePack(), previewAsset: 'preview.mp4' } };
    },
    async sendToChatCut() {
      calls.push(['chatcut']);
      return { project: current, pack: completePack(), chatcut: { chatcutProjectId: 'cut', warnings: [], captionsImported: true } };
    },
  };
  return { api, calls, latest: () => current };
}

test('Flow 自动制作先检查音色，逐段配音后停在镜头交接，不调用旧分身和导出', async () => {
  const flow = { ...project(segment('hook'), segment('answer')), flowStudio: true };
  const { api, calls } = fixture(flow);
  const check = api.checkVoice;
  api.checkVoice = async (...args) => ({ ...await check(...args), provider: 'local' });
  await assert.rejects(prepareExplainerVoice(api, flow, baseOptions()), /克隆音色/);
  await assert.rejects(prepareExplainerVoice(api, flow, { ...baseOptions(), presenter }), /旧分身/);
  assert.equal(calls.length, 0);
  const ready = await prepareExplainerVoice(api, { ...flow, voiceId: 'voice' }, baseOptions());
  assert.equal(ready.segments.filter(s => s.recordingAsset).length, 2);
  assert.deepEqual(calls.map(([step]) => step), ['tts', 'tts']);
});

test('带讲解节奏的工程仅限制过快的基准语速，保留慢速与经典模式偏好', () => {
  assert.equal(voiceSpeed(1.2, true), 1.05);
  assert.equal(voiceSpeed(0.9, true), 0.9);
  assert.equal(voiceSpeed(1.2, false), 1.2);
  assert.equal(voiceSpeed(undefined, true), 1);
  const options = { enhance: true, shortenPauses: true, tempo: 1.2 };
  assert.deepEqual(avatarTiming(options, true), presenter.localAvatarOptions);
  assert.equal(avatarTiming(options, false).shortenPauses, true);
});

test('自动制作仅补缺失素材，保留实录、Flow 原声视频和既有分身；无录屏也可导出', async () => {
  const p = project(
    segment('hook'), segment('demo', { visualType: 'screen_walkthrough' }),
    segment('card', { visualType: 'chapter_bumper' }),
    segment('flow', { recordingAsset: 'flow.mp4', recordingHasVideo: true }),
    segment('voice', { recordingAsset: 'hand.wav' }),
    segment('done', { recordingAsset: 'done.mp4', recordingHasVideo: true, voiceProvider: 'local' }),
  );
  const { api, calls } = fixture(p);
  const result = await produceExplainer(api, p, { ...baseOptions(), presenter: { ...presenter, useDefault: true } });
  assert.deepEqual(calls.map(([step]) => step), ['default', 'tts', 'tts', 'tts', 'avatar', 'pack']);
  assert.deepEqual(calls.filter(([step]) => step === 'tts').map(([, body]) => body.segIds[0]), ['hook', 'demo', 'card']);
  assert.deepEqual(calls.at(-2)[1].segIds, ['hook']);
  assert.equal(result.project.segments[3].recordingAsset, 'flow.mp4');
  assert.equal(result.project.segments[4].recordingAsset, 'hand.wav');
  assert.equal(result.pack.previewAsset, 'preview.mp4');
});

test('失败立即停，重试复用已完成的配音，发送 ChatCut 时只创建一次工程', async () => {
  const p = project(segment('a'), segment('b'));
  const { api, latest, calls } = fixture(p);
  const synth = api.synthesizeVoice;
  api.synthesizeVoice = async (id, body) => body.segIds[0] === 'a' ? synth(id, body) :
    { project: latest(), results: [{ segId: 'b', status: 'failed', message: '中断' }] };
  await assert.rejects(produceExplainer(api, p, baseOptions()), /中断/);
  assert.deepEqual(calls.map(([step]) => step), ['tts']);
  api.synthesizeVoice = synth;
  const result = await produceExplainer(api, latest(), { ...baseOptions(), destination: 'chatcut' });
  assert.deepEqual(calls.map(([step]) => step), ['tts', 'tts', 'chatcut']);
  assert.equal(result.chatcut.chatcutProjectId, 'cut');
});

test('旧台词不会自动沿用。用户明确更新后仅重配对应生成段，不覆盖上传音轨', async () => {
  const p = project(segment('old', { recordingOutdated: true, recordingAsset: 'old.wav', voiceProvider: 'local' }));
  const { api, calls } = fixture(p);
  await assert.rejects(produceExplainer(api, p, baseOptions()), /更新失效配音/);
  assert.equal(calls.length, 0);
  await produceExplainer(api, p, { ...baseOptions(), refreshGenerated: true });
  assert.equal(calls[0][1].overwrite, true);
  const manual = project(segment('manual', { recordingOutdated: true, recordingAsset: 'manual.wav' }));
  await assert.rejects(produceExplainer(api, manual, { ...baseOptions(), refreshGenerated: true }), /实录/);
});

test('停止命令不中断当前合成，不再提交后续付费任务', async () => {
  const p = project(segment('a'), segment('b'));
  const { api, calls } = fixture(p);
  const controller = new AbortController();
  const synth = api.synthesizeVoice;
  api.synthesizeVoice = async (id, body) => { controller.abort(); return synth(id, body); };
  await assert.rejects(produceExplainer(api, p, { ...baseOptions(), signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(calls.map(([step]) => step), ['tts']);
});

test('照片驱动出镜按新配音时长估价，拒绝费用时保留声音、不提交视频', async () => {
  const p = project(segment('hook'));
  const { api, calls, latest } = fixture(p);
  const cloud = {
    model: { provider: 'cloud', label: '云端', id: 'omnihuman_v1_5', pricePerSecUsd: .16, maxDurationSec: 60 },
    scope: 'key_presenter', prompt: '看向镜头',
  };
  const declined = await produceExplainer(api, p, {
    ...baseOptions(), presenter: cloud,
    confirm: async message => { assert.match(message, /2\.5 秒.*\$0\.40/); return false; },
  });
  assert.equal(declined, null);
  assert.deepEqual(calls.map(([step]) => step), ['tts']);
  await produceExplainer(api, latest(), { ...baseOptions(), presenter: cloud, confirm: async () => true });
  const body = calls[1][1];
  assert.equal(body.model, 'omnihuman_v1_5');
  assert.equal(body.prompt, '看向镜头');
  assert.equal(body.localAvatarOptions, undefined);
});

test('Flow 表演提示词分镜保留原话、提问和停顿，手改台词不再带入旧稿', () => {
  const seg = segment('hook', {
    narration: '用 1.2 MB？ 看这里。',
    speechBeats: [
      { text: '用 1.2 MB？', tone: 'question', pauseAfterMs: 1200 },
      { text: '看这里。', tone: 'action', pauseAfterMs: 550 },
    ],
  });
  const shots = flowShots(seg);
  assert.equal(shots.length, 2);
  assert.match(shots[0].prompt, /提问.*1\.2 秒/);
  assert.match(shots[0].prompt, /用 1\.2 MB？/);
  assert.match(shots[1].prompt, /转头/);
  seg.narration = '换一个问题。';
  assert.equal(matchesNarration(seg), false);
  assert.equal(flowShots(seg, '9:16')[0].line, seg.narration);
  assert.match(flowShots(seg, '9:16')[0].prompt, /^9:16/);
});

test('素材包和 ChatCut 都要校验导出段数和有声段数，缺段时不显示制作成功', async () => {
  const p = project(segment('hook', { recordingAsset: 'take.mp4' }));
  for (const [destination, method] of [['pack', 'exportPack'], ['chatcut', 'sendToChatCut']]) {
    for (const key of ['segmentCount', 'recordedCount']) {
      const { api } = fixture(p);
      const original = api[method];
      api[method] = async () => {
        const result = await original();
        result.pack[key] = 0;
        return result;
      };
      await assert.rejects(produceExplainer(api, p, { ...baseOptions(), destination }),
        destination === 'pack' ? /补齐缺失/ : /补齐缺失.*避免重复创建/);
    }
  }
});

test('讲解项目必须返回预览，素材包或项目给出预览文件均可', async () => {
  const p = { ...project(segment('hook', { recordingAsset: 'take.mp4' })), presentationStyle: 'guided' };
  const { api } = fixture(p);
  assert.equal((await produceExplainer(api, p, baseOptions())).hasWarnings, false);
  const options = { ...baseOptions(), destination: 'chatcut' };
  await assert.rejects(produceExplainer(api, p, options), /缺少讲解预览 MP4.*重启新版引擎/);
  p.previewAsset = 'guided_preview.mp4';
  assert.equal((await produceExplainer(api, p, options)).hasWarnings, false);
});

test('ChatCut 工程创建后仍展示铺轨警告和字幕导入失败提示', async () => {
  const p = project(segment('hook', { recordingAsset: 'take.mp4' }));
  const { api } = fixture(p);
  const send = api.sendToChatCut;
  api.sendToChatCut = async () => {
    const result = await send();
    result.chatcut.captionsImported = false;
    result.chatcut.warnings = ['音效放置失败'];
    return result;
  };
  const result = await produceExplainer(api, p, { ...baseOptions(), destination: 'chatcut' });
  assert.equal(result.hasWarnings, true);
  assert.match(result.notice, /音效放置失败/);
  assert.match(result.notice, /字幕未导入/);
});

test('配音实测过短时显示缺口，保留声音并停止后续制作', async () => {
  const flow = { ...project(segment('hook')), flowStudio: true, longForm: true };
  const { api, latest, calls } = fixture(flow);
  const synthesize = api.synthesizeVoice;
  api.synthesizeVoice = async (...args) => {
    const result = await synthesize(...args);
    result.project.longFormIssue = '出镜不足 40 秒';
    return result;
  };
  await assert.rejects(prepareExplainerVoice(api, flow, baseOptions()), /配音已保存.*40 秒/);
  assert.equal(latest().segments[0].recordingAsset, 'clip.wav');
  assert.deepEqual(calls.map(([step]) => step), ['tts']);
});

test('固定演示音色的原声项目强制本机合成，供应方变化时在合成前停止', async () => {
  const flow = { ...project(segment('hook'), segment('demo')), flowStudio: true, flowNativeVoice: true, voiceId: 'mine' };
  const { api, calls } = fixture(flow);
  const check = api.checkVoice;
  let provider = 'volcengine';
  api.checkVoice = async (...args) => ({ ...await check(...args), provider });
  await assert.rejects(prepareExplainerVoice(api, flow, baseOptions()), /本地克隆音色/);
  provider = 'local';
  await assert.rejects(prepareExplainerVoice(api, { ...flow, voiceId: undefined }, baseOptions()), /本地克隆音色/);
  assert.deepEqual(calls, []);
  await prepareExplainerVoice(api, flow, baseOptions());
  assert.deepEqual(calls.map(([, request]) => request.strategy), ['local_only', 'local_only']);
});
