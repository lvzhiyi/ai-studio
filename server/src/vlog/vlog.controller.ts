import { BadGatewayException, BadRequestException, Body, ConflictException, Controller, Delete, Get, Headers, Logger, NotFoundException, Param, ParseIntPipe, Post, Put, Query, Req, Res, UseGuards, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Response } from 'express';
import { ModelSettings } from '../llm/model-settings';
import { EngineError } from '../agent/engine-port';
import { StudioEngineAdapter } from '../agent/studio-engine.adapter';
import { SessionGuard, type StudioRequest } from '../auth/session';
import { LlmService, UpstreamError } from '../llm/llm.service';
import { AutopilotService, validateWebhookUrl } from './autopilot.service';
import { extractIdempotencyKey, IdempotencyStore } from './idempotency.store';
import {
  beats,
  buildEpisodeSystemPrompt,
  buildVariantTranslatePrompt,
  buildVlogRules,
  demoDraft,
  demoTranslateVariant,
  findScene,
  index,
  languageOf,
  modelDraft,
  readModel,
  record,
  renderStoryboard,
  resolveEpisodePackaging,
  sceneReference,
  scopeOf,
  shotPrompt,
  segmentModeOf,
  storyCandidates,
  text,
  validateChannel,
  validatePackaging,
  validatePublishMeta,
  vlogContext,
} from './vlog-prompt';
import { ROLE_ID, VlogStore, type ChannelLanguage, type EpisodeVariant, type RenderTask, type SceneReference } from './vlog.store';

@Controller('api/vlogs')
@UseGuards(SessionGuard)
@Throttle({ default: { limit: 120, ttl: 60_000 } })
export class VlogController implements OnModuleInit, OnModuleDestroy {
  private readonly submitting = new Set<string>();
  private readonly deleting = new Set<string>();
  private readonly logger = new Logger(VlogController.name);
  private timer?: ReturnType<typeof setInterval>;
  private sweeping = false;
  constructor(
    private readonly store: VlogStore,
    private readonly engine: StudioEngineAdapter,
    private readonly llm: LlmService,
    private readonly models: ModelSettings,
    private readonly idempotency: IdempotencyStore,
    private readonly autopilot: AutopilotService,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.sweepMemory(), 15_000).unref();
    void this.sweepMemory();
  }

  onModuleDestroy() { clearInterval(this.timer); }

  private async sweepMemory() {
    if (this.sweeping) return;
    this.sweeping = true;
    try { await this.syncMemory(); }
    catch { this.logger.warn('角色记忆同步未完成，将自动重试'); }
    finally { this.sweeping = false; }
  }

  private async syncMemory(owner?: string, characterId?: string) {
    for (const item of this.store.pendingMemory(owner, characterId)) {
      const status = await this.taskStatus(item.task).catch(() => null);
      this.settleMemory(item.owner, item.project, item.episode, item.task, status?.status);
    }
  }

  private settleMemory(owner: string, project: string, episode: string, task?: RenderTask, status?: string) {
    if (task && (status === 'succeeded' || status === 'failed' || status === 'cancelled')) {
      this.store.settleMemory(owner, project, episode, task.requestId, status === 'succeeded');
    }
  }

  @Get()
  list(@Req() req: StudioRequest) { return this.store.list(scopeOf(req)); }

  @Get('characters')
  characters(@Req() req: StudioRequest) { return this.engine.characters(scopeOf(req)); }

  @Delete('characters/:roleId')
  async removeRole(@Req() req: StudioRequest, @Param('roleId') roleId: string) {
    const owner = scopeOf(req);
    if (!ROLE_ID.test(roleId)) throw new NotFoundException();
    if (this.store.list(owner).some(p => p.characterId === roleId)) throw new ConflictException('此角色仍被 Vlog 项目使用，请先处理关联项目');
    await this.engine.removeRole(owner, roleId);
    return { deleted: true };
  }

  @Delete(':id')
  async removeProject(@Req() req: StudioRequest, @Param('id') id: string) {
    const owner = scopeOf(req), project = this.store.project(owner, id);
    for (const e of project.episodes) {
      if (this.submitting.has(e.id) || this.deleting.has(e.id)) throw new ConflictException('项目正在处理');
      const tasks = [...Object.values(e.render?.shots ?? {}), e.render?.export];
      const statuses = await Promise.all(tasks.map(task => this.taskStatus(task)));
      // A saved request without a job ID can outlive its submission. Live submissions
      // are guarded above; engine deletion also checks queued jobs and the worker lock.
      if (statuses.some(t => t && ['running', 'queued'].includes(t.status))) throw new ConflictException('项目有排队或运行中的任务，请在任务页查看，结束后再删除');
    }
    for (const e of project.episodes) await this.deleteEpisode(req, id, e.id, e.revision);
    return this.store.removeEmptyProject(owner, id);
  }

  @Post()
  async create(@Req() req: StudioRequest, @Body() body: unknown) {
    const owner = scopeOf(req);
    const fields = record(body);
    const title = text(fields.title, 80, true);
    const role = await this.role(owner, fields.characterId);
    return this.store.create(owner, title, role);
  }

  @Get(':id')
  detail(@Req() req: StudioRequest, @Param('id') id: string) {
    const owner = scopeOf(req);
    const project = this.store.project(owner, id);
    return { project, diary: this.store.diary(owner, project.characterId) };
  }

  @Put(':id/diary')
  diary(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    const owner = scopeOf(req);
    const project = this.store.project(owner, id);
    const data = record(body);
    const changes = data.corrections;
    if (!Array.isArray(changes) || !changes.length || changes.length > 100) throw new BadRequestException('记忆修订格式不正确');
    const corrections = changes.map((item) => {
      const entry = record(item);
      return { id: text(entry.id, 36, true), text: text(entry.text, 1240, true) };
    });
    return this.store.updateDiary(owner, project.characterId, index(data.version), corrections);
  }

  @Post(':id/stories')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async proposeStories(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    const owner = scopeOf(req);
    const project = this.store.project(owner, id);
    const fields = record(body);
    const inspiration = text(fields.inspiration ?? '', 300);
    this.checkReferences(fields, project.characterId);
    const [scenes, character] = await Promise.all([
      this.engine.scenes(owner).then((items) => items.map(sceneReference)),
      this.role(owner, project.characterId),
    ]);
    const scene = findScene(scenes, fields.sceneId);
    await this.syncMemory(owner, character.id);
    const diary = this.store.diary(owner, character.id);
    const rules = buildVlogRules(character.subject_type ?? 'human', project.channel);
    const stream = this.vlogStream(
      `${rules}
根据角色资料、记忆、灵感和可用场景，写三个不同的日常小故事。每个故事给出简短标题，以及主角用第一人称讲的起因、经过和收尾，拍成约 10–25 秒的精简竖屏 Vlog（聚焦 1 个核心瞬间或 1–3 个自然转场，不注水）。此步只写故事，不拆节拍。灵感为空时从角色自己的生活出发。
若指定场景，三个故事都在该场景发生，并填写它的 ID。否则可从可用场景中各选一个，找不到合适资产就填 null。只输出 JSON 对象 {"stories":[{"title":"标题（最多80字）","story":"第一人称故事（最多600字）","sceneId":"场景ID或null"}]}，stories 必须正好有三项。`,
      { inspiration, ...vlogContext(character, diary, project.channel), scene, scenes }, owner, { projectId: id },
    );
    if (!stream) throw new BadGatewayException('请先配置 Vlog 文本模型');
    const stories = await readModel(stream, '模型未返回三个可用的故事，请重试', (draft) =>
      storyCandidates(draft.stories, scenes, scene));
    return this.store.saveStories(owner, id, stories);
  }

  @Delete(':id/stories/:batchId/:storyIndex')
  deleteStory(@Req() req: StudioRequest, @Param('id') id: string, @Param('batchId') batchId: string,
    @Param('storyIndex', ParseIntPipe) storyIndex: number) {
    return { batch: this.store.deleteStory(scopeOf(req), id, batchId, storyIndex) };
  }

  @Put(':id/manual-story')
  saveManualStory(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    const fields = record(body);
    const previousId = fields.id === undefined ? undefined : text(fields.id, 36, true);
    return this.store.saveManualStory(scopeOf(req), id, previousId, {
      title: text(fields.title, 80), story: text(fields.story, 600),
    });
  }

  @Delete(':id/manual-story/:draftId')
  deleteManualStory(@Req() req: StudioRequest, @Param('id') id: string, @Param('draftId') draftId: string) {
    return this.store.deleteManualStory(scopeOf(req), id, draftId);
  }

  @Post(':id/episodes')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async generate(@Req() req: StudioRequest, @Param('id') id: string, @Headers('idempotency-key') idempotencyHeader: string | undefined, @Body() body: unknown) {
    const owner = scopeOf(req);
    const project = this.store.project(owner, id);
    const fields = record(body);
    const idempotencyKey = extractIdempotencyKey(idempotencyHeader, fields);
    const autoProduce = fields.autoProduce === true;
    const webhookUrl = validateWebhookUrl(fields.webhookUrl);
    this.checkReferences(fields, project.characterId);
    const directStory = fields.story === undefined ? undefined : text(fields.story, 600, true);
    let selected: { title: string; story: string; scene?: SceneReference } | undefined;
    let batchId: string | undefined;
    const manualStoryId = fields.manualStoryId === undefined ? undefined : text(fields.manualStoryId, 36, true);
    if (fields.storyBatchId !== undefined || fields.storyIndex !== undefined) {
      if (manualStoryId || directStory !== undefined) throw new BadRequestException('每次只能选择一个故事');
      batchId = text(fields.storyBatchId, 36, true);
      if (project.storyBatch?.id !== batchId) throw new ConflictException('候选故事已更新或已使用，请刷新后再试');
      selected = project.storyBatch.stories[index(fields.storyIndex)];
      if (!selected) throw new BadRequestException('请选择一个候选故事');
    }
    const manualStory = manualStoryId ? project.manualStory : undefined;
    if (manualStoryId) {
      if (directStory !== undefined) throw new BadRequestException('每次只能选择一个故事');
      this.store.checkManualStory(project, manualStoryId);
      if (!manualStory?.story) throw new BadRequestException('请先填写故事正文');
    }
    const story = directStory ?? selected?.story ?? manualStory?.story;
    const requested = selected?.title ?? manualStory?.title ?? text(fields.topic ?? '', 300);
    const providedMeta = validatePublishMeta(fields.publishMeta);
    const sceneId = fields.sceneId;
    const segmentMode = segmentModeOf(fields.segmentMode, 'auto');

    return this.idempotency.execute(owner, idempotencyKey, 'vlogs.episodes.create', {
      id, topic: requested, story, sceneId, storyBatchId: batchId, storyIndex: fields.storyIndex, manualStoryId, providedMeta, autoProduce, webhookUrl, segmentMode,
    }, async () => {
      const scene = selected ? selected.scene : sceneId === undefined
        ? undefined : findScene((await this.engine.scenes(owner)).map(sceneReference), sceneId);
      const character = await this.role(owner, project.characterId);
      await this.syncMemory(owner, character.id);
      const diary = this.store.diary(owner, character.id);
      const subjectType = character.subject_type ?? 'human';
      const maxClipSec = this.models.videoMaxDuration(owner);
      const stream = this.vlogStream(
        buildEpisodeSystemPrompt(subjectType, project.channel, segmentMode, maxClipSec),
        { topic: requested, story, ...vlogContext(character, diary, project.channel), scene }, owner, { projectId: id },
      );
      if (!stream && story) throw new BadGatewayException('请先配置 Vlog 文本模型');
      const draft = stream
        ? await modelDraft(stream, requested, { segmentMode, maxClipSec })
        : demoDraft(requested, diary, subjectType, project.channel?.language ?? 'zh', segmentMode, maxClipSec);
      if (scene) {
        draft.beats = draft.beats.map((beat) => ({
          ...beat,
          sceneAssetId: beat.sceneAssetId ?? scene.id,
          ...(!stream && { scene: `${scene.name} · ${scene.description}`.slice(0, 240) }),
        }));
      }
      const publishMeta = providedMeta ?? draft.publishMeta;
      const episode = this.store.addEpisode(
        owner, id, { ...draft, segmentMode, ...(publishMeta && { publishMeta }), story, snapshot: { character, diary, scene } }, batchId, manualStoryId,
      );
      if (!autoProduce) return episode;
      const autopilotTask = this.autopilot.start({ owner, projectId: id, episodeId: episode.id, webhookUrl });
      return { ...episode, autopilot: autopilotTask };
    });
  }

  private checkReferences(fields: Record<string, unknown>, characterId: string) {
    if (fields.characterId !== undefined && fields.characterId !== characterId) {
      throw new BadRequestException('只能引用这档连载的主角');
    }
    if (fields.sceneId !== undefined && (typeof fields.sceneId !== 'string' || !ROLE_ID.test(fields.sceneId))) {
      throw new BadRequestException('请选择资产库场景');
    }
  }

  private vlogStream(rules: string, context: object, owner: string, costContext?: { projectId?: string; episodeId?: string }) {
    try {
      return this.llm.streamVlog([
        { role: 'system', content: rules },
        { role: 'user', content: JSON.stringify(context) },
      ], AbortSignal.timeout(90_000), owner, costContext);
    } catch (error) {
      if (error instanceof UpstreamError && error.status === 503) throw new BadGatewayException('Vlog 文本模型不可用');
      throw error;
    }
  }

  @Put(':id/episodes/:episodeId')
  edit(@Req() req: StudioRequest, @Param('id') id: string, @Param('episodeId') episodeId: string, @Body() body: unknown) {
    const owner = scopeOf(req);
    if (this.submitting.has(episodeId)) throw new ConflictException('本期正在提交任务');
    if (this.deleting.has(episodeId)) {
      this.store.renderEpisode(owner, id, episodeId);
      throw new ConflictException('本期正在删除');
    }
    const data = record(body);
    if (Array.isArray(data.beats) && data.beats.length !== this.store.renderEpisode(owner, id, episodeId).beats.length) {
      throw new BadRequestException('请使用片段卡片上的新增或删除操作');
    }
    return this.store.editEpisode(owner, id, episodeId, index(data.revision), beats(data.beats), text(data.event, 400));
  }

  @Put(':id/channel')
  updateChannel(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    return this.store.updateChannel(scopeOf(req), id, validateChannel(body));
  }

  @Put(':id/episodes/:episodeId/packaging')
  updatePackaging(@Req() req: StudioRequest, @Param('id') id: string, @Param('episodeId') episodeId: string, @Body() body: unknown) {
    const owner = scopeOf(req);
    const project = this.store.project(owner, id);
    const episode = this.store.renderEpisode(owner, id, episodeId);
    const base = resolveEpisodePackaging(project.channel, episode);
    const packaging = validatePackaging(body, base);
    return this.store.updateEpisodePackaging(owner, id, episodeId, packaging);
  }

  @Put(':id/episodes/:episodeId/filming-style')
  async filmingStyle(@Req() req: StudioRequest, @Param('id') id: string, @Param('episodeId') eid: string, @Body() body: unknown) {
    const owner = scopeOf(req), project = this.store.project(owner, id), episode = this.store.renderEpisode(owner, id, eid), data = record(body);
    if (this.submitting.has(eid) || this.deleting.has(eid) || index(data.revision) !== episode.revision) throw new ConflictException('本期已变更或正在处理，请刷新');
    const next = { ...episode, filmingStyle: text(data.filmingStyle, 600), revision: episode.revision + 1 };
    this.submitting.add(eid);
    try {
      if (episode.render && Object.keys(episode.render.shots).length) {
        const role = await this.role(owner, project.characterId);
        await this.engine.updateVlogOrder(`agent-run-${eid}.json`, renderStoryboard(next, owner, project.channel?.language, undefined, role));
      }
      return this.store.saveStructure(owner, id, next);
    } finally { this.submitting.delete(eid); }
  }

  @Post(':id/episodes/:episodeId/prompts')
  async previewPrompts(@Req() req: StudioRequest, @Param('id') id: string, @Param('episodeId') eid: string, @Body() body: unknown) {
    const owner = scopeOf(req);
    const project = this.store.project(owner, id);
    const saved = this.store.renderEpisode(owner, id, eid);
    const episode = { ...saved, beats: beats(record(body).beats) };
    const role = await this.role(owner, project.characterId);
    return episode.beats.map((_, i) => shotPrompt(episode, i, role, project.channel?.language));
  }

  @Put(':id/episodes/:episodeId/shots/:number')
  async editShot(@Req() req: StudioRequest, @Param('id') id: string, @Param('episodeId') episodeId: string,
    @Param('number', ParseIntPipe) number: number, @Body() body: unknown) {
    const owner = scopeOf(req);
    const episode = this.store.renderEpisode(owner, id, episodeId);
    const data = record(body);
    if (index(data.revision) !== episode.revision) throw new ConflictException('节拍已更新，请刷新');
    const render = episode.render;
    if (!render || number < 1 || number > episode.beats.length) throw new BadRequestException('找不到待重拍片段');
    if (this.submitting.has(episodeId) || this.deleting.has(episodeId)) throw new ConflictException('本期正在处理');
    const next = beats(episode.beats.map((beat, i) => i === number - 1 ? data.beat : beat));
    this.submitting.add(episodeId);
    try {
      const previous = await this.taskStatus(render.shots[number]);
      if (previous && !['succeeded', 'failed', 'cancelled'].includes(previous.status)) throw new ConflictException('当前片段还不能编辑');
      const exported = await this.taskStatus(render.export);
      if (exported && ['queued', 'running', 'submitting'].includes(exported.status)) throw new ConflictException('本期正在合成');
      this.settleMemory(owner, id, episodeId, render.export, exported?.status);
      const project = this.store.project(owner, id);
      const role = await this.role(owner, project.characterId);
      const shot = renderStoryboard({ ...episode, beats: next }, owner, project.channel?.language, undefined, role).shots[number - 1];
      await this.engine.replaceVlogShot(`agent-run-${episode.id}.json`, shot, AbortSignal.timeout(30_000));
      return this.store.saveRetake(owner, id, episodeId, number, next[number - 1]);
    } catch (error) {
      if (error instanceof EngineError) throw new BadGatewayException('未能更新引擎分镜，请重试');
      throw error;
    } finally { this.submitting.delete(episodeId); }
  }

  @Post(':id/episodes/:episodeId/structure')
  async structure(@Req() req: StudioRequest, @Param('id') id: string, @Param('episodeId') eid: string, @Body() body: unknown) {
    const owner = scopeOf(req), episode = this.store.renderEpisode(owner, id, eid), data = record(body);
    if (this.submitting.has(eid) || this.deleting.has(eid) || index(data.revision) !== episode.revision) throw new ConflictException('本期已变更或正在处理，请刷新');
    const numbers = episode.assetNumbers ?? episode.beats.map((_, i) => i + 1);
    const next = structuredClone(episode);
    next.assetNumbers = [...numbers];
    next.lastAssetNumber = episode.lastAssetNumber ?? Math.max(...numbers);
    const at = index(data.number) - 1;
    if (at < 0 || at >= numbers.length) throw new BadRequestException('片段不存在');
    if (data.action === 'insert' && numbers.length < 8) {
      next.assetNumbers.splice(at + 1, 0, ++next.lastAssetNumber);
      next.beats.splice(at + 1, 0, { type: 'pov', seconds: 4, transition: 'pov_switch', scene: '延续上一段场景', action: '镜头缓缓向前移动', detail: '', line: '', sound: '', continuity: '' });
    } else if (data.action === 'remove' && numbers.length > 1) {
      next.assetNumbers.splice(at, 1);
      next.beats.splice(at, 1);
      if (next.beats[0]) next.beats[0].transition = 'cut';
    } else throw new BadRequestException('每个故事可保留 1–8 段');
    this.submitting.add(eid);
    try {
      if (episode.render && next.render) {
        const statuses = await Promise.all([...Object.values(episode.render.shots), episode.render.export].map(task => this.taskStatus(task)));
        if (statuses.some(task => task && ['submitting', 'queued', 'running'].includes(task.status))) throw new ConflictException('请等待本期任务结束');
        this.settleMemory(owner, id, eid, episode.render.export, statuses.at(-1)?.status);
        next.render.shots = {};
        next.assetNumbers.forEach((n, i) => {
          const task = episode.render!.shots[numbers.indexOf(n) + 1];
          if (task) next.render!.shots[i + 1] = task;
        });
        delete next.render.export;
        if (Object.keys(episode.render.shots).length) {
          const lang = this.store.project(owner, id).channel?.language;
          const role = await this.role(owner, this.store.project(owner, id).characterId);
          await this.engine.updateVlogOrder(`agent-run-${eid}.json`, renderStoryboard(next, owner, lang, undefined, role));
        }
      }
      next.revision++;
      return this.store.saveStructure(owner, id, next);
    } finally { this.submitting.delete(eid); }
  }

  @Delete(':id/episodes/:episodeId')
  async deleteEpisode(@Req() req: StudioRequest, @Param('id') id: string, @Param('episodeId') episodeId: string,
    @Query('revision', ParseIntPipe) revision: number) {
    const owner = scopeOf(req);
    const episode = this.store.renderEpisode(owner, id, episodeId);
    if (index(revision) !== episode.revision) throw new ConflictException('节拍已变更，请刷新后再删除');
    if (this.deleting.has(episodeId) || this.submitting.has(episodeId)) throw new ConflictException('本期正在处理，请稍后再试');
    this.deleting.add(episodeId);
    try {
      if (episode.render) {
        const task = episode.render.export;
        if (task?.jobId && !task.memorySettled) {
          this.settleMemory(owner, id, episodeId, task, (await this.taskStatus(task))?.status);
        }
        await this.engine.deleteProject(`agent-run-${episode.id}.json`, AbortSignal.timeout(30_000));
      } else {
        const file = `agent-run-${episode.id}.json`;
        const opening = await this.engine.opening(file, 'GET', owner) as { prompt?: string; version?: string; status?: string };
        if (opening.prompt || opening.version || opening.status) await this.engine.deleteProject(file, AbortSignal.timeout(30_000));
      }
      return this.store.deleteEpisode(owner, id, episodeId, revision);
    } finally { this.deleting.delete(episodeId); }
  }

  @Get(':id/episodes/:episodeId/render')
  async renderStatus(@Req() req: StudioRequest, @Param('id') id: string, @Param('episodeId') episodeId: string) {
    const owner = scopeOf(req);
    const project = this.store.project(owner, id);
    const episode = this.store.renderEpisode(owner, id, episodeId);
    const rawShots = await Promise.all(episode.beats.map((_, i) => this.taskStatus(episode.render?.shots[i + 1])));
    const exported = await this.taskStatus(episode.render?.export);
    this.settleMemory(owner, id, episodeId, episode.render?.export, exported?.status);
    let i2vMeta: Record<string, { voice_convert?: unknown; speech_check?: unknown }> = {};
    if (episode.render && rawShots.some((task) => task?.status === 'succeeded')) {
      try {
        const res = await this.engine.vlogMedia(`agent-run-${episode.id}.json`, 'clips/i2v.json', AbortSignal.timeout(5_000));
        const parsed = JSON.parse(await res.text()) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          i2vMeta = parsed as typeof i2vMeta;
        }
      } catch {
        // Optional metadata; ignore missing or transient read failures.
      }
    }
    const shots = rawShots.map((task, i) => {
      if (!task) return null;
      const key = String(episode.assetNumbers?.[i] ?? i + 1).padStart(2, '0');
      const meta = i2vMeta[key];
      return {
        ...task,
        ...(meta?.voice_convert !== undefined && { voiceConvert: meta.voice_convert }),
        ...(meta?.speech_check !== undefined && { speechCheck: meta.speech_check }),
      };
    });
    const variants: Record<string, unknown> = {};
    if (episode.variants) {
      for (const [lang, item] of Object.entries(episode.variants)) {
        if (!item) continue;
        variants[lang] = {
          language: item.language,
          topic: item.topic,
          lines: item.lines,
          publishMeta: item.publishMeta,
          packaging: item.packaging,
          updatedAt: item.updatedAt,
          export: await this.taskStatus(item.export),
        };
      }
    }
    return {
      shots,
      export: exported,
      locked: !!episode.render,
      diary: this.store.diary(owner, project.characterId),
      variants,
    };
  }

  @Post(':id/episodes/:episodeId/variants')
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  async createVariant(@Req() req: StudioRequest, @Param('id') id: string, @Param('episodeId') episodeId: string, @Body() body: unknown) {
    const owner = scopeOf(req);
    const project = this.store.project(owner, id);
    const episode = this.store.renderEpisode(owner, id, episodeId);
    const fields = record(body);
    const targetLang = languageOf(fields.language) as ChannelLanguage;

    if (!episode.render) throw new ConflictException('请先生成所有片段，再派生多语版本');
    const shotStatuses = await Promise.all(episode.beats.map((_, i) => this.taskStatus(episode.render?.shots[i + 1])));
    if (!shotStatuses.every((task) => task?.status === 'succeeded')) {
      throw new ConflictException('请先生成所有片段，再派生多语版本');
    }

    let topic: string;
    let lines: string[];
    let publishMeta = validatePublishMeta(fields.publishMeta);

    if (fields.lines !== undefined) {
      if (!Array.isArray(fields.lines) || fields.lines.length !== episode.beats.length) {
        throw new BadRequestException(`台词数组长度须与当前 ${episode.beats.length} 个片段一致`);
      }
      lines = fields.lines.map((item) => text(item ?? '', 300));
      topic = fields.topic !== undefined ? text(fields.topic, 120, true) : episode.topic;
    } else {
      const stream = this.vlogStream(
        buildVariantTranslatePrompt(targetLang),
        {
          topic: episode.topic,
          beats: episode.beats.map((b, i) => ({ index: i + 1, type: b.type, seconds: b.seconds, action: b.action, line: b.line })),
          publishMeta: episode.publishMeta,
        },
        owner,
      );
      if (stream) {
        const translated = await readModel(stream, '模型未返回可用的多语改编结果，请重试', (draft) => {
          if (!Array.isArray(draft.lines) || draft.lines.length !== episode.beats.length) {
            throw new Error('Mismatched variant line count');
          }
          return {
            topic: text(draft.topic, 120, true),
            lines: draft.lines.map((item) => text(item ?? '', 300)),
            publishMeta: validatePublishMeta(draft.publishMeta),
          };
        });
        topic = translated.topic;
        lines = translated.lines;
        publishMeta = publishMeta ?? translated.publishMeta;
      } else {
        const demo = demoTranslateVariant(episode, targetLang);
        topic = demo.topic;
        lines = demo.lines;
        publishMeta = publishMeta ?? demo.publishMeta;
      }
    }

    const basePack = resolveEpisodePackaging(project.channel, episode);
    const defaultZone = targetLang === 'en' ? 'tiktok' : 'douyin';
    const packaging = validatePackaging(fields.packaging ?? {}, {
      ...basePack,
      safeZone: defaultZone,
      coverTitle: topic.slice(0, 60),
    });

    const requestId = randomUUID();
    const voice = fields.voice !== undefined ? text(fields.voice, 80) : episode.snapshot.character.voice;
    const variant: EpisodeVariant = {
      language: targetLang,
      topic,
      lines,
      ...(voice && { voice }),
      ...(publishMeta && { publishMeta }),
      packaging,
      export: { requestId, redo: false },
      updatedAt: new Date().toISOString(),
    };
    this.store.saveVariant(owner, id, episodeId, variant);

    const file = `agent-run-${episode.id}.json`;
    const signal = AbortSignal.timeout(30_000);
    await this.engine.saveVlogVariant(file, { language: targetLang, topic, lines, voice, packaging }, signal);
    const job = await this.engine.submitVlogVariant(file, requestId, targetLang, signal);
    const saved = this.store.updateVariantExport(owner, id, episodeId, targetLang, { requestId, jobId: job.id, redo: false });
    return { variant: saved, job };
  }

  @Post(':id/episodes/:episodeId/render')
  render(@Req() req: StudioRequest, @Param('id') id: string, @Param('episodeId') episodeId: string, @Body() body: unknown) {
    const owner = scopeOf(req);
    const fields = record(body);
    const shot = fields.shot === null ? null : index(fields.shot);
    return this.submitRender(owner, id, episodeId, shot, index(fields.revision), fields.redo === true);
  }

  @Post(':id/episodes/:episodeId/render-all')
  async renderAll(@Req() req: StudioRequest, @Param('id') id: string, @Param('episodeId') episodeId: string, @Body() body: unknown) {
    const owner = scopeOf(req);
    const fields = record(body);
    const revision = index(fields.revision);
    const onlyFailed = fields.onlyFailed === true;
    const episode = this.store.renderEpisode(owner, id, episodeId);
    if (revision !== episode.revision) throw new ConflictException('节拍已更新，请刷新后再生成');
    const jobs = [];
    for (let shot = 1; shot <= episode.beats.length; shot++) {
      if (onlyFailed) {
        const existing = await this.taskStatus(episode.render?.shots[shot]);
        if (!existing || !['failed', 'cancelled'].includes(existing.status)) {
          continue;
        }
      }
      jobs.push(await this.submitRender(owner, id, episodeId, shot, revision, false));
    }
    return { jobs };
  }

  @Post(':id/episodes/:episodeId/autopilot')
  startAutopilot(@Req() req: StudioRequest, @Param('id') id: string, @Param('episodeId') episodeId: string, @Body() body: unknown) {
    const owner = scopeOf(req);
    const fields = body === undefined ? {} : record(body);
    const webhookUrl = validateWebhookUrl(fields.webhookUrl);
    const retryFailedOnly = fields.retryFailedOnly !== false;
    return this.autopilot.start({ owner, projectId: id, episodeId, webhookUrl, retryFailedOnly });
  }

  private async submitRender(owner: string, id: string, episodeId: string, shot: number | null, revision: number, redo: boolean) {
    const project = this.store.project(owner, id);
    const episode = this.store.renderEpisode(owner, id, episodeId);
    if (this.deleting.has(episodeId)) throw new ConflictException('本期正在删除');
    if (revision !== episode.revision) throw new ConflictException('节拍已更新，请刷新后再生成');
    if (shot !== null && (shot < 1 || shot > episode.beats.length)) throw new BadRequestException('找不到该节拍');
    const maxSec = this.models.videoMaxDuration(owner);
    if (shot !== null && maxSec !== null && episode.beats[shot - 1].seconds > maxSec) {
      throw new BadRequestException(`当前远端视频接口单段最多支持 ${maxSec} 秒；请缩短此段或切换其它视频模型`);
    }
    if (this.submitting.has(episodeId)) throw new ConflictException('正在提交，请稍后重试');
    this.submitting.add(episodeId);
    try {
      const file = `agent-run-${episode.id}.json`;
      let render = episode.render;
      const signal = AbortSignal.timeout(30_000);
      if (!render) {
        if (shot === null) throw new ConflictException('请先生成所有节拍');
        // Lock the approved storyboard before HTTP I/O; a pending first submission can be resumed.
        render = { shots: {} };
        this.store.updateRender(owner, id, episodeId, render);
      }
      const role = shot === null ? undefined : await this.role(owner, project.characterId);
      if (shot === null) {
        const statuses = await Promise.all(episode.beats.map((_, i) => this.taskStatus(render.shots[i + 1])));
        if (!statuses.every((task) => task?.status === 'succeeded')) throw new ConflictException('请先生成所有节拍');
      } else {
        const exporting = await this.taskStatus(render.export);
        if (exporting && ['queued', 'running', 'submitting'].includes(exporting.status)) throw new ConflictException('成片正在合成，请稍后重做');
        this.settleMemory(owner, id, episodeId, render.export, exporting?.status);
        const pack = resolveEpisodePackaging(project.channel, episode);
        const storyboard = renderStoryboard(episode, owner, project.channel?.language, pack, role);
        if (!Object.keys(render.shots).length) {
          await this.engine.handoff({ file, title: episode.topic || '角色 Vlog', storyboard }, signal);
        } else {
          const activeOther = await Promise.all(
            Object.entries(render.shots)
              .filter(([key]) => Number(key) !== shot)
              .map(([, item]) => this.taskStatus(item)),
          );
          if (!activeOther.some((item) => item && ['submitting', 'queued', 'running'].includes(item.status))) {
            await this.engine.updateVlogOrder(file, storyboard).catch((error) => {
              if (!(error instanceof ConflictException)) throw error;
            });
          }
        }
      }
      const prior = shot === null ? render.export : render.shots[shot];
      const status = await this.taskStatus(prior);
      if (shot === null) this.settleMemory(owner, id, episodeId, prior, status?.status);
      if (status && (['queued', 'running'].includes(status.status) || (status.status === 'succeeded' && !redo))) return status;
      if (shot === null) {
        await this.engine.updateVlogPackaging(file, resolveEpisodePackaging(project.channel, episode), signal);
      }
      const task = prior && !prior.jobId && !prior.rejected ? prior : { requestId: randomUUID(), redo };
      if (shot === null) render.export = task;
      else {
        render.shots[shot] = task;
        delete render.export;
      }
      this.store.updateRender(owner, id, episodeId, render);
      try {
        const prompt = shot === null ? undefined : shotPrompt(episode, shot - 1, role, project.channel?.language);
        const job = await this.engine.submitVlog(file, task.requestId, shot, !!task.redo, signal, owner, prompt);
        task.jobId = job.id;
        this.store.updateRender(owner, id, episodeId, render);
        if (shot === null) this.settleMemory(owner, id, episodeId, task, job.status);
        return job;
      } catch (error) {
        if (error instanceof EngineError && error.code === 'engine_rejected') {
          task.rejected = true;
          this.store.updateRender(owner, id, episodeId, render);
        }
        throw error;
      }
    } catch (error) {
      if (error instanceof EngineError) throw new BadGatewayException('引擎未确认任务，请重试');
      throw error;
    } finally { this.submitting.delete(episodeId); }
  }

  @Get(':id/episodes/:episodeId/opening')
  openingState(@Req() req: StudioRequest, @Param('id') id: string, @Param('episodeId') eid: string) {
    const episode = this.store.renderEpisode(scopeOf(req), id, eid);
    return this.engine.opening(`agent-run-${episode.id}.json`, 'GET', scopeOf(req));
  }

  @Post(':id/episodes/:episodeId/opening')
  configureOpening(@Req() req: StudioRequest, @Param('id') id: string, @Param('episodeId') eid: string, @Body() body: unknown) {
    const owner = scopeOf(req), episode = this.store.renderEpisode(owner, id, eid), data = record(body);
    return this.engine.opening(`agent-run-${episode.id}.json`, 'POST', owner, {
      prompt: text(data.prompt, 4000), generate: data.generate === true, scope: owner,
      filmingStyle: episode.filmingStyle,
      role: episode.beats[0]?.type !== 'pov' ? episode.snapshot.character.id : null,
    });
  }

  @Delete(':id/episodes/:episodeId/opening')
  clearOpening(@Req() req: StudioRequest, @Param('id') id: string, @Param('episodeId') eid: string) {
    const episode = this.store.renderEpisode(scopeOf(req), id, eid);
    return this.engine.opening(`agent-run-${episode.id}.json`, 'DELETE', scopeOf(req));
  }

  @Put(':id/episodes/:episodeId/opening')
  uploadOpening(@Req() req: StudioRequest, @Param('id') id: string, @Param('episodeId') eid: string, @Body() body: unknown) {
    const episode = this.store.renderEpisode(scopeOf(req), id, eid);
    if (!Buffer.isBuffer(body)) throw new BadRequestException('请上传 PNG、JPEG 或 WebP 图片');
    return this.engine.opening(`agent-run-${episode.id}.json`, 'PUT', scopeOf(req), body, req.headers['content-type']);
  }

  @Get(':id/episodes/:episodeId/opening/image')
  async openingImage(@Req() req: StudioRequest, @Res() res: Response, @Param('id') id: string, @Param('episodeId') eid: string) {
    const episode = this.store.renderEpisode(scopeOf(req), id, eid);
    const upstream = await this.engine.vlogMedia(`agent-run-${episode.id}.json`, 'opening/selected.png', AbortSignal.timeout(15000));
    res.type('image/png').set('Cache-Control', 'private, no-store');
    if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), res);
    else res.end();
  }

  @Get(':id/cover')
  async cover(@Req() req: StudioRequest, @Res() res: Response, @Param('id') id: string) {
    const project = this.store.project(scopeOf(req), id);
    for (const episode of project.episodes) {
      const number = episode.assetNumbers?.[0] ?? 1;
      for (const asset of ['cover.png', 'opening/selected.png', `images/${String(number).padStart(2, '0')}.png`]) {
        try {
          const response = await this.engine.vlogMedia(`agent-run-${episode.id}.json`, asset, AbortSignal.timeout(5000));
          if (response.body) {
            res.type('image/png').set('Cache-Control', 'private, no-cache');
            await pipeline(Readable.fromWeb(response.body), res);
            return;
          }
        } catch (error) { if (!(error instanceof NotFoundException)) throw error; }
      }
    }
    throw new NotFoundException('尚无首帧');
  }

  @Get(':id/episodes/:episodeId/cover')
  episodeCover(@Req() req: StudioRequest, @Res() res: Response, @Param('id') id: string, @Param('episodeId') episodeId: string) {
    return this.serveCover(req, res, id, episodeId, 'cover.png', false);
  }

  @Get(':id/episodes/:episodeId/cover/download')
  episodeCoverDownload(@Req() req: StudioRequest, @Res() res: Response, @Param('id') id: string, @Param('episodeId') episodeId: string) {
    return this.serveCover(req, res, id, episodeId, 'cover.png', true);
  }

  @Get(':id/episodes/:episodeId/variants/:lang/cover')
  variantCover(@Req() req: StudioRequest, @Res() res: Response, @Param('id') id: string, @Param('episodeId') episodeId: string, @Param('lang') lang: string) {
    const safeLang = languageOf(lang) as ChannelLanguage;
    return this.serveCover(req, res, id, episodeId, `variants/${safeLang}/cover.png`, false, safeLang);
  }

  @Get(':id/episodes/:episodeId/variants/:lang/cover/download')
  variantCoverDownload(@Req() req: StudioRequest, @Res() res: Response, @Param('id') id: string, @Param('episodeId') episodeId: string, @Param('lang') lang: string) {
    const safeLang = languageOf(lang) as ChannelLanguage;
    return this.serveCover(req, res, id, episodeId, `variants/${safeLang}/cover.png`, true, safeLang);
  }

  private async serveCover(req: StudioRequest, res: Response, id: string, episodeId: string, asset: string, download: boolean, variantLang?: ChannelLanguage) {
    const episode = this.store.renderEpisode(scopeOf(req), id, episodeId);
    const task = variantLang ? episode.variants?.[variantLang]?.export : episode.render?.export;
    if ((await this.taskStatus(task))?.status !== 'succeeded') throw new NotFoundException('封面未生成');
    const upstream = await this.engine.vlogMedia(`agent-run-${episode.id}.json`, asset, AbortSignal.timeout(10_000));
    res.type('image/png').set('Cache-Control', 'private, no-store');
    if (download) res.attachment(variantLang ? `vlog-cover-${variantLang}.png` : 'vlog-cover.png');
    if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), res);
    else res.end();
  }

  @Get(':id/episodes/:episodeId/variants/:lang/video/:part')
  async variantVideo(
    @Req() req: StudioRequest,
    @Res() res: Response,
    @Param('id') id: string,
    @Param('episodeId') episodeId: string,
    @Param('lang') lang: string,
    @Param('part') part: string,
  ) {
    if (part !== 'preview' && part !== 'download') throw new NotFoundException();
    const safeLang = languageOf(lang) as ChannelLanguage;
    const episode = this.store.renderEpisode(scopeOf(req), id, episodeId);
    const task = episode.variants?.[safeLang]?.export;
    if ((await this.taskStatus(task))?.status !== 'succeeded') throw new NotFoundException('派生视频未生成');
    return this.streamVideoAsset(res, episode.id, `variants/${safeLang}/preview.mp4`, req.headers.range, part === 'download' ? `character-vlog-${safeLang}.mp4` : undefined);
  }

  @Get(':id/episodes/:episodeId/video/:part')
  async video(@Req() req: StudioRequest, @Res() res: Response, @Param('id') id: string, @Param('episodeId') episodeId: string,
    @Param('part') part: string) {
    const episode = this.store.renderEpisode(scopeOf(req), id, episodeId);
    const final = part === 'preview' || part === 'download';
    if (!final && !/^[1-8]$/.test(part)) throw new NotFoundException();
    const task = final ? episode.render?.export : episode.render?.shots[Number(part)];
    if ((await this.taskStatus(task))?.status !== 'succeeded') throw new NotFoundException('视频未生成');
    const assetNumber = episode.assetNumbers?.[Number(part) - 1] ?? Number(part);
    const asset = final ? 'preview.mp4' : `clips/${String(assetNumber).padStart(2, '0')}.mp4`;
    return this.streamVideoAsset(res, episode.id, asset, req.headers.range, part === 'download' ? 'character-vlog.mp4' : undefined);
  }

  private async streamVideoAsset(res: Response, episodeId: string, asset: string, range: string | undefined, filename?: string) {
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    const timer = setTimeout(() => abort.abort(), 10_000);
    const upstream = await this.engine.vlogMedia(`agent-run-${episodeId}.json`, asset, abort.signal, range)
      .finally(() => clearTimeout(timer));
    res.status(upstream.status).type('video/mp4');
    res.setHeader('Cache-Control', 'private, no-store');
    for (const name of ['content-length', 'content-range', 'accept-ranges']) {
      const value = upstream.headers.get(name);
      if (value) res.setHeader(name, value);
    }
    if (filename) res.attachment(filename);
    if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), res).catch((error) => { if (!res.destroyed) throw error; });
    else res.end();
  }

  private async taskStatus(task?: RenderTask) {
    if (!task) return null;
    if (task.rejected) return { status: 'failed' };
    if (!task.jobId) return { status: 'submitting' };
    return await this.engine.previewStatus(task.jobId, AbortSignal.timeout(10_000)).catch(() => {
      throw new BadGatewayException('暂时无法读取引擎任务');
    }) ?? { status: 'failed' };
  }

  private async role(owner: string, id: unknown) {
    if (typeof id !== 'string' || !ROLE_ID.test(id)) throw new BadRequestException('请选择资产库角色');
    const character = (await this.engine.characters(owner)).find((item) => item.id === id);
    if (!character) throw new NotFoundException('找不到所选角色');
    return character;
  }
}
