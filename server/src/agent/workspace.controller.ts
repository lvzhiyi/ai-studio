import { BadGatewayException, BadRequestException, Body, Controller, Get, NotFoundException, Param, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { SessionGuard, type StudioRequest } from '../auth/session';
import { RunStore } from './run-store';

const FILE = /^agent-run-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.json$/;
const MEDIA = /^(preview\.mp4|subtitles\.srt|images\/(?:_candidates\/)?[a-zA-Z0-9_-]+\.png|audio\/[a-zA-Z0-9_-]+\.wav|clips\/[a-zA-Z0-9_-]+\.mp4|cast\/[a-zA-Z0-9_-]+\.png)$/;
const JOB_ID = /^\d{4}-\d{6}-[0-9a-f]{4,32}$/;
const REPORT_ID = /^[a-zA-Z0-9_-]{1,80}$/;

interface EngineJob {
  id: string;
  project: string | null;
  status: string;
}

@Controller()
@UseGuards(SessionGuard)
@Throttle({ default: { limit: 120, ttl: 60_000 } })
export class WorkspaceController {
  constructor(private readonly store: RunStore, private readonly config: ConfigService) {}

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
    return this.store.edit(run.id, () => this.json(`/api/storyboards/${file}`, 'PUT', { data: editableStoryboard(body?.data) }));
  }

  @Get('api/projects/:file')
  async project(@Req() req: StudioRequest, @Param('file') file: string) {
    const run = this.projectRun(req, file);
    const project = await this.json<Record<string, unknown>>(`/api/projects/${file}`);
    return { ...project, storyboard_locked: !!run.preview };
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
  async jobs(@Req() req: StudioRequest) {
    const owned = new Set(this.store.projects(this.user(req)).map((run) => run.file));
    if (!owned.size) return [];
    const query = new URLSearchParams();
    for (const file of owned) query.append('project', file);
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
    const run = id ? this.store.owned(id, this.user(req)) : undefined;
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

  private async json<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await this.engine(path, { method, ...(body !== undefined && {
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }) });
    return response.json() as Promise<T>;
  }

  private async engine(path: string, init?: RequestInit): Promise<globalThis.Response> {
    const base = this.config.get('ENGINE_BASE_URL', 'http://127.0.0.1:8780').replace(/\/+$/, '');
    let response: globalThis.Response;
    try {
      response = await fetch(`${base}${path}`, { ...init, redirect: 'error', signal: init?.signal ?? AbortSignal.timeout(10_000) });
    } catch {
      throw new BadGatewayException('执行引擎暂不可用');
    }
    if (response.ok) return response;
    await response.body?.cancel();
    if (response.status === 404) throw new NotFoundException();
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
    return [id, { name: text(c.name, 80, true), look: text(c.look, 2000) }];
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
    return { id, duration, seed, characters: cast, image: text(s.image, 4000), motion: text(s.motion, 2000, true),
      line: text(s.line, 1000, true), voice: text(s.voice, 80, true), emotion: text(s.emotion, 300, true) };
  });
  return { title: text(data.title, 80), defaults: { voice: text(object(data.defaults ?? {}).voice, 80, true) }, characters, shots };
}
