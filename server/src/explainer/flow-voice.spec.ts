import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StudioEngineAdapter } from '../agent/studio-engine.adapter';
import type { StudioRequest } from '../auth/session';
import type { ModelSettings } from '../llm/model-settings';
import { ExplainerController } from './explainer.controller';
import { ExplainerService } from './explainer.service';
import { ExplainerStore } from './explainer.store';
import type { VolcengineTtsService } from './volcengine-tts.service';

const voiceId = 'a'.repeat(32);
const alternate = 'b'.repeat(32);
const version = 'c'.repeat(64);
const req = { socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:3000' } } as StudioRequest;
const draft = { topic: '照片放大', formatPreset: 'tutorial_16_9', flowStudio: true, autoGenerate: false };

describe('本机 Flow 固定音色', () => {
  let dir: string;
  let store: ExplainerStore;
  let service: ExplainerService;
  let controller: ExplainerController;
  const lookup = jest.fn();
  const localTts = jest.fn();
  const cloud = jest.fn();
  const endpoint = jest.fn();

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'studio-flow-clone-'));
    jest.replaceProperty(process, 'env', { ...process.env, EXPLAINER_DATA_DIR: dir, STUDIO_MANAGED: '0' });
    store = new ExplainerStore();
    lookup.mockReset().mockResolvedValue(version);
    localTts.mockReset().mockResolvedValue({ asset: 'seg_hook_rec.wav', hasVideo: false, durationSec: 2 });
    endpoint.mockReset().mockReturnValue({ provider: 'volcengineVoice2', model: 'remote', speedRatio: 1.05 });
    cloud.mockReset();
    service = new ExplainerService(store, {
      localFlowCloneVersion: lookup, synthesizeExplainerSegmentLocalTts: localTts,
    } as unknown as StudioEngineAdapter, undefined, undefined,
    { synthesize: cloud } as unknown as VolcengineTtsService, undefined, undefined,
    { endpoint } as unknown as ModelSettings);
    controller = new ExplainerController(service);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  test('仅本机会话能读写私有设置，返回值仅含 ID，重启后仍可复用或清除', async () => {
    expect(await controller.getFlowVoiceDefault(req)).toEqual({ voiceId: null });
    expect(await controller.saveFlowVoiceDefault(req, { voiceId })).toEqual({ voiceId });
    const file = join(dir, 'flow-voice-default.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ voiceId, version });
    expect(new ExplainerStore().localFlowVoice()).toEqual({ voiceId, version });
    expect(await controller.getFlowVoiceDefault(req)).toEqual({ voiceId });
    expect(store.list('local')).toEqual([]);
    lookup.mockResolvedValue(null);
    await expect(controller.saveFlowVoiceDefault(req, { voiceId: alternate })).rejects.toThrow('重新固定');
    expect(store.localFlowVoice()?.voiceId).toBe(voiceId);
    await expect(controller.getFlowVoiceDefault(req)).rejects.toThrow('重新固定');
    expect(await controller.saveFlowVoiceDefault(req, { voiceId: null })).toEqual({ voiceId: null });
    expect(await controller.getFlowVoiceDefault(req)).toEqual({ voiceId: null });
    writeFileSync(file, '{}');
    await expect(controller.create(req, draft)).rejects.toThrow('重新固定');
    await controller.saveFlowVoiceDefault(req, { voiceId: null });
    expect((await controller.create(req, draft)).voiceId).toBeUndefined();
  });

  test('拒绝托管、多用户、代理、非法 ID 和额外字段，不查询及写入本机资产', async () => {
    for (const body of [null, {}, [], { voiceId, version }, { voiceId: '' }, { voiceId: voiceId.toUpperCase() },
      { voiceId: voiceId + ' ' }, { voiceId: 123 }, { voiceId: '../ref.wav' }]) {
      await expect(controller.saveFlowVoiceDefault(req, body)).rejects.toThrow(BadRequestException);
    }
    await expect(controller.create(req, { ...draft, voiceId: {} })).rejects.toThrow(BadRequestException);
    const remote = { ...req, headers: { ...req.headers, 'x-forwarded-for': '127.0.0.1' } } as unknown as StudioRequest;
    expect(() => controller.getFlowVoiceDefault(remote)).toThrow(ForbiddenException);
    expect(() => controller.saveFlowVoiceDefault(remote, { voiceId })).toThrow(ForbiddenException);
    await expect(service.getFlowVoiceDefault('b'.repeat(64))).rejects.toThrow(ForbiddenException);
    process.env.STUDIO_MANAGED = '1';
    await expect(service.saveFlowVoiceDefault('local', { voiceId })).rejects.toThrow(ForbiddenException);
    expect(lookup).not.toHaveBeenCalled();
    expect(store.localFlowVoice()).toBeNull();
  });

  test('仅新建本机 Flow 项目继承默认，明确改选另一音色不启用原声模式，历史项目不迁移', async () => {
    const history = await controller.create(req, draft);
    await controller.saveFlowVoiceDefault(req, { voiceId });
    const native = await controller.create(req, draft);
    const same = await controller.create(req, { ...draft, voiceId });
    for (const p of [native, same]) expect(p).toMatchObject({ flowNativeVoice: true, voiceId, flowVoiceVersion: version });
    const other = await controller.create(req, { ...draft, voiceId: alternate, flowNativeVoice: true });
    expect(other.voiceId).toBe(alternate);
    expect(other.flowNativeVoice).toBeUndefined();
    expect((await controller.create(req, { ...draft, flowStudio: false })).voiceId).toBeUndefined();
    expect((await service.create('d'.repeat(64), draft)).voiceId).toBeUndefined();
    expect(service.update('local', history.id, { title: '编辑旧项目' }).voiceId).toBeUndefined();
    await controller.saveFlowVoiceDefault(req, { voiceId: alternate });
    expect(service.update('local', native.id, { voiceId, flowNativeVoice: false, flowVoiceVersion: 'x' }))
      .toMatchObject({ voiceId, flowNativeVoice: true, flowVoiceVersion: version });
    expect(() => service.update('local', native.id, { voiceId: '' })).toThrow(BadRequestException);
    const changed = service.update('local', native.id, { voiceId: alternate });
    expect(changed.voiceId).toBe(alternate);
    expect(changed.flowNativeVoice).toBeUndefined();
    expect(changed.flowVoiceVersion).toBeUndefined();
  });

  test('参考音频或文本替换后阻止新建和旧项目合成，重新固定只对后续新建生效', async () => {
    await controller.saveFlowVoiceDefault(req, { voiceId });
    const p = await controller.create(req, draft);
    // 这个测试只覆盖音色选择，沿用短稿夹具并关闭其他长篇校验。
    store.save('local', { ...p, longForm: undefined });
    lookup.mockResolvedValue('d'.repeat(64));
    await expect(controller.getFlowVoiceDefault(req)).rejects.toThrow('替换');
    await expect(controller.create(req, draft)).rejects.toThrow('替换');
    await expect(controller.create(req, { ...draft, voiceId })).rejects.toThrow('替换');
    expect((await controller.create(req, { ...draft, voiceId: alternate })).voiceId).toBe(alternate);
    await controller.saveFlowVoiceDefault(req, { voiceId });
    expect((await controller.create(req, draft)).flowVoiceVersion).toBe('d'.repeat(64));
    await expect(controller.synthesizeVoice(req, p.id, {})).rejects.toThrow('替换');
    await expect(service.verifyFlowProjectVoice({ ...p, flowVoiceVersion: undefined })).rejects.toThrow('版本记录');
    expect(localTts).not.toHaveBeenCalled();
    expect(cloud).not.toHaveBeenCalled();
  });

  test('已绑定音色的检查、单段重配和自动配音一律使用本地克隆，失败不回落云端或内置', async () => {
    await controller.saveFlowVoiceDefault(req, { voiceId });
    for (const selected of [voiceId, alternate]) {
      const p = await controller.create(req, { ...draft, voiceId: selected });
      store.save('local', { ...p, longForm: undefined });
      const segIds = [p.segments[0].id];
      const checked = service.checkVoice('local', p.id, { segIds, voiceId: '' });
      expect(checked).toMatchObject({ provider: 'local', speedRatio: 1 });
      const first = await service.synthesizeVoice('local', p.id, { segIds, expectedVoiceKey: checked.key });
      expect(first.results[0]).toMatchObject({ provider: 'local', status: 'ok' });
      const payload = localTts.mock.calls.at(-1)![3];
      expect(payload).toMatchObject({ voiceId: selected, requireClone: true, cloneVersion: version });
      expect(payload.builtinVoice).toBeUndefined();
      for (const strategy of ['local_first', 'volcengine_only']) {
        localTts.mockRejectedValueOnce(new BadRequestException('本地合成失败'));
        const result = await service.synthesizeVoice('local', p.id, { segIds, strategy, overwrite: true });
        expect(result.results[0].status).toBe('failed');
      }
    }
    expect(endpoint).not.toHaveBeenCalled();
    expect(cloud).not.toHaveBeenCalled();
  });
});
