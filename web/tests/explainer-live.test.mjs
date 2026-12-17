import assert from 'node:assert/strict';
import test from 'node:test';
import {
  WHOLE_SLOT, LIVE_MAX_BYTES, LIVE_PROCESS_TIMEOUT_MS, cueDurations, liveDraftIssue, liveKeywords, liveOptions, liveProgress, liveVideoIssue, mmss, waitForLivePhone,
} from '../src/explainer-live.ts';
import { produceExplainer } from '../src/explainer-production.ts';

const segments = [
  { id: 'hook', label: '猜猜看', narration: '先看这个结果。' },
  { id: 'transition', label: '实测', narration: '准备好了。', visualType: 'chapter_bumper' },
  { id: 'demo', label: '生成', narration: '打开默认配置，选择第二张图片，再点击生成，稍等几秒钟。' },
  { id: 'empty', label: '无台词', narration: '   ' },
];

test('真人轻录制拒绝数字分身自动制作，旧项目仍由原流程处理', async () => {
  await assert.rejects(produceExplainer({}, { productionMode: 'live', segments }, {}), /现场原声/);
  await assert.rejects(produceExplainer({}, { segments: [] }, {}), /补全各段台词/);
});

test('分段录制包含有台词的过渡段，失败原片待处理，整条与分段互不抵扣', () => {
  const project = { segments, live: { layout: 'segments', takes: {
    hook: { asset: 'hook.mp4' }, transition: { sourceAsset: 'raw.mov', error: '无法转写', asset: '' },
    [WHOLE_SLOT]: { asset: 'whole.mp4' },
  } } };
  const state = liveProgress(project);
  assert.equal(state.total, 3);
  assert.equal(state.done, 1);
  assert.equal(state.ready, false);
  assert.deepEqual(state.missing, ['transition', 'demo']);
  assert.equal(liveProgress(project, 'whole').ready, true);
  project.live.takes.transition.asset = 'transition.mp4';
  project.live.takes.demo = { asset: 'demo.mp4' };
  delete project.live.takes[WHOLE_SLOT];
  assert.equal(liveProgress(project).ready, true);
  assert.equal(liveProgress(project, 'whole').ready, false);
  assert.equal(liveProgress({ segments: [] }).ready, false);
});

test('自由讲提取简短、去重的指标与要点，空卡回退到画面任务或段名', () => {
  const seg = { ...segments[0], cardMetric: ' 1.2 MB ', cardItems: ['  ', '速度', '速度'], cardTitle: '结果', callout: '速度' };
  assert.deepEqual(liveKeywords(seg), ['1.2 MB', '速度', '结果']);
  assert.deepEqual(liveKeywords({ ...segments[1], screenTask: '录下变化' }), ['录下变化']);
  assert.deepEqual(liveKeywords(segments[2]), ['生成']);
});

test('允许只写关键词的整条提示卡，空台词不进分段，整张卡空白时提示补写', () => {
  const keywordsOnly = { ...segments[3], cardItems: ['  ', '首次加载'] };
  const p = { segments: [segments[0], keywordsOnly] };
  assert.equal(liveDraftIssue(p.segments), '');
  assert.match(liveDraftIssue([segments[3]]), /无台词/);
  assert.equal(liveDraftIssue([{ ...segments[3], screenTask: '输入提示词' }]), '');
  assert.equal(liveProgress(p, 'segments').total, 1);
  assert.equal(liveProgress(p, 'whole').segments.length, 2);
  assert.equal(liveProgress({ segments: [] }, 'whole').ready, false);
});

test('整条提示卡按稿件长度分配预计秒数，短句保留阅读时间', () => {
  const times = cueDurations(segments.slice(0, 3), 90);
  assert.equal(times.reduce((sum, value) => sum + value, 0), 90);
  assert.ok(times[2] > times[0]);
  assert.ok(times.every(value => value >= 2));
  assert.deepEqual(cueDurations([], 90), []);
  assert.equal(mmss(126.8), '02:06');
});

test('后期参数仅提交开关，关闭的开关不会被默认值重置', () => {
  assert.deepEqual(liveOptions(), { cleanup: true, denoise: true, beauty: true });
  const flags = { cleanup: false, denoise: true, beauty: false };
  assert.deepEqual(liveOptions({ ...flags, sourceAsset: 'raw.mp4', cues: [] }), flags);
});

test('视频导入拒绝空文件、超限和音频，支持无 MIME 的 MOV', () => {
  assert.match(liveVideoIssue({ type: 'video/mp4', size: 0 }), /空/);
  assert.match(liveVideoIssue({ type: 'video/webm', size: LIVE_MAX_BYTES + 1 }), /256/);
  assert.match(liveVideoIssue({ type: 'audio/mp4', size: 55 }), /带有声音/);
  assert.equal(liveVideoIssue({ type: '', name: 'take.MOV', size: 5 }), '');
  assert.equal(liveVideoIssue({ type: 'video/webm;codecs=vp8,opus', size: LIVE_MAX_BYTES }), '');
});

test('手机断线重试同一会话，按次轮询，不会重新创建二维码', async () => {
  const statuses = [{ status: 'waiting' }, null, { status: 'processing' }, { status: 'done', project: { id: 'a' } }];
  const seen = [];
  const result = await waitForLivePhone(async () => {
    const state = statuses.shift();
    if (!state) throw new TypeError('断线');
    return state;
  }, new AbortController().signal, Date.now() + 12000, s => seen.push(s), async () => {});
  assert.deepEqual(seen, ['waiting', 'offline', 'processing']);
  assert.equal(result.project.id, 'a');
  assert.equal(statuses.length, 0);
});

test('扫码到期处理等待状态，已提交的手机录像等服务器结果，离开后忽略旧回传', async () => {
  const controller = new AbortController();
  const poll = read => waitForLivePhone(read, controller.signal, Date.now() - 100, () => {}, async () => {});
  assert.equal((await poll(async () => ({ status: 'waiting' }))).status, 'error');
  const replies = [{ status: 'processing' }, { status: 'done' }];
  assert.equal((await poll(async () => replies.shift())).status, 'done');
  assert.equal(await poll(async () => { controller.abort(); return { status: 'done' }; }), undefined);
});

test('20 分钟内开始处理的手机录像，扫码到期后连接波动仍能获取结果', async () => {
  const expiresAt = 20 * 60_000;
  let now = expiresAt - 100;
  const seen = [];
  const replies = [{ status: 'processing' }, null, { status: 'done' }];
  const result = await waitForLivePhone(async () => {
    const reply = replies.shift();
    if (!reply) throw new Error('瞬断');
    return reply;
  }, new AbortController().signal, expiresAt, s => seen.push(s), async ms => { now += ms; }, () => now);
  assert.deepEqual(seen, ['processing', 'offline']);
  assert.equal(result.status, 'done');
});

test('持续处理或断线以首次处理状态起算，40 分钟后提示核对结果', async () => {
  assert.equal(LIVE_PROCESS_TIMEOUT_MS, 40 * 60_000);
  let now = 100;
  const result = await waitForLivePhone(async () => ({ status: 'processing' }),
    new AbortController().signal, 20 * 60_000, () => {},
    async () => { now += LIVE_PROCESS_TIMEOUT_MS / 2; }, () => now);
  assert.equal(now, 100 + LIVE_PROCESS_TIMEOUT_MS);
  assert.equal(result.status, 'error');
  assert.match(result.message, /处理超时/);
});
