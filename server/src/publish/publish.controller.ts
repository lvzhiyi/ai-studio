import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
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
import { record, scopeOf } from '../vlog/vlog-prompt';
import { PublishScheduleService } from './publish-schedule.service';
import { PublishService } from './publish.service';
import type {
  AdaptCopyRequest,
  AdaptMediaRequest,
  CreatePublishAccountRequest,
  CreatePublishPackRequest,
  PublishCoverRatio,
  UpdatePublishAccountRequest,
  UpdateVariantRequest,
} from './publish.types';
import { normalizePlatform } from './platform-spec.validator';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

@Controller('api/publish')
@UseGuards(SessionGuard)
@Throttle({ default: { limit: 120, ttl: 60_000 } })
export class PublishController {
  constructor(
    private readonly publish: PublishService,
    private readonly schedule: PublishScheduleService,
  ) {}

  @Get('specs')
  specs() {
    return { items: this.publish.listSpecs() };
  }

  @Get('cover-avatars')
  async coverAvatars() {
    return { items: await this.publish.listCoverAvatars() };
  }

  @Get('cover-avatars/:presetId')
  async coverAvatar(@Param('presetId') presetId: string, @Res() res: Response) {
    const upstream = await this.publish.getCoverAvatar(presetId);
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    if (!upstream.body) {
      res.status(204).end();
      return;
    }
    const stream = Readable.fromWeb(upstream.body as unknown as Parameters<typeof Readable.fromWeb>[0]);
    await pipeline(stream, res);
  }

  @Get('packs')
  listPacks(
    @Req() req: StudioRequest,
    @Query('sourceKind') sourceKind?: string,
    @Query('platform') platform?: string,
    @Query('status') status?: string,
    @Query('q') q?: string,
  ) {
    return this.publish.listPacks(scopeOf(req), {
      ...(sourceKind && { sourceKind }),
      ...(platform && { platform }),
      ...(status && { status }),
      ...(q && { q }),
    });
  }

  @Get('packs/:id')
  getPack(@Req() req: StudioRequest, @Param('id') id: string) {
    return this.publish.getPack(scopeOf(req), id);
  }

  @Post('packs')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  createPack(@Req() req: StudioRequest, @Body() body: unknown) {
    const fields = record(body);
    const sourceKind = fields.sourceKind;
    if (sourceKind !== 'vlog' && sourceKind !== 'dance_clone' && sourceKind !== 'drama' && sourceKind !== 'explainer') {
      throw new BadRequestException('来源须为口播工坊、Vlog 或动作复刻');
    }
    const projectId = typeof fields.projectId === 'string' ? fields.projectId.trim() : '';
    if (!UUID.test(projectId)) {
      throw new BadRequestException('projectId 格式不正确');
    }
    const episodeId = fields.episodeId === undefined ? undefined : String(fields.episodeId).trim();
    if (episodeId !== undefined && !UUID.test(episodeId)) {
      throw new BadRequestException('episodeId 格式不正确');
    }
    const variantLanguage = fields.variantLanguage === undefined
      ? undefined
      : fields.variantLanguage === 'zh' || fields.variantLanguage === 'en'
        ? fields.variantLanguage
        : (() => { throw new BadRequestException('variantLanguage 仅支持 zh 或 en'); })();

    const platforms = Array.isArray(fields.platforms)
      ? fields.platforms.map(normalizePlatform)
      : undefined;

    const payload: CreatePublishPackRequest = {
      sourceKind,
      projectId,
      ...(episodeId && { episodeId }),
      ...(variantLanguage && { variantLanguage }),
      ...(platforms?.length && { platforms }),
      ...(typeof fields.title === 'string' && fields.title.trim() && { title: fields.title.trim().slice(0, 80) }),
    };
    return this.publish.createPackFromSource(scopeOf(req), payload);
  }

  @Put('packs/:id/cover')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  saveCover(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    return this.publish.saveCover(scopeOf(req), id, record(body));
  }

  @Post('packs/:id/sync-source')
  syncSource(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    const fields = record(body);
    return this.publish.syncSource(scopeOf(req), id, fields.updatedAt, fields.refreshCover === true);
  }

  @Put('packs/:id/master-video')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  uploadVideo(@Req() req: StudioRequest, @Param('id') id: string) {
    if (!req.is('video/mp4') || (req.headers['content-encoding'] ?? 'identity') !== 'identity') {
      throw new BadRequestException('请上传未压缩传输的 MP4 成片');
    }
    const length = req.headers['content-length'];
    return this.publish.uploadVideo(scopeOf(req), id, req, length === undefined ? undefined : Number(length));
  }

  @Delete('packs/:id')
  deletePack(@Req() req: StudioRequest, @Param('id') id: string) {
    return this.publish.deletePack(scopeOf(req), id);
  }

  @Post('packs/:id/variants')
  addVariants(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    const fields = record(body);
    if (!Array.isArray(fields.platforms)) {
      throw new BadRequestException('请传入 platforms 数组');
    }
    return this.publish.addVariants(scopeOf(req), id, fields.platforms);
  }

  @Delete('packs/:id/variants/:variantId')
  removeVariant(
    @Req() req: StudioRequest, @Param('id') id: string, @Param('variantId') variantId: string,
    @Query('updatedAt') updatedAt: string,
  ) {
    return this.publish.removeVariant(scopeOf(req), id, variantId, updatedAt);
  }

  @Put('packs/:id/variants/:variantId')
  updateVariant(
    @Req() req: StudioRequest,
    @Param('id') id: string,
    @Param('variantId') variantId: string,
    @Body() body: unknown,
  ) {
    const fields = record(body) as UpdateVariantRequest;
    return this.publish.updateVariant(scopeOf(req), id, variantId, fields);
  }

  @Post('packs/:id/adapt-copy')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  adaptCopy(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    const fields = body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
    const payload: AdaptCopyRequest = {
      ...(Array.isArray(fields.platforms) && { platforms: fields.platforms.map(normalizePlatform) }),
      ...(typeof fields.hint === 'string' && { hint: fields.hint }),
      ...(typeof fields.overwrite === 'boolean' && { overwrite: fields.overwrite }),
    };
    return this.publish.adaptCopy(scopeOf(req), id, payload);
  }

  @Post('packs/:id/adapt-media')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  adaptMedia(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    const fields = record(body);
    const platform = normalizePlatform(fields.platform);
    const kind = fields.kind;
    if (kind !== undefined && kind !== 'cover' && kind !== 'video' && kind !== 'all') {
      throw new BadRequestException('kind 仅支持 cover、video 或 all');
    }
    const payload: AdaptMediaRequest = {
      platform,
      ...(kind && { kind }),
      ...(typeof fields.ratio === 'string' && { ratio: fields.ratio as PublishCoverRatio }),
      ...(typeof fields.coverTitle === 'string' && { coverTitle: fields.coverTitle }),
      ...(typeof fields.coverSubtitle === 'string' && { coverSubtitle: fields.coverSubtitle }),
      ...(fields.fit === 'contain' || fields.fit === 'cover' ? { fit: fields.fit } : {}),
      ...(typeof fields.force === 'boolean' && { force: fields.force }),
    };
    return this.publish.adaptMedia(scopeOf(req), id, payload);
  }

  @Get('packs/:id/assets/:assetId')
  @Throttle({ default: { limit: 600, ttl: 60_000 } })
  async assetMedia(
    @Req() req: StudioRequest,
    @Res() res: Response,
    @Param('id') id: string,
    @Param('assetId') assetId: string,
    @Query('download') download?: string,
  ) {
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    const timer = setTimeout(() => abort.abort(), 30_000);
    const { asset, upstream } = await this.publish
      .openAssetStream(scopeOf(req), id, assetId, abort.signal, req.headers.range)
      .finally(() => clearTimeout(timer));

    res.status(upstream.status).type(asset.mimeType);
    res.setHeader('Cache-Control', 'private, no-store');
    for (const name of ['content-length', 'content-range', 'accept-ranges']) {
      const value = upstream.headers.get(name);
      if (value) res.setHeader(name, value);
    }
    if (download === '1' && asset.sourceAssetName) {
      res.attachment(asset.sourceAssetName);
    }
    if (upstream.body) {
      await pipeline(Readable.fromWeb(upstream.body), res).catch((error) => {
        if (!res.destroyed) throw error;
      });
    } else {
      res.end();
    }
  }

  @Get('packs/:id/export')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  async exportPack(
    @Req() req: StudioRequest,
    @Res() res: Response,
    @Param('id') id: string,
    @Query('platform') platform?: string,
    @Query('format') format?: string,
  ) {
    const plan = await this.publish.buildExportManifestAndStream(scopeOf(req), id, platform);
    if (format === 'manifest') {
      res.json(plan.manifest);
      return;
    }

    res.status(200);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Cache-Control', 'private, no-store');
    res.attachment(plan.filename);

    const zipStream = plan.createStream();
    res.once('close', () => zipStream.destroy());
    await pipeline(zipStream, res).catch((error) => {
      if (!res.destroyed) throw error;
    });
  }

  @Post('packs/:id/variants/:variantId/confirm-manual')
  confirmManual(
    @Req() req: StudioRequest,
    @Param('id') id: string,
    @Param('variantId') variantId: string,
    @Body() body: unknown,
  ) {
    const fields = body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
    return this.publish.confirmManualPublish(scopeOf(req), id, variantId, {
      ...(fields.externalUrl !== undefined && { externalUrl: fields.externalUrl as string | null }),
      ...(fields.externalPostId !== undefined && { externalPostId: fields.externalPostId as string | null }),
    });
  }

  // ---------------------------------------------------------------- Phase 2: 账号矩阵、排期与提醒
  @Get('accounts')
  listAccounts(@Req() req: StudioRequest, @Query('platform') platform?: string) {
    return this.schedule.listAccounts(scopeOf(req), platform);
  }

  @Post('accounts')
  createAccount(@Req() req: StudioRequest, @Body() body: unknown) {
    const fields = record(body);
    return this.schedule.createAccount(scopeOf(req), fields, fields as unknown as CreatePublishAccountRequest);
  }

  @Put('accounts/:accountId')
  updateAccount(
    @Req() req: StudioRequest,
    @Param('accountId') accountId: string,
    @Body() body: unknown,
  ) {
    const fields = record(body);
    return this.schedule.updateAccount(scopeOf(req), accountId, fields, fields as unknown as UpdatePublishAccountRequest);
  }

  @Delete('accounts/:accountId')
  deleteAccount(@Req() req: StudioRequest, @Param('accountId') accountId: string) {
    return this.schedule.deleteAccount(scopeOf(req), accountId);
  }

  @Post('schedule/check')
  @HttpCode(200)
  checkSchedule(@Req() req: StudioRequest, @Body() body: unknown) {
    const fields = record(body);
    const accountId = typeof fields.accountId === 'string' ? fields.accountId.trim() : '';
    const scheduledAt = typeof fields.scheduledAt === 'string' ? fields.scheduledAt.trim() : '';
    if (!accountId || !scheduledAt) {
      throw new BadRequestException('accountId 与 scheduledAt 不能为空');
    }
    return this.schedule.checkScheduleConflicts(scopeOf(req), {
      accountId,
      scheduledAt,
      ...(typeof fields.excludePackId === 'string' && { excludePackId: fields.excludePackId }),
      ...(typeof fields.excludeVariantId === 'string' && { excludeVariantId: fields.excludeVariantId }),
    });
  }

  @Get('calendar')
  calendar(
    @Req() req: StudioRequest,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('platform') platform?: string,
    @Query('accountId') accountId?: string,
  ) {
    return this.schedule.getCalendar(scopeOf(req), {
      ...(from && { from }),
      ...(to && { to }),
      ...(platform && { platform }),
      ...(accountId && { accountId }),
    });
  }

  @Get('reminders')
  listReminders(@Req() req: StudioRequest, @Query('status') status?: string) {
    return this.schedule.listReminders(scopeOf(req), status);
  }

  @Get('reminders/summary')
  reminderSummary(@Req() req: StudioRequest) {
    return this.schedule.reminderSummary(scopeOf(req));
  }

  @Post('reminders/scan')
  scanReminders(@Req() req: StudioRequest) {
    return this.schedule.scanDueSchedules(new Date(), scopeOf(req));
  }

  @Post('reminders/:reminderId/ack')
  ackReminder(@Req() req: StudioRequest, @Param('reminderId') reminderId: string) {
    return this.schedule.acknowledgeReminder(scopeOf(req), reminderId);
  }

  @Post('reminders/:reminderId/dismiss')
  dismissReminder(@Req() req: StudioRequest, @Param('reminderId') reminderId: string) {
    return this.schedule.dismissReminder(scopeOf(req), reminderId);
  }
}
