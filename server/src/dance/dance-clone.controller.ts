import { BadGatewayException, BadRequestException, Body, Controller, Delete, Get, NotFoundException, Param, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StudioEngineAdapter, type EnginePreviewJob } from '../agent/studio-engine.adapter';
import { SessionGuard, managedMode, type StudioRequest } from '../auth/session';
import { LlmService, UpstreamError } from '../llm/llm.service';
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
  ['reference_audio.m4a', { type: 'audio/mp4' }],
  ['reference_first.png', { type: 'image/png' }],
  ['frame_a.png', { type: 'image/png' }],
  ['track_a.mp4', { type: 'video/mp4', downloadName: 'dance-clone.mp4' }],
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
    private readonly llm: LlmService,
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

    if (fields.publishCopy !== undefined) {
      const parsed = parseOptionalCopy(fields.publishCopy, '中文发布文案');
      if (parsed) next.publishCopy = parsed;
      else delete next.publishCopy;
    }

    if (fields.publishCopyEn !== undefined) {
      const parsed = parseOptionalCopy(fields.publishCopyEn, '英文发布文案');
      if (parsed) next.publishCopyEn = parsed;
      else delete next.publishCopyEn;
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

  @Post(':id/publish-copy')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async generatePublishCopy(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    const owner = scopeOf(req);
    const project = this.store.get(owner, id);
    const fields = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    const hint = fields.hint === undefined ? '' : text(fields.hint ?? '', 300);

    const [roles, scenes] = await Promise.all([
      this.engine.characters(owner).catch(() => []),
      project.sceneId ? this.engine.scenes(owner).catch(() => []) : Promise.resolve([]),
    ]);
    const role = roles.find((item) => item.id === project.characterId);
    const scene = project.sceneId ? scenes.find((item) => item.id === project.sceneId) : undefined;

    const outfitLabel = project.frameOptions?.useOutfit && project.frameOutfitId
      ? project.frameOutfitId.replace(/\.[^.]+$/, '')
      : undefined;
    const visualNotes = project.framePromptA && project.framePromptA !== DEFAULT_FRAME_PROMPT_A
      ? project.framePromptA
      : undefined;
    const motionNotes = project.motionPrompt || undefined;

    const context = {
      title: project.title,
      character: {
        name: role?.name || project.characterName,
        ...(role?.look && { look: role.look }),
        ...(role?.emotion && { emotion: role.emotion }),
      },
      ...(scene && { scene: { name: scene.name, description: scene.description } }),
      ...(outfitLabel && { outfit: outfitLabel }),
      ...(project.reference?.durationSec && { durationSec: project.reference.durationSec }),
      ...(visualNotes && { visualNotes }),
      ...(motionNotes && { motionNotes }),
      ...(hint && { userHint: hint }),
    };

    const systemPrompt = [
      '你是短视频平台（抖音、小红书、视频号、TikTok、Instagram Reels）的舞蹈与人物短片双语文案策划。',
      '请根据提供的作品标题、出镜角色、场景、穿搭和补充要求，同时生成中文与英文两套发布文案：',
      '1. 中文文案适配抖音/小红书/视频号：1 到 3 句自然口语化、有生活感或节奏感的中文正文 + 3 到 6 个中文话题标签。',
      '2. 英文文案适配 TikTok/Instagram Reels：1 到 3 句地道自然的英文短句（不要生硬直译）+ 3 到 6 个英文话题标签。',
      '3. 中英文正文中绝对不要出现“AI生成”“动作复刻”“模型”“提示词”“AI generated”“motion clone”等内部制作词。',
      '4. 只输出 JSON 对象：{"zh":{"caption":"中文正文","hashtags":["中文标签1","中文标签2"]},"en":{"caption":"English caption","hashtags":["tag1","tag2"]}}，不要附加额外说明。',
    ].join('\n');

    let stream: AsyncGenerator<string> | null = null;
    try {
      stream = this.llm.streamText([
        { role: 'system', content: systemPrompt },
        { role: 'user', content: JSON.stringify(context) },
      ], AbortSignal.timeout(60_000), owner, 0.8);
    } catch (error) {
      if (error instanceof UpstreamError && error.status === 503) {
        throw new BadGatewayException('文字模型不可用');
      }
      throw error;
    }

    let generated: { publishCopy: string; publishCopyEn: string };
    if (!stream) {
      generated = buildDemoPublishCopy(project.title, role?.name || project.characterName, scene?.name, hint);
    } else {
      let output = '';
      try {
        for await (const chunk of stream) {
          output += chunk;
          if (output.length > 12_000) throw new Error('output too long');
        }
      } catch (error) {
        if (error instanceof UpstreamError) {
          if (error.status === 401) {
            throw new BadGatewayException('当前文字模型认证失败（401）。请到「模型管理」检查 API Key，或切换到本地 LM Studio 后重试。');
          }
          if (error.status === 403) {
            throw new BadGatewayException('服务商拒绝了当前文字模型的请求（403）。请检查模型权限，或在「模型管理」切换文字模型。');
          }
          if (error.status === 429) {
            throw new BadGatewayException('当前文字模型请求受限（429）。请检查服务商额度，或稍后重试。');
          }
          throw new BadGatewayException(`当前文字模型暂不可用（${error.status}）。请检查「模型管理」中的文字模型配置。`);
        }
        if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
          throw new BadGatewayException('当前文字模型响应超时，请重试或在「模型管理」切换文字模型。');
        }
        throw new BadGatewayException('模型未返回可用的发布文案，请重试');
      }
      generated = parsePublishCopyOutput(output);
    }

    project.publishCopy = generated.publishCopy;
    project.publishCopyEn = generated.publishCopyEn;
    const saved = this.store.save(owner, project);
    return { project: saved, publishCopy: generated.publishCopy, publishCopyEn: generated.publishCopyEn };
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

function parseOptionalCopy(value: unknown, label: string): string | undefined {
  if (value === '' || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new BadRequestException(`${label}格式不正确`);
  }
  const normalized = value.replace(/\r\n/g, '\n');
  if (normalized.length > 2000) {
    throw new BadRequestException(`${label}最多 2000 字`);
  }
  const trimmed = normalized.trim();
  return trimmed || undefined;
}

function buildDemoPublishCopy(
  title: string,
  characterName: string,
  sceneName?: string,
  hint?: string,
): { publishCopy: string; publishCopyEn: string } {
  const placeZh = sceneName ? `在${sceneName}` : '随手记录';
  const extraZh = hint ? `${hint}。` : '';
  const captionZh = `${characterName}${placeZh}来一段「${title}」，${extraZh}今天状态在线，这遍节奏你们打几分？`;
  const tagsZh = ['今日份跳舞', '日常随拍', '节拍卡点', characterName.replace(/\s+/g, '')]
    .filter(Boolean)
    .map((t) => `#${t}`);

  const captionEn = `Caught a clean take of "${title}" today — how did the rhythm land?`;
  const tagsEn = ['#danceclip', '#dailyvibe', '#onbeat', '#reels'];

  return {
    publishCopy: `${captionZh}\n\n${tagsZh.join(' ')}`.slice(0, 2000),
    publishCopyEn: `${captionEn}\n\n${tagsEn.join(' ')}`.slice(0, 2000),
  };
}

function formatCopySection(rawCaption: unknown, rawHashtags: unknown): string {
  const caption = typeof rawCaption === 'string' ? rawCaption.replace(/\r\n/g, '\n').trim() : '';
  if (!caption) return '';
  const rawTags = Array.isArray(rawHashtags) ? rawHashtags : [];
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const item of rawTags) {
    if (typeof item !== 'string') continue;
    const cleanTag = item.trim().replace(/^#+/, '').replace(/\s+/g, '').slice(0, 40);
    if (!cleanTag || seen.has(cleanTag.toLowerCase())) continue;
    seen.add(cleanTag.toLowerCase());
    tags.push(`#${cleanTag}`);
    if (tags.length >= 8) break;
  }
  return (tags.length ? `${caption}\n\n${tags.join(' ')}` : caption).slice(0, 2000);
}

function parsePublishCopyOutput(raw: string): { publishCopy: string; publishCopyEn: string } {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '').trim();
  const candidates = [cleaned];
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(cleaned.slice(firstBrace, lastBrace + 1));
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const obj = parsed as Record<string, unknown>;
      const zhBlock = obj.zh && typeof obj.zh === 'object' && !Array.isArray(obj.zh)
        ? (obj.zh as Record<string, unknown>)
        : undefined;
      const enBlock = obj.en && typeof obj.en === 'object' && !Array.isArray(obj.en)
        ? (obj.en as Record<string, unknown>)
        : undefined;

      const publishCopy = zhBlock
        ? formatCopySection(zhBlock.caption, zhBlock.hashtags)
        : formatCopySection(obj.captionZh ?? obj.caption, obj.hashtagsZh ?? obj.hashtags);
      const publishCopyEn = enBlock
        ? formatCopySection(enBlock.caption, enBlock.hashtags)
        : formatCopySection(obj.captionEn, obj.hashtagsEn);

      if (publishCopy && publishCopyEn) {
        return { publishCopy, publishCopyEn };
      }
    } catch {
      // ignore and try next candidate
    }
  }
  throw new BadGatewayException('模型未返回完整的中英文发布文案，请重试');
}
