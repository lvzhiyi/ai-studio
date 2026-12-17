import { BadGatewayException, BadRequestException, Body, ConflictException, Controller, Delete, Get, NotFoundException, Param, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { managedMode, SessionGuard, type StudioRequest } from '../auth/session';
import { RunStore } from './run-store';
import { StudioEngineAdapter } from './studio-engine.adapter';

const FILE = /^agent-run-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.json$/;
const MEDIA = /^(preview\.mp4|subtitles\.srt|images\/(?:_candidates\/)?[a-zA-Z0-9_-]+\.png|audio\/[a-zA-Z0-9_-]+\.wav|clips\/[a-zA-Z0-9_-]+\.mp4|cast\/[a-zA-Z0-9_-]+\.png)$/;
const JOB_ID = /^\d{4}-\d{6}-[0-9a-f]{4,32}$/;
const REPORT_ID = /^[a-zA-Z0-9_-]{1,80}$/;
const PORTRAIT_VIEWS = ['full', 'side', 'close', 'slight-left', 'three-quarter-left', 'three-quarter-right',
  'profile-right', 'full-side-left', 'full-side-right', 'full-back'];
const CHARACTER_MEDIA = new Set(['portrait.png', 'sample.wav', ...PORTRAIT_VIEWS.map((view) => `portrait-${view}.png`)]);
const VOICE_AUDIO_TYPES = new Set([
  'audio/wav', 'audio/x-wav', 'audio/mpeg', 'audio/mp3', 'audio/mp4',
  'audio/x-m4a', 'audio/m4a', 'audio/flac', 'audio/ogg', 'audio/webm',
]);

function portraitQuery(view: unknown) {
  if (view === undefined) return '';
  if (typeof view !== 'string' || (view !== 'half' && view !== 'missing' && !PORTRAIT_VIEWS.includes(view))) {
    throw new BadRequestException('无效的定妆照角度');
  }
  return `?view=${view}`;
}

interface EngineJob {
  id: string;
  project: string | null;
  status: string;
}

@Controller()
@UseGuards(SessionGuard)
@Throttle({ default: { limit: 120, ttl: 60_000 } })
export class WorkspaceController {
  constructor(private readonly store: RunStore, private readonly config: ConfigService, private readonly adapter: StudioEngineAdapter) {}

  @Post('api/local-model-jobs')
  async submitLocal(@Body() body: { kind?: unknown; options?: { only?: unknown; i2v?: unknown; with_vision?: unknown } }) {
    if (managedMode()) throw new NotFoundException();
    const kinds: Array<'text' | 'image' | 'video'> = [];
    const only = body?.options?.only;
    if (['image', 'cast', 'qa', 'calibrate'].includes(String(body?.kind)) || (body?.kind === 'run' && (!only || only === 'images'))) kinds.push('image');
    if (body?.kind === 'i2v' || body?.kind === 'video' || (body?.kind === 'run' && (only === 'i2v' || (!only && body.options?.i2v)))) kinds.push('video');
    if (
      ['plan', 'qa', 'calibrate'].includes(String(body?.kind))
      || (body?.kind === 'qa-check' && Boolean(body?.options?.with_vision))
      || (body?.kind === 'run' && (!only || only === 'images'))
    ) kinds.push('text');
    const isLabJob = ['video', 'tts', 'qa-check'].includes(String(body?.kind));
    if ((body?.kind === 'image' && body.options && 'reference' in body.options) || isLabJob) {
      const response = await this.engine('/api/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.adapter.mediaHeaders('local', ...kinds) },
        body: JSON.stringify(body),
      }, isLabJob ? 'ref' : true);
      return response.json();
    }
    return this.json('/api/jobs', 'POST', body, this.adapter.mediaHeaders('local', ...kinds));
  }

  @Post('api/local-model-jobs/:file/redo')
  redoLocal(@Param('file') file: string, @Body() body: unknown) {
    if (managedMode()) throw new NotFoundException();
    return this.json(`/api/projects/${encodeURIComponent(file)}/redo`, 'POST', body, this.adapter.mediaHeaders('local', 'image', 'video', 'text'));
  }

  @Post('api/local-model-jobs/characters/:id/:action')
  localPortrait(@Req() req: StudioRequest, @Param('id') id: string, @Param('action') action: string, @Query('view') view?: string) {
    if (managedMode()) throw new NotFoundException();
    if (action === 'portrait-reference') return this.referencePortrait(req, id, view);
    if (action === 'portrait') return this.generateCharacter(req, id, action, req.body, view);
    throw new NotFoundException();
  }

  @Post('api/local-model-jobs/scenes/:id')
  localScene(@Req() req: StudioRequest, @Param('id') id: string) {
    if (managedMode()) throw new NotFoundException();
    return this.generateSceneImage(req, id);
  }

  @Get('api/storyboards')
  async list(@Req() req: StudioRequest) {
    const owned = new Set(this.store.projects(this.user(req)).map((run) => run.file));
    if (!owned.size) return [];
    const query = new URLSearchParams();
    for (const file of owned) query.append('file', file);
    const rows = await this.json<Array<{ file: string }>>(`/api/storyboards?${query}`);
    return rows.filter((row) => owned.has(row.file));
  }

  @Get('api/storyboards/:file')
  storyboard(@Req() req: StudioRequest, @Param('file') file: string) {
    this.projectRun(req, file);
    return this.json(`/api/storyboards/${file}`);
  }

  @Put('api/storyboards/:file')
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  save(@Req() req: StudioRequest, @Param('file') file: string, @Body() body: { data?: unknown }) {
    const run = this.projectRun(req, file);
    return this.store.edit(run.id, () => this.json(`/api/storyboards/${file}?library=${this.scope(req)}`, 'PUT', { data: editableStoryboard(body?.data) }));
  }

  @Put('runs/:id/storyboard')
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  saveRunStoryboard(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: { data?: unknown }) {
    return this.save(req, `agent-run-${id}.json`, body);
  }

  @Get('api/projects/:file')
  async project(@Req() req: StudioRequest, @Param('file') file: string) {
    const run = this.projectRun(req, file);
    const project = await this.json<Record<string, unknown>>(`/api/projects/${file}`);
    return { ...project, storyboard_locked: !!run.preview && ['submitting', 'queued', 'running'].includes(run.preview.status) };
  }

  @Post('api/projects/:file/redo')
  redoProject(@Req() req: StudioRequest, @Param('file') file: string, @Body() body: { kind?: unknown; shot?: unknown }) {
    this.projectRun(req, file);
    return this.json(`/api/projects/${file}/redo`, 'POST', body,
      this.adapter.mediaHeaders(this.scope(req), 'image', 'video', 'text'));
  }

  @Get('api/characters/local')
  characters(@Req() req: StudioRequest) {
    return this.json(`/api/characters/${this.scope(req)}`);
  }

  @Post('api/characters/local')
  createCharacter(@Req() req: StudioRequest, @Body() body: unknown) {
    return this.json(`/api/characters/${this.scope(req)}`, 'POST', body);
  }

  @Put('api/characters/local/:id')
  saveCharacter(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    return this.json(this.characterPath(req, id), 'PUT', body);
  }

  @Post('api/characters/local/:id/portrait-reference')
  @Throttle({ default: { limit: 8, ttl: 60_000 } })
  async referencePortrait(@Req() req: StudioRequest, @Param('id') id: string, @Query('view') view?: string) {
    const contentType = (req.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
    const targetPath = `${this.characterPath(req, id)}/portrait-reference${portraitQuery(view)}`;
    if (contentType === 'application/json') {
      const body = req.body as Record<string, unknown> | undefined;
      const refId = body && typeof body === 'object' && !Array.isArray(body) && typeof body.refId === 'string'
        ? body.refId.trim()
        : '';
      if (!refId || refId.length > 200) throw new BadRequestException('请选择有效的人物参考图');
      const response = await this.engine(targetPath, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.adapter.mediaHeaders(this.scope(req), 'image') },
        body: JSON.stringify({ refId }),
      }, 'ref');
      return response.json();
    }
    return this.uploadImage(req, targetPath, 'POST');
  }

  @Get('api/character-refs')
  characterRefs(
    @Req() req: StudioRequest,
    @Query('category') category?: string,
    @Query('q') q?: string,
    @Query('offset') offset?: string,
    @Query('limit') limit?: string,
  ) {
    this.scope(req);
    const search = new URLSearchParams();
    if (category) search.set('category', category);
    if (q) search.set('q', q);
    if (offset !== undefined && /^\d+$/.test(offset)) search.set('offset', offset);
    if (limit !== undefined && /^\d+$/.test(limit)) search.set('limit', limit);
    const qs = search.toString();
    return this.json(`/api/character-refs${qs ? `?${qs}` : ''}`);
  }

  @Get('api/character-refs/image')
  @Throttle({ default: { limit: 600, ttl: 60_000 } })
  async characterRefImage(
    @Req() req: StudioRequest,
    @Res() res: Response,
    @Query('id') rawId?: string,
    @Query('thumb') thumb?: string,
  ) {
    this.scope(req);
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id || id.length > 200) throw new BadRequestException('缺少有效的人物参考图 ID');
    const search = new URLSearchParams({ id });
    if (thumb === '1' || thumb === 'true') search.set('thumb', '1');
    const abort = new AbortController();
    const onClose = () => abort.abort();
    res.once('close', onClose);
    const timeout = setTimeout(onClose, 15_000);
    try {
      const upstream = await this.engine(`/api/character-refs/image?${search.toString()}`, {
        method: 'GET',
        signal: abort.signal,
      });
      clearTimeout(timeout);
      res.status(upstream.status);
      res.setHeader('Content-Type', upstream.headers.get('content-type') || 'image/jpeg');
      res.setHeader('Cache-Control', 'private, max-age=86400');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      const len = upstream.headers.get('content-length');
      if (len) res.setHeader('Content-Length', len);
      if (!upstream.body) res.end();
      else await pipeline(Readable.fromWeb(upstream.body), res, { signal: abort.signal });
    } catch (error) {
      if (!res.destroyed && !res.headersSent) throw error;
    } finally {
      clearTimeout(timeout);
      res.off('close', onClose);
    }
  }

  @Put('api/characters/local/:id/portrait-upload')
  @Throttle({ default: { limit: 12, ttl: 60_000 } })
  uploadPortrait(@Req() req: StudioRequest, @Param('id') id: string, @Query('view') view?: string) {
    return this.uploadImage(req, `${this.characterPath(req, id)}/portrait-upload${portraitQuery(view)}`, 'PUT');
  }

  @Delete('api/characters/local/:id/portraits/:view')
  deletePortrait(@Req() req: StudioRequest, @Param('id') id: string, @Param('view') view: string) {
    if (view !== 'half' && !PORTRAIT_VIEWS.includes(view)) throw new BadRequestException('无效的定妆照角度');
    return this.json(`${this.characterPath(req, id)}/portraits/${view}`, 'DELETE');
  }

  @Put('api/assets/local/scenes/:id/image')
  @Throttle({ default: { limit: 8, ttl: 60_000 } })
  uploadScene(@Req() req: StudioRequest, @Param('id') id: string) {
    return this.uploadImage(req, `${this.assetPath(req, 'scenes', id)}/image`, 'PUT');
  }

  private async uploadImage(req: StudioRequest, path: string, method: 'POST' | 'PUT') {
    const body: unknown = req.body;
    const type = req.get('content-type') ?? '';
    if (!Buffer.isBuffer(body) || !body.length || !['image/png', 'image/jpeg', 'image/webp'].includes(type)) {
      throw new BadRequestException('请上传不超过 5 MB 的 PNG、JPEG 或 WebP 图片');
    }
    const response = await this.engine(path, {
      method, headers: { 'Content-Type': type, ...(method === 'POST' ? this.adapter.mediaHeaders(this.scope(req), 'image') : {}) }, body: new Uint8Array(body),
    }, true);
    return response.json();
  }

  @Post('api/characters/local/:id/:action')
  generateCharacter(@Req() req: StudioRequest, @Param('id') id: string, @Param('action') action: string, @Body() body: unknown, @Query('view') view?: string) {
    if (action !== 'portrait' && action !== 'sample') throw new NotFoundException();
    return this.json(`${this.characterPath(req, id)}/${action}${portraitQuery(view)}`, 'POST', body,
      action === 'portrait' ? this.adapter.mediaHeaders(this.scope(req), 'image') : {});
  }

  @Get('api/characters/local/:id/jobs/:job')
  characterJob(@Req() req: StudioRequest, @Param('id') id: string, @Param('job') job: string) {
    if (!JOB_ID.test(job)) throw new NotFoundException();
    return this.json(`${this.characterPath(req, id)}/jobs/${job}`);
  }

  @Get('files/_characters/:scope/:id/:asset')
  characterMedia(@Req() req: StudioRequest, @Res() res: Response, @Param('scope') scope: string,
    @Param('id') id: string, @Param('asset') asset: string) {
    this.characterPath(req, id);
    if (scope !== this.scope(req) || (!CHARACTER_MEDIA.has(asset) && !/^portrait-[a-f0-9]{64}\.png$/.test(asset))) {
      throw new NotFoundException();
    }
    return this.stream(req, res, `/files/_characters/${scope}/${id}/${asset}`, asset.endsWith('.wav') ? 'audio/wav' : 'image/png');
  }

  private characterPath(req: StudioRequest, id: string) {
    if (!/^[a-f0-9]{32}$/.test(id)) throw new NotFoundException();
    return `/api/characters/${this.scope(req)}/${id}`;
  }

  private scope(req: StudioRequest) { return managedMode() ? createHash('sha256').update(this.user(req)).digest('hex') : 'local'; }

  @Get('api/assets/local/:kind')
  assets(@Req() req: StudioRequest, @Param('kind') kind: string) {
    return this.json(this.assetPath(req, kind));
  }

  @Post('api/assets/local/:kind')
  createAsset(@Req() req: StudioRequest, @Param('kind') kind: string, @Body() body: unknown) {
    return this.json(this.assetPath(req, kind), 'POST', body);
  }

  @Put('api/assets/local/:kind/:id')
  saveAsset(@Req() req: StudioRequest, @Param('kind') kind: string, @Param('id') id: string, @Body() body: unknown) {
    return this.json(this.assetPath(req, kind, id), 'PUT', body);
  }

  @Delete('api/assets/local/:kind/:id')
  removeAsset(@Req() req: StudioRequest, @Param('kind') kind: string, @Param('id') id: string) {
    return this.json(this.assetPath(req, kind, id), 'DELETE');
  }

  @Post('api/assets/local/voices/:id/sample')
  voiceSample(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    return this.json(`${this.assetPath(req, 'voices', id)}/sample`, 'POST', body);
  }

  @Post('api/assets/local/voices/:id/design')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  voiceDesign(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    return this.json(`${this.assetPath(req, 'voices', id)}/design`, 'POST', body);
  }

  @Put('api/assets/local/voices/:id/reference')
  @Throttle({ default: { limit: 8, ttl: 60_000 } })
  async uploadVoiceReference(@Req() req: StudioRequest, @Param('id') id: string) {
    const body: unknown = req.body;
    const type = (req.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
    if (!Buffer.isBuffer(body) || !body.length || body.length > 10 * 1024 * 1024 || !VOICE_AUDIO_TYPES.has(type)) {
      throw new BadRequestException('请上传不超过 10 MB 的 WAV、MP3、M4A、FLAC 或 OGG 音频');
    }
    const response = await this.engine(`${this.assetPath(req, 'voices', id)}/reference`, {
      method: 'PUT',
      headers: { 'Content-Type': type },
      body: new Uint8Array(body),
    }, 'audio');
    return response.json();
  }

  @Post('api/assets/local/scenes/:id/image/generate')
  generateSceneImage(@Req() req: StudioRequest, @Param('id') id: string) {
    return this.json(`${this.assetPath(req, 'scenes', id)}/image/generate`, 'POST', undefined, this.adapter.mediaHeaders(this.scope(req), 'image'));
  }

  @Get('api/assets/local/scenes/:id/jobs/:job')
  sceneJob(@Req() req: StudioRequest, @Param('id') id: string, @Param('job') job: string) {
    if (!JOB_ID.test(job)) throw new NotFoundException();
    return this.json(`${this.assetPath(req, 'scenes', id)}/jobs/${job}`);
  }

  @Get('api/assets/local/voices/:id/jobs/:job')
  voiceJob(@Req() req: StudioRequest, @Param('id') id: string, @Param('job') job: string) {
    if (!JOB_ID.test(job)) throw new NotFoundException();
    return this.json(`${this.assetPath(req, 'voices', id)}/jobs/${job}`);
  }

  @Get('files/_assets/:scope/voices/:id/sample.wav')
  voiceMedia(@Req() req: StudioRequest, @Res() res: Response, @Param('scope') scope: string, @Param('id') id: string) {
    if (scope !== this.scope(req) || !/^[a-f0-9]{32}$/.test(id)) throw new NotFoundException();
    return this.stream(req, res, `/files/_assets/${scope}/voices/${id}/sample.wav`, 'audio/wav');
  }

  @Get('files/_assets/:scope/voices/:id/ref.wav')
  voiceRefMedia(@Req() req: StudioRequest, @Res() res: Response, @Param('scope') scope: string, @Param('id') id: string) {
    if (scope !== this.scope(req) || !/^[a-f0-9]{32}$/.test(id)) throw new NotFoundException();
    return this.stream(req, res, `/files/_assets/${scope}/voices/${id}/ref.wav`, 'audio/wav');
  }

  @Get('files/_assets/:scope/scenes/:id/image.png')
  sceneMedia(@Req() req: StudioRequest, @Res() res: Response, @Param('scope') scope: string, @Param('id') id: string) {
    this.assetPath(req, 'scenes', id);
    if (scope !== this.scope(req)) throw new NotFoundException();
    return this.stream(req, res, `/files/_assets/${scope}/scenes/${id}/image.png`, 'image/png');
  }

  private assetPath(req: StudioRequest, kind: string, id?: string) {
    if ((kind !== 'scenes' && kind !== 'voices') || (id !== undefined && !/^[a-f0-9]{32}$/.test(id))) throw new NotFoundException();
    return `/api/assets/${this.scope(req)}/${kind}${id ? `/${id}` : ''}`;
  }

  @Get('api/projects/:file/runs/:run')
  async report(@Req() req: StudioRequest, @Param('file') file: string, @Param('run') run: string,
    @Res() res: Response) {
    this.projectRun(req, file);
    if (!REPORT_ID.test(run)) throw new NotFoundException();
    const upstream = await this.engine(`/api/projects/${file}/runs/${run}`);
    res.type('text/plain').send(await upstream.text());
  }

  @Get('api/projects/:file/subtitles.vtt')
  subtitles(@Req() req: StudioRequest, @Param('file') file: string, @Res() res: Response) {
    this.projectRun(req, file);
    return this.stream(req, res, `/api/projects/${file}/subtitles.vtt`, 'text/vtt; charset=utf-8');
  }

  @Get('api/jobs')
  async jobs(@Req() req: StudioRequest, @Query('limit') rawLimit?: string) {
    const owned = new Set(this.store.projects(this.user(req)).map((run) => run.file));
    if (!owned.size) return [];
    const query = new URLSearchParams();
    for (const file of owned) query.append('project', file);
    if (rawLimit && /^\d+$/.test(rawLimit)) {
      const limit = Math.min(500, Math.max(1, Number(rawLimit)));
      query.set('limit', String(limit));
    }
    const jobs = await this.json<EngineJob[]>(`/api/jobs?${query}`);
    return jobs.filter((job) => job.project && owned.has(job.project));
  }

  @Get('api/jobs/:id')
  async job(@Req() req: StudioRequest, @Param('id') id: string) {
    await this.ownedJob(req, id);
    return this.json(`/api/jobs/${id}`);
  }

  @Post('api/jobs/:id/cancel')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async cancel(@Req() req: StudioRequest, @Param('id') id: string) {
    await this.ownedJob(req, id);
    return this.json(`/api/jobs/${id}/cancel`, 'POST');
  }

  @Get('files/agent/:project/*asset')
  media(@Req() req: StudioRequest, @Param('project') project: string, @Param('asset') asset: string | string[],
    @Query('download') download: string | undefined, @Res() res: Response) {
    this.projectRun(req, `${project}.json`);
    const path = Array.isArray(asset) ? asset.join('/') : asset;
    if (!MEDIA.test(path)) throw new NotFoundException();
    const type = path.endsWith('.mp4') ? 'video/mp4' : path.endsWith('.png') ? 'image/png'
      : path.endsWith('.wav') ? 'audio/wav' : 'text/plain; charset=utf-8';
    return this.stream(req, res, `/files/agent/${project}/${path}`, type,
      download === '1' ? path.split('/').at(-1) : undefined);
  }

  private user(req: StudioRequest): string {
    if (!req.studioUser) throw new NotFoundException();
    return req.studioUser;
  }

  private projectRun(req: StudioRequest, file: string) {
    const id = FILE.exec(file)?.[1];
    const run = id ? this.store.owned(id, req.studioUser) : undefined;
    if (!run || run.file !== file || run.status !== 'succeeded') throw new NotFoundException();
    return run;
  }

  private async ownedJob(req: StudioRequest, id: string) {
    this.user(req);
    if (!JOB_ID.test(id)) throw new NotFoundException();
    const job = await this.json<EngineJob>(`/api/jobs/${id}?lines=0`);
    if (job.id !== id || !job.project) throw new NotFoundException();
    this.projectRun(req, job.project);
  }

  private async json<T>(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const response = await this.engine(path, {
      method, headers: { ...headers, ...(body !== undefined && { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return response.json() as Promise<T>;
  }

  private async engine(path: string, init?: RequestInit, uploadKind: false | true | 'audio' | 'ref' = false): Promise<globalThis.Response> {
    const base = this.config.get('ENGINE_BASE_URL', 'http://127.0.0.1:8780').replace(/\/+$/, '');
    let response: globalThis.Response;
    try {
      response = await fetch(`${base}${path}`, { ...init, redirect: 'error', signal: init?.signal ?? AbortSignal.timeout(10_000) });
    } catch {
      throw new BadGatewayException('执行引擎暂不可用');
    }
    if (response.ok) return response;
    if (uploadKind === true && response.status === 400) {
      await response.body?.cancel();
      throw new BadRequestException('无法读取参考图，请上传最长边不超过 4096 像素的静态 PNG、JPEG 或 WebP 图片');
    }
    if (uploadKind === 'ref' && (response.status === 400 || response.status === 422)) {
      const payload = await response.json().catch(() => null) as { error?: unknown } | null;
      throw new BadRequestException(typeof payload?.error === 'string' && payload.error ? payload.error : '人物参考图无效或出图服务未启用参考图工作流');
    }
    if (uploadKind === 'audio' && response.status === 400) {
      const payload = await response.json().catch(() => null) as { error?: unknown } | null;
      throw new BadRequestException(typeof payload?.error === 'string' && payload.error ? payload.error : '无法读取该音频，请上传 1–30 秒的 WAV、MP3、M4A、FLAC 或 OGG 音频');
    }
    if (uploadKind === 'audio' && response.status === 413) {
      await response.body?.cancel();
      throw new BadRequestException('参考音频不能超过 10 MB');
    }
    if (uploadKind === true && response.status === 422) {
      await response.body?.cancel();
      throw new BadRequestException('出图服务未启用参考图工作流');
    }
    await response.body?.cancel();
    if (response.status === 404) throw new NotFoundException();
    if (response.status === 409) throw new ConflictException('请等待相关任务结束后再操作');
    if (response.status === 416) return response;
    if (response.status === 400) throw new BadRequestException('引擎拒绝了该请求，请检查分镜格式');
    throw new BadGatewayException('执行引擎暂不可用');
  }

  private async stream(req: StudioRequest, res: Response, path: string, type: string, download?: string) {
    const abort = new AbortController();
    const onClose = () => abort.abort();
    res.once('close', onClose);
    const timeout = setTimeout(onClose, 10_000);
    try {
      const upstream = await this.engine(path, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET', signal: abort.signal,
        headers: req.headers.range ? { range: req.headers.range } : {},
      });
      clearTimeout(timeout);
      res.status(upstream.status);
      res.setHeader('Content-Type', type);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (download) res.attachment(download).setHeader('Content-Type', type);
      for (const name of ['content-length', 'content-range', 'accept-ranges']) {
        const value = upstream.headers.get(name);
        if (value && (upstream.status !== 416 || name !== 'content-length')) res.setHeader(name, value);
      }
      if (!upstream.body || upstream.status === 416) res.end();
      else await pipeline(Readable.fromWeb(upstream.body), res, { signal: abort.signal });
    } catch (error) {
      if (!res.destroyed && !res.headersSent) throw error;
    } finally {
      clearTimeout(timeout);
      res.off('close', onClose);
    }
  }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BadRequestException('分镜格式不正确');
  return value as Record<string, unknown>;
}

function text(value: unknown, max: number, optional = false) {
  if (value === undefined && optional) return undefined;
  if (typeof value !== 'string' || value.length > max) throw new BadRequestException('分镜文字字段不正确');
  return value;
}

/** Only fields edited by the web UI may reach the engine. No local references or output paths. */
function editableStoryboard(value: unknown) {
  const data = object(value);
  const characterEntries = Object.entries(object(data.characters ?? {}));
  if (characterEntries.length > 30) throw new BadRequestException('角色过多');
  const characters = Object.fromEntries(characterEntries.map(([id, character]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(id) || id === '__proto__') throw new BadRequestException('角色编号不正确');
    const c = object(character);
    const library_id = text(c.library_id, 32, true);
    if (library_id !== undefined && (!/^[a-f0-9]{32}$/.test(library_id) || id !== `role_${library_id}`)) throw new BadRequestException('角色库绑定不正确');
    return [id, { name: text(c.name, 80, true), look: text(c.look, 2000), library_id }];
  }));
  if (!Array.isArray(data.shots) || !data.shots.length || data.shots.length > 60) throw new BadRequestException('镜头数须在 1–60 之间');
  const ids = new Set<number>();
  const shots = data.shots.map((value: unknown) => {
    const s = object(value);
    const { id, duration, seed } = s;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || id > 9999 || ids.has(id)) {
      throw new BadRequestException('镜头编号须为不重复的正整数');
    }
    ids.add(id);
    const cast = s.characters ?? [];
    if (!Array.isArray(cast) || cast.length > 30 || !cast.every((item) => typeof item === 'string' && Object.hasOwn(characters, item))) {
      throw new BadRequestException('镜头里有未定义的角色');
    }
    if (duration !== undefined && (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0.5 || duration > 60)) {
      throw new BadRequestException('镜头时长须在 0.5–60 秒之间');
    }
    if (seed !== undefined && (typeof seed !== 'number' || !Number.isSafeInteger(seed) || seed < 0)) {
      throw new BadRequestException('种子须为非负整数');
    }
    const speaker = text(s.speaker, 40, true);
    if (speaker !== undefined && (!Object.hasOwn(characters, speaker) || !characters[speaker].library_id)) throw new BadRequestException('旁白角色不正确');
    const scene_id = text(s.scene_id, 32, true);
    const voice_id = text(s.voice_id, 32, true);
    if ([scene_id, voice_id].some((id) => id !== undefined && !/^[a-f0-9]{32}$/.test(id)) || (voice_id && speaker)) {
      throw new BadRequestException('场景或音色绑定不正确');
    }
    return { id, duration, seed, characters: cast, speaker, scene_id, voice_id, image: text(s.image, 4000), motion: text(s.motion, 2000, true),
      line: text(s.line, 1000, true), voice: text(s.voice, 80, true), emotion: text(s.emotion, 300, true) };
  });
  return { title: text(data.title, 80), defaults: { voice: text(object(data.defaults ?? {}).voice, 80, true) }, characters, shots };
}
