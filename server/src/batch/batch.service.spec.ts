import { BadRequestException, ConflictException, HttpException, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StudioEngineAdapter } from '../agent/studio-engine.adapter';
import { DANCE_MOTION_MODELS } from '../dance/dance-clone.controller';
import { DanceCloneStore } from '../dance/dance-clone.store';
import { DancePoolStore } from '../dance/dance-pool.store';
import type { LlmService } from '../llm/llm.service';
import type { ModelSettings } from '../llm/model-settings';
import type { AutopilotService } from '../vlog/autopilot.service';
import { IdempotencyStore } from '../vlog/idempotency.store';
import { VlogStore, type Character } from '../vlog/vlog.store';
import { BatchService } from './batch.service';
import { BatchStore } from './batch.store';

describe('BatchService 单元测试（校验、调度、重试与状态聚合）', () => {
  const owner = 'local';
  const projectId1 = '11111111-1111-4111-8111-111111111111';
  const projectId2 = '22222222-2222-4222-8222-222222222222';
  const poolId = '33333333-3333-4333-8333-333333333333';
  const danceId = '44444444-4444-4444-8444-444444444444';
  const charA = 'a'.repeat(32);
  const sceneA = 'c'.repeat(32);
  const role: Character = {
    id: charA,
    name: '林夏',
    look: '短发',
    voice: 'Vivian',
    emotion: 'calm',
    portrait: '/files/p.png',
  };

  let dir: string;
  let config: ConfigService;
  let batchStore: BatchStore;
  let vlogStore: VlogStore;
  let danceStore: DanceCloneStore;
  let dancePoolStore: DancePoolStore;
  let idempotency: IdempotencyStore;
  let autopilot: {
    get: jest.Mock;
    start: jest.Mock;
    retryFailed: jest.Mock;
  };
  let engine: {
    characters: jest.Mock;
    scenes: jest.Mock;
    listDanceOutfits: jest.Mock;
    promoteDancePoolItem: jest.Mock;
    danceMedia: jest.Mock;
    uploadDanceReference: jest.Mock;
    generateDanceFrame: jest.Mock;
    submitDanceMotion: jest.Mock;
    submitDanceCompose: jest.Mock;
    previewStatus: jest.Mock;
  };
  let llm: { streamText: jest.Mock };
  let models: { videoMaxDuration: jest.Mock };
  let service: BatchService;
  let warnSpy: jest.SpiedFunction<Logger['warn']>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'studio-batch-unit-'));
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    config = new ConfigService({
      BATCH_DATA_DIR: join(dir, 'batches'),
      VLOG_DATA_DIR: join(dir, 'vlog'),
      DANCE_DATA_DIR: join(dir, 'dance'),
      DANCE_POOL_DATA_DIR: join(dir, 'pool'),
      BATCH_POLL_MS: '60000',
      BATCH_MAX_RETRIES: '1',
      BATCH_RETRY_BASE_MS: '5',
      BATCH_RETRY_JITTER_RATIO: '0',
    });
    batchStore = new BatchStore(config);
    vlogStore = new VlogStore(config);
    danceStore = new DanceCloneStore(config);
    dancePoolStore = new DancePoolStore(config);
    idempotency = new IdempotencyStore(config);
    autopilot = {
      get: jest.fn(),
      start: jest.fn(),
      retryFailed: jest.fn(),
    };
    engine = {
      characters: jest.fn().mockResolvedValue([role]),
      scenes: jest.fn().mockResolvedValue([{ id: sceneA, name: '阳台', description: '阳光木地板' }]),
      listDanceOutfits: jest.fn().mockResolvedValue({ items: [] }),
      promoteDancePoolItem: jest.fn(),
      danceMedia: jest.fn(),
      uploadDanceReference: jest.fn(),
      generateDanceFrame: jest.fn(),
      submitDanceMotion: jest.fn(),
      submitDanceCompose: jest.fn(),
      previewStatus: jest.fn(),
    };
    llm = { streamText: jest.fn().mockReturnValue(null) };
    models = { videoMaxDuration: jest.fn().mockReturnValue(10) };

    service = new BatchService(
      config,
      batchStore,
      vlogStore,
      autopilot as unknown as AutopilotService,
      danceStore,
      dancePoolStore,
      engine as unknown as StudioEngineAdapter,
      llm as unknown as LlmService,
      models as unknown as ModelSettings,
      idempotency,
    );
  });

  afterEach(async () => {
    service.onModuleDestroy();
    await new Promise((r) => setImmediate(r));
    warnSpy.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  it('validateCreateBody 覆盖非法输入与三类批量任务参数校验分支', async () => {
    await expect(service.create(owner, { kind: 'unknown' })).rejects.toBeInstanceOf(BadRequestException);

    // vlog_topics 校验
    await expect(service.create(owner, { kind: 'vlog_topics', projectId: 'bad-id' })).rejects.toThrow('目标 Vlog');
    await expect(service.create(owner, { kind: 'vlog_topics', projectId: projectId1, topics: [] })).rejects.toThrow('1–50 条选题');
    await expect(service.create(owner, {
      kind: 'vlog_topics',
      projectId: projectId1,
      topics: Array.from({ length: 51 }, (_, i) => ({ topic: `t${i}` })),
    })).rejects.toThrow('1–50 条选题');
    await expect(service.create(owner, {
      kind: 'vlog_topics',
      projectId: projectId1,
      topics: [{ topic: '   ' }],
    })).rejects.toThrow('文字格式不正确');

    // vlog_template 校验
    await expect(service.create(owner, { kind: 'vlog_template', projectIds: [] })).rejects.toThrow('1–50 个目标频道');
    await expect(service.create(owner, { kind: 'vlog_template', projectIds: ['bad'] })).rejects.toThrow('频道项目 ID');

    // dance_variants 校验
    await expect(service.create(owner, { kind: 'dance_variants' })).rejects.toThrow('二选一');
    await expect(service.create(owner, {
      kind: 'dance_variants',
      sourcePoolItemId: poolId,
      sourceDanceProjectId: danceId,
    })).rejects.toThrow('二选一');
    await expect(service.create(owner, {
      kind: 'dance_variants',
      sourcePoolItemId: poolId,
      variants: [],
    })).rejects.toThrow('1–50 组');
    await expect(service.create(owner, {
      kind: 'dance_variants',
      sourcePoolItemId: poolId,
      variants: [{ characterId: charA }],
      motionModel: 'invalid-model',
    })).rejects.toThrow('不支持的动作驱动模型');
    await expect(service.create(owner, {
      kind: 'dance_variants',
      sourcePoolItemId: poolId,
      variants: [{ characterId: charA }],
      characterOrientation: 'side',
    })).rejects.toThrow('characterOrientation');
    await expect(service.create(owner, {
      kind: 'dance_variants',
      sourcePoolItemId: poolId,
      variants: [{ characterId: charA }],
      keepAudio: 'mute',
    })).rejects.toThrow('keepAudio');
    await expect(service.create(owner, {
      kind: 'dance_variants',
      sourcePoolItemId: poolId,
      variants: [{ characterId: 'bad' }],
    })).rejects.toThrow('第 1 组角色 ID');
    await expect(service.create(owner, {
      kind: 'dance_variants',
      sourcePoolItemId: poolId,
      variants: [{ characterId: charA, sceneId: 'bad' }],
    })).rejects.toThrow('第 1 组场景 ID');
    await expect(service.create(owner, {
      kind: 'dance_variants',
      sourcePoolItemId: poolId,
      variants: [{ characterId: charA, outfitId: 'x'.repeat(201) }],
    })).rejects.toThrow('第 1 组服装 ID');
  });

  it('创建三类批量任务全字段分支、列表筛选与删除保护', async () => {
    const p1 = vlogStore.create(owner, '频道一', role);
    const p2 = vlogStore.create(owner, '频道二', role);
    const noRoleProj = vlogStore.create(owner, '无角色频道', { ...role, id: 'b'.repeat(32) });

    // vlog_topics 缺角色
    await expect(service.create(owner, {
      kind: 'vlog_topics',
      projectId: noRoleProj.id,
      topics: [{ topic: '测试' }],
    })).rejects.toBeInstanceOf(NotFoundException);

    // vlog_template 缺角色
    await expect(service.create(owner, {
      kind: 'vlog_template',
      projectIds: [p1.id, noRoleProj.id],
      topic: '同主题',
    })).rejects.toBeInstanceOf(NotFoundException);

    // 完整创建 vlog_topics（抑制后台 advance）
    const advSpy = jest.spyOn(service, 'advance').mockImplementation(async (_o, id) => {
      return service.get(owner, id);
    });

    const topicsBatch = await service.create(owner, {
      kind: 'vlog_topics',
      title: '自定义批量选题',
      projectId: p1.id,
      segmentMode: 'standard',
      sceneId: sceneA,
      webhookUrl: 'http://127.0.0.1/hook',
      topics: [{
        topic: '早起咖啡',
        story: '手冲咖啡与阳光',
        sceneId: sceneA,
        segmentMode: 'single',
        publishMeta: { title: '发布标题', tags: ['日常'] },
      }],
    });
    expect(topicsBatch.kind).toBe('vlog_topics');
    expect(topicsBatch.items).toHaveLength(1);

    const tplBatch = await service.create(owner, {
      kind: 'vlog_template',
      projectIds: [p1.id, p1.id, p2.id],
      topic: '周末公园',
      story: '散步故事',
      segmentMode: 'auto',
      sceneId: sceneA,
      publishMeta: { title: '矩阵发布' },
      webhookUrl: 'http://127.0.0.1/hook',
    });
    expect(tplBatch.items).toHaveLength(2);

    // dance_variants 未就绪素材/缺参考视频校验
    const unreadyPool = dancePoolStore.create(owner, {
      title: '未就绪',
      sourceType: 'url',
      status: 'pending',
    });
    await expect(service.create(owner, {
      kind: 'dance_variants',
      sourcePoolItemId: unreadyPool.id,
      variants: [{ characterId: charA }],
    })).rejects.toThrow('已就绪的选材素材');

    const baseDance = {
      characterId: charA,
      characterName: '林夏',
      motionModel: DANCE_MOTION_MODELS[0],
      characterOrientation: 'video' as const,
      keepAudio: 'reference' as const,
      framePromptA: 'p',
      motionPrompt: '',
      coverTitle: '封面',
      coverSubtitle: '',
    };

    const emptyDance = danceStore.create(owner, { ...baseDance, title: '空项目' });
    await expect(service.create(owner, {
      kind: 'dance_variants',
      sourceDanceProjectId: emptyDance.id,
      variants: [{ characterId: charA }],
    })).rejects.toThrow('尚未上传参考视频');

    const readyDance = danceStore.create(owner, {
      ...baseDance,
      title: '已上传参考',
      reference: {
        durationSec: 5, width: 720, height: 1280, fps: 30, hasAudio: true, warnings: [],
        uploadedAt: new Date().toISOString(),
      },
    });
    const danceBatch = await service.create(owner, {
      kind: 'dance_variants',
      title: '全字段复刻',
      sourceDanceProjectId: readyDance.id,
      motionModel: DANCE_MOTION_MODELS[0],
      characterOrientation: 'image',
      keepAudio: 'none',
      framePromptA: '自定义首帧提示',
      motionPrompt: '轻快挥手',
      useReferenceFirst: false,
      usePortrait: false,
      useScene: false,
      variants: [{
        characterId: charA,
        sceneId: sceneA,
        outfitId: 'casual/01.png',
        title: '林夏变体',
        framePromptA: '变体首帧',
        motionPrompt: '变体动作',
        coverTitle: '封面主标',
        coverSubtitle: '副标',
      }],
    });
    expect(danceBatch.kind).toBe('dance_variants');
    advSpy.mockRestore();

    // list 筛选与 remove 冲突
    expect((await service.list(owner, { kind: 'vlog_template' }))).toHaveLength(1);
    expect((await service.list(owner, { status: 'succeeded' }))).toHaveLength(0);
    await expect(service.remove(owner, topicsBatch.id)).rejects.toBeInstanceOf(ConflictException);
  });

  it('tick()、retryFailed()（含未知 item、Vlog 有无 taskId、Dance 失败重置）与 refreshBatchRecord 边界', async () => {
    // 创建一个 dance_variants 失败批次以覆盖 resetFailedDanceItem + retryFailed + summarizeItems(partial_failed)
    const baseDance = {
      characterId: charA,
      characterName: '林夏',
      motionModel: DANCE_MOTION_MODELS[0],
      characterOrientation: 'video' as const,
      keepAudio: 'reference' as const,
      framePromptA: 'p',
      motionPrompt: '',
      coverTitle: '封面',
      coverSubtitle: '',
    };
    const baseCfg = {
      title: '变体',
      motionModel: DANCE_MOTION_MODELS[0],
      characterOrientation: 'video' as const,
      keepAudio: 'reference' as const,
      framePromptA: 'p',
      motionPrompt: '',
      coverTitle: '封面',
      coverSubtitle: '',
      useReferenceFirst: true,
      usePortrait: true,
      useScene: true,
    };
    const danceProj = danceStore.create(owner, {
      ...baseDance,
      title: '子复刻项目',
      reference: { durationSec: 5, width: 720, height: 1280, fps: 30, hasAudio: true, warnings: [], uploadedAt: new Date().toISOString() },
    });
    danceProj.jobs = { frameA: 'jf', motionA: 'jm', compose: 'jc' };
    danceStore.save(owner, danceProj);
    const now = new Date().toISOString();
    const batch = batchStore.create(owner, {
      kind: 'dance_variants',
      title: '混合状态批次',
      sourceDanceProjectId: danceProj.id,
      items: [
        {
          id: 'item-ok',
          index: 0,
          label: '成功项',
          status: 'succeeded',
          stage: 'succeeded',
          progress: 100,
          retryCount: 0,
          updatedAt: now,
        },
        {
          id: 'item-fail',
          index: 1,
          label: '失败项',
          status: 'failed',
          stage: 'failed',
          progress: 45,
          danceProjectId: danceProj.id,
          characterId: charA,
          error: '生成失败',
          retryCount: 0,
          updatedAt: now,
          pendingDanceConfig: {
            ...baseCfg,
            failedStage: 'frameA',
            attempts: 1,
            nextRetryAt: now,
          },
        },
      ],
    });

    await expect(service.retryFailed(owner, batch.id, ['missing-id'])).rejects.toBeInstanceOf(BadRequestException);
    const noRetry = await service.retryFailed(owner, batch.id, ['item-ok']);
    expect(noRetry.retriedItemIds).toEqual([]);
    expect(noRetry.batch.status).toBe('partial_failed');

    // motionA / compose 分支覆盖
    const proj2 = danceStore.create(owner, { ...baseDance, title: '子项目2' });
    proj2.jobs = { motionA: 'jm2', compose: 'jc2' };
    danceStore.save(owner, proj2);
    const batch2 = batchStore.create(owner, {
      kind: 'dance_variants',
      title: '二阶段失败',
      sourceDanceProjectId: danceProj.id,
      items: [
        {
          id: 'i-motion',
          index: 0,
          label: 'motion失败',
          status: 'failed',
          progress: 60,
          danceProjectId: proj2.id,
          retryCount: 0,
          updatedAt: now,
          pendingDanceConfig: {
            ...baseCfg,
            failedStage: 'motionA',
          },
        },
        {
          id: 'i-compose',
          index: 1,
          label: 'compose失败',
          status: 'failed',
          progress: 85,
          danceProjectId: 'missing-dance-id',
          retryCount: 0,
          updatedAt: now,
          pendingDanceConfig: {
            ...baseCfg,
            failedStage: 'compose',
          },
        },
      ],
    });

    const advSpy = jest.spyOn(service, 'advance').mockResolvedValue(await service.get(owner, batch2.id));
    const retriedDance = await service.retryFailed(owner, batch.id, ['item-fail']);
    expect(retriedDance.retriedItemIds).toEqual(['item-fail']);
    expect(danceStore.get(owner, danceProj.id).jobs.frameA).toBeUndefined();

    const retriedDance2 = await service.retryFailed(owner, batch2.id);
    expect(retriedDance2.retriedItemIds).toEqual(['i-motion', 'i-compose']);
    expect(danceStore.get(owner, proj2.id).jobs.motionA).toBeUndefined();
    advSpy.mockRestore();

    // vlog_topics: refreshBatchRecord (waiting_portrait / exporting / totalShots=0 / missing task) + retryFailed
    const vlogProj = vlogStore.create(owner, '频道A', role);
    const vlogBatch = batchStore.create(owner, {
      kind: 'vlog_topics',
      title: 'Vlog 失败重试',
      projectId: vlogProj.id,
      items: [
        {
          id: 'v-with-task',
          index: 0,
          label: '有任务',
          status: 'running',
          progress: 10,
          projectId: vlogProj.id,
          autopilotTaskId: 'task-1',
          retryCount: 0,
          updatedAt: now,
        },
        {
          id: 'v-no-task',
          index: 1,
          label: '无任务',
          status: 'failed',
          progress: 0,
          projectId: vlogProj.id,
          retryCount: 0,
          updatedAt: now,
        },
      ],
    });

    autopilot.get.mockImplementation((_o: string, tid: string) => {
      if (tid === 'task-1') {
        return {
          id: 'task-1',
          phase: 'exporting',
          progress: { doneShots: 0, totalShots: 0 },
          updatedAt: now,
        };
      }
      throw new NotFoundException('missing');
    });
    const listView = await service.list(owner);
    expect(listView.length).toBeGreaterThanOrEqual(3);

    autopilot.get.mockImplementation(() => {
      throw new NotFoundException('missing');
    });
    const refreshedVlog = await service.get(owner, vlogBatch.id);
    expect(refreshedVlog.items[0]).toMatchObject({ status: 'failed', error: '关联的自动出片任务不存在' });

    const advVlogSpy = jest.spyOn(service, 'advance').mockResolvedValue(refreshedVlog);
    autopilot.retryFailed.mockResolvedValue({ id: 'task-1' });
    const retriedVlog = await service.retryFailed(owner, vlogBatch.id);
    expect(retriedVlog.retriedItemIds).toEqual(['v-with-task', 'v-no-task']);
    expect(autopilot.retryFailed).toHaveBeenCalledWith(owner, 'task-1');
    advVlogSpy.mockRestore();

    // tick() 正常推进、异常捕获与 abort 提前退出
    const advTickSpy = jest.spyOn(service, 'advance').mockRejectedValueOnce(new HttpException('boom', 502));
    batchStore.create(owner, {
      kind: 'vlog_topics',
      title: '待推进',
      projectId: vlogProj.id,
      items: [{ id: 'q1', index: 0, label: 'q', status: 'queued', progress: 0, retryCount: 0, updatedAt: now }],
    });
    await service.tick();
    expect(warnSpy).toHaveBeenCalledWith('Batch 后台推进异常，将在下一周期重试');
    advTickSpy.mockRestore();

    service.onModuleDestroy();
    await service.tick();
  });

  it('advanceDanceBatch 异常描述覆盖 describeError 各分支', async () => {
    const now = new Date().toISOString();
    const errBatch = batchStore.create(owner, {
      kind: 'dance_variants',
      title: '错因测试',
      sourcePoolItemId: poolId,
      items: [{
        id: 'd-err',
        index: 0,
        label: '变体',
        status: 'queued',
        progress: 0,
        characterId: charA,
        retryCount: 0,
        updatedAt: now,
        pendingDanceConfig: {
          title: '变体',
          motionModel: DANCE_MOTION_MODELS[0],
          characterOrientation: 'video',
          keepAudio: 'reference',
          framePromptA: 'p',
          motionPrompt: '',
          coverTitle: '封面',
          coverSubtitle: '',
          useReferenceFirst: true,
          usePortrait: true,
          useScene: true,
        },
      }],
    });
    engine.promoteDancePoolItem.mockRejectedValue(Object.assign(new Error('rate'), { status: 429 }));
    const res1 = await service.advance(owner, errBatch.id);
    expect(res1.items[0].status).toBe('failed');
    expect(res1.items[0].error).toContain('Error:429');

    // 非对象错误分支 & code 错误分支
    const errBatch2 = batchStore.create(owner, {
      kind: 'dance_variants',
      title: '错因测试2',
      sourcePoolItemId: poolId,
      items: [{
        id: 'd-err2',
        index: 0,
        label: '变体2',
        status: 'queued',
        progress: 0,
        characterId: charA,
        retryCount: 0,
        updatedAt: now,
        pendingDanceConfig: {
          title: '变体',
          motionModel: DANCE_MOTION_MODELS[0],
          characterOrientation: 'video',
          keepAudio: 'reference',
          framePromptA: 'p',
          motionPrompt: '',
          coverTitle: '封面',
          coverSubtitle: '',
          useReferenceFirst: true,
          usePortrait: true,
          useScene: true,
        },
      }],
    });
    engine.promoteDancePoolItem.mockRejectedValueOnce('raw-string-error');
    const res2 = await service.advance(owner, errBatch2.id);
    expect(res2.items[0].error).toContain('UnknownError');
  });
});
