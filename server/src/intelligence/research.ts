import { BadRequestException } from '@nestjs/common';

export const platforms = [
  'Bing 新闻',
  'Google 新闻',
  'Hacker News',
  'YouTube',
  'Bluesky',
  '抖音',
  'TikTok',
  'Instagram',
  'X',
] as const;
export const researchModes = ['video_topics', 'industry_brief', 'competitor_watch'] as const;
export type ResearchMode = (typeof researchModes)[number];

export type Query = {
  topic: string;
  days: number;
  deep: boolean;
  platforms: string[];
  account: string;
  mode?: ResearchMode;
};

export type Hit = {
  title: string;
  url: string;
  date: string;
  platform: string;
  author: string;
  metric?: string;
  fresh?: boolean;
  change?: number;
  excerpt?: string;
  contentStatus?: 'full' | 'title_only';
};

export type AiFinding = {
  point: string;
  detail: string;
  sourceIds: number[];
};

export type AiTopicCard = {
  id: string;
  title: string;
  angle: string;
  audience: string;
  hook: string;
  outline: string[];
  storyDraft: string;
  riskNote: string;
  sourceIds: number[];
};

export type AiAnalysis = {
  status: 'ai' | 'fallback';
  fallbackReason?: string;
  mode: ResearchMode;
  searchQueries: string[];
  summary: string;
  findings: AiFinding[];
  topics: AiTopicCard[];
  filteredOutCount: number;
  articlesReadCount: number;
  generatedAt: string;
};

export type Feedback = {
  url: string;
  topic: string;
  views: number;
  likes: number;
  date: string;
  platform: string;
};

export function clean(value: unknown, max = 120) {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new BadRequestException('请检查文字长度和必填项');
  return value.trim();
}

export function query(data: Query): Query & { mode: ResearchMode } {
  if (
    ![1, 7, 30, 90].includes(data?.days) ||
    !Array.isArray(data.platforms) ||
    !data.platforms.length ||
    data.platforms.some((p) => !(platforms as readonly string[]).includes(p))
  )
    throw new BadRequestException('请选择平台和时间范围');
  if (data.mode !== undefined && !(researchModes as readonly string[]).includes(data.mode))
    throw new BadRequestException('请选择有效的研究模式');
  return {
    topic: clean(data.topic, 240),
    days: data.days,
    deep: data.deep === true,
    platforms: [...new Set(data.platforms)].sort(),
    account: data.account ? clean(data.account, 100) : '',
    mode: data.mode ?? 'video_topics',
  };
}

export function safe(value: string) {
  const url = URL.parse(value);
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) return '';
  url.hash = '';
  for (const k of [...url.searchParams.keys()]) if (/^(utm_|fbclid|gclid)/i.test(k)) url.searchParams.delete(k);
  return url.href;
}

function tag(xml: string, name: string) {
  const raw = new RegExp('<' + name + '(?: [^>]*)?>([\\s\\S]*?)</' + name + '>', 'i').exec(xml)?.[1] || '';
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&(apos|#39);/gi, "'")
    .replace(/&#(\d+);/g, (_, num) => {
      const code = Number(num);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

function cleanExcerpt(rawDescription: string): string {
  if (!rawDescription) return '';
  const decoded = decodeHtmlEntities(rawDescription);
  const plain = decoded
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  return decodeHtmlEntities(plain).replace(/\s+/g, ' ').trim().slice(0, 260);
}

function isGoogleNewsHost(hostname: string): boolean {
  return /(?:^|\.)news\.google\.com$/i.test(hostname.replace(/\.$/, ''));
}

function unwrapBingUrl(rawLink: string): string {
  const parsed = URL.parse(rawLink);
  if (!parsed) return '';
  if (/(?:^|\.)bing\.com$/i.test(parsed.hostname) && /\/news\/apiclick\.aspx/i.test(parsed.pathname)) {
    const target = parsed.searchParams.get('url');
    if (target) {
      const cleaned = safe(target);
      if (cleaned) return cleaned;
    }
  }
  return safe(rawLink);
}

function unwrapGoogleNewsUrl(rawLink: string): string {
  const parsed = URL.parse(rawLink);
  if (!parsed) return '';
  if (!isGoogleNewsHost(parsed.hostname)) return safe(rawLink);

  const paramUrl = parsed.searchParams.get('url');
  if (paramUrl) {
    const cleaned = safe(paramUrl);
    const host = cleaned ? URL.parse(cleaned)?.hostname ?? '' : '';
    if (cleaned && host && !isGoogleNewsHost(host)) return cleaned;
  }

  const articleMatch = /\/(?:rss\/)?articles\/([A-Za-z0-9_-]+)/.exec(parsed.pathname);
  if (articleMatch) {
    try {
      const buf = Buffer.from(articleMatch[1], 'base64url');
      // 旧版 Google News RSS 链接使用 protobuf 头 0x08 0x13 0x22 + varint 长度编码原址
      if (buf.length > 5 && buf[0] === 0x08 && buf[1] === 0x13 && buf[2] === 0x22) {
        let len = 0;
        let shift = 0;
        let offset = 3;
        while (offset < buf.length && shift < 28) {
          const b = buf[offset++];
          len |= (b & 0x7f) << shift;
          if ((b & 0x80) === 0) break;
          shift += 7;
        }
        if (len > 0 && offset + len <= buf.length) {
          const candidate = buf.subarray(offset, offset + len).toString('utf8');
          const cleaned = safe(candidate);
          const host = cleaned ? URL.parse(cleaned)?.hostname ?? '' : '';
          if (cleaned && host && !isGoogleNewsHost(host)) return cleaned;
        }
      }
    } catch {
      // 忽略异常编码格式并回退保留原链接
    }
  }

  return safe(rawLink);
}

async function read(base: string, params: Record<string, string>, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(14000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const r = await fetch(base + '?' + new URLSearchParams(params), {
    redirect: 'error',
    signal: combined,
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  if (!r.body) throw new Error();
  let size = 0;
  const chunks = [];
  for await (const chunk of r.body) {
    size += chunk.length;
    if (size > 4000000) throw new Error();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}

async function source(
  platform: string,
  q: Query,
  since: number,
  searchTerm: string,
  signal?: AbortSignal,
): Promise<Hit[]> {
  const limit = q.deep ? '80' : '20';
  const account = q.account.replace(/^@/, '');
  if (platform === 'Hacker News') {
    if (account && !/^[\w-]+$/.test(account)) throw new Error('请填写 HN 用户名');
    const data = JSON.parse(
      await read(
        'https://hn.algolia.com/api/v1/search_by_date',
        {
          query: searchTerm,
          tags: 'story' + (account ? ',author_' + account : ''),
          numericFilters: 'created_at_i>' + Math.floor(since / 1000),
          hitsPerPage: limit,
        },
        signal,
      ),
    );
    return data.hits.map(
      (h: { title: string; objectID: string; author: string; created_at: string; points: number }) => ({
        platform,
        title: h.title,
        url: 'https://news.ycombinator.com/item?id=' + h.objectID,
        author: h.author,
        date: h.created_at,
        metric: h.points + ' 积分',
      }),
    );
  }
  if (platform === 'Bluesky') {
    const data = JSON.parse(
      await read(
        'https://public.api.bsky.app/xrpc/app.bsky.feed.searchPosts',
        {
          q: searchTerm,
          since: new Date(since).toISOString(),
          sort: 'latest',
          limit,
          ...(account && { author: account }),
        },
        signal,
      ),
    );
    return data.posts.map(
      (p: {
        record: { text: string; createdAt: string };
        author: { handle: string };
        uri: string;
        likeCount: number;
      }) => ({
        platform,
        title: p.record.text,
        url: 'https://bsky.app/profile/' + p.author.handle + '/post/' + p.uri.split('/').pop(),
        author: p.author.handle,
        date: p.record.createdAt,
        metric: p.likeCount + ' 赞',
      }),
    );
  }
  if (platform === 'Bing 新闻') {
    const xml = await read(
      'https://www.bing.com/news/search',
      {
        q: [searchTerm, account].filter(Boolean).join(' '),
        format: 'rss',
        mkt: 'zh-CN',
      },
      signal,
    );
    if (!xml.includes('<rss')) throw new Error();
    return xml
      .split('<item>')
      .slice(1)
      .map((x) => {
        const excerpt = cleanExcerpt(tag(x, 'description'));
        return {
          title: tag(x, 'title'),
          url: unwrapBingUrl(tag(x, 'link')),
          date: tag(x, 'pubDate'),
          author: tag(x, 'News:Source') || tag(x, 'source'),
          platform,
          ...(excerpt ? { excerpt } : {}),
        };
      });
  }
  const sites: Record<string, string> = {
    抖音: 'douyin.com',
    TikTok: 'tiktok.com',
    Instagram: 'instagram.com',
    X: 'x.com',
  };
  const xml = await read(
    'https://news.google.com/rss/search',
    {
      q: [searchTerm, account, sites[platform] ? 'site:' + sites[platform] : '', 'when:' + q.days + 'd']
        .filter(Boolean)
        .join(' '),
      hl: 'zh-CN',
      gl: 'CN',
      ceid: 'CN:zh-Hans',
    },
    signal,
  );
  if (!xml.includes('<rss')) throw new Error();
  return xml
    .split('<item>')
    .slice(1)
    .map((x) => {
      const excerpt = cleanExcerpt(tag(x, 'description'));
      return {
        title: tag(x, 'title'),
        url: unwrapGoogleNewsUrl(tag(x, 'link')),
        date: tag(x, 'pubDate'),
        author: tag(x, 'source'),
        platform,
        ...(excerpt ? { excerpt } : {}),
      };
    });
}

async function youtubeSource(q: Query, searchTerms: string[], signal?: AbortSignal): Promise<Hit[]> {
  const account = q.account.replace(/^@/, '');
  if (!/^UC[\w-]{22}$/.test(account)) throw new Error('请填写 YouTube 频道 ID（UC 开头）');
  const xml = await read('https://www.youtube.com/feeds/videos.xml', { channel_id: account }, signal);
  if (!xml.includes('<feed')) throw new Error();
  const terms = searchTerms.map((t) => t.toLowerCase());
  return xml
    .split('<entry>')
    .slice(1)
    .filter((x) => {
      const t = tag(x, 'title').toLowerCase();
      return terms.some((term) => t.includes(term));
    })
    .map((x) => ({
      platform: 'YouTube',
      title: tag(x, 'title'),
      date: tag(x, 'published'),
      author: tag(x, 'name'),
      url: 'https://www.youtube.com/watch?v=' + tag(x, 'yt:videoId'),
      metric: /<media:statistics views="(\d+)"/.exec(x)?.[1]?.concat(' 播放'),
    }));
}

export const titleKey = (title: string) => title.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

export type SearchQueriesByLang = {
  zh?: string[];
  en?: string[];
};

const ZH_FIRST_PLATFORMS = new Set<string>(['Bing 新闻', 'Google 新闻', '抖音', 'TikTok', 'Instagram', 'X']);
const EN_FIRST_PLATFORMS = new Set<string>(['Hacker News', 'Bluesky']);

function normalizeQueryList(raw?: string[], max = 3): string[] {
  if (!Array.isArray(raw)) return [];
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const s = item.trim().slice(0, 80);
    if (!s || seen.has(s.toLowerCase())) continue;
    seen.add(s.toLowerCase());
    cleaned.push(s);
    if (cleaned.length >= max) break;
  }
  return cleaned;
}

function normalizeQueries(topic: string, searchQueries?: string[]): string[] {
  const cleaned = normalizeQueryList(searchQueries, 3);
  return cleaned.length ? cleaned : [topic.trim().slice(0, 80)];
}

function termsForPlatform(
  platform: string,
  baseTerms: string[],
  explicitBase: string[],
  zhTerms: string[],
  enTerms: string[],
): string[] {
  if (!zhTerms.length && !enTerms.length) return baseTerms;
  if (platform === 'YouTube') {
    const merged = normalizeQueryList([...zhTerms, ...enTerms, ...explicitBase], 6);
    return merged.length ? merged : baseTerms;
  }
  if (EN_FIRST_PLATFORMS.has(platform)) {
    return enTerms.length ? enTerms : baseTerms;
  }
  if (ZH_FIRST_PLATFORMS.has(platform)) {
    return zhTerms.length ? zhTerms : baseTerms;
  }
  return baseTerms;
}

export async function research(
  q: Query,
  options?: { searchQueries?: string[]; searchQueriesByLang?: SearchQueriesByLang; signal?: AbortSignal },
) {
  const since = Date.now() - q.days * 86400000;
  const baseTerms = normalizeQueries(q.topic, options?.searchQueries);
  const explicitBase = normalizeQueryList(options?.searchQueries, 6);
  const zhTerms = normalizeQueryList(options?.searchQueriesByLang?.zh, 3);
  const enTerms = normalizeQueryList(options?.searchQueriesByLang?.en, 3);
  const perSourceLimit = q.deep ? 40 : 8;
  const totalLimit = q.deep ? 80 : 32;
  const signal = options?.signal;

  const batches = await Promise.all(
    q.platforms.map(async (platform) => {
      const searchTerms = termsForPlatform(platform, baseTerms, explicitBase, zhTerms, enTerms);
      const validHits: Hit[] = [];
      let succeeded = false;
      let firstError = '';

      const collectRaw = (raw: Hit[]) => {
        for (const h of raw) {
          const date = Date.parse(h.date);
          const url = safe(h.url);
          if (!h.title?.trim() || !url || !(date >= since && date <= Date.now())) continue;
          const excerpt = h.excerpt?.trim().slice(0, 260);
          validHits.push({
            ...h,
            title: h.title.trim().slice(0, 300),
            url,
            date: new Date(date).toISOString(),
            author: h.author?.slice(0, 100) || '',
            ...(excerpt ? { excerpt } : {}),
          });
        }
      };

      if (platform === 'YouTube') {
        try {
          const raw = await youtubeSource(q, searchTerms, signal);
          succeeded = true;
          collectRaw(raw);
        } catch (e) {
          if (signal?.aborted) throw e;
          const message = e instanceof Error ? e.message : '';
          firstError = /^(HTTP \d{3}|请填写)/.test(message) ? message : '网络超时或来源格式不可用';
        }
      } else {
        const results = await Promise.all(
          searchTerms.map(async (term) => {
            try {
              const raw = await source(platform, q, since, term, signal);
              return { raw, error: '' };
            } catch (e) {
              if (signal?.aborted) throw e;
              const message = e instanceof Error ? e.message : '';
              return {
                raw: [] as Hit[],
                error: /^(HTTP \d{3}|请填写)/.test(message) ? message : '网络超时或来源格式不可用',
              };
            }
          }),
        );
        for (const r of results) {
          if (!r.error) {
            succeeded = true;
            collectRaw(r.raw);
          } else if (!firstError) {
            firstError = r.error;
          }
        }
      }

      // Per-source dedup and cap before global merge
      const localSeen = new Set<string>();
      const capped: Hit[] = [];
      for (const h of validHits.sort((a, b) => b.date.localeCompare(a.date))) {
        const key = h.platform + ':' + titleKey(h.title);
        if (localSeen.has(h.url) || localSeen.has(key)) continue;
        localSeen.add(h.url);
        localSeen.add(key);
        capped.push(h);
        if (capped.length >= perSourceLimit) break;
      }

      return { platform, hits: capped, error: succeeded ? '' : firstError };
    }),
  );

  const seen = new Set<string>();
  const hits = batches
    .flatMap((b) => b.hits)
    .sort((a, b) => b.date.localeCompare(a.date))
    .filter((h) => {
      const key = h.platform + ':' + titleKey(h.title);
      if (seen.has(h.url) || seen.has(key)) return false;
      seen.add(h.url);
      seen.add(key);
      return true;
    })
    .slice(0, totalLimit);

  return {
    hits,
    sources: batches.map((b) => ({
      platform: b.platform,
      error: b.error,
      count: hits.filter((h) => h.platform === b.platform).length,
    })),
  };
}

// 只对同一主题比较合并后的点赞率，不把小样本当成趋势预测。
export function review(rows: Feedback[]) {
  return [...new Set(rows.map((r) => r.topic))]
    .map((topic) => {
      const sample = rows.filter((r) => r.topic === topic);
      const views = sample.reduce((n, r) => n + r.views, 0),
        likes = sample.reduce((n, r) => n + r.likes, 0);
      return { topic, count: sample.length, views, likes, rate: views ? likes / views : null };
    })
    .sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1));
}
