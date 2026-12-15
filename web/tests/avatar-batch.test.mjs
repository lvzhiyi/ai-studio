import assert from 'node:assert/strict';
import test from 'node:test';
import { planAvatarBatch } from '../src/avatar-batch.ts';

const clips = ['hook', 'agenda', 'intro', 'demo1', 'demo2', 'pitfall', 'cta']
  .map(id => ({ id, recordingHasVideo: true }));
const issues = clips.slice(2, 6).map(seg => ({ segId: seg.id, reason: '本地配音' }));

test('7 段已有视频，仅重配和重做第 3 至 6 段，保留首两段及结尾', () => {
  const plan = planAvatarBatch(clips, issues);
  assert.deepEqual(plan.revoiceIds, ['intro', 'demo1', 'demo2', 'pitfall']);
  assert.deepEqual(plan.videos.map(s => s.id), plan.revoiceIds);
  assert.equal(plan.preservedCount, 3);
});

test('匹配但还没有视频的段落首次生成，保留它的原配音', () => {
  const first = { ...clips[0], recordingHasVideo: false };
  const plan = planAvatarBatch([first, ...clips.slice(1)], issues);
  assert.deepEqual(plan.videos, [first, ...clips.slice(2, 6)]);
  assert.equal(plan.revoiceIds.includes(first.id), false);
  assert.equal(plan.preservedCount, 2);
});

test('只处理选中范围内的段落，按项目顺序生成，不重复提交', () => {
  const plan = planAvatarBatch(clips.slice(1, 4), [...issues].reverse().concat(issues));
  assert.deepEqual(plan.revoiceIds, ['intro', 'demo1']);
  assert.deepEqual(plan.videos, clips.slice(2, 4));
  assert.equal(planAvatarBatch([clips[2]], issues).videos.length, 1);
});

test('无差异或选择沿用原配音时保留原有生成范围', () => {
  const full = planAvatarBatch(clips);
  assert.deepEqual(full.revoiceIds, []);
  assert.deepEqual(full.videos, clips);
  assert.equal(full.preservedCount, 0);
});
