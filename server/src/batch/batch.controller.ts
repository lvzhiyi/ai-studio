import { BadRequestException, Body, Controller, Delete, Get, Headers, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { SessionGuard, type StudioRequest } from '../auth/session';
import { extractIdempotencyKey } from '../vlog/idempotency.store';
import { record, scopeOf } from '../vlog/vlog-prompt';
import { BatchService } from './batch.service';

@Controller('api/batches')
@UseGuards(SessionGuard)
@Throttle({ default: { limit: 120, ttl: 60_000 } })
export class BatchController {
  constructor(private readonly batches: BatchService) {}

  @Get()
  list(
    @Req() req: StudioRequest,
    @Query('kind') kind?: string,
    @Query('status') status?: string,
  ) {
    return this.batches.list(scopeOf(req), { kind, status });
  }

  @Post()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  create(
    @Req() req: StudioRequest,
    @Headers('idempotency-key') idempotencyHeader: string | undefined,
    @Body() body: unknown,
  ) {
    const idempotencyKey = extractIdempotencyKey(idempotencyHeader, body);
    return this.batches.create(scopeOf(req), body, idempotencyKey);
  }

  @Get(':id')
  detail(@Req() req: StudioRequest, @Param('id') id: string) {
    return this.batches.get(scopeOf(req), id);
  }

  @Post(':id/retry-failed')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  retryFailed(
    @Req() req: StudioRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const fields = body === undefined ? {} : record(body);
    let itemIds: string[] | undefined;
    if (fields.itemIds !== undefined) {
      if (!Array.isArray(fields.itemIds) || fields.itemIds.some((item) => typeof item !== 'string' || !item.trim())) {
        throw new BadRequestException('itemIds 须为字符串数组');
      }
      itemIds = fields.itemIds.map((item) => item.trim());
    }
    return this.batches.retryFailed(scopeOf(req), id, itemIds);
  }

  @Delete(':id')
  remove(@Req() req: StudioRequest, @Param('id') id: string) {
    return this.batches.remove(scopeOf(req), id);
  }
}
