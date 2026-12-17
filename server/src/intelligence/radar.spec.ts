import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StudioRequest } from '../auth/session';
import { BudgetExceededException } from '../cost/cost.types';
import { LlmCostContext, LlmService, UpstreamError } from '../llm/llm.service';
import { OwnerLock } from './owner-lock';
import { RadarController } from './radar.controller';
import { RadarService } from './radar.service';
import { fetchRadarSources, radarItemId } from './radar-sources';
import type { CustomRadarTrack } from './radar.types';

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

    let capturedBiliUrl = '';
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
        capturedBiliUrl = url;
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
    expect(capturedBiliUrl).toBe('https://api.bilibili.com/x/web-interface/popular?ps=50&pn=1');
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
          `<rss><channel><item><title><![CDATA[AI 出海 SaaS 收入破千万]]></title><link>https://news.example.com/a?utm_medium=rss</link><description><![CDATA[<a href="https://news.example.com/a">AI 出海 SaaS 突破</a>&nbsp;&nbsp;<font color="#666">36氪深度报道</font>]]></description><pubDate>${nowRfc}</pubDate><source>36氪</source></item></channel></rss>`,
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
    const googleItem = result.items.find((i) => i.source === 'Google 新闻商业出海');
    expect(googleItem?.url).toBe('https://news.example.com/a');
    expect(googleItem?.summary).toBe('AI 出海 SaaS 突破 36氪深度报道');
    // Only business-related Bilibili video is kept; gaming video is excluded
    const biliItems = result.items.filter((i) => i.source === 'B站商业财经');
    expect(biliItems).toHaveLength(1);
    expect(biliItems[0].title).toContain('出海');
  });

  test('自定义赛道动态采集 6 类数据源、安全转义 B站关键词与 Bing apiclick URL 提取', async () => {
    const nowIso = new Date().toISOString();
    const nowRfc = new Date().toUTCString();
    const nowSec = Math.floor(Date.now() / 1000);
    const seenUrls: string[] = [];

    jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes('api.github.com')) {
        return Response.json({
          items: [
            {
              full_name: 'open/embodied-c++',
              html_url: 'https://github.com/open/embodied-c++',
              description: 'Robotics stack in C++',
              stargazers_count: 330,
              created_at: nowIso,
              owner: { login: 'open' },
            },
          ],
        });
      }
      if (url.includes('hn.algolia.com')) {
        return Response.json({
          hits: [
            {
              objectID: '8801',
              title: 'Embodied AI benchmarks',
              url: 'https://robotics.example.com/bench',
              author: 'alice',
              created_at: nowIso,
              points: 180,
              num_comments: 24,
            },
          ],
        });
      }
      if (url.includes('huggingface.co/api/daily_papers')) {
        return Response.json([
          {
            publishedAt: nowIso,
            paper: {
              id: '2602.00010',
              title: 'Humanoid Control Policy',
              summary: 'Whole-body control',
              upvotes: 45,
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
                bvid: 'BV1robo001',
                title: 'C++ 具身智能机器人实测',
                tname: '科技',
                desc: '人形机器人动态平衡',
                pubdate: nowSec,
                owner: { name: '机器人实验室' },
                stat: { view: 66_000 },
              },
              {
                bvid: 'BV1cook002',
                title: '家常红烧肉教程',
                tname: '美食',
                desc: '美食日常',
                pubdate: nowSec,
                owner: { name: '厨师' },
                stat: { view: 500_000 },
              },
            ],
          },
        });
      }
      if (url.includes('news.google.com')) {
        return new Response(
          `<rss><channel><item><title>具身智能融资动态</title><link>https://gn.example.com/1</link><description><![CDATA[<p>多模态<b>机器人</b>融资创新高</p>]]></description><pubDate>${nowRfc}</pubDate><source>机器之心</source></item></channel></rss>`,
          { status: 200 },
        );
      }
      if (url.includes('bing.com/news/search')) {
        return new Response(
          `<rss><channel>` +
            `<item><title>人形机器人量产加速</title><link>https://www.bing.com/news/apiclick.aspx?ref=FexRss&amp;url=https%3A%2F%2F36kr.com%2Fp%2F999%3Futm_source%3Dbing&amp;c=1</link><description><![CDATA[<div>产业进入<b>放量期</b>&nbsp;产业链受关注</div>]]></description><pubDate>${nowRfc}</pubDate><News:Source>36氪</News:Source></item>` +
            `<item><title>恶意跳转链接应被过滤</title><link>https://www.bing.com/news/apiclick.aspx?url=javascript%3Aalert(1)</link><description>xss</description><pubDate>${nowRfc}</pubDate></item>` +
            `</channel></rss>`,
          { status: 200 },
        );
      }
      return new Response('', { status: 404 });
    });

    const customTrack: CustomRadarTrack = {
      id: 'custom_robotics',
      label: '具身智能与机器人',
      shortDesc: '关注人形机器人与 C++ 控制',
      keywords: ['C++', 'embodied ai', '人形机器人'],
      sources: ['github', 'hackernews', 'huggingface', 'bilibili', 'google_news', 'bing_news', 'github'],
      createdAt: nowIso,
    };

    const result = await fetchRadarSources(customTrack.id, { customTrack });
    expect(result.sources).toHaveLength(6);
    expect(result.sources.every((s) => s.error === '')).toBe(true);
    expect(result.items.every((i) => i.track === 'custom_robotics')).toBe(true);

    // GitHub query quotes multi-word keywords
    const ghUrl = seenUrls.find((u) => u.includes('api.github.com'))!;
    expect(new URL(ghUrl).searchParams.get('q')).toContain('"embodied ai"');

    // HN query targets search endpoint with 14-day numeric filter
    const hnUrl = seenUrls.find((u) => u.includes('hn.algolia.com'))!;
    expect(hnUrl).toContain('/api/v1/search?');
    expect(new URL(hnUrl).searchParams.get('numericFilters')).toContain('created_at_i>');

    // Hugging Face sets track to custom track ID
    const hfItem = result.items.find((i) => i.source === 'Hugging Face');
    expect(hfItem?.track).toBe('custom_robotics');

    // Bilibili escapes C++ safely (no regex crash / no unescaped + matching everything) and excludes cooking
    const biliItems = result.items.filter((i) => i.source === 'B站热门');
    expect(biliItems).toHaveLength(1);
    expect(biliItems[0].title).toContain('C++');

    // Google News uses OR query when:7d and cleans description
    const gUrl = seenUrls.find((u) => u.includes('news.google.com'))!;
    expect(new URL(gUrl).searchParams.get('q')).toBe('(C++ OR embodied ai OR 人形机器人) when:7d');
    const gItem = result.items.find((i) => i.source === 'Google 新闻');
    expect(gItem?.summary).toBe('多模态 机器人 融资创新高');

    // Bing News unwraps real URL, runs safe(), extracts News:Source and cleans description
    const bingItems = result.items.filter((i) => i.source === 'Bing 新闻');
    expect(bingItems).toHaveLength(1);
    expect(bingItems[0]).toMatchObject({
      url: 'https://36kr.com/p/999',
      author: '36氪',
      summary: '产业进入 放量期 产业链受关注',
    });

    // Unknown track without customTrack returns empty safely
    const unknown = await fetchRadarSources('custom_unknown');
    expect(unknown).toEqual({ items: [], sources: [] });
  });

  test('数据源异常格式、空关键词自定义赛道与 Bing 直链回退边界处理', async () => {
    const nowRfc = new Date().toUTCString();
    jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('huggingface.co')) {
        return new Response('', { status: 500 });
      }
      if (url.includes('api.bilibili.com')) {
        return Response.json({ code: -400, data: null });
      }
      if (url.includes('news.google.com')) {
        return new Response('<html>not rss</html>', { status: 200 });
      }
      if (url.includes('bing.com/news/search')) {
        return new Response(
          `<rss><channel><item><title>Bing 直链新闻</title><link>https://direct.example.com/news/1</link><pubDate>${nowRfc}</pubDate></item></channel></rss>`,
          { status: 200 },
        );
      }
      return Response.json({ items: [], hits: [] });
    });

    const res = await fetchRadarSources('custom_edge', {
      customTrack: {
        id: 'custom_edge',
        label: '边界测试',
        shortDesc: '',
        keywords: ['Agent'],
        sources: ['huggingface', 'bilibili', 'google_news', 'bing_news'],
        createdAt: new Date().toISOString(),
      },
    });

    expect(res.sources.find((s) => s.source === 'Hugging Face')?.error).toBe('HTTP 500');
    expect(res.sources.find((s) => s.source === 'B站热门')?.error).toBe('网络超时或来源暂不可用');
    expect(res.sources.find((s) => s.source === 'Google 新闻')?.error).toBe('网络超时或来源暂不可用');
    const bing = res.items.find((i) => i.source === 'Bing 新闻');
    expect(bing).toMatchObject({
      url: 'https://direct.example.com/news/1',
      scoreLabel: '近期报道',
    });

    const emptyKw = await fetchRadarSources('custom_empty_kw', {
      customTrack: {
        id: 'custom_empty_kw',
        label: '空词',
        shortDesc: '',
        keywords: ['   '],
        sources: ['github', 'hackernews', 'bilibili', 'google_news', 'bing_news'],
        createdAt: new Date().toISOString(),
      },
    });
    expect(emptyKw.items).toEqual([]);
    expect(emptyKw.sources.every((s) => s.error === '')).toBe(true);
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

  test('旧版 radar-*.json 自动补齐默认 customTracks 与 schedule', () => {
    writeFileSync(
      join(dir, 'radar-legacy.json'),
      JSON.stringify({ snapshots: {}, externalItems: [] }),
    );
    const service = new RadarService({ streamText: () => null } as unknown as LlmService);
    const state = service.getState('legacy');
    expect(state.customTracks).toEqual([]);
    expect(state.schedule).toEqual({ enabled: false, intervalHours: 12, tracks: [] });
  });

  test('自定义赛道 CRUD、参数校验、真实赛道标签注入与删除级联清理', async () => {
    let capturedUserPrompt = '';
    const streamText = jest.fn((messages) => {
      capturedUserPrompt = messages[1].content;
      return (async function* () {
        yield JSON.stringify({ clusters: [] });
      })();
    });
    const service = new RadarService({ streamText } as unknown as LlmService, new OwnerLock());
    const controller = new RadarController(service);
    const req = { studioUser: 'creator' } as StudioRequest;

    // Validation errors
    await expect(controller.saveTrack(req, { label: 'A', keywords: ['AI'], sources: ['github'] })).rejects.toThrow();
    await expect(controller.saveTrack(req, { label: '合法名称', keywords: [], sources: ['github'] })).rejects.toThrow();
    await expect(controller.saveTrack(req, { label: '合法名称', keywords: ['AI'], sources: ['invalid_source'] })).rejects.toThrow();
    await expect(controller.saveTrack(req, { id: '../evil', label: '合法名称', keywords: ['AI'], sources: ['github'] })).rejects.toThrow();
    await expect(controller.saveTrack(req, { label: '合法名称', shortDesc: 'x'.repeat(81), keywords: ['AI'], sources: ['github'] })).rejects.toThrow();
    await expect(controller.deleteTrack(req, 'ai_opensource')).rejects.toThrow();

    // Create custom track without explicit ID
    const created = await controller.saveTrack(req, {
      label: '低空经济',
      shortDesc: 'eVTOL 与无人机',
      keywords: ['eVTOL', '无人机', 'eVTOL'],
      sources: ['bing_news', 'bilibili'],
    });
    expect(created.customTracks).toHaveLength(1);
    const track = created.customTracks![0];
    expect(track.id).toMatch(/^custom_[a-f0-9]{8}$/);
    expect(track.keywords).toEqual(['eVTOL', '无人机']);

    // Update existing custom track keeps createdAt
    const updated = await controller.saveTrack(req, {
      id: track.id,
      label: '低空经济观察',
      shortDesc: '聚焦城市空中交通',
      keywords: ['eVTOL', '低空经济'],
      sources: ['bing_news', 'google_news'],
    });
    expect(updated.customTracks).toHaveLength(1);
    expect(updated.customTracks![0].createdAt).toBe(track.createdAt);
    expect(updated.customTracks![0].label).toBe('低空经济观察');

    // Ingest external item for custom track & refresh custom track with real label in LLM prompt
    controller.ingest(req, {
      items: [
        {
          title: '某飞行汽车试飞爆火',
          url: 'https://www.douyin.com/video/evtol1',
          platform: '抖音',
          track: track.id,
          views: 30_000,
        },
      ],
    });

    const owner = 'ab72f56b4d23c1a272f5f027e22c2a3f65c4a7b9f8d9a38c4e5b2f8d722a11c0';
    // Test via service with customTrack passed into refresh
    const aliceTrackOwner = created.customTracks![0];
    expect(aliceTrackOwner.id).toMatch(/^custom_/);
    // Refresh via controller with mocked fetchRadarSources
    jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(
        '<rss><channel><item><title>eVTOL 获批</title><link>https://news.example.com/evtol</link><description>详细进展</description></item></channel></rss>',
        { status: 200 },
      ),
    );
    const refreshed = await controller.refresh(req, { track: track.id });
    expect(refreshed.snapshots[track.id]).toBeDefined();
    expect(capturedUserPrompt).toContain('赛道：低空经济观察');
    expect(owner).toHaveLength(64);

    // Add custom track to schedule, then delete track and verify cascade cleanup
    await controller.saveSchedule(req, {
      enabled: true,
      intervalHours: 6,
      tracks: ['ai_opensource', track.id],
    });
    const afterDelete = await controller.deleteTrack(req, track.id);
    expect(afterDelete.customTracks).toEqual([]);
    expect(afterDelete.snapshots[track.id]).toBeUndefined();
    expect(afterDelete.externalItems).toEqual([]);
    expect(afterDelete.schedule?.tracks).toEqual(['ai_opensource']);

    // Cap at 10 custom tracks
    for (let i = 0; i < 10; i++) {
      await service.saveCustomTrack('cap_tracks', {
        id: `custom_track_${i}`,
        label: `赛道名称${i}`,
        keywords: ['AI'],
        sources: ['github'],
      });
    }
    await expect(
      service.saveCustomTrack('cap_tracks', {
        label: '第十一条',
        keywords: ['AI'],
        sources: ['github'],
      }),
    ).rejects.toThrow('自定义赛道最多支持 10 条');
  });

  test('定时巡检配置校验、到期执行、BudgetExceededException 捕获与并发锁不互相覆盖', async () => {
    const service = new RadarService({ streamText: () => null } as unknown as LlmService, new OwnerLock());
    const controller = new RadarController(service);
    const req = { studioUser: 'sched_user' } as StudioRequest;

    // Schedule validation errors
    await expect(controller.saveSchedule(req, { enabled: 'yes', intervalHours: 12, tracks: [] })).rejects.toThrow();
    await expect(controller.saveSchedule(req, { enabled: true, intervalHours: 8, tracks: [] })).rejects.toThrow();
    await expect(controller.saveSchedule(req, { enabled: true, intervalHours: 12, tracks: ['custom_missing'] })).rejects.toThrow();

    // Disabled schedule runs 0
    expect(await service.runDueScheduledRadarForOwner('local')).toBe(0);

    await service.saveSchedule('local', {
      enabled: true,
      intervalHours: 6,
      tracks: ['ai_opensource', 'business_global'],
    });

    const mockFetch = async (track: string) => ({
      items: [
        {
          id: radarItemId('Hacker News', `https://news.ycombinator.com/item?id=${track}`),
          track,
          source: 'Hacker News',
          title: `Trend ${track}`,
          url: `https://news.ycombinator.com/item?id=${track}`,
          date: new Date().toISOString(),
          scoreValue: 50,
          scoreLabel: '50 积分',
        },
      ],
      sources: [{ source: 'Hacker News', count: 1, error: '' }],
    });

    const t0 = Date.parse('2026-06-01T00:00:00Z');
    const ran1 = await service.runDueScheduledRadarForOwner('local', t0, { fetchSourcesFn: mockFetch });
    expect(ran1).toBe(2);
    const stateAfter1 = service.getState('local');
    expect(stateAfter1.snapshots.ai_opensource).toBeDefined();
    expect(stateAfter1.snapshots.business_global).toBeDefined();
    expect(stateAfter1.schedule?.lastAutoRunAt).toBe('2026-06-01T00:00:00.000Z');
    expect(stateAfter1.schedule?.lastAutoError).toBeUndefined();

    // Not due yet (5h later < 6h)
    expect(
      await service.runDueScheduledRadarForOwner('local', t0 + 5 * 3_600_000, {
        fetchSourcesFn: mockFetch,
      }),
    ).toBe(0);

    // BudgetExceededException on one track is caught and recorded in lastAutoError without throwing
    const budgetService = new RadarService(
      {
        streamText: () =>
          (async function* () {
            throw new BudgetExceededException('已达日预算上限', 'daily', 10, 10);
          })(),
      } as unknown as LlmService,
      new OwnerLock(),
    );
    const ranBudget = await budgetService.runDueScheduledRadarForOwner('local', t0 + 6 * 3_600_000, {
      fetchSourcesFn: mockFetch,
    });
    expect(ranBudget).toBe(2);
    const stateAfterBudget = budgetService.getState('local');
    expect(stateAfterBudget.schedule?.lastAutoRunAt).toBe('2026-06-01T06:00:00.000Z');
    expect(stateAfterBudget.schedule?.lastAutoError).toContain('已达日预算上限');

    // Concurrent refresh on two tracks preserves both snapshots via OwnerLock
    const concurrentService = new RadarService({ streamText: () => null } as unknown as LlmService, new OwnerLock());
    await Promise.all([
      concurrentService.refresh('concurrent_owner', 'ai_opensource', {
        fetchSourcesFn: async (track) => {
          await new Promise((r) => setTimeout(r, 25));
          return mockFetch(track);
        },
      }),
      concurrentService.refresh('concurrent_owner', 'business_global', {
        fetchSourcesFn: async (track) => {
          await new Promise((r) => setTimeout(r, 5));
          return mockFetch(track);
        },
      }),
    ]);
    const persisted = JSON.parse(readFileSync(join(dir, 'radar-concurrent_owner.json'), 'utf8'));
    expect(persisted.snapshots.ai_opensource).toBeDefined();
    expect(persisted.snapshots.business_global).toBeDefined();

    // Generic error in scheduled run sets fallback error message, and next successful run clears lastAutoError
    const failingService = new RadarService({ streamText: () => null } as unknown as LlmService, new OwnerLock());
    await failingService.saveSchedule('recover_user', {
      enabled: true,
      intervalHours: 6,
      tracks: ['ai_opensource'],
    });
    const ranFail = await failingService.runDueScheduledRadarForOwner('recover_user', t0, {
      fetchSourcesFn: async () => {
        throw new Error('disk failure');
      },
    });
    expect(ranFail).toBe(1);
    expect(failingService.getState('recover_user').schedule?.lastAutoError).toBe('赛道自动刷新失败');

    await failingService.runDueScheduledRadarForOwner('recover_user', t0 + 6 * 3_600_000, {
      fetchSourcesFn: mockFetch,
    });
    expect(failingService.getState('recover_user').schedule?.lastAutoError).toBeUndefined();

    // Controller empty refresh & extra validation edges
    await expect(controller.refresh(req, { track: '' })).rejects.toThrow();
    await expect(service.saveCustomTrack('local', null)).rejects.toThrow();
    await expect(service.saveCustomTrack('local', { id: 123, label: '合法名称', keywords: ['AI'], sources: ['github'] })).rejects.toThrow();
    await expect(service.saveCustomTrack('local', { label: 123, keywords: ['AI'], sources: ['github'] })).rejects.toThrow();
    await expect(service.saveCustomTrack('local', { label: '合法名称', shortDesc: 123, keywords: ['AI'], sources: ['github'] })).rejects.toThrow();
    await expect(service.saveCustomTrack('local', { label: '合法名称', keywords: 'AI', sources: ['github'] })).rejects.toThrow();
    await expect(service.saveCustomTrack('local', { label: '合法名称', keywords: [''], sources: ['github'] })).rejects.toThrow();
    await expect(service.saveCustomTrack('local', { label: '合法名称', keywords: ['AI'], sources: 'github' })).rejects.toThrow();
    await expect(service.saveCustomTrack('local', { label: '合法名称', keywords: ['AI'], sources: [] })).rejects.toThrow();
    await expect(service.saveSchedule('local', null)).rejects.toThrow();
    await expect(service.saveSchedule('local', { enabled: true, intervalHours: 12, tracks: 'ai_opensource' })).rejects.toThrow();
    await expect(service.saveSchedule('local', { enabled: true, intervalHours: 12, tracks: [123] })).rejects.toThrow();
  });
});
