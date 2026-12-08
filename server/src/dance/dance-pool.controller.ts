import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Logger,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StudioEngineAdapter } from '../agent/studio-engine.adapter';
import { SessionGuard, type StudioRequest } from '../auth/session';
import { record, scopeOf, text } from '../vlog/vlog-prompt';
import { ROLE_ID } from '../vlog/vlog.store';
import { DANCE_MOTION_MODELS, DEFAULT_FRAME_PROMPT_A } from './dance-clone.controller';
import { DanceCloneStore } from './dance-clone.store';
import { dancePoolPlatformForHost, DancePoolStore, type DancePoolItem, type DancePoolMetrics } from './dance-pool.store';

const IG_PATH_RE = /^\/(?:[A-Za-z0-9._]+\/)?(?:reel|reels|p)\/[A-Za-z0-9_-]+\/?$/;
const STRIP_QUERY_PREFIXES = ['utm_', 'igsh', 'fbclid', 'gclid', '_r', 'is_from_webapp', 'sender_device'];

const POOL_MEDIA_ASSETS = new Map<string, { type: string; downloadName?: string }>([
  ['normalized.mp4', { type: 'video/mp4', downloadName: 'dance-ref.mp4' }],
  ['preview.png', { type: 'image/png' }],
  ['contact.png', { type: 'image/png' }],
]);

function isFailedUrlImport(item: DancePoolItem) {
  return item.sourceType === 'url' && item.status === 'failed' && !item.promotedProjectId;
}

export function canonicalizePoolUrl(raw: string, includeDouyin = false): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) {
    throw new BadRequestException('视频链接格式无效或过长');
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new BadRequestException('无法解析视频链接');
  }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) {
    throw new BadRequestException('仅支持标准 HTTPS 公开链接');
  }
  const host = url.hostname.toLowerCase();
  const platform = dancePoolPlatformForHost(host);
  if (!platform || (platform === 'douyin' && !includeDouyin)) {
    throw new BadRequestException(includeDouyin
      ? '作品链接须来自抖音、TikTok 或 Instagram'
      : '仅支持 Instagram 或 TikTok 公开视频链接');
  }
  if (platform === 'douyin') {
    const video = /^\/(?:share\/)?video\/(\d+)\/?$/.exec(url.pathname);
    if (video && host !== 'v.douyin.com') return `https://www.douyin.com/video/${video[1]}`;
    if (host === 'v.douyin.com' && /^\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)) {
      return `https://${host}${url.pathname.replace(/\/+$/, '')}`;
    }
    throw new BadRequestException('请输入抖音单条作品链接');
  }
  if (platform === 'instagram') {
    if (!IG_PATH_RE.test(url.pathname)) {
      throw new BadRequestException('请输入有效的 Instagram Reel/帖子链接（/reel/... 或 /p/...）');
    }
    return `https://${host}${url.pathname.replace(/\/+$/, '')}`;
  }
  const cleanPath = url.pathname.replace(/\/+$/, '');
  if (!cleanPath || cleanPath === '/') {
    throw new BadRequestException('请输入有效的 TikTok 视频链接');
  }
  const params = new URLSearchParams();
  for (const [k, v] of url.searchParams.entries()) {
    const low = k.toLowerCase();
    if (!STRIP_QUERY_PREFIXES.some((prefix) => low.startsWith(prefix))) {
      params.append(k, v);
    }
  }
  const query = params.toString();
  return `https://${host}${cleanPath}${query ? `?${query}` : ''}`;
}

@Controller('api/dance-pool')
@UseGuards(SessionGuard)
@Throttle({ default: { limit: 120, ttl: 60_000 } })
export class DancePoolController {
  private readonly logger = new Logger(DancePoolController.name);

  constructor(
    private readonly store: DancePoolStore,
    private readonly danceStore: DanceCloneStore,
    private readonly engine: StudioEngineAdapter,
  ) {}

  @Get()
  async list(@Req() req: StudioRequest) {
    const owner = scopeOf(req);
    const items = this.store.list(owner);
    const activeBatches = [...new Set(
      items
        .filter((item) => item.batchId && (item.status === 'pending' || item.status === 'downloading'))
        .map((item) => item.batchId!),
    )];
    await Promise.all(
      activeBatches.map(async (batchId) => {
        const batch = await this.engine.dancePoolBatchStatus(owner, batchId).catch(() => null);
        if (!batch) return;
        for (const entry of batch.items) {
          const existing = this.store.find(owner, entry.id);
          if (existing?.batchId !== batchId || (existing.status !== 'pending' && existing.status !== 'downloading')) continue;
          if (entry.status === 'ready' && entry.analysis) {
            this.store.save(owner, {
              ...existing,
              status: 'ready',
              title: entry.analysis.title || existing.title,
              verdict: entry.analysis.verdict,
              score: entry.analysis.score,
              warnings: entry.analysis.warnings,
              metrics: entry.analysis.metrics as unknown as DancePoolMetrics,
              error: undefined,
            });
          } else if (entry.status === 'failed') {
            this.store.save(owner, {
              ...existing,
              status: 'failed',
              error: entry.error || '视频拉取失败',
            });
          } else if (entry.status === 'downloading' && existing.status !== 'downloading') {
            this.store.save(owner, {
              ...existing,
              status: 'downloading',
            });
          }
        }
      }),
    );

    const updatedItems = activeBatches.length ? this.store.list(owner) : items;
    await Promise.all(updatedItems.filter(isFailedUrlImport).map(async ({ id }) => {
      try {
        await this.engine.deleteDancePoolWorkspace(owner, id);
      } catch {
        this.logger.warn('清理拉取失败的选材目录未完成，下次读取时重试');
        return;
      }
      const current = this.store.find(owner, id);
      if (current && isFailedUrlImport(current)) this.store.remove(owner, id);
    }));

    return updatedItems.filter((item) => !isFailedUrlImport(item));
  }

  @Post('import-urls')
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  async importUrls(@Req() req: StudioRequest, @Body() body: unknown) {
    const owner = scopeOf(req);
    const fields = record(body);
    if (!Array.isArray(fields.urls) || fields.urls.length === 0 || fields.urls.length > 10) {
      throw new BadRequestException('请提供 1–10 条 Instagram 或 TikTok 视频链接');
    }

    const seen = new Set<string>();
    const pending: Array<{ id: string; url: string }> = [];
    const skipped: Array<{ url: string; reason: string }> = [];

    for (const raw of fields.urls) {
      if (typeof raw !== 'string') throw new BadRequestException('链接列表包含无效项');
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const canonical = canonicalizePoolUrl(trimmed);
      if (seen.has(canonical)) {
        skipped.push({ url: canonical, reason: '本次提交链接重复' });
        continue;
      }
      seen.add(canonical);
      const duplicate = this.store.findActiveBySourceUrl(owner, canonical);
      if (duplicate) {
        skipped.push({ url: canonical, reason: '选材池已存在该链接' });
        continue;
      }
      pending.push({ id: randomUUID(), url: canonical });
    }

    if (!pending.length) {
      return { created: [] as DancePoolItem[], skipped, job: null };
    }

    const batchId = randomUUID();
    const job = await this.engine.submitDancePoolUrlImport(owner, batchId, pending);
    const created = pending.map((entry) =>
      this.store.create(owner, {
        id: entry.id,
        title: entry.url.split('/').filter(Boolean).pop() || '待拉取素材',
        sourceType: 'url',
        sourceUrl: entry.url,
        batchId,
        status: 'pending',
      }),
    );
    return { created, skipped, job };
  }

  @Post('upload')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  async upload(
    @Req() req: StudioRequest,
    @Body() body: unknown,
    @Query('title') rawTitle?: string,
    @Query('sourceUrl') rawSourceUrl?: unknown,
  ) {
    const owner = scopeOf(req);
    if (!Buffer.isBuffer(body) || !body.length) {
      throw new BadRequestException('请上传有效的 MP4、MOV 或 WebM 视频');
    }
    const mime = (req.headers['content-type'] || 'video/mp4').split(';', 1)[0].trim().toLowerCase();
    const title = rawTitle ? text(rawTitle, 80) : '本地参考素材';
    if (rawSourceUrl !== undefined && typeof rawSourceUrl !== 'string') {
      throw new BadRequestException('请输入一个作品链接');
    }
    const sourceUrl = rawSourceUrl?.trim() ? canonicalizePoolUrl(rawSourceUrl, true) : undefined;
    const id = randomUUID();
    const analysis = await this.engine.uploadDancePoolVideo(owner, id, body, mime, title);
    return this.store.create(owner, {
      id,
      title: analysis.title || title,
      sourceType: 'upload',
      ...(sourceUrl && { sourceUrl }),
      status: 'ready',
      verdict: analysis.verdict,
      score: analysis.score,
      warnings: analysis.warnings,
      metrics: analysis.metrics as unknown as DancePoolMetrics,
    });
  }

  @Put(':id/vlog')
  setVlog(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    const { isVlog } = record(body);
    if (typeof isVlog !== 'boolean') throw new BadRequestException('请选择是否标为 Vlog');
    const owner = scopeOf(req);
    const item = this.store.get(owner, id);
    if (Boolean(item.isVlog) === isVlog) return item;
    return this.store.save(owner, { ...item, isVlog });
  }

  @Post(':id/promote')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  async promote(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    const owner = scopeOf(req);
    const item = this.store.get(owner, id);
    if (item.status !== 'ready') {
      throw new BadRequestException('仅已就绪的素材可转入动作复刻');
    }
    const fields = record(body);
    if (fields.projectId !== undefined && fields.projectId !== '') {
      if (typeof fields.projectId !== 'string') throw new BadRequestException('项目 ID 格式不正确');
      const project = this.danceStore.get(owner, fields.projectId);
      const analysis = await this.engine.promoteDancePoolItem(owner, id, project.id);
      project.reference = {
        durationSec: analysis.durationSec,
        width: analysis.width,
        height: analysis.height,
        fps: analysis.fps,
        hasAudio: analysis.hasAudio,
        ...(analysis.warnings?.length && { warnings: analysis.warnings }),
        uploadedAt: new Date().toISOString(),
      };
      const savedProject = this.danceStore.save(owner, project);
      const savedItem = this.store.save(owner, { ...item, promotedProjectId: savedProject.id });
      return { project: savedProject, item: savedItem };
    }

    const roles = await this.engine.characters(owner);
    let role = roles[0];
    if (fields.characterId !== undefined && fields.characterId !== '') {
      if (typeof fields.characterId !== 'string' || !ROLE_ID.test(fields.characterId)) {
        throw new BadRequestException('角色 ID 格式不正确');
      }
      const matched = roles.find((c) => c.id === fields.characterId);
      if (!matched) throw new NotFoundException('找不到所选角色');
      role = matched;
    }
    if (!role) throw new BadRequestException('请先在资产库创建至少一个角色');

    let sceneId: string | undefined;
    if (fields.sceneId !== undefined && fields.sceneId !== '') {
      if (typeof fields.sceneId !== 'string' || !ROLE_ID.test(fields.sceneId)) {
        throw new BadRequestException('场景 ID 格式不正确');
      }
      const scene = (await this.engine.scenes(owner)).find((s) => s.id === fields.sceneId);
      if (!scene) throw new NotFoundException('找不到所选场景');
      sceneId = scene.id;
    }

    const title = fields.title !== undefined && String(fields.title).trim()
      ? text(fields.title, 80, true)
      : `${role.name} · ${item.title}`.slice(0, 80);

    const project = this.danceStore.create(owner, {
      title,
      characterId: role.id,
      characterName: role.name,
      ...(sceneId && { sceneId }),
      motionModel: DANCE_MOTION_MODELS[0],
      characterOrientation: 'video',
      keepAudio: 'none',
      framePromptA: DEFAULT_FRAME_PROMPT_A,
      motionPrompt: '',
      coverTitle: title.slice(0, 60),
      coverSubtitle: `${role.name} · 动作复刻`.slice(0, 40),
    });

    try {
      const analysis = await this.engine.promoteDancePoolItem(owner, id, project.id);
      project.reference = {
        durationSec: analysis.durationSec,
        width: analysis.width,
        height: analysis.height,
        fps: analysis.fps,
        hasAudio: analysis.hasAudio,
        ...(analysis.warnings?.length && { warnings: analysis.warnings }),
        uploadedAt: new Date().toISOString(),
      };
      const savedProject = this.danceStore.save(owner, project);
      const savedItem = this.store.save(owner, { ...item, promotedProjectId: savedProject.id });
      return { project: savedProject, item: savedItem };
    } catch (error) {
      this.danceStore.remove(owner, project.id);
      throw error;
    }
  }

  @Get(':id/media/:asset')
  @Throttle({ default: { limit: 600, ttl: 60_000 } })
  async media(
    @Req() req: StudioRequest,
    @Res() res: Response,
    @Param('id') id: string,
    @Param('asset') asset: string,
    @Query('download') download?: string,
  ) {
    const spec = POOL_MEDIA_ASSETS.get(asset);
    if (!spec) throw new NotFoundException('找不到请求的媒体文件');
    const owner = scopeOf(req);
    this.store.get(owner, id);
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    const timer = setTimeout(() => abort.abort(), 15_000);
    const upstream = await this.engine.dancePoolMedia(owner, id, asset, abort.signal, req.headers.range)
      .finally(() => clearTimeout(timer));
    res.status(upstream.status).type(spec.type);
    res.setHeader('Cache-Control', 'private, no-store');
    for (const header of ['content-length', 'content-range', 'accept-ranges']) {
      const value = upstream.headers.get(header);
      if (value) res.setHeader(header, value);
    }
    if (download === '1' && spec.downloadName) {
      res.attachment(spec.downloadName);
    }
    if (upstream.body) {
      await pipeline(Readable.fromWeb(upstream.body), res).catch((error) => {
        if (!res.destroyed) throw error;
      });
    } else {
      res.end();
    }
  }

  @Delete(':id')
  async remove(@Req() req: StudioRequest, @Param('id') id: string) {
    const owner = scopeOf(req);
    this.store.get(owner, id);
    await this.engine.deleteDancePoolWorkspace(owner, id);
    return this.store.remove(owner, id);
  }
}
