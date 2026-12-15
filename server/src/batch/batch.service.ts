import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { StudioEngineAdapter } from '../agent/studio-engine.adapter';
import { computeBackoffDelay, loadRetryConfig, retryAsync, type RetryConfig } from '../common/retry';
import { CostService } from '../cost/cost.service';
import { BudgetExceededException } from '../cost/cost.types';
import { DANCE_MOTION_MODELS, DEFAULT_FRAME_PROMPT_A } from '../dance/dance-clone.controller';
import { DanceCloneStore, type DanceAudioMode, type DanceOrientation, type DanceProject } from '../dance/dance-clone.store';
import { DancePoolStore } from '../dance/dance-pool.store';
import { LlmService, UpstreamError, type LlmCostContext } from '../llm/llm.service';
import { ModelSettings } from '../llm/model-settings';
import { AutopilotService, validateWebhookUrl } from '../vlog/autopilot.service';
import { IdempotencyStore } from '../vlog/idempotency.store';
import {
  buildEpisodeSystemPrompt,
  demoDraft,
  findScene,
  modelDraft,
  record,
  sceneReference,
  segmentModeOf,
  text,
  validatePublishMeta,
  vlogContext,
} from '../vlog/vlog-prompt';
import { ROLE_ID, VlogStore, type ChannelProfile, type Character, type SceneReference, type SegmentMode } from '../vlog/vlog.store';
import { BatchStore } from './batch.store';
import type {
  BatchItemRecord,
  BatchItemStatus,
  BatchItemView,
  BatchListItemView,
  BatchRecord,
  BatchStatus,
  BatchSummary,
  BatchView,
  CreateBatchRequest,
  CreateDanceVariantsBatchRequest,
  CreateVlogTemplateBatchRequest,
  CreateVlogTopicsBatchRequest,
  RetryFailedBatchResponse,
} from './batch.types';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MAX_BATCH_ITEMS = 50;
const ALLOWED_MOTION_MODELS = new Set<string>(DANCE_MOTION_MODELS);

@Injectable()
export class BatchService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BatchService.name);
  private readonly running = new Map<string, Promise<BatchView>>();
  private readonly stop = new AbortController();
  private readonly retryConfig: RetryConfig;
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;

  constructor(
    private readonly config: ConfigService,
    private readonly store: BatchStore,
    private readonly vlogStore: VlogStore,
    private readonly autopilot: AutopilotService,
    private readonly danceStore: DanceCloneStore,
    private readonly dancePoolStore: DancePoolStore,
    private readonly engine: StudioEngineAdapter,
    private readonly llm: LlmService,
    private readonly models: ModelSettings,
    private readonly idempotency: IdempotencyStore,
    @Optional() private readonly cost?: CostService,
  ) {
    this.retryConfig = loadRetryConfig(config, 'BATCH');
  }

  onModuleInit() {
    const raw = Number(this.config.get<string>('BATCH_POLL_MS') ?? 5000);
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
      for (const owner of this.store.listScopes()) {
        for (const batch of this.store.list(owner)) {
          if (this.stop.signal.aborted) return;
          if (!batch.items.some((item) => item.status === 'queued' || item.status === 'running')) continue;
          await this.advance(owner, batch.id);
        }
      }
    } catch {
      this.logger.warn('Batch 后台推进异常，将在下一周期重试');
    } finally {
      this.ticking = false;
    }
  }

  async list(owner: string, filter?: { kind?: string; status?: string }): Promise<BatchListItemView[]> {
    const batches = this.store.list(owner);
    const views: BatchListItemView[] = [];
    for (const batch of batches) {
      if (filter?.kind && batch.kind !== filter.kind) continue;
      const synced = this.refreshBatchRecord(owner, batch, false);
      const view = this.toListItemView(synced);
      if (filter?.status && view.status !== filter.status) continue;
      views.push(view);
    }
    return views;
  }

  async get(owner: string, batchId: string): Promise<BatchView> {
    const active = this.running.get(`${owner}:${batchId}`);
    if (active) return active;
    const batch = this.store.get(owner, batchId);
    const synced = await this.refreshBatchRecordAsync(owner, batch);
    return this.toView(synced);
  }

  async create(owner: string, rawBody: unknown, idempotencyKey?: string): Promise<BatchView> {
    const parsed = this.validateCreateBody(rawBody);
    this.cost?.assertWithinBudget(owner);
    return this.idempotency.execute(owner, idempotencyKey, 'batches.create', parsed, async () => {
      let recordToSave: Omit<BatchRecord, 'id' | 'owner' | 'createdAt' | 'updatedAt'>;
      if (parsed.kind === 'vlog_topics') {
        recordToSave = await this.prepareVlogTopicsBatch(owner, parsed);
      } else if (parsed.kind === 'vlog_template') {
        recordToSave = await this.prepareVlogTemplateBatch(owner, parsed);
      } else {
        recordToSave = await this.prepareDanceVariantsBatch(owner, parsed);
      }
      const created = this.store.create(owner, recordToSave);
      void this.advance(owner, created.id);
      return this.toView(created);
    });
  }

  async advance(owner: string, batchId: string): Promise<BatchView> {
    const lockKey = `${owner}:${batchId}`;
    const existing = this.running.get(lockKey);
    if (existing) return existing;

    let finished = false;
    const promise = (async () => {
      try {
        const batch = this.store.get(owner, batchId);
        if (this.stop.signal.aborted) return this.toView(batch);

        if (batch.kind === 'vlog_topics' || batch.kind === 'vlog_template') {
          await this.advanceVlogBatch(owner, batch);
          return this.toView(this.refreshBatchRecord(owner, batch, true));
        }
        await this.advanceDanceBatch(owner, batch);
        return this.toView(batch);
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

  async retryFailed(owner: string, batchId: string, itemIds?: string[]): Promise<RetryFailedBatchResponse> {
    const active = this.running.get(`${owner}:${batchId}`);
    if (active) await active;
    const batch = await this.refreshBatchRecordAsync(owner, this.store.get(owner, batchId));
    const filterIds = itemIds?.length ? new Set(itemIds) : null;
    if (filterIds) {
      for (const id of filterIds) {
        if (!batch.items.some((item) => item.id === id)) {
          throw new BadRequestException(`批次中不存在子任务：${id}`);
        }
      }
    }

    const retriedItemIds: string[] = [];
    for (const item of batch.items) {
      if (item.status !== 'failed') continue;
      if (filterIds && !filterIds.has(item.id)) continue;

      item.retryCount += 1;
      delete item.error;
      item.updatedAt = new Date().toISOString();

      if (batch.kind === 'vlog_topics' || batch.kind === 'vlog_template') {
        if (item.autopilotTaskId) {
          await this.autopilot.retryFailed(owner, item.autopilotTaskId);
          item.status = 'running';
        } else {
          item.status = 'queued';
          item.stage = 'queued';
          item.progress = 0;
        }
      } else {
        this.resetFailedDanceItem(owner, item);
      }
      retriedItemIds.push(item.id);
    }

    if (retriedItemIds.length) {
      this.store.save(owner, batch);
    }
    const updated = retriedItemIds.length
      ? await this.advance(owner, batch.id)
      : this.toView(batch);
    return { batch: updated, retriedItemIds };
  }

  async remove(owner: string, batchId: string) {
    const active = this.running.get(`${owner}:${batchId}`);
    if (active) await active;
    const batch = await this.refreshBatchRecordAsync(owner, this.store.get(owner, batchId));
    if (batch.items.some((item) => item.status === 'queued' || item.status === 'running')) {
      throw new ConflictException('批次内仍有排队或运行中的子任务，暂不可删除');
    }
    return this.store.remove(owner, batchId);
  }

  private validateCreateBody(raw: unknown): CreateBatchRequest {
    const fields = record(raw);
    const kind = fields.kind;
    if (kind === 'vlog_topics') {
      const projectId = requireUuid(fields.projectId, '请选择目标 Vlog 频道项目');
      if (!Array.isArray(fields.topics) || !fields.topics.length || fields.topics.length > MAX_BATCH_ITEMS) {
        throw new BadRequestException(`请提供 1–${MAX_BATCH_ITEMS} 条选题`);
      }
      const defaultSegmentMode = fields.segmentMode === undefined ? undefined : segmentModeOf(fields.segmentMode, 'auto');
      const defaultSceneId = optionalRoleId(fields.sceneId, '场景 ID 格式不正确');
      const webhookUrl = validateWebhookUrl(fields.webhookUrl);
      const topics = fields.topics.map((entry, idx) => {
        const item = record(entry);
        const topic = text(item.topic, 300, true);
        if (!topic) throw new BadRequestException(`第 ${idx + 1} 条选题标题不能为空`);
        return {
          topic,
          ...(item.story !== undefined && { story: text(item.story, 600) }),
          ...(item.sceneId !== undefined && { sceneId: optionalRoleId(item.sceneId, `第 ${idx + 1} 条场景 ID 格式不正确`) }),
          ...(item.segmentMode !== undefined && { segmentMode: segmentModeOf(item.segmentMode, 'auto') }),
          ...(item.publishMeta !== undefined && { publishMeta: validatePublishMeta(item.publishMeta) }),
        };
      });
      return {
        kind: 'vlog_topics',
        ...(fields.title !== undefined && { title: text(fields.title, 80) }),
        projectId,
        ...(defaultSegmentMode && { segmentMode: defaultSegmentMode }),
        ...(defaultSceneId && { sceneId: defaultSceneId }),
        ...(webhookUrl && { webhookUrl }),
        topics,
      };
    }

    if (kind === 'vlog_template') {
      if (!Array.isArray(fields.projectIds) || !fields.projectIds.length || fields.projectIds.length > MAX_BATCH_ITEMS) {
        throw new BadRequestException(`请选择 1–${MAX_BATCH_ITEMS} 个目标频道`);
      }
      const projectIds = [...new Set(fields.projectIds.map((id) => requireUuid(id, '频道项目 ID 格式不正确')))];
      const topic = text(fields.topic, 300, true);
      const story = fields.story === undefined ? undefined : text(fields.story, 600);
      const segmentMode = fields.segmentMode === undefined ? undefined : segmentModeOf(fields.segmentMode, 'auto');
      const sceneId = optionalRoleId(fields.sceneId, '场景 ID 格式不正确');
      const publishMeta = validatePublishMeta(fields.publishMeta);
      const webhookUrl = validateWebhookUrl(fields.webhookUrl);
      return {
        kind: 'vlog_template',
        ...(fields.title !== undefined && { title: text(fields.title, 80) }),
        projectIds,
        topic,
        ...(story !== undefined && { story }),
        ...(segmentMode && { segmentMode }),
        ...(sceneId && { sceneId }),
        ...(publishMeta && { publishMeta }),
        ...(webhookUrl && { webhookUrl }),
      };
    }

    if (kind === 'dance_variants') {
      const sourcePoolItemId = fields.sourcePoolItemId === undefined || fields.sourcePoolItemId === ''
        ? undefined
        : requireUuid(fields.sourcePoolItemId, '选材素材 ID 格式不正确');
      const sourceDanceProjectId = fields.sourceDanceProjectId === undefined || fields.sourceDanceProjectId === ''
        ? undefined
        : requireUuid(fields.sourceDanceProjectId, '动作复刻项目 ID 格式不正确');
      if ((!sourcePoolItemId && !sourceDanceProjectId) || (sourcePoolItemId && sourceDanceProjectId)) {
        throw new BadRequestException('请二选一指定 sourcePoolItemId 或 sourceDanceProjectId');
      }
      if (!Array.isArray(fields.variants) || !fields.variants.length || fields.variants.length > MAX_BATCH_ITEMS) {
        throw new BadRequestException(`请提供 1–${MAX_BATCH_ITEMS} 组角色/服装变体`);
      }
      const motionModel = fields.motionModel === undefined
        ? DANCE_MOTION_MODELS[0]
        : parseMotionModel(fields.motionModel);
      const characterOrientation = parseOrientation(fields.characterOrientation, 'video');
      const keepAudio = parseAudioMode(fields.keepAudio, 'reference');
      const framePromptA = fields.framePromptA === undefined
        ? DEFAULT_FRAME_PROMPT_A
        : (text(fields.framePromptA, 1000) || DEFAULT_FRAME_PROMPT_A);
      const motionPrompt = fields.motionPrompt === undefined ? '' : text(fields.motionPrompt, 1000);
      const variants = fields.variants.map((entry, idx) => {
        const item = record(entry);
        const characterId = optionalRoleId(item.characterId, `第 ${idx + 1} 组角色 ID 格式不正确`, true)!;
        const sceneId = optionalRoleId(item.sceneId, `第 ${idx + 1} 组场景 ID 格式不正确`);
        let outfitId: string | undefined;
        if (item.outfitId !== undefined && item.outfitId !== null && item.outfitId !== '') {
          if (typeof item.outfitId !== 'string' || item.outfitId.length > 200) {
            throw new BadRequestException(`第 ${idx + 1} 组服装 ID 格式不正确`);
          }
          outfitId = item.outfitId.trim();
        }
        return {
          characterId,
          ...(sceneId && { sceneId }),
          ...(outfitId && { outfitId }),
          ...(item.title !== undefined && { title: text(item.title, 80) }),
          ...(item.framePromptA !== undefined && { framePromptA: text(item.framePromptA, 1000) }),
          ...(item.motionPrompt !== undefined && { motionPrompt: text(item.motionPrompt, 1000) }),
          ...(item.coverTitle !== undefined && { coverTitle: text(item.coverTitle, 60) }),
          ...(item.coverSubtitle !== undefined && { coverSubtitle: text(item.coverSubtitle, 40) }),
        };
      });
      return {
        kind: 'dance_variants',
        ...(fields.title !== undefined && { title: text(fields.title, 80) }),
        ...(sourcePoolItemId && { sourcePoolItemId }),
        ...(sourceDanceProjectId && { sourceDanceProjectId }),
        motionModel,
        characterOrientation,
        keepAudio,
        framePromptA,
        motionPrompt,
        useReferenceFirst: typeof fields.useReferenceFirst === 'boolean' ? fields.useReferenceFirst : true,
        usePortrait: typeof fields.usePortrait === 'boolean' ? fields.usePortrait : true,
        useScene: typeof fields.useScene === 'boolean' ? fields.useScene : true,
        variants,
      };
    }

    throw new BadRequestException('不支持的批量任务类型（仅支持 vlog_topics / vlog_template / dance_variants）');
  }

  private async prepareVlogTopicsBatch(
    owner: string,
    req: CreateVlogTopicsBatchRequest,
  ): Promise<Omit<BatchRecord, 'id' | 'owner' | 'createdAt' | 'updatedAt'>> {
    const project = this.vlogStore.project(owner, req.projectId);
    const [roles, scenes] = await Promise.all([
      this.engine.characters(owner),
      req.sceneId || req.topics.some((t) => t.sceneId) ? this.engine.scenes(owner).then((s) => s.map(sceneReference)) : Promise.resolve([]),
    ]);
    const role = roles.find((item) => item.id === project.characterId);
    if (!role) throw new NotFoundException('找不到频道绑定角色');
    if (req.sceneId) findScene(scenes, req.sceneId);
    for (const item of req.topics) {
      if (item.sceneId) findScene(scenes, item.sceneId);
    }

    const now = new Date().toISOString();
    const items: BatchItemRecord[] = req.topics.map((topicItem, idx) => ({
      id: randomUUID(),
      index: idx,
      label: topicItem.topic,
      status: 'queued',
      stage: 'queued',
      progress: 0,
      projectId: project.id,
      characterId: role.id,
      characterName: role.name,
      pendingVlogDraft: {
        topic: topicItem.topic,
        ...(topicItem.story !== undefined && { story: topicItem.story }),
        ...((topicItem.sceneId ?? req.sceneId) && { sceneId: topicItem.sceneId ?? req.sceneId }),
        segmentMode: topicItem.segmentMode ?? req.segmentMode ?? 'auto',
        ...(topicItem.publishMeta && { publishMeta: topicItem.publishMeta }),
        ...(req.webhookUrl && { webhookUrl: req.webhookUrl }),
      },
      retryCount: 0,
      updatedAt: now,
    }));

    return {
      kind: 'vlog_topics',
      title: req.title?.trim() || `${project.title} · 批量选题（${items.length} 期）`.slice(0, 80),
      projectId: project.id,
      items,
    };
  }

  private async prepareVlogTemplateBatch(
    owner: string,
    req: CreateVlogTemplateBatchRequest,
  ): Promise<Omit<BatchRecord, 'id' | 'owner' | 'createdAt' | 'updatedAt'>> {
    const projects = req.projectIds.map((id) => this.vlogStore.project(owner, id));
    const [roles, scenes] = await Promise.all([
      this.engine.characters(owner),
      req.sceneId ? this.engine.scenes(owner).then((s) => s.map(sceneReference)) : Promise.resolve([]),
    ]);
    if (req.sceneId) findScene(scenes, req.sceneId);

    const roleMap = new Map(roles.map((r) => [r.id, r]));
    const now = new Date().toISOString();
    const items: BatchItemRecord[] = projects.map((project, idx) => {
      const role = roleMap.get(project.characterId);
      if (!role) throw new NotFoundException(`频道「${project.title}」绑定的角色不存在`);
      return {
        id: randomUUID(),
        index: idx,
        label: `${project.title} · ${req.topic}`.slice(0, 80),
        status: 'queued',
        stage: 'queued',
        progress: 0,
        projectId: project.id,
        characterId: role.id,
        characterName: role.name,
        pendingVlogDraft: {
          topic: req.topic,
          ...(req.story !== undefined && { story: req.story }),
          ...(req.sceneId && { sceneId: req.sceneId }),
          segmentMode: req.segmentMode ?? 'auto',
          ...(req.publishMeta && { publishMeta: req.publishMeta }),
          ...(req.webhookUrl && { webhookUrl: req.webhookUrl }),
        },
        retryCount: 0,
        updatedAt: now,
      };
    });

    return {
      kind: 'vlog_template',
      title: req.title?.trim() || `${req.topic} · 矩阵分发（${items.length} 频道）`.slice(0, 80),
      items,
    };
  }

  private async prepareDanceVariantsBatch(
    owner: string,
    req: CreateDanceVariantsBatchRequest,
  ): Promise<Omit<BatchRecord, 'id' | 'owner' | 'createdAt' | 'updatedAt'>> {
    let sourceLabel = '动作复刻';
    if (req.sourcePoolItemId) {
      const poolItem = this.dancePoolStore.get(owner, req.sourcePoolItemId);
      if (poolItem.status !== 'ready') {
        throw new BadRequestException('仅已就绪的选材素材可用于批量复刻');
      }
      sourceLabel = poolItem.title;
    } else if (req.sourceDanceProjectId) {
      const src = this.danceStore.get(owner, req.sourceDanceProjectId);
      if (!src.reference) {
        throw new BadRequestException('源动作复刻项目尚未上传参考视频');
      }
      sourceLabel = src.title;
    }

    const [roles, scenes] = await Promise.all([
      this.engine.characters(owner),
      req.variants.some((v) => v.sceneId) ? this.engine.scenes(owner) : Promise.resolve([]),
    ]);
    const roleMap = new Map(roles.map((r) => [r.id, r]));
    const sceneSet = new Set(scenes.map((s) => s.id));
    const now = new Date().toISOString();

    const items: BatchItemRecord[] = req.variants.map((variant, idx) => {
      const role = roleMap.get(variant.characterId);
      if (!role) throw new NotFoundException(`第 ${idx + 1} 组找不到所选角色`);
      if (variant.sceneId && !sceneSet.has(variant.sceneId)) {
        throw new NotFoundException(`第 ${idx + 1} 组找不到所选场景`);
      }
      const outfitSuffix = variant.outfitId ? ` · ${variant.outfitId.replace(/^[^/]+\//, '').replace(/\.[^.]+$/, '')}` : '';
      const title = (variant.title?.trim() || `${role.name}${outfitSuffix} · ${sourceLabel}`).slice(0, 80);
      return {
        id: randomUUID(),
        index: idx,
        label: title,
        status: 'queued',
        stage: 'queued',
        progress: 0,
        characterId: role.id,
        characterName: role.name,
        ...(variant.sceneId && { sceneId: variant.sceneId }),
        ...(variant.outfitId && { outfitId: variant.outfitId }),
        pendingDanceConfig: {
          title,
          motionModel: req.motionModel ?? DANCE_MOTION_MODELS[0],
          characterOrientation: req.characterOrientation ?? 'video',
          keepAudio: req.keepAudio ?? 'reference',
          framePromptA: variant.framePromptA?.trim() || req.framePromptA || DEFAULT_FRAME_PROMPT_A,
          motionPrompt: variant.motionPrompt?.trim() ?? req.motionPrompt ?? '',
          coverTitle: (variant.coverTitle?.trim() || title).slice(0, 60),
          coverSubtitle: (variant.coverSubtitle?.trim() || `${role.name} · 动作复刻`).slice(0, 40),
          useReferenceFirst: req.useReferenceFirst ?? true,
          usePortrait: req.usePortrait ?? true,
          useScene: Boolean(variant.sceneId) && (req.useScene ?? true),
          attempts: 0,
        },
        retryCount: 0,
        updatedAt: now,
      };
    });

    return {
      kind: 'dance_variants',
      title: req.title?.trim() || `${sourceLabel} · 批量复刻（${items.length} 组）`.slice(0, 80),
      ...(req.sourcePoolItemId && { sourcePoolItemId: req.sourcePoolItemId }),
      ...(req.sourceDanceProjectId && { sourceDanceProjectId: req.sourceDanceProjectId }),
      items,
    };
  }

  private async advanceVlogBatch(owner: string, batch: BatchRecord): Promise<void> {
    const pending = batch.items.filter((item) => item.status === 'queued' && !item.autopilotTaskId && item.pendingVlogDraft);
    if (!pending.length) return;

    const [roles, rawScenes] = await Promise.all([
      retryAsync(() => this.engine.characters(owner), { config: this.retryConfig, signal: this.stop.signal }),
      pending.some((item) => item.pendingVlogDraft?.sceneId)
        ? retryAsync(() => this.engine.scenes(owner), { config: this.retryConfig, signal: this.stop.signal })
        : Promise.resolve([]),
    ]);
    const roleMap = new Map(roles.map((r) => [r.id, r]));
    const scenes = rawScenes.map(sceneReference);

    for (const item of pending) {
      if (this.stop.signal.aborted) return;
      const draftInput = item.pendingVlogDraft;
      if (!draftInput || !item.projectId) continue;
      item.status = 'running';
      item.stage = 'drafting';
      item.updatedAt = new Date().toISOString();
      this.store.save(owner, batch);

      try {
        const costCtx: LlmCostContext = { projectId: item.projectId, batchId: batch.id, taskId: item.id };
        this.cost?.assertWithinBudget(owner, costCtx);
        const project = this.vlogStore.project(owner, item.projectId);
        const role = roleMap.get(project.characterId);
        if (!role) throw new NotFoundException('找不到频道绑定角色');
        const scene = draftInput.sceneId ? findScene(scenes, draftInput.sceneId) : undefined;
        const diary = this.vlogStore.diary(owner, role.id);
        const segmentMode: SegmentMode = draftInput.segmentMode ?? 'auto';
        const maxClipSec = this.models.videoMaxDuration(owner);
        const episodeDraft = await this.generateEpisodeDraft(
          owner,
          role,
          diary,
          project.channel,
          scene,
          draftInput.topic,
          draftInput.story,
          segmentMode,
          maxClipSec,
          costCtx,
        );
        const publishMeta = draftInput.publishMeta ?? episodeDraft.publishMeta;
        const episode = this.vlogStore.addEpisode(owner, project.id, {
          ...episodeDraft,
          segmentMode,
          ...(publishMeta && { publishMeta }),
          ...(draftInput.story !== undefined && { story: draftInput.story }),
          snapshot: { character: role, diary, scene },
        });
        const task = this.autopilot.start({
          owner,
          projectId: project.id,
          episodeId: episode.id,
          webhookUrl: draftInput.webhookUrl,
          batchId: batch.id,
        });
        item.episodeId = episode.id;
        item.autopilotTaskId = task.id;
        item.stage = task.phase;
        delete item.pendingVlogDraft;
        delete item.error;
      } catch (error) {
        if (this.stop.signal.aborted) return;
        if (error instanceof BudgetExceededException) {
          item.status = 'failed';
          item.stage = 'failed';
          item.error = error.message;
          item.updatedAt = new Date().toISOString();
          for (const rest of pending) {
            if (rest.status === 'queued') {
              rest.status = 'failed';
              rest.stage = 'failed';
              rest.error = error.message;
              rest.updatedAt = item.updatedAt;
            }
          }
          this.store.save(owner, batch);
          return;
        }
        const code = describeError(error);
        this.logger.warn(`Batch 子任务起草失败（${batch.id}/${item.id}）：${code}`);
        item.status = 'failed';
        item.stage = 'failed';
        item.error = error instanceof BadRequestException || error instanceof NotFoundException
          ? error.message
          : `剧集生成失败（${code}）`;
      }
      item.updatedAt = new Date().toISOString();
      this.store.save(owner, batch);
    }
  }

  private async generateEpisodeDraft(
    owner: string,
    character: Character,
    diary: ReturnType<VlogStore['diary']>,
    channel: ChannelProfile | undefined,
    scene: SceneReference | undefined,
    topic: string,
    story: string | undefined,
    segmentMode: SegmentMode,
    maxClipSec: number | null,
    costContext?: LlmCostContext,
  ) {
    const subjectType = character.subject_type ?? 'human';
    return retryAsync(async () => {
      const stream = this.llm.streamVlog([
        { role: 'system', content: buildEpisodeSystemPrompt(subjectType, channel, segmentMode, maxClipSec) },
        { role: 'user', content: JSON.stringify({ topic, story, ...vlogContext(character, diary, channel), scene }) },
      ], AbortSignal.any([this.stop.signal, AbortSignal.timeout(90_000)]), owner, costContext);
      if (!stream && story) {
        throw new BadGatewayException('请先配置 Vlog 文本模型');
      }
      const draft = stream
        ? await modelDraft(stream, topic, { segmentMode, maxClipSec })
        : demoDraft(topic, diary, subjectType, channel?.language ?? 'zh', segmentMode, maxClipSec);
      if (scene) {
        draft.beats = draft.beats.map((beat) => ({
          ...beat,
          sceneAssetId: beat.sceneAssetId ?? scene.id,
          ...(!stream && { scene: `${scene.name} · ${scene.description}`.slice(0, 240) }),
        }));
      }
      return draft;
    }, {
      config: this.retryConfig,
      signal: this.stop.signal,
      shouldRetry: (err) => err instanceof UpstreamError && (err.status === 429 || err.status >= 500)
        || (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')),
    });
  }

  private async advanceDanceBatch(owner: string, batch: BatchRecord): Promise<void> {
    const now = Date.now();
    for (const item of batch.items) {
      if (this.stop.signal.aborted) return;
      if (item.status === 'succeeded' || item.status === 'failed') continue;
      const cfg = item.pendingDanceConfig;
      if (!cfg) continue;
      if (cfg.nextRetryAt && now < Date.parse(cfg.nextRetryAt)) {
        continue;
      }

      try {
        await this.advanceDanceItem(owner, batch, item, cfg);
      } catch (error) {
        if (this.stop.signal.aborted) return;
        if (error instanceof BudgetExceededException) {
          item.status = 'failed';
          item.stage = 'failed';
          cfg.failedStage = item.danceProjectId ? (cfg.failedStage ?? 'prepare') : 'prepare';
          item.error = error.message;
          item.updatedAt = new Date().toISOString();
          for (const rest of batch.items) {
            if (rest.status === 'queued' && rest.id !== item.id) {
              rest.status = 'failed';
              rest.stage = 'failed';
              if (rest.pendingDanceConfig) rest.pendingDanceConfig.failedStage = rest.danceProjectId ? 'frameA' : 'prepare';
              rest.error = error.message;
              rest.updatedAt = item.updatedAt;
            }
          }
          this.store.save(owner, batch);
          return;
        }
        const code = describeError(error);
        this.logger.warn(`Batch 动作复刻推进失败（${batch.id}/${item.id}）：${code}`);
        item.status = 'failed';
        item.stage = 'failed';
        cfg.failedStage = item.danceProjectId ? (cfg.failedStage ?? 'prepare') : 'prepare';
        item.error = error instanceof BadRequestException || error instanceof NotFoundException
          ? error.message
          : `动作复刻执行失败（${code}）`;
      }
      item.updatedAt = new Date().toISOString();
      this.store.save(owner, batch);
    }
  }

  private async advanceDanceItem(
    owner: string,
    batch: BatchRecord,
    item: BatchItemRecord,
    cfg: NonNullable<BatchItemRecord['pendingDanceConfig']>,
  ): Promise<void> {
    let project: DanceProject;
    if (!item.danceProjectId) {
      project = this.danceStore.create(owner, {
        title: cfg.title,
        characterId: item.characterId!,
        characterName: item.characterName || '角色',
        ...(item.sceneId && { sceneId: item.sceneId }),
        motionModel: cfg.motionModel,
        characterOrientation: cfg.characterOrientation,
        keepAudio: cfg.keepAudio,
        framePromptA: cfg.framePromptA,
        ...(item.outfitId && { frameOutfitId: item.outfitId }),
        frameOptions: {
          useReferenceFirst: cfg.useReferenceFirst,
          usePortrait: cfg.usePortrait,
          useScene: cfg.useScene,
          useOutfit: Boolean(item.outfitId),
        },
        motionPrompt: cfg.motionPrompt,
        coverTitle: cfg.coverTitle,
        coverSubtitle: cfg.coverSubtitle,
      });
      item.danceProjectId = project.id;
    } else {
      project = this.danceStore.get(owner, item.danceProjectId);
    }

    if (!project.reference) {
      item.status = 'running';
      item.stage = 'prepare';
      item.progress = 5;
      const analysis = await this.prepareDanceReference(owner, batch, project.id);
      project.reference = {
        durationSec: analysis.durationSec,
        width: analysis.width,
        height: analysis.height,
        fps: analysis.fps,
        hasAudio: analysis.hasAudio,
        ...(analysis.warnings?.length && { warnings: analysis.warnings }),
        uploadedAt: new Date().toISOString(),
      };
      project = this.danceStore.save(owner, project);
    }

    // 1. 首帧生成
    const danceCostCtx = { projectId: project.id, batchId: batch.id, taskId: item.id };
    if (!project.jobs.frameA) {
      this.cost?.assertWithinBudget(owner, danceCostCtx);
      const job = await retryAsync(() => this.engine.generateDanceFrame(owner, project.id, 'a', {
        characterId: project.characterId,
        ...(project.sceneId && { sceneId: project.sceneId }),
        prompt: cfg.framePromptA,
        useReferenceFirst: cfg.useReferenceFirst,
        usePortrait: cfg.usePortrait,
        useScene: cfg.useScene,
        ...(item.outfitId && { outfitId: item.outfitId }),
      }, this.stepSignal(15_000), danceCostCtx), { config: this.retryConfig, signal: this.stop.signal });
      project.jobs.frameA = job.id;
      project = this.danceStore.save(owner, project);
      item.status = 'running';
      item.stage = 'frameA';
      item.progress = 15;
      if (job.status !== 'succeeded') return;
    } else {
      const status = await retryAsync(
        () => this.engine.previewStatus(project.jobs.frameA!, this.stepSignal(10_000)),
        { config: this.retryConfig, signal: this.stop.signal },
      );
      if (!status || status.status === 'failed' || status.status === 'cancelled') {
        if (this.scheduleDanceRetry(cfg, status?.retryable)) {
          delete project.jobs.frameA;
          this.danceStore.save(owner, project);
          item.status = 'running';
          item.stage = 'frameA';
          return;
        }
        item.status = 'failed';
        item.stage = 'failed';
        cfg.failedStage = 'frameA';
        item.error = '生成角色首帧失败';
        return;
      }
      if (status.status !== 'succeeded') {
        item.status = 'running';
        item.stage = 'frameA';
        item.progress = 20;
        return;
      }
    }

    // 2. 动作驱动
    if (!project.jobs.motionA) {
      this.cost?.assertWithinBudget(owner, danceCostCtx);
      const job = await retryAsync(() => this.engine.submitDanceMotion(owner, project.id, 'a', {
        model: cfg.motionModel,
        characterOrientation: cfg.characterOrientation,
        keepOriginalSound: false,
        prompt: cfg.motionPrompt,
      }, this.stepSignal(15_000), danceCostCtx), { config: this.retryConfig, signal: this.stop.signal });
      project.jobs.motionA = job.id;
      project = this.danceStore.save(owner, project);
      item.status = 'running';
      item.stage = 'motionA';
      item.progress = 45;
      if (job.status !== 'succeeded') return;
    } else {
      const status = await retryAsync(
        () => this.engine.previewStatus(project.jobs.motionA!, this.stepSignal(10_000)),
        { config: this.retryConfig, signal: this.stop.signal },
      );
      if (!status || status.status === 'failed' || status.status === 'cancelled') {
        if (this.scheduleDanceRetry(cfg, status?.retryable)) {
          delete project.jobs.motionA;
          this.danceStore.save(owner, project);
          item.status = 'running';
          item.stage = 'motionA';
          return;
        }
        item.status = 'failed';
        item.stage = 'failed';
        cfg.failedStage = 'motionA';
        item.error = '动作驱动生成失败';
        return;
      }
      if (status.status !== 'succeeded') {
        item.status = 'running';
        item.stage = 'motionA';
        item.progress = 60;
        return;
      }
    }

    // 3. 成片合成
    if (!project.jobs.compose) {
      const job = await retryAsync(() => this.engine.submitDanceCompose(owner, project.id, {
        keepAudio: cfg.keepAudio,
        title: cfg.title,
        coverTitle: cfg.coverTitle,
        coverSubtitle: cfg.coverSubtitle,
      }, this.stepSignal(15_000)), { config: this.retryConfig, signal: this.stop.signal });
      project.jobs.compose = job.id;
      project = this.danceStore.save(owner, project);
      item.status = 'running';
      item.stage = 'compose';
      item.progress = 85;
      if (job.status !== 'succeeded') return;
    } else {
      const status = await retryAsync(
        () => this.engine.previewStatus(project.jobs.compose!, this.stepSignal(10_000)),
        { config: this.retryConfig, signal: this.stop.signal },
      );
      if (!status || status.status === 'failed' || status.status === 'cancelled') {
        if (this.scheduleDanceRetry(cfg, status?.retryable)) {
          delete project.jobs.compose;
          this.danceStore.save(owner, project);
          item.status = 'running';
          item.stage = 'compose';
          return;
        }
        item.status = 'failed';
        item.stage = 'failed';
        cfg.failedStage = 'compose';
        item.error = '成片合成失败';
        return;
      }
      if (status.status !== 'succeeded') {
        item.status = 'running';
        item.stage = 'compose';
        item.progress = 90;
        return;
      }
    }

    item.status = 'succeeded';
    item.stage = 'succeeded';
    item.progress = 100;
    item.downloadPath = `/api/dance-clone/${project.id}/media/final.mp4`;
    item.coverDownloadPath = `/api/dance-clone/${project.id}/media/cover.png`;
    delete cfg.failedStage;
    delete cfg.nextRetryAt;
    delete item.error;
  }

  private async prepareDanceReference(owner: string, batch: BatchRecord, targetProjectId: string) {
    if (batch.sourcePoolItemId) {
      return retryAsync(
        () => this.engine.promoteDancePoolItem(owner, batch.sourcePoolItemId!, targetProjectId, this.stepSignal(30_000)),
        { config: this.retryConfig, signal: this.stop.signal },
      );
    }
    return retryAsync(async () => {
      const media = await this.engine.danceMedia(owner, batch.sourceDanceProjectId!, 'reference.mp4', this.stepSignal(30_000));
      const buf = Buffer.from(await media.arrayBuffer());
      return this.engine.uploadDanceReference(owner, targetProjectId, buf, 'video/mp4');
    }, { config: this.retryConfig, signal: this.stop.signal });
  }

  private scheduleDanceRetry(
    cfg: NonNullable<BatchItemRecord['pendingDanceConfig']>,
    retryable?: boolean,
  ): boolean {
    const attempts = cfg.attempts ?? 0;
    if (!retryable || attempts >= this.retryConfig.maxRetries) return false;
    const nextAttempt = attempts + 1;
    const delayMs = computeBackoffDelay(nextAttempt, this.retryConfig);
    cfg.attempts = nextAttempt;
    cfg.nextRetryAt = new Date(Date.now() + delayMs).toISOString();
    return true;
  }

  private resetFailedDanceItem(owner: string, item: BatchItemRecord) {
    const cfg = item.pendingDanceConfig;
    if (item.danceProjectId && cfg?.failedStage) {
      try {
        const project = this.danceStore.get(owner, item.danceProjectId);
        if (cfg.failedStage === 'frameA') {
          delete project.jobs.frameA;
          delete project.jobs.motionA;
          delete project.jobs.compose;
        } else if (cfg.failedStage === 'motionA') {
          delete project.jobs.motionA;
          delete project.jobs.compose;
        } else if (cfg.failedStage === 'compose') {
          delete project.jobs.compose;
        }
        this.danceStore.save(owner, project);
      } catch {
        delete item.danceProjectId;
      }
    }
    if (cfg) {
      cfg.attempts = 0;
      delete cfg.nextRetryAt;
      delete cfg.failedStage;
    }
    item.status = 'queued';
    item.stage = 'queued';
  }

  private async refreshBatchRecordAsync(owner: string, batch: BatchRecord): Promise<BatchRecord> {
    if (batch.kind === 'dance_variants' && batch.items.some((i) => i.status === 'queued' || i.status === 'running')) {
      await this.advanceDanceBatch(owner, batch);
      return batch;
    }
    return this.refreshBatchRecord(owner, batch, true);
  }

  private refreshBatchRecord(owner: string, batch: BatchRecord, persistIfChanged: boolean): BatchRecord {
    if (batch.kind === 'dance_variants') return batch;

    let dirty = false;
    for (const item of batch.items) {
      if (!item.autopilotTaskId) continue;
      try {
        const task = this.autopilot.get(owner, item.autopilotTaskId);
        const mappedStatus: BatchItemStatus = task.phase === 'succeeded'
          ? 'succeeded'
          : task.phase === 'failed'
            ? 'failed'
            : 'running';
        const progress = computeAutopilotProgress(task.phase, task.progress.doneShots, task.progress.totalShots);
        if (
          item.status !== mappedStatus
          || item.stage !== task.phase
          || item.progress !== progress
          || item.error !== task.error
          || item.downloadPath !== task.downloadPath
          || item.coverDownloadPath !== task.coverDownloadPath
        ) {
          item.status = mappedStatus;
          item.stage = task.phase;
          item.progress = progress;
          if (task.error) item.error = task.error;
          else delete item.error;
          if (task.downloadPath) item.downloadPath = task.downloadPath;
          if (task.coverDownloadPath) item.coverDownloadPath = task.coverDownloadPath;
          item.updatedAt = task.updatedAt;
          dirty = true;
        }
      } catch {
        if (item.status !== 'failed') {
          item.status = 'failed';
          item.stage = 'failed';
          item.error = '关联的自动出片任务不存在';
          dirty = true;
        }
      }
    }
    if (dirty && persistIfChanged) {
      this.store.save(owner, batch);
    }
    return batch;
  }

  private toView(batch: BatchRecord): BatchView {
    const items: BatchItemView[] = batch.items.map((item) => ({
      id: item.id,
      index: item.index,
      label: item.label,
      status: item.status,
      ...(item.stage && { stage: item.stage }),
      progress: item.progress,
      ...(item.projectId && { projectId: item.projectId }),
      ...(item.episodeId && { episodeId: item.episodeId }),
      ...(item.autopilotTaskId && { autopilotTaskId: item.autopilotTaskId }),
      ...(item.danceProjectId && { danceProjectId: item.danceProjectId }),
      ...(item.characterId && { characterId: item.characterId }),
      ...(item.characterName && { characterName: item.characterName }),
      ...(item.outfitId && { outfitId: item.outfitId }),
      ...(item.error && { error: item.error }),
      ...(item.downloadPath && { downloadPath: item.downloadPath }),
      ...(item.coverDownloadPath && { coverDownloadPath: item.coverDownloadPath }),
      retryCount: item.retryCount,
      updatedAt: item.updatedAt,
    }));
    const { status, summary } = summarizeItems(items);
    return {
      id: batch.id,
      kind: batch.kind,
      title: batch.title,
      status,
      summary,
      ...(batch.projectId && { projectId: batch.projectId }),
      ...(batch.sourcePoolItemId && { sourcePoolItemId: batch.sourcePoolItemId }),
      ...(batch.sourceDanceProjectId && { sourceDanceProjectId: batch.sourceDanceProjectId }),
      items,
      createdAt: batch.createdAt,
      updatedAt: batch.updatedAt,
    };
  }

  private toListItemView(batch: BatchRecord): BatchListItemView {
    const { items, ...rest } = this.toView(batch);
    return { ...rest, itemCount: items.length };
  }

  private stepSignal(ms: number): AbortSignal {
    return AbortSignal.any([this.stop.signal, AbortSignal.timeout(ms)]);
  }
}

function summarizeItems(items: BatchItemView[]): { status: BatchStatus; summary: BatchSummary } {
  const total = items.length;
  let queued = 0;
  let running = 0;
  let succeeded = 0;
  let failed = 0;
  let progressSum = 0;

  for (const item of items) {
    if (item.status === 'queued') queued++;
    else if (item.status === 'running') running++;
    else if (item.status === 'succeeded') succeeded++;
    else failed++;
    progressSum += item.progress;
  }

  const completionRate = total ? Math.round((succeeded / total) * 100) : 0;
  const progressRate = total ? Math.round(progressSum / total) : 0;

  let status: BatchStatus;
  if (total > 0 && queued === total) status = 'queued';
  else if (running > 0 || queued > 0) status = 'running';
  else if (succeeded === total) status = 'succeeded';
  else if (succeeded > 0 && failed > 0) status = 'partial_failed';
  else status = 'failed';

  return {
    status,
    summary: { total, queued, running, succeeded, failed, completionRate, progressRate },
  };
}

function computeAutopilotProgress(phase: string, doneShots: number, totalShots: number): number {
  if (phase === 'succeeded') return 100;
  if (phase === 'exporting') return 90;
  if (phase === 'waiting_portrait') return 5;
  if (!totalShots) return phase === 'failed' ? 0 : 10;
  return Math.min(85, Math.round((doneShots / totalShots) * 80) + 5);
}

function requireUuid(raw: unknown, message: string): string {
  if (typeof raw !== 'string' || !UUID.test(raw.trim())) {
    throw new BadRequestException(message);
  }
  return raw.trim();
}

function optionalRoleId(raw: unknown, message: string, required = false): string | undefined {
  if (raw === undefined || raw === null || raw === '') {
    if (required) throw new BadRequestException(message);
    return undefined;
  }
  if (typeof raw !== 'string' || !ROLE_ID.test(raw.trim())) {
    throw new BadRequestException(message);
  }
  return raw.trim();
}

function parseMotionModel(raw: unknown): string {
  if (typeof raw !== 'string' || !ALLOWED_MOTION_MODELS.has(raw)) {
    throw new BadRequestException('不支持的动作驱动模型');
  }
  return raw;
}

function parseOrientation(raw: unknown, fallback: DanceOrientation): DanceOrientation {
  if (raw === undefined) return fallback;
  if (raw === 'video' || raw === 'image') return raw;
  throw new BadRequestException('characterOrientation 须为 video 或 image');
}

function parseAudioMode(raw: unknown, fallback: DanceAudioMode): DanceAudioMode {
  if (raw === undefined) return fallback;
  if (raw === 'reference' || raw === 'none') return raw;
  throw new BadRequestException('keepAudio 须为 reference 或 none');
}

function describeError(error: unknown): string {
  if (!error || typeof error !== 'object') return 'UnknownError';
  const rec = error as { name?: unknown; code?: unknown; status?: unknown; getStatus?: () => number };
  const name = typeof rec.name === 'string' ? rec.name : 'Error';
  const status = typeof rec.getStatus === 'function'
    ? rec.getStatus()
    : typeof rec.status === 'number'
      ? rec.status
      : undefined;
  if (status !== undefined) return `${name}:${status}`;
  if (typeof rec.code === 'string') return `${name}:${rec.code}`;
  return name;
}
