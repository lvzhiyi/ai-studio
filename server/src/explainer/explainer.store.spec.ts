import { NotFoundException } from '@nestjs/common';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExplainerStore } from './explainer.store';
import type { ExplainerProject } from './explainer.types';

describe('ExplainerStore 单元测试', () => {
  const prevDir = process.env.EXPLAINER_DATA_DIR;
  let dir: string;
  let store: ExplainerStore;

  const validId1 = '11111111-1111-4111-8111-111111111111';
  const validId2 = '22222222-2222-4222-8222-222222222222';

  function makeProject(id: string, title = '测试项目'): ExplainerProject {
    const now = new Date().toISOString();
    return {
      id,
      owner: 'local',
      title,
      topic: '主题',
      mode: 'talking_head',
      targetDuration: 180,
      sourceUrls: [],
      segments: [],
      coverTitle: '封面',
      coverSubtitle: '',
      trimSilence: true,
      packaging: { hardSubtitles: true, subtitleStyle: 'plain', bgmPreset: 'none' },
      createdAt: now,
      updatedAt: now,
    };
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'studio-explainer-store-'));
    process.env.EXPLAINER_DATA_DIR = dir;
    store = new ExplainerStore();
  });

  afterEach(() => {
    if (prevDir === undefined) delete process.env.EXPLAINER_DATA_DIR;
    else process.env.EXPLAINER_DATA_DIR = prevDir;
    rmSync(dir, { recursive: true, force: true });
  });

  it('校验非法 owner 与非法项目 ID', () => {
    expect(() => store.list('../bad')).toThrow(NotFoundException);
    expect(() => store.get('local', 'bad-id')).toThrow(NotFoundException);
    expect(() => store.save('local', makeProject('bad-id'))).toThrow(NotFoundException);
    expect(() => store.remove('local', 'bad-id')).toThrow(NotFoundException);
  });

  it('空列表、损坏/非数组 JSON、保存更新排序与删除', () => {
    expect(store.list('local')).toEqual([]);
    expect(() => store.get('local', validId1)).toThrow(NotFoundException);
    expect(store.remove('local', validId1)).toBe(false);

    // 非数组 JSON 视为 []
    writeFileSync(join(dir, 'local.json'), '{}', 'utf8');
    expect(store.list('local')).toEqual([]);

    // 损坏 JSON 抛出异常
    writeFileSync(join(dir, 'local.json'), '{bad-json', 'utf8');
    expect(() => store.list('local')).toThrow();

    // 正常保存、更新、读取、删除
    writeFileSync(join(dir, 'local.json'), '[]', 'utf8');
    const saved1 = store.save('local', makeProject(validId1, '一'));
    const saved2 = store.save('local', makeProject(validId2, '二'));
    expect(saved1.title).toBe('一');
    expect(store.get('local', validId2).title).toBe('二');
    expect(store.list('local')).toHaveLength(2);

    expect(store.remove('local', validId1)).toBe(true);
    expect(store.list('local').map((p) => p.id)).toEqual([validId2]);
  });
});
