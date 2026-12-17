import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Response as ExpressResponse } from 'express';
import { BudgetExceededException } from '../cost/cost.types';
import { LlmService, UpstreamError } from '../llm/llm.service';
import { AiResearchService, ResearchProgressEvent } from './ai-research';
import { IntelligenceController } from './intelligence.controller';
import { OwnerLock } from './owner-lock';
import { StudioRequest } from '../auth/session';
import { query, research } from './research';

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

  test('OwnerLock 按 owner 串行执行、跨 owner 并行、异常后释放并清理空队列', async () => {
    const lock = new OwnerLock();
    const order: string[] = [];

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = lock.run('owner-a', async () => {
      order.push('a1-start');
      await firstGate;
      order.push('a1-end');
      return 'one';
    });
    const p2 = lock.run('owner-a', async () => {
      order.push('a2');
      throw new Error('boom');
    });
    const p3 = lock.run('owner-a', async () => {
      order.push('a3');
      return 'three';
    });
    const pOther = lock.run('owner-b', async () => {
      order.push('b1');
      return 'other';
    });

    // 不同 owner 不会等待 owner-a
    expect(await pOther).toBe('other');
    expect(order).toEqual(['a1-start', 'b1']);

    releaseFirst();
    expect(await p1).toBe('one');
    await expect(p2).rejects.toThrow('boom');
    expect(await p3).toBe('three');
    expect(order).toEqual(['a1-start', 'b1', 'a1-end', 'a2', 'a3']);
    expect((lock as unknown as { queues: Map<string, unknown> }).queues.size).toBe(0);
  });

  test('research 支持 Bing 新闻 RSS、Google 旧版 URL 解包、excerpt 清洗及中英文分流', async () => {
    const nowIso = new Date().toISOString();
    const nowRfc = new Date().toUTCString();
    const oldRfc = new Date(Date.now() - 20 * 86400_000).toUTCString();

    const legacyTarget = 'https://legacy.example.com/report/1';
    const legacyProto = Buffer.concat([
      Buffer.from([0x08, 0x13, 0x22, Buffer.byteLength(legacyTarget)]),
      Buffer.from(legacyTarget, 'utf8'),
    ]).toString('base64url');

    const requested: Array<{ platformHint: string; url: string }> = [];
    jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
      const s = String(url);
      if (s.includes('bing.com/news/search')) {
        requested.push({ platformHint: 'bing', url: s });
        return new Response(
          `<rss><channel>
            <item>
              <title>Bing 新闻动态</title>
              <link>https://www.bing.com/news/apiclick.aspx?tid=1&amp;url=${encodeURIComponent('https://real.example.com/bing-1?utm_source=bing')}</link>
              <pubDate>${nowRfc}</pubDate>
              <News:Source>澎湃新闻</News:Source>
              <description>&lt;p&gt;核心&lt;b&gt;摘要&lt;/b&gt;信息&amp;nbsp;展示&lt;/p&gt;</description>
            </item>
            <item>
              <title>Bing 过期新闻</title>
              <link>https://www.bing.com/news/apiclick.aspx?url=javascript:alert(1)</link>
              <pubDate>${oldRfc}</pubDate>
              <source>旧闻</source>
            </item>
            <item>
              <title>Bing 回退链接</title>
              <link>https://www.bing.com/news/apiclick.aspx?tid=2</link>
              <pubDate>${nowRfc}</pubDate>
              <source>科技日报</source>
              <description><![CDATA[<div>${'超长摘要内容'.repeat(60)}</div>]]></description>
            </item>
          </channel></rss>`,
          { status: 200 },
        );
      }
      if (s.includes('news.google.com/rss/search')) {
        requested.push({ platformHint: 'google', url: s });
        return new Response(
          `<rss><channel>
            <item>
              <title>Google 旧版链接</title>
              <link>https://news.google.com/rss/articles/${legacyProto}</link>
              <pubDate>${nowRfc}</pubDate>
              <source>36氪</source>
              <description><![CDATA[<a href="https://news.google.com/x">Google 旧版链接</a> &nbsp;深度摘要文本]]></description>
            </item>
            <item>
              <title>Google 新版壳链接</title>
              <link>https://news.google.com/rss/articles/AU_yqL_modern_opaque_token</link>
              <pubDate>${nowRfc}</pubDate>
              <source>界面新闻</source>
            </item>
          </channel></rss>`,
          { status: 200 },
        );
      }
      if (s.includes('hn.algolia.com')) {
        requested.push({ platformHint: 'hn', url: s });
        return Response.json({
          hits: [{ objectID: '11', title: 'English AI story', author: 'bob', created_at: nowIso, points: 33 }],
        });
      }
      if (s.includes('youtube.com/feeds')) {
        requested.push({ platformHint: 'yt', url: s });
        return new Response(
          `<feed>
            <entry><title>中文大模型解析</title><published>${nowIso}</published><name>CH</name><yt:videoId>v1</yt:videoId></entry>
            <entry><title>English LLM Breakdown</title><published>${nowIso}</published><name>CH</name><yt:videoId>v2</yt:videoId></entry>
          </feed>`,
          { status: 200 },
        );
      }
      return new Response('', { status: 404 });
    });

    const q = query({
      topic: '大模型多模态进展',
      days: 7,
      deep: false,
      platforms: ['Bing 新闻', 'Google 新闻', 'Hacker News', 'YouTube'],
      account: 'UC1234567890123456789012',
    });

    const out = await research(q, {
      searchQueries: ['大模型', 'LLM'],
      searchQueriesByLang: { zh: ['大模型'], en: ['LLM'] },
    });

    const bingUrl = requested.find((r) => r.platformHint === 'bing')?.url || '';
    const googleUrl = requested.find((r) => r.platformHint === 'google')?.url || '';
    const hnUrl = requested.find((r) => r.platformHint === 'hn')?.url || '';
    expect(bingUrl).toContain('format=rss');
    expect(bingUrl).toContain('mkt=zh-CN');
    expect(decodeURIComponent(bingUrl)).toContain('大模型');
    expect(decodeURIComponent(bingUrl)).toContain('UC1234567890123456789012');
    expect(googleUrl).toContain('hl=zh-CN');
    expect(decodeURIComponent(googleUrl)).toContain('when:7d');
    expect(decodeURIComponent(hnUrl)).toContain('query=LLM');

    const bingHit = out.hits.find((h) => h.title === 'Bing 新闻动态');
    expect(bingHit?.url).toBe('https://real.example.com/bing-1');
    expect(bingHit?.author).toBe('澎湃新闻');
    expect(bingHit?.excerpt).toBe('核心 摘要 信息 展示');

    const bingFallback = out.hits.find((h) => h.title === 'Bing 回退链接');
    expect(bingFallback?.url).toBe('https://www.bing.com/news/apiclick.aspx?tid=2');
    expect(bingFallback?.excerpt?.length).toBeLessThanOrEqual(260);

    expect(out.hits.some((h) => h.title === 'Bing 过期新闻')).toBe(false);
    expect(out.hits.find((h) => h.title === 'Google 旧版链接')?.url).toBe(legacyTarget);
    expect(out.hits.find((h) => h.title === 'Google 旧版链接')?.excerpt).toContain('深度摘要文本');
    expect(out.hits.find((h) => h.title === 'Google 新版壳链接')?.url).toBe(
      'https://news.google.com/rss/articles/AU_yqL_modern_opaque_token',
    );
    expect(out.hits.filter((h) => h.platform === 'YouTube')).toHaveLength(2);
  });

  test('AiResearchService 双语拆词、排除 news.google.com 精读、read="excerpt" 与 synthesize 流式进度节流', async () => {
    const nowIso = new Date().toISOString();
    const nowRfc = new Date().toUTCString();
    const baseNow = Date.now();
    let fakeNow = baseNow;
    jest.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const promptsSeen: string[] = [];
    const streamText = jest.fn()
      // 1. planQueries 返回双语 JSON
      .mockImplementationOnce(async function* () {
        yield '{"zh":["AI 具身智能"],"en":["embodied AI"]}';
      })
      // 2. filterRelevance 保留全部 3 条
      .mockImplementationOnce(async function* () {
        yield '{"keep":[1,2,3]}';
      })
      // 3. synthesizeReport 多段吐字，触发首包 + >=1500ms 节流进度
      .mockImplementationOnce(async function* (messages: Array<{ content: string }>) {
        promptsSeen.push(messages.map((m) => m.content).join('\n'));
        yield '{"summary":"总结[1][2]';
        fakeNow = baseNow + 400; // < 1500ms 应节流跳过
        yield '，具身智能提速。",';
        fakeNow = baseNow + 1800; // >= 1500ms 应再次推送
        yield '"findings":[{"point":"进展","detail":"依据[1]","sourceIds":[1]}],"topics":[]}';
      });

    jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
      const s = String(url);
      if (s.includes('bing.com')) {
        return new Response(
          `<rss><channel><item><title>具身智能摘要新闻</title><link>https://real.example.com/embodied</link><pubDate>${nowRfc}</pubDate><source>财联社</source><description>摘要内容说明技术细节</description></item></channel></rss>`,
          { status: 200 },
        );
      }
      if (s.includes('news.google.com')) {
        return new Response(
          `<rss><channel><item><title>Google 壳链接条目</title><link>https://news.google.com/rss/articles/AU_yqL_opaque</link><pubDate>${nowRfc}</pubDate><source>媒体</source><description>Google新闻RSS摘要内容</description></item></channel></rss>`,
          { status: 200 },
        );
      }
      if (s.includes('bsky.app')) {
        return Response.json({
          posts: [{ record: { text: 'embodied AI demo', createdAt: nowIso }, author: { handle: 'a.bsky.social' }, uri: 'at://1/p/2', likeCount: 8 }],
        });
      }
      return new Response('', { status: 404 });
    });

    const ai = new AiResearchService({ streamText } as unknown as LlmService);
    const events: ResearchProgressEvent[] = [];
    const readArticlesFn = jest.fn(async (hits, opts) => {
      // 只应尝试 1 篇（排除 Bluesky 和 news.google.com）
      opts.onProgress?.(1, 1, 0);
      expect(hits).toHaveLength(3);
      return new Map(); // 模拟未成功提取正文，回退使用 RSS excerpt
    });

    const q = query({
      topic: '具身智能发展',
      days: 7,
      deep: false,
      platforms: ['Bing 新闻', 'Google 新闻', 'Bluesky'],
      account: '',
      mode: 'industry_brief',
    });

    const res = await ai.run(q, 'local', {
      onProgress: (ev) => events.push(ev),
      readArticlesFn,
    });

    expect(res.analysis.status).toBe('ai');
    expect(res.analysis.searchQueries).toEqual(['AI 具身智能', 'embodied AI']);

    const readProgress = events.find((e) => e.stage === 'read' && (e.detail?.readDone ?? 0) > 0);
    expect(readProgress?.detail).toMatchObject({ readDone: 1, readTotal: 1, readSucceeded: 0 });
    expect(readProgress?.message).toContain('已尝试 1/1，成功 0 篇');

    const synthEvents = events.filter((e) => e.stage === 'synthesize');
    expect(synthEvents[0]?.message).toContain('已精读 0 篇正文（尝试 1 篇）');
    // 首包 + 1800ms 两轮吐字进度（第 2 个 chunk 400ms 被节流）
    const chunkEvents = synthEvents.filter((e) => e.detail?.generatedChars !== undefined);
    expect(chunkEvents).toHaveLength(2);
    expect(chunkEvents[1]?.detail?.elapsedSec).toBe(1);
    expect(chunkEvents[1]?.message).toContain('已生成');

    // 验证 prompt 标记 read="excerpt" 且提示不得编造数字
    expect(promptsSeen[0]).toContain('read="excerpt"');
    expect(promptsSeen[0]).toContain('read="title_only"');
    expect(promptsSeen[0]).toContain('不得编造数字');
  });

  test('监控编辑 update_watch、定时配置校验、并发更新不丢数据与 runDueScheduledWatchesForOwner', async () => {
    const controller = new IntelligenceController();
    const req = {} as StudioRequest;
    const send = (body: object) => controller.update(req, body as Parameters<IntelligenceController['update']>[1]);

    // 1. 新建支持 schedule（默认不传仍兼容），非法 schedule 拒绝
    await expect(
      send({
        action: 'watch',
        query: { topic: 'A', days: 7, deep: false, platforms: ['Hacker News'], account: '' },
        schedule: { enabled: true, intervalHours: 5 },
      }),
    ).rejects.toThrow();

    const s1 = await send({
      action: 'watch',
      query: { topic: '监控一', days: 7, deep: false, platforms: ['Hacker News'], account: '' },
      schedule: { enabled: true, intervalHours: 6 },
    });
    const id1 = s1.tasks[0].id;
    expect(s1.tasks[0].schedule).toEqual({ enabled: true, intervalHours: 6 });

    const s2 = await send({
      action: 'watch',
      query: { topic: '监控二', days: 7, deep: false, platforms: ['Hacker News'], account: '' },
      schedule: { enabled: true, intervalHours: 12 },
    });
    const id2 = s2.tasks[0].id;

    // 2. update_watch 排除自身去重，禁止与另一条监控重复
    await expect(
      send({
        action: 'update_watch',
        id: id1,
        query: { topic: '监控二', days: 7, deep: false, platforms: ['Hacker News'], account: '' },
      }),
    ).rejects.toThrow('已有相同监控');
    await expect(
      send({
        action: 'update_watch',
        id: 'not-exist',
        query: { topic: 'X', days: 7, deep: false, platforms: ['Hacker News'], account: '' },
      }),
    ).rejects.toThrow('找不到监控');

    const updated = await send({
      action: 'update_watch',
      id: id1,
      query: { topic: '监控一', days: 30, deep: true, platforms: ['Hacker News'], account: '' },
      schedule: { enabled: true, intervalHours: 6 },
    });
    expect(updated.tasks.find((t) => t.id === id1)).toMatchObject({ days: 30, deep: true });

    // 3. 并发更新同一 owner 不互相覆盖
    await Promise.all([
      send({ action: 'watch', query: { topic: '并发监控A', days: 7, deep: false, platforms: ['Hacker News'], account: '' } }),
      send({ action: 'watch', query: { topic: '并发监控B', days: 7, deep: false, platforms: ['Hacker News'], account: '' } }),
      send({ action: 'watch', query: { topic: '并发监控C', days: 7, deep: false, platforms: ['Hacker News'], account: '' } }),
    ]);
    const afterConcurrent = controller.get(req);
    expect(afterConcurrent.tasks.map((t) => t.topic)).toEqual(
      expect.arrayContaining(['并发监控A', '并发监控B', '并发监控C']),
    );

    // 4. runDueScheduledWatchesForOwner：暂停跳过、到期执行、未到期跳过、预算超限捕获
    await send({ action: 'toggle', id: id2 }); // 暂停监控二
    jest.spyOn(global, 'fetch').mockImplementation(async () =>
      Response.json({
        hits: [{ objectID: '1', title: 'HN Story', author: 'a', created_at: new Date().toISOString(), points: 5 }],
      }),
    );

    const t0 = Date.now();
    const ranCount1 = await controller.runDueScheduledWatchesForOwner('local', t0);
    expect(ranCount1).toBe(1); // 只有 id1 到期且未暂停
    const afterAuto1 = controller.get(req);
    expect(afterAuto1.tasks.find((t) => t.id === id1)?.schedule?.lastAutoRunAt).toBe(new Date(t0).toISOString());
    expect(afterAuto1.history).toHaveLength(1);

    // 1 小时后尚未到 6 小时，不应再执行
    expect(await controller.runDueScheduledWatchesForOwner('local', t0 + 3600_000)).toBe(0);

    // 6 小时后再次到期，若 AI 抛 BudgetExceededException，应捕获并写入 lastAutoError
    const aiBudget = {
      run: jest.fn().mockRejectedValue(new BudgetExceededException('日预算已达上限', 'daily', 10, 10)),
    } as unknown as AiResearchService;
    const budgetController = new IntelligenceController(aiBudget);
    const ranCount2 = await budgetController.runDueScheduledWatchesForOwner('local', t0 + 6 * 3600_000);
    expect(ranCount2).toBe(1);
    const afterBudget = budgetController.get(req);
    expect(afterBudget.tasks.find((t) => t.id === id1)?.schedule?.lastAutoError).toBe('日预算已达上限');
    expect(afterBudget.tasks.find((t) => t.id === id1)?.schedule?.lastAutoRunAt).toBe(
      new Date(t0 + 6 * 3600_000).toISOString(),
    );

    // 5. 其他分支覆盖：Google url= 参数解包、数字实体、仅 en 关键词回退、schedule null 清除、unsave 按 url、未知错误捕获
    const nowRfc = new Date().toUTCString();
    jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
      const s = String(url);
      if (s.includes('bing.com')) return new Response('not-rss', { status: 200 });
      if (s.includes('news.google.com')) {
        return new Response(
          `<rss><channel><item><title>Google url参数</title><link>https://news.google.com/url?url=${encodeURIComponent('https://site.example.org/post')}</link><pubDate>${nowRfc}</pubDate><source>S</source><description>&#20013;&#x6587; &lt;b&gt;Test&lt;/b&gt;</description></item></channel></rss>`,
          { status: 200 },
        );
      }
      return Response.json({ hits: [] });
    });
    const langFallback = await research(
      query({ topic: '默认词', days: 7, deep: false, platforms: ['Bing 新闻', 'Google 新闻', 'Hacker News'], account: '' }),
      { searchQueriesByLang: { en: ['only-en'] } },
    );
    expect(langFallback.sources.find((x) => x.platform === 'Bing 新闻')?.error).toBeTruthy();
    const gHit = langFallback.hits.find((h) => h.title === 'Google url参数');
    expect(gHit?.url).toBe('https://site.example.org/post');
    expect(gHit?.excerpt).toBe('中文 Test');

    await expect(
      send({
        action: 'watch',
        query: { topic: 'bad-sched', days: 7, deep: false, platforms: ['Hacker News'], account: '' },
        schedule: 'invalid',
      }),
    ).rejects.toThrow();
    await expect(
      send({
        action: 'watch',
        query: { topic: 'bad-sched2', days: 7, deep: false, platforms: ['Hacker News'], account: '' },
        schedule: { enabled: 'yes', intervalHours: 12 },
      }),
    ).rejects.toThrow();

    // update_watch 传 schedule: null 清除定时，不传保留原有定时
    const cleared = await send({
      action: 'update_watch',
      id: id1,
      query: { topic: '监控一', days: 30, deep: true, platforms: ['Hacker News'], account: '' },
      schedule: null,
    });
    expect(cleared.tasks.find((t) => t.id === id1)?.schedule).toBeUndefined();

    // 空 owner 返回 0，非法 owner 抛错
    expect(await controller.runDueScheduledWatchesForOwner('fresh-owner', t0)).toBe(0);
    await expect(controller.runDueScheduledWatchesForOwner('../bad', t0)).rejects.toThrow();

    // 定时巡检遇到非 HttpException 通用异常时记录兜底错误提示
    const sFail = await send({
      action: 'watch',
      query: { topic: '异常监控', days: 7, deep: false, platforms: ['Hacker News'], account: '' },
      schedule: { enabled: true, intervalHours: 24 },
    });
    const failId = sFail.tasks[0].id;
    const errController = new IntelligenceController({
      run: jest.fn().mockRejectedValue(new Error('unexpected failure')),
    } as unknown as AiResearchService);
    expect(await errController.runDueScheduledWatchesForOwner('local', t0)).toBe(1);
    expect(errController.get(req).tasks.find((t) => t.id === failId)?.schedule?.lastAutoError).toContain(
      '定时巡检执行失败',
    );

    // unsave 按 url 删除
    const ranNow = await send({ action: 'run', query: { topic: 'Google url参数', days: 7, deep: false, platforms: ['Google 新闻'], account: '' } });
    const urlToSave = ranNow.history[0].hits[0].url;
    await send({ action: 'save', id: ranNow.history[0].id, url: urlToSave });
    const afterUrlUnsave = await send({ action: 'unsave', url: urlToSave });
    expect(afterUrlUnsave.ideas.some((i) => i.url === urlToSave)).toBe(false);
  });
});
