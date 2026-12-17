import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { SessionGuard, StudioRequest } from '../auth/session';
import { modelOwner } from '../llm/model-settings';
import { RadarService } from './radar.service';
import { RadarState } from './radar.types';

type RefreshBody = { track?: unknown };
type IngestBody = { items?: unknown };
type RemoveExternalBody = { id?: unknown };

@Controller('api/intelligence/radar')
@UseGuards(SessionGuard)
@Throttle({ default: { ttl: 60000, limit: 30 } })
export class RadarController {
  constructor(private readonly radar: RadarService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  get(@Req() req: StudioRequest): RadarState {
    return this.radar.getState(modelOwner(req.studioUser));
  }

  @Post('refresh')
  async refresh(@Req() req: StudioRequest, @Body() body: RefreshBody): Promise<RadarState> {
    const track = body?.track;
    if (typeof track !== 'string' || !track.trim()) {
      throw new BadRequestException('请选择有效的雷达赛道');
    }
    return this.radar.refresh(modelOwner(req.studioUser), track.trim());
  }

  @Post('ingest')
  ingest(@Req() req: StudioRequest, @Body() body: IngestBody): RadarState {
    return this.radar.ingestExternal(modelOwner(req.studioUser), body?.items);
  }

  @Post('remove-external')
  removeExternal(@Req() req: StudioRequest, @Body() body: RemoveExternalBody): RadarState {
    if (typeof body?.id !== 'string' || !body.id.trim()) {
      throw new BadRequestException('请提供要删除的条目 ID');
    }
    return this.radar.removeExternal(modelOwner(req.studioUser), body.id);
  }

  @Post('tracks')
  async saveTrack(@Req() req: StudioRequest, @Body() body: unknown): Promise<RadarState> {
    return this.radar.saveCustomTrack(modelOwner(req.studioUser), body);
  }

  @Delete('tracks/:id')
  async deleteTrack(@Req() req: StudioRequest, @Param('id') id: string): Promise<RadarState> {
    return this.radar.deleteCustomTrack(modelOwner(req.studioUser), id);
  }

  @Post('schedule')
  async saveSchedule(@Req() req: StudioRequest, @Body() body: unknown): Promise<RadarState> {
    return this.radar.saveSchedule(modelOwner(req.studioUser), body);
  }
}
