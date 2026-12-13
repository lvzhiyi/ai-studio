import { ConfigService } from '@nestjs/config';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CostService } from '../cost/cost.service';
import { CostStore } from '../cost/cost.store';
import { BudgetExceededException } from '../cost/cost.types';
import { ModelSettings } from '../llm/model-settings';
import { AvatarVideoService } from './avatar-video.service';

describe('AvatarVideoService 数字分身生成与计费', () => {
  const prevModelsDir = process.env.MODEL_DATA_DIR;
  const prevCostDir = process.env.COST_DATA_DIR;
  const prevQueueBase = process.env.FAL_QUEUE_BASE_URL;
  const prevStorageBase = process.env.FAL_STORAGE_BASE_URL;
  let modelsDir: string;
  let costDir: string;

  beforeEach(() => {
    modelsDir = mkdtempSync(join(tmpdir(), 'studio-avatar-models-'));
    costDir = mkdtempSync(join(tmpdir(), 'studio-avatar-cost-'));
    process.env.MODEL_DATA_DIR = modelsDir;
    process.env.COST_DATA_DIR = costDir;
    process.env.FAL_QUEUE_BASE_URL = 'https://queue.fal.run';
    process.env.FAL_STORAGE_BASE_URL = 'https://rest.alpha.fal.ai';
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (prevModelsDir === undefined) delete process.env.MODEL_DATA_DIR;
    else process.env.MODEL_DATA_DIR = prevModelsDir;
    if (prevCostDir === undefined) delete process.env.COST_DATA_DIR;
    else process.env.COST_DATA_DIR = prevCostDir;
    if (prevQueueBase === undefined) delete process.env.FAL_QUEUE_BASE_URL;
    else process.env.FAL_QUEUE_BASE_URL = prevQueueBase;
    if (prevStorageBase === undefined) delete process.env.FAL_STORAGE_BASE_URL;
    else process.env.FAL_STORAGE_BASE_URL = prevStorageBase;
    rmSync(modelsDir, { recursive: true, force: true });
    rmSync(costDir, { recursive: true, force: true });
  });

  function createFalEnv() {
    const cfg = new ConfigService();
    const models = new ModelSettings();
    const costStore = new CostStore(cfg);
    const cost = new CostService(cfg, costStore);
    models.add('local', {
      name: 'fal Kling',
      provider: 'kling',
      apiKey: 'fal-test-secret-1234',
    });
    const service = new AvatarVideoService(models, cost);
    return { models, cost, service };
  }

  test('未配置 fal 视频密钥时 status 为 false 且生成清晰报错', async () => {
    const models = new ModelSettings();
    const service = new AvatarVideoService(models);
    expect(service.status('local').configured).toBe(false);
    await expect(
      service.generate('local', {
        portraitPng: Buffer.from('png'),
        audioWav: Buffer.from('wav'),
        durationSec: 6,
        model: 'kling_avatar_v2_std',
        projectId: 'proj-1',
        segId: 'hook',
      }),
    ).rejects.toThrow(/模型管理/);
  });

  test('OmniHuman v1.5 超过 60 秒限制时提示改用 Kling AI Avatar v2', async () => {
    const { service } = createFalEnv();
    await expect(
      service.generate('local', {
        portraitPng: Buffer.from('png'),
        audioWav: Buffer.from('wav'),
        durationSec: 75,
        model: 'omnihuman_v1_5',
        projectId: 'proj-1',
        segId: 'walkthrough_1',
      }),
    ).rejects.toThrow(/Kling AI Avatar v2/);
  });

  test('触发单任务或日预算熔断时直接拦截不发远端请求', async () => {
    const { cost, service } = createFalEnv();
    cost.updateBudget('local', { dailyLimitUsd: 0.01 });
    cost.recordVideoUsage({
      context: { owner: 'local', projectId: 'proj-1', taskId: 'pre' },
      kind: 'video',
      provider: 'kling',
      model: 'fal-ai/kling-video/ai-avatar/v2/standard',
      videoSec: 1,
    });
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    await expect(
      service.generate('local', {
        portraitPng: Buffer.from('png'),
        audioWav: Buffer.from('wav'),
        durationSec: 10,
        model: 'kling_avatar_v2_std',
        projectId: 'proj-1',
        segId: 'hook',
      }),
    ).rejects.toThrow(BudgetExceededException);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('正常流程：上传 PNG+WAV -> 提交队列 -> 轮询状态 -> 下载 MP4 并精确记账', async () => {
    const { cost, service } = createFalEnv();
    expect(service.status('local')).toMatchObject({ configured: true, providerLabel: 'fal · Kling 2.6 Pro' });

    const fakeMp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypmp42\0\0\0\0mp42')]);
    let uploadSeq = 0;

    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://rest.alpha.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3') {
        uploadSeq += 1;
        return Response.json({
          upload_url: `https://fal.media/upload/${uploadSeq}`,
          file_url: `https://v3.fal.media/files/${uploadSeq}`,
        });
      }
      if (url.startsWith('https://fal.media/upload/')) {
        return new Response(null, { status: 200 });
      }
      if (url === 'https://queue.fal.run/fal-ai/kling-video/ai-avatar/v2/standard') {
        const body = JSON.parse(String(init?.body)) as { image_url: string; audio_url: string; prompt: string };
        expect(body.image_url).toMatch(/^https:\/\/v3\.fal\.media\/files\//);
        expect(body.audio_url).toMatch(/^https:\/\/v3\.fal\.media\/files\//);
        return Response.json({
          request_id: 'req-avatar-1',
          status_url: 'https://queue.fal.run/fal-ai/kling-video/requests/req-avatar-1/status',
          response_url: 'https://queue.fal.run/fal-ai/kling-video/requests/req-avatar-1',
        });
      }
      if (url === 'https://queue.fal.run/fal-ai/kling-video/requests/req-avatar-1/status') {
        return Response.json({ status: 'COMPLETED' });
      }
      if (url === 'https://queue.fal.run/fal-ai/kling-video/requests/req-avatar-1') {
        return Response.json({ video: { url: 'https://v3b.fal.media/avatar-result.mp4' } });
      }
      if (url === 'https://v3b.fal.media/avatar-result.mp4') {
        return new Response(new Uint8Array(fakeMp4), { status: 200 });
      }
      throw new Error(`unexpected fetch url: ${url}`);
    });

    const out = await service.generate('local', {
      portraitPng: Buffer.from('fake-png'),
      audioWav: Buffer.from('fake-wav'),
      durationSec: 10,
      model: 'kling_avatar_v2_std',
      prompt: 'Friendly tech presenter',
      projectId: 'proj-avatar-1',
      segId: 'hook',
    });

    expect(out.model).toBe('kling_avatar_v2_std');
    expect(out.video.equals(fakeMp4)).toBe(true);

    const ledger = cost.summarize('local');
    expect(ledger.today.calls).toBe(1);
    expect(ledger.today.costUsd).toBeCloseTo(0.56, 4);
  });
});
