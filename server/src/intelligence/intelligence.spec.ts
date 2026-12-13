import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Response as ExpressResponse } from 'express';
import { BudgetExceededException } from '../cost/cost.types';
import { LlmService, UpstreamError } from '../llm/llm.service';
import { AiResearchService } from './ai-research';
import { IntelligenceController } from './intelligence.controller';
import { StudioRequest } from '../auth/session';
import { query } from './research';

const prev = process.env.INTELLIGENCE_DATA_DIR;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'studio-intel-'));
  process.env.INTELLIGENCE_DATA_DIR = dir;
});

afterEach(() => {
  jest.restoreAllMocks();
  if (prev === undefined) delete process.env.INTELLIGENCE_DATA_DIR;
  else process.env.INTELLIGENCE_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

function createController(llm?: Partial<Pick<LlmService, 'streamText'>>) {
  const ai = new AiResearchService(llm as LlmService | undefined);
  return new IntelligenceController(ai);
}

describe('IntelligenceController 与 AiResearchService', () => {
  test('无 AI 服务时向后兼容：去重、跟踪变化、来源失败、暂停和账号隔离', async () => {
    const controller = new IntelligenceController();
    const req = {} as StudioRequest;
    const send = (body: object) => controller.update(req, body as Parameters<IntelligenceController['update']>[1]);

    const q = { topic: 'AI', platforms: ['Hacker News', 'Bluesky'], days: 7 };
    const s = await send({ action: 'watch', query: q });
    const id = s.tasks[0].id;
    let points = 2;
    jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('bsky')) return new Response('', { status: 403 });
      const hit = { objectID: '1', title: 'AI story', author: 'user', created_at: new Date().toISOString(), points };
      return Response.json({ hits: [hit, hit, { ...hit, objectID: '2', title: 'old', created_at: '2000-01-01' }] });
    });
    const r = (await send({ action: 'run', id })).history[0];
    expect(r.hits).toHaveLength(1);
    expect(r.sources[0].error).toContain('403');
    points = 5;
    expect((await send({ action: 'run', id })).history[0].hits[0]).toMatchObject({ fresh: false, change: 3 });
    expect((await send({ action: 'save', id: r.id, url: r.hits[0].url })).ideas).toHaveLength(1);
    expect(controller.get({ studioUser: 'other' } as StudioRequest).ideas).toHaveLength(0);
    await send({ action: 'toggle', id });
    await expect(send({ action: 'run', id })).rejects.toThrow();
  });

  test('批量反馈按网址更新、合并计算、拒绝不合法数据', async () => {
    const controller = new IntelligenceController();
    const req = {} as StudioRequest;
    const send = (body: object) => controller.update(req, body as Parameters<IntelligenceController['update']>[1]);

    const a = { topic: 'AI', platform: 'X', views: 100, likes: 3, date: '2025-01-01', url: 'https://example.org/1' };
    const b = { ...a, topic: 'Vlog', likes: 5, url: 'https://example.org/2' };
    expect((await send({ action: 'feedback', rows: [a, b] })).review[0].topic).toBe('Vlog');
    const next = await send({ action: 'feedback', rows: [{ ...a, likes: 8 }] });
    expect(next.review[0]).toMatchObject({ topic: 'AI', rate: 0.08, count: 1 });
    await expect(send({ action: 'feedback', rows: [{ ...a, url: 'javascript:alert(1)' }] })).rejects.toThrow();
  });

  test('AI 5 阶段流水线：查询规划、相关性过滤、正文阅读、结构化报告与 save_topic/unsave', async () => {
    const streamText = jest.fn()
      // Stage 1: planQueries
      .mockImplementationOnce(async function* () {
        yield '```json\n{"queries": ["AI 医疗", "AI healthcare"]}\n```';
      })
      // Stage 3: filterRelevance (保留第 1 条，过滤第 2 条无关内容)
      .mockImplementationOnce(async function* () {
        yield '{"keep": [1]}';
      })
      // Stage 5: synthesizeReport (包含越界 sourceId=99 测试清洗)
      .mockImplementationOnce(async function* () {
        yield JSON.stringify({
          summary: 'AI 医疗在影像筛查方面加速落地[1]。',
          findings: [
            { point: '三甲医院落地提速', detail: '辅助阅片减少漏诊[1]。', sourceIds: [1, 99] },
          ],
          topics: [
            {
              title: 'AI 能看懂你的体检报告吗？',
              angle: '避坑与真实能力边界',
              audience: '关心体检的上班族',
              hook: '把体检报告丢给 AI，它真能查出隐患吗？',
              outline: ['误区导入', '医院实际用法', '个人使用建议'],
              storyDraft: '最近不少人习惯把体检单拍给大模型看，但三甲医院的 AI 辅助系统到底怎么用？今天拆解三个真实边界。',
              riskNote: '不能替代执业医师诊断。',
              sourceIds: [1, 0, 99],
            },
          ],
        });
      });

    const ai = new AiResearchService({ streamText } as unknown as LlmService);
    const controller = new IntelligenceController(ai);
    const req = {} as StudioRequest;

    jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
      const s = String(url);
      if (s.includes('hn.algolia.com')) {
        return Response.json({
          hits: [
            { objectID: '101', title: 'AI 医疗影像系统在三甲医院上线', author: 'doc', created_at: new Date().toISOString(), points: 88 },
            { objectID: '102', title: '无关的 TikTok 舞蹈挑战赛', author: 'dance', created_at: new Date().toISOString(), points: 10 },
          ],
        });
      }
      return new Response('', { status: 404 });
    });

    const events: string[] = [];
    const readArticlesFn = jest.fn(async (hits) => {
      const m = new Map();
      m.set(hits[0].url, {
        fullText: '三甲医院部署多模态影像大模型，临床初筛效率提升。',
        excerpt: '三甲医院部署多模态影像大模型。',
      });
      return m;
    });

    const q = query({
      topic: 'AI 医疗有哪些最新落地，适合拍什么视频？',
      days: 30,
      deep: false,
      platforms: ['Hacker News'],
      account: '',
      mode: 'video_topics',
    });

    const direct = await ai.run(q, 'local', {
      onProgress: (ev) => events.push(ev.stage),
      readArticlesFn,
    });
    expect(events).toContain('plan');
    expect(events).toContain('search');
    expect(events).toContain('filter');
    expect(events).toContain('read');
    expect(events).toContain('synthesize');
    expect(direct.hits).toHaveLength(1);
    expect(direct.hits[0].contentStatus).toBe('full');
    expect(direct.analysis.status).toBe('ai');
    expect(direct.analysis.filteredOutCount).toBe(1);
    expect(direct.analysis.articlesReadCount).toBe(1);
    expect(direct.analysis.findings[0].sourceIds).toEqual([1]);
    expect(direct.analysis.topics[0].sourceIds).toEqual([1]);

    // 再测 controller save_topic 与 unsave(按 id)
    jest.spyOn(ai, 'run').mockResolvedValueOnce(direct);
    const afterRun = await controller.update(req, { action: 'run', query: q });
    const reportId = afterRun.history[0].id;
    const saved = await controller.update(req, { action: 'save_topic', id: reportId, topicId: 't1' });
    expect(saved.ideas).toHaveLength(1);
    expect(saved.ideas[0]).toMatchObject({
      kind: 'ai_topic',
      title: direct.analysis.topics[0].title,
      storyDraft: direct.analysis.topics[0].storyDraft,
    });

    // 收藏原始来源互不冲突
    const withSource = await controller.update(req, { action: 'save', id: reportId, url: direct.hits[0].url });
    expect(withSource.ideas).toHaveLength(2);

    // 按 id 取消收藏只删除 AI 选题卡
    const afterUnsave = await controller.update(req, { action: 'unsave', id: saved.ideas[0].id });
    expect(afterUnsave.ideas).toHaveLength(1);
    expect(afterUnsave.ideas[0].kind).toBe('source');
  });

  test('无模型或上游异常时诚实降级，BudgetExceededException 直接向上抛出', async () => {
    jest.spyOn(global, 'fetch').mockImplementation(async () =>
      Response.json({
        hits: [{ objectID: '1', title: 'AI 医疗进展', author: 'a', created_at: new Date().toISOString(), points: 10 }],
      }),
    );

    const q = query({ topic: 'AI 医疗', days: 7, deep: false, platforms: ['Hacker News'], account: '', mode: 'industry_brief' });

    // 1. 无可用文字模型（streamText 返回 null）
    const aiNoModel = new AiResearchService({ streamText: () => null } as unknown as LlmService);
    const resFallback = await aiNoModel.run(q, 'local', { readArticlesFn: async () => new Map() });
    expect(resFallback.hits).toHaveLength(1);
    expect(resFallback.analysis.status).toBe('fallback');
    expect(resFallback.analysis.fallbackReason).toContain('未配置可用文字模型');

    // 2. 上游报错降级
    const aiUpstreamErr = new AiResearchService({
      streamText: () =>
        (async function* () {
          throw new UpstreamError(502);
        })(),
    } as unknown as LlmService);
    const resErr = await aiUpstreamErr.run(q, 'local', { readArticlesFn: async () => new Map() });
    expect(resErr.analysis.status).toBe('fallback');
    expect(resErr.analysis.fallbackReason).toContain('502');

    // 3. 预算熔断异常透传
    const aiBudget = new AiResearchService({
      streamText: () =>
        (async function* () {
          throw new BudgetExceededException('日预算已达上限', 'daily', 10, 10);
        })(),
    } as unknown as LlmService);
    await expect(aiBudget.run(q, 'local', { readArticlesFn: async () => new Map() })).rejects.toThrow('日预算已达上限');
  });

  test('POST /api/intelligence/stream 推送 progress/done/error SSE 事件并支持连接关闭中止', async () => {
    const controller = createController({ streamText: () => null });
    jest.spyOn(global, 'fetch').mockImplementation(async () =>
      Response.json({
        hits: [{ objectID: '1', title: 'AI Story', author: 'a', created_at: new Date().toISOString(), points: 9 }],
      }),
    );

    const makeMockRes = () => {
      const chunks: string[] = [];
      const closeHandlers: Array<() => void> = [];
      const res = {
        writableFinished: false,
        writableEnded: false,
        status: jest.fn().mockReturnThis(),
        setHeader: jest.fn(),
        flushHeaders: jest.fn(),
        on: jest.fn((ev: string, cb: () => void) => {
          if (ev === 'close') closeHandlers.push(cb);
        }),
        write: jest.fn((chunk: string) => {
          chunks.push(chunk);
          return true;
        }),
        end: jest.fn(() => {
          res.writableEnded = true;
          res.writableFinished = true;
        }),
      };
      return { res, chunks, triggerClose: () => closeHandlers.forEach((cb) => cb()) };
    };

    const { res, chunks } = makeMockRes();
    await controller.stream(
      {} as StudioRequest,
      { action: 'run', query: { topic: 'AI', days: 7, deep: false, platforms: ['Hacker News'], account: '' } },
      res as unknown as ExpressResponse,
    );
    const output = chunks.join('');
    expect(output).toContain('event: progress');
    expect(output).toContain('event: done');
    expect(res.end).toHaveBeenCalled();

    // 预算超出时推送 event: error
    const budgetController = new IntelligenceController({
      run: jest.fn().mockRejectedValue(new BudgetExceededException('超出预算', 'daily', 5, 5)),
    } as unknown as AiResearchService);
    const errRes = makeMockRes();
    await budgetController.stream(
      {} as StudioRequest,
      { action: 'run', query: { topic: 'AI', days: 7, deep: false, platforms: ['Hacker News'], account: '' } },
      errRes.res as unknown as ExpressResponse,
    );
    expect(errRes.chunks.join('')).toContain('event: error');
    expect(errRes.chunks.join('')).toContain('budget_exceeded');

    // 客户端断开时中止 signal
    let capturedSignal: AbortSignal | undefined;
    const closeRes = makeMockRes();
    const slowController = new IntelligenceController({
      run: jest.fn(
        (_q, _o, opts) =>
          new Promise((_, reject) => {
            capturedSignal = opts?.signal;
            opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
            setTimeout(() => closeRes.triggerClose(), 10);
          }),
      ),
    } as unknown as AiResearchService);
    await slowController.stream(
      {} as StudioRequest,
      { action: 'run', query: { topic: 'AI', days: 7, deep: false, platforms: ['Hacker News'], account: '' } },
      closeRes.res as unknown as ExpressResponse,
    );
    expect(capturedSignal?.aborted).toBe(true);
    expect(closeRes.chunks.join('')).not.toContain('event: done');

    // 参数不合法时在 flush 前抛 BadRequestException
    await expect(
      controller.stream(
        {} as StudioRequest,
        { action: 'run', query: { topic: '', days: 7, deep: false, platforms: ['Hacker News'], account: '' } },
        makeMockRes().res as unknown as ExpressResponse,
      ),
    ).rejects.toThrow();
  });

  test('research 多平台解析（Google 新闻 / YouTube / Bluesky）与参数校验', async () => {
    const nowIso = new Date().toISOString();
    const nowRfc = new Date().toUTCString();
    jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
      const s = String(url);
      if (s.includes('news.google.com')) {
        return new Response(
          `<rss><channel><item><title>AI &amp; 医疗</title><link>https://example.org/news?utm_source=x</link><pubDate>${nowRfc}</pubDate><source>新华社</source></item></channel></rss>`,
          { status: 200 },
        );
      }
      if (s.includes('youtube.com')) {
        return new Response(
          `<feed><entry><title>AI 医疗视频</title><published>${nowIso}</published><name>TechChannel</name><yt:videoId>vid123</yt:videoId><media:statistics views="1200"/></entry></feed>`,
          { status: 200 },
        );
      }
      if (s.includes('bsky.app')) {
        return Response.json({
          posts: [
            {
              record: { text: 'AI health post', createdAt: nowIso },
              author: { handle: 'alice.bsky.social' },
              uri: 'at://did:plc:1/app.bsky.feed.post/abc',
              likeCount: 15,
            },
          ],
        });
      }
      return new Response('', { status: 404 });
    });

    const controller = new IntelligenceController();
    const req = {} as StudioRequest;
    const res = await controller.update(req, {
      action: 'run',
      query: {
        topic: 'AI',
        days: 30,
        deep: false,
        platforms: ['Google 新闻', 'YouTube', 'Bluesky', 'TikTok'],
        account: 'UC1234567890123456789012',
      },
    });
    const r = res.history[0];
    expect(r.hits.some((h) => h.platform === 'YouTube' && h.metric === '1200 播放')).toBe(true);
    expect(r.hits.some((h) => h.platform === 'Bluesky' && h.metric === '15 赞')).toBe(true);
    expect(r.hits.some((h) => h.url === 'https://example.org/news')).toBe(true);

    // 校验各种非法输入与控制分支
    expect(() => query({ topic: 'AI', days: 99, deep: false, platforms: ['Hacker News'], account: '' })).toThrow();
    expect(() =>
      query({
        topic: 'AI',
        days: 7,
        deep: false,
        platforms: ['Hacker News'],
        account: '',
        mode: 'invalid' as 'video_topics',
      }),
    ).toThrow();
    await expect(controller.update(req, { action: 'unknown' })).rejects.toThrow();
    await expect(controller.update(req, { action: 'save_topic', id: 'none', topicId: 't1' })).rejects.toThrow();

    const watched = await controller.update(req, {
      action: 'watch',
      query: { topic: 'AI', days: 7, deep: false, platforms: ['Hacker News'], account: '' },
    });
    const removed = await controller.update(req, { action: 'remove', id: watched.tasks[0].id });
    expect(removed.tasks).toHaveLength(0);
  });

  test('AiResearchService 边界分支：无检索结果、全过滤、无效 JSON 与 competitor_watch 模式', async () => {
    const reqQ = query({
      topic: '对标分析 AI 科普',
      days: 7,
      deep: true,
      platforms: ['Hacker News'],
      account: 'alice',
      mode: 'competitor_watch',
    });

    // 1. 检索结果为空
    jest.spyOn(global, 'fetch').mockImplementation(async () => Response.json({ hits: [] }));
    const aiEmpty = new AiResearchService({ streamText: jest.fn() } as unknown as LlmService);
    const emptyRes = await aiEmpty.run(reqQ, 'local');
    expect(emptyRes.analysis.status).toBe('fallback');
    expect(emptyRes.analysis.fallbackReason).toContain('未检索到公开资料');

    // 2. 全部被相关性过滤剔除
    jest.spyOn(global, 'fetch').mockImplementation(async () =>
      Response.json({
        hits: [{ objectID: '1', title: '无关内容', author: 'alice', created_at: new Date().toISOString(), points: 1 }],
      }),
    );
    const aiAllFiltered = new AiResearchService({
      streamText: () =>
        (async function* () {
          yield '{"keep":[]}';
        })(),
    } as unknown as LlmService);
    const filteredRes = await aiAllFiltered.run(reqQ, 'local');
    expect(filteredRes.hits).toHaveLength(0);
    expect(filteredRes.analysis.filteredOutCount).toBe(1);

    // 3. 综合阶段返回非 JSON 文本时降级
    const streamInvalidJson = jest
      .fn()
      .mockImplementationOnce(async function* () {
        yield '前置说明 {"keep":[1]} 后置说明';
      })
      .mockImplementationOnce(async function* () {
        yield 'not valid json at all';
      });
    const aiBadJson = new AiResearchService({ streamText: streamInvalidJson } as unknown as LlmService);
    const badJsonRes = await aiBadJson.run(reqQ, 'local', { readArticlesFn: async () => new Map() });
    expect(badJsonRes.analysis.status).toBe('fallback');
    expect(badJsonRes.analysis.fallbackReason).toContain('解析失败');

    // 4. 综合阶段返回空 summary 时降级，以及 planQueries 失败回退
    const streamEmptySummary = jest
      .fn()
      .mockImplementationOnce(async function* () {
        yield '{"queries":["AI 科普","AI科普"]}';
      })
      .mockImplementationOnce(async function* () {
        yield '{"keep":[1]}';
      })
      .mockImplementationOnce(async function* () {
        yield '{"summary":"","findings":[],"topics":[]}';
      });
    const aiEmptySummary = new AiResearchService({ streamText: streamEmptySummary } as unknown as LlmService);
    const emptySummaryRes = await aiEmptySummary.run(
      query({ topic: 'AI 科普', days: 7, deep: false, platforms: ['Hacker News'], account: '', mode: 'industry_brief' }),
      'local',
      { readArticlesFn: async () => new Map() },
    );
    expect(emptySummaryRes.analysis.status).toBe('fallback');
    expect(emptySummaryRes.analysis.fallbackReason).toContain('未生成有效研究摘要');
  });
});
