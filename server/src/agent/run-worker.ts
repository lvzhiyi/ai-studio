import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EngineError } from './engine-port';
import { RunStore, RunView } from './run-store';
import { StudioEngineAdapter } from './studio-engine.adapter';
import { DramaRunService } from '../plugins/drama/drama-run.service';
import { modelOwner } from '../llm/model-settings';
import { computeBackoffDelay, isRetryableError, loadRetryConfig, type RetryConfig } from '../common/retry';

interface BackoffState {
  attempts: number;
  nextRetryAt: number;
  requestId?: string;
}

@Injectable()
export class RunWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(RunWorker.name);
  private readonly stop = new AbortController();
  private readonly retryConfig: RetryConfig;
  private timer?: ReturnType<typeof setInterval>;
  private drafting = false;
  private readonly checking = new Map<string, Promise<RunView>>();
  private readonly draftRetries = new Map<string, BackoffState>();
  private readonly previewRetries = new Map<string, BackoffState>();

  constructor(
    private readonly store: RunStore,
    private readonly drama: DramaRunService,
    private readonly engine: StudioEngineAdapter,
    @Optional() config?: ConfigService,
  ) {
    this.retryConfig = loadRetryConfig(config, 'RUN_WORKER');
  }

  onApplicationBootstrap(): void {
    this.tick();
    this.timer = setInterval(() => this.tick(), 2000).unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
    this.stop.abort();
  }

  get shutdownSignal(): AbortSignal {
    return this.stop.signal;
  }

  getRetryState(runId: string): { draft?: BackoffState; preview?: BackoffState } {
    return {
      draft: this.draftRetries.get(runId),
      preview: this.previewRetries.get(runId),
    };
  }

  tick(): void {
    if (this.stop.signal.aborted) return;
    const now = Date.now();
    for (const run of this.store.pending()) {
      if (run.status === 'created' && !this.drafting) {
        this.drafting = true;
        void this.draft(run.id);
      }
      if (run.preview) {
        const retry = this.previewRetries.get(run.id);
        if (retry && retry.requestId === run.preview.requestId && now < retry.nextRetryAt) {
          continue;
        }
        void this.reconcile(run);
      }
    }
    if (!this.drafting) {
      for (const [id, retry] of this.draftRetries.entries()) {
        if (now < retry.nextRetryAt) continue;
        const run = this.store.get(id);
        if (!run || run.status !== 'failed' || !isRetryableErrorCode(run.errorCode)) {
          this.draftRetries.delete(id);
          continue;
        }
        this.store.retryDraft(run.id, run.updatedAt);
        const refreshed = this.store.get(id);
        if (refreshed?.status === 'created') {
          this.drafting = true;
          void this.draft(id);
          break;
        }
      }
    }
  }

  reconcile(run: RunView): Promise<RunView> {
    if (!run.preview || !['submitting', 'queued', 'running'].includes(run.preview.status)) return Promise.resolve(run);
    const existing = this.checking.get(run.id);
    if (existing) return existing;
    const check = this.checkPreview(run).catch(() => {
      this.logger.warn('未能保存预览任务状态');
      return this.store.get(run.id) ?? run;
    }).finally(() => this.checking.delete(run.id));
    this.checking.set(run.id, check);
    return check;
  }

  private async draft(id: string): Promise<void> {
    try {
      if (this.store.tryStart(id) === 'started') {
        await this.drama.execute(id, () => {}, this.stop.signal);
        this.draftRetries.delete(id);
      }
    } catch (error) {
      if (this.stop.signal.aborted) return;
      if (isRetryableError(error)) {
        const attempts = this.draftRetries.get(id)?.attempts ?? 0;
        if (attempts < this.retryConfig.maxRetries) {
          const nextAttempt = attempts + 1;
          const delayMs = computeBackoffDelay(nextAttempt, this.retryConfig);
          this.draftRetries.set(id, { attempts: nextAttempt, nextRetryAt: Date.now() + delayMs });
          this.logger.warn(`拆分镜任务遇到瞬态错误，${delayMs}ms 后进行第 ${nextAttempt}/${this.retryConfig.maxRetries} 次重试`);
          return;
        }
      }
      this.draftRetries.delete(id);
      this.logger.warn('拆分镜任务执行失败');
    } finally {
      this.drafting = false;
    }
  }

  private async checkPreview(run: RunView): Promise<RunView> {
    const preview = run.preview!;
    const signal = this.stop.signal;
    const currentRetry = this.previewRetries.get(run.id);
    const attempts = currentRetry?.requestId === preview.requestId ? currentRetry.attempts : 0;

    try {
      // 不能确定提交是否被引擎接收时，始终重发同一个 requestId。
      const job = preview.jobId ? await this.engine.previewStatus(preview.jobId, signal)
        : await this.engine.submitPreview(run.file, preview.requestId, signal, modelOwner(this.store.owner(run.id)));

      if (job && job.status === 'failed' && job.retryable && attempts < this.retryConfig.maxRetries) {
        const nextAttempt = attempts + 1;
        const delayMs = computeBackoffDelay(nextAttempt, this.retryConfig);
        this.store.updatePreview(run.id, {
          ...preview,
          jobId: job.id,
          status: 'failed',
          stage: job.stage,
          progress: job.progress,
          errorCode: 'engine_unavailable',
        });
        const retried = this.store.requestPreview(run.id, preview.requestId);
        if (retried.preview) {
          this.previewRetries.set(run.id, {
            requestId: retried.preview.requestId,
            attempts: nextAttempt,
            nextRetryAt: Date.now() + delayMs,
          });
        }
        return retried;
      }

      if (job) {
        this.previewRetries.delete(run.id);
      }

      return this.store.updatePreview(run.id, job ? {
        ...preview, jobId: job.id, status: job.status, stage: job.stage, progress: job.progress, errorCode: null,
      } : { ...preview, errorCode: 'engine_job_missing' });
    } catch (error) {
      if (signal.aborted) return run;
      const rejected = error instanceof EngineError && error.code === 'engine_rejected';
      if (!rejected && isRetryableError(error) && attempts < this.retryConfig.maxRetries) {
        const nextAttempt = attempts + 1;
        const delayMs = computeBackoffDelay(nextAttempt, this.retryConfig);
        this.previewRetries.set(run.id, {
          requestId: preview.requestId,
          attempts: nextAttempt,
          nextRetryAt: Date.now() + delayMs,
        });
        return this.store.updatePreview(run.id, {
          ...preview,
          errorCode: 'engine_unavailable',
        });
      }
      this.previewRetries.delete(run.id);
      return this.store.updatePreview(run.id, {
        ...preview,
        status: rejected && !preview.jobId ? 'failed' : !rejected ? 'failed' : preview.status,
        errorCode: rejected ? 'engine_rejected' : 'engine_unavailable',
      });
    }
  }
}

function isRetryableErrorCode(code: string | null): boolean {
  return code === 'upstream_error' || code === 'engine_unavailable';
}
