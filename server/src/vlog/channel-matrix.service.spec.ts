import { ConfigService } from '@nestjs/config';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StudioEngineAdapter } from '../agent/studio-engine.adapter';
import type { AutopilotService } from '../vlog/autopilot.service';
import { ChannelMatrixService } from './channel-matrix.service';
import { VlogStore, type Character } from './vlog.store';

describe('ChannelMatrixService 单元测试', () => {
  const owner = 'local';
  const role: Character = {
    id: 'a'.repeat(32),
    name: '林夏',
    look: '短发',
    voice: 'Vivian',
    emotion: 'calm',
    portrait: null,
  };

  let dir: string;
  let store: VlogStore;
  let autopilot: { listByOwner: jest.Mock };
  let engine: { previewStatus: jest.Mock };
  let service: ChannelMatrixService;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'studio-matrix-unit-'));
    store = new VlogStore(new ConfigService({ VLOG_DATA_DIR: dir }));
    autopilot = { listByOwner: jest.fn().mockReturnValue([]) };
    engine = { previewStatus: jest.fn().mockResolvedValue(null) };
    service = new ChannelMatrixService(
      store,
      autopilot as unknown as AutopilotService,
      engine as unknown as StudioEngineAdapter,
    );
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('聚合多状态频道、同步未结算导出任务并支持多条件过滤', async () => {
    const pActive = store.create(owner, '活跃频道', role, {
      niche: '城市记录',
      platforms: ['douyin', 'xiaohongshu'],
      language: 'zh',
      cadenceDays: 3,
      status: 'active',
    });
    const pPaused = store.create(owner, '暂停频道', role, {
      niche: '暂停测试',
      platforms: ['bilibili'],
      language: 'zh',
      cadenceDays: 7,
      status: 'paused',
    });

    const makeBeat = () => [{
      type: 'selfie' as const,
      seconds: 4,
      transition: 'cut' as const,
      scene: '街道',
      detail: '',
      action: '走过',
      line: '台词',
      sound: '环境音',
      continuity: '',
    }];

    const epOk = store.addEpisode(owner, pActive.id, {
      topic: '第1期已结算',
      beats: makeBeat(),
      event: 'ok',
      source: 'demo',
      snapshot: { character: role, diary: { version: 0, entries: [] } },
    });
    store.updateRender(owner, pActive.id, epOk.id, {
      shots: {},
      export: { jobId: 'job-ok', requestId: 'req-ok' },
    });

    const epRun = store.addEpisode(owner, pActive.id, {
      topic: '第2期运行中',
      beats: makeBeat(),
      event: 'run',
      source: 'demo',
      snapshot: { character: role, diary: { version: 0, entries: [] } },
    });
    store.updateRender(owner, pActive.id, epRun.id, {
      shots: {},
      export: { jobId: 'job-run', requestId: 'req-run' },
    });

    const epFail = store.addEpisode(owner, pActive.id, {
      topic: '第3期失败',
      beats: makeBeat(),
      event: 'fail',
      source: 'demo',
      snapshot: { character: role, diary: { version: 0, entries: [] } },
    });
    store.updateRender(owner, pActive.id, epFail.id, {
      shots: {},
      export: { jobId: 'job-fail', requestId: 'req-fail' },
    });

    store.addEpisode(owner, pPaused.id, {
      topic: '草稿期',
      beats: makeBeat(),
      event: 'draft',
      source: 'demo',
      snapshot: { character: role, diary: { version: 0, entries: [] } },
    });

    engine.previewStatus.mockImplementation(async (jobId: string) => {
      if (jobId === 'job-ok') return { id: jobId, status: 'succeeded', stage: null, progress: null };
      if (jobId === 'job-run') return { id: jobId, status: 'running', stage: null, progress: null };
      if (jobId === 'job-fail') return { id: jobId, status: 'failed', stage: null, progress: null };
      return null;
    });

    const all = await service.overview(owner);
    expect(all.channels).toHaveLength(2);
    const activeItem = all.channels.find((c) => c.projectId === pActive.id)!;
    expect(activeItem.stats.completedEpisodes).toBe(1);
    expect(activeItem.stats.inProgressEpisodes).toBe(1);
    expect(activeItem.stats.failedEpisodes).toBe(1);
    expect(activeItem.quickProduceContext.latestFailedEpisodeId).toBe(epFail.id);
    expect(activeItem.latestFilm?.episodeId).toBe(epOk.id);

    const pausedItem = all.channels.find((c) => c.projectId === pPaused.id)!;
    expect(pausedItem.alertLevel).toBe('paused');
    expect(pausedItem.stats.draftEpisodes).toBe(1);

    // 过滤分支
    expect((await service.overview(owner, { platform: 'bilibili' })).channels).toHaveLength(1);
    expect((await service.overview(owner, { status: 'active' })).channels).toHaveLength(1);
    expect((await service.overview(owner, { alertLevel: 'paused' })).channels).toHaveLength(1);
  });
});
