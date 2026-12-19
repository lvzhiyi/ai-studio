import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { SessionGuard, type StudioRequest } from '../auth/session';
import { scopeOf } from '../vlog/vlog-prompt';
import type { LiveLayout } from './explainer.types';
import { LivePhoneService } from './live-phone';
import { LiveProductionService } from './live-production.service';

@Controller('api/explainer/:id/live')
@UseGuards(SessionGuard)
@Throttle({ default: { limit: 30, ttl: 60_000 } })
export class LiveProductionController {
  constructor(private readonly live: LiveProductionService, private readonly phone: LivePhoneService) {}

  @Post('phone')
  open(@Req() req: StudioRequest, @Param('id') id: string, @Body() input: Record<string, unknown>) {
    return this.live.openPhone(scopeOf(req), id, input);
  }

  @Get('phone/:sessionId')
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  status(@Req() req: StudioRequest, @Param('id') id: string, @Param('sessionId') sessionId: string) {
    return this.phone.status(scopeOf(req), id, sessionId);
  }

  @Delete('phone/:sessionId')
  async close(@Req() req: StudioRequest, @Param('id') id: string, @Param('sessionId') sessionId: string) {
    await this.phone.close(scopeOf(req), id, sessionId);
    return { closed: true };
  }

  @Put('takes/:slot')
  upload(@Req() req: StudioRequest, @Param('id') id: string, @Param('slot') slot: string,
    @Query() query: Record<string, unknown>) {
    const mime = String(req.headers['content-type'] || '').split(';', 1)[0].trim();
    return this.live.record(scopeOf(req), id, slot, query, { body: req.body, mime });
  }

  @Post('takes/:slot/reprocess')
  reprocess(@Req() req: StudioRequest, @Param('id') id: string, @Param('slot') slot: string,
    @Body() input: Record<string, unknown>) {
    return this.live.record(scopeOf(req), id, slot, input);
  }

  @Post('render')
  render(@Req() req: StudioRequest, @Param('id') id: string, @Body('layout') layout: LiveLayout,
    @Body('studio') studio?: unknown) {
    return this.live.render(scopeOf(req), id, layout, studio);
  }
}
