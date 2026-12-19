import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StudioEngineAdapter } from '../agent/studio-engine.adapter';
import type { StudioRequest } from '../auth/session';
import { ExplainerService } from './explainer.service';
import { ExplainerStore } from './explainer.store';
import type { ExplainerSegment, LiveTake } from './explainer.types';
import { keywords, matchLiveVisuals, ownsLiveAsset, WHOLE } from './live-edit';
import type { LivePhoneService } from './live-phone';
import { LiveProductionController } from './live-production.controller';
import { LiveProductionService } from './live-production.service';

const asset = 'live_edit_' + 'd'.repeat(32) + '.mp4';
const sourceAsset = 'live_raw_' + 'b'.repeat(32) + '.mov';
const filmAsset = 'live_film_' + 'a'.repeat(32) + '.mp4';
const body = Buffer.from('movie');
const req = { headers: { 'content-type': 'video/quicktime; codecs=avc1' }, body } as StudioRequest;
const demo = 'seg_disk_broll.mp4';
const spoken = {
  asset, durationSec: 6.5, removedSec: 1, removedCount: 1, transcript: '先讲文件大小，再按回车。',
  cues: [
    { startSec: 0, endSec: 1.1, text: '文件大小' },
    { startSec: 1.3, endSec: 3.2, text: '只有一点二兆' },
    { startSec: 3.4, endSec: 4.9, text: '再按回车' },
    { startSec: 5, endSec: 6.5, text: '这次窗外有鸟叫' },
  ],
};
const segments = [
  { id: 'run', label: '启动', narration: '敲回车', cardItems: ['回车'], visualType: 'info_card' },
  { id: 'disk', label: '下载', narration: '压缩包', cardMetric: '1.2MB', cardItems: ['文件大小'],
    brollAsset: demo, brollKind: 'video', visualType: 'talking_full' },
] as ExplainerSegment[];

describe('真人录制', () => {
  const prev = process.env.EXPLAINER_DATA_DIR;
  const store = new ExplainerStore();
  const mock = {
    saveLiveSource: jest.fn(), renderLiveFilm: jest.fn(), processLiveTake: jest.fn(),
    explainerMedia: jest.fn(), uploadExplainerBroll: jest.fn(),
  };
  const phone = { open: jest.fn(), close: jest.fn(), status: jest.fn() };
  const engine = mock as unknown as StudioEngineAdapter;
  const bridge = phone as unknown as LivePhoneService;
  const service = new ExplainerService(store, engine);
  const live = new LiveProductionService(store, engine, bridge);
  const controller = new LiveProductionController(live, bridge);
  let id: string;
  let dir: string;
  const read = () => store.get('local', id);
  beforeEach(async () => {
    process.env.EXPLAINER_DATA_DIR = dir = mkdtempSync(join(tmpdir(), 'studio-live-'));
    jest.resetAllMocks();
    mock.saveLiveSource.mockResolvedValue(sourceAsset);
    mock.processLiveTake.mockResolvedValue(spoken);
    mock.renderLiveFilm.mockResolvedValue({ filmAsset, filmDurationSec: 6.5 });
    const p = await service.create('local', { topic: '演示', productionMode: 'live', autoGenerate: false });
    id = p.id;
    service.update('local', id, { segments });
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.EXPLAINER_DATA_DIR;
    else process.env.EXPLAINER_DATA_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  });

  it('按实说顺序匹配、合并相邻画面，未提到的画面不插入', () => {
    const result = matchLiveVisuals(spoken as LiveTake, segments, WHOLE);
    expect(result).toEqual([
      { label: '下载', startSec: 0, endSec: 3.4 - .08, brollAsset: demo },
      { label: '回车', startSec: 3.4 - .08, endSec: 4.9 + .28 },
    ]);
    expect(keywords(segments[1])).toEqual(['1.2MB', '文件大小', '下载']);
    expect(matchLiveVisuals(spoken as LiveTake, [{ ...segments[1], brollAsset: '../x.png' }], 'disk')).toEqual([]);
    const cues = [{ startSec: 0, endSec: 0.1, text: '按回车' }];
    expect(matchLiveVisuals({ ...spoken, cues } as LiveTake, segments, 'run')).toEqual([]);
  });

  it('整条上传、合成，原声与数字人素材分开保存，修改关键词后保留原片', async () => {
    service.update('local', id, { segments: [{ ...segments[0], recordingAsset: 'seg_run_rec.mp4' }, segments[1]] });
    const result = await controller.upload(req, id, WHOLE, { denoise: '0', beauty: 'false' });
    const p = result.project;
    expect(mock.saveLiveSource).toHaveBeenCalledWith('local', id, body, 'video/quicktime');
    expect(mock.processLiveTake).toHaveBeenCalledWith('local', id, expect.objectContaining({
      sourceAsset, denoise: false, beauty: false, cleanup: true, hint: expect.stringContaining('1.2MB'),
    }));
    expect(p.live).toMatchObject({ layout: 'whole', filmAsset, takes: { [WHOLE]: { sourceAsset, asset } } });
    expect(p.segments[0].recordingAsset).toBe('seg_run_rec.mp4');
    for (const key of [sourceAsset, asset, filmAsset]) expect(ownsLiveAsset(p, key)).toBe(true);
    expect(ownsLiveAsset(p, 'unrelated')).toBe(false);
    service.update('local', id, { productionMode: 'avatar' });
    expect(read().live).toEqual(p.live);
    await expect(controller.upload(req, id, WHOLE, {})).rejects.toThrow(/真人轻录制/);
    service.update('local', id, { productionMode: 'live', segments: [{ ...segments[0], cardItems: ['结果'] }, segments[1]] });
    expect(read().live?.filmAsset).toBeUndefined();
    expect(read().live?.takes[WHOLE]).toMatchObject({ sourceAsset, asset });
    expect(read().live?.takes[WHOLE].matches).toBeUndefined();
    await expect(service.openMedia('local', id, filmAsset, new AbortController().signal)).rejects.toThrow(NotFoundException);
    await controller.render(req, id, 'whole');
    mock.uploadExplainerBroll.mockResolvedValueOnce({ asset: demo, kind: 'video' });
    await service.uploadBroll('local', id, 'disk', body, 'video/mp4');
    expect(read().live?.filmAsset).toBeUndefined();
    expect(read().segments[1].visualType).toBe('talking_full');
  });

  it('分段按脚本顺序合并，空台词提示卡不要求补录，重处理无需重新上传', async () => {
    service.update('local', id, { segments: [...segments, { ...segments[0], id: WHOLE, narration: '' }] });
    expect(read().segments[2].id).not.toBe(WHOLE);
    expect(read().segments[2].narration).toBe('');
    mock.processLiveTake.mockResolvedValueOnce({ ...spoken, asset: 'other' });
    await controller.upload(req, id, 'disk', {});
    expect(mock.renderLiveFilm).not.toHaveBeenCalled();
    await expect(controller.render(req, id, 'segments')).rejects.toThrow(/录完/);
    const { project } = await controller.upload(req, id, 'run', {});
    expect(project.live?.filmAsset).toBe(filmAsset);
    expect(mock.renderLiveFilm.mock.calls[0][3].map((s: LiveTake) => s.asset)).toEqual([asset, 'other']);
    await controller.reprocess(req, id, 'disk', { cleanup: false });
    expect(read().live?.takes.disk.cleanup).toBe(false);
    expect(mock.saveLiveSource).toHaveBeenCalledTimes(2);
  });

  describe('虚拟演播室', () => {
    const presenter = { ...segments[0], visualType: 'talking_full' };
    const success = { filmAsset, filmDurationSec: 6.5, studio: true, studioShots: 1 };
    beforeEach(() => {
      service.update('local', id, { aspectRatio: '16:9', segments: [presenter] });
    });

    it('整条录制仅在合成时启用，重处理继承选项，分镜修改清除过期计数，手动关闭后恢复普通合成', async () => {
      mock.renderLiveFilm.mockResolvedValueOnce(success).mockResolvedValueOnce(success);
      const { project } = await controller.upload(req, id, WHOLE, { studio: '1' });
      expect(project.live).toMatchObject(success);
      expect(mock.processLiveTake.mock.calls[0][2]).not.toHaveProperty('studio');
      expect(project.live?.takes[WHOLE]).not.toHaveProperty('studio');
      expect(mock.renderLiveFilm.mock.calls[0][4]).toBe(true);
      await controller.reprocess(req, id, WHOLE, {});
      expect(read().live).toMatchObject(success);
      service.update('local', id, { segments: [{ ...presenter, label: '新的开场' }] });
      expect(read().live?.studio).toBe(true);
      expect(read().live?.studioShots).toBeUndefined();
      expect(read().live?.filmAsset).toBeUndefined();
      await controller.render(req, id, 'whole', '0');
      expect(mock.renderLiveFilm.mock.calls[2][4]).toBe(false);
      expect(read().live?.studio).toBeFalsy();
      expect(read().live?.studioShots).toBeUndefined();
      expect(mock.saveLiveSource).toHaveBeenCalledTimes(1);
    });

    it('扫码开启后按段回传，单独的演示段不要求出镜', async () => {
      service.update('local', id, { segments: [presenter, { ...segments[1], visualType: 'concept_visual' }] });
      controller.open(req, id, { slot: 'disk', studio: true });
      const input = phone.open.mock.calls[0][2] as Parameters<LivePhoneService['open']>[2];
      await input.upload(body, 'video/mp4');
      expect(read().live?.studio).toBe(true);
      expect(mock.renderLiveFilm).not.toHaveBeenCalled();
      mock.renderLiveFilm.mockResolvedValueOnce(success);
      await controller.upload(req, id, 'run', {});
      expect(read().live).toMatchObject(success);
      const takes = mock.renderLiveFilm.mock.calls[0][3] as LiveTake[];
      expect(takes[1].matches).toEqual([expect.objectContaining({ brollAsset: demo })]);
    });

    it('无出镜时保留处理片并给出提示，不误用实拍画面', async () => {
      service.update('local', id, { segments: [{ ...segments[1], visualType: 'concept_visual' }] });
      const result = await controller.upload(req, id, 'disk', { studio: 'true' });
      expect(result).toMatchObject({ warning: expect.stringContaining('出镜') });
      expect(read().live?.takes.disk.asset).toBe(asset);
      expect(mock.renderLiveFilm).not.toHaveBeenCalled();
    });

    it('引擎未确认棚拍或返回异常出镜数时，手动重合成保留上次成片', async () => {
      await controller.upload(req, id, WHOLE, { studio: 'false' });
      const previous = read().live;
      for (const flags of [{}, { studio: false, studioShots: 1 }, { studio: true, studioShots: 0 },
        { studio: true, studioShots: 0.5 }, { studio: true, studioShots: 2 }, { studio: true },
        { ...success, filmAsset: asset }, { ...success, filmDurationSec: 0 }]) {
        mock.renderLiveFilm.mockResolvedValueOnce({ filmAsset, filmDurationSec: 6.5, ...flags });
        await expect(controller.render(req, id, 'whole', true)).rejects.toThrow(/虚拟演播室/);
        expect(read().live).toEqual(previous);
      }
    });

    it('无效参数、非本机、托管和竖屏都在接收原片、创建二维码前拒绝', async () => {
      for (const studio of [1, null, ['1']]) {
        await expect(controller.upload(req, id, WHOLE, { studio })).rejects.toThrow(/开关无效/);
      }
      const managed = process.env.STUDIO_MANAGED;
      try {
        process.env.STUDIO_MANAGED = '1';
        await expect(live.record('local', id, WHOLE, { studio: true })).rejects.toThrow(/本机/);
      } finally {
        if (managed === undefined) delete process.env.STUDIO_MANAGED;
        else process.env.STUDIO_MANAGED = managed;
      }
      const owner = 'c'.repeat(64);
      store.save(owner, read());
      await expect(live.render(owner, id, 'whole', true)).rejects.toThrow(/本机/);
      service.update('local', id, { aspectRatio: '9:16' });
      expect(() => controller.open(req, id, { slot: WHOLE, studio: true })).toThrow(/横屏/);
      await expect(controller.upload(req, id, WHOLE, { studio: '1' })).rejects.toThrow(/横屏/);
      expect(mock.saveLiveSource).not.toHaveBeenCalled();
      expect(phone.open).not.toHaveBeenCalled();
    });
  });

  it('首次转写失败保存原片，合成失败可重试，重录失败不覆盖', async () => {
    mock.processLiveTake.mockRejectedValueOnce(new BadRequestException('无声'));
    const first = await controller.upload(req, id, WHOLE, {});
    expect(first).toMatchObject({ warning: '无声', project: { live: { takes: { [WHOLE]: { sourceAsset } } } } });
    mock.renderLiveFilm.mockRejectedValueOnce(new Error('internal'));
    const next = await controller.reprocess(req, id, WHOLE, {});
    expect(next).toMatchObject({ warning: expect.stringContaining('已保存') });
    expect(read().live?.takes[WHOLE].asset).toBe(asset);
    await controller.render(req, id, 'whole');
    mock.processLiveTake.mockRejectedValueOnce(new Error('internal'));
    await expect(controller.upload(req, id, WHOLE, {})).rejects.toThrow(/已保留/);
    expect(read().live?.filmAsset).toBe(filmAsset);
  });

  it('校验输入、所有者和并发写入', async () => {
    await expect(controller.upload(req, id, 'missing', {})).rejects.toThrow(NotFoundException);
    await expect(controller.upload({ headers: {} } as StudioRequest, id, WHOLE, {})).rejects.toThrow(/256/);
    await expect(controller.reprocess(req, id, WHOLE, {})).rejects.toThrow(/原片/);
    await expect(controller.render(req, id, 'unknown' as 'whole')).rejects.toThrow(/整条/);
    await expect(live.render('f'.repeat(64), id, 'whole')).rejects.toThrow(NotFoundException);
    const pending = controller.upload(req, id, WHOLE, {});
    await expect(controller.upload(req, id, WHOLE, {})).rejects.toThrow(ConflictException);
    await pending;
    mock.renderLiveFilm.mockImplementationOnce(async () => {
      service.update('local', id, { title: '新版本' });
      return { filmAsset };
    });
    await expect(controller.upload(req, id, WHOLE, {})).rejects.toThrow(ConflictException);
    expect(read().title).toBe('新版本');
  });

  it('手机仅能读选定的卡片，按原段落收片，项目更新后旧二维码不能覆盖', async () => {
    controller.open(req, id, { slot: 'disk' });
    const input = phone.open.mock.calls[0][2] as Parameters<LivePhoneService['open']>[2];
    expect(input.cards.length).toBe(1);
    await expect(input.readMedia(1)).rejects.toThrow(NotFoundException);
    mock.explainerMedia.mockResolvedValueOnce({ body: null }).mockResolvedValueOnce(new Response('video'));
    await expect(input.readMedia(0)).rejects.toThrow(NotFoundException);
    const media = await input.readMedia(0);
    expect(media.type).toBe('video/mp4');
    media.body.destroy();
    await input.upload(body, 'video/mp4');
    expect(read().live?.takes.disk.asset).toBe(asset);
    await expect(input.upload(body, 'video/mp4')).rejects.toThrow(ConflictException);
    phone.status.mockReturnValue({ status: 'done' });
    expect(controller.status(req, id, 's')).toEqual({ status: 'done' });
    expect(await controller.close(req, id, 's')).toEqual({ closed: true });
  });

  it('轻录制后期与合成成片按 explainer-live 上报脱敏任务日志，未提供任务接口时向后兼容', async () => {
    const startExternalJob = jest.fn(async () => ({ id: 'job-live-1' }));
    const updateExternalJob = jest.fn(async () => undefined);
    const jobEngine = { ...mock, startExternalJob, updateExternalJob } as unknown as StudioEngineAdapter;
    const liveWithJobs = new LiveProductionService(store, jobEngine, bridge);

    // 1. 分段后期成功上报（不含台词/转写文本）
    await liveWithJobs.record('local', id, 'disk', {}, { body, mime: 'video/mp4' });
    expect(startExternalJob).toHaveBeenCalledWith({
      kind: 'explainer-live',
      title: '演示 · 轻录制后期（下载）',
      argv: ['explainer-live', id, 'disk'],
      project: `explainer:local:${id}:live`,
      queue: 'local',
      lines: [expect.stringMatching(/^\[\d{2}:\d{2}:\d{2}\] 轻录制：开始后期处理（下载）$/)],
    });
    expect(updateExternalJob).toHaveBeenCalledWith('job-live-1', {
      stage: '后期处理',
      status: 'succeeded',
      lines: [expect.stringMatching(/^\[\d{2}:\d{2}:\d{2}\] 轻录制：后期处理完成（6\.5s · 精简 1 处）$/)],
    });
    const successLogs = JSON.stringify([startExternalJob.mock.calls, updateExternalJob.mock.calls]);
    for (const secret of [spoken.transcript, '只有一点二兆', '敲回车', '压缩包']) {
      expect(successLogs).not.toContain(secret);
    }

    // 2. 整条后期失败上报脱敏错误（内部 Error 与 BadRequestException）
    startExternalJob.mockClear();
    updateExternalJob.mockClear();
    mock.processLiveTake.mockRejectedValueOnce(new Error('raw transcript leak: 内部异常'));
    const failedFirst = await liveWithJobs.record('local', id, WHOLE, {}, { body, mime: 'video/mp4' });
    expect(failedFirst.warning).toBe('后期处理未完成，请稍后重试');
    expect(startExternalJob).toHaveBeenCalledWith(expect.objectContaining({
      title: '演示 · 轻录制后期（整条）',
      argv: ['explainer-live', id, WHOLE],
    }));
    expect(updateExternalJob).toHaveBeenCalledWith('job-live-1', {
      stage: '后期处理',
      status: 'failed',
      lines: [expect.stringMatching(/^\[\d{2}:\d{2}:\d{2}\] 轻录制：后期处理失败（后期处理未完成，请稍后重试）$/)],
    });
    expect(JSON.stringify(updateExternalJob.mock.calls)).not.toContain('raw transcript leak');

    updateExternalJob.mockClear();
    mock.processLiveTake.mockRejectedValueOnce(new BadRequestException('无声'));
    await liveWithJobs.record('local', id, WHOLE, {});
    expect(updateExternalJob).toHaveBeenCalledWith('job-live-1', {
      stage: '后期处理',
      status: 'failed',
      lines: [expect.stringMatching(/^\[\d{2}:\d{2}:\d{2}\] 轻录制：后期处理失败（无声）$/)],
    });

    // 3. 合成成片成功上报 & 缺失时长兼容 & 失败上报脱敏并原样抛出
    startExternalJob.mockClear();
    updateExternalJob.mockClear();
    await liveWithJobs.record('local', id, WHOLE, {});
    expect(startExternalJob).toHaveBeenCalledTimes(2);
    expect(startExternalJob).toHaveBeenNthCalledWith(2, {
      kind: 'explainer-live',
      title: '演示 · 轻录制合成成片',
      argv: ['explainer-live', id, 'render', 'whole'],
      project: `explainer:local:${id}:live`,
      queue: 'local',
      lines: [expect.stringMatching(/^\[\d{2}:\d{2}:\d{2}\] 轻录制：开始合成成片（整条）$/)],
    });
    expect(updateExternalJob).toHaveBeenNthCalledWith(2, 'job-live-1', {
      stage: '合成成片',
      status: 'succeeded',
      lines: [expect.stringMatching(/^\[\d{2}:\d{2}:\d{2}\] 轻录制：合成成片完成（6\.5s）$/)],
    });

    updateExternalJob.mockClear();
    mock.renderLiveFilm.mockResolvedValueOnce({ filmAsset });
    await liveWithJobs.render('local', id, 'whole');
    expect(updateExternalJob).toHaveBeenCalledWith('job-live-1', {
      stage: '合成成片',
      status: 'succeeded',
      lines: [expect.stringMatching(/^\[\d{2}:\d{2}:\d{2}\] 轻录制：合成成片完成$/)],
    });

    updateExternalJob.mockClear();
    const renderErr = new Error('ffmpeg secret detail');
    mock.renderLiveFilm.mockRejectedValueOnce(renderErr);
    await expect(liveWithJobs.render('local', id, 'whole')).rejects.toBe(renderErr);
    expect(updateExternalJob).toHaveBeenCalledWith('job-live-1', {
      stage: '合成成片',
      status: 'failed',
      lines: [expect.stringMatching(/^\[\d{2}:\d{2}:\d{2}\] 轻录制：合成成片失败（后期处理未完成，请稍后重试）$/)],
    });
    expect(JSON.stringify(updateExternalJob.mock.calls)).not.toContain('ffmpeg secret detail');

    // 4. startExternalJob 返回 null 时跳过 updateExternalJob 且不影响正常流程
    startExternalJob.mockResolvedValue(null as unknown as { id: string });
    updateExternalJob.mockClear();
    await liveWithJobs.record('local', id, WHOLE, {});
    expect(updateExternalJob).not.toHaveBeenCalled();
  });
});
