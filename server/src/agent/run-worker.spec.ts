import { ConfigService } from '@nestjs/config';
import type { DramaRunService } from '../plugins/drama/drama-run.service';
import { EngineError, type EngineStoryboard } from './engine-port';
import { RunStore } from './run-store';
import { RunWorker } from './run-worker';
import type { EnginePreviewJob, StudioEngineAdapter } from './studio-engine.adapter';
import { ToolLoopError } from './tool-loop';

describe('RunWorker（指数退避重试与细粒度恢复）', () => {
  let store: RunStore;
  let drama: { execute: jest.Mock };
  let engine: { submitPreview: jest.Mock; previewStatus: jest.Mock };
  let worker: RunWorker;

  const storyboard: EngineStoryboard = {
    title: '雨夜',
    defaults: { voice: 'Vivian' },
    characters: {},
    shots: [{ id: 1, image: '雨夜街道', characters: [], line: '', duration: 3, motion: '固定' }],
  };

  let now: number;

  const flushMicrotasks = async () => {
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  };

  beforeEach(() => {
    now = 1_700_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    store = new RunStore();
    drama = { execute: jest.fn() };
    engine = { submitPreview: jest.fn(), previewStatus: jest.fn() };
    worker = new RunWorker(
      store,
      drama as unknown as DramaRunService,
      engine as unknown as StudioEngineAdapter,
      new ConfigService({
        RUN_WORKER_MAX_RETRIES: '2',
        RUN_WORKER_RETRY_BASE_MS: '10',
        RUN_WORKER_RETRY_MAX_MS: '50',
        RUN_WORKER_RETRY_BACKOFF_FACTOR: '2',
        RUN_WORKER_RETRY_JITTER_RATIO: '0',
      }),
    );
  });

  afterEach(() => {
    worker.onModuleDestroy();
    jest.restoreAllMocks();
  });

  it('预览提交遇到超时 / 5xx / 429 时记录指数退避并在窗口期后重放同一 requestId', async () => {
    const created = store.create({ story: '一段至少十个字的故事正文', characters: [], title: '雨夜', file: '' });
    store.tryStart(created.id);
    store.finish(created.id, { status: 'succeeded', tools: [], storyboard, file: `agent-run-${created.id}.json` });
    const requested = store.requestPreview(created.id);
    const reqId = requested.preview!.requestId;

    engine.submitPreview.mockRejectedValueOnce(new EngineError('engine_unavailable'));
    const firstAttempt = await worker.reconcile(requested);
    expect(firstAttempt.preview).toMatchObject({ status: 'submitting', errorCode: 'engine_unavailable', requestId: reqId });
    const state1 = worker.getRetryState(created.id).preview;
    expect(state1).toMatchObject({ attempts: 1, requestId: reqId });

    // 退避窗口内 tick() 不重复请求
    now += 5;
    worker.tick();
    await flushMicrotasks();
    expect(engine.submitPreview).toHaveBeenCalledTimes(1);

    // 等退避窗口到期，tick() 自动重试并成功
    now += 15;
    engine.submitPreview.mockResolvedValueOnce({ id: 'job-ok', status: 'queued', stage: null, progress: null } satisfies EnginePreviewJob);
    worker.tick();
    await flushMicrotasks();

    const updated = store.get(created.id)!;
    expect(engine.submitPreview).toHaveBeenCalledTimes(2);
    expect(engine.submitPreview.mock.calls[1][1]).toBe(reqId);
    expect(updated.preview).toMatchObject({ jobId: 'job-ok', status: 'queued', errorCode: null });
    expect(worker.getRetryState(created.id).preview).toBeUndefined();
  });

  it('预览重试达到上限后将状态标记为 failed；不可重试的 engine_rejected 立即失败', async () => {
    const created = store.create({ story: '一段至少十个字的故事正文', characters: [], title: '雨夜', file: '' });
    store.tryStart(created.id);
    store.finish(created.id, { status: 'succeeded', tools: [], storyboard, file: `agent-run-${created.id}.json` });
    const requested = store.requestPreview(created.id);

    engine.submitPreview.mockRejectedValue(new DOMException('timeout', 'TimeoutError'));
    await worker.reconcile(store.get(created.id)!); // attempt 1
    await worker.reconcile(store.get(created.id)!); // attempt 2
    const exhausted = await worker.reconcile(store.get(created.id)!); // maxRetries=2 exhausted
    expect(exhausted.preview?.status).toBe('failed');
    expect(exhausted.preview?.errorCode).toBe('engine_unavailable');

    const second = store.create({ story: '另一段至少十个字的故事正文', characters: [], title: '晴天', file: '' });
    store.tryStart(second.id);
    store.finish(second.id, { status: 'succeeded', tools: [], storyboard, file: `agent-run-${second.id}.json` });
    const req2 = store.requestPreview(second.id);
    engine.submitPreview.mockRejectedValueOnce(new EngineError('engine_rejected'));
    const rejected = await worker.reconcile(req2);
    expect(rejected.preview?.status).toBe('failed');
    expect(rejected.preview?.errorCode).toBe('engine_rejected');
  });

  it('拆分镜任务遇到 upstream_error / engine_unavailable 时按退避重试并复用已生成分镜', async () => {
    const created = store.create({ story: '一段至少十个字的故事正文', characters: [], title: '雨夜', file: 'demo.json' });

    drama.execute.mockImplementationOnce(async (id: string) => {
      store.finish(id, { status: 'failed', tools: [{ name: 'draft_storyboard', ok: true, summary: 'ok' }], storyboard, errorCode: 'engine_unavailable' });
      throw new ToolLoopError('engine_unavailable');
    });

    worker.tick();
    await flushMicrotasks();
    expect(store.get(created.id)).toMatchObject({ status: 'failed', errorCode: 'engine_unavailable', storyboard });
    expect(worker.getRetryState(created.id).draft?.attempts).toBe(1);

    now += 20;
    drama.execute.mockImplementationOnce(async (id: string) => {
      // 细粒度恢复：store 中的 storyboard 仍保留，可直接交给引擎而不重调 LLM
      expect(store.get(id)?.storyboard).toEqual(storyboard);
      store.finish(id, { status: 'succeeded', tools: [], storyboard, file: 'demo.json' });
      return { file: 'demo.json', shotCount: 1, job: null, storyboard };
    });

    worker.tick();
    await flushMicrotasks();
    expect(store.get(created.id)?.status).toBe('succeeded');
    expect(worker.getRetryState(created.id).draft).toBeUndefined();
  });

  it('draftRetries 在任务转为不可重试或已成功时自动清理；reconcile 保存状态异常时降级返回', async () => {
    const created = store.create({ story: '一段至少十个字的故事正文', characters: [], title: '雨夜', file: '' });
    drama.execute.mockImplementationOnce(async (id: string) => {
      store.finish(id, { status: 'failed', tools: [], errorCode: 'engine_unavailable' });
      throw new ToolLoopError('engine_unavailable');
    });
    worker.tick();
    await flushMicrotasks();
    expect(worker.getRetryState(created.id).draft?.attempts).toBe(1);

    // 外部将状态改成 succeeded 后，退避到期 tick() 会清理 draftRetries
    store.retryDraft(created.id, store.get(created.id)!.updatedAt);
    store.tryStart(created.id);
    store.finish(created.id, { status: 'succeeded', tools: [], storyboard, file: `agent-run-${created.id}.json` });
    now += 20;
    worker.tick();
    expect(worker.getRetryState(created.id).draft).toBeUndefined();

    const req = store.requestPreview(created.id);
    jest.spyOn(store, 'updatePreview').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    engine.submitPreview.mockResolvedValueOnce({ id: 'job-x', status: 'queued', stage: null, progress: null });
    const fallback = await worker.reconcile(req);
    expect(fallback.id).toBe(created.id);
  });

  it('引擎任务返回 failed 且 retryable=true 时自动安排退避重试', async () => {
    const created = store.create({ story: '一段至少十个字的故事正文', characters: [], title: '雨夜', file: '' });
    store.tryStart(created.id);
    store.finish(created.id, { status: 'succeeded', tools: [], storyboard, file: `agent-run-${created.id}.json` });
    const req1 = store.requestPreview(created.id);
    const reqId1 = req1.preview!.requestId;

    engine.submitPreview.mockResolvedValueOnce({ id: 'job-fail', status: 'queued', stage: null, progress: null });
    const queued = await worker.reconcile(req1);
    expect(queued.preview?.jobId).toBe('job-fail');

    engine.previewStatus.mockResolvedValueOnce({
      id: 'job-fail', status: 'failed', stage: '出图', progress: [0, 1], retryable: true, errorKind: 'rate_limit',
    });
    const rescheduled = await worker.reconcile(queued);
    expect(rescheduled.preview?.status).toBe('submitting');
    expect(rescheduled.preview?.jobId).toBeNull();
    expect(rescheduled.preview?.requestId).not.toBe(reqId1);
    expect(worker.getRetryState(created.id).preview?.attempts).toBe(1);
  });
});
