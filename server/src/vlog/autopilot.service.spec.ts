import { ConfigService } from '@nestjs/config';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EngineError } from '../agent/engine-port';
import type { EnginePreviewJob, StudioEngineAdapter } from '../agent/studio-engine.adapter';
import type { ModelSettings } from '../llm/model-settings';
import { AutopilotService } from './autopilot.service';
import { VlogStore, type Character } from './vlog.store';

describe('AutopilotService（指数退避重试与仅重跑失败片段）', () => {
  let dir: string;
  let store: VlogStore;
  let service: AutopilotService;
  let engine: {
    characters: jest.Mock;
    characterJobStatus: jest.Mock;
    generatePortrait: jest.Mock;
    handoff: jest.Mock;
    submitVlog: jest.Mock;
    previewStatus: jest.Mock;
    updateVlogPackaging: jest.Mock;
  };
  let models: { videoMaxDuration: jest.Mock };

  const owner = 'local';
  const character: Character = {
    id: 'a'.repeat(32),
    name: '林夏',
    look: '齐肩短发',
    voice: 'Vivian',
    emotion: 'calm',
    portrait: null,
  };

  function setupEpisode(beatCount = 3, transitions?: Array<'cut' | 'continue'>) {
    const project = store.create(owner, '测试频道', character);
    const beats = Array.from({ length: beatCount }, (_, i) => ({
      type: 'selfie' as const,
      seconds: 4,
      transition: transitions?.[i] ?? ('cut' as const),
      scene: `场景 ${i + 1}`,
      detail: '',
      action: `动作 ${i + 1}`,
      line: `台词 ${i + 1}`,
      sound: '环境音',
      continuity: '',
    }));
    const episode = store.addEpisode(owner, project.id, {
      topic: '城市散步',
      beats,
      event: '散步完成',
      source: 'demo',
      snapshot: { character, diary: { version: 0, entries: [] } },
    });
    return { project, episode };
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'studio-autopilot-spec-'));
    const config = new ConfigService({
      VLOG_DATA_DIR: dir,
      AUTOPILOT_MAX_RETRIES: '2',
      AUTOPILOT_RETRY_BASE_MS: '5',
      AUTOPILOT_RETRY_MAX_MS: '40',
      AUTOPILOT_RETRY_BACKOFF_FACTOR: '2',
      AUTOPILOT_RETRY_JITTER_RATIO: '0',
    });
    store = new VlogStore(config);
    engine = {
      characters: jest.fn().mockResolvedValue([character]),
      characterJobStatus: jest.fn(),
      generatePortrait: jest.fn(),
      handoff: jest.fn().mockResolvedValue({ file: 'agent-run.json', shotCount: 3, job: null }),
      submitVlog: jest.fn(),
      previewStatus: jest.fn(),
      updateVlogPackaging: jest.fn().mockResolvedValue(undefined),
    };
    models = { videoMaxDuration: jest.fn().mockReturnValue(15) };
    service = new AutopilotService(
      config,
      store,
      engine as unknown as StudioEngineAdapter,
      models as unknown as ModelSettings,
    );
  });

  afterEach(() => {
    service.onModuleDestroy();
    rmSync(dir, { recursive: true, force: true });
  });

  it('对提交片段时的 429 / 5xx / 超时执行指数退避重试并成功', async () => {
    const { project, episode } = setupEpisode(1);
    let attempts = 0;
    engine.submitVlog.mockImplementation(async (_file, _req, shot) => {
      if (shot === 1) {
        attempts++;
        if (attempts === 1) throw new EngineError('engine_unavailable'); // 429/5xx
        if (attempts === 2) throw new DOMException('timeout', 'TimeoutError');
        return { id: 'job-shot-1', status: 'queued', stage: null, progress: null } satisfies EnginePreviewJob;
      }
      return { id: 'job-export', status: 'queued', stage: null, progress: null } satisfies EnginePreviewJob;
    });

    const task = service.start({ owner, projectId: project.id, episodeId: episode.id });
    const afterSubmit = await service.advance(owner, task.id);
    expect(attempts).toBe(3);
    expect(afterSubmit.phase).toBe('rendering_shots');
    expect(afterSubmit.shotStates?.[1]).toMatchObject({ shot: 1, status: 'queued', jobId: 'job-shot-1' });
  });

  it('遇到不可重试的 engine_rejected 错误立即失败不浪费重试配额', async () => {
    const { project, episode } = setupEpisode(1);
    engine.handoff.mockRejectedValue(new EngineError('engine_rejected'));

    const task = service.start({ owner, projectId: project.id, episodeId: episode.id });
    const failed = await service.advance(owner, task.id);
    expect(failed.phase).toBe('failed');
    expect(engine.handoff).toHaveBeenCalledTimes(1);
  });

  it('片段运行返回 retryable=true（429/5xx/超时）时仅重跑该失败片段，保留已成功片段', async () => {
    const { project, episode } = setupEpisode(2);
    let shot2Submissions = 0;
    engine.submitVlog.mockImplementation(async (_file, _req, shot) => {
      if (shot === 1) return { id: 'job-1', status: 'queued', stage: null, progress: null };
      if (shot === 2) {
        shot2Submissions++;
        return { id: `job-2-${shot2Submissions}`, status: 'queued', stage: null, progress: null };
      }
      return { id: 'job-export', status: 'queued', stage: null, progress: null };
    });
    let exportPolls = 0;
    engine.previewStatus.mockImplementation(async (jobId: string): Promise<EnginePreviewJob> => {
      if (jobId === 'job-1') return { id: jobId, status: 'succeeded', stage: null, progress: null };
      if (jobId === 'job-2-1') return { id: jobId, status: 'failed', stage: null, progress: null, retryable: true, errorKind: 'rate_limit' };
      if (jobId === 'job-2-2') return { id: jobId, status: 'succeeded', stage: null, progress: null };
      exportPolls++;
      return { id: jobId, status: exportPolls === 1 ? 'queued' : 'succeeded', stage: null, progress: null };
    });

    const task = service.start({ owner, projectId: project.id, episodeId: episode.id });
    await service.advance(owner, task.id); // 提交 shot 1, shot 2
    expect(shot2Submissions).toBe(1);

    // 轮询：shot 1 成功，shot 2 触发瞬态失败并进入 retry_wait
    const waiting = await service.advance(owner, task.id);
    expect(waiting.phase).toBe('rendering_shots');
    expect(waiting.progress).toEqual({ doneShots: 1, totalShots: 2 });
    expect(waiting.shotStates?.[1]?.status).toBe('succeeded');
    expect(waiting.shotStates?.[2]).toMatchObject({ shot: 2, status: 'retry_wait', attempts: 1, lastError: 'rate_limit' });

    // 等退避时间过去后再推进：只重提交 shot 2，shot 1 不重跑
    await new Promise((r) => setTimeout(r, 15));
    const resubmitted = await service.advance(owner, task.id);
    expect(shot2Submissions).toBe(2);
    expect(resubmitted.shotStates?.[2]?.jobId).toBe('job-2-2');
    expect(engine.submitVlog.mock.calls.filter((call) => call[2] === 1)).toHaveLength(1);

    // shot 2-2 成功 -> 提交合成 -> 成片完成
    const exporting = await service.advance(owner, task.id);
    expect(exporting.phase).toBe('exporting');
    const done = await service.advance(owner, task.id);
    expect(done.phase).toBe('succeeded');
  });

  it('单期失败后通过 retryFailed 仅重跑失败片段，跳过已成功片段', async () => {
    const { project, episode } = setupEpisode(3);
    let shot2Attempt = 0;
    engine.submitVlog.mockImplementation(async (_file, _req, shot) => {
      if (shot === 1) return { id: 'job-1', status: 'queued', stage: null, progress: null };
      if (shot === 2) {
        shot2Attempt++;
        return { id: `job-2-${shot2Attempt}`, status: 'queued', stage: null, progress: null };
      }
      if (shot === 3) return { id: 'job-3', status: 'queued', stage: null, progress: null };
      return { id: 'job-export', status: 'queued', stage: null, progress: null };
    });
    let exportPolls = 0;
    engine.previewStatus.mockImplementation(async (jobId: string): Promise<EnginePreviewJob> => {
      if (jobId === 'job-1' || jobId === 'job-3' || jobId === 'job-2-2') {
        return { id: jobId, status: 'succeeded', stage: null, progress: null };
      }
      if (jobId === 'job-export') {
        exportPolls++;
        return { id: jobId, status: exportPolls === 1 ? 'queued' : 'succeeded', stage: null, progress: null };
      }
      return { id: jobId, status: 'failed', stage: null, progress: null, retryable: false };
    });

    const task = service.start({ owner, projectId: project.id, episodeId: episode.id });
    await service.advance(owner, task.id);
    const failed = await service.advance(owner, task.id);
    expect(failed.phase).toBe('failed');
    expect(failed.progress).toEqual({ doneShots: 1, totalShots: 3 });

    const resumed = await service.retryFailed(owner, task.id);
    // shot 1 和 shot 3 已成功被保留，只重新提交 shot 2
    expect(resumed.shotStates?.[1]?.status).toBe('succeeded');
    expect(resumed.shotStates?.[3]?.status).toBe('succeeded');
    expect(resumed.shotStates?.[2]?.jobId).toBe('job-2-2');
    expect(engine.submitVlog.mock.calls.filter((c) => c[2] === 1)).toHaveLength(1);
    expect(engine.submitVlog.mock.calls.filter((c) => c[2] === 3)).toHaveLength(1);
    expect(engine.submitVlog.mock.calls.filter((c) => c[2] === 2)).toHaveLength(2);

    const exporting = await service.advance(owner, task.id);
    expect(exporting.phase).toBe('exporting');
    const succeeded = await service.advance(owner, task.id);
    expect(succeeded.phase).toBe('succeeded');
  });
});
