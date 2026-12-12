import { BadRequestException, Body, Controller, Get, Header, Post, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { randomUUID } from 'node:crypto';
import { readFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SessionGuard, StudioRequest } from '../auth/session';
import { modelOwner } from '../llm/model-settings';
import { clean, Feedback, Hit, query, Query, research, review, safe } from './research';

type Watch = Query & { id: string; paused: boolean };
type Report = Query & Awaited<ReturnType<typeof research>> & { id: string; at: string; previous?: string };
type State = { history: Report[]; tasks: Watch[]; ideas: (Hit & { topic: string })[]; results: Feedback[] };
type Command = { action: string; id: string; query: Query; url: string; rows: Feedback[] };
function load(file: string): State {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    return { history: [], tasks: [], ideas: [], results: [] };
  }
}
function fileOf(req: StudioRequest) {
  return join(process.env.INTELLIGENCE_DATA_DIR || 'data/intelligence', modelOwner(req.studioUser) + '.json');
}
function view(s: State) {
  return { ...s, review: review(s.results) };
}
@Controller('api/intelligence')
@UseGuards(SessionGuard)
@Throttle({ default: { ttl: 60000, limit: 45 } })
export class IntelligenceController {
  @Get()
  @Header('Cache-Control', 'no-store')
  get(@Req() req: StudioRequest) {
    return view(load(fileOf(req)));
  }
  @Post()
  async update(@Req() req: StudioRequest, @Body() b: Command) {
    const file = fileOf(req);
    let s = load(file);
    const task = s.tasks.find((t) => t.id === b?.id);
    switch (b?.action) {
      case 'run': {
        if (b.id && (!task || task.paused)) throw new BadRequestException('监控已暂停或不存在');
        const q = query(task || b.query);
        const batch = await research(q);
        s = load(file);
        if (task && !s.tasks.some((t) => t.id === task.id && !t.paused))
          throw new BadRequestException('监控已暂停或不存在');
        const prev = s.history.find(
          (r) => JSON.stringify(query(r)) === JSON.stringify(q) && r.sources.some((x) => !x.error),
        );
        for (const h of batch.hits) {
          if (!prev?.sources.some((x) => x.platform === h.platform && !x.error)) continue;
          const prior = prev.hits.find((p) => p.url === h.url);
          h.fresh = !prior;
          if (prior?.metric && h.metric && /^\d+/.test(h.metric) && /^\d+/.test(prior.metric))
            h.change = parseInt(h.metric) - parseInt(prior.metric);
        }
        s.history.unshift({ ...q, ...batch, at: new Date().toISOString(), id: randomUUID(), previous: prev?.at });
        s.history = s.history.slice(0, 30);
        break;
      }
      case 'watch': {
        const q = query(b.query);
        if (s.tasks.some((t) => JSON.stringify(query(t)) === JSON.stringify(q)))
          throw new BadRequestException('已有相同监控');
        if (s.tasks.length >= 100) throw new BadRequestException('监控已达 100 条');
        s.tasks.unshift({ ...q, id: randomUUID(), paused: false });
        break;
      }
      case 'toggle':
      case 'remove':
        if (!task) throw new BadRequestException('找不到监控');
        if (b.action === 'toggle') task.paused = !task.paused;
        else s.tasks = s.tasks.filter((t) => t.id !== task.id);
        break;
      case 'save': {
        const r = s.history.find((r) => r.id === b.id),
          hit = r?.hits.find((h) => h.url === b.url);
        if (!hit || !r) throw new BadRequestException('找不到来源');
        if (s.ideas.length >= 500) throw new BadRequestException('选题已达 500 条');
        if (!s.ideas.some((h) => h.url === hit.url)) s.ideas.unshift({ ...hit, topic: r.topic });
        break;
      }
      case 'unsave':
        s.ideas = s.ideas.filter((h) => h.url !== b.url);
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
    mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
    const tmp = file + '.' + randomUUID();
    writeFileSync(tmp, JSON.stringify(s), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, file);
    return view(s);
  }
}
