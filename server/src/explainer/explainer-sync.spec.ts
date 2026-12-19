import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StudioEngineAdapter } from '../agent/studio-engine.adapter';
import type { StudioRequest } from '../auth/session';
import { ExplainerController } from './explainer.controller';
import { ExplainerService } from './explainer.service';
import { ExplainerStore, EXPLAINER_PROJECT_LIMIT } from './explainer.store';
import { flowVoiceFingerprint } from './flow-studio';

function delivery(count = 2) {
  return {
    id: randomUUID(), sourceKey: 'a'.repeat(64), revision: 'b'.repeat(64),
    title: '测试长片', topic: '音乐生成',
    segments: Array.from({ length: count }, (_, i) => ({
      id: `shot_${String(i + 1).padStart(2, '0')}`, host: i % 2 === 0,
      durationSec: 155 / 24, sourceDurationSec: 197 / 24,
      label: `镜头 ${i + 1}`, narration: 'Play the song. Now watch the clock.', visual: '片段演示',
      subtitles: [
        { startSec: 1 / 24, endSec: 70 / 24, en: 'Play the song.', zh: '放首歌。' },
        { startSec: 71 / 24, endSec: 154 / 24, en: 'Now watch the clock.', zh: '注意看时间。' },
      ],
    })),
  };
}

function response(asset: string) {
  return new Response('1', {
    status: 206, headers: {
      'content-type': asset.endsWith('.wav') ? 'audio/wav' : 'video/mp4',
      'content-length': '1', 'content-range': 'bytes 0-0/199',
    },
  });
}

describe('成片同步到口播工坊', () => {
  const oldDir = process.env.EXPLAINER_DATA_DIR;
  const oldManaged = process.env.STUDIO_MANAGED;
  let dir: string;
  let store: ExplainerStore;
  let service: ExplainerService;
  let controller: ExplainerController;
  const req = { socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:3000' } } as StudioRequest;
  const media = jest.fn<ReturnType<StudioEngineAdapter['explainerMedia']>, Parameters<StudioEngineAdapter['explainerMedia']>>();
  const exportPack = jest.fn();
  const upload = jest.fn();

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'studio-explainer-sync-'));
    process.env.EXPLAINER_DATA_DIR = dir;
    delete process.env.STUDIO_MANAGED;
    store = new ExplainerStore();
    media.mockReset().mockImplementation(async (_owner, _id, asset) => response(asset));
    exportPack.mockReset().mockResolvedValue({ previewAsset: 'flow_studio.mp4' });
    upload.mockReset().mockResolvedValue({ asset: 'seg_shot_01_rec.wav', hasVideo: false, durationSec: 1 });
    service = new ExplainerService(store, {
      explainerMedia: media, exportExplainerPack: exportPack, uploadExplainerRecording: upload,
    } as unknown as StudioEngineAdapter);
    controller = new ExplainerController(service);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (oldDir === undefined) delete process.env.EXPLAINER_DATA_DIR;
    else process.env.EXPLAINER_DATA_DIR = oldDir;
    if (oldManaged === undefined) delete process.env.STUDIO_MANAGED;
    else process.env.STUDIO_MANAGED = oldManaged;
    rmSync(dir, { recursive: true, force: true });
  });

  it('新英语长片回填核对实际出镜、开头和结尾，保存后仍保留同期声和双语字幕', async () => {
    const raw = { ...delivery(31), longForm: true, presenterDurationSec: 40 };
    const first = raw.segments[0];
    const last = raw.segments.at(-1)!;
    first.narration = 'Can a local model generate music? Watch the timer.';
    first.subtitles[0] = { ...first.subtitles[0], en: 'Can a local model generate music?', zh: '本地音乐生成能有多快？' };
    first.subtitles[1] = { ...first.subtitles[1], en: 'Watch the timer.', zh: '看一下计时。' };
    last.narration = 'The song beat the clock. Try it with your own track.';
    last.subtitles[0] = { ...last.subtitles[0], en: 'The song beat the clock.', zh: '生成比播放更快。' };
    last.subtitles[1] = { ...last.subtitles[1], en: 'Try it with your own track.', zh: '换首曲子试试。' };
    for (const presenterDurationSec of [undefined, 39.999, 160]) {
      await expect(controller.sync(req, { ...raw, presenterDurationSec })).rejects.toThrow(BadRequestException);
    }
    await expect(controller.sync(req, { ...raw, segments: raw.segments.slice(1) })).rejects.toThrow(/第一段/);
    await expect(controller.sync(req, { ...raw, segments: raw.segments.slice(0, -1) })).rejects.toThrow(/末段/);
    expect(media).not.toHaveBeenCalled();
    const { project } = await controller.sync(req, raw);
    expect(project).toMatchObject({ longForm: true, presenterDurationSec: 40 });
    expect(project.longFormIssue).toBeUndefined();
    expect(project.segments[0].subtitles).toEqual(first.subtitles);
    expect(service.update('local', raw.id, project)).toMatchObject({ longForm: true, presenterDurationSec: 40 });
  });

  it('完整核验 31 个镜头并按帧保留时间，原样保存不丢字幕、素材和预览', async () => {
    const raw = delivery(31);
    let active = 0;
    let peak = 0;
    media.mockImplementation(async (_owner, _id, asset) => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      return response(asset);
    });
    const { project, created } = await controller.sync(req, raw);
    expect(created).toBe(true);
    expect(peak).toBeLessThanOrEqual(4);
    expect(media).toHaveBeenCalledTimes(63);
    for (const [owner, id, asset, signal, range] of media.mock.calls) {
      expect([owner, id, signal.aborted, range]).toEqual(['local', raw.id, false, 'bytes=0-0']);
      expect(asset).toMatch(/^(flow_studio\.mp4|seg_shot_\d\d_(rec\.wav|flow_s1\.mp4|broll\.mp4))$/);
    }
    expect(exportPack).not.toHaveBeenCalled();
    expect(project.delivery?.durationSec).toBeCloseTo(31 * 155 / 24, 10);
    const seg = project.segments[0];
    expect(seg.recordingDurationSec).toBe(155 / 24);
    expect(seg.subtitles).toEqual(raw.segments[0].subtitles);
    expect(seg.speechBeats).toHaveLength(1);
    expect(seg.speechCues).toEqual([expect.objectContaining({ startSec: 1 / 24, endSec: 154 / 24 })]);
    expect(seg.flowClips).toEqual([expect.objectContaining({
      asset: 'seg_shot_01_flow_s1.mp4', durationSec: 197 / 24, voiceFingerprint: flowVoiceFingerprint(seg),
    })]);
    expect(project.segments[1].brollAsset).toBe('seg_shot_02_broll.mp4');
    const saved = service.update('local', raw.id, project);
    expect(saved.segments).toEqual(project.segments);
    expect(saved.previewAsset).toBe('flow_studio.mp4');
    const segIds = saved.segments.map(s => s.id);
    expect(() => service.checkVoice('local', raw.id, { segIds })).not.toThrow();
    expect(() => service.checkVoice('local', raw.id, { segIds: [...segIds, ...segIds] })).toThrow(BadRequestException);
    expect(() => service.update('local', raw.id, { segments: [...saved.segments, ...saved.segments] })).toThrow(BadRequestException);
    expect(store.get('local', raw.id).segments).toHaveLength(31);
  });

  it('仅记录同步请求中明确指定的本地音色，保留原声及出处，禁止再次重配', async () => {
    const raw = delivery();
    const voiceId = '1'.repeat(32);
    store.saveLocalFlowVoice({ voiceId: '4'.repeat(32), version: '5'.repeat(64) });
    for (const invalid of [null, '', 3, voiceId + ' ', 'A'.repeat(32), 'a'.repeat(33)]) {
      await expect(controller.sync(req, { ...raw, voiceId: invalid })).rejects.toThrow('本地音色');
    }
    expect(media).not.toHaveBeenCalled();
    const { project } = await controller.sync(req, { ...raw, voiceId });
    expect(project.voiceId).toBe(voiceId);
    expect(project.flowNativeVoice).toBeUndefined();
    expect(service.update('local', raw.id, { voiceId: '', flowNativeVoice: true }).voiceId).toBe(voiceId);
    await expect(service.synthesizeVoice('local', raw.id, { overwrite: true })).rejects.toThrow('保留回填');
    await service.exportPack('local', raw.id);
    expect(exportPack.mock.calls[0][2]).toMatchObject({ preserveMix: true });
    expect(exportPack.mock.calls[0][2].flowNativeVoice).toBeUndefined();
    const withoutId = await controller.sync(req, { ...delivery(), sourceKey: 'c'.repeat(64) });
    expect(withoutId.project.voiceId).toBeUndefined();
  });

  it('允许独立编辑中英字幕，重导出沿用现有镜头和原混音', async () => {
    const { project } = await controller.sync(req, delivery());
    const { id, segments } = project;
    const original = segments[0].subtitles!;
    delete segments[0].subtitles;
    const saved = service.update('local', id, { segments });
    expect(saved.segments[0].subtitles).toEqual(original);
    expect(saved.previewAsset).toBe('flow_studio.mp4');
    original[0] = { ...original[0], zh: '来听听这首歌。', en: 'Listen to this song.' };
    segments[0].subtitles = original;
    const changed = service.update('local', id, { segments });
    expect(changed.previewAsset).toBeUndefined();
    expect(changed.segments[0].flowClips).toEqual(segments[0].flowClips);
    await service.exportPack('local', id);
    expect(exportPack).toHaveBeenCalledWith('local', id, expect.objectContaining({
      preserveMix: true, flowStudio: true, segments: [
        expect.objectContaining({
          subtitles: original, recordingAsset: 'seg_shot_01_rec.wav',
          flowClips: [expect.objectContaining({ asset: 'seg_shot_01_flow_s1.mp4' })],
        }),
        expect.objectContaining({ subtitles: segments[1].subtitles, brollAsset: 'seg_shot_02_broll.mp4' }),
      ],
    }));
    original[0].endSec = 9;
    expect(() => service.update('local', id, { segments })).toThrow(BadRequestException);
    expect(store.get('local', id).segments[0].subtitles![0].endSec).toBe(70 / 24);
  });

  it('双轨逐项验收，反复切换画面后沿用原声、出镜、演示和中英字幕', async () => {
    const raw = delivery(1);
    const shot = { ...raw.segments[0], hasBroll: true, durationSec: 8, sourceDurationSec: 8 };
    const { project } = await controller.sync(req, { ...raw, segments: [shot] });
    const original = project.segments[0];
    expect(original.flowLayout).toBe('auto');
    expect(original.visualType).toBe('screen_walkthrough');
    expect(media.mock.calls.map(call => call[2]).sort()).toEqual([
      'flow_studio.mp4', 'seg_shot_01_broll.mp4', 'seg_shot_01_flow_s1.mp4', 'seg_shot_01_rec.wav',
    ]);
    for (const flowLayout of ['split', 'demo', 'pip', 'left', 'right', 'presenter', 'auto']) {
      const saved = service.update('local', raw.id, { segments: [{ ...original, flowLayout }] });
      expect(saved.previewAsset).toBeUndefined();
      expect(saved.segments[0]).toEqual({ ...original, flowLayout });
      const result = await service.exportPack('local', raw.id);
      expect(result.project.segments[0].flowClips).toEqual(original.flowClips);
      expect(exportPack).toHaveBeenLastCalledWith('local', raw.id, expect.objectContaining({
        flowStudio: true, preserveMix: true, trimSilence: false, segments: [
          expect.objectContaining({
            flowLayout, recordingAsset: 'seg_shot_01_rec.wav', subtitles: shot.subtitles,
            brollAsset: 'seg_shot_01_broll.mp4',
            flowClips: flowLayout === 'demo' ? [] : [
              expect.objectContaining({ asset: 'seg_shot_01_flow_s1.mp4', targetStartSec: 0, targetEndSec: 8 }),
            ],
          }),
        ],
      }));
    }
  });

  it('回填稿按原编号移动整段，导出沿用各自的原声时码、双语字幕和出镜素材', async () => {
    const raw = delivery(4);
    const { project } = await controller.sync(req, {
      ...raw, segments: raw.segments.map((s, i) => ({
        ...s, hasBroll: true, flowLayout: s.host ? 'split' : 'demo',
        narration: ['Which is faster?', 'Here is the task.', 'Compare these timers.', 'Check the result.'][i],
        subtitles: [{ ...s.subtitles[0], en: `Line ${i}`, zh: `第${i}句` }],
      })),
    });
    const segments = [1, 0, 2, 3].map(index => project.segments[index]);
    const saved = service.update('local', raw.id, { segments, expectedUpdatedAt: project.updatedAt });
    expect(saved.previewAsset).toBeUndefined();
    expect(saved.delivery).toEqual(project.delivery);
    expect(store.get('local', raw.id).segments).toEqual(segments);
    expect(exportPack).not.toHaveBeenCalled();
    await service.exportPack('local', raw.id);
    expect(exportPack).toHaveBeenCalledWith('local', raw.id, expect.objectContaining({
      preserveMix: true, trimSilence: false, segments: segments.map(s => expect.objectContaining({
        id: s.id, recordingAsset: s.recordingAsset, brollAsset: s.brollAsset, subtitles: s.subtitles,
        speechCues: s.speechCues,
        flowClips: (s.flowClips ?? []).map(clip => expect.objectContaining({ asset: clip.asset })),
      })),
    }));
  });

  it('自动版式另存实际成片时间轴，改稿后清除旧统计', async () => {
    const raw = delivery();
    const { project } = await controller.sync(req, {
      ...raw, segments: raw.segments.map(s => ({ ...s, hasBroll: true })),
    });
    const end = 155 / 24;
    const clips = [
      { segId: 'shot_01', startSec: 0, durationSec: 6.458, flowTimeline: [
        { startSec: 0, endSec: 2, mode: 'split' }, { startSec: 2, endSec: 4, mode: 'demo' },
        { startSec: 4, endSec: end, mode: 'pip' },
      ] },
      { segId: 'shot_02', startSec: 6.458, durationSec: 6.458, flowTimeline: [{ startSec: 0, endSec: end, mode: 'demo' }] },
    ];
    exportPack.mockResolvedValue({ previewAsset: 'flow_studio.mp4', clips });
    await service.exportPack('local', raw.id);
    const saved = store.get('local', raw.id);
    expect(saved.segments[0].flowLayout).toBe('auto');
    expect(saved.flowTimeline).toEqual([
      ...clips[0].flowTimeline.map(span => ({ ...span, segId: 'shot_01' })),
      { segId: 'shot_02', startSec: end, endSec: 2 * end, mode: 'demo' },
    ]);
    expect(service.update('local', raw.id, { segments: [{ ...project.segments[0], flowLayout: 'pip' }, project.segments[1]] }).flowTimeline).toBeUndefined();
    clips[0].flowTimeline[0].endSec = 1;
    expect((await service.exportPack('local', raw.id)).project.flowTimeline).toBeUndefined();
  });

  it.each(['split', 'pip'])('导入 %s 时出镜、演示缺任意一路都不入库', async flowLayout => {
    const raw = delivery(1);
    const data = { ...raw, segments: [{ ...raw.segments[0], hasBroll: true, flowLayout }] };
    for (const missing of ['seg_shot_01_flow_s1.mp4', 'seg_shot_01_broll.mp4']) {
      media.mockImplementation(async (_owner, _id, asset) => {
        if (asset === missing) throw new NotFoundException();
        return response(asset);
      });
      await expect(controller.sync(req, data)).rejects.toThrow(NotFoundException);
      expect(store.list('local')).toEqual([]);
    }
    media.mockImplementation(async (_owner, _id, asset) => response(asset));
    const { project } = await controller.sync(req, data);
    expect(project.segments[0]).toMatchObject({ flowLayout, brollAsset: 'seg_shot_01_broll.mp4' });
    expect(store.get('local', raw.id).segments[0].flowClips?.[0].asset).toBe('seg_shot_01_flow_s1.mp4');
  });

  it('文案变更或替换同名录音时清除旧字幕，保留其他分镜', async () => {
    const { project: { id, segments } } = await controller.sync(req, delivery());
    segments[1].narration = 'A new script.';
    const edited = service.update('local', id, { segments });
    expect(edited.segments[1].recordingOutdated).toBe(true);
    expect(edited.segments[1].subtitles).toBeUndefined();
    expect(edited.segments[0].subtitles).toBeDefined();
    const { project } = await service.uploadRecording('local', id, 'shot_01', Buffer.from('wav'), 'audio/wav');
    expect(project.segments[0].subtitles).toBeUndefined();
  });

  it('并发重试只创建一次，忽略同版本重投，拒绝项目或版本冲突', async () => {
    const raw = delivery();
    const [a, b] = await Promise.all([controller.sync(req, raw), controller.sync(req, raw)]);
    expect([a.created, b.created].sort()).toEqual([false, true]);
    const edited = service.update('local', raw.id, { title: '手工修改', delivery: { revision: 'x' } });
    media.mockClear();
    expect(await controller.sync(req, { ...raw, id: randomUUID() })).toEqual({ project: edited, created: false });
    await expect(controller.sync(req, { ...raw, revision: 'f'.repeat(64) })).rejects.toThrow(ConflictException);
    await expect(controller.sync(req, { ...raw, sourceKey: 'c'.repeat(64) })).rejects.toThrow(ConflictException);
    expect(media).not.toHaveBeenCalled();
    expect(store.list('local')).toEqual([edited]);
    jest.spyOn(store, 'list').mockReturnValue(Array(EXPLAINER_PROJECT_LIMIT).fill(edited));
    await expect(controller.sync(req, { ...delivery(), sourceKey: 'e'.repeat(64) })).rejects.toThrow(ConflictException);
  });

  it('限制本机直连与单用户身份', async () => {
    expect(() => controller.sync({ ...req, studioUser: 'alice' } as StudioRequest, delivery())).toThrow(ForbiddenException);
    expect(() => controller.sync({ ...req, headers: { ...req.headers, 'x-forwarded-for': '127.0.0.1' } } as unknown as StudioRequest, delivery())).toThrow(ForbiddenException);
    await expect(service.sync('f'.repeat(64), delivery())).rejects.toThrow(ForbiddenException);
    process.env.STUDIO_MANAGED = '1';
    expect(() => controller.sync(req, delivery())).toThrow(ForbiddenException);
    await expect(service.sync('local', delivery())).rejects.toThrow(ForbiddenException);
    expect(media).not.toHaveBeenCalled();
  });

  it('拒绝外部路径、非受控 ID、非法时码、空字幕和非法字段', async () => {
    const raw = delivery();
    const seg = raw.segments[0];
    const cue = seg.subtitles[0];
    for (const bad of [
      { ...raw, id: '../x' }, { ...raw, sourceKey: 'A'.repeat(64) }, { ...raw, revision: 'x' },
      { ...raw, owner: 'local' }, { ...raw, title: '' }, { ...raw, segments: [] },
      { ...raw, segments: [seg, seg] }, delivery(61),
      ...[
        { id: '../file' }, { id: 'shot_00' }, { id: 'shot_61' }, { host: 1 }, { asset: 'a.mp4' },
        { hasBroll: 1 }, { hasBroll: null }, { flowLayout: 'invalid' }, { flowLayout: null },
        { host: false, hasBroll: false }, { host: false, flowLayout: 'auto' }, { host: false, flowLayout: 'pip' },
        { flowLayout: 'split' }, { flowLayout: 'pip' }, { flowLayout: 'demo' }, { sourceDurationSec: 5 },
        { durationSec: 0 }, { sourceDurationSec: Infinity }, { subtitles: [] },
        { subtitles: [cue, cue] }, { subtitles: [{ ...cue, zh: ' ' }] }, { subtitles: [{ ...cue, startSec: NaN }] },
        { subtitles: [{ ...cue, startSec: -1 }] }, { subtitles: [{ ...cue, endSec: 10 }] },
        { subtitles: [{ ...cue, path: '/tmp/a' }] }, { subtitles: [{ ...cue, en: 'abc\ndef' }] },
      ].map(changes => ({ ...raw, segments: [{ ...seg, ...changes }] })),
    ]) await expect(controller.sync(req, bad)).rejects.toThrow(BadRequestException);
    expect(media).not.toHaveBeenCalled();
    expect(store.list('local')).toEqual([]);
  });

  it('缺片、空文件、错误的 MIME 类型都不登记半成品', async () => {
    const raw = delivery();
    media.mockRejectedValueOnce(new NotFoundException());
    await expect(controller.sync(req, raw)).rejects.toThrow(NotFoundException);
    media.mockResolvedValueOnce(new Response(null, { status: 416 }));
    await expect(controller.sync(req, raw)).rejects.toThrow(BadRequestException);
    media.mockResolvedValueOnce(response('invalid.wav'));
    await expect(controller.sync(req, raw)).rejects.toThrow(BadRequestException);
    expect(store.list('local')).toEqual([]);
  });
});
