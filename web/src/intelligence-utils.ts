import type { ModelSettingsView } from './model-api';

export const INTEL_TABS = [
  '热点雷达',
  'AI 深度研究',
  '监控任务',
  '历史',
  '选题库',
  '作品复盘',
] as const;

export const NATIVE_PLATFORMS = [
  'Bing 新闻',
  'Google 新闻',
  'Hacker News',
  'Bluesky',
  'YouTube',
] as const;

export const SITE_INDEXED_PLATFORMS = [
  '抖音',
  'TikTok',
  'Instagram',
  'X',
] as const;

export const ALL_INTEL_PLATFORMS = [
  ...NATIVE_PLATFORMS,
  ...SITE_INDEXED_PLATFORMS,
] as const;

export const DEFAULT_INTEL_PLATFORMS: string[] = [
  'Bing 新闻',
  'Google 新闻',
  'Hacker News',
];

export type BuiltinRadarTrack = 'ai_opensource' | 'business_global';
export type RadarTrack = string;
export type RadarSourceKind =
  | 'github'
  | 'hackernews'
  | 'huggingface'
  | 'bilibili'
  | 'google_news'
  | 'bing_news';

export interface CustomRadarTrack {
  id: string;
  label: string;
  shortDesc: string;
  keywords: string[];
  sources: RadarSourceKind[];
  createdAt: string;
}

export interface RadarScheduleConfig {
  enabled: boolean;
  intervalHours: 6 | 12 | 24;
  tracks: string[];
  lastAutoRunAt?: string;
  lastAutoError?: string;
}

export interface WatchSchedule {
  enabled: boolean;
  intervalHours: 6 | 12 | 24;
  lastAutoRunAt?: string;
  lastAutoError?: string;
}

export interface ProgressDetail {
  queries?: string[];
  totalHits?: number;
  keptHits?: number;
  filteredOut?: number;
  readDone?: number;
  readTotal?: number;
  readSucceeded?: number;
  generatedChars?: number;
  elapsedSec?: number;
}

export interface ActiveTextModelSummary {
  configured: boolean;
  status: 'loading' | 'error' | 'configured' | 'unconfigured';
  text: string;
  name?: string;
  model?: string;
}

export interface RadarIngestItemInput {
  title: string;
  url: string;
  platform: string;
  track: RadarTrack;
  author?: string;
  views?: number;
  likes?: number;
  followers?: number;
  publishedAt?: string;
}

export interface FeedbackRowInput {
  topic: string;
  platform: string;
  date: string;
  url: string;
  views: number | null;
  likes: number | null;
}

export const RADAR_SOURCE_OPTIONS: ReadonlyArray<{
  id: RadarSourceKind;
  label: string;
}> = [
  { id: 'bing_news', label: 'Bing 新闻' },
  { id: 'google_news', label: 'Google 新闻' },
  { id: 'bilibili', label: 'B站热门' },
  { id: 'github', label: 'GitHub 飙升' },
  { id: 'hackernews', label: 'Hacker News' },
  { id: 'huggingface', label: 'Hugging Face' },
];

const VALID_RADAR_SOURCE_SET = new Set<string>(
  RADAR_SOURCE_OPTIONS.map((item) => item.id),
);

export function platformDisplayLabel(platform: string): string {
  return platform === 'YouTube' ? 'YouTube（需频道 ID）' : platform;
}

export function normalizeAccountInput(account: string): string {
  return account.trim().replace(/^@/, '');
}

export function isValidYoutubeChannelId(account: string): boolean {
  return /^UC[\w-]{22}$/.test(normalizeAccountInput(account));
}

export function needsYoutubeChannelIdHint(
  platforms: readonly string[],
  account: string,
): boolean {
  return platforms.includes('YouTube') && !isValidYoutubeChannelId(account);
}

export function resolveActiveTextModel(
  settings: ModelSettingsView | null | undefined,
  options?: { loading?: boolean; error?: boolean },
): ActiveTextModelSummary {
  if (!settings) {
    if (options?.loading) {
      return {
        configured: false,
        status: 'loading',
        text: '当前文字模型：读取中…',
      };
    }
    if (options?.error) {
      return {
        configured: false,
        status: 'error',
        text: '当前文字模型：暂未获取（可在模型管理检查）',
      };
    }
    return {
      configured: false,
      status: 'unconfigured',
      text: '当前文字模型：未配置（本机默认 · 未配置远端模型时将自动降级）',
    };
  }

  const activeId = settings.active?.text;
  const profile = activeId
    ? settings.profiles.find(
        (p) => p.id === activeId && p.kind === 'text' && !p.signedOut,
      )
    : undefined;

  if (!profile) {
    return {
      configured: false,
      status: 'unconfigured',
      text: '当前文字模型：未配置 / 本机默认（未配置远端模型时将自动降级）',
    };
  }

  const name = profile.name.trim() || profile.provider;
  const model = profile.model.trim();
  return {
    configured: true,
    status: 'configured',
    name,
    ...(model ? { model } : {}),
    text: model ? `当前文字模型：${name}（${model}）` : `当前文字模型：${name}`,
  };
}

export function formatReadProgressText(detail?: ProgressDetail): string | null {
  if (detail?.readTotal === undefined || detail.readTotal <= 0) return null;
  const done = detail.readDone ?? 0;
  const succeeded = detail.readSucceeded ?? 0;
  return `精读尝试 ${done}/${detail.readTotal} 篇 · 成功提取正文 ${succeeded} 篇`;
}

export function formatSynthesizeProgressText(
  stage: string,
  detail?: ProgressDetail,
): string | null {
  if (stage !== 'synthesize') return null;
  const hasChars =
    typeof detail?.generatedChars === 'number' && Number.isFinite(detail.generatedChars);
  const hasElapsed =
    typeof detail?.elapsedSec === 'number' && Number.isFinite(detail.elapsedSec);
  if (!hasChars && !hasElapsed) return null;
  if (hasChars && hasElapsed) {
    return `已生成 ${detail!.generatedChars} 字 · ${detail!.elapsedSec}s`;
  }
  if (hasChars) {
    return `已生成 ${detail!.generatedChars} 字`;
  }
  return `已耗时 ${detail!.elapsedSec}s`;
}

export function radarSourceLabel(kind: RadarSourceKind): string {
  return RADAR_SOURCE_OPTIONS.find((item) => item.id === kind)?.label ?? kind;
}

export function parseRadarKeywords(raw: string): string[] {
  const parts = raw.split(/[,\uFF0C\u3001;\uFF1B\r\n]+/);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const kw = part.replace(/\s+/g, ' ').trim();
    if (!kw) continue;
    const key = kw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(kw);
  }
  return out;
}

export function validateCustomTrackDraft(draft: {
  id?: string;
  label: string;
  shortDesc: string;
  keywordsRaw: string;
  sources: readonly string[];
}):
  | {
      ok: true;
      payload: {
        id?: string;
        label: string;
        shortDesc: string;
        keywords: string[];
        sources: RadarSourceKind[];
      };
    }
  | { ok: false; error: string } {
  const label = draft.label.replace(/\s+/g, ' ').trim();
  if (label.length < 2 || label.length > 24) {
    return { ok: false, error: '赛道名称需为 2 至 24 个字。' };
  }
  const shortDesc = draft.shortDesc.replace(/\s+/g, ' ').trim();
  if (shortDesc.length > 80) {
    return { ok: false, error: '简短描述不能超过 80 个字。' };
  }
  const keywords = parseRadarKeywords(draft.keywordsRaw);
  if (keywords.length < 1 || keywords.length > 8) {
    return { ok: false, error: '关键词需填写 1 至 8 条（支持逗号、顿号或换行分隔）。' };
  }
  if (keywords.some((kw) => kw.length > 40)) {
    return { ok: false, error: '每条关键词不能超过 40 个字。' };
  }
  const sources: RadarSourceKind[] = [];
  const seen = new Set<RadarSourceKind>();
  for (const src of draft.sources) {
    if (VALID_RADAR_SOURCE_SET.has(src) && !seen.has(src as RadarSourceKind)) {
      seen.add(src as RadarSourceKind);
      sources.push(src as RadarSourceKind);
    }
  }
  if (sources.length < 1 || sources.length > 6) {
    return { ok: false, error: '请至少选择 1 个信号源。' };
  }
  return {
    ok: true,
    payload: {
      ...(draft.id ? { id: draft.id } : {}),
      label,
      shortDesc,
      keywords,
      sources,
    },
  };
}

export function parseOptionalCount(raw: string): number | undefined {
  const trimmed = raw.trim().replaceAll(',', '');
  if (!trimmed) return undefined;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) return undefined;
  return Math.round(num);
}

export function parseRadarBulkLines(
  raw: string,
  track: RadarTrack,
): { ok: true; items: RadarIngestItemInput[] } | { ok: false; error: string } {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) {
    return { ok: false, error: '请先粘贴制表符分隔的爆款数据。' };
  }
  if (lines.length > 100) {
    return { ok: false, error: '单次最多导入 100 条外部爆款。' };
  }
  const items: RadarIngestItemInput[] = [];
  for (let i = 0; i < lines.length; i++) {
    const cols = lines[i].split('\t').map((c) => c.trim());
    const [title, platform, url, viewsRaw = '', likesRaw = '', followersRaw = ''] = cols;
    if (!title || !platform || !url) {
      return {
        ok: false,
        error: `第 ${i + 1} 行缺少必填列（需至少包含：标题、平台、网址，以 Tab 分隔）。`,
      };
    }
    const item: RadarIngestItemInput = {
      title,
      platform,
      url,
      track,
    };
    const views = parseOptionalCount(viewsRaw);
    const likes = parseOptionalCount(likesRaw);
    const followers = parseOptionalCount(followersRaw);
    if (views !== undefined) item.views = views;
    if (likes !== undefined) item.likes = likes;
    if (followers !== undefined) item.followers = followers;
    items.push(item);
  }
  return { ok: true, items };
}

export function parseFeedbackBulkLines(
  raw: string,
): { ok: true; rows: FeedbackRowInput[] } | { ok: false; error: string } {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) {
    return { ok: false, error: '请先粘贴制表符分隔的作品表现数据。' };
  }
  if (lines.length > 200) {
    return { ok: false, error: '每次最多批量导入 200 行。' };
  }
  const rows: FeedbackRowInput[] = [];
  for (let i = 0; i < lines.length; i++) {
    const cols = lines[i].split('\t').map((c) => c.trim());
    const [topic = '', platform = '', date = '', url = '', v = '', l = ''] = cols;
    if (!topic || !platform || !date || !url) {
      return {
        ok: false,
        error: `第 ${i + 1} 行缺少必填列（需按：主题、平台、发布日期、作品网址、播放量、点赞数）。`,
      };
    }
    rows.push({
      topic,
      platform,
      date,
      url,
      views: /^\d+$/.test(v) ? Number(v) : null,
      likes: /^\d+$/.test(l) ? Number(l) : null,
    });
  }
  return { ok: true, rows };
}

export function formatScheduleLabel(schedule?: {
  enabled: boolean;
  intervalHours: 6 | 12 | 24;
}): string | null {
  if (!schedule?.enabled) return null;
  return `每 ${schedule.intervalHours} 小时自动巡检`;
}
