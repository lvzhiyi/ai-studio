import { EngineStoryboard } from './engine-port';
import { RunStore } from './run-store';
import { ConfigService } from '@nestjs/config';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const story = 'STORY_SECRET_不要出现在查询结果里';

function input(file = 'agent-draft', step?: 'images') {
  return {
    story,
    characters: [{ name: '林夏', appearance: '短发' }],
    title: '雨夜',
    file,
    step,
  };
}

describe('RunStore', () => {
  it('创建和读取都不带故事正文', () => {
    const store = new RunStore();
    const created = store.create(input('第一集', 'images'));
    expect(created).toMatchObject({
      status: 'created',
      title: '雨夜',
      file: '第一集.json',
      step: 'images',
      tools: [],
      shotCount: null,
      job: null,
      storyboard: null,
    });
    expect(JSON.stringify(created)).not.toContain('STORY_SECRET');
    expect(JSON.stringify(store.get(created.id))).not.toContain('STORY_SECRET');
    expect(store.get('missing')).toBeUndefined();
  });

  it('非法文件名退回默认名；结束后丢掉原文，保留分镜产物', () => {
    const store = new RunStore();
    const created = store.create(input('../secret'));
    expect(created.file).toBe(`agent-run-${created.id}.json`);
    expect(store.create(input('')).file).not.toBe(created.file);
    expect(store.tryStart(created.id)).toBe('started');
    expect(store.tryStart(created.id)).toBe('conflict');
    expect(store.tryStart('missing')).toBe('missing');

    const storyboard: EngineStoryboard = {
      title: '雨夜',
      defaults: { voice: 'Vivian' },
      characters: {},
      shots: [{ id: 1, image: '画面', characters: [], line: '', duration: 3, motion: '运镜：固定' }],
    };
    store.noteTools(created.id, [{ name: 'draft_storyboard', ok: true, summary: '解析出 1 个镜头' }]);
    expect(store.get(created.id)?.tools).toHaveLength(1);

    store.finish(created.id, {
      status: 'succeeded',
      tools: [{ name: 'engine_handoff', ok: true, summary: '已交给引擎' }],
      storyboard,
      job: { id: 'job-1', status: 'queued', step: 'images' },
      file: created.file,
    });
    const view = store.get(created.id);
    expect(view).toMatchObject({
      status: 'succeeded',
      shotCount: 1,
      job: { id: 'job-1', step: 'images' },
      storyboard,
    });
    expect(store.readInput(created.id)?.story).toBe('');
    expect(JSON.stringify(view)).not.toContain('STORY_SECRET');
    expect(store.tryStart(created.id)).toBe('conflict');
  });

  it('重启保留已产生的分镜和预览提交身份，不重复创建或提交', () => {
    const dir = mkdtempSync(join(tmpdir(), 'studio-run-store-'));
    try {
      const config = new ConfigService({ RUN_DATA_DIR: dir });
      const first = new RunStore(config);
      const run = first.create(input(''));
      expect(first.create(input(''), run.id)).toEqual(run);
      first.tryStart(run.id);
      const storyboard: EngineStoryboard = { title: '雨夜', defaults: { voice: 'Vivian' }, characters: {}, shots: [] };
      first.noteTools(run.id, [{ name: 'draft_storyboard', ok: true, summary: '已拆分镜' }], storyboard);

      const second = new RunStore(config);
      expect(second.pending()[0]).toMatchObject({ id: run.id, status: 'created', storyboard });
      second.tryStart(run.id);
      second.finish(run.id, { status: 'succeeded', tools: [], storyboard });
      const preview = second.requestPreview(run.id).preview!;
      expect(readFileSync(join(dir, `${run.id}.json`), 'utf8')).not.toContain(story);

      const third = new RunStore(config);
      expect(third.pending()[0].preview).toEqual(preview);
      expect(third.requestPreview(run.id).preview).toEqual(preview);
      third.updatePreview(run.id, { ...preview, status: 'failed' });
      const retry = third.requestPreview(run.id, preview.requestId).preview!;
      expect(retry.requestId).not.toBe(preview.requestId);
      expect(third.requestPreview(run.id, preview.requestId).preview).toEqual(retry);
      expect(third.updatePreview(run.id, { ...preview, status: 'succeeded' }).preview).toEqual(retry);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('执行中不能编辑或删除，结束后编辑可重新确认，删除失败可重试', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'studio-run-remove-'));
    try {
      const config = new ConfigService({ RUN_DATA_DIR: dir });
      const store = new RunStore(config);
      const run = store.create(input(''));
      store.finish(run.id, { status: 'succeeded', tools: [] });
      const preview = store.requestPreview(run.id).preview!;
      const purge = jest.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined);
      await expect(store.remove(run.id, purge)).rejects.toMatchObject({ status: 409 });
      expect(purge).not.toHaveBeenCalled();
      store.updatePreview(run.id, { ...preview, status: 'succeeded' });
      await expect(store.edit(run.id, async () => true)).resolves.toBe(true);
      expect(store.get(run.id)?.preview).toBeNull();
      await expect(store.remove(run.id, purge)).rejects.toThrow('offline');
      expect(new RunStore(config).get(run.id)).toBeDefined();
      await store.remove(run.id, purge);
      expect(new RunStore(config).get(run.id)).toBeUndefined();
      await expect(store.remove(run.id, purge)).rejects.toMatchObject({ status: 404 });
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
