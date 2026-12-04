import { Body, Controller, Delete, Get, Header, Param, Post, Put, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { SessionGuard, type StudioRequest } from '../auth/session';
import { ModelSettings, modelOwner } from './model-settings';

@Controller('api/models')
@UseGuards(SessionGuard)
@Throttle({ default: { limit: 60, ttl: 60_000 } })
export class ModelsController {
  constructor(private readonly models: ModelSettings) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  view(@Req() req: StudioRequest) { return this.models.view(modelOwner(req.studioUser)); }

  @Post()
  add(@Req() req: StudioRequest, @Body() body: unknown) { return this.models.add(modelOwner(req.studioUser), body); }

  @Put('active/:kind')
  select(@Req() req: StudioRequest, @Param('kind') kind: string, @Body() body: { id?: unknown }) {
    return this.models.select(modelOwner(req.studioUser), kind, body?.id);
  }

  @Delete(':id')
  remove(@Req() req: StudioRequest, @Param('id') id: string) { return this.models.remove(modelOwner(req.studioUser), id); }
}
