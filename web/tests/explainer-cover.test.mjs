import assert from 'node:assert/strict';
import test from 'node:test';
import { coverSettings, coverSources, prepareCover, switchCoverSource } from '../src/explainer-cover.ts';

const project = {
  id: 'demo',
  coverTitle: '省下 3 小时',
  coverSubtitle: '自动化实测',
  segments: [
    { id: 'hook', label: '开场', recordingAsset: 'intro.mp4', recordingHasVideo: true },
    { id: 'demo', label: '演示', recordingAsset: 'audio.wav', brollAsset: 'screen.png', brollKind: 'image' },
  ],
};

test('旧项目默认分身版和自动底图，保存封面无需提交脚本', () => {
  const draft = coverSettings(project);
  assert.deepEqual(prepareCover(project, draft), {
    coverTitle: '省下 3 小时', coverSubtitle: '自动化实测', themeAccent: 'lime',
    coverDesign: { template: 'portrait', source: 'auto', locked: false, highlight: '' },
  });
  assert.equal(project.coverDesign, undefined);
});

test('只列出可用底图，纯音频不能选作画面', () => {
  const media = { ...project, avatarImageAsset: 'portrait.png', hasCoverSource: true };
  assert.deepEqual(coverSources(media).map(item => item.value),
    ['auto', 'upload', 'portrait', 'recording:hook', 'broll:demo']);
  assert.deepEqual(coverSources({ segments: [] }).map(item => item.value), ['auto']);
});

test('切换底图去掉旧焦点，保留锁定和模板，主标题改写后不残留无效强调词', () => {
  const draft = coverSettings(project);
  draft.coverDesign = { ...draft.coverDesign, template: 'product', locked: true, highlight: ' 3 小时 ', focalPoint: { x: 0, y: 1 } };
  const next = prepareCover(project, switchCoverSource(draft, 'broll:demo'));
  assert.deepEqual(next.coverDesign, { template: 'product', source: 'broll:demo', locked: true, highlight: '3 小时' });
  assert.equal(prepareCover(project, { ...next, coverTitle: '改完标题' }).coverDesign.highlight, '');
  assert.deepEqual(draft.coverDesign.focalPoint, { x: 0, y: 1 });
});

test('已删除的来源回退自动选图，已锁定时要求明确换图', () => {
  const draft = coverSettings(project);
  draft.coverDesign = { ...draft.coverDesign, source: 'recording:demo', focalPoint: { x: 0.7, y: 0.4 } };
  assert.deepEqual(prepareCover(project, draft).coverDesign, coverSettings(project).coverDesign);
  draft.coverDesign.locked = true;
  assert.throws(() => prepareCover(project, draft), /已锁定/);
});

test('发布包上传首张底图时切换来源、清空焦点，不改原口播项目和发布草稿', () => {
  const draft = coverSettings(project);
  draft.coverDesign = { source: 'recording:hook', template: 'product', highlight: '3 小时', locked: true, focalPoint: { x: 0.8, y: 0.7 } };
  const saved = prepareCover(project, draft, true);
  assert.deepEqual(saved.coverDesign, { source: 'upload', template: 'product', highlight: '3 小时', locked: true });
  assert.deepEqual(draft.coverDesign.focalPoint, { x: 0.8, y: 0.7 });
  assert.equal(draft.coverDesign.source, 'recording:hook');
  assert.equal(project.hasCoverSource, undefined);
  assert.equal(project.coverDesign, undefined);
});

test('封面主标题为空时以当前作品标题判断有效强调词，编辑保持在发布包内', () => {
  const source = { ...project, title: '一分钟学会手绘', coverTitle: '' };
  const draft = coverSettings(source);
  assert.equal(draft.coverTitle, source.title);
  draft.coverTitle = ' ';
  draft.coverDesign.highlight = ' 一分钟 ';
  draft.themeAccent = 'amber';
  const saved = prepareCover(source, draft);
  assert.equal(saved.coverTitle, source.title);
  assert.equal(saved.coverDesign.highlight, '一分钟');
  assert.equal(saved.themeAccent, 'amber');
  assert.equal(source.coverTitle, '');
  assert.equal(source.themeAccent, undefined);
});
