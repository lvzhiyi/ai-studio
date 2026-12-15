import { shotPrompt } from './vlog-prompt';
import { BadRequestException, Injectable, Logger, NotFoundException, Optional, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { StudioEngineAdapter, type EnginePreviewJob } from '../agent/studio-engine.adapter';
import { computeBackoffDelay, isRetryableError, loadRetryConfig, retryAsync, type RetryConfig } from '../common/retry';
import { CostService } from '../cost/cost.service';
import { BudgetExceededException } from '../cost/cost.types';
import { ModelSettings } from '../llm/model-settings';
import { defaultPackaging, renderStoryboard, resolveEpisodePackaging } from './vlog-prompt';
import { VlogStore, type Episode, type PublishMeta, type RenderTask } from './vlog.store';

export type AutopilotPhase = 'waiting_portrait' | 'rendering_shots' | 'exporting' | 'succeeded' | 'failed';
export type AutopilotShotStatus = 'pending' | 'queued' | 'running' | 'retry_wait' | 'succeeded' | 'failed';

export interface AutopilotShotState {
  shot: number;
  status: AutopilotShotStatus;
  jobId?: string;
  attempts: number;
  nextRetryAt?: string;
  lastError?: string;
}

export interface AutopilotExportState {
  status: AutopilotShotStatus;
  jobId?: string;
  attempts: number;
  nextRetryAt?: string;
  lastError?: string;
}

export interface AutopilotTask {
  id: string;
  owner: string;
  projectId: string;
  episodeId: string;
  batchId?: string;
  characterId: string;
  portraitJobId?: string;
  phase: AutopilotPhase;
  progress: { doneShots: number; totalShots: number };
  shotStates?: Record<number, AutopilotShotState>;
  exportState?: AutopilotExportState;
  retryCount?: number;
  nextRetryAt?: string;
  lastError?: string;
  webhookUrl?: string;
  webhookDelivered?: boolean;
  webhookError?: string;
  error?: string;
  downloadPath?: string;
  coverDownloadPath?: string;
  createdAt: string;
  updatedAt: string;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const SCOPE_DIR = /^(local|[0-9a-f]{64})$/;
const METADATA_HOSTS = new Set(['169.254.169.254', 'metadata.google.internal']);

export function validateWebhookUrl(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || raw.length > 500) {
    throw new BadRequestException('webhookUrl 格式不正确（最多 500 字符）');
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let url: URL;
  try { url = new URL(trimmed); }
  catch { throw new BadRequestException('webhookUrl 不是合法的 HTTP(S) 地址'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BadRequestException('webhookUrl 仅支持 http 或 https 协议');
  }
  if (METADATA_HOSTS.has(url.hostname.toLowerCase())) {
    throw new BadRequestException('webhookUrl 不允许指向元数据地址');
  }
  const allowlist = (process.env.STUDIO_WEBHOOK_ALLOWLIST ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (allowlist.length) {
    const matched = allowlist.some((rule) => (
      rule.includes('://') ? trimmed.startsWith(rule) : url.hostname.toLowerCase() === rule.toLowerCase()
    ));
    if (!matched) throw new BadRequestException('webhookUrl 不在允许的回调白名单内');
  }
  return trimmed;
}

@Injectable()
export class AutopilotService implements OnModuleInit, OnModuleDestroy {
  private readonly root: string;
  private readonly logger = new Logger(AutopilotService.name);
  private readonly running = new Map<string, Promise<AutopilotTask>>();
  private readonly stop = new AbortController();
  private readonly retryConfig: RetryConfig;
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;

  constructor(
    private readonly config: ConfigService,
    private readonly store: VlogStore,
    private readonly engine: StudioEngineAdapter,
    private readonly models: ModelSettings,
    @Optional() private readonly cost?: CostService,
  ) {
    this.root = config.get<string>('VLOG_DATA_DIR') || join(config.get<string>('RUN_DATA_DIR') || 'data/runs', 'vlog');
    this.retryConfig = loadRetryConfig(config, 'AUTOPILOT');
  }

  onModuleInit() {
    const raw = Number(this.config.get<string>('AUTOPILOT_POLL_MS') ?? 5000);
    const interval = Number.isFinite(raw) && raw >= 200 ? raw : 5000;
    this.timer = setInterval(() => void this.tick(), interval).unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
    this.stop.abort();
  }

  async tick() {
    if (this.ticking || this.stop.signal.aborted) return;
    this.ticking = true;
    try {
      for (const owner of listEntries(this.root).filter((name) => SCOPE_DIR.test(name))) {
        for (const task of this.listTasks(owner)) {
          if (this.stop.signal.aborted) return;
          if (task.phase === 'succeeded' || task.phase === 'failed') continue;
          await this.advance(owner, task.id);
        }
      }
    } catch {
      this.logger.warn('Autopilot 后台推进异常，将在下一周期重试');
    } finally {
      this.ticking = false;
    }
  }

  start(input: {
    owner: string;
    projectId: string;
    episodeId: string;
    portraitJobId?: string;
    webhookUrl?: string;
    retryFailedOnly?: boolean;
    batchId?: string;
  }): AutopilotTask {
    const { owner, projectId, episodeId, portraitJobId, webhookUrl, batchId } = input;
    const project = this.store.project(owner, projectId);
    const episode = this.store.renderEpisode(owner, projectId, episodeId);

    this.cost?.assertWithinBudget(owner, { projectId, ...(batchId && { batchId }) });

    const existing = this.listTasks(owner).find(
      (item) => item.projectId === projectId && item.episodeId === episodeId
        && !['succeeded', 'failed'].includes(item.phase),
    );
    if (existing) {
      if (webhookUrl && !existing.webhookUrl) {
        existing.webhookUrl = webhookUrl;
        this.saveTask(existing);
      }
      return existing;
    }

    const now = new Date().toISOString();
    const task: AutopilotTask = {
      id: randomUUID(),
      owner,
      projectId,
      episodeId,
      ...(batchId && { batchId }),
      characterId: project.characterId,
      ...(portraitJobId && { portraitJobId }),
      phase: portraitJobId ? 'waiting_portrait' : 'rendering_shots',
      progress: { doneShots: 0, totalShots: episode.beats.length },
      shotStates: {},
      retryCount: 0,
      ...(webhookUrl && { webhookUrl }),
      createdAt: now,
      updatedAt: now,
    };
    if (input.retryFailedOnly !== false && episode.render) {
      this.resetRejectedRenderEntries(owner, projectId, episodeId, episode);
    }
    this.saveTask(task);
    void this.advance(owner, task.id);
    return task;
  }

  async retryFailed(
    owner: string,
    taskId: string,
    options?: { webhookUrl?: string },
  ): Promise<AutopilotTask> {
    const task = this.loadTask(owner, taskId);
    if (!task) throw new NotFoundException('找不到自动出片任务');
    if (task.phase === 'succeeded') return task;
    if (!['failed'].includes(task.phase)) {
      return this.advance(owner, taskId);
    }

    const episode = this.store.renderEpisode(owner, task.projectId, task.episodeId);
    if (options?.webhookUrl !== undefined) {
      task.webhookUrl = validateWebhookUrl(options.webhookUrl);
    }

    let resumePhase: AutopilotPhase = 'rendering_shots';
    if (task.portraitJobId) {
      const portraitStatus = await this.callWithRetry(
        '查询定妆照状态',
        () => this.engine.characterJobStatus(owner, task.characterId, task.portraitJobId!),
      ).catch(() => null);
      if (!portraitStatus || portraitStatus.status === 'failed' || portraitStatus.status === 'cancelled') {
        const roles = await this.callWithRetry('读取角色列表', () => this.engine.characters(owner)).catch(() => []);
        const currentRole = roles.find((item) => item.id === task.characterId);
        if (!currentRole?.portrait) {
          const portraitJob = await this.callWithRetry(
            '重提交定妆照任务',
            () => this.engine.generatePortrait(owner, task.characterId, 'half', owner),
          );
          task.portraitJobId = portraitJob.id;
          resumePhase = 'waiting_portrait';
        }
      } else if (portraitStatus.status !== 'succeeded') {
        resumePhase = 'waiting_portrait';
      }
    }

    const doneShots = await this.resetFailedRenderEntries(owner, task.projectId, task.episodeId, episode, task);
    task.phase = resumePhase;
    task.progress = { doneShots, totalShots: episode.beats.length };
    task.retryCount = 0;
    delete task.nextRetryAt;
    delete task.lastError;
    delete task.error;
    task.webhookDelivered = false;
    delete task.webhookError;
    this.saveTask(task);
    return this.advance(owner, task.id);
  }

  get(owner: string, taskId: string): AutopilotTask & { publishMeta?: PublishMeta } {
    const task = this.loadTask(owner, taskId);
    if (!task) throw new NotFoundException('找不到自动出片任务');
    let publishMeta: PublishMeta | undefined;
    try {
      publishMeta = this.store.renderEpisode(owner, task.projectId, task.episodeId).publishMeta;
    } catch {
      publishMeta = undefined;
    }
    return { ...task, ...(publishMeta && { publishMeta }) };
  }

  listByOwner(owner: string): AutopilotTask[] {
    return this.listTasks(owner).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async advance(owner: string, taskId: string): Promise<AutopilotTask> {
    const lockKey = `${owner}:${taskId}`;
    const active = this.running.get(lockKey);
    if (active) return active;

    let finished = false;
    const promise = (async () => {
      try {
        let task = this.loadTask(owner, taskId);
        if (!task || task.phase === 'succeeded' || task.phase === 'failed') {
          if (!task) throw new NotFoundException('找不到自动出片任务');
          return task;
        }
        if (task.nextRetryAt && Date.now() < Date.parse(task.nextRetryAt)) {
          return task;
        }

        if (task.phase === 'waiting_portrait') {
          task = await this.stepWaitingPortrait(task);
          if (task.phase !== 'rendering_shots') return task;
        }
        if (task.phase === 'rendering_shots') {
          task = await this.stepRenderingShots(task);
          if (task.phase !== 'exporting') return task;
        }
        if (task.phase === 'exporting') {
          task = await this.stepExporting(task);
        }
        return task;
      } catch (error) {
        if (this.stop.signal.aborted) {
          return this.loadTask(owner, taskId)!;
        }
        if (error instanceof BudgetExceededException) {
          const current = this.loadTask(owner, taskId);
          if (!current || current.phase === 'succeeded' || current.phase === 'failed') {
            return current!;
          }
          current.lastError = error.code;
          return this.failTask(current, error.message);
        }
        const reason = describeError(error);
        this.logger.warn(`Autopilot 推进受阻（${taskId}）：${reason}`);
        const current = this.loadTask(owner, taskId);
        if (!current || current.phase === 'succeeded' || current.phase === 'failed') {
          return current!;
        }
        current.lastError = reason;
        return this.failTask(current, `自动出片异常中止（${reason}）`);
      } finally {
        finished = true;
        this.running.delete(lockKey);
      }
    })();

    if (!finished) {
      this.running.set(lockKey, promise);
    }
    return promise;
  }

  private async stepWaitingPortrait(task: AutopilotTask): Promise<AutopilotTask> {
    if (!task.portraitJobId) {
      task.phase = 'rendering_shots';
      return this.saveTask(task);
    }
    const status = await this.callWithRetry(
      '查询定妆照状态',
      () => this.engine.characterJobStatus(task.owner, task.characterId, task.portraitJobId!),
    );
    if (!status || status.status === 'failed' || status.status === 'cancelled') {
      const attempts = task.retryCount ?? 0;
      if (status?.retryable && attempts < this.retryConfig.maxRetries) {
        const nextAttempt = attempts + 1;
        const delayMs = computeBackoffDelay(nextAttempt, this.retryConfig);
        const job = await this.callWithRetry(
          '重提交定妆照任务',
          () => this.engine.generatePortrait(task.owner, task.characterId, 'half', task.owner),
        );
        task.portraitJobId = job.id;
        task.retryCount = nextAttempt;
        task.nextRetryAt = new Date(Date.now() + delayMs).toISOString();
        task.lastError = status.errorKind ?? 'portrait_failed';
        return this.saveTask(task);
      }
      return this.failTask(task, '主定妆照生成失败');
    }
    if (status.status !== 'succeeded') {
      return task;
    }
    const roles = await this.callWithRetry('读取角色列表', () => this.engine.characters(task.owner));
    const latest = roles.find((item) => item.id === task.characterId);
    if (latest) {
      this.store.syncCharacterPortrait(task.owner, task.projectId, task.episodeId, latest);
    }
    task.retryCount = 0;
    delete task.nextRetryAt;
    task.phase = 'rendering_shots';
    return this.saveTask(task);
  }

  private async stepRenderingShots(task: AutopilotTask): Promise<AutopilotTask> {
    const project = this.store.project(task.owner, task.projectId);
    const episode = this.store.renderEpisode(task.owner, task.projectId, task.episodeId);
    const maxSec = this.models.videoMaxDuration(task.owner);
    if (maxSec !== null && episode.beats.some((beat) => beat.seconds > maxSec)) {
      return this.failTask(task, `当前远端视频接口单段最多支持 ${maxSec} 秒；请缩短节拍或切换其它视频模型`);
    }

    const file = `agent-run-${episode.id}.json`;
    const effectivePackaging = resolveEpisodePackaging(project.channel, episode);
    let render: NonNullable<Episode['render']> = episode.render ?? { shots: {} };
    if (!episode.render) {
      this.store.updateRender(task.owner, task.projectId, task.episodeId, render);
    }
    const role = (await this.callWithRetry('读取角色列表', () => this.engine.characters(task.owner)))
      .find((item) => item.id === project.characterId);
    if (!Object.keys(render.shots).length) {
      await this.callWithRetry('同步分镜到引擎', () => this.engine.handoff({
        file,
        title: episode.topic || '角色 Vlog',
        storyboard: renderStoryboard(episode, task.owner, project.channel?.language, effectivePackaging, role),
      }, this.stepSignal(30_000)));
    }

    task.shotStates ??= {};
    let doneShots = 0;
    let prevSucceeded = true;
    const totalShots = episode.beats.length;
    const now = Date.now();

    for (let shot = 1; shot <= totalShots; shot++) {
      let shotTask: RenderTask | undefined = render.shots[shot];
      let shotState: AutopilotShotState = task.shotStates[shot] ?? { shot, status: 'pending', attempts: 0 };
      const needsPrevFrame = shot > 1 && episode.beats[shot - 1].transition === 'continue';

      if (shotState.status === 'retry_wait' && shotState.nextRetryAt && now < Date.parse(shotState.nextRetryAt)) {
        task.shotStates[shot] = shotState;
        prevSucceeded = false;
        continue;
      }

      if ((!shotTask || shotTask.rejected || !shotTask.jobId) && needsPrevFrame && !prevSucceeded) {
        task.shotStates[shot] = shotState;
        prevSucceeded = false;
        continue;
      }

      if (shotTask?.jobId) {
        const status = await this.callWithRetry(
          `查询第 ${shot} 段状态`,
          () => this.engine.previewStatus(shotTask!.jobId!, this.stepSignal(10_000)),
        );
        if (status?.status === 'succeeded') {
          task.shotStates[shot] = { shot, status: 'succeeded', jobId: shotTask.jobId, attempts: shotState.attempts };
          doneShots++;
          prevSucceeded = true;
          continue;
        }
        const fromCurrentTask = shotState.jobId === shotTask.jobId;
        if (!status || status.status === 'failed' || status.status === 'cancelled') {
          if (!fromCurrentTask) {
            // 来自历史失败运行遗留的失败片段：仅重跑该失败片段，保留其它已成功片段
            shotTask = { requestId: randomUUID(), redo: false };
            render.shots[shot] = shotTask;
            delete render.export;
            this.store.updateRender(task.owner, task.projectId, task.episodeId, render);
            shotState = { shot, status: 'pending', attempts: 0 };
          } else if (status?.retryable && shotState.attempts < this.retryConfig.maxRetries) {
            const nextAttempt = shotState.attempts + 1;
            const delayMs = computeBackoffDelay(nextAttempt, this.retryConfig);
            render.shots[shot] = { requestId: randomUUID(), redo: false };
            delete render.export;
            this.store.updateRender(task.owner, task.projectId, task.episodeId, render);
            task.shotStates[shot] = {
              shot,
              status: 'retry_wait',
              attempts: nextAttempt,
              nextRetryAt: new Date(now + delayMs).toISOString(),
              lastError: status.errorKind ?? 'transient_failure',
            };
            prevSucceeded = false;
            continue;
          } else {
            task.shotStates[shot] = {
              shot,
              status: 'failed',
              jobId: shotTask.jobId,
              attempts: shotState.attempts,
              lastError: status?.errorKind ?? 'job_failed',
            };
            task.progress = { doneShots, totalShots };
            return this.failTask(task, `第 ${shot} 段视频生成失败`);
          }
        } else {
          task.shotStates[shot] = {
            shot,
            status: status.status === 'running' ? 'running' : 'queued',
            jobId: shotTask.jobId,
            attempts: shotState.attempts,
          };
          prevSucceeded = false;
          continue;
        }
      }

      if (!shotTask || shotTask.rejected) {
        shotTask = { requestId: randomUUID(), redo: false };
        render.shots[shot] = shotTask;
        delete render.export;
        this.store.updateRender(task.owner, task.projectId, task.episodeId, render);
      }

      if (!shotTask.jobId) {
        const prompt = shotPrompt(episode, shot - 1, role, project.channel?.language);
        const costCtx = this.taskCostContext(task);
        this.cost?.assertWithinBudget(task.owner, costCtx);
        let job: EnginePreviewJob;
        try {
          job = await this.callWithRetry(
            `提交第 ${shot} 段`,
            () => this.engine.submitVlog(file, shotTask!.requestId, shot, false, this.stepSignal(30_000), task.owner, prompt, costCtx),
          );
        } catch (error) {
          if (error instanceof BudgetExceededException) throw error;
          task.shotStates[shot] = {
            shot,
            status: 'failed',
            attempts: shotState.attempts,
            lastError: describeError(error),
          };
          task.progress = { doneShots, totalShots };
          return this.failTask(task, `第 ${shot} 段视频提交失败`);
        }
        shotTask.jobId = job.id;
        this.store.updateRender(task.owner, task.projectId, task.episodeId, render);
        if (job.status === 'succeeded') {
          task.shotStates[shot] = { shot, status: 'succeeded', jobId: job.id, attempts: shotState.attempts };
          doneShots++;
          prevSucceeded = true;
        } else if (job.status === 'failed' || job.status === 'cancelled') {
          if (job.retryable && shotState.attempts < this.retryConfig.maxRetries) {
            const nextAttempt = shotState.attempts + 1;
            const delayMs = computeBackoffDelay(nextAttempt, this.retryConfig);
            render.shots[shot] = { requestId: randomUUID(), redo: false };
            delete render.export;
            this.store.updateRender(task.owner, task.projectId, task.episodeId, render);
            task.shotStates[shot] = {
              shot,
              status: 'retry_wait',
              attempts: nextAttempt,
              nextRetryAt: new Date(now + delayMs).toISOString(),
              lastError: job.errorKind ?? 'transient_failure',
            };
            prevSucceeded = false;
          } else {
            task.shotStates[shot] = { shot, status: 'failed', jobId: job.id, attempts: shotState.attempts };
            task.progress = { doneShots, totalShots };
            return this.failTask(task, `第 ${shot} 段视频生成失败`);
          }
        } else {
          task.shotStates[shot] = {
            shot,
            status: job.status === 'running' ? 'running' : 'queued',
            jobId: job.id,
            attempts: shotState.attempts,
          };
          prevSucceeded = false;
        }
      }
    }

    task.progress = { doneShots, totalShots };
    if (doneShots < totalShots) {
      return this.saveTask(task);
    }

    let exportTask = render.export;
    if (exportTask?.jobId && task.exportState?.jobId !== exportTask.jobId) {
      const priorExport = await this.callWithRetry(
        '查询历史合成状态',
        () => this.engine.previewStatus(exportTask!.jobId!, this.stepSignal(10_000)),
      );
      if (!priorExport || priorExport.status === 'failed' || priorExport.status === 'cancelled') {
        exportTask = { requestId: randomUUID(), redo: false };
        render.export = exportTask;
        this.store.updateRender(task.owner, task.projectId, task.episodeId, render);
      }
    }
    if (!exportTask || exportTask.rejected) {
      exportTask = { requestId: randomUUID(), redo: false };
      render.export = exportTask;
      this.store.updateRender(task.owner, task.projectId, task.episodeId, render);
    }
    if (!exportTask.jobId) {
      const costCtx = this.taskCostContext(task);
      this.cost?.assertWithinBudget(task.owner, costCtx);
      await this.callWithRetry(
        '同步成片包装配置',
        () => this.engine.updateVlogPackaging(file, effectivePackaging, this.stepSignal(30_000)),
      );
      const job = await this.callWithRetry(
        '提交成片合成',
        () => this.engine.submitVlog(file, exportTask!.requestId, null, false, this.stepSignal(30_000), task.owner, undefined, costCtx),
      );
      exportTask.jobId = job.id;
      this.store.updateRender(task.owner, task.projectId, task.episodeId, render);
      task.exportState = {
        status: job.status === 'succeeded' ? 'succeeded' : job.status === 'running' ? 'running' : 'queued',
        jobId: job.id,
        attempts: task.exportState?.attempts ?? 0,
      };
    }
    task.phase = 'exporting';
    return this.saveTask(task);
  }

  private async stepExporting(task: AutopilotTask): Promise<AutopilotTask> {
    const episode = this.store.renderEpisode(task.owner, task.projectId, task.episodeId);
    const project = this.store.project(task.owner, task.projectId);
    const effectivePackaging = resolveEpisodePackaging(project.channel, episode);
    let render: NonNullable<Episode['render']> = episode.render ?? { shots: {} };
    let exportTask = render.export;

    if (task.exportState?.status === 'retry_wait' && task.exportState.nextRetryAt) {
      if (Date.now() < Date.parse(task.exportState.nextRetryAt)) {
        return task;
      }
      if (!exportTask || exportTask.rejected || !exportTask.jobId) {
        exportTask = exportTask && !exportTask.rejected ? exportTask : { requestId: randomUUID(), redo: false };
        render.export = exportTask;
        this.store.updateRender(task.owner, task.projectId, task.episodeId, render);
        const file = `agent-run-${episode.id}.json`;
        await this.callWithRetry(
          '同步成片包装配置',
          () => this.engine.updateVlogPackaging(file, effectivePackaging, this.stepSignal(30_000)),
        );
        const job = await this.callWithRetry(
          '重提交成片合成',
          () => this.engine.submitVlog(file, exportTask!.requestId, null, false, this.stepSignal(30_000), task.owner),
        );
        exportTask.jobId = job.id;
        this.store.updateRender(task.owner, task.projectId, task.episodeId, render);
        task.exportState = { status: 'queued', jobId: job.id, attempts: task.exportState.attempts };
        return this.saveTask(task);
      }
    }

    if (!exportTask?.jobId) {
      return this.failTask(task, '缺少合成任务凭据');
    }
    const status = await this.callWithRetry(
      '查询成片合成状态',
      () => this.engine.previewStatus(exportTask!.jobId!, this.stepSignal(10_000)),
    );
    if (!status || status.status === 'failed' || status.status === 'cancelled') {
      const attempts = task.exportState?.attempts ?? 0;
      if (status?.retryable && attempts < this.retryConfig.maxRetries) {
        const nextAttempt = attempts + 1;
        const delayMs = computeBackoffDelay(nextAttempt, this.retryConfig);
        render.export = { requestId: randomUUID(), redo: false };
        this.store.updateRender(task.owner, task.projectId, task.episodeId, render);
        task.exportState = {
          status: 'retry_wait',
          attempts: nextAttempt,
          nextRetryAt: new Date(Date.now() + delayMs).toISOString(),
          lastError: status.errorKind ?? 'transient_failure',
        };
        return this.saveTask(task);
      }
      this.store.settleMemory(task.owner, task.projectId, task.episodeId, exportTask.requestId, false);
      task.exportState = {
        status: 'failed',
        jobId: exportTask.jobId,
        attempts,
        lastError: status?.errorKind ?? 'export_failed',
      };
      return this.failTask(task, '成片合成失败');
    }
    if (status.status !== 'succeeded') {
      return task;
    }
    this.store.settleMemory(task.owner, task.projectId, task.episodeId, exportTask.requestId, true);
    task.exportState = { status: 'succeeded', jobId: exportTask.jobId, attempts: task.exportState?.attempts ?? 0 };
    task.phase = 'succeeded';
    task.progress = { doneShots: episode.beats.length, totalShots: episode.beats.length };
    task.downloadPath = `/api/vlogs/${task.projectId}/episodes/${task.episodeId}/video/download`;
    if (effectivePackaging.generateCover) {
      task.coverDownloadPath = `/api/vlogs/${task.projectId}/episodes/${task.episodeId}/cover/download`;
    } else {
      delete task.coverDownloadPath;
    }
    this.saveTask(task);
    await this.deliverWebhook(task, episode.publishMeta);
    return task;
  }

  private resetRejectedRenderEntries(owner: string, projectId: string, episodeId: string, episode: Episode) {
    const render = episode.render;
    if (!render) return;
    let dirty = false;
    for (const [key, item] of Object.entries(render.shots)) {
      if (item.rejected) {
        delete render.shots[Number(key)];
        dirty = true;
      }
    }
    if (render.export?.rejected) {
      delete render.export;
      dirty = true;
    }
    if (dirty) this.store.updateRender(owner, projectId, episodeId, render);
  }

  private async resetFailedRenderEntries(
    owner: string,
    projectId: string,
    episodeId: string,
    episode: Episode,
    task: AutopilotTask,
  ): Promise<number> {
    const render = episode.render;
    task.shotStates ??= {};
    if (!render) return 0;

    let doneShots = 0;
    let dirty = false;
    for (let shot = 1; shot <= episode.beats.length; shot++) {
      const existing = render.shots[shot];
      if (!existing || existing.rejected || !existing.jobId) {
        if (existing) {
          delete render.shots[shot];
          dirty = true;
        }
        task.shotStates[shot] = { shot, status: 'pending', attempts: 0 };
        continue;
      }
      const status = await this.callWithRetry(
        `核对第 ${shot} 段状态`,
        () => this.engine.previewStatus(existing.jobId!, this.stepSignal(10_000)),
      ).catch(() => null);
      if (status?.status === 'succeeded') {
        task.shotStates[shot] = { shot, status: 'succeeded', jobId: existing.jobId, attempts: 0 };
        doneShots++;
      } else if (status && (status.status === 'queued' || status.status === 'running')) {
        task.shotStates[shot] = { shot, status: status.status, jobId: existing.jobId, attempts: 0 };
      } else {
        delete render.shots[shot];
        dirty = true;
        task.shotStates[shot] = { shot, status: 'pending', attempts: 0 };
      }
    }
    if (render.export) {
      const exportStatus = render.export.rejected || !render.export.jobId
        ? null
        : await this.callWithRetry(
            '核对合成状态',
            () => this.engine.previewStatus(render.export!.jobId!, this.stepSignal(10_000)),
          ).catch(() => null);
      if (exportStatus?.status !== 'succeeded' && exportStatus?.status !== 'queued' && exportStatus?.status !== 'running') {
        delete render.export;
        delete task.exportState;
        dirty = true;
      }
    }
    if (dirty) {
      this.store.updateRender(owner, projectId, episodeId, render);
    }
    return doneShots;
  }

  private taskCostContext(task: AutopilotTask) {
    return {
      projectId: task.projectId,
      episodeId: task.episodeId,
      ...(task.batchId && { batchId: task.batchId }),
      taskId: task.id,
    };
  }

  private stepSignal(ms: number): AbortSignal {
    return AbortSignal.any([this.stop.signal, AbortSignal.timeout(ms)]);
  }

  private callWithRetry<T>(operation: string, fn: () => Promise<T>): Promise<T> {
    return retryAsync(fn, {
      config: this.retryConfig,
      signal: this.stop.signal,
      onRetry: ({ attempt, maxRetries, delayMs, error }) => {
        this.logger.warn(`Autopilot ${operation}遇到瞬态错误（${describeError(error)}），${delayMs}ms 后第 ${attempt}/${maxRetries} 次重试`);
      },
    });
  }

  private async failTask(task: AutopilotTask, message: string): Promise<AutopilotTask> {
    task.phase = 'failed';
    task.error = message;
    this.saveTask(task);
    await this.deliverWebhook(task);
    return task;
  }

  private async deliverWebhook(task: AutopilotTask, publishMeta?: PublishMeta): Promise<void> {
    if (!task.webhookUrl || task.webhookDelivered) return;
    const payload = {
      event: task.phase === 'succeeded' ? 'autopilot.succeeded' : 'autopilot.failed',
      taskId: task.id,
      projectId: task.projectId,
      episodeId: task.episodeId,
      phase: task.phase,
      progress: task.progress,
      ...(task.downloadPath && { downloadPath: task.downloadPath }),
      ...(task.coverDownloadPath && { coverDownloadPath: task.coverDownloadPath }),
      ...(publishMeta && { publishMeta }),
      ...(task.error && { error: task.error }),
      timestamp: new Date().toISOString(),
    };
    let lastError = '';
    const webhookRetryConfig: RetryConfig = {
      ...this.retryConfig,
      maxRetries: Math.max(1, Math.min(this.retryConfig.maxRetries, 3)),
    };
    try {
      await retryAsync(async () => {
        const res = await fetch(task.webhookUrl!, {
          method: 'POST',
          redirect: 'error',
          signal: this.stepSignal(10_000),
          headers: { 'content-type': 'application/json', 'user-agent': 'ai-studio-autopilot/1.0' },
          body: JSON.stringify(payload),
        });
        if (res.ok) return;
        const err = Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
        lastError = `HTTP ${res.status}`;
        throw err;
      }, {
        config: webhookRetryConfig,
        signal: this.stop.signal,
        shouldRetry: (error) => isRetryableError(error),
      });
      task.webhookDelivered = true;
      delete task.webhookError;
      this.saveTask(task);
      return;
    } catch (error) {
      if (!lastError) lastError = error instanceof Error ? error.name : 'NetworkError';
    }
    task.webhookError = lastError;
    this.logger.warn(`Webhook 投递失败（${task.id}）：${lastError}`);
    this.saveTask(task);
  }

  private listTasks(owner: string): AutopilotTask[] {
    const dir = join(this.root, owner, 'autopilot');
    return listEntries(dir)
      .filter((name) => name.endsWith('.json') && UUID.test(name.slice(0, -5)))
      .map((name) => readJson<AutopilotTask>(join(dir, name)))
      .filter((item): item is AutopilotTask => Boolean(item));
  }

  private loadTask(owner: string, taskId: string): AutopilotTask | undefined {
    if (!UUID.test(taskId)) throw new NotFoundException('找不到自动出片任务');
    return readJson<AutopilotTask>(this.taskPath(owner, taskId));
  }

  private saveTask(task: AutopilotTask): AutopilotTask {
    task.updatedAt = new Date().toISOString();
    writeJson(this.taskPath(task.owner, task.id), task);
    return task;
  }

  private taskPath(owner: string, taskId: string) {
    return join(this.root, owner, 'autopilot', `${taskId}.json`);
  }
}

function describeError(error: unknown): string {
  if (!error || typeof error !== 'object') return 'UnknownError';
  const record = error as { name?: unknown; code?: unknown; status?: unknown; getStatus?: () => number };
  const name = typeof record.name === 'string' ? record.name : 'Error';
  const code = typeof record.code === 'string' ? record.code : undefined;
  const status = typeof record.getStatus === 'function'
    ? record.getStatus()
    : typeof record.status === 'number'
      ? record.status
      : undefined;
  if (status !== undefined) return `${name}:${status}`;
  if (code) return `${name}:${code}`;
  return name;
}

function listEntries(dir: string) {
  try { return readdirSync(dir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function readJson<T>(file: string): T | undefined {
  try { return JSON.parse(readFileSync(file, 'utf8')) as T; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function writeJson(file: string, data: unknown) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}
