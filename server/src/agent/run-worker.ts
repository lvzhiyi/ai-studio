import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { EngineError } from './engine-port';
import { RunStore, RunView } from './run-store';
import { StudioEngineAdapter } from './studio-engine.adapter';
import { DramaRunService } from '../plugins/drama/drama-run.service';
import { modelOwner } from '../llm/model-settings';

@Injectable()
export class RunWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(RunWorker.name);
  private readonly stop = new AbortController();
  private timer?: ReturnType<typeof setInterval>;
  private drafting = false;
  private readonly checking = new Map<string, Promise<RunView>>();

  constructor(private readonly store: RunStore, private readonly drama: DramaRunService,
    private readonly engine: StudioEngineAdapter) {}

  onApplicationBootstrap(): void {
    this.tick();
    this.timer = setInterval(() => this.tick(), 2000);
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
    this.stop.abort();
  }

  get shutdownSignal(): AbortSignal {
    return this.stop.signal;
  }

  tick(): void {
    if (this.stop.signal.aborted) return;
    for (const run of this.store.pending()) {
      if (run.status === 'created' && !this.drafting) {
        this.drafting = true;
        void this.draft(run.id);
      }
      if (run.preview) void this.reconcile(run);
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
      if (this.store.tryStart(id) === 'started') await this.drama.execute(id, () => {}, this.stop.signal);
    } catch {
      this.logger.warn('拆分镜任务执行失败');
    } finally {
      this.drafting = false;
    }
  }

  private async checkPreview(run: RunView): Promise<RunView> {
    const preview = run.preview!;
    const signal = this.stop.signal;
    try {
      // 不能确定提交是否被引擎接收时，始终重发同一个 requestId。
      const job = preview.jobId ? await this.engine.previewStatus(preview.jobId, signal)
        : await this.engine.submitPreview(run.file, preview.requestId, signal, modelOwner(this.store.owner(run.id)));
      return this.store.updatePreview(run.id, job ? {
        ...preview, jobId: job.id, status: job.status, stage: job.stage, progress: job.progress, errorCode: null,
      } : { ...preview, errorCode: 'engine_job_missing' });
    } catch (error) {
      if (signal.aborted) return run;
      const rejected = error instanceof EngineError && error.code === 'engine_rejected';
      return this.store.updatePreview(run.id, { ...preview,
        status: rejected && !preview.jobId ? 'failed' : preview.status,
        errorCode: rejected ? 'engine_rejected' : 'engine_unavailable' });
    }
  }
}
