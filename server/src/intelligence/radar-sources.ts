import { createHash } from 'node:crypto';
import { safe } from './research';
import type {
  CustomRadarTrack,
  RadarItem,
  RadarSourceKind,
  RadarSourceStatus,
  RadarTrack,
} from './radar.types';

const SOURCE_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 4_000_000;
const GITHUB_USER_AGENT = 'ai-studio-radar/1.0';
const BILIBILI_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const AI_BILI_PATTERN =
  /科技|知识|AI|人工智能|开源|数码|程序员|大模型|算法|编程|芯片|机器人|软件|硬件|极客|计算机|LLM|Agent|GPT|Claude|DeepSeek|GitHub/i;
const BUSINESS_BILI_PATTERN =
  /商业|财经|创业|出海|经济|职场|AI|副业|赚钱|商业模式|品牌|跨境|电商|SaaS|老板|投资|金融|营销/i;

export function radarItemId(source: string, url: string): string {
  return createHash('sha256').update(`${source}:${url}`).digest('hex').slice(0, 16);
}

function isoDate(value: unknown, fallback: string): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return fallback;
}

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

function cleanHtmlSummary(value: string, max: number): string {
  if (!value) return '';
  const stripped = value
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
  return cleanText(stripped, max);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildKeywordRegex(keywords: string[]): RegExp | null {
  const escaped = keywords
    .map((k) => k.trim())
    .filter(Boolean)
    .slice(0, 12)
    .map(escapeRegExp);
  if (!escaped.length) return null;
  return new RegExp(escaped.join('|'), 'i');
}

function xmlTag(xml: string, name: string): string {
  const raw = new RegExp('<' + name + '(?: [^>]*)?>([\\s\\S]*?)</' + name + '>', 'i').exec(xml)?.[1] || '';
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .trim();
}

function formatBilibiliViews(views: number): string {
  return views >= 10_000 ? `${Math.round(views / 10_000)}万 播放` : `${views} 播放`;
}

async function fetchText(
  url: string,
  options?: { headers?: Record<string, string>; signal?: AbortSignal },
): Promise<string> {
  const timeout = AbortSignal.timeout(SOURCE_TIMEOUT_MS);
  const combined = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const response = await fetch(url, {
    headers: options?.headers,
    signal: combined,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  if (!response.body) return await response.text();
  let size = 0;
  const chunks: Uint8Array[] = [];
  for await (const chunk of response.body) {
    const buf = chunk instanceof Uint8Array ? chunk : Buffer.from(chunk);
    size += buf.byteLength;
    if (size > MAX_BODY_BYTES) throw new Error('响应体积过大');
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function daysAgoDate(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

function githubHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': GITHUB_USER_AGENT,
    Accept: 'application/vnd.github+json',
  };
  const token = process.env.GITHUB_TOKEN?.trim();
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

interface GithubRepo {
  full_name?: string;
  name?: string;
  html_url?: string;
  description?: string | null;
  stargazers_count?: number;
  created_at?: string;
  pushed_at?: string;
  owner?: { login?: string };
}

async function fetchGithubRepos(
  track: RadarTrack,
  source: string,
  q: string,
  signal?: AbortSignal,
): Promise<RadarItem[]> {
  const nowIso = new Date().toISOString();
  const params = new URLSearchParams({
    q,
    sort: 'stars',
    order: 'desc',
    per_page: '15',
  });
  const text = await fetchText(`https://api.github.com/search/repositories?${params.toString()}`, {
    headers: githubHeaders(),
    signal,
  });
  const parsed = JSON.parse(text) as { items?: GithubRepo[] };
  if (!Array.isArray(parsed?.items)) throw new Error('来源格式不可用');

  const items: RadarItem[] = [];
  for (const repo of parsed.items) {
    const url = safe(repo.html_url || '');
    const title = cleanText(repo.full_name || repo.name, 200);
    if (!url || !title) continue;
    const stars = Math.max(0, Math.round(Number(repo.stargazers_count) || 0));
    const summary = cleanText(repo.description, 240);
    const author = cleanText(repo.owner?.login, 80);
    items.push({
      id: radarItemId(source, url),
      track,
      source,
      title,
      url,
      ...(author ? { author } : {}),
      date: isoDate(repo.created_at || repo.pushed_at, nowIso),
      scoreValue: stars,
      scoreLabel: `${stars} ⭐`,
      ...(summary ? { summary } : {}),
    });
  }
  return items.sort((a, b) => b.scoreValue - a.scoreValue);
}

interface HnHit {
  objectID?: string;
  title?: string;
  url?: string | null;
  author?: string;
  created_at?: string;
  points?: number | null;
  num_comments?: number | null;
}

async function fetchHackerNews(
  track: RadarTrack,
  source: string,
  endpoint: string,
  signal?: AbortSignal,
): Promise<RadarItem[]> {
  const nowIso = new Date().toISOString();
  const text = await fetchText(endpoint, {
    headers: { 'User-Agent': GITHUB_USER_AGENT },
    signal,
  });
  const parsed = JSON.parse(text) as { hits?: HnHit[] };
  if (!Array.isArray(parsed?.hits)) throw new Error('来源格式不可用');

  const items: RadarItem[] = [];
  for (const hit of parsed.hits) {
    const title = cleanText(hit.title, 200);
    const fallbackUrl = hit.objectID ? `https://news.ycombinator.com/item?id=${hit.objectID}` : '';
    const url = safe(hit.url || '') || safe(fallbackUrl);
    if (!url || !title) continue;
    const points = Math.max(0, Math.round(Number(hit.points) || 0));
    const author = cleanText(hit.author, 80);
    const comments = Math.max(0, Math.round(Number(hit.num_comments) || 0));
    items.push({
      id: radarItemId(source, url),
      track,
      source,
      title,
      url,
      ...(author ? { author } : {}),
      date: isoDate(hit.created_at, nowIso),
      scoreValue: points,
      scoreLabel: `${points} 积分`,
      ...(comments > 0 ? { summary: `${comments} 条讨论` } : {}),
    });
  }
  return items.sort((a, b) => b.scoreValue - a.scoreValue);
}

interface HfPaperEntry {
  title?: string;
  summary?: string;
  publishedAt?: string;
  upvotes?: number;
  submittedBy?: { fullname?: string; name?: string };
  paper?: {
    id?: string;
    title?: string;
    summary?: string;
    upvotes?: number;
    publishedAt?: string;
    authors?: Array<{ name?: string }>;
  };
}

interface HfModelEntry {
  id?: string;
  author?: string;
  likes?: number;
  trendingScore?: number;
  lastModified?: string;
  createdAt?: string;
  pipeline_tag?: string;
}

async function fetchHuggingFace(
  signal?: AbortSignal,
  track: RadarTrack = 'ai_opensource',
): Promise<RadarItem[]> {
  const source = 'Hugging Face';
  const nowIso = new Date().toISOString();
  const headers = { 'User-Agent': GITHUB_USER_AGENT };

  let paperError: unknown;
  try {
    const text = await fetchText('https://huggingface.co/api/daily_papers', { headers, signal });
    const list = JSON.parse(text) as HfPaperEntry[];
    if (Array.isArray(list) && list.length > 0) {
      const items: RadarItem[] = [];
      for (const entry of list) {
        const paper = entry.paper;
        const paperId = cleanText(paper?.id, 60);
        const url = safe(paperId ? `https://huggingface.co/papers/${paperId}` : '');
        const title = cleanText(entry.title || paper?.title, 200);
        if (!url || !title) continue;
        const upvotes = Math.max(0, Math.round(Number(paper?.upvotes ?? entry.upvotes) || 0));
        const summary = cleanText(entry.summary || paper?.summary, 240);
        const author = cleanText(
          paper?.authors?.[0]?.name || entry.submittedBy?.fullname || entry.submittedBy?.name,
          80,
        );
        items.push({
          id: radarItemId(source, url),
          track,
          source,
          title,
          url,
          ...(author ? { author } : {}),
          date: isoDate(entry.publishedAt || paper?.publishedAt, nowIso),
          scoreValue: upvotes,
          scoreLabel: `${upvotes} 赞`,
          ...(summary ? { summary } : {}),
        });
      }
      if (items.length > 0) {
        return items.sort((a, b) => b.scoreValue - a.scoreValue).slice(0, 15);
      }
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    paperError = err;
  }

  // Fallback to Hugging Face trending models
  try {
    const text = await fetchText(
      'https://huggingface.co/api/models?sort=trendingScore&direction=-1&limit=15',
      { headers, signal },
    );
    const list = JSON.parse(text) as HfModelEntry[];
    if (!Array.isArray(list)) throw new Error('来源格式不可用');
    const items: RadarItem[] = [];
    for (const model of list) {
      const modelId = cleanText(model.id, 160);
      const url = safe(modelId ? `https://huggingface.co/${modelId}` : '');
      if (!url || !modelId) continue;
      const score = Math.max(0, Math.round(Number(model.likes ?? model.trendingScore) || 0));
      const author = cleanText(model.author || modelId.split('/')[0], 80);
      const summary = model.pipeline_tag ? `模型任务：${cleanText(model.pipeline_tag, 60)}` : undefined;
      items.push({
        id: radarItemId(source, url),
        track,
        source,
        title: modelId,
        url,
        ...(author ? { author } : {}),
        date: isoDate(model.lastModified || model.createdAt, nowIso),
        scoreValue: score,
        scoreLabel: `${score} 赞`,
        ...(summary ? { summary } : {}),
      });
    }
    return items.sort((a, b) => b.scoreValue - a.scoreValue).slice(0, 15);
  } catch (fallbackErr) {
    if (signal?.aborted) throw fallbackErr;
    throw paperError ?? fallbackErr;
  }
}

interface BilibiliVideo {
  bvid?: string;
  short_link_v2?: string;
  title?: string;
  tname?: string;
  desc?: string;
  pubdate?: number;
  owner?: { name?: string };
  stat?: { view?: number };
  rcmd_reason?: { content?: string };
}

async function fetchBilibili(
  track: RadarTrack,
  source: string,
  pattern: RegExp | null,
  fallbackTop8: boolean,
  signal?: AbortSignal,
): Promise<RadarItem[]> {
  if (!pattern) return [];
  const nowIso = new Date().toISOString();
  const text = await fetchText('https://api.bilibili.com/x/web-interface/popular?ps=50&pn=1', {
    headers: {
      'User-Agent': BILIBILI_USER_AGENT,
      Referer: 'https://www.bilibili.com/',
    },
    signal,
  });
  const parsed = JSON.parse(text) as { code?: number; data?: { list?: BilibiliVideo[] } };
  if (parsed?.code !== 0 || !Array.isArray(parsed?.data?.list)) {
    throw new Error('来源格式不可用');
  }

  const allVideos = parsed.data.list;
  const toItem = (v: BilibiliVideo, fallbackTag = false): RadarItem | null => {
    const title = cleanText(v.title, 200);
    const canonical = v.bvid ? `https://www.bilibili.com/video/${v.bvid}` : v.short_link_v2 || '';
    const url = safe(canonical);
    if (!url || !title) return null;
    const views = Math.max(0, Math.round(Number(v.stat?.view) || 0));
    const author = cleanText(v.owner?.name, 80);
    const tname = cleanText(v.tname, 40);
    const rawDesc = cleanText(v.rcmd_reason?.content || v.desc, 180);
    const prefix = fallbackTag ? (tname ? `[全站热门·${tname}] ` : '[全站热门] ') : tname ? `[${tname}] ` : '';
    const summary = cleanText(`${prefix}${rawDesc}`, 240);
    return {
      id: radarItemId(source, url),
      track,
      source,
      title,
      url,
      ...(author ? { author } : {}),
      date: isoDate(v.pubdate, nowIso),
      scoreValue: views,
      scoreLabel: formatBilibiliViews(views),
      ...(summary ? { summary } : {}),
    };
  };

  const matched = allVideos
    .filter((v) => pattern.test(`${v.tname || ''} ${v.title || ''} ${v.desc || ''}`))
    .map((v) => toItem(v, false))
    .filter((item): item is RadarItem => item !== null);

  if (matched.length >= 5 || !fallbackTop8) {
    return matched.sort((a, b) => b.scoreValue - a.scoreValue).slice(0, 15);
  }

  // Filter yielded < 5 for ai_opensource: take top 8 popular items tagged clearly
  return allVideos
    .map((v) => {
      const isMatch = pattern.test(`${v.tname || ''} ${v.title || ''} ${v.desc || ''}`);
      return toItem(v, !isMatch);
    })
    .filter((item): item is RadarItem => item !== null)
    .slice(0, 8);
}

function resolveBingNewsUrl(rawLink: string): string {
  const parsed = URL.parse(rawLink);
  if (!parsed) return '';
  if (
    /(?:^|\.)bing\.com$/i.test(parsed.hostname) &&
    parsed.pathname.toLowerCase().includes('/news/apiclick.aspx')
  ) {
    const target = parsed.searchParams.get('url');
    if (target !== null) {
      return target ? safe(target) : '';
    }
  }
  return safe(rawLink);
}

async function fetchRssFeed(
  track: RadarTrack,
  source: string,
  url: string,
  options: {
    resolveUrl: (rawLink: string) => string;
    authorTags: string[];
    signal?: AbortSignal;
  },
): Promise<RadarItem[]> {
  const nowIso = new Date().toISOString();
  const xml = await fetchText(url, {
    headers: { 'User-Agent': GITHUB_USER_AGENT },
    signal: options.signal,
  });
  if (!xml.includes('<rss')) throw new Error('来源格式不可用');

  const items: RadarItem[] = [];
  for (const chunk of xml.split(/<item(?:\s[^>]*)?>/i).slice(1)) {
    const title = cleanText(xmlTag(chunk, 'title'), 200);
    const link = options.resolveUrl(xmlTag(chunk, 'link'));
    if (!link || !title) continue;
    let rawAuthor = '';
    for (const tagName of options.authorTags) {
      rawAuthor = xmlTag(chunk, tagName);
      if (rawAuthor) break;
    }
    const author = cleanText(rawAuthor, 80);
    const summary = cleanHtmlSummary(xmlTag(chunk, 'description'), 240);
    items.push({
      id: radarItemId(source, link),
      track,
      source,
      title,
      url: link,
      ...(author ? { author } : {}),
      date: isoDate(xmlTag(chunk, 'pubDate'), nowIso),
      scoreValue: 0,
      scoreLabel: author ? `媒体 · ${author}` : '近期报道',
      ...(summary ? { summary } : {}),
    });
    if (items.length >= 15) break;
  }
  return items;
}

async function fetchGoogleNews(
  track: RadarTrack,
  source: string,
  q: string,
  signal?: AbortSignal,
): Promise<RadarItem[]> {
  if (!q.trim()) return [];
  const params = new URLSearchParams({
    q,
    hl: 'zh-CN',
    gl: 'CN',
    ceid: 'CN:zh-Hans',
  });
  return fetchRssFeed(track, source, `https://news.google.com/rss/search?${params.toString()}`, {
    resolveUrl: safe,
    authorTags: ['source'],
    signal,
  });
}

async function fetchBingNews(
  track: RadarTrack,
  source: string,
  q: string,
  signal?: AbortSignal,
): Promise<RadarItem[]> {
  if (!q.trim()) return [];
  const params = new URLSearchParams({
    q,
    format: 'rss',
    mkt: 'zh-CN',
  });
  return fetchRssFeed(track, source, `https://www.bing.com/news/search?${params.toString()}`, {
    resolveUrl: resolveBingNewsUrl,
    authorTags: ['News:Source', 'source'],
    signal,
  });
}

function formatGithubKeywordQuery(keywords: string[], since14d: string): string {
  const terms = keywords
    .map((k) => k.replace(/"/g, '').trim())
    .filter(Boolean)
    .map((k) => (/\s/.test(k) ? `"${k}"` : k));
  if (!terms.length) return `created:>${since14d}`;
  const clause = terms.length === 1 ? terms[0] : `(${terms.join(' OR ')})`;
  return `${clause} created:>${since14d}`;
}

function tasksForCustomTrack(
  track: RadarTrack,
  customTrack: CustomRadarTrack,
  signal?: AbortSignal,
): SourceTask[] {
  const keywords = customTrack.keywords.map((k) => k.trim()).filter(Boolean);
  const since14d = daysAgoDate(14);
  const since14dSec = Math.floor((Date.now() - 14 * 86_400_000) / 1000);
  const seenSources = new Set<RadarSourceKind>();
  const tasks: SourceTask[] = [];

  for (const kind of customTrack.sources) {
    if (seenSources.has(kind)) continue;
    seenSources.add(kind);
    switch (kind) {
      case 'github':
        tasks.push({
          source: 'GitHub 飙升',
          run: () =>
            keywords.length
              ? fetchGithubRepos(
                  track,
                  'GitHub 飙升',
                  formatGithubKeywordQuery(keywords, since14d),
                  signal,
                )
              : Promise.resolve([]),
        });
        break;
      case 'hackernews': {
        const hnParams = new URLSearchParams({
          query: keywords.join(' '),
          tags: 'story',
          numericFilters: `created_at_i>${since14dSec}`,
          hitsPerPage: '20',
          removeWordsIfNoResults: 'allOptional',
        });
        tasks.push({
          source: 'Hacker News',
          run: () =>
            keywords.length
              ? fetchHackerNews(
                  track,
                  'Hacker News',
                  `https://hn.algolia.com/api/v1/search?${hnParams.toString()}`,
                  signal,
                )
              : Promise.resolve([]),
        });
        break;
      }
      case 'huggingface':
        tasks.push({
          source: 'Hugging Face',
          run: () => fetchHuggingFace(signal, track),
        });
        break;
      case 'bilibili': {
        const pattern = buildKeywordRegex(keywords);
        tasks.push({
          source: 'B站热门',
          run: () => fetchBilibili(track, 'B站热门', pattern, false, signal),
        });
        break;
      }
      case 'google_news':
        tasks.push({
          source: 'Google 新闻',
          run: () =>
            fetchGoogleNews(
              track,
              'Google 新闻',
              keywords.length ? `(${keywords.join(' OR ')}) when:7d` : '',
              signal,
            ),
        });
        break;
      case 'bing_news':
        tasks.push({
          source: 'Bing 新闻',
          run: () => fetchBingNews(track, 'Bing 新闻', keywords.join(' OR '), signal),
        });
        break;
    }
  }
  return tasks;
}

function sourceErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  return /^HTTP \d{3}$/.test(message) ? message : '网络超时或来源暂不可用';
}

interface SourceTask {
  source: string;
  run: () => Promise<RadarItem[]>;
}

function tasksForTrack(
  track: RadarTrack,
  signal?: AbortSignal,
  customTrack?: CustomRadarTrack,
): SourceTask[] {
  if (customTrack) {
    return tasksForCustomTrack(track, customTrack, signal);
  }
  const since14d = daysAgoDate(14);
  if (track === 'ai_opensource') {
    return [
      {
        source: 'GitHub 飙升',
        run: () => fetchGithubRepos('ai_opensource', 'GitHub 飙升', `created:>${since14d}`, signal),
      },
      {
        source: 'Hacker News',
        run: () =>
          fetchHackerNews(
            'ai_opensource',
            'Hacker News',
            'https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=20',
            signal,
          ),
      },
      {
        source: 'Hugging Face',
        run: () => fetchHuggingFace(signal, 'ai_opensource'),
      },
      {
        source: 'B站热门',
        run: () => fetchBilibili('ai_opensource', 'B站热门', AI_BILI_PATTERN, true, signal),
      },
    ];
  }

  if (track === 'business_global') {
    return [
      {
        source: 'HN 创业与产品',
        run: () =>
          fetchHackerNews(
            'business_global',
            'HN 创业与产品',
            'https://hn.algolia.com/api/v1/search_by_date?tags=show_hn&numericFilters=points>15&hitsPerPage=20',
            signal,
          ),
      },
      {
        source: 'GitHub 商业工具',
        run: () =>
          fetchGithubRepos(
            'business_global',
            'GitHub 商业工具',
            `saas OR automation OR agent OR indie OR workflow created:>${since14d}`,
            signal,
          ),
      },
      {
        source: 'Google 新闻商业出海',
        run: () =>
          fetchGoogleNews(
            'business_global',
            'Google 新闻商业出海',
            '(AI 出海 OR 独立开发 OR SaaS 创业 OR 跨境电商) when:7d',
            signal,
          ),
      },
      {
        source: 'B站商业财经',
        run: () => fetchBilibili('business_global', 'B站商业财经', BUSINESS_BILI_PATTERN, false, signal),
      },
    ];
  }

  return [];
}

export async function fetchRadarSources(
  track: RadarTrack,
  options?: { signal?: AbortSignal; customTrack?: CustomRadarTrack },
): Promise<{ items: RadarItem[]; sources: RadarSourceStatus[] }> {
  const signal = options?.signal;
  const tasks = tasksForTrack(track, signal, options?.customTrack);

  const batches = await Promise.all(
    tasks.map(async (task) => {
      try {
        const raw = await task.run();
        return { source: task.source, items: raw, error: '' };
      } catch (error) {
        if (signal?.aborted) throw error;
        return { source: task.source, items: [] as RadarItem[], error: sourceErrorMessage(error) };
      }
    }),
  );

  // Deduplicate by normalized safe URL across sources while interleaving fairly
  const seenUrls = new Set<string>();
  const dedupedBatches = batches.map((batch) => {
    const kept: RadarItem[] = [];
    for (const item of batch.items) {
      const normalized = safe(item.url);
      if (!normalized || seenUrls.has(normalized)) continue;
      seenUrls.add(normalized);
      kept.push(normalized === item.url ? item : { ...item, url: normalized, id: radarItemId(item.source, normalized) });
    }
    return { ...batch, items: kept };
  });

  // Round-robin interleave so every source gets fair representation at the top of the feed
  const interleaved: RadarItem[] = [];
  let index = 0;
  while (true) {
    let added = false;
    for (const batch of dedupedBatches) {
      if (index < batch.items.length) {
        interleaved.push(batch.items[index]);
        added = true;
      }
    }
    if (!added) break;
    index++;
  }

  const sources: RadarSourceStatus[] = dedupedBatches.map((batch) => ({
    source: batch.source,
    count: batch.items.length,
    error: batch.error,
  }));

  return { items: interleaved, sources };
}
