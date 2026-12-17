import type { ExplainerStore } from '../explainer/explainer.store';
import { BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StudioEngineAdapter } from '../agent/studio-engine.adapter';
import { BudgetExceededException } from '../cost/cost.types';
import type { DanceCloneStore } from '../dance/dance-clone.store';
import { UpstreamError, type LlmService } from '../llm/llm.service';
import type { VlogStore } from '../vlog/vlog.store';
import { PlatformSpecValidator } from './platform-spec.validator';
import { PublishPackStore } from './publish-pack.store';
import type { PublishScheduleService } from './publish-schedule.service';
import { PublishService } from './publish.service';

describe('PublishService 单元测试（变体管理、文案适配、打包与边界校验）', () => {
  const owner = 'local';
  const projId = '11111111-1111-4111-8111-111111111111';

  let dir: string;
  let store: PublishPackStore;
  let validator: PlatformSpecValidator;
  let engine: {
    publishFile: jest.Mock;
    previewStatus: jest.Mock;
    probeMedia: jest.Mock;
    adaptMediaCover: jest.Mock;
    transcodeMediaSpec: jest.Mock;
    checkMediaSpec: jest.Mock;
  };
  let llm: { streamText: jest.Mock };
  let schedule: {
    assertAccountMatchesPlatform: jest.Mock;
    assertNoScheduleCollision: jest.Mock;
    markRemindersCompleted: jest.Mock;
  };
  let service: PublishService;
  let warnSpy: jest.SpiedFunction<Logger['warn']>;

  function createSamplePack() {
    return store.create(owner, {
      title: '橘座早饭日常',
      source: {
        kind: 'vlog',
        projectId: projId,
        episodeId: '22222222-2222-4222-8222-222222222222',
        sourceTitle: '橘座日记',
        sourceUpdatedAt: '2026-12-15T00:00:00.000Z',
      },
      rawMeta: {
        caption: '今天橘座准时催早饭。',
        hashtags: ['萌宠', '橘猫'],
        coverTitle: '橘座催饭',
        coverSubtitle: '日常记录',
      },
      masterAssets: [
        {
          id: 'vid-master',
          role: 'master_video',
          relPath: 'vlog/v1/final.mp4',
          mimeType: 'video/mp4',
          width: 1080,
          height: 1920,
          durationSec: 20,
          fps: 30,
          sizeBytes: 4096,
        },
        {
          id: 'aud-master',
          role: 'audio',
          relPath: 'vlog/v1/audio.m4a',
          mimeType: 'audio/mp4',
          durationSec: 20,
          sizeBytes: 1024,
        },
        {
          id: 'cov-master',
          role: 'cover',
          relPath: 'vlog/v1/cover.png',
          mimeType: 'image/png',
          ratio: '3:4',
          width: 1080,
          height: 1440,
          sizeBytes: 2048,
        },
      ],
      variants: [],
      status: 'draft',
    });
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'studio-pub-svc-'));
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    store = new PublishPackStore(new ConfigService({ PUBLISH_DATA_DIR: dir }));
    validator = new PlatformSpecValidator();
    engine = {
      publishFile: jest.fn(),
      previewStatus: jest.fn(),
      probeMedia: jest.fn(),
      adaptMediaCover: jest.fn(),
      transcodeMediaSpec: jest.fn(),
      checkMediaSpec: jest.fn(),
    };
    llm = { streamText: jest.fn().mockReturnValue(null) };
    schedule = {
      assertAccountMatchesPlatform: jest.fn(),
      assertNoScheduleCollision: jest.fn().mockReturnValue([]),
      markRemindersCompleted: jest.fn(),
    };
    service = new PublishService(
      store,
      validator,
      {} as VlogStore,
      {} as DanceCloneStore,
      engine as unknown as StudioEngineAdapter,
      llm as unknown as LlmService,
      schedule as unknown as PublishScheduleService,
      {} as ExplainerStore,
    );
  });

  afterEach(() => {
    warnSpy.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  it('listSpecs / listPacks 筛选 / createPackFromSource 边界 / deletePack', async () => {
    expect(service.listSpecs().length).toBeGreaterThanOrEqual(7);
    await expect(service.createPackFromSource(owner, { sourceKind: 'drama' as 'vlog', projectId: projId })).rejects.toThrow('短剧暂不接入');
    await expect(service.createPackFromSource(owner, { sourceKind: 'other' as 'vlog', projectId: projId })).rejects.toThrow('不支持的来源类型');
    await expect(service.createPackFromSource(owner, { sourceKind: 'vlog', projectId: 'bad-id' })).rejects.toThrow('来源项目 ID');

    const pack = createSamplePack();
    await service.addVariants(owner, pack.id, ['douyin', 'xiaohongshu']);
    expect(service.listPacks(owner, { sourceKind: 'vlog', platform: 'douyin', q: '橘座' })).toHaveLength(1);
    expect(service.listPacks(owner, { status: 'published_manual' })).toHaveLength(0);
    await expect(service.deletePack(owner, pack.id)).resolves.toEqual({ deleted: true });
  });

  it('addVariants 与 updateVariant 覆盖全部校验分支与排期状态流转', async () => {
    const pack = createSamplePack();
    await expect(service.addVariants(owner, pack.id, [])).rejects.toBeInstanceOf(BadRequestException);
    const withVars = await service.addVariants(owner, pack.id, ['douyin', 'douyin', 'youtube_shorts']);
    expect(withVars.variants).toHaveLength(2);
    const varId = withVars.variants[0].id;

    await expect(service.updateVariant(owner, pack.id, 'missing', {})).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.updateVariant(owner, pack.id, varId, { title: 'a'.repeat(201) })).rejects.toThrow('标题格式');
    await expect(service.updateVariant(owner, pack.id, varId, { caption: 'a'.repeat(6001) })).rejects.toThrow('正文描述');
    await expect(service.updateVariant(owner, pack.id, varId, { language: 'jp' as 'zh' })).rejects.toThrow('语言仅支持');
    await expect(service.updateVariant(owner, pack.id, varId, { mediaKind: 'audio' as 'video' })).rejects.toThrow('媒体形态');
    await expect(service.updateVariant(owner, pack.id, varId, { accountId: 123 as unknown as string })).rejects.toThrow('accountId');
    await expect(service.updateVariant(owner, pack.id, varId, { scheduledAt: 'not-a-date' })).rejects.toThrow('排期时间');
    await expect(service.updateVariant(owner, pack.id, varId, { externalUrl: 'ftp://bad' })).rejects.toThrow('HTTP(S)');
    await expect(service.updateVariant(owner, pack.id, varId, { externalPostId: 1 as unknown as string })).rejects.toThrow('externalPostId');
    await expect(service.updateVariant(owner, pack.id, varId, { status: 'scheduled' })).rejects.toThrow('scheduledAt');
    await expect(service.updateVariant(owner, pack.id, varId, { status: 'bogus' as 'draft' })).rejects.toThrow('不支持的状态');

    // 正常设置 accountId + scheduledAt + conflict warnings
    schedule.assertNoScheduleCollision.mockReturnValueOnce([
      { packId: 'p2', variantId: 'v2', title: '冲突包', scheduledAt: '2026-12-16T10:00:00.000Z', message: '排期接近其他视频' },
    ]);
    const scheduled = await service.updateVariant(owner, pack.id, varId, {
      title: '新标题',
      caption: '新正文',
      hashtags: ['日常', '猫'],
      coverTitle: '封面',
      coverSubtitle: '副标',
      language: 'zh',
      mediaKind: 'video',
      platformOptions: { privacyLevel: 'public' },
      accountId: 'acc-1',
      scheduledAt: '2026-12-16T10:00:00.000Z',
      externalUrl: 'https://example.com/v/1',
      externalPostId: 'post-1',
    });
    const updatedVar = scheduled.variants.find((v) => v.id === varId)!;
    expect(updatedVar.status).toBe('scheduled');
    expect(updatedVar.validation.warnings).toContain('排期接近其他视频');

    // confirmManualPublish & 清空字段
    const pub = await service.confirmManualPublish(owner, pack.id, varId, {
      externalUrl: 'https://example.com/v/2',
      externalPostId: 'post-2',
    });
    expect(pub.variants.find((v) => v.id === varId)?.status).toBe('published_manual');

    const cleared = await service.updateVariant(owner, pack.id, varId, {
      accountId: '',
      scheduledAt: '',
      externalUrl: '',
      externalPostId: '',
      status: 'draft',
    });
    const cVar = cleared.variants.find((v) => v.id === varId)!;
    expect(cVar.accountId).toBeUndefined();
    expect(cVar.scheduledAt).toBeUndefined();
    expect(cVar.status).toBe('ready');
  });

  it('adaptCopy 覆盖模型解析、降级兜底、BudgetExceededException 透传与 overwrite=false', async () => {
    const pack = createSamplePack();
    await expect(service.adaptCopy(owner, pack.id, {})).rejects.toThrow('没有可适配的平台');

    // 模型返回合法 Markdown fenced JSON（含 channels_video 别名 wechat_channels）
    llm.streamText.mockImplementationOnce(async function* () {
      yield '```json\n{"channels_video":{"title":"短标题","caption":"内容","hashtags":["日常"]},"youtube_shorts":{"title":"Short <> Clip","caption":"Desc","hashtags":["Shorts"]}}\n```';
    });
    const resModel = await service.adaptCopy(owner, pack.id, {
      platforms: ['channels_video', 'youtube_shorts'],
      hint: '轻松一点',
    });
    expect(resModel.source).toBe('model');
    expect(resModel.pack.variants.find((v) => v.platform === 'youtube_shorts')?.title).not.toContain('<');

    // 标记其中一条为 published_manual 后测试 overwrite=false 跳过
    const chVar = resModel.pack.variants.find((v) => v.platform === 'channels_video')!;
    await service.confirmManualPublish(owner, pack.id, chVar.id);

    // UpstreamError 降级规则兜底
    llm.streamText.mockImplementationOnce(async function* () {
      yield '';
      throw new UpstreamError(502);
    });
    const resFallback = await service.adaptCopy(owner, pack.id, {
      platforms: ['channels_video', 'xiaohongshu'],
      overwrite: false,
    });
    expect(resFallback.source).toBe('fallback');
    expect(warnSpy).toHaveBeenCalled();

    // 非法 JSON 输出降级
    llm.streamText.mockImplementationOnce(async function* () {
      yield 'not json at all';
    });
    const resInvalid = await service.adaptCopy(owner, pack.id, { platforms: ['douyin'] });
    expect(resInvalid.source).toBe('fallback');

    // BudgetExceededException 透传
    llm.streamText.mockImplementationOnce(async function* () {
      yield '{';
      throw new BudgetExceededException('超预算', 'daily', 10, 10);
    });
    await expect(service.adaptCopy(owner, pack.id, { platforms: ['douyin'] })).rejects.toBeInstanceOf(BudgetExceededException);
  });

  it('buildExportManifestAndStream（全平台/单平台/缺失）与 openAssetStream', async () => {
    const pack = createSamplePack();
    await service.addVariants(owner, pack.id, ['douyin', 'xiaohongshu']);

    await expect(service.openAssetStream(owner, pack.id, 'no-such-asset', new AbortController().signal))
      .rejects.toBeInstanceOf(NotFoundException);

    engine.publishFile.mockResolvedValue(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
    const { asset } = await service.openAssetStream(owner, pack.id, 'vid-master', new AbortController().signal);
    expect(asset.relPath).toBe('vlog/v1/final.mp4');

    await expect(service.buildExportManifestAndStream(owner, pack.id, 'kuaishou')).rejects.toBeInstanceOf(NotFoundException);

    const fullExport = await service.buildExportManifestAndStream(owner, pack.id);
    expect(fullExport.filename).toContain('.zip');
    expect(fullExport.createStream).toBeDefined();

    const singleExport = await service.buildExportManifestAndStream(owner, pack.id, 'douyin');
    expect(singleExport.filename).toContain('-抖音.zip');
  });
});
