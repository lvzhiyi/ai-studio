import { BadRequestException, Body, Controller, Delete, Get, Logger, NotFoundException, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { setTimeout as delay } from 'node:timers/promises';
import type { Response } from 'express';
import { CreateRunDto, PreviewRunDto, RetryRunDto } from './run.dto';
import { RunInput, RunStore } from './run-store';
import { pipeRun } from './run-sse';
import { RunWorker } from './run-worker';
import { SessionGuard, type StudioRequest } from '../auth/session';
import { StudioEngineAdapter } from './studio-engine.adapter';

@Controller('runs')
@UseGuards(SessionGuard)
export class RunController {
  private readonly logger = new Logger(RunController.name);

  constructor(
    private readonly store: RunStore,
    private readonly worker: RunWorker,
    private readonly engine: StudioEngineAdapter,
  ) {}

  @Post()
  create(@Body() body: CreateRunDto, @Req() req: StudioRequest) {
    if (req.studioUser && (body.file || body.step)) throw new BadRequestException('托管项目使用独立分镜，生成需先确认');
    if (body.file?.toLowerCase().startsWith('agent-run-')) throw new BadRequestException('该文件名前缀由系统保留');
    const run = this.store.create(toInput(body), body.requestId?.toLowerCase(), req.studioUser);
    this.worker.tick();
    return run;
  }

  @Get(':id')
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  get(@Param('id') id: string, @Req() req: StudioRequest) {
    return this.worker.reconcile(this.requireRun(id, req.studioUser));
  }

  @Delete(':id')
  async remove(@Param('id') id: string, @Req() req: StudioRequest) {
    const run = this.requireRun(id, req.studioUser);
    if (run.status !== 'succeeded' || run.file !== `agent-run-${id}.json`) throw new NotFoundException();
    await this.store.remove(id, () => this.engine.deleteProject(run.file, this.worker.shutdownSignal));
    return { deleted: true };
  }

  @Post(':id/retry')
  retry(@Param('id') id: string, @Body() body: RetryRunDto, @Req() req: StudioRequest) {
    this.requireRun(id, req.studioUser);
    this.store.retryDraft(id, body.retryOf);
    this.worker.tick();
    return this.requireRun(id, req.studioUser);
  }

  @Post(':id/preview')
  preview(@Param('id') id: string, @Body() body: PreviewRunDto, @Req() req: StudioRequest) {
    this.requireRun(id, req.studioUser);
    const run = this.store.requestPreview(id, body.retryOf);
    this.worker.tick();
    return run;
  }

  @Post(':id/stream')
  stream(@Param('id') id: string, @Res() res: Response, @Req() req: StudioRequest): Promise<void> {
    this.requireRun(id, req.studioUser);
    return pipeRun(res, this.logger, 15_000, async (send, subscription) => {
      const signal = AbortSignal.any([subscription, this.worker.shutdownSignal]);
      let sent = 0;
      send('status', { status: 'running' });
      while (!signal.aborted) {
        const run = this.requireRun(id, req.studioUser);
        for (const tool of run.tools.slice(sent)) send('tool', { ...tool, phase: 'end' });
        sent = run.tools.length;
        if (run.status === 'failed') {
          send('error', { code: run.errorCode });
          return;
        }
        if (run.status === 'succeeded') {
          const { file, shotCount, job, storyboard } = run;
          send('result', { file, shotCount, job, storyboard });
          send('done', { status: 'succeeded' });
          return;
        }
        await delay(200, undefined, { signal }).catch(() => {});
      }
    });
  }

  private requireRun(id: string, owner?: string) {
    const run = this.store.owned(id, owner);
    if (!run) throw new NotFoundException();
    return run;
  }
}

function toInput(body: CreateRunDto): RunInput {
  return {
    story: body.story,
    characters: (body.characters ?? []).map((character) => ({
      name: character.name,
      appearance: character.appearance,
      outfit: character.outfit,
      personality: character.personality,
    })),
    title: body.title?.trim() || '未命名',
    file: body.file?.trim() || '',
    step: body.step,
  };
}
