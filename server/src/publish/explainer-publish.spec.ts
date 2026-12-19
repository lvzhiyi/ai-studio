import { BadGatewayException, BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { StudioEngineAdapter } from '../agent/studio-engine.adapter';
import type { StudioRequest } from '../auth/session';
import type { DanceCloneStore } from '../dance/dance-clone.store';
import { ExplainerStore } from '../explainer/explainer.store';
import type { ExplainerCovers, ExplainerProject } from '../explainer/explainer.types';
import type { LlmService } from '../llm/llm.service';
import type { VlogStore } from '../vlog/vlog.store';
import { COVER_DIMENSIONS, PlatformSpecValidator } from './platform-spec.validator';
import { PublishPackStore } from './publish-pack.store';
import type { PublishScheduleService } from './publish-schedule.service';
import { PublishController } from './publish.controller';
import { PublishService } from './publish.service';
import type { PublishPack } from './publish.types';

const projectId = '25a1141b-9b5c-4e3e-9cc5-b2a2a43f5b1d';
const owner = 'local';
const req = {} as StudioRequest;
const version = 'a'.repeat(32);
const ratios = ['16:9', '6:7', '3:4', '9:16'] as const;

function covers(): ExplainerCovers {
  return {
    version,
    candidates: (['portrait', 'product', 'metric'] as const).map(template => ({
      template, source: 'auto',
      assets: {
        '16:9': `cover_${version}_${template}_16_9.png`,
        '6:7': `cover_${version}_${template}_6_7.png`,
        '9:16': `cover_${version}_${template}_9_16.png`,
        '3:4': `cover_${version}_${template}_3_4.png`,
      },
    })),
  };
}

function mp4Request(headers: Record<string, string> = {}, mime = 'video/mp4') {
  return Object.assign(Readable.from([Buffer.from('mp4')]), {
    headers, is: (type: string) => type === mime,
  }) as unknown as StudioRequest;
}

const design = {
  coverTitle: '只有 1.2MB', coverSubtitle: '轻量工具', themeAccent: 'amber',
  coverDesign: { template: 'metric', source: 'auto', highlight: '1.2MB', locked: true },
};
const probe = {
  kind: 'video', width: 1080, height: 1920, durationSec: 45, fps: 30, sizeBytes: 3000, hasAudio: true,
};

describe('口播项目接入发布中心', () => {
  let root: string;
  let store: PublishPackStore;
  let project: ExplainerProject;
  let service: PublishService;
  let api: PublishController;
  const engine = {
    generateExplainerCovers: jest.fn(),
    uploadExplainerCoverSource: jest.fn(),
    uploadExplainerCoverAvatar: jest.fn(),
    explainerMedia: jest.fn(),
    listCoverAvatars: jest.fn(),
    getCoverAvatar: jest.fn(),
    uploadPublishVideo: jest.fn(),
    deletePublishVideo: jest.fn(),
    adaptMediaCover: jest.fn(),
    publishFile: jest.fn(),
    checkMediaSpec: jest.fn(),
    transcodeMediaSpec: jest.fn(),
    previewStatus: jest.fn(),
    probeMedia: jest.fn(),
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'studio-explainer-publish-'));
    store = new PublishPackStore(new ConfigService({ PUBLISH_DATA_DIR: root }));
    project = {
      owner, id: projectId, title: '轻量建模工具实测', topic: '#建模 WebGL',
      coverTitle: '最小建模工具', coverSubtitle: '开箱实测',
      targetDuration: 60, mode: 'talking_head', trimSilence: false,
      segments: [
        { id: 'hook', role: 'hook', label: '开场', narration: '  一个小工具能做什么？  ', visualType: 'talking_head' },
        { id: 'demo', role: 'demo', label: '演示', narration: '现在演示如何建模。', visualType: 'screen_demo' },
      ],
      createdAt: '2026-12-01T12:00:00Z', updatedAt: '2026-12-01T13:00:00Z',
    };
    const explainers = new ExplainerStore();
    jest.spyOn(explainers, 'get').mockImplementation((scope, id) => {
      if (scope !== project.owner || id !== project.id) throw new NotFoundException();
      return structuredClone(project);
    });
    for (const mock of Object.values(engine)) mock.mockReset();
    engine.generateExplainerCovers.mockImplementation(async () => covers());
    engine.uploadPublishVideo.mockImplementation(async (id: string, video: string) => ({
      ...probe, relPath: `_publish/${id}/${video}.mp4`,
    }));
    const schedule = { markRemindersCompleted: jest.fn() } as unknown as PublishScheduleService;
    service = new PublishService(
      store, new PlatformSpecValidator(), {} as VlogStore, {} as DanceCloneStore,
      engine as unknown as StudioEngineAdapter, {} as LlmService, schedule, explainers,
    );
    api = new PublishController(service, schedule);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  const create = (options = {}) => api.createPack(req, { sourceKind: 'explainer', projectId, ...options });
  const render = (pack: PublishPack, overrides = {}) =>
    api.saveCover(req, pack.id, { updatedAt: pack.updatedAt, ...design, ...overrides });

  it('先以脚本创建草稿，重复进入复用同一包并只补充新平台', async () => {
    const pack = await create();
    expect(pack.source).toMatchObject({ kind: 'explainer', projectId, sourceUpdatedAt: project.updatedAt });
    expect(pack.status).toBe('draft');
    expect(pack.masterAssets).toEqual([]);
    expect(pack.rawMeta).toMatchObject({ caption: '一个小工具能做什么？\n现在演示如何建模。', hashtags: ['建模', 'WebGL'] });
    expect(pack.explainer?.cover).toMatchObject({ coverTitle: project.coverTitle, themeAccent: 'lime' });
    expect(pack.variants.map(v => v.platform)).toEqual([
      'channels_video', 'douyin', 'xiaohongshu', 'bilibili', 'youtube_shorts', 'tiktok',
    ]);
    expect((await create()).id).toBe(pack.id);
    const more = await create({ platforms: ['douyin', 'kuaishou', 'kuaishou'] });
    expect(more.id).toBe(pack.id);
    expect(more.variants).toHaveLength(7);
    expect(api.listPacks(req, 'explainer')).toHaveLength(1);
    expect(engine.generateExplainerCovers).not.toHaveBeenCalled();
    await expect(service.buildExportManifestAndStream(owner, pack.id)).rejects.toThrow('缺少可用视频');
    await expect(service.confirmManualPublish(owner, pack.id, pack.variants[0].id)).rejects.toThrow('口播封面');
    await expect(api.updateVariant(req, pack.id, pack.variants[0].id, {
      scheduledAt: '2027-01-01T00:00:00Z',
    })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('仅接受本账号项目与可编辑的口播发布包', async () => {
    const other = { studioUser: 'another' } as StudioRequest;
    await expect(api.createPack(other, { sourceKind: 'explainer', projectId })).rejects.toBeInstanceOf(NotFoundException);
    const pack = await create();
    await expect(api.getPack(other, pack.id)).rejects.toBeInstanceOf(NotFoundException);
    await expect(api.saveCover(other, pack.id, design)).rejects.toBeInstanceOf(NotFoundException);
    await expect(api.uploadVideo(Object.assign(mp4Request(), other), pack.id)).rejects.toBeInstanceOf(NotFoundException);
    await expect(api.syncSource(other, pack.id, {})).rejects.toBeInstanceOf(NotFoundException);
    expect(() => api.saveCover(req, pack.id, null)).toThrow(BadRequestException);
    expect(() => api.syncSource(req, pack.id, [])).toThrow(BadRequestException);
    await expect(api.syncSource(req, pack.id, {})).rejects.toBeInstanceOf(ConflictException);
    await expect(api.saveCover(req, pack.id, design)).rejects.toBeInstanceOf(ConflictException);
    const vlog = store.save(owner, { ...pack, source: { ...pack.source, kind: 'vlog' }, explainer: undefined });
    await expect(render(vlog)).rejects.toThrow('需要口播发布包');
    expect(engine.generateExplainerCovers).not.toHaveBeenCalled();
    expect(engine.uploadPublishVideo).not.toHaveBeenCalled();
  });

  it('来源同步保留人工文案与生成的封面，未定稿时可继承旧项目封面与主题色', async () => {
    project.segments = [];
    const draft = await create();
    expect(draft.rawMeta.caption).toBe(project.topic);
    project = {
      ...project, title: '更新后的项目标题', topic: '', updatedAt: '2026-12-02T13:00:00Z',
      coverTitle: '', coverSubtitle: '', themeAccent: 'cyan', hasCoverSource: true,
    };
    const synced = await api.syncSource(req, draft.id, { updatedAt: draft.updatedAt });
    expect(synced.title).toBe(project.title);
    expect(synced.rawMeta).toMatchObject({ caption: project.title, coverTitle: project.title, coverSubtitle: '' });
    expect(synced.explainer).toMatchObject({ hasCoverSource: true, cover: { themeAccent: 'cyan' } });
    const pack = await render(synced);
    const edited = await api.updateVariant(req, pack.id, pack.variants[0].id, { caption: '人工改稿', copyLocked: true });
    project = { ...project, title: '新标题', updatedAt: '2026-12-03T13:00:00Z' };
    const current = await api.syncSource(req, pack.id, { updatedAt: edited.updatedAt });
    expect(current.source.sourceUpdatedAt).toBe(project.updatedAt);
    expect(current.explainer).toEqual(edited.explainer);
    expect(current.variants[0]).toMatchObject({ caption: '人工改稿', copyLocked: true });
    expect(current.rawMeta.coverTitle).toBe(design.coverTitle);
    await expect(render(edited)).rejects.toBeInstanceOf(ConflictException);
    await expect(api.syncSource(req, pack.id, { updatedAt: current.updatedAt, refreshCover: true })).rejects.toThrow('解除封面锁定');
  });

  it('主动同步可重新生成未锁定封面，渲染期间来源变化须回滚', async () => {
    const draft = await render(await create(), { coverDesign: { ...design.coverDesign, locked: false } });
    project.coverDesign = { template: 'product', source: 'broll:demo', highlight: '', locked: false };
    const refreshed = await api.syncSource(req, draft.id, { updatedAt: draft.updatedAt, refreshCover: true });
    expect(refreshed.explainer?.cover.coverDesign).toEqual(project.coverDesign);
    expect(refreshed.variants[0].coverAssetId).toBe(
      refreshed.explainer?.covers?.candidates.find(c => c.template === 'product')?.assets['6:7'],
    );
    engine.generateExplainerCovers.mockImplementationOnce(async () => {
      project.updatedAt = '2026-12-04T00:00:00Z';
      return covers();
    });
    await expect(api.syncSource(req, draft.id, { updatedAt: refreshed.updatedAt, refreshCover: true })).rejects.toThrow('口播项目已更新');
    expect(store.get(owner, draft.id)).toEqual(refreshed);
  });

  it('封面三套四比例与平台精确绑定，不裁切已排好的文字图', async () => {
    const draft = await create();
    await expect(api.adaptMedia(req, draft.id, { platform: 'douyin' })).rejects.toThrow('封面设计');
    const pack = await render(draft);
    expect(pack.masterAssets).toHaveLength(12);
    expect(new Set(pack.masterAssets.map(asset => asset.id)).size).toBe(12);
    expect(engine.generateExplainerCovers).toHaveBeenCalledWith(owner, projectId, expect.objectContaining({
      publishId: draft.id, coverDesign: design.coverDesign,
      segments: project.segments.map(segment => ({ ...segment, narration: '' })),
    }));
    const candidates = pack.explainer!.covers!.candidates;
    for (const { template, assets } of candidates) {
      for (const ratio of ratios) {
        expect(pack.masterAssets.find(a => a.id === assets[ratio])).toMatchObject({
          role: 'cover', ratio, ...COVER_DIMENSIONS[ratio],
          relPath: `_publish/${pack.id}/covers/cover_${version}_${template}_${ratio.replace(':', '_')}.png`,
        });
      }
    }
    const selected = candidates.find(c => c.template === 'metric')!.assets;
    expect(pack.variants.map(v => v.coverAssetId)).toEqual([
      selected['6:7'], selected['9:16'], selected['3:4'], selected['16:9'], selected['9:16'], selected['9:16'],
    ]);
    const more = await api.addVariants(req, pack.id, { platforms: ['youtube'] });
    expect(more.variants.at(-1)?.coverAssetId).toBe(selected['16:9']);
    const { coverAsset } = await api.adaptMedia(req, pack.id, { platform: 'douyin', ratio: '3:4' });
    expect(coverAsset?.id).toBe(selected['3:4']);
    for (const patch of [{ ratio: '4:3' }, { ratio: '16:9' }, { coverTitle: '叠字' }, { coverSubtitle: '叠字' }]) {
      await expect(api.adaptMedia(req, pack.id, { platform: 'douyin', ...patch })).rejects.toThrow('封面设计');
    }
    await expect(api.updateVariant(req, pack.id, pack.variants[0].id, { coverSubtitle: '重复' })).rejects.toThrow('封面设计');
    expect(engine.adaptMediaCover).not.toHaveBeenCalled();
  });

  it('底图上传使用独立目录，重绘可复用底图，失败不污染旧封面', async () => {
    const draft = await create();
    const coverDesign = { ...design.coverDesign, source: 'upload' };
    const image = 'data:image/png;base64,YWJj';
    const pack = await render(draft, { image, coverDesign });
    const upload = pack.explainer!.uploadId!;
    expect(upload).not.toBe(project.id);
    expect(engine.uploadExplainerCoverSource).toHaveBeenCalledWith(owner, upload, Buffer.from('abc'), 'image/png');
    const next = await render(pack, { coverDesign });
    expect(engine.uploadExplainerCoverSource).toHaveBeenCalledTimes(1);
    expect(engine.generateExplainerCovers).toHaveBeenLastCalledWith(owner, projectId, expect.objectContaining({
      publishUploadId: upload, retainedVersion: version,
    }));
    expect(next.masterAssets).toHaveLength(12);
    engine.generateExplainerCovers.mockRejectedValueOnce(new BadGatewayException());
    await expect(render(next, { coverDesign, image })).rejects.toBeInstanceOf(BadGatewayException);
    expect(engine.uploadExplainerCoverSource.mock.calls[1][1]).not.toBe(upload);
    expect(store.get(owner, pack.id)).toEqual(next);
  });

  it('拒绝无效标题、底图、非本项目段落与不完整或越权的引擎结果', async () => {
    const draft = await create();
    const coverDesign = { ...design.coverDesign, source: 'upload' };
    for (const fields of [
      { coverTitle: '' }, { coverTitle: '没有强调词' }, { coverSubtitle: null }, { themeAccent: 'pink' },
      { coverDesign: { ...coverDesign, source: 'broll:missing' } },
      { image: 'data:image/png;base64,YWJj' }, { image: null, coverDesign },
      { image: 'data:image/png;base64,', coverDesign }, { image: 'data:image/gif;base64,YWJj', coverDesign },
    ]) {
      await expect(render(draft, fields)).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(engine.uploadExplainerCoverSource).not.toHaveBeenCalled();
    const wrongFile = covers();
    wrongFile.candidates[0].assets['16:9'] = '../other.png';
    for (const broken of [{}, { version }, { version, candidates: [null] }, wrongFile]) {
      engine.generateExplainerCovers.mockResolvedValueOnce(broken);
      await expect(render(draft)).rejects.toBeInstanceOf(BadGatewayException);
    }
    expect(store.get(owner, draft.id)).toEqual(draft);
  });

  it('封面生成期间来源或发布包发生变化时保留并发修改', async () => {
    const draft = await create();
    engine.generateExplainerCovers.mockImplementationOnce(async () => {
      project.updatedAt = '2026-12-04T00:00:00Z';
      return covers();
    });
    await expect(render(draft)).rejects.toThrow('口播素材');
    engine.generateExplainerCovers.mockImplementationOnce(async () => {
      await api.updateVariant(req, draft.id, draft.variants[0].id, { caption: '刚写好的文案' });
      return covers();
    });
    await expect(render(draft)).rejects.toBeInstanceOf(ConflictException);
    const latest = store.get(owner, draft.id);
    expect(latest.variants[0].caption).toBe('刚写好的文案');
    expect(latest.masterAssets).toHaveLength(0);
  });

  it('工作台可移除多余的平台，拒绝过期编辑和删除唯一平台', async () => {
    const draft = await create({ platforms: ['douyin', 'bilibili'] });
    const [keep, drop] = draft.variants;
    const next = api.removeVariant(req, draft.id, drop.id, draft.updatedAt);
    expect(next.variants.map(v => v.platform)).toEqual(['douyin']);
    expect(() => api.removeVariant(req, draft.id, drop.id, next.updatedAt)).toThrow(NotFoundException);
    expect(() => api.removeVariant(req, draft.id, keep.id, next.updatedAt)).toThrow('保留一个平台');
    await expect(api.updateVariant(req, draft.id, keep.id, { expectedUpdatedAt: draft.updatedAt, title: '过期编辑' }))
      .rejects.toThrow(ConflictException);
  });

  it('锁定与切换模板直接使用成品，保留底图和文案', async () => {
    const draft = await render(await create());
    const coverDesign = { ...design.coverDesign, template: 'product', locked: false };
    const changed = await render(draft, { coverDesign });
    expect(changed.explainer?.cover.coverDesign).toEqual(coverDesign);
    expect(changed.variants[0].coverAssetId).toBe(draft.explainer!.covers!.candidates[1].assets['6:7']);
    expect(engine.generateExplainerCovers).toHaveBeenCalledTimes(1);
  });

  it('两个成片同时上传时只有先完成者生效', async () => {
    const draft = await create();
    const results = await Promise.allSettled([
      api.uploadVideo(mp4Request(), draft.id), api.uploadVideo(mp4Request(), draft.id),
    ]);
    const saved = results.find(result => result.status === 'fulfilled');
    const rejected = results.find(result => result.status === 'rejected');
    expect(rejected?.reason).toBeInstanceOf(ConflictException);
    expect(store.get(owner, draft.id)).toEqual(saved?.value);
    expect(engine.deletePublishVideo).toHaveBeenCalledTimes(1);
    expect(engine.deletePublishVideo).toHaveBeenCalledWith(draft.id, engine.uploadPublishVideo.mock.calls[1][1]);
    await api.deletePack(req, draft.id);
    expect(engine.deletePublishVideo).toHaveBeenCalledWith(draft.id, engine.uploadPublishVideo.mock.calls[0][1]);
    expect(engine.uploadPublishVideo.mock.calls[0][1]).not.toBe(engine.uploadPublishVideo.mock.calls[1][1]);
  });

  it('可单独导出校验通过的平台，部分发布后另建草稿并保留历史版本', async () => {
    const draft = await create({ platforms: ['channels_video', 'douyin'] });
    const ready = await render(await api.uploadVideo(mp4Request(), draft.id));
    const [channels, douyin] = ready.variants;
    await api.updateVariant(req, ready.id, channels.id, { caption: '' });
    await expect(service.buildExportManifestAndStream(owner, ready.id)).rejects.toThrow('发布正文');
    const single = await service.buildExportManifestAndStream(owner, ready.id, douyin.platform);
    expect(single.manifest.variants).toMatchObject([{ platform: 'douyin' }]);
    const partial = await service.confirmManualPublish(owner, ready.id, douyin.id);
    expect(partial.status).toBe('partially_done');
    await expect(render(partial)).rejects.toBeInstanceOf(ConflictException);
    expect((await create()).id).not.toBe(ready.id);
    expect(store.get(owner, ready.id)).toEqual(partial);
  });

  it('原始 MP4 透传，替换成片移除旧转码，各平台保留封面与文案', async () => {
    const pack = await render(await create());
    expect(() => api.uploadVideo(mp4Request({}, 'video/webm'), pack.id)).toThrow(BadRequestException);
    expect(() => api.uploadVideo(mp4Request({ 'content-encoding': 'gzip' }), pack.id)).toThrow(BadRequestException);
    const request = mp4Request({ 'content-length': '3' });
    const ready = await api.uploadVideo(request, pack.id);
    expect(engine.uploadPublishVideo).toHaveBeenCalledWith(pack.id, expect.any(String), request, 3);
    expect(ready.status).toBe('ready');
    const original = ready.masterAssets.find(a => a.role === 'master_video')!;
    expect(original).toMatchObject({ mimeType: 'video/mp4', width: 1080, height: 1920, durationSec: 45 });
    engine.checkMediaSpec.mockResolvedValueOnce({ needsTranscode: true });
    engine.transcodeMediaSpec.mockResolvedValueOnce({ id: 'job' });
    await api.adaptMedia(req, pack.id, { platform: 'douyin', kind: 'all' });
    engine.previewStatus.mockResolvedValue({ status: 'running' });
    await expect(service.buildExportManifestAndStream(owner, pack.id)).rejects.toThrow('转码');
    await expect(api.uploadVideo(mp4Request(), pack.id)).rejects.toThrow('转码');
    engine.previewStatus.mockResolvedValue({ status: 'succeeded' });
    engine.probeMedia.mockResolvedValue(probe);
    const transcoded = await api.getPack(req, pack.id);
    expect(transcoded.masterAssets.some(a => a.role === 'platform_video')).toBe(true);
    const replacement = await api.uploadVideo(mp4Request(), pack.id);
    const current = replacement.masterAssets.find(a => a.role === 'master_video')!;
    expect(current.relPath).not.toBe(original.relPath);
    expect(replacement.masterAssets).toHaveLength(13);
    expect(replacement.variants.every(v => v.videoAssetId === current.id)).toBe(true);
    expect(replacement.explainer).toEqual(ready.explainer);
    expect(replacement.variants.map(v => v.caption)).toEqual(ready.variants.map(v => v.caption));
    engine.uploadPublishVideo.mockResolvedValueOnce({ ...probe, relPath: 'outside.mp4' });
    await expect(api.uploadVideo(mp4Request(), pack.id)).rejects.toThrow('无法识别');
    expect(store.get(owner, pack.id)).toEqual(replacement);
  });

  it('只导出校验通过的平台，ZIP 仅含选定封面与最终视频，已发布包不得改共用素材', async () => {
    const draft = await create({ title: '独立标题', platforms: ['douyin', 'douyin'] });
    const synced = await api.syncSource(req, draft.id, { updatedAt: draft.updatedAt });
    expect(synced.title).toBe('独立标题');
    const video = await api.uploadVideo(mp4Request(), draft.id);
    await expect(service.buildExportManifestAndStream(owner, draft.id)).rejects.toThrow('口播封面');
    const pack = await render(video);
    const variant = pack.variants[0];
    const caption = '手动精修的发布文案';
    await api.updateVariant(req, pack.id, variant.id, { caption: ' ' });
    await expect(service.buildExportManifestAndStream(owner, pack.id)).rejects.toThrow('发布正文');
    await api.updateVariant(req, pack.id, variant.id, { caption });
    const single = await service.buildExportManifestAndStream(owner, pack.id, 'douyin');
    expect(single.manifest.variants).toMatchObject([{
      platform: 'douyin', caption,
      files: { copy: '02-抖音/发布文案.txt', cover: '02-抖音/竖封面_3x4_1080x1440.png', video: '02-抖音/视频_1080x1920.mp4' },
    }]);
    engine.publishFile.mockImplementation(async () => new Response('media'));
    const chunks: Buffer[] = [];
    for await (const chunk of single.createStream()) chunks.push(chunk);
    expect(Buffer.concat(chunks).toString()).toContain(caption);
    expect(engine.publishFile).toHaveBeenCalledTimes(2);
    expect(engine.publishFile).toHaveBeenCalledWith(
      `_publish/${pack.id}/covers/cover_${version}_metric_3_4.png`, expect.any(AbortSignal),
    );
    const all = await service.buildExportManifestAndStream(owner, pack.id);
    expect(all.manifest).not.toHaveProperty('masterCover');
    expect(all.manifest.masterVideo).toBe('00-母版视频.mp4');
    const completed = await service.confirmManualPublish(owner, pack.id, variant.id);
    expect(completed.status).toBe('completed');
    await expect(render(completed)).rejects.toThrow('已有平台发布');
    await expect(api.uploadVideo(mp4Request(), pack.id)).rejects.toBeInstanceOf(ConflictException);
    expect((await create()).id).not.toBe(pack.id);
  });

  it('横屏口播自动带入成片、置顶评论与抖音双封面导出', async () => {
    project.aspectRatio = '16:9';
    project.previewAsset = 'flow_studio.mp4';
    engine.explainerMedia.mockImplementation(async () => new Response(Buffer.from('mp4'), {
      status: 200,
      headers: { 'content-length': '3' },
    }));
    const pack = await create();
    expect(pack.variants.map(v => v.platform)).toEqual([
      'channels_video', 'douyin', 'xiaohongshu', 'bilibili', 'youtube',
    ]);
    expect(pack.masterAssets.some(a => a.role === 'master_video')).toBe(true);
    expect(engine.explainerMedia).toHaveBeenCalledWith(owner, projectId, 'flow_studio.mp4', expect.any(AbortSignal));

    // 模拟历史旧包未关联视频，getPack 自动回填
    const stripped = structuredClone(pack);
    stripped.masterAssets = stripped.masterAssets.filter(a => a.role !== 'master_video');
    for (const v of stripped.variants) delete v.videoAssetId;
    store.save(owner, stripped);
    const reloaded = await api.getPack(req, pack.id);
    expect(reloaded.masterAssets.some(a => a.role === 'master_video')).toBe(true);

    // 置顶评论长度校验与保存
    const douyin = reloaded.variants.find(v => v.platform === 'douyin')!;
    await expect(api.updateVariant(req, pack.id, douyin.id, { pinnedComment: 'x'.repeat(501) }))
      .rejects.toBeInstanceOf(BadRequestException);
    const pinnedComment = '完整源码与配置见评论区回复 666';
    const withComment = await api.updateVariant(req, pack.id, douyin.id, {
      caption: '一分钟带你看完实测',
      pinnedComment,
    });
    expect(withComment.variants.find(v => v.id === douyin.id)?.pinnedComment).toBe(pinnedComment);

    // 渲染包含 4:3 与 3:4 的封面并导出抖音双封面
    engine.generateExplainerCovers.mockImplementationOnce(async () => ({
      version,
      candidates: (['portrait', 'product', 'metric'] as const).map(template => ({
        template,
        source: 'auto',
        assets: {
          '16:9': `cover_${version}_${template}_16_9.png`,
          '4:3': `cover_${version}_${template}_4_3.png`,
          '6:7': `cover_${version}_${template}_6_7.png`,
          '9:16': `cover_${version}_${template}_9_16.png`,
          '3:4': `cover_${version}_${template}_3_4.png`,
        },
      })),
    }));
    const covered = await render(withComment);
    engine.publishFile.mockImplementation(async () => new Response('media'));
    const exported = await service.buildExportManifestAndStream(owner, covered.id, 'douyin');
    const chunks: Buffer[] = [];
    for await (const chunk of exported.createStream()) chunks.push(chunk);
    const zipText = Buffer.concat(chunks).toString();
    expect(zipText).toContain('【置顶评论】');
    expect(zipText).toContain(pinnedComment);
    expect(engine.publishFile).toHaveBeenCalledWith(
      `_publish/${covered.id}/covers/cover_${version}_metric_4_3.png`, expect.any(AbortSignal),
    );
    expect(engine.publishFile).toHaveBeenCalledWith(
      `_publish/${covered.id}/covers/cover_${version}_metric_3_4.png`, expect.any(AbortSignal),
    );
  });

  it('中英双语封面（Kitemind Lab）、头像上传/预设与文字样式校验', async () => {
    project.aspectRatio = '16:9';
    const created = await create();
    const yt = created.variants.find(v => v.platform === 'youtube')!;
    const withYtTitle = await api.updateVariant(req, created.id, yt.id, { title: '1.2 MB 3D Engine Breakdown' });

    engine.generateExplainerCovers.mockImplementation(async () => ({
      version,
      candidates: (['portrait', 'product', 'metric'] as const).map(template => ({
        template,
        source: 'auto',
        assets: {
          '16:9': `cover_${version}_${template}_16_9.png`,
          '4:3': `cover_${version}_${template}_4_3.png`,
          '6:7': `cover_${version}_${template}_6_7.png`,
          '9:16': `cover_${version}_${template}_9_16.png`,
          '3:4': `cover_${version}_${template}_3_4.png`,
        },
        assetsEn: {
          '16:9': `cover_${version}_${template}_16_9_en.png`,
          '4:3': `cover_${version}_${template}_4_3_en.png`,
          '6:7': `cover_${version}_${template}_6_7_en.png`,
          '9:16': `cover_${version}_${template}_9_16_en.png`,
          '3:4': `cover_${version}_${template}_3_4_en.png`,
        },
      })),
    }));
    engine.uploadExplainerCoverAvatar.mockResolvedValueOnce({ asset: 'cover_avatar.png' });

    // 上传自定义头像 + 自定义文字样式，并自动从 youtube 标题推断英文封面标题
    const pngBase64 = 'data:image/png;base64,iVBORw0KGgo=';
    const styled = await render(withYtTitle, {
      avatarImage: pngBase64,
      textStyle: { font: 'impact', fontScale: 1.3, textColor: '#ffffff', accentColor: '#d9ff3f' },
    });
    expect(engine.uploadExplainerCoverAvatar).toHaveBeenCalledTimes(1);
    expect(styled.explainer?.hasAvatarSource).toBe(true);
    expect(styled.explainer?.cover.brandNameEn).toBe('Kitemind Lab');
    expect(styled.explainer?.cover.coverTitleEn).toBe('1.2 MB 3D Engine Breakdown');
    expect(styled.explainer?.cover.textStyle).toEqual({
      font: 'impact', fontScale: 1.3, textColor: '#ffffff', accentColor: '#d9ff3f',
    });
    const metricCand = styled.explainer?.covers?.candidates.find(c => c.template === 'metric');
    expect(styled.variants.find(v => v.platform === 'youtube')?.coverAssetId).toBe(metricCand?.assetsEn?.['16:9']);

    // 切换到预设头像后清除上传覆盖
    const switched = await render(styled, { avatarPreset: 'thinking_angle' });
    expect(switched.explainer?.hasAvatarSource).toBe(false);
    expect(switched.explainer?.cover.avatarPreset).toBe('thinking_angle');

    // 异常参数校验
    await expect(render(switched, { avatarImage: 'bad' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(render(switched, { avatarPreset: '../bad' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(render(switched, { textStyle: { font: 'comic_sans' } })).rejects.toBeInstanceOf(BadRequestException);
    await expect(render(switched, { textStyle: { fontScale: 0.3 } })).rejects.toBeInstanceOf(BadRequestException);
    await expect(render(switched, { textStyle: { fontScale: 2.0 } })).rejects.toBeInstanceOf(BadRequestException);
    await expect(render(switched, { textStyle: { textColor: 'red' } })).rejects.toBeInstanceOf(BadRequestException);

    // 头像预设列表与路径安全校验
    engine.listCoverAvatars.mockResolvedValueOnce([{ id: 'thinking_angle', label: '思考 · 侧角' }]);
    expect(await api.coverAvatars()).toEqual({ items: [{ id: 'thinking_angle', label: '思考 · 侧角' }] });
    await expect(service.getCoverAvatar('../x')).rejects.toBeInstanceOf(BadRequestException);
  });
});
