import { BadRequestException } from '@nestjs/common';
export const platforms = ['Google 新闻', 'Hacker News', 'YouTube', 'Bluesky', '抖音', 'TikTok', 'Instagram', 'X'];
export type Query = { topic: string; days: number; deep: boolean; platforms: string[]; account: string };
export type Hit = {
  title: string;
  url: string;
  date: string;
  platform: string;
  author: string;
  metric?: string;
  fresh?: boolean;
  change?: number;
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
export function query(data: Query): Query {
  if (
    ![1, 7, 30, 90].includes(data?.days) ||
    !Array.isArray(data.platforms) ||
    !data.platforms.length ||
    data.platforms.some((p) => !platforms.includes(p))
  )
    throw new BadRequestException('请选择平台和时间范围');
  return {
    topic: clean(data.topic, 80),
    days: data.days,
    deep: data.deep === true,
    platforms: [...new Set(data.platforms)].sort(),
    account: data.account ? clean(data.account, 100) : '',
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
  const raw = new RegExp('<' + name + '(?: [^>]*)?>([\\s\\S]*?)</' + name + '>').exec(xml)?.[1] || '';
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}
async function read(base: string, params: Record<string, string>) {
  const r = await fetch(base + '?' + new URLSearchParams(params), {
    redirect: 'error',
    signal: AbortSignal.timeout(14000),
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
async function source(platform: string, q: Query, since: number): Promise<Hit[]> {
  const limit = q.deep ? '80' : '20';
  const account = q.account.replace(/^@/, '');
  if (platform === 'Hacker News') {
    if (account && !/^[\w-]+$/.test(account)) throw new Error('请填写 HN 用户名');
    const data = JSON.parse(
      await read('https://hn.algolia.com/api/v1/search_by_date', {
        query: q.topic,
        tags: 'story' + (account ? ',author_' + account : ''),
        numericFilters: 'created_at_i>' + Math.floor(since / 1000),
        hitsPerPage: limit,
      }),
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
      await read('https://public.api.bsky.app/xrpc/app.bsky.feed.searchPosts', {
        q: q.topic,
        since: new Date(since).toISOString(),
        sort: 'latest',
        limit,
        ...(account && { author: account }),
      }),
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
  if (platform === 'YouTube') {
    if (!/^UC[\w-]{22}$/.test(account)) throw new Error('请填写 YouTube 频道 ID（UC 开头）');
    const xml = await read('https://www.youtube.com/feeds/videos.xml', { channel_id: account });
    if (!xml.includes('<feed')) throw new Error();
    return xml
      .split('<entry>')
      .slice(1)
      .filter((x) => tag(x, 'title').toLowerCase().includes(q.topic.toLowerCase()))
      .map((x) => ({
        platform,
        title: tag(x, 'title'),
        date: tag(x, 'published'),
        author: tag(x, 'name'),
        url: 'https://www.youtube.com/watch?v=' + tag(x, 'yt:videoId'),
        metric: /<media:statistics views="(\d+)"/.exec(x)?.[1]?.concat(' 播放'),
      }));
  }
  const sites: Record<string, string> = {
    抖音: 'douyin.com',
    TikTok: 'tiktok.com',
    Instagram: 'instagram.com',
    X: 'x.com',
  };
  const xml = await read('https://news.google.com/rss/search', {
    q: [q.topic, account, sites[platform] ? 'site:' + sites[platform] : '', 'when:' + q.days + 'd']
      .filter(Boolean)
      .join(' '),
    hl: 'zh-CN',
    gl: 'CN',
    ceid: 'CN:zh-Hans',
  });
  if (!xml.includes('<rss')) throw new Error();
  return xml
    .split('<item>')
    .slice(1)
    .map((x) => ({
      title: tag(x, 'title'),
      url: tag(x, 'link'),
      date: tag(x, 'pubDate'),
      author: tag(x, 'source'),
      platform,
    }));
}
export const titleKey = (title: string) => title.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
export async function research(q: Query) {
  const since = Date.now() - q.days * 86400000;
  const batches = await Promise.all(
    q.platforms.map(async (platform) => {
      try {
        const raw = await source(platform, q, since);
        const hits: Hit[] = [];
        for (const h of raw) {
          const date = Date.parse(h.date),
            url = safe(h.url);
          if (!h.title?.trim() || !url || !(date >= since && date <= Date.now())) continue;
          hits.push({
            ...h,
            title: h.title.trim().slice(0, 300),
            url,
            date: new Date(date).toISOString(),
            author: h.author?.slice(0, 100) || '',
          });
          if (hits.length >= (q.deep ? 40 : 8)) break;
        }
        return { platform, hits, error: '' };
      } catch (e) {
        const message = e instanceof Error ? e.message : '';
        return {
          platform,
          hits: [],
          error: /^(HTTP \d{3}|请填写)/.test(message) ? message : '网络超时或来源格式不可用',
        };
      }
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
    });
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
