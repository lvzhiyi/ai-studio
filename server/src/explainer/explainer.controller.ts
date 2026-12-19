import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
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
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { SessionGuard, type StudioRequest } from '../auth/session';
import { scopeOf } from '../vlog/vlog-prompt';
import { ExplainerService } from './explainer.service';
import { assertLocalFlowAutoRequest } from './flow-auto.controller';
import { FLOW_SHOT_ASSET_RE, FLOW_STUDIO_PREVIEW_ASSET } from './flow-studio';
import type {
  ExplainerDuration,
  ExplainerFormatPreset,
  ExplainerMode,
  ExplainerThemeAccent,
} from './explainer.types';

const SEG_ASSET_RE = /^seg_([a-zA-Z0-9_-]{1,32})_(rec\.(mp4|wav)|broll\.(png|mp4))$/;
const COVER_CANDIDATE_RE = /^cover_[0-9a-f]{32}_(portrait|product|metric)_(16_9|6_7|9_16|3_4)\.png$/;

function resolveAssetSpec(asset: string): { type: string; downloadName?: string } | null {
  if (/^live_(?:raw|edit|film)_[a-f0-9]{32}\.(mp4|mov|webm)$/.test(asset)) {
    const type = asset.endsWith('.mov') ? 'video/quicktime' : asset.endsWith('.webm') ? 'video/webm' : 'video/mp4';
    return { type, downloadName: asset.startsWith('live_film_') ? 'studio-live.mp4' : asset };
  }
  if (asset === 'guided_preview.mp4') return { type: 'video/mp4', downloadName: 'guided-preview.mp4' };
  if (asset === FLOW_STUDIO_PREVIEW_ASSET) return { type: 'video/mp4', downloadName: 'flow-studio.mp4' };
  if (FLOW_SHOT_ASSET_RE.test(asset)) return { type: 'video/mp4' };
  if (asset === 'aroll_merged.mp4') return { type: 'video/mp4', downloadName: 'explainer-aroll-clean.mp4' };
  if (asset === 'chatcut_pack.zip') return { type: 'application/zip', downloadName: 'explainer-chatcut-pack.zip' };
  if (asset === 'cover.png') return { type: 'image/png', downloadName: 'explainer-cover-9x16.png' };
  if (asset === 'cover_6_7.png') return { type: 'image/png', downloadName: 'explainer-cover-6x7.png' };
  if (asset === 'cover_16_9.png') return { type: 'image/png', downloadName: 'explainer-cover-16x9.png' };
  if (asset === 'cover_3_4.png') return { type: 'image/png', downloadName: 'explainer-cover-3x4.png' };
  if (asset === 'cover_source.png' || COVER_CANDIDATE_RE.test(asset)) {
    return { type: 'image/png', downloadName: asset };
  }
  if (asset === 'avatar_portrait.png') return { type: 'image/png', downloadName: 'explainer-avatar-portrait.png' };
  if (asset === 'avatar_base.mp4') return { type: 'video/mp4', downloadName: 'explainer-avatar-base.mp4' };
  const m = SEG_ASSET_RE.exec(asset);
  if (!m) return null;
  if (asset.endsWith('.mp4')) return { type: 'video/mp4' };
  if (asset.endsWith('.wav')) return { type: 'audio/wav' };
  if (asset.endsWith('.png')) return { type: 'image/png' };
  return null;
}

@Controller('api/explainer')
@UseGuards(SessionGuard)
@Throttle({ default: { limit: 120, ttl: 60_000 } })
export class ExplainerController {
  constructor(private readonly service: ExplainerService) {}

  @Get()
  list(@Req() req: StudioRequest) {
    return this.service.list(scopeOf(req));
  }

  @Post()
  create(@Req() req: StudioRequest, @Body() body: unknown) {
    return this.service.create(scopeOf(req), body);
  }

  @Post('sync')
  sync(@Req() req: StudioRequest, @Body() body: unknown) {
    return this.service.sync(assertLocalFlowAutoRequest(req), body);
  }

  @Get('flow-voice/default')
  getFlowVoiceDefault(@Req() req: StudioRequest) {
    return this.service.getFlowVoiceDefault(assertLocalFlowAutoRequest(req));
  }

  @Put('flow-voice/default')
  saveFlowVoiceDefault(@Req() req: StudioRequest, @Body() body: unknown) {
    return this.service.saveFlowVoiceDefault(assertLocalFlowAutoRequest(req), body);
  }

  @Get('chatcut/status')
  chatcutStatus() {
    return this.service.getChatCutStatus();
  }

  @Get('voice/volcengine')
  volcengineVoiceStatus(@Req() req: StudioRequest) {
    return this.service.getVolcengineVoiceStatus(scopeOf(req));
  }

  @Put('voice/volcengine')
  saveVolcengineVoice(@Req() req: StudioRequest, @Body() body: unknown) {
    return this.service.saveVolcengineVoice(scopeOf(req), body);
  }

  @Delete('voice/volcengine')
  deleteVolcengineVoice(@Req() req: StudioRequest) {
    return this.service.deleteVolcengineVoice(scopeOf(req));
  }

  @Post('voice/volcengine/preview')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async previewVolcengineVoice(@Req() req: StudioRequest, @Res() res: Response, @Body() body: unknown) {
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    const timer = setTimeout(() => abort.abort(), 45_000);
    try {
      const wav = await this.service.previewVolcengineVoice(scopeOf(req), body, abort.signal);
      if (res.destroyed) return;
      res.status(200).type('audio/wav');
      res.setHeader('Cache-Control', 'private, no-store');
      res.send(wav);
    } finally {
      clearTimeout(timer);
    }
  }

  @Get('avatar/status')
  avatarStatus(@Req() req: StudioRequest, @Query('checkColab') checkColab?: string) {
    return this.service.getAvatarStatus(scopeOf(req), checkColab === '1');
  }

  @Get(':id')
  detail(@Req() req: StudioRequest, @Param('id') id: string) {
    return this.service.detail(scopeOf(req), id);
  }

  @Put(':id')
  update(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    return this.service.update(scopeOf(req), id, body);
  }

  @Delete(':id')
  remove(@Req() req: StudioRequest, @Param('id') id: string) {
    return this.service.remove(scopeOf(req), id);
  }

  @Post(':id/generate-script')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  generateScript(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    const f = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    const mode: ExplainerMode | undefined =
      f.mode === 'talking_head' || f.mode === 'voice_clone' ? f.mode : undefined;
    const formatPreset: ExplainerFormatPreset | undefined =
      f.formatPreset === 'tutorial_16_9' || f.formatPreset === 'short_9_16' ? f.formatPreset : undefined;
    const targetDuration: ExplainerDuration | undefined =
      f.targetDuration === 60 || f.targetDuration === 90 || f.targetDuration === 180 || f.targetDuration === 300
        ? f.targetDuration
        : undefined;
    const themeAccent: ExplainerThemeAccent | undefined =
      f.themeAccent === 'lime' || f.themeAccent === 'cyan' || f.themeAccent === 'amber' ? f.themeAccent : undefined;
    return this.service.generateScript(scopeOf(req), id, {
      mode,
      targetDuration,
      formatPreset,
      themeAccent,
    });
  }

  @Post(':id/polish')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  polish(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    const f = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    return this.service.polishWithTake(scopeOf(req), id, f.personalTake);
  }

  @Post(':id/check-voice')
  checkVoice(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    return this.service.checkVoice(scopeOf(req), id, body);
  }

  @Post(':id/synthesize-voice')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  synthesizeVoice(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    return this.service.synthesizeVoice(scopeOf(req), id, body);
  }

  @Put(':id/avatar-portrait')
  uploadAvatarPortrait(@Req() req: StudioRequest, @Param('id') id: string) {
    const mime = String(req.headers['content-type'] || 'application/octet-stream').split(';', 1)[0].trim();
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || !buf.length) throw new BadRequestException('请上传有效的数字分身人像照');
    return this.service.uploadAvatarPortrait(scopeOf(req), id, buf, mime);
  }

  @Post(':id/avatar-portrait/character')
  setAvatarFromCharacter(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    const f = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    return this.service.setAvatarFromCharacter(scopeOf(req), id, f.characterId);
  }

  @Delete(':id/avatar-portrait')
  deleteAvatarPortrait(@Req() req: StudioRequest, @Param('id') id: string) {
    return this.service.deleteAvatarPortrait(scopeOf(req), id);
  }

  @Put(':id/avatar-base-video')
  uploadAvatarBaseVideo(
    @Req() req: StudioRequest,
    @Param('id') id: string,
    @Query('saveDefault') saveDefault?: string,
  ) {
    const mime = String(req.headers['content-type'] || 'application/octet-stream').split(';', 1)[0].trim();
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || !buf.length) throw new BadRequestException('请上传有效的数字分身底片视频');
    return this.service.uploadAvatarBaseVideo(scopeOf(req), id, buf, mime, saveDefault === '1' || saveDefault === 'true');
  }

  @Delete(':id/avatar-base-video')
  deleteAvatarBaseVideo(@Req() req: StudioRequest, @Param('id') id: string) {
    return this.service.deleteAvatarBaseVideo(scopeOf(req), id);
  }

  @Post(':id/avatar/save-default')
  saveDefaultAvatar(@Req() req: StudioRequest, @Param('id') id: string) {
    return this.service.saveDefaultAvatar(scopeOf(req), id);
  }

  @Post(':id/avatar/apply-default')
  applyDefaultAvatar(@Req() req: StudioRequest, @Param('id') id: string) {
    return this.service.applyDefaultAvatar(scopeOf(req), id);
  }

  @Post(':id/generate-avatar')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  generateAvatar(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    return this.service.generateAvatar(scopeOf(req), id, body);
  }

  @Put(':id/segments/:segId/recording')
  uploadRecording(@Req() req: StudioRequest, @Param('id') id: string, @Param('segId') segId: string,
    @Query('fullScreen') fullScreen?: string) {
    const mime = String(req.headers['content-type'] || 'application/octet-stream').split(';', 1)[0].trim();
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || !buf.length) throw new BadRequestException('请上传有效的录制视频或音频');
    return this.service.uploadRecording(scopeOf(req), id, segId, buf, mime, fullScreen === '1');
  }

  @Put(':id/segments/:segId/broll')
  uploadBroll(@Req() req: StudioRequest, @Param('id') id: string, @Param('segId') segId: string) {
    const mime = String(req.headers['content-type'] || 'application/octet-stream').split(';', 1)[0].trim();
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || !buf.length) throw new BadRequestException('请上传有效的演示截图或视频');
    return this.service.uploadBroll(scopeOf(req), id, segId, buf, mime);
  }

  @Put(':id/segments/:segId/flow-shots/:shotId')
  uploadFlowShot(
    @Req() req: StudioRequest,
    @Param('id') id: string,
    @Param('segId') segId: string,
    @Param('shotId') shotId: string,
  ) {
    const mime = String(req.headers['content-type'] || 'application/octet-stream').split(';', 1)[0].trim();
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || !buf.length) throw new BadRequestException('请上传有效的 Flow 短镜头视频');
    return this.service.uploadFlowShot(scopeOf(req), id, segId, shotId, buf, mime);
  }

  @Delete(':id/segments/:segId/flow-shots/:shotId')
  deleteFlowShot(
    @Req() req: StudioRequest,
    @Param('id') id: string,
    @Param('segId') segId: string,
    @Param('shotId') shotId: string,
  ) {
    return this.service.deleteFlowShot(scopeOf(req), id, segId, shotId);
  }

  @Delete(':id/segments/:segId/:slot')
  deleteMedia(@Req() req: StudioRequest, @Param('id') id: string, @Param('segId') segId: string, @Param('slot') slot: string) {
    if (slot !== 'recording' && slot !== 'broll') throw new BadRequestException('无效的素材槽位');
    return this.service.deleteSegmentMedia(scopeOf(req), id, segId, slot);
  }

  @Put(':id/cover-source')
  uploadCoverSource(@Req() req: StudioRequest, @Param('id') id: string) {
    const mime = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || !buf.length || !['image/png', 'image/jpeg', 'image/webp'].includes(mime)) {
      throw new BadRequestException('请上传 PNG、JPEG 或 WebP 格式的封面底图');
    }
    return this.service.uploadCoverSource(scopeOf(req), id, buf, mime);
  }

  @Post(':id/covers')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  generateCovers(@Req() req: StudioRequest, @Param('id') id: string) {
    return this.service.generateCovers(scopeOf(req), id);
  }

  @Post(':id/export-pack')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  exportPack(@Req() req: StudioRequest, @Param('id') id: string) {
    return this.service.exportPack(scopeOf(req), id);
  }

  @Post(':id/chatcut/send')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  sendToChatCut(@Req() req: StudioRequest, @Param('id') id: string) {
    return this.service.sendToChatCut(scopeOf(req), id);
  }

  @Post(':id/chatcut/open')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  openInChatCut(@Req() req: StudioRequest, @Param('id') id: string) {
    return this.service.openInChatCut(scopeOf(req), id);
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
    const spec = resolveAssetSpec(asset);
    if (!spec) throw new NotFoundException('找不到请求的口播媒体文件');
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    const timer = setTimeout(() => abort.abort(), 15_000);
    const upstream = await this.service
      .openMedia(scopeOf(req), id, asset, abort.signal, req.headers.range)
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
