import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StudioRequest } from '../auth/session';
import { BudgetExceededException } from '../cost/cost.types';
import { LlmCostContext, LlmService, UpstreamError } from '../llm/llm.service';
import { RadarController } from './radar.controller';
import { RadarService } from './radar.service';
import { fetchRadarSources, radarItemId } from './radar-sources';

const prevDataDir = process.env.INTELLIGENCE_DATA_DIR;
const prevGithubToken = process.env.GITHUB_TOKEN;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'studio-radar-'));
  process.env.INTELLIGENCE_DATA_DIR = dir;
  delete process.env.GITHUB_TOKEN;
});

afterEach(() => {
  jest.restoreAllMocks();
  if (prevDataDir === undefined) delete process.env.INTELLIGENCE_DATA_DIR;
  else process.env.INTELLIGENCE_DATA_DIR = prevDataDir;
  if (prevGithubToken === undefined) delete process.env.GITHUB_TOKEN;
  else process.env.GITHUB_TOKEN = prevGithubToken;
  rmSync(dir, { recursive: true, force: true });
});

describe('Radar Sources (radar-sources.ts)', () => {
  test('ai_opensource 正常解析 4 个公开来源并支持 GITHUB_TOKEN 与 URL 去重', async () => {
    process.env.GITHUB_TOKEN = 'ghp_test_token';
    const nowIso = new Date().toISOString();
    const nowSec = Math.floor(Date.now() / 1000);
    let capturedGithubAuth = '';

    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('api.github.com')) {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        capturedGithubAuth = headers.Authorization ?? '';
        return Response.json({
          items: [
            {
              full_name: 'acme/agent-kit',
              html_url: 'https://github.com/acme/agent-kit',
              description: 'Fast open source AI agent framework',
              stargazers_count: 1420,
              created_at: nowIso,
              owner: { login: 'acme' },
            },
          ],
        });
      }
      if (url.includes('hn.algolia.com')) {
        return Response.json({
          hits: [
            {
              objectID: '1001',
              title: 'Duplicate repo link on HN',
              url: 'https://github.com/acme/agent-kit?utm_source=hn',
              author: 'pg',
              created_at: nowIso,
              points: 300,
              num_comments: 95,
            },
            {
              objectID: '1002',
              title: 'Local LLM inference reaches 200 tok/s',
              author: 'dev',
              created_at: nowIso,
              points: 210,
              num_comments: 60,
            },
          ],
        });
      }
      if (url.includes('huggingface.co/api/daily_papers')) {
        return Response.json([
          {
            publishedAt: nowIso,
            paper: {
              id: '2601.00001',
              title: 'Sparse Attention at Scale',
              summary: 'Efficient reasoning with sparse attention.',
              upvotes: 88,
              authors: [{ name: 'Alice' }],
            },
          },
        ]);
      }
      if (url.includes('api.bilibili.com')) {
        return Response.json({
          code: 0,
          data: {
            list: [
              {
                bvid: 'BV1tech0001',
                title: '开源大模型本地部署实测',
                tname: '科技',
                desc: 'AI 推理实测',
                pubdate: nowSec,
                owner: { name: '极客UP' },
                stat: { view: 125_000 },
              },
              {
                bvid: 'BV1other002',
                title: '周末做饭日常 Vlog',
                tname: '美食',
                desc: '家常菜',
                pubdate: nowSec,
                owner: { name: '厨师UP' },
                stat: { view: 8_500 },
              },
            ],
          },
        });
      }
      return new Response('', { status: 404 });
    });

    const result = await fetchRadarSources('ai_opensource');
    expect(capturedGithubAuth).toBe('Bearer ghp_test_token');
    expect(result.sources).toHaveLength(4);
    expect(result.sources.every((s) => s.error === '')).toBe(true);

    // GitHub repo exists once (duplicate HN item pointing to same repo with utm_source is deduplicated)
    const ghItems = result.items.filter((i) => i.url === 'https://github.com/acme/agent-kit');
    expect(ghItems).toHaveLength(1);
    expect(ghItems[0]).toMatchObject({
      source: 'GitHub 飙升',
      scoreValue: 1420,
      scoreLabel: '1420 ⭐',
    });

    // HN fallback item URL when h.url is absent
    const hnItem = result.items.find((i) => i.source === 'Hacker News');
    expect(hnItem).toMatchObject({
      url: 'https://news.ycombinator.com/item?id=1002',
      scoreValue: 210,
      scoreLabel: '210 积分',
    });

    // Hugging Face paper
    const hfItem = result.items.find((i) => i.source === 'Hugging Face');
    expect(hfItem).toMatchObject({
      url: 'https://huggingface.co/papers/2601.00001',
      scoreValue: 88,
      scoreLabel: '88 赞',
    });

    // Bilibili filter had < 5 tech matches so falls back to top popular items with clear tag
    const biliItems = result.items.filter((i) => i.source === 'B站热门');
    expect(biliItems).toHaveLength(2);
    expect(biliItems[0].scoreLabel).toBe('13万 播放');
    expect(biliItems[1].scoreLabel).toBe('8500 播放');
    expect(biliItems[1].summary).toContain('[全站热门');
  });

  test('Hugging Face daily_papers 失败时自动回退至热门模型，且单源报错不阻断整批', async () => {
    const nowIso = new Date().toISOString();
    jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('api.github.com')) {
        return new Response('rate limited', { status: 403 });
      }
      if (url.includes('hn.algolia.com')) {
        return Response.json({
          hits: [{ objectID: '2001', title: 'HN Story', author: 'bob', created_at: nowIso, points: 99 }],
        });
      }
      if (url.includes('huggingface.co/api/daily_papers')) {
        return new Response('', { status: 500 });
      }
      if (url.includes('huggingface.co/api/models')) {
        return Response.json([
          { id: 'deepseek-ai/DeepSeek-R2', likes: 520, lastModified: nowIso, pipeline_tag: 'text-generation' },
        ]);
      }
      if (url.includes('api.bilibili.com')) {
        throw new Error('ECONNRESET');
      }
      return new Response('', { status: 404 });
    });

    const result = await fetchRadarSources('ai_opensource');
    const ghStatus = result.sources.find((s) => s.source === 'GitHub 飙升');
    const biliStatus = result.sources.find((s) => s.source === 'B站热门');
    const hfStatus = result.sources.find((s) => s.source === 'Hugging Face');
    const hnStatus = result.sources.find((s) => s.source === 'Hacker News');

    expect(ghStatus).toEqual({ source: 'GitHub 飙升', count: 0, error: 'HTTP 403' });
    expect(biliStatus?.error).toBe('网络超时或来源暂不可用');
    expect(hfStatus).toEqual({ source: 'Hugging Face', count: 1, error: '' });
    expect(hnStatus).toEqual({ source: 'Hacker News', count: 1, error: '' });
    expect(result.items.some((i) => i.title === 'deepseek-ai/DeepSeek-R2' && i.scoreLabel === '520 赞')).toBe(true);
  });

  test('business_global 正常解析 Show HN、GitHub 商业工具、Google 新闻与 B站商业财经', async () => {
    const nowIso = new Date().toISOString();
    const nowRfc = new Date().toUTCString();
    const nowSec = Math.floor(Date.now() / 1000);

    jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('hn.algolia.com')) {
        return Response.json({
          hits: [
            {
              objectID: '3001',
              title: 'Show HN: Automated SaaS billing copilot',
              url: 'https://billing-copilot.example.com',
              author: 'founder',
              created_at: nowIso,
              points: 76,
            },
          ],
        });
      }
      if (url.includes('api.github.com')) {
        return Response.json({
          items: [
            {
              full_name: 'indie/workflow-studio',
              html_url: 'https://github.com/indie/workflow-studio',
              description: 'Indie SaaS workflow automation',
              stargazers_count: 610,
              created_at: nowIso,
              owner: { login: 'indie' },
            },
          ],
        });
      }
      if (url.includes('news.google.com')) {
        return new Response(
          `<rss><channel><item><title><![CDATA[AI 出海 SaaS 收入破千万]]></title><link>https://news.example.com/a?utm_medium=rss</link><pubDate>${nowRfc}</pubDate><source>36氪</source></item></channel></rss>`,
          { status: 200 },
        );
      }
      if (url.includes('api.bilibili.com')) {
        return Response.json({
          code: 0,
          data: {
            list: [
              {
                bvid: 'BV1biz0001',
                title: '独立开发者出海做 SaaS 的真实复盘',
                tname: '财经商业',
                desc: '商业模式拆解',
                pubdate: nowSec,
                owner: { name: '出海观察' },
                stat: { view: 92_000 },
              },
              {
                bvid: 'BV1game002',
                title: '新游实况试玩',
                tname: '单机游戏',
                desc: '游戏',
                pubdate: nowSec,
                owner: { name: '游戏UP' },
                stat: { view: 300_000 },
              },
            ],
          },
        });
      }
      return new Response('', { status: 404 });
    });

    const result = await fetchRadarSources('business_global');
    expect(result.sources.every((s) => s.error === '')).toBe(true);
    expect(result.items.some((i) => i.source === 'HN 创业与产品' && i.scoreLabel === '76 积分')).toBe(true);
    expect(result.items.some((i) => i.source === 'GitHub 商业工具' && i.scoreLabel === '610 ⭐')).toBe(true);
    expect(
      result.items.some(
        (i) => i.source === 'Google 新闻商业出海' && i.url === 'https://news.example.com/a',
      ),
    ).toBe(true);
    // Only business-related Bilibili video is kept; gaming video is excluded
    const biliItems = result.items.filter((i) => i.source === 'B站商业财经');
    expect(biliItems).toHaveLength(1);
    expect(biliItems[0].title).toContain('出海');
  });
});

describe('RadarService & RadarController', () => {
  test('快照对比（isNew / delta / deltaLabel）与 AI 聚类（校验 itemIds、传递 costContext）', async () => {
    const urlA = 'https://github.com/acme/mcp-router';
    const urlB = 'https://news.ycombinator.com/item?id=9001';
    const urlC = 'https://huggingface.co/papers/2601.12345';
    const idA = radarItemId('GitHub 飙升', urlA);
    const idB = radarItemId('Hacker News', urlB);
    const idC = radarItemId('Hugging Face', urlC);

    let capturedCostContext: LlmCostContext | undefined;
    let capturedSystemPrompt = '';
    let capturedUserPrompt = '';

    const streamText = jest.fn((messages, _signal, _owner, _temp, costContext) => {
      capturedSystemPrompt = messages[0].content;
      capturedUserPrompt = messages[1].content;
      capturedCostContext = costContext;
      return (async function* () {
        yield JSON.stringify({
          clusters: [
            {
              title: 'MCP 路由与本地 Agent 工具链爆发',
              whyHot: 'GitHub 新仓库两天暴涨，HN 同步热议。',
              videoAngle: '用 3 分钟演示如何把多个本地工具串成一条自动化流水线。',
              stage: 'early_window',
              signals: ['GitHub 飙升', 'HN 热议'],
              researchPrompt: 'MCP 路由协议与本地 AI Agent 工具链最新开源生态及争议点',
              itemIds: [idA, idB, 'hallucinated-nonexistent-id'],
            },
            {
              title: '完全无效 ID 的聚类应被丢弃',
              whyHot: '无依据',
              videoAngle: '无',
              stage: 'mainstream',
              signals: [],
              researchPrompt: '无',
              itemIds: ['fake-1', 'fake-2'],
            },
            {
              title: '非法 stage 自动回退为 breaking_out',
              whyHot: '论文获得较多赞。',
              videoAngle: '拆解技术落地意义。',
              stage: 'unknown_stage',
              signals: ['Hugging Face'],
              researchPrompt: '论文核心创新解读',
              itemIds: [idC],
            },
          ],
        });
      })();
    });

    const service = new RadarService({ streamText } as unknown as LlmService);

    // First refresh
    const first = await service.refresh('local', 'ai_opensource', {
      fetchSourcesFn: async () => ({
        items: [
          {
            id: idA,
            track: 'ai_opensource',
            source: 'GitHub 飙升',
            title: 'acme/mcp-router',
            url: urlA,
            date: new Date().toISOString(),
            scoreValue: 500,
            scoreLabel: '500 ⭐',
          },
          {
            id: idB,
            track: 'ai_opensource',
            source: 'Hacker News',
            title: 'Why MCP routers matter',
            url: urlB,
            date: new Date().toISOString(),
            scoreValue: 120,
            scoreLabel: '120 积分',
          },
        ],
        sources: [
          { source: 'GitHub 飙升', count: 1, error: '' },
          { source: 'Hacker News', count: 1, error: '' },
        ],
      }),
    });

    const snap1 = first.snapshots.ai_opensource!;
    expect(snap1.previousAt).toBeUndefined();
    expect(snap1.analysisStatus).toBe('ai');
    expect(snap1.clusters).toHaveLength(1); // idC not in first fetch, fake cluster dropped
    expect(snap1.clusters[0].itemIds).toEqual([idA, idB]);
    expect(capturedCostContext?.taskId).toMatch(/^radar:ai_opensource:[a-f0-9-]{8}$/);
    expect(capturedSystemPrompt).toContain('<items>');
    expect(capturedUserPrompt).toContain('<items>');
    expect(snap1.items[0].isNew).toBeUndefined();

    // Second refresh: urlA grows by +350 stars, urlB unchanged, urlC is newly added
    const second = await service.refresh('local', 'ai_opensource', {
      fetchSourcesFn: async () => ({
        items: [
          {
            id: idA,
            track: 'ai_opensource',
            source: 'GitHub 飙升',
            title: 'acme/mcp-router',
            url: urlA,
            date: new Date().toISOString(),
            scoreValue: 850,
            scoreLabel: '850 ⭐',
          },
          {
            id: idB,
            track: 'ai_opensource',
            source: 'Hacker News',
            title: 'Why MCP routers matter',
            url: urlB,
            date: new Date().toISOString(),
            scoreValue: 120,
            scoreLabel: '120 积分',
          },
          {
            id: idC,
            track: 'ai_opensource',
            source: 'Hugging Face',
            title: 'Sparse Attention Paper',
            url: urlC,
            date: new Date().toISOString(),
            scoreValue: 95,
            scoreLabel: '95 赞',
          },
        ],
        sources: [
          { source: 'GitHub 飙升', count: 1, error: '' },
          { source: 'Hacker News', count: 1, error: '' },
          { source: 'Hugging Face', count: 1, error: '' },
        ],
      }),
    });

    const snap2 = second.snapshots.ai_opensource!;
    expect(snap2.previousAt).toBe(snap1.updatedAt);
    expect(snap2.clusters).toHaveLength(2);
    expect(snap2.clusters[1].stage).toBe('breaking_out');

    const itemA = snap2.items.find((i) => i.url === urlA)!;
    const itemB = snap2.items.find((i) => i.url === urlB)!;
    const itemC = snap2.items.find((i) => i.url === urlC)!;

    expect(itemA.isNew).toBe(false);
    expect(itemA.delta).toBe(350);
    expect(itemA.deltaLabel).toBe('+350 ⭐');

    expect(itemB.isNew).toBe(false);
    expect(itemB.delta).toBeUndefined();
    expect(itemB.deltaLabel).toBeUndefined();

    expect(itemC.isNew).toBe(true);
  });

  test('BudgetExceededException 向上抛出，无模型/上游异常/非法 JSON 诚实降级', async () => {
    const mockFetch = async () => ({
      items: [
        {
          id: radarItemId('Hacker News', 'https://news.ycombinator.com/item?id=1'),
          track: 'ai_opensource' as const,
          source: 'Hacker News',
          title: 'Test Item',
          url: 'https://news.ycombinator.com/item?id=1',
          date: new Date().toISOString(),
          scoreValue: 100,
          scoreLabel: '100 积分',
        },
      ],
      sources: [{ source: 'Hacker News', count: 1, error: '' }],
    });

    // 1. BudgetExceededException propagates
    const budgetService = new RadarService({
      streamText: () =>
        (async function* () {
          throw new BudgetExceededException('已达日预算上限', 'daily', 10, 10);
        })(),
    } as unknown as LlmService);
    await expect(
      budgetService.refresh('local', 'ai_opensource', { fetchSourcesFn: mockFetch }),
    ).rejects.toThrow('已达日预算上限');

    // 2. No model (streamText returns null)
    const noModelService = new RadarService({ streamText: () => null } as unknown as LlmService);
    const noModelState = await noModelService.refresh('local', 'ai_opensource', {
      fetchSourcesFn: mockFetch,
    });
    expect(noModelState.snapshots.ai_opensource?.analysisStatus).toBe('fallback');
    expect(noModelState.snapshots.ai_opensource?.fallbackReason).toContain('未配置可用文字模型');
    expect(noModelState.snapshots.ai_opensource?.clusters).toEqual([]);

    // 3. UpstreamError
    const upstreamService = new RadarService({
      streamText: () =>
        (async function* () {
          throw new UpstreamError(503);
        })(),
    } as unknown as LlmService);
    const upstreamState = await upstreamService.refresh('local', 'ai_opensource', {
      fetchSourcesFn: mockFetch,
    });
    expect(upstreamState.snapshots.ai_opensource?.analysisStatus).toBe('fallback');
    expect(upstreamState.snapshots.ai_opensource?.fallbackReason).toContain('503');
    expect(upstreamState.snapshots.ai_opensource?.clusters).toEqual([]);

    // 4. Invalid JSON
    const badJsonService = new RadarService({
      streamText: () =>
        (async function* () {
          yield 'not valid json at all';
        })(),
    } as unknown as LlmService);
    const badJsonState = await badJsonService.refresh('local', 'ai_opensource', {
      fetchSourcesFn: mockFetch,
    });
    expect(badJsonState.snapshots.ai_opensource?.analysisStatus).toBe('fallback');
    expect(badJsonState.snapshots.ai_opensource?.fallbackReason).toContain('解析失败');
    expect(badJsonState.snapshots.ai_opensource?.clusters).toEqual([]);
  });

  test('ingestExternal 校验、outlierScore 计算、合并刷新、removeExternal 与账号隔离', async () => {
    const service = new RadarService({ streamText: () => null } as unknown as LlmService);
    const controller = new RadarController(service);
    const aliceReq = { studioUser: 'alice' } as StudioRequest;
    const bobReq = { studioUser: 'bob' } as StudioRequest;

    // Validation errors
    expect(() => controller.ingest(aliceReq, { items: [] })).toThrow();
    expect(() =>
      controller.ingest(aliceReq, {
        items: [
          {
            title: 'XSS link',
            url: 'javascript:alert(1)',
            platform: '抖音',
            track: 'ai_opensource',
          },
        ],
      }),
    ).toThrow();
    expect(() =>
      controller.ingest(aliceReq, {
        items: [
          {
            title: 'Bad track',
            url: 'https://www.douyin.com/video/1',
            platform: '抖音',
            track: 'invalid_track',
          },
        ],
      }),
    ).toThrow();
    expect(() =>
      controller.ingest(aliceReq, {
        items: [
          {
            title: 'Negative views',
            url: 'https://www.douyin.com/video/1',
            platform: '抖音',
            track: 'ai_opensource',
            views: -10,
          },
        ],
      }),
    ).toThrow();
    await expect(controller.refresh(aliceReq, { track: 'bad' })).rejects.toThrow();
    expect(() => controller.removeExternal(aliceReq, { id: '' })).toThrow();

    // Valid ingest with outlierScore calculation
    const state1 = controller.ingest(aliceReq, {
      items: [
        {
          title: '小账号靠一条 AI 工具测评爆了 12 万播放',
          url: 'https://www.douyin.com/video/123456?utm_source=share',
          platform: '抖音',
          track: 'ai_opensource',
          author: '独立评测君',
          views: 120_000,
          likes: 3_200,
          followers: 9_600,
          publishedAt: '2026-05-01T10:00:00Z',
        },
        {
          title: '跨境独立站月入十万复盘',
          url: 'https://www.xiaohongshu.com/explore/999',
          platform: '小红书',
          track: 'business_global',
          views: 15_000,
          likes: 800,
        },
      ],
    });

    expect(state1.externalItems).toHaveLength(2);
    const douyinItem = state1.externalItems.find((i) => i.source === '抖音')!;
    expect(douyinItem).toMatchObject({
      url: 'https://www.douyin.com/video/123456',
      outlierScore: 12.5,
      scoreValue: 120_000,
      scoreLabel: '12万 播 · 3.2k 赞',
      external: true,
    });

    // Account isolation: bob cannot see alice's items
    expect(controller.get(bobReq).externalItems).toEqual([]);

    // Deduplication by URL updates existing item instead of duplicating
    const state2 = controller.ingest(aliceReq, {
      items: [
        {
          title: '小账号靠一条 AI 工具测评爆了 24 万播放',
          url: 'https://www.douyin.com/video/123456',
          platform: '抖音',
          track: 'ai_opensource',
          views: 240_000,
          likes: 6_500,
          followers: 10_000,
        },
      ],
    });
    expect(state2.externalItems).toHaveLength(2);
    const updatedDouyin = state2.externalItems.find((i) => i.url === 'https://www.douyin.com/video/123456')!;
    expect(updatedDouyin.outlierScore).toBe(24);
    expect(updatedDouyin.scoreLabel).toBe('24万 播 · 6.5k 赞');

    // Refresh merges track-matching external items into snapshot
    const refreshed = await service.refresh('alice_test', 'ai_opensource', {
      fetchSourcesFn: async () => ({
        items: [],
        sources: [{ source: 'GitHub 飙升', count: 0, error: '' }],
      }),
    });
    expect(refreshed.snapshots.ai_opensource?.items).toEqual([]);

    service.ingestExternal('alice_test', [
      {
        title: '外部 AI 爆款',
        url: 'https://www.youtube.com/watch?v=abc123',
        platform: 'YouTube',
        track: 'ai_opensource',
        views: 50_000,
        likes: 2_000,
        followers: 5_000,
      },
    ]);
    const refreshedWithExt = await service.refresh('alice_test', 'ai_opensource', {
      fetchSourcesFn: async () => ({
        items: [],
        sources: [{ source: 'GitHub 飙升', count: 0, error: '' }],
      }),
    });
    expect(refreshedWithExt.snapshots.ai_opensource?.items).toHaveLength(1);
    expect(refreshedWithExt.snapshots.ai_opensource?.items[0]).toMatchObject({
      source: 'YouTube',
      outlierScore: 10,
      external: true,
    });

    // removeExternal deletes target item
    const afterRemove = controller.removeExternal(aliceReq, { id: updatedDouyin.id });
    expect(afterRemove.externalItems).toHaveLength(1);
    expect(afterRemove.externalItems[0].source).toBe('小红书');

    // External item deltaLabel uses primary metric (播, not trailing 赞) and caps at 200 items
    service.ingestExternal('alice_test', [
      {
        title: '外部 AI 爆款',
        url: 'https://www.youtube.com/watch?v=abc123',
        platform: 'YouTube',
        track: 'ai_opensource',
        views: 80_000,
        likes: 3_000,
        followers: 5_000,
      },
    ]);
    const refreshedDelta = await service.refresh('alice_test', 'ai_opensource', {
      fetchSourcesFn: async () => ({
        items: [],
        sources: [{ source: 'GitHub 飙升', count: 0, error: '' }],
      }),
    });
    expect(refreshedDelta.snapshots.ai_opensource?.items[0]).toMatchObject({
      delta: 30_000,
      deltaLabel: '+3万 播',
    });

    // Cap at 200 items across multiple batches
    const makeBatch = (offset: number) =>
      Array.from({ length: 100 }, (_, i) => ({
        title: `Item ${offset + i}`,
        url: `https://example.com/item/${offset + i}`,
        platform: '抖音',
        track: 'business_global',
        views: 1000 + i,
      }));
    service.ingestExternal('cap_user', makeBatch(0));
    service.ingestExternal('cap_user', makeBatch(100));
    const capped = service.ingestExternal('cap_user', makeBatch(200));
    expect(capped.externalItems).toHaveLength(200);
  });
});
