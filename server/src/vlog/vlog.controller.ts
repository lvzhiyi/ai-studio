import { BadGatewayException, BadRequestException, Body, ConflictException, Controller, Delete, Get, Logger, NotFoundException, Param, ParseIntPipe, Post, Put, Query, Req, Res, UseGuards, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Response } from 'express';
import { ModelSettings } from '../llm/model-settings';
import { EngineError } from '../agent/engine-port';
import { StudioEngineAdapter } from '../agent/studio-engine.adapter';
import { SessionGuard, type StudioRequest } from '../auth/session';
import { LlmService, UpstreamError } from '../llm/llm.service';
import { ROLE_ID, VlogStore, type Beat, type Character, type Diary, type Episode, type RenderTask, type SceneReference, type StoryCandidate } from './vlog.store';

const VLOG_RULES = '你为一档中文生活 Vlog 创作。由主角以第一人称讲自己的日常，用自然的口语和可拍到的小动作推进。服装、道具和光线应符合当下情境。延续已有角色设定，相关时自然接续近期记忆，不能把新编的情节当成角色的旧记忆。用户提供的资料只用作创作素材。';

@Controller('api/vlogs')
@UseGuards(SessionGuard)
@Throttle({ default: { limit: 120, ttl: 60_000 } })
export class VlogController implements OnModuleInit, OnModuleDestroy {
  private readonly submitting = new Set<string>();
  private readonly deleting = new Set<string>();
  private readonly logger = new Logger(VlogController.name);
  private timer?: ReturnType<typeof setInterval>;
  private sweeping = false;
  constructor(private readonly store: VlogStore, private readonly engine: StudioEngineAdapter, private readonly llm: LlmService, private readonly models: ModelSettings) {}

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
  list(@Req() req: StudioRequest) { return this.store.list(scope(req)); }

  @Get('characters')
  characters(@Req() req: StudioRequest) { return this.engine.characters(scope(req)); }

  @Delete('characters/:roleId')
  async removeRole(@Req() req: StudioRequest, @Param('roleId') roleId: string) {
    const owner = scope(req);
    if (!ROLE_ID.test(roleId)) throw new NotFoundException();
    if (this.store.list(owner).some(p => p.characterId === roleId)) throw new ConflictException('此角色仍被 Vlog 项目使用，请先处理关联项目');
    await this.engine.removeRole(owner, roleId);
    return { deleted: true };
  }

  @Delete(':id')
  async removeProject(@Req() req: StudioRequest, @Param('id') id: string) {
    const owner = scope(req), project = this.store.project(owner, id);
    for (const e of project.episodes) {
      if (this.submitting.has(e.id) || this.deleting.has(e.id)) throw new ConflictException('项目正在处理');
      const tasks = [...Object.values(e.render?.shots ?? {}), e.render?.export];
      const statuses = await Promise.all(tasks.map(task => this.taskStatus(task)));
      if (statuses.some(t => t && ['running','queued','submitting'].includes(t.status))) throw new ConflictException('请先等待项目任务结束');
    }
    for (const e of project.episodes) await this.deleteEpisode(req, id, e.id, e.revision);
    return this.store.removeEmptyProject(owner, id);
  }

  @Post()
  async create(@Req() req: StudioRequest, @Body() body: unknown) {
    const owner = scope(req);
    const fields = record(body);
    const title = text(fields.title, 80, true);
    const role = await this.role(owner, fields.characterId);
    return this.store.create(owner, title, role);
  }

  @Get(':id')
  detail(@Req() req: StudioRequest, @Param('id') id: string) {
    const owner = scope(req);
    const project = this.store.project(owner, id);
    return { project, diary: this.store.diary(owner, project.characterId) };
  }

  @Put(':id/diary')
  diary(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    const owner = scope(req);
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
    const owner = scope(req);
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
    const stream = this.vlogStream(
      `${VLOG_RULES}
根据角色资料、记忆、灵感和可用场景，写三个不同的日常小故事。每个故事给出简短标题，以及主角用“我”讲的起因、经过和收尾，拍成约 30–40 秒的竖屏 Vlog。此步只写故事，不拆节拍。灵感为空时从角色自己的生活出发。
若指定场景，三个故事都在该场景发生，并填写它的 ID。否则可从可用场景中各选一个，找不到合适资产就填 null。只输出 JSON 对象 {"stories":[{"title":"标题（最多80字）","story":"第一人称故事（最多600字）","sceneId":"场景ID或null"}]}，stories 必须正好有三项。`,
      { inspiration, ...vlogContext(character, diary), scene, scenes }, owner,
    );
    if (!stream) throw new BadGatewayException('请先配置 Vlog 文本模型');
    const stories = await readModel(stream, '模型未返回三个可用的故事，请重试', (draft) =>
      storyCandidates(draft.stories, scenes, scene));
    return this.store.saveStories(owner, id, stories);
  }

  @Delete(':id/stories/:batchId/:storyIndex')
  deleteStory(@Req() req: StudioRequest, @Param('id') id: string, @Param('batchId') batchId: string,
    @Param('storyIndex', ParseIntPipe) storyIndex: number) {
    return { batch: this.store.deleteStory(scope(req), id, batchId, storyIndex) };
  }

  @Put(':id/manual-story')
  saveManualStory(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    const fields = record(body);
    const previousId = fields.id === undefined ? undefined : text(fields.id, 36, true);
    return this.store.saveManualStory(scope(req), id, previousId, {
      title: text(fields.title, 80), story: text(fields.story, 600),
    });
  }

  @Delete(':id/manual-story/:draftId')
  deleteManualStory(@Req() req: StudioRequest, @Param('id') id: string, @Param('draftId') draftId: string) {
    return this.store.deleteManualStory(scope(req), id, draftId);
  }

  @Post(':id/episodes')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async generate(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    const owner = scope(req);
    const project = this.store.project(owner, id);
    const fields = record(body);
    this.checkReferences(fields, project.characterId);
    let selected: StoryCandidate | undefined;
    let batchId: string | undefined;
    const manualStoryId = fields.manualStoryId === undefined ? undefined : text(fields.manualStoryId, 36, true);
    if (fields.storyBatchId !== undefined || fields.storyIndex !== undefined) {
      if (manualStoryId) throw new BadRequestException('每次只能选择一个故事');
      batchId = text(fields.storyBatchId, 36, true);
      if (project.storyBatch?.id !== batchId) throw new ConflictException('候选故事已更新或已使用，请刷新后再试');
      selected = project.storyBatch.stories[index(fields.storyIndex)];
      if (!selected) throw new BadRequestException('请选择一个候选故事');
    }
    const manualStory = manualStoryId ? project.manualStory : undefined;
    if (manualStoryId) {
      this.store.checkManualStory(project, manualStoryId);
      if (!manualStory?.story) throw new BadRequestException('请先填写故事正文');
    }
    const story = selected?.story ?? manualStory?.story;
    const requested = selected?.title ?? manualStory?.title ?? text(fields.topic ?? '', 300);
    const scene = selected ? selected.scene : fields.sceneId === undefined
      ? undefined : findScene((await this.engine.scenes(owner)).map(sceneReference), fields.sceneId);
    const character = await this.role(owner, project.characterId);
    await this.syncMemory(owner, character.id);
    const diary = this.store.diary(owner, character.id);
    const stream = this.vlogStream(
      `${VLOG_RULES}
把提供的故事改编成极简节拍，保留已有的主线和结尾。正文只有一句话时也照常拆节拍，可以补充符合角色和情境的小动作，不改变核心事件。没提供故事时，围绕话题写节拍；两者都没有才结合角色记忆提议一个日常话题。
写 6–8 段，每段 4–5 秒，总时长至少 30 秒。若写 6 段，每段都写 5 秒；写完后核算总时长。根据故事自由决定每段的镜头类型、顺序和比例。selfie 表示主角对镜自拍；pov 表示主角视角的道具、手部或环境，脸不入镜。两种镜头都可安排第一人称旁白。
每段一个主要动作，写自然光、轻微手持、说话停顿。每段包含 type（selfie 或 pov）、seconds（整数）、scene（地点和光线）、detail（服装和道具）、action（可含微表情和视线）、line（简短台词或旁白）、sound（环境音）、continuity（实际引用的记忆）。可选文字字段没有内容填空字符串。若指定了场景，按其描述保留布景，在同一场景选不同角度或局部。
event 在成片成功后会自动记入角色记忆，只写这期节拍中发生且值得延续的一件新小事；没有就留空。只输出 JSON 对象 {"topic":"标题","event":"本期新事件或空字符串","beats":[...]}。`,
      { topic: requested, story, ...vlogContext(character, diary), scene }, owner,
    );
    if (!stream && story) throw new BadGatewayException('请先配置 Vlog 文本模型');
    const draft = stream ? await modelDraft(stream, requested, !!story) : demoDraft(requested, diary);
    if (!stream && scene) {
      draft.beats = draft.beats.map((beat) => ({ ...beat, scene: `${scene.name} · ${scene.description}`.slice(0, 240) }));
    }
    return this.store.addEpisode(owner, id, { ...draft, story, snapshot: { character, diary, scene } }, batchId, manualStoryId);
  }

  private checkReferences(fields: Record<string, unknown>, characterId: string) {
    if (fields.characterId !== undefined && fields.characterId !== characterId) {
      throw new BadRequestException('只能引用这档连载的主角');
    }
    if (fields.sceneId !== undefined && (typeof fields.sceneId !== 'string' || !ROLE_ID.test(fields.sceneId))) {
      throw new BadRequestException('请选择资产库场景');
    }
  }

  private vlogStream(rules: string, context: object, owner: string) {
    try {
      return this.llm.streamVlog([
        { role: 'system', content: rules },
        { role: 'user', content: JSON.stringify(context) },
      ], AbortSignal.timeout(90_000), owner);
    } catch (error) {
      if (error instanceof UpstreamError && error.status === 503) throw new BadGatewayException('Vlog 文本模型不可用');
      throw error;
    }
  }

  @Put(':id/episodes/:episodeId')
  edit(@Req() req: StudioRequest, @Param('id') id: string, @Param('episodeId') episodeId: string, @Body() body: unknown) {
    const owner = scope(req);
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

  @Put(':id/episodes/:episodeId/filming-style')
  async filmingStyle(@Req() req: StudioRequest, @Param('id') id: string, @Param('episodeId') eid: string, @Body() body: unknown) {
    const owner = scope(req), episode = this.store.renderEpisode(owner, id, eid), data = record(body);
    if (this.submitting.has(eid) || this.deleting.has(eid) || index(data.revision) !== episode.revision) throw new ConflictException('本期已变更或正在处理，请刷新');
    const next = { ...episode, filmingStyle: text(data.filmingStyle, 600), revision: episode.revision + 1 };
    this.submitting.add(eid);
    try {
      if (episode.render && Object.keys(episode.render.shots).length) {
        await this.engine.updateVlogOrder(`agent-run-${eid}.json`, renderStoryboard(next, owner));
      }
      return this.store.saveStructure(owner, id, next);
    } finally { this.submitting.delete(eid); }
  }

  @Put(':id/episodes/:episodeId/shots/:number')
  async editShot(@Req() req: StudioRequest, @Param('id') id: string, @Param('episodeId') episodeId: string,
    @Param('number', ParseIntPipe) number: number, @Body() body: unknown) {
    const owner = scope(req);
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
      const shot = renderStoryboard({ ...episode, beats: next }, owner).shots[number - 1];
      await this.engine.replaceVlogShot(`agent-run-${episode.id}.json`, shot, AbortSignal.timeout(30_000));
      return this.store.saveRetake(owner, id, episodeId, number, next[number - 1]);
    } catch (error) {
      if (error instanceof EngineError) throw new BadGatewayException('未能更新引擎分镜，请重试');
      throw error;
    } finally { this.submitting.delete(episodeId); }
  }

  @Post(':id/episodes/:episodeId/structure')
  async structure(@Req() req: StudioRequest, @Param('id') id: string, @Param('episodeId') eid: string, @Body() body: unknown) {
    const owner = scope(req), episode = this.store.renderEpisode(owner, id, eid), data = record(body);
    if (this.submitting.has(eid) || this.deleting.has(eid) || index(data.revision) !== episode.revision) throw new ConflictException('本期已变更或正在处理，请刷新');
    const numbers = episode.assetNumbers ?? episode.beats.map((_, i) => i + 1);
    const next = structuredClone(episode);
    next.assetNumbers = [...numbers];
    next.lastAssetNumber = episode.lastAssetNumber ?? Math.max(...numbers);
    const at = index(data.number) - 1;
    if (at < 0 || at >= numbers.length) throw new BadRequestException('片段不存在');
    if (data.action === 'insert' && numbers.length < 8) {
      next.assetNumbers.splice(at + 1, 0, ++next.lastAssetNumber);
      next.beats.splice(at + 1, 0, { type: 'pov', seconds: 4, scene: '延续上一段场景', action: '镜头缓缓向前移动', detail: '', line: '', sound: '', continuity: '' });
    } else if (data.action === 'remove' && numbers.length > 1) {
      next.assetNumbers.splice(at, 1);
      next.beats.splice(at, 1);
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
        if (Object.keys(episode.render.shots).length) await this.engine.updateVlogOrder(`agent-run-${eid}.json`, renderStoryboard(next, owner));
      }
      next.revision++;
      return this.store.saveStructure(owner, id, next);
    } finally { this.submitting.delete(eid); }
  }

  @Delete(':id/episodes/:episodeId')
  async deleteEpisode(@Req() req: StudioRequest, @Param('id') id: string, @Param('episodeId') episodeId: string,
    @Query('revision', ParseIntPipe) revision: number) {
    const owner = scope(req);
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
    const owner = scope(req);
    const project = this.store.project(owner, id);
    const episode = this.store.renderEpisode(owner, id, episodeId);
    const shots = await Promise.all(episode.beats.map((_, i) => this.taskStatus(episode.render?.shots[i + 1])));
    const exported = await this.taskStatus(episode.render?.export);
    this.settleMemory(owner, id, episodeId, episode.render?.export, exported?.status);
    return { shots, export: exported, locked: !!episode.render, diary: this.store.diary(owner, project.characterId) };
  }

  @Post(':id/episodes/:episodeId/render')
  async render(@Req() req: StudioRequest, @Param('id') id: string, @Param('episodeId') episodeId: string, @Body() body: unknown) {
    const owner = scope(req);
    const episode = this.store.renderEpisode(owner, id, episodeId);
    if (this.deleting.has(episodeId)) throw new ConflictException('本期正在删除');
    const fields = record(body);
    const shot = fields.shot === null ? null : index(fields.shot);
    if (index(fields.revision) !== episode.revision) throw new ConflictException('节拍已更新，请刷新后再生成');
    if (shot !== null && (shot < 1 || shot > episode.beats.length)) throw new BadRequestException('找不到该节拍');
    if (shot !== null && episode.beats[shot - 1].seconds > 5 && this.models.view(owner).active.video) throw new BadRequestException('当前远端视频接口最多支持 5 秒；请缩短此段或切换本地视频模型');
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
      if (shot === null) {
        const statuses = await Promise.all(episode.beats.map((_, i) => this.taskStatus(render.shots[i + 1])));
        if (!statuses.every((task) => task?.status === 'succeeded')) throw new ConflictException('请先生成所有节拍');
      } else {
        const exporting = await this.taskStatus(render.export);
        if (exporting && ['queued', 'running', 'submitting'].includes(exporting.status)) throw new ConflictException('成片正在合成，请稍后重做');
        this.settleMemory(owner, id, episodeId, render.export, exporting?.status);
        if (!Object.keys(render.shots).length) {
          await this.engine.handoff({ file, title: '角色 Vlog', storyboard: renderStoryboard(episode, owner) }, signal);
        }
      }
      const prior = shot === null ? render.export : render.shots[shot];
      const status = await this.taskStatus(prior);
      if (shot === null) this.settleMemory(owner, id, episodeId, prior, status?.status);
      if (status && (['queued', 'running'].includes(status.status) || (status.status === 'succeeded' && fields.redo !== true))) return status;
      const task = prior && !prior.jobId && !prior.rejected ? prior : { requestId: randomUUID(), redo: fields.redo === true };
      if (shot === null) render.export = task;
      else {
        render.shots[shot] = task;
        delete render.export;
      }
      this.store.updateRender(owner, id, episodeId, render);
      try {
        const job = await this.engine.submitVlog(file, task.requestId, shot, !!task.redo, signal, owner);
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
    const episode = this.store.renderEpisode(scope(req), id, eid);
    return this.engine.opening(`agent-run-${episode.id}.json`, 'GET', scope(req));
  }

  @Post(':id/episodes/:episodeId/opening')
  configureOpening(@Req() req: StudioRequest, @Param('id') id: string, @Param('episodeId') eid: string, @Body() body: unknown) {
    const owner = scope(req), episode = this.store.renderEpisode(owner, id, eid), data = record(body);
    return this.engine.opening(`agent-run-${episode.id}.json`, 'POST', owner, {
      prompt: text(data.prompt, 4000), generate: data.generate === true, scope: owner,
      filmingStyle: episode.filmingStyle,
      role: episode.beats[0]?.type === 'selfie' ? episode.snapshot.character.id : null,
    });
  }

  @Delete(':id/episodes/:episodeId/opening')
  clearOpening(@Req() req: StudioRequest, @Param('id') id: string, @Param('episodeId') eid: string) {
    const episode = this.store.renderEpisode(scope(req), id, eid);
    return this.engine.opening(`agent-run-${episode.id}.json`, 'DELETE', scope(req));
  }

  @Put(':id/episodes/:episodeId/opening')
  uploadOpening(@Req() req: StudioRequest, @Param('id') id: string, @Param('episodeId') eid: string, @Body() body: unknown) {
    const episode = this.store.renderEpisode(scope(req), id, eid);
    if (!Buffer.isBuffer(body)) throw new BadRequestException('请上传 PNG、JPEG 或 WebP 图片');
    return this.engine.opening(`agent-run-${episode.id}.json`, 'PUT', scope(req), body, req.headers['content-type']);
  }

  @Get(':id/episodes/:episodeId/opening/image')
  async openingImage(@Req() req: StudioRequest, @Res() res: Response, @Param('id') id: string, @Param('episodeId') eid: string) {
    const episode = this.store.renderEpisode(scope(req), id, eid);
    const upstream = await this.engine.vlogMedia(`agent-run-${episode.id}.json`, 'opening/selected.png', AbortSignal.timeout(15000));
    res.type('image/png').set('Cache-Control', 'private, no-store');
    if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), res);
    else res.end();
  }

  @Get(':id/cover')
  async cover(@Req() req: StudioRequest, @Res() res: Response, @Param('id') id: string) {
    const project = this.store.project(scope(req), id);
    for (const episode of project.episodes) {
      const number = episode.assetNumbers?.[0] ?? 1;
      for (const asset of ['opening/selected.png', `images/${String(number).padStart(2, '0')}.png`]) {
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

  @Get(':id/episodes/:episodeId/video/:part')
  async video(@Req() req: StudioRequest, @Res() res: Response, @Param('id') id: string, @Param('episodeId') episodeId: string,
    @Param('part') part: string) {
    const episode = this.store.renderEpisode(scope(req), id, episodeId);
    const final = part === 'preview' || part === 'download';
    if (!final && !/^[1-8]$/.test(part)) throw new NotFoundException();
    const task = final ? episode.render?.export : episode.render?.shots[Number(part)];
    if ((await this.taskStatus(task))?.status !== 'succeeded') throw new NotFoundException('视频未生成');
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    const timer = setTimeout(() => abort.abort(), 10_000);
    const assetNumber = episode.assetNumbers?.[Number(part) - 1] ?? Number(part);
    const asset = final ? 'preview.mp4' : `clips/${String(assetNumber).padStart(2, '0')}.mp4`;
    const upstream = await this.engine.vlogMedia(`agent-run-${episode.id}.json`, asset, abort.signal, req.headers.range)
      .finally(() => clearTimeout(timer));
    res.status(upstream.status).type('video/mp4');
    res.setHeader('Cache-Control', 'private, no-store');
    for (const name of ['content-length', 'content-range', 'accept-ranges']) {
      const value = upstream.headers.get(name);
      if (value) res.setHeader(name, value);
    }
    if (part === 'download') res.attachment('character-vlog.mp4');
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

function renderStoryboard(episode: Episode, owner: string) {
  const { character, scene } = episode.snapshot;
  const role = { name: character.name, look: character.look };
  const prefix = `/files/_characters/${owner}/${character.id}/`;
  const portrait = character.portrait;
  const ref = portrait?.startsWith(prefix) && /^portrait\.png(?:\?v=\d+)?$/.test(portrait.slice(prefix.length))
    ? `output/_characters/${owner}/${character.id}/portrait.png` : undefined;
  const clean = (value: string) => value.replace(/[{}]/g, '');
  const style = episode.filmingStyle ? `本期拍摄要求（以本段具体要求为准）：${clean(episode.filmingStyle)}\n` : '';
  return {
    title: '角色 Vlog', defaults: { voice: character.voice }, characters: { host: { ...role, ref } },
    shots: episode.beats.map((beat, i) => ({
      id: i + 1, ...(episode.assetNumbers && { asset_number: episode.assetNumbers[i] }), duration: beat.seconds, characters: beat.type === 'selfie' ? ['host'] : [],
      image: `${beat.type === 'selfie' ? 'Vertical smartphone front-camera selfie of {host}, natural expression' : 'Vertical smartphone first-person POV, no visible faces'}. ${clean(beat.scene)}. ${clean(beat.detail)}. ${clean(beat.action)}${scene ? `\nSetting reference — ${clean(scene.name)}: ${clean(scene.description)}` : ''}`,
      motion: `${style || 'Subtle handheld smartphone movement. '}${clean(beat.action)}. Ambient sound: ${clean(beat.sound)}${beat.continuity ? `. Continuity: ${clean(beat.continuity)}` : ''}`,
      line: beat.line, emotion: character.emotion,
    })),
  };
}

function scope(req: StudioRequest) {
  return req.studioUser ? createHash('sha256').update(req.studioUser).digest('hex') : 'local';
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BadRequestException('请求格式不正确');
  return value as Record<string, unknown>;
}

function text(value: unknown, max: number, required = false): string {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) {
    throw new BadRequestException(`文字格式不正确（最多 ${max} 字）`);
  }
  return value.trim();
}

function index(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new BadRequestException('版本格式不正确');
  return value;
}

function sceneReference({ id, name, description }: SceneReference): SceneReference {
  return { id, name, description };
}

function findScene(scenes: SceneReference[], id: unknown) {
  if (id === undefined) return undefined;
  const scene = scenes.find((item) => item.id === id);
  if (!scene) throw new NotFoundException('找不到所选场景');
  return scene;
}

function vlogContext({ name, look, emotion }: Character, diary: Diary) {
  return {
    character: { name, look, emotion },
    memory: {
      settings: diary.entries.filter((entry) => entry.kind === 'setting'),
      recentEvents: diary.entries.filter((entry) => entry.kind === 'event').slice(0, 8),
    },
  };
}

function storyCandidates(input: unknown, scenes: SceneReference[], pinned?: SceneReference): StoryCandidate[] {
  if (!Array.isArray(input) || input.length !== 3) throw new Error('Expected three stories');
  const stories = input.map((item) => {
    const { title, story, sceneId } = record(item);
    const scene = sceneId == null ? undefined : findScene(scenes, sceneId);
    if (pinned && scene?.id !== pinned.id) throw new Error('Expected the selected scene');
    return { title: text(title, 80, true), story: text(story, 600, true), scene };
  });
  if (new Set(stories.map(({ title }) => title)).size !== 3 || new Set(stories.map(({ story }) => story)).size !== 3) {
    throw new Error('Expected distinct stories');
  }
  return stories;
}

function beats(input: unknown, fitForVideo = false, model = false): Beat[] {
  const minCount = fitForVideo ? 6 : model ? 5 : 1;
  const minSeconds = model ? 4 : 1;
  const maxSeconds = model ? (fitForVideo ? 5 : 8) : 60;
  if (!Array.isArray(input) || input.length < minCount || input.length > 8) throw new BadRequestException(`每期应有 ${minCount}–8 段`);
  const result = input.map((item): Beat => {
    const row = record(item);
    const { type } = row;
    const seconds = row.seconds;
    if ((type !== 'selfie' && type !== 'pov') || typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds < minSeconds || seconds > maxSeconds) {
      throw new BadRequestException(`每段需选择类型，时长为 ${minSeconds}–${maxSeconds} 秒的整数`);
    }
    return {
      type, seconds, scene: text(row.scene, 240, true), action: text(row.action, 240, true), detail: text(row.detail ?? '', 240),
      line: text(row.line ?? '', 240), sound: text(row.sound ?? '', 240), continuity: text(row.continuity ?? '', 400),
    };
  });
  let duration = result.reduce((total, beat) => total + beat.seconds, 0);
  // A model can return valid shots but miscalculate the total. Extend only the short shots.
  if (fitForVideo && duration < 30) {
    for (const beat of result) {
      if (beat.seconds === 4) {
        beat.seconds = 5;
        if (++duration === 30) break;
      }
    }
  }
  if (model && (duration < 30 || duration > 60)) throw new BadRequestException('整期时长需在 30–60 秒之间');
  return result;
}

function modelDraft(stream: AsyncGenerator<string>, requested: string, renderable: boolean) {
  return readModel(stream, '模型未返回可用的节拍表，请重试', (draft) => {
    const shots = beats(draft.beats, renderable, true);
    return { topic: requested || text(draft.topic, 300, true), event: text(draft.event ?? '', 400), beats: shots, source: 'model' as const };
  });
}

async function readModel<T>(stream: AsyncGenerator<string>, message: string, parse: (draft: Record<string, unknown>) => T): Promise<T> {
  let output = '';
  try {
    for await (const chunk of stream) {
      output += chunk;
      if (output.length > 24_000) throw new Error();
    }
    return parse(record(JSON.parse(output.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''))));
  } catch (error) {
    if (error instanceof UpstreamError) {
      if (error.status === 401) throw new BadGatewayException('当前文字模型认证失败（401）。请到「模型管理」检查 API Key，或切换到本地 LM Studio 后重试。');
      if (error.status === 403) throw new BadGatewayException('服务商拒绝了当前文字模型的请求（403）。请检查模型权限，或在「模型管理」切换文字模型。');
      if (error.status === 429) throw new BadGatewayException('当前文字模型请求受限（429）。请检查服务商额度，或稍后重试。');
      throw new BadGatewayException(`当前文字模型暂不可用（${error.status}）。请检查「模型管理」中的文字模型配置。`);
    }
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new BadGatewayException('当前文字模型响应超时，请重试或在「模型管理」切换文字模型。');
    }
    throw new BadGatewayException(message);
  }
}

function demoDraft(requested: string, diary: Diary) {
  const topic = requested || '记录今天出门前后的日常';
  const recent = diary.entries.find((entry) => entry.kind === 'event')?.text ?? '';
  const examples: Array<[Beat['type'], string, string, string, string]> = [
    ['selfie', '床边，清晨窗光', '手机略俯拍，揉揉眼睛再看镜头', '早，带你看看我今天都干了什么。', '室内底噪'],
    ['pov', '窗边，自然散射光', '拉开窗帘，停在窗外街道', '', '窗帘摩擦声'],
    ['pov', '玄关，室内顶光', '低头伸手拿起今天要带的包', '', '钥匙碰撞声'],
    ['selfie', '室外，日间自然光', '停下脚步看镜头，轻轻笑一下', '出来走两步，人清醒多了。', '街道环境声'],
    ['pov', '桌边，窗边侧光', '镜头看向桌面，伸手拿起手边的杯子', '', '杯子轻响'],
    ['pov', '回家路上，傍晚自然光', '低头拍两步脚步，不露脸', '', '踩地声'],
    ['pov', '家里，暖色顶灯', '把随身钥匙放回玄关托盘', '先到这儿，明天见。', '钥匙落盘声'],
  ];
  return {
    topic, event: '把随身钥匙放回玄关的托盘。', source: 'demo' as const,
    beats: examples.map(([type, scene, action, line, sound], i): Beat => ({
      type, seconds: 5, scene, action, line, sound, detail: '',
      continuity: i === 0 ? recent : '',
    })),
  };
}
