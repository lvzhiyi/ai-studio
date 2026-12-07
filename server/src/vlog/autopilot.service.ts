import { shotPrompt } from './vlog-prompt';
import { BadRequestException, Injectable, Logger, NotFoundException, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { StudioEngineAdapter } from '../agent/studio-engine.adapter';
import { ModelSettings } from '../llm/model-settings';
import { defaultPackaging, renderStoryboard, resolveEpisodePackaging } from './vlog-prompt';
import { VlogStore, type Episode, type PublishMeta, type RenderTask } from './vlog.store';

export type AutopilotPhase = 'waiting_portrait' | 'rendering_shots' | 'exporting' | 'succeeded' | 'failed';

export interface AutopilotTask {
  id: string;
  owner: string;
  projectId: string;
  episodeId: string;
  characterId: string;
  portraitJobId?: string;
  phase: AutopilotPhase;
  progress: { doneShots: number; totalShots: number };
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
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;

  constructor(
    private readonly config: ConfigService,
    private readonly store: VlogStore,
    private readonly engine: StudioEngineAdapter,
    private readonly models: ModelSettings,
  ) {
    this.root = config.get<string>('VLOG_DATA_DIR') || join(config.get<string>('RUN_DATA_DIR') || 'data/runs', 'vlog');
  }

  onModuleInit() {
    const raw = Number(this.config.get<string>('AUTOPILOT_POLL_MS') ?? 5000);
    const interval = Number.isFinite(raw) && raw >= 200 ? raw : 5000;
    this.timer = setInterval(() => void this.tick(), interval).unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const owner of listEntries(this.root).filter((name) => SCOPE_DIR.test(name))) {
        for (const task of this.listTasks(owner)) {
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
  }): AutopilotTask {
    const { owner, projectId, episodeId, portraitJobId, webhookUrl } = input;
    const project = this.store.project(owner, projectId);
    const episode = this.store.renderEpisode(owner, projectId, episodeId);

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
      characterId: project.characterId,
      ...(portraitJobId && { portraitJobId }),
      phase: portraitJobId ? 'waiting_portrait' : 'rendering_shots',
      progress: { doneShots: 0, totalShots: episode.beats.length },
      ...(webhookUrl && { webhookUrl }),
      createdAt: now,
      updatedAt: now,
    };
    this.saveTask(task);
    void this.advance(owner, task.id);
    return task;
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

  async advance(owner: string, taskId: string): Promise<AutopilotTask> {
    const lockKey = `${owner}:${taskId}`;
    const active = this.running.get(lockKey);
    if (active) return active;

    const promise = (async () => {
      try {
        let task = this.loadTask(owner, taskId);
        if (!task || task.phase === 'succeeded' || task.phase === 'failed') {
          if (!task) throw new NotFoundException('找不到自动出片任务');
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
        this.logger.warn(`Autopilot 推进受阻（${taskId}）：${error instanceof Error ? error.name : 'Error'}`);
        return this.loadTask(owner, taskId)!;
      } finally {
        this.running.delete(lockKey);
      }
    })();

    this.running.set(lockKey, promise);
    return promise;
  }

  private async stepWaitingPortrait(task: AutopilotTask): Promise<AutopilotTask> {
    if (!task.portraitJobId) {
      task.phase = 'rendering_shots';
      return this.saveTask(task);
    }
    const status = await this.engine.characterJobStatus(task.owner, task.characterId, task.portraitJobId);
    if (!status || status.status === 'failed' || status.status === 'cancelled') {
      return this.failTask(task, '主定妆照生成失败');
    }
    if (status.status !== 'succeeded') {
      return task;
    }
    const roles = await this.engine.characters(task.owner);
    const latest = roles.find((item) => item.id === task.characterId);
    if (latest) {
      this.store.syncCharacterPortrait(task.owner, task.projectId, task.episodeId, latest);
    }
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
    const signal = AbortSignal.timeout(30_000);
    const effectivePackaging = resolveEpisodePackaging(project.channel, episode);
    let render: NonNullable<Episode['render']> = episode.render ?? { shots: {} };
    if (!episode.render) {
      this.store.updateRender(task.owner, task.projectId, task.episodeId, render);
    }
    const role = (await this.engine.characters(task.owner)).find((item) => item.id === project.characterId);
    if (!Object.keys(render.shots).length) {
      await this.engine.handoff({
        file,
        title: episode.topic || '角色 Vlog',
        storyboard: renderStoryboard(episode, task.owner, project.channel?.language, effectivePackaging, role),
      }, signal);
    }

    let doneShots = 0;
    let prevSucceeded = true;
    const totalShots = episode.beats.length;
    for (let shot = 1; shot <= totalShots; shot++) {
      let shotTask: RenderTask | undefined = render.shots[shot];
      const needsPrevFrame = shot > 1 && episode.beats[shot - 1].transition === 'continue';
      if ((!shotTask || shotTask.rejected || !shotTask.jobId) && needsPrevFrame && !prevSucceeded) {
        prevSucceeded = false;
        continue;
      }
      if (!shotTask || shotTask.rejected) {
        const requestId = randomUUID();
        shotTask = { requestId, redo: false };
        render.shots[shot] = shotTask;
        delete render.export;
        this.store.updateRender(task.owner, task.projectId, task.episodeId, render);
      }
      if (!shotTask.jobId) {
        const role = (await this.engine.characters(task.owner)).find(item => item.id === project.characterId);
        const prompt = shotPrompt(episode, shot - 1, role, project.channel?.language);
        const job = await this.engine.submitVlog(file, shotTask.requestId, shot, false, signal, task.owner, prompt);
        shotTask.jobId = job.id;
        this.store.updateRender(task.owner, task.projectId, task.episodeId, render);
        if (job.status === 'succeeded') {
          doneShots++;
          prevSucceeded = true;
        } else if (job.status === 'failed' || job.status === 'cancelled') {
          return this.failTask(task, `第 ${shot} 段视频生成失败`);
        } else {
          prevSucceeded = false;
        }
        continue;
      }
      const status = await this.engine.previewStatus(shotTask.jobId, AbortSignal.timeout(10_000));
      if (!status || status.status === 'failed' || status.status === 'cancelled') {
        return this.failTask(task, `第 ${shot} 段视频生成失败`);
      }
      if (status.status === 'succeeded') {
        doneShots++;
        prevSucceeded = true;
      } else {
        prevSucceeded = false;
      }
    }

    task.progress = { doneShots, totalShots };
    if (doneShots < totalShots) {
      return this.saveTask(task);
    }

    let exportTask = render.export;
    if (!exportTask || exportTask.rejected) {
      exportTask = { requestId: randomUUID(), redo: false };
      render.export = exportTask;
      this.store.updateRender(task.owner, task.projectId, task.episodeId, render);
    }
    if (!exportTask.jobId) {
      await this.engine.updateVlogPackaging(file, effectivePackaging, signal);
      const job = await this.engine.submitVlog(file, exportTask.requestId, null, false, signal, task.owner);
      exportTask.jobId = job.id;
      this.store.updateRender(task.owner, task.projectId, task.episodeId, render);
    }
    task.phase = 'exporting';
    return this.saveTask(task);
  }

  private async stepExporting(task: AutopilotTask): Promise<AutopilotTask> {
    const episode = this.store.renderEpisode(task.owner, task.projectId, task.episodeId);
    const exportTask = episode.render?.export;
    if (!exportTask?.jobId) {
      return this.failTask(task, '缺少合成任务凭据');
    }
    const status = await this.engine.previewStatus(exportTask.jobId, AbortSignal.timeout(10_000));
    if (!status || status.status === 'failed' || status.status === 'cancelled') {
      this.store.settleMemory(task.owner, task.projectId, task.episodeId, exportTask.requestId, false);
      return this.failTask(task, '成片合成失败');
    }
    if (status.status !== 'succeeded') {
      return task;
    }
    const project = this.store.project(task.owner, task.projectId);
    const effectivePackaging = resolveEpisodePackaging(project.channel, episode);
    this.store.settleMemory(task.owner, task.projectId, task.episodeId, exportTask.requestId, true);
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
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await fetch(task.webhookUrl, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
          headers: { 'content-type': 'application/json', 'user-agent': 'ai-studio-autopilot/1.0' },
          body: JSON.stringify(payload),
        });
        if (res.ok) {
          task.webhookDelivered = true;
          delete task.webhookError;
          this.saveTask(task);
          return;
        }
        lastError = `HTTP ${res.status}`;
      } catch (error) {
        lastError = error instanceof Error ? error.name : 'NetworkError';
      }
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
