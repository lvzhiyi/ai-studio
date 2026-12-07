import { BadRequestException, Body, Controller, Delete, Get, NotFoundException, Param, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StudioEngineAdapter, type EnginePreviewJob } from '../agent/studio-engine.adapter';
import { SessionGuard, managedMode, type StudioRequest } from '../auth/session';
import { record, scopeOf, text } from '../vlog/vlog-prompt';
import { ROLE_ID } from '../vlog/vlog.store';
import {
  DanceCloneStore,
  type DanceAudioMode,
  type DanceOrientation,
  type DanceProject,
  type DanceTrack,
} from './dance-clone.store';

export const DANCE_MOTION_MODELS = [
  'fal-ai/kling-video/v2.6/pro/motion-control',
  'fal-ai/kling-video/v2.6/standard/motion-control',
  'fal-ai/kling-video/v3/pro/motion-control',
] as const;

export const DEFAULT_FRAME_PROMPT_A = 'Vertical 9:16 full-body framing from head above hair down to mid-thigh, standing naturally centered in a dance room corner under soft indoor lighting, looking at the camera.';
const ALLOWED_ASSETS = new Map<string, { type: string; downloadName?: string }>([
  ['reference.mp4', { type: 'video/mp4' }],
  ['reference_first.png', { type: 'image/png' }],
  ['frame_a.png', { type: 'image/png' }],
  ['track_a.mp4', { type: 'video/mp4' }],
  ['final.mp4', { type: 'video/mp4', downloadName: 'dance-clone.mp4' }],
  ['cover.png', { type: 'image/png', downloadName: 'dance-cover.png' }],
]);

@Controller('api/dance-clone')
@UseGuards(SessionGuard)
@Throttle({ default: { limit: 120, ttl: 60_000 } })
export class DanceCloneController {
  constructor(
    private readonly store: DanceCloneStore,
    private readonly engine: StudioEngineAdapter,
  ) {}

  @Get()
  list(@Req() req: StudioRequest) {
    return this.store.list(scopeOf(req));
  }

  @Get('outfits')
  listOutfits(
    @Query('category') category?: string,
    @Query('q') q?: string,
    @Query('offset') offset?: string,
    @Query('limit') limit?: string,
  ) {
    const parsedOffset = offset !== undefined && /^\d+$/.test(offset) ? Number(offset) : undefined;
    const parsedLimit = limit !== undefined && /^\d+$/.test(limit) ? Number(limit) : undefined;
    return this.engine.listDanceOutfits({
      ...(category && { category }),
      ...(q && { q }),
      ...(parsedOffset !== undefined && { offset: parsedOffset }),
      ...(parsedLimit !== undefined && { limit: parsedLimit }),
    });
  }

  @Get('outfits/image')
  @Throttle({ default: { limit: 1200, ttl: 60_000 } })
  async outfitImage(
    @Res() res: Response,
    @Query('id') rawId?: string,
    @Query('thumb') thumb?: string,
  ) {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id || id.length > 200) throw new BadRequestException('缺少有效的服装图片 ID');
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    const timer = setTimeout(() => abort.abort(), 15_000);
    const upstream = await this.engine.danceOutfitImage(id, thumb === '1' || thumb === 'true', abort.signal)
      .finally(() => clearTimeout(timer));
    res.status(upstream.status).type(upstream.headers.get('content-type') || 'image/jpeg');
    res.setHeader('Cache-Control', upstream.ok ? 'private, max-age=86400' : 'private, no-store');
    const len = upstream.headers.get('content-length');
    if (len) res.setHeader('content-length', len);
    if (upstream.body) {
      await pipeline(Readable.fromWeb(upstream.body), res).catch((error) => {
        if (!res.destroyed) throw error;
      });
    } else {
      res.end();
    }
  }

  @Post()
  async create(@Req() req: StudioRequest, @Body() body: unknown) {
    const owner = scopeOf(req);
    const fields = record(body);
    const title = text(fields.title, 80, true);
    const characterId = typeof fields.characterId === 'string' && ROLE_ID.test(fields.characterId) ? fields.characterId : '';
    if (!characterId) throw new BadRequestException('请选择资产库角色');
    const role = (await this.engine.characters(owner)).find((item) => item.id === characterId);
    if (!role) throw new NotFoundException('找不到所选角色');
    let sceneId: string | undefined;
    if (fields.sceneId !== undefined && fields.sceneId !== '') {
      if (typeof fields.sceneId !== 'string' || !ROLE_ID.test(fields.sceneId)) throw new BadRequestException('场景 ID 格式不正确');
      const scene = (await this.engine.scenes(owner)).find((item) => item.id === fields.sceneId);
      if (!scene) throw new NotFoundException('找不到所选场景');
      sceneId = scene.id;
    }
    const motionModel = parseMotionModel(fields.motionModel);
    const characterOrientation = parseOrientation(fields.characterOrientation, 'video');
    const keepAudio = parseAudioMode(fields.keepAudio, 'none');
    const framePromptA = text(fields.framePromptA ?? DEFAULT_FRAME_PROMPT_A, 1000) || DEFAULT_FRAME_PROMPT_A;
    const motionPrompt = text(fields.motionPrompt ?? '', 1000);
    const coverTitle = text(fields.coverTitle ?? title, 60) || title;
    const coverSubtitle = text(fields.coverSubtitle ?? `${role.name} · 动作复刻`, 40);

    return this.store.create(owner, {
      title,
      characterId: role.id,
      characterName: role.name,
      ...(sceneId && { sceneId }),
      motionModel,
      characterOrientation,
      keepAudio,
      framePromptA,
      motionPrompt,
      coverTitle,
      coverSubtitle,
    });
  }

  @Get(':id/frame-brief')
  async frameBrief(@Req() req: StudioRequest, @Param('id') id: string) {
    const owner = scopeOf(req);
    const project = this.store.get(owner, id);
    const useReferenceFirst = project.frameOptions?.useReferenceFirst ?? Boolean(project.reference);
    const usePortrait = project.frameOptions?.usePortrait ?? true;
    const useScene = project.frameOptions?.useScene ?? Boolean(project.sceneId);
    const useOutfit = project.frameOptions?.useOutfit ?? Boolean(project.frameOutfitId);
    const effectiveOutfitId = useOutfit ? (project.frameOutfitId ?? '') : '';

    const brief = await this.engine.danceFrameBrief(owner, id, 'a', {
      characterId: project.characterId,
      ...(project.sceneId && { sceneId: project.sceneId }),
      prompt: project.framePromptA,
      useReferenceFirst,
      usePortrait,
      useScene,
      ...(effectiveOutfitId && { outfitId: effectiveOutfitId }),
    });

    const host = req.get('host') || '127.0.0.1:3000';
    const baseUrl = (process.env.STUDIO_ORIGIN?.trim() || `${req.protocol}://${host}`).replace(/\/+$/, '');
    const managed = managedMode();

    const downloadUrlFor = (key: 'reference_first' | 'portrait' | 'outfit' | 'scene'): string => {
      switch (key) {
        case 'reference_first':
          return `${baseUrl}/api/dance-clone/${encodeURIComponent(id)}/media/reference_first.png`;
        case 'portrait':
          return `${baseUrl}/files/_characters/${owner}/${project.characterId}/portrait.png`;
        case 'outfit':
          return `${baseUrl}/api/dance-clone/outfits/image?id=${encodeURIComponent(effectiveOutfitId)}`;
        case 'scene':
          return `${baseUrl}/files/_assets/${owner}/scenes/${project.sceneId}/image.png`;
      }
    };

    const references = brief.references.map((item) => ({
      key: item.key,
      index: item.index,
      label: item.label,
      purpose: item.purpose,
      downloadUrl: downloadUrlFor(item.key),
      ...(!managed && { localPath: item.localPath }),
    }));

    const uploadUrl = `${baseUrl}/api/dance-clone/${encodeURIComponent(id)}/frame/a`;
    const upload = {
      method: 'PUT' as const,
      url: uploadUrl,
      contentTypes: ['image/png', 'image/jpeg', 'image/webp'],
      maxBytes: 5 * 1024 * 1024,
      requiresBearerAuth: managed,
    };

    const refLines = references.length > 0
      ? references.map((ref) => {
          const lines = [`- Image ${ref.index}（${ref.label}）：${ref.purpose}`];
          if ('localPath' in ref && ref.localPath) lines.push(`  - 本机文件：\`${ref.localPath}\``);
          lines.push(`  - HTTP 下载：${ref.downloadUrl}`);
          return lines.join('\n');
        }).join('\n')
      : '- 未勾选参考图（按下方提示词纯文生图）';

    const curlLines = [
      `curl -fS -X PUT "${uploadUrl}" \\`,
      ...(managed ? ['  -H "Authorization: Bearer <STUDIO_API_TOKEN>" \\'] : []),
      '  -H "Content-Type: image/png" \\',
      '  --data-binary @frame_a.png',
    ].join('\n');

    const agentPrompt = [
      `请为动作复刻项目「${project.title}」（ID: ${project.id}）生成 1 张 9:16 竖屏写实首帧图（PNG/JPEG/WebP，≤ 5 MB）。`,
      '',
      '### 1. 已选参考图',
      refLines,
      '',
      '### 2. 生图要求与提示词',
      brief.prompt,
      '',
      '### 3. 生成后自检清单',
      '- 五官、骨相与发型须与角色定妆照高度一致；',
      '- 严禁把参考视频首帧里原舞者的脸、发型或原服装混入画面；',
      '- 如指定了穿搭服装与常驻场景，需自然贴合人物动作姿态、地板投影与环境光照；',
      '- 保持 9:16 竖屏构图完整，不裁切头部与关键肢体。',
      '',
      '### 4. 回传到项目',
      '确认画面合格后，请执行以下命令回传（回传完成后提示我到页面点击「刷新首帧」即可）：',
      '```bash',
      curlLines,
      '```',
    ].join('\n');

    return {
      projectId: project.id,
      title: project.title,
      track: brief.track,
      prompt: brief.prompt,
      ...(!managed && { targetPath: brief.targetPath }),
      references,
      upload,
      agentPrompt,
    };
  }

  @Get(':id')
  async detail(@Req() req: StudioRequest, @Param('id') id: string) {
    const owner = scopeOf(req);
    const project = this.store.get(owner, id);
    const jobEntries = await Promise.all(
      (Object.entries(project.jobs) as Array<[keyof DanceProject['jobs'], string | undefined]>)
        .filter(([, jobId]) => Boolean(jobId))
        .map(async ([key, jobId]) => [
          key,
          await this.engine.previewStatus(jobId!, AbortSignal.timeout(5_000)).catch(() => null),
        ] as const),
    );
    const jobStatuses: Partial<Record<keyof DanceProject['jobs'], EnginePreviewJob | null>> = Object.fromEntries(jobEntries);
    return { project, jobStatuses };
  }

  @Put(':id')
  async update(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    const owner = scopeOf(req);
    const current = this.store.get(owner, id);
    const fields = record(body);

    const next: DanceProject = {
      ...current,
      title: fields.title !== undefined ? text(fields.title, 80, true) : current.title,
      motionModel: fields.motionModel !== undefined ? parseMotionModel(fields.motionModel) : current.motionModel,
      characterOrientation: fields.characterOrientation !== undefined
        ? parseOrientation(fields.characterOrientation, current.characterOrientation)
        : current.characterOrientation,
      keepAudio: fields.keepAudio !== undefined ? parseAudioMode(fields.keepAudio, current.keepAudio) : current.keepAudio,
      framePromptA: fields.framePromptA !== undefined ? text(fields.framePromptA, 1000) : current.framePromptA,
      motionPrompt: fields.motionPrompt !== undefined ? text(fields.motionPrompt, 1000) : current.motionPrompt,
      coverTitle: fields.coverTitle !== undefined ? text(fields.coverTitle, 60) : current.coverTitle,
      coverSubtitle: fields.coverSubtitle !== undefined ? text(fields.coverSubtitle, 40) : current.coverSubtitle,
    };

    if (fields.characterId !== undefined) {
      if (typeof fields.characterId !== 'string' || !ROLE_ID.test(fields.characterId)) {
        throw new BadRequestException('角色 ID 格式不正确');
      }
      const role = (await this.engine.characters(owner)).find((item) => item.id === fields.characterId);
      if (!role) throw new NotFoundException('找不到所选角色');
      next.characterId = role.id;
      next.characterName = role.name;
    }

    if (fields.sceneId !== undefined) {
      if (fields.sceneId === '' || fields.sceneId === null) {
        delete next.sceneId;
      } else {
        if (typeof fields.sceneId !== 'string' || !ROLE_ID.test(fields.sceneId)) throw new BadRequestException('场景 ID 格式不正确');
        const scene = (await this.engine.scenes(owner)).find((item) => item.id === fields.sceneId);
        if (!scene) throw new NotFoundException('找不到所选场景');
        next.sceneId = scene.id;
      }
    }

    if (fields.frameOutfitId !== undefined) {
      if (fields.frameOutfitId === '' || fields.frameOutfitId === null) {
        delete next.frameOutfitId;
      } else {
        if (typeof fields.frameOutfitId !== 'string' || fields.frameOutfitId.length > 200) {
          throw new BadRequestException('服装 ID 格式不正确');
        }
        next.frameOutfitId = fields.frameOutfitId.trim();
      }
    }

    if (fields.frameOptions !== undefined && fields.frameOptions && typeof fields.frameOptions === 'object') {
      const opts = fields.frameOptions as Record<string, unknown>;
      next.frameOptions = {
        useReferenceFirst: Boolean(opts.useReferenceFirst),
        usePortrait: Boolean(opts.usePortrait),
        useScene: Boolean(opts.useScene),
        useOutfit: Boolean(opts.useOutfit) && Boolean(next.frameOutfitId),
      };
    }

    return this.store.save(owner, next);
  }

  @Delete(':id')
  async remove(@Req() req: StudioRequest, @Param('id') id: string) {
    const owner = scopeOf(req);
    this.store.get(owner, id);
    await this.engine.deleteDanceWorkspace(owner, id);
    return this.store.remove(owner, id);
  }

  @Put(':id/reference')
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  async uploadReference(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    const owner = scopeOf(req);
    const project = this.store.get(owner, id);
    if (!Buffer.isBuffer(body) || !body.length) throw new BadRequestException('请上传有效的 MP4、MOV 或 WebM 参考视频');
    const mime = (req.headers['content-type'] || 'video/mp4').split(';', 1)[0].trim().toLowerCase();
    const analysis = await this.engine.uploadDanceReference(owner, id, body, mime);
    project.reference = {
      durationSec: analysis.durationSec,
      width: analysis.width,
      height: analysis.height,
      fps: analysis.fps,
      hasAudio: analysis.hasAudio,
      ...(analysis.warnings?.length && { warnings: analysis.warnings }),
      uploadedAt: new Date().toISOString(),
    };
    return this.store.save(owner, project);
  }

  @Put(':id/frame/:track')
  async uploadFrame(
    @Req() req: StudioRequest,
    @Param('id') id: string,
    @Param('track') rawTrack: string,
    @Body() body: unknown,
  ) {
    const owner = scopeOf(req);
    const track = parseTrack(rawTrack);
    this.store.get(owner, id);
    if (!Buffer.isBuffer(body) || !body.length) throw new BadRequestException('请上传 PNG、JPEG 或 WebP 首帧图');
    const mime = (req.headers['content-type'] || 'image/png').split(';', 1)[0].trim().toLowerCase();
    return this.engine.uploadDanceFrame(owner, id, track, body, mime);
  }

  @Post(':id/frame/:track/generate')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async generateFrame(
    @Req() req: StudioRequest,
    @Param('id') id: string,
    @Param('track') rawTrack: string,
    @Body() body: unknown,
  ) {
    const owner = scopeOf(req);
    const track = parseTrack(rawTrack);
    const project = this.store.get(owner, id);
    const fields = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};

    if (fields.characterId !== undefined) {
      if (typeof fields.characterId !== 'string' || !ROLE_ID.test(fields.characterId)) {
        throw new BadRequestException('角色 ID 格式不正确');
      }
      const role = (await this.engine.characters(owner)).find((item) => item.id === fields.characterId);
      if (!role) throw new NotFoundException('找不到所选角色');
      project.characterId = role.id;
      project.characterName = role.name;
    }

    if (fields.sceneId !== undefined) {
      if (fields.sceneId === '' || fields.sceneId === null) {
        delete project.sceneId;
      } else {
        if (typeof fields.sceneId !== 'string' || !ROLE_ID.test(fields.sceneId)) {
          throw new BadRequestException('场景 ID 格式不正确');
        }
        const scene = (await this.engine.scenes(owner)).find((item) => item.id === fields.sceneId);
        if (!scene) throw new NotFoundException('找不到所选场景');
        project.sceneId = scene.id;
      }
    }

    const prompt = fields.prompt !== undefined ? text(fields.prompt, 1000) : project.framePromptA;
    if (fields.outfitId !== undefined && typeof fields.outfitId !== 'string') {
      throw new BadRequestException('服装 ID 格式不正确');
    }
    const rawOutfitId = typeof fields.outfitId === 'string'
      ? fields.outfitId.trim()
      : (project.frameOptions?.useOutfit ? (project.frameOutfitId ?? '') : '');
    if (rawOutfitId.length > 200) throw new BadRequestException('服装 ID 格式不正确');

    const useReferenceFirst = typeof fields.useReferenceFirst === 'boolean'
      ? fields.useReferenceFirst
      : (project.frameOptions?.useReferenceFirst ?? false);
    const usePortrait = typeof fields.usePortrait === 'boolean'
      ? fields.usePortrait
      : (project.frameOptions?.usePortrait ?? true);
    const useScene = typeof fields.useScene === 'boolean'
      ? fields.useScene
      : (project.frameOptions?.useScene ?? false);
    const useOutfit = typeof fields.useOutfit === 'boolean'
      ? fields.useOutfit && Boolean(rawOutfitId)
      : Boolean(rawOutfitId);
    const effectiveOutfitId = useOutfit ? rawOutfitId : '';

    if (!useReferenceFirst && !usePortrait && !useScene && !effectiveOutfitId && !prompt) {
      throw new BadRequestException('请至少勾选一张参考图或填写首帧提示词');
    }

    const job = await this.engine.generateDanceFrame(owner, id, track, {
      characterId: project.characterId,
      ...(project.sceneId && { sceneId: project.sceneId }),
      prompt,
      useReferenceFirst,
      usePortrait,
      useScene,
      ...(effectiveOutfitId && { outfitId: effectiveOutfitId }),
    });
    project.framePromptA = prompt;
    if (rawOutfitId) {
      project.frameOutfitId = rawOutfitId;
    } else if (fields.outfitId === '') {
      delete project.frameOutfitId;
    }
    project.frameOptions = { useReferenceFirst, usePortrait, useScene, useOutfit };
    project.jobs.frameA = job.id;
    this.store.save(owner, project);
    return { project, job };
  }

  @Post(':id/render/:track')
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  async renderTrack(
    @Req() req: StudioRequest,
    @Param('id') id: string,
    @Param('track') rawTrack: string,
    @Body() body: unknown,
  ) {
    const owner = scopeOf(req);
    const track = parseTrack(rawTrack);
    const project = this.store.get(owner, id);
    const fields = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    const motionModel = fields.motionModel !== undefined ? parseMotionModel(fields.motionModel) : project.motionModel;
    const characterOrientation = fields.characterOrientation !== undefined
      ? parseOrientation(fields.characterOrientation, project.characterOrientation)
      : project.characterOrientation;
    const motionPrompt = fields.motionPrompt !== undefined ? text(fields.motionPrompt, 1000) : project.motionPrompt;

    const job = await this.engine.submitDanceMotion(owner, id, track, {
      model: motionModel,
      characterOrientation,
      keepOriginalSound: false,
      prompt: motionPrompt,
    });
    project.motionModel = motionModel;
    project.characterOrientation = characterOrientation;
    project.motionPrompt = motionPrompt;
    project.jobs.motionA = job.id;
    this.store.save(owner, project);
    return { project, job };
  }

  @Post(':id/compose')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async compose(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    const owner = scopeOf(req);
    const project = this.store.get(owner, id);
    const fields = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    const keepAudio = fields.keepAudio !== undefined ? parseAudioMode(fields.keepAudio, project.keepAudio) : project.keepAudio;
    const coverTitle = fields.coverTitle !== undefined ? text(fields.coverTitle, 60) : project.coverTitle;
    const coverSubtitle = fields.coverSubtitle !== undefined ? text(fields.coverSubtitle, 40) : project.coverSubtitle;

    const job = await this.engine.submitDanceCompose(owner, id, {
      keepAudio,
      title: project.title,
      coverTitle,
      coverSubtitle,
    });
    project.keepAudio = keepAudio;
    project.coverTitle = coverTitle;
    project.coverSubtitle = coverSubtitle;
    project.jobs.compose = job.id;
    this.store.save(owner, project);
    return { project, job };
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
    const spec = ALLOWED_ASSETS.get(asset);
    if (!spec) throw new NotFoundException('找不到请求的媒体文件');
    const owner = scopeOf(req);
    this.store.get(owner, id);
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    const timer = setTimeout(() => abort.abort(), 15_000);
    const upstream = await this.engine.danceMedia(owner, id, asset, abort.signal, req.headers.range)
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
}

function parseTrack(raw: string): DanceTrack {
  if (raw === 'a') return raw;
  throw new BadRequestException('当前仅支持单轨复刻（轨道 a）');
}

function parseOrientation(raw: unknown, fallback: DanceOrientation): DanceOrientation {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (raw === 'video' || raw === 'image') return raw;
  throw new BadRequestException('角色朝向仅支持 video 或 image');
}

function parseAudioMode(raw: unknown, fallback: DanceAudioMode): DanceAudioMode {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (raw === 'reference' || raw === 'none') return raw;
  throw new BadRequestException('音频策略仅支持 reference 或 none');
}

function parseMotionModel(raw: unknown): string {
  if (raw === undefined || raw === null || raw === '') return DANCE_MOTION_MODELS[0];
  if (typeof raw === 'string' && (DANCE_MOTION_MODELS as readonly string[]).includes(raw)) return raw;
  throw new BadRequestException('不支持的动作驱动模型');
}
