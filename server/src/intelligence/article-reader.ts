import { lookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import { isIP } from 'node:net';
import type { Hit } from './research';

const MAX_REDIRECTS = 4;
const MAX_BODY_BYTES = 512 * 1024;
const ARTICLE_TIMEOUT_MS = 8_000;
const FULL_TEXT_MAX_CHARS = 1_800;
const EXCERPT_MAX_CHARS = 260;

export type LookupFn = (hostname: string, options: { all: true; verbatim: true }) => Promise<LookupAddress[]>;
export type FetchFn = typeof fetch;

export interface ReadArticleResult {
  fullText: string;
  excerpt: string;
}

export interface ReadArticlesOptions {
  maxArticles: number;
  concurrency?: number;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number, succeeded: number) => void;
  lookupFn?: LookupFn;
  fetchFn?: FetchFn;
}

function isPublicIpv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b, c] = nums;
  if (a === 0) return false; // 0.0.0.0/8
  if (a === 10) return false; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10
  if (a === 127) return false; // 127.0.0.0/8
  if (a === 169 && b === 254) return false; // 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24
  if (a === 192 && b === 168) return false; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15
  if (a >= 224) return false; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
  return true;
}

function parseIpv6Hextets(ip: string): number[] | null {
  const zoneIdx = ip.indexOf('%');
  const clean = zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip;
  const halves = clean.split('::');
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = tok.split('.').map(Number);
        if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  const left = parseSide(halves[0]);
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseSide(halves[1]);
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

export function isPublicIp(raw: string): boolean {
  const ip = raw.trim();
  const kind = isIP(ip);
  if (kind === 4) return isPublicIpv4(ip);
  if (kind !== 6) return false;

  const h = parseIpv6Hextets(ip);
  if (!h) return false;

  const isAllZeroPrefix = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
  // :: (unspecified) and ::1 (loopback)
  if (isAllZeroPrefix && h[5] === 0 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) return false;
  // IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::/96
  if (isAllZeroPrefix && (h[5] === 0xffff || h[5] === 0)) {
    const v4 = `${(h[6] >> 8) & 0xff}.${h[6] & 0xff}.${(h[7] >> 8) & 0xff}.${h[7] & 0xff}`;
    return isPublicIpv4(v4);
  }
  // fc00::/7 (unique local)
  if ((h[0] & 0xfe00) === 0xfc00) return false;
  // fe80::/10 (link-local)
  if ((h[0] & 0xffc0) === 0xfe80) return false;
  // ff00::/8 (multicast)
  if ((h[0] & 0xff00) === 0xff00) return false;
  // 2001:db8::/32 (documentation)
  if (h[0] === 0x2001 && h[1] === 0x0db8) return false;
  return true;
}

function isAllowedHostname(hostname: string): boolean {
  const host = hostname.replace(/\.$/, '').toLowerCase();
  if (!host) return false;
  if (host === 'localhost' || /\.(localhost|local|internal|lan|home)$/i.test(host)) return false;
  return true;
}

async function assertSafeUrl(rawUrl: string, lookupFn: LookupFn): Promise<URL> {
  const parsed = URL.parse(rawUrl);
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('不允许的链接协议');
  }
  const rawHost = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!isAllowedHostname(rawHost)) {
    throw new Error('不允许访问本机或内网域名');
  }
  if (isIP(rawHost)) {
    if (!isPublicIp(rawHost)) throw new Error('不允许访问非公网 IP');
    return parsed;
  }
  const records = await lookupFn(rawHost, { all: true, verbatim: true });
  if (!records.length || records.some((r) => !isPublicIp(r.address))) {
    throw new Error('目标地址解析到非公网 IP');
  }
  return parsed;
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

function stripTagsToText(fragment: string): string {
  const noHidden = fragment
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|nav|header|footer|aside|form|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  const withNewlines = noHidden
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|h[1-6]|tr|blockquote|section|article)>/gi, '\n');
  const plain = decodeHtmlEntities(withNewlines.replace(/<[^>]+>/g, ' '));
  return plain
    .replace(/\r/g, '')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function isShellContent(text: string, finalUrl: string): boolean {
  if (text.length < 80) return true;
  if (/^https?:\/\/news\.google\.com\//i.test(finalUrl)) return true;
  const lower = text.toLowerCase();
  if (lower.includes('just a moment...') && lower.includes('cloudflare')) return true;
  if (lower.includes('enable javascript') && text.length < 240) return true;
  return false;
}

function extractRoleMain(html: string): string | null {
  const openMatch = /<([a-z][a-z0-9]*)\b[^>]*\brole\s*=\s*(?:"main"|'main'|main\b)[^>]*>/i.exec(html);
  if (!openMatch) return null;
  const tagName = openMatch[1].toLowerCase();
  const start = openMatch.index + openMatch[0].length;
  const scanner = new RegExp(`<(/?)${tagName}\\b[^>]*>`, 'gi');
  scanner.lastIndex = start;
  let depth = 1;
  let match: RegExpExecArray | null;
  while ((match = scanner.exec(html)) !== null) {
    const isClose = match[1] === '/';
    const isSelfClose = !isClose && match[0].endsWith('/>');
    if (isClose) {
      depth--;
      if (depth === 0) return html.slice(start, match.index);
    } else if (!isSelfClose) {
      depth++;
    }
  }
  return html.slice(start);
}

function extractMetaDescription(html: string): string {
  const metaTags = html.match(/<meta\b[^>]{0,1000}>/gi);
  if (!metaTags) return '';
  for (const tagStr of metaTags) {
    if (!/\b(?:name|property)\s*=\s*(?:"(?:description|og:description)"|'(?:description|og:description)')/i.test(tagStr)) {
      continue;
    }
    const contentMatch = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tagStr);
    const raw = contentMatch?.[1] ?? contentMatch?.[2] ?? '';
    const text = stripTagsToText(raw);
    if (text.length >= 80) return text;
  }
  return '';
}

export function extractReadableText(html: string, finalUrl = ''): string {
  const articleMatch = /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(html);
  if (articleMatch) {
    const text = stripTagsToText(articleMatch[1]);
    if (!isShellContent(text, finalUrl) && text.length >= 120) return text;
  }
  const mainMatch = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(html);
  if (mainMatch) {
    const text = stripTagsToText(mainMatch[1]);
    if (!isShellContent(text, finalUrl) && text.length >= 120) return text;
  }
  const roleMainHtml = extractRoleMain(html);
  if (roleMainHtml !== null) {
    const text = stripTagsToText(roleMainHtml);
    if (!isShellContent(text, finalUrl) && text.length >= 120) return text;
  }
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  const bodyText = stripTagsToText(bodyMatch ? bodyMatch[1] : html);
  if (!isShellContent(bodyText, finalUrl)) return bodyText;

  const metaText = extractMetaDescription(html);
  return metaText && !isShellContent(metaText, finalUrl) ? metaText : '';
}

function detectCharset(buf: Buffer, contentType: string): string | undefined {
  const headerCharset = /charset\s*=\s*["']?([a-zA-Z0-9._-]+)/i.exec(contentType)?.[1]?.trim();
  if (headerCharset) return headerCharset;
  const head = buf.subarray(0, 2048).toString('latin1');
  return /<meta\b[^>]*?\bcharset\s*=\s*["']?\s*([a-zA-Z0-9._-]+)/i.exec(head)?.[1]?.trim();
}

function decodeBodyBuffer(buf: Buffer, contentType: string): string {
  const charset = detectCharset(buf, contentType);
  if (charset && !/^utf-?8$/i.test(charset)) {
    try {
      return new TextDecoder(charset, { fatal: false }).decode(buf);
    } catch {
      // 未知或不支持的编码回退 UTF-8
    }
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(buf);
}

async function readBodyLimited(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<Buffer> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remain = maxBytes - size;
      if (value.byteLength >= remain) {
        chunks.push(value.subarray(0, remain));
        await reader.cancel();
        break;
      }
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

export async function readSingleArticle(
  rawUrl: string,
  options?: { signal?: AbortSignal; lookupFn?: LookupFn; fetchFn?: FetchFn },
): Promise<ReadArticleResult | null> {
  const lookupFn = options?.lookupFn ?? ((host, opts) => lookup(host, opts));
  const fetchFn = options?.fetchFn ?? fetch;
  const timeout = AbortSignal.timeout(ARTICLE_TIMEOUT_MS);
  const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

  let currentUrl = rawUrl;
  let response: Response | null = null;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const validated = await assertSafeUrl(currentUrl, lookupFn);
    response = await fetchFn(validated.href, {
      redirect: 'manual',
      signal,
      headers: {
        'User-Agent': 'ai-studio-research/1.0',
        Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location || hop === MAX_REDIRECTS) return null;
      currentUrl = new URL(location, validated.href).href;
      continue;
    }
    break;
  }

  if (!response || !response.ok || !response.body) {
    await response?.body?.cancel();
    return null;
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (!/^(?:text\/html|application\/xhtml\+xml|text\/plain)\b/.test(contentType)) {
    await response.body.cancel();
    return null;
  }

  const rawBuffer = await readBodyLimited(response.body, MAX_BODY_BYTES);
  const rawBody = decodeBodyBuffer(rawBuffer, contentType);
  const text = contentType.startsWith('text/plain')
    ? rawBody.replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
    : extractReadableText(rawBody, currentUrl);

  if (!text || isShellContent(text, currentUrl)) return null;

  const fullText = text.slice(0, FULL_TEXT_MAX_CHARS);
  const excerpt = text.replace(/\n+/g, ' ').trim().slice(0, EXCERPT_MAX_CHARS);
  return { fullText, excerpt };
}

export function shouldFetchArticle(hit: Hit): boolean {
  if (hit.platform === 'Bluesky' || /^https?:\/\/bsky\.app\//i.test(hit.url)) return false;
  const parsed = URL.parse(hit.url);
  if (parsed && /news\.google\.com$/i.test(parsed.hostname)) return false;
  return true;
}

export async function readArticles(
  hits: Hit[],
  options: ReadArticlesOptions,
): Promise<Map<string, ReadArticleResult>> {
  const results = new Map<string, ReadArticleResult>();
  const targets = hits.filter(shouldFetchArticle).slice(0, Math.max(0, options.maxArticles));
  const total = targets.length;
  if (!total) return results;

  const concurrency = Math.max(1, Math.min(options.concurrency ?? 4, total));
  let cursor = 0;
  let done = 0;
  let succeeded = 0;

  const worker = async () => {
    while (true) {
      if (options.signal?.aborted) return;
      const idx = cursor++;
      if (idx >= total) return;
      const hit = targets[idx];
      try {
        const res = await readSingleArticle(hit.url, {
          signal: options.signal,
          lookupFn: options.lookupFn,
          fetchFn: options.fetchFn,
        });
        if (res) {
          results.set(hit.url, res);
          succeeded++;
        }
      } catch (e) {
        if (options.signal?.aborted) throw e;
      } finally {
        done++;
        options.onProgress?.(done, total, succeeded);
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}
