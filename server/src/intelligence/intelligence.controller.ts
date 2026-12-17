import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpException,
  Logger,
  Optional,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Response } from 'express';
import { SessionGuard, StudioRequest } from '../auth/session';
import { BudgetExceededException } from '../cost/cost.types';
import { modelOwner } from '../llm/model-settings';
import { AiResearchService, ResearchProgressEvent } from './ai-research';
import { defaultOwnerLock, OwnerLock } from './owner-lock';
import { AiAnalysis, clean, Feedback, Hit, query, Query, research, review, safe } from './research';

export type WatchSchedule = {
  enabled: boolean;
  intervalHours: 6 | 12 | 24;
  lastAutoRunAt?: string;
  lastAutoError?: string;
};
export type Watch = Query & { id: string; paused: boolean; schedule?: WatchSchedule };
type Report = Query &
  Awaited<ReturnType<typeof research>> & {
    id: string;
    at: string;
    previous?: string;
    analysis?: AiAnalysis;
  };
export type Idea = Hit & {
  topic: string;
  id?: string;
  kind?: 'source' | 'ai_topic';
  angle?: string;
  audience?: string;
  hook?: string;
  outline?: string[];
  storyDraft?: string;
  riskNote?: string;
  sourceUrls?: { title: string; url: string; platform: string }[];
};
type State = { history: Report[]; tasks: Watch[]; ideas: Idea[]; results: Feedback[] };
type Command = {
  action?: string;
  id?: string;
  topicId?: string;
  query?: Query;
  schedule?: { enabled?: boolean; intervalHours?: number } | null;
  url?: string;
  rows?: Feedback[];
};

function normalizeSchedule(raw: unknown, existing?: WatchSchedule): WatchSchedule | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequestException('定时巡检配置无效');
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec.enabled !== 'boolean') {
    throw new BadRequestException('定时巡检开关须为布尔值');
  }
  const interval = rec.intervalHours ?? existing?.intervalHours ?? 12;
  if (interval !== 6 && interval !== 12 && interval !== 24) {
    throw new BadRequestException('定时巡检间隔仅支持 6 / 12 / 24 小时');
  }
  return {
    enabled: rec.enabled,
    intervalHours: interval,
    ...(existing?.lastAutoRunAt ? { lastAutoRunAt: existing.lastAutoRunAt } : {}),
  };
}

function isDueWatch(task: Watch, nowMs: number): boolean {
  if (task.paused || !task.schedule?.enabled) return false;
  if (!task.schedule.lastAutoRunAt) return true;
  const lastMs = Date.parse(task.schedule.lastAutoRunAt);
  if (!Number.isFinite(lastMs)) return true;
  const intervalHours = task.schedule.intervalHours || 12;
  return nowMs - lastMs >= intervalHours * 3600_000;
}

function load(file: string): State {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    return { history: [], tasks: [], ideas: [], results: [] };
  }
}

function saveState(file: string, s: State) {
  mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID();
  writeFileSync(tmp, JSON.stringify(s), { mode: 0o600, flag: 'wx' });
  renameSync(tmp, file);
}

function fileForOwner(owner: string) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(owner)) {
    throw new BadRequestException('无效用户标识');
  }
  return join(process.env.INTELLIGENCE_DATA_DIR || 'data/intelligence', `${owner}.json`);
}

function fileOf(req: StudioRequest) {
  return fileForOwner(modelOwner(req.studioUser));
}

function view(s: State) {
  return { ...s, review: review(s.results) };
}

@Controller('api/intelligence')
@UseGuards(SessionGuard)
@Throttle({ default: { ttl: 60000, limit: 45 } })
export class IntelligenceController {
  private readonly logger = new Logger(IntelligenceController.name);

  constructor(
    @Optional() private readonly ai?: AiResearchService,
    @Optional() private readonly lock?: OwnerLock,
  ) {}

  private get ownerLock(): OwnerLock {
    return this.lock ?? defaultOwnerLock;
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  get(@Req() req: StudioRequest) {
    return view(load(fileOf(req)));
  }

  private validateRunInput(s: State, b: Command) {
    const task = b?.id ? s.tasks.find((t) => t.id === b.id) : undefined;
    if (b?.id && (!task || task.paused)) throw new BadRequestException('监控已暂停或不存在');
    const q = query((task || b?.query) as Query);
    return { task, q };
  }

  private async executeRun(
    req: StudioRequest,
    b: Command,
    onProgress?: (event: ResearchProgressEvent) => void,
    signal?: AbortSignal,
  ) {
    return this.executeRunForOwner(modelOwner(req.studioUser), b, onProgress, signal);
  }

  private async executeRunForOwner(
    owner: string,
    b: Command,
    onProgress?: (event: ResearchProgressEvent) => void,
    signal?: AbortSignal,
  ) {
    const file = fileForOwner(owner);
    const { task, q } = await this.ownerLock.run(owner, () => {
      const s = load(file);
      return this.validateRunInput(s, b);
    });
    const reportId = randomUUID();

    const batch = this.ai
      ? await this.ai.run(q, owner, { signal, taskId: reportId, onProgress })
      : await research(q, { signal });

    onProgress?.({ stage: 'save', message: '正在保存研究报告…' });
    return this.ownerLock.run(owner, () => {
      const s = load(file);
      if (task && !s.tasks.some((t) => t.id === task.id && !t.paused)) {
        throw new BadRequestException('监控已暂停或不存在');
      }

      const prev = s.history.find(
        (r) => JSON.stringify(query(r)) === JSON.stringify(q) && r.sources.some((x) => !x.error),
      );
      for (const h of batch.hits) {
        if (!prev?.sources.some((x) => x.platform === h.platform && !x.error)) continue;
        const prior = prev.hits.find((p) => p.url === h.url);
        h.fresh = !prior;
        if (prior?.metric && h.metric && /^\d+/.test(h.metric) && /^\d+/.test(prior.metric)) {
          h.change = parseInt(h.metric) - parseInt(prior.metric);
        }
      }

      s.history.unshift({ ...q, ...batch, at: new Date().toISOString(), id: reportId, previous: prev?.at });
      s.history = s.history.slice(0, 30);
      saveState(file, s);
      return { state: view(s), reportId };
    });
  }

  async runDueScheduledWatchesForOwner(owner: string, nowMs = Date.now()): Promise<number> {
    const file = fileForOwner(owner);
    const dueIds = await this.ownerLock.run(owner, () => {
      const s = load(file);
      return s.tasks.filter((t) => isDueWatch(t, nowMs)).map((t) => t.id);
    });
    if (!dueIds.length) return 0;

    let executed = 0;
    for (const id of dueIds) {
      const stillDue = await this.ownerLock.run(owner, () => {
        const s = load(file);
        const t = s.tasks.find((item) => item.id === id);
        return Boolean(t && isDueWatch(t, nowMs));
      });
      if (!stillDue) continue;

      let autoError: string | undefined;
      try {
        await this.executeRunForOwner(owner, { action: 'run', id });
      } catch (error) {
        if (error instanceof BudgetExceededException || error instanceof HttpException) {
          autoError = error.message;
        } else {
          this.logger.warn('监控定时巡检执行失败');
          autoError = '定时巡检执行失败，请稍后检查配置或模型状态';
        }
      }

      executed++;
      const runAtIso = new Date(nowMs).toISOString();
      await this.ownerLock.run(owner, () => {
        const s = load(file);
        const t = s.tasks.find((item) => item.id === id);
        if (!t?.schedule) return;
        t.schedule.lastAutoRunAt = runAtIso;
        if (autoError) {
          t.schedule.lastAutoError = autoError;
        } else {
          delete t.schedule.lastAutoError;
        }
        saveState(file, s);
      });
    }
    return executed;
  }

  @Post('stream')
  async stream(@Req() req: StudioRequest, @Body() b: Command, @Res() res: Response): Promise<void> {
    const owner = modelOwner(req.studioUser);
    await this.ownerLock.run(owner, () => {
      const initial = load(fileForOwner(owner));
      this.validateRunInput(initial, b);
    });

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) abort.abort();
    });
    const send = (event: string, data: unknown): void => {
      if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n');
    }, 15_000);

    try {
      const result = await this.executeRun(
        req,
        b,
        (ev) => send('progress', ev),
        abort.signal,
      );
      if (!abort.signal.aborted) {
        send('done', result);
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        if (error instanceof BudgetExceededException) {
          send('error', { code: 'budget_exceeded', message: error.message });
        } else if (error instanceof HttpException) {
          send('error', { code: 'bad_request', message: error.message });
        } else {
          this.logger.warn('情报流式研究失败');
          send('error', { code: 'research_failed', message: '研究任务未能完成，请稍后重试' });
        }
      }
    } finally {
      clearInterval(heartbeat);
      res.end();
    }
  }

  @Post()
  async update(@Req() req: StudioRequest, @Body() b: Command) {
    if (b?.action === 'run') {
      const { state } = await this.executeRun(req, b);
      return state;
    }
    const owner = modelOwner(req.studioUser);
    const file = fileForOwner(owner);
    return this.ownerLock.run(owner, () => {
      const s = load(file);
      const task = s.tasks.find((t) => t.id === b?.id);
      switch (b?.action) {
        case 'watch': {
          const q = query(b.query as Query);
          if (s.tasks.some((t) => JSON.stringify(query(t)) === JSON.stringify(q)))
            throw new BadRequestException('已有相同监控');
          if (s.tasks.length >= 100) throw new BadRequestException('监控已达 100 条');
          const schedule = normalizeSchedule(b.schedule);
          s.tasks.unshift({
            ...q,
            id: randomUUID(),
            paused: false,
            ...(schedule ? { schedule } : {}),
          });
          break;
        }
        case 'update_watch': {
          if (!task) throw new BadRequestException('找不到监控');
          const q = query(b.query as Query);
          if (s.tasks.some((t) => t.id !== task.id && JSON.stringify(query(t)) === JSON.stringify(q)))
            throw new BadRequestException('已有相同监控');
          const schedule =
            b.schedule === undefined ? task.schedule : normalizeSchedule(b.schedule, task.schedule);
          task.topic = q.topic;
          task.days = q.days;
          task.deep = q.deep;
          task.platforms = q.platforms;
          task.account = q.account;
          task.mode = q.mode;
          if (schedule) task.schedule = schedule;
          else delete task.schedule;
          break;
        }
        case 'toggle':
        case 'remove':
          if (!task) throw new BadRequestException('找不到监控');
          if (b.action === 'toggle') task.paused = !task.paused;
          else s.tasks = s.tasks.filter((t) => t.id !== task.id);
          break;
        case 'save': {
          const r = s.history.find((r) => r.id === b.id);
          const hit = r?.hits.find((h) => h.url === b.url);
          if (!hit || !r) throw new BadRequestException('找不到来源');
          if (s.ideas.length >= 500) throw new BadRequestException('选题已达 500 条');
          if (!s.ideas.some((h) => h.kind !== 'ai_topic' && h.url === hit.url)) {
            s.ideas.unshift({ ...hit, kind: 'source', topic: r.topic });
          }
          break;
        }
        case 'save_topic': {
          const r = s.history.find((r) => r.id === b.id);
          const card = r?.analysis?.topics.find((t) => t.id === b.topicId);
          if (!r || !card) throw new BadRequestException('找不到选题卡片');
          if (s.ideas.length >= 500) throw new BadRequestException('选题已达 500 条');
          const ideaId = `topic:${r.id}:${card.id}`;
          if (!s.ideas.some((h) => h.id === ideaId)) {
            const sourceUrls = card.sourceIds
              .map((sid) => r.hits[sid - 1])
              .filter((h): h is Hit => Boolean(h))
              .map((h) => ({ title: h.title, url: h.url, platform: h.platform }));
            s.ideas.unshift({
              id: ideaId,
              kind: 'ai_topic',
              topic: r.topic,
              title: card.title,
              url: sourceUrls[0]?.url || '',
              date: r.at,
              platform: 'AI 选题',
              author: '',
              angle: card.angle,
              audience: card.audience,
              hook: card.hook,
              outline: card.outline,
              storyDraft: card.storyDraft,
              riskNote: card.riskNote,
              sourceUrls,
            });
          }
          break;
        }
        case 'unsave':
          if (b.id) {
            s.ideas = s.ideas.filter((h) => h.id !== b.id);
          } else {
            s.ideas = s.ideas.filter((h) => !(h.kind !== 'ai_topic' && h.url === b.url));
          }
          break;
        case 'feedback': {
          if (!Array.isArray(b.rows) || !b.rows.length || b.rows.length > 200)
            throw new BadRequestException('每次导入 1 至 200 行');
          for (const row of b.rows) {
            const url = safe(clean(row?.url, 1500));
            const { views, likes, date } = row;
            if (
              !url ||
              !Number.isSafeInteger(views) ||
              !Number.isSafeInteger(likes) ||
              likes < 0 ||
              views < likes ||
              !/^\d{4}-\d\d-\d\d$/.test(date) ||
              !(Date.parse(date) <= Date.now() + 86400000) ||
              new Date(date).toISOString().slice(0, 10) !== date
            )
              throw new BadRequestException('请检查作品网址、发布日期、播放量和点赞数');
            s.results = s.results.filter((r) => r.url !== url);
            s.results.unshift({
              url,
              views,
              likes,
              date,
              topic: clean(row.topic, 80),
              platform: clean(row.platform, 40),
            });
          }
          if (s.results.length > 3000) throw new BadRequestException('作品已达 3000 条');
          break;
        }
        default:
          throw new BadRequestException('操作无效');
      }
      saveState(file, s);
      return view(s);
    });
  }
}
