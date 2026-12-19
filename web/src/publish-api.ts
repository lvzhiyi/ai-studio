import type { ExplainerCovers } from './explainer-api';
import type { CoverDraft } from './explainer-cover';
import { AGENT_BASE } from './agent-api';
import { sessionResponse } from './session';

export const PUBLISH_PLATFORMS = [
  'channels_video',
  'douyin',
  'xiaohongshu',
  'kuaishou',
  'bilibili',
  'youtube',
  'youtube_shorts',
  'tiktok',
] as const;

export type PublishPlatform = (typeof PUBLISH_PLATFORMS)[number];
export type PublishCoverRatio = '6:7' | '3:4' | '16:9' | '4:3' | '9:16';
export type PublishSourceKind = 'explainer' | 'vlog' | 'dance_clone' | 'drama' | 'manual';
export type PublishMediaKind = 'video' | 'image_post';
export type PublishAccessMode = 'manual_pack' | 'oauth_api';

export type PublishPackStatus =
  | 'draft'
  | 'ready'
  | 'scheduled'
  | 'partially_done'
  | 'completed';

export type VariantPublishStatus =
  | 'draft'
  | 'ready'
  | 'scheduled'
  | 'reminded'
  | 'uploading'
  | 'reviewing'
  | 'published_api'
  | 'published_manual'
  | 'failed';

export interface PublishSourceRef {
  kind: PublishSourceKind;
  projectId: string;
  episodeId?: string;
  variantLanguage?: 'zh' | 'en';
  sourceTitle?: string;
  sourceUpdatedAt: string;
}

export interface PublishMediaAsset {
  id: string;
  role: 'master_video' | 'platform_video' | 'audio' | 'cover' | 'slide_image';
  relPath: string;
  mimeType: string;
  ratio?: PublishCoverRatio;
  width?: number;
  height?: number;
  durationSec?: number;
  fps?: number;
  bitrateKbps?: number;
  sizeBytes?: number;
  sourceAssetName?: string;
}

export interface PublishValidationResult {
  passed: boolean;
  errors: string[];
  warnings: string[];
}

export interface PublishPlatformOptions {
  privacyLevel?: 'public' | 'friends' | 'private';
  bilibiliTid?: number;
  bilibiliCopyright?: 1 | 2;
  disableComment?: boolean;
  aiGeneratedDeclare?: boolean;
}

export interface PublishPlatformVariant {
  copyLocked?: boolean;
  id: string;
  platform: PublishPlatform;
  accountId?: string;
  accessMode: PublishAccessMode;
  mediaKind: PublishMediaKind;
  language: 'zh' | 'en';
  title: string;
  caption: string;
  hashtags: string[];
  pinnedComment?: string;
  coverTitle?: string;
  coverSubtitle?: string;
  expectedCoverRatio: PublishCoverRatio;
  platformOptions?: PublishPlatformOptions;
  videoAssetId?: string;
  coverAssetId?: string;
  audioAssetId?: string;
  transcodeJobId?: string;
  validation: PublishValidationResult;
  scheduledAt?: string;
  remindedAt?: string;
  status: VariantPublishStatus;
  externalPostId?: string;
  externalUrl?: string;
  lastError?: string;
  publishedAt?: string;
  updatedAt: string;
}

export interface PublishPack {
  explainer?: {
    cover: CoverDraft;
    covers?: ExplainerCovers;
    hasCoverSource?: boolean;
    hasAvatarSource?: boolean;
    uploadId?: string;
    avatarUploadId?: string;
  };
  id: string;
  owner: string;
  title: string;
  source: PublishSourceRef;
  masterAssets: PublishMediaAsset[];
  rawMeta: {
    caption: string;
    hashtags: string[];
    coverPrompt?: string;
    coverTitle?: string;
    coverSubtitle?: string;
  };
  variants: PublishPlatformVariant[];
  status: PublishPackStatus;
  createdAt: string;
  updatedAt: string;
}

export interface PlatformSpecRule {
  platform: PublishPlatform;
  label: string;
  dirName: string;
  defaultLanguage: 'zh' | 'en';
  accessMode: PublishAccessMode;
  titleMinLength?: number;
  titleMaxLength: number;
  titleUnit: 'chars' | 'utf16';
  captionMaxLength: number;
  captionUnit: 'chars' | 'utf16';
  maxHashtags: number;
  recommendedHashtags: [number, number];
  recommendedCoverRatio: PublishCoverRatio;
  coverDimensions: { width: number; height: number };
  acceptedCoverRatios: PublishCoverRatio[];
  recommendedVideoRatio: '9:16' | '16:9';
  videoDimensions: { width: number; height: number };
  minDurationSec?: number;
  recommendedMinDurationSec?: number;
  maxDurationSec: number;
  maxBitrateKbps: number;
  creatorStudioUrl: string;
  notes: string;
}

export interface CreatePublishPackRequest {
  sourceKind: 'explainer' | 'vlog' | 'dance_clone';
  projectId: string;
  episodeId?: string;
  variantLanguage?: 'zh' | 'en';
  platforms?: PublishPlatform[];
  title?: string;
}

export interface AdaptCopyRequest {
  platforms?: PublishPlatform[];
  hint?: string;
  overwrite?: boolean;
}

export interface AdaptCopyResponse {
  pack: PublishPack;
  source: 'model' | 'fallback';
  adaptedPlatforms: PublishPlatform[];
  fallbackPlatforms?: PublishPlatform[];
}

export interface AdaptMediaRequest {
  platform: PublishPlatform;
  kind?: 'cover' | 'video' | 'all';
  ratio?: PublishCoverRatio;
  coverTitle?: string;
  coverSubtitle?: string;
  fit?: 'contain' | 'cover';
  force?: boolean;
}

export interface AdaptMediaResponse {
  pack: PublishPack;
  coverAsset?: PublishMediaAsset;
  transcodeJob?: { id: string; status: string };
  specCheck?: { ok: boolean; errors: string[]; warnings: string[] };
}

export interface UpdateVariantRequest {
  expectedUpdatedAt?: string;
  copyLocked?: boolean;
  accountId?: string | null;
  title?: string;
  caption?: string;
  hashtags?: string[];
  pinnedComment?: string;
  coverTitle?: string;
  coverSubtitle?: string;
  language?: 'zh' | 'en';
  mediaKind?: PublishMediaKind;
  platformOptions?: PublishPlatformOptions;
  scheduledAt?: string | null;
  ignoreConflicts?: boolean;
  status?: 'draft' | 'ready' | 'scheduled' | 'published_manual';
  externalUrl?: string | null;
  externalPostId?: string | null;
}

export type CadenceStatus = 'unlinked' | 'healthy' | 'due_soon' | 'overdue';

export interface PublishAccount {
  id: string;
  owner: string;
  platform: PublishPlatform;
  displayName: string;
  channelHandle?: string;
  linkedVlogProjectId?: string;
  accessMode: PublishAccessMode;
  authStatus: 'manual_only' | 'connected' | 'expired' | 'revoked';
  dailyCap?: number;
  minIntervalMinutes?: number;
  webhookUrl?: string;
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PublishAccountSummary extends PublishAccount {
  linkedProjectTitle?: string;
  cadenceDays?: number;
  lastPublishedAt?: string;
  daysSinceLastPublish: number | null;
  cadenceOverdue: boolean;
  cadenceStatus: CadenceStatus;
  pendingStockCount: number;
  scheduledCount: number;
  remindedCount: number;
  publishedCount: number;
  todayScheduledOrPublishedCount: number;
}

export interface CreatePublishAccountRequest {
  platform: PublishPlatform;
  displayName: string;
  channelHandle?: string;
  linkedVlogProjectId?: string;
  dailyCap?: number;
  minIntervalMinutes?: number;
  webhookUrl?: string;
  notes?: string;
}

export interface UpdatePublishAccountRequest {
  displayName?: string;
  channelHandle?: string | null;
  linkedVlogProjectId?: string | null;
  dailyCap?: number | null;
  minIntervalMinutes?: number | null;
  webhookUrl?: string | null;
  notes?: string | null;
}

export interface ScheduleConflict {
  type: 'min_interval' | 'daily_cap';
  accountId: string;
  accountName: string;
  message: string;
  conflictPackId?: string;
  conflictVariantId?: string;
  conflictScheduledAt?: string;
  gapMinutes?: number;
  limit?: number;
  currentCount?: number;
}

export interface ScheduleCheckResponse {
  ok: boolean;
  conflicts: ScheduleConflict[];
}

export interface PublishCalendarItem {
  packId: string;
  packTitle: string;
  sourceKind: PublishSourceKind;
  variantId: string;
  platform: PublishPlatform;
  accountId?: string;
  accountName?: string;
  title: string;
  status: VariantPublishStatus;
  validationPassed: boolean;
  scheduledAt?: string;
  remindedAt?: string;
  publishedAt?: string;
  externalUrl?: string;
  conflicts: ScheduleConflict[];
}

export interface PublishCalendarResponse {
  items: PublishCalendarItem[];
  accounts: PublishAccountSummary[];
  conflicts: ScheduleConflict[];
}

export type PublishReminderStatus = 'pending' | 'acknowledged' | 'completed' | 'dismissed';

export interface PublishReminder {
  id: string;
  owner: string;
  packId: string;
  packTitle: string;
  variantId: string;
  platform: PublishPlatform;
  accountId?: string;
  accountName?: string;
  title: string;
  scheduledAt: string;
  remindedAt: string;
  status: PublishReminderStatus;
  creatorStudioUrl: string;
  webhookUrl?: string;
  webhookDelivered?: boolean;
  webhookError?: string;
  externalUrl?: string;
  completedAt?: string;
  updatedAt: string;
}

export interface PublishReminderSummary {
  pendingCount: number;
  acknowledgedCount: number;
  activeCount: number;
  overdueAccountCount: number;
  badgeCount: number;
}

export const CADENCE_STATUS_LABELS: Record<CadenceStatus, { text: string; cls: string }> = {
  unlinked: { text: '未关联频道', cls: '' },
  healthy: { text: '节奏正常', cls: 'ok' },
  due_soon: { text: '即将到期', cls: 'warn' },
  overdue: { text: '已超期断更', cls: 'fail' },
};

export const REMINDER_STATUS_LABELS: Record<PublishReminderStatus, { text: string; cls: string }> = {
  pending: { text: '待发布', cls: 'warn' },
  acknowledged: { text: '已阅待发', cls: 'job-running' },
  completed: { text: '已完成', cls: 'job-succeeded' },
  dismissed: { text: '已忽略', cls: 'job-cancelled' },
};

export class PublishConflictError extends Error {
  constructor(
    message: string,
    readonly conflicts: ScheduleConflict[],
  ) {
    super(message);
  }
}

export const PUBLISH_PLATFORM_LABELS: Record<PublishPlatform, string> = {
  channels_video: '微信视频号',
  douyin: '抖音',
  xiaohongshu: '小红书',
  kuaishou: '快手',
  bilibili: 'B站',
  youtube: 'YouTube（横屏）',
  youtube_shorts: 'YouTube Shorts',
  tiktok: 'TikTok',
};

export const PUBLISH_PACK_STATUS_LABELS: Record<PublishPackStatus, { text: string; cls: string }> = {
  draft: { text: '待完善', cls: 'warn' },
  ready: { text: '就绪待发', cls: 'ok' },
  scheduled: { text: '已排期', cls: 'job-running' },
  partially_done: { text: '部分已发', cls: 'job-running' },
  completed: { text: '全部已发', cls: 'job-succeeded' },
};

export const VARIANT_STATUS_LABELS: Record<VariantPublishStatus, { text: string; cls: string }> = {
  draft: { text: '草稿', cls: 'warn' },
  ready: { text: '就绪', cls: 'ok' },
  scheduled: { text: '已排期', cls: 'job-running' },
  reminded: { text: '待确认', cls: 'warn' },
  uploading: { text: '上传中', cls: 'job-running' },
  reviewing: { text: '审核中', cls: 'job-running' },
  published_api: { text: '已自动发布', cls: 'job-succeeded' },
  published_manual: { text: '已手动发布', cls: 'job-succeeded' },
  failed: { text: '失败', cls: 'fail' },
};

export const COVER_RATIO_LABELS: Record<PublishCoverRatio, string> = {
  '6:7': '6:7（1080×1260 · 视频号）',
  '3:4': '3:4（1080×1440 · 小红书）',
  '16:9': '16:9（1920×1080 · B站横版）',
  '4:3': '4:3（1200×900 · B站兼容）',
  '9:16': '9:16（1080×1920 · 抖音/快手/TT）',
};

export const SOURCE_KIND_LABELS: Record<PublishSourceKind, string> = {
  explainer: '口播工坊',
  vlog: 'Vlog',
  dance_clone: '动作复刻',
  drama: '短剧',
  manual: '手动创建',
};

async function pubReq<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(`${AGENT_BASE}/api/publish${path}`, {
    cache: 'no-store',
    method,
    ...(body !== undefined && {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  sessionResponse(response.status);
  if (!response.ok) {
    const data = await response.json().catch(() => null) as {
      message?: string;
      error?: string;
      code?: string;
      conflicts?: ScheduleConflict[];
    } | null;
    if (response.status === 409 && data?.code === 'schedule_conflict' && Array.isArray(data.conflicts)) {
      throw new PublishConflictError(data.message || '排期存在撞车冲突', data.conflicts);
    }
    throw new Error(data?.message || data?.error || `发布中心请求失败（HTTP ${response.status}）`);
  }
  return response.json();
}

export function notifyPublishUpdated() {
  window.dispatchEvent(new Event('studio-publish-updated'));
}

function readCoverImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('无法读取底图，请重试'));
    reader.readAsDataURL(file);
  });
}

export const publishApi = {
  coverAvatars: () => pubReq<{ items: Array<{ id: string; label: string }> }>('/cover-avatars'),
  coverAvatarUrl: (presetId: string) => `${AGENT_BASE}/api/publish/cover-avatars/${encodeURIComponent(presetId)}`,
  saveCover: async (id: string, draft: CoverDraft, updatedAt: string, file?: File, avatarFile?: File) =>
    pubReq<PublishPack>(`/packs/${encodeURIComponent(id)}/cover`, 'PUT', {
      ...draft,
      updatedAt,
      ...(file && { image: await readCoverImage(file) }),
      ...(avatarFile && { avatarImage: await readCoverImage(avatarFile) }),
    }),
  syncSource: (id: string, updatedAt: string, refreshCover: boolean) =>
    pubReq<PublishPack>(`/packs/${encodeURIComponent(id)}/sync-source`, 'POST', { updatedAt, refreshCover }),
  uploadVideo: async (id: string, file: File): Promise<PublishPack> => {
    const response = await fetch(`${AGENT_BASE}/api/publish/packs/${encodeURIComponent(id)}/master-video`, {
      method: 'PUT', headers: { 'Content-Type': 'video/mp4' }, body: file,
    });
    sessionResponse(response.status);
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new Error(data?.message || `成片上传失败（HTTP ${response.status}）`);
    }
    return response.json();
  },
  specs: () => pubReq<{ items: PlatformSpecRule[] }>('/specs'),
  listPacks: (filter?: { sourceKind?: string; platform?: string; status?: string; q?: string }) => {
    const query = new URLSearchParams();
    if (filter?.sourceKind) query.set('sourceKind', filter.sourceKind);
    if (filter?.platform) query.set('platform', filter.platform);
    if (filter?.status) query.set('status', filter.status);
    if (filter?.q?.trim()) query.set('q', filter.q.trim());
    const suffix = query.toString() ? `?${query}` : '';
    return pubReq<PublishPack[]>(`/packs${suffix}`);
  },
  getPack: (id: string) => pubReq<PublishPack>(`/packs/${encodeURIComponent(id)}`),
  createPack: (body: CreatePublishPackRequest) => pubReq<PublishPack>('/packs', 'POST', body),
  deletePack: (id: string) => pubReq<{ deleted: boolean }>(`/packs/${encodeURIComponent(id)}`, 'DELETE'),
  addVariants: (id: string, platforms: PublishPlatform[]) =>
    pubReq<PublishPack>(`/packs/${encodeURIComponent(id)}/variants`, 'POST', { platforms }),
  removeVariant: (id: string, variantId: string, updatedAt: string) =>
    pubReq<PublishPack>(`/packs/${encodeURIComponent(id)}/variants/${encodeURIComponent(variantId)}?updatedAt=${encodeURIComponent(updatedAt)}`, 'DELETE'),
  updateVariant: (id: string, variantId: string, patch: UpdateVariantRequest) =>
    pubReq<PublishPack>(`/packs/${encodeURIComponent(id)}/variants/${encodeURIComponent(variantId)}`, 'PUT', patch),
  confirmManual: (id: string, variantId: string, body: { externalUrl?: string | null; externalPostId?: string | null } = {}) =>
    pubReq<PublishPack>(`/packs/${encodeURIComponent(id)}/variants/${encodeURIComponent(variantId)}/confirm-manual`, 'POST', body),
  adaptCopy: (id: string, body: AdaptCopyRequest = {}) =>
    pubReq<AdaptCopyResponse>(`/packs/${encodeURIComponent(id)}/adapt-copy`, 'POST', body),
  adaptMedia: (id: string, body: AdaptMediaRequest) =>
    pubReq<AdaptMediaResponse>(`/packs/${encodeURIComponent(id)}/adapt-media`, 'POST', body),
  listAccounts: (platform?: PublishPlatform | '') => {
    const suffix = platform ? `?platform=${encodeURIComponent(platform)}` : '';
    return pubReq<PublishAccountSummary[]>(`/accounts${suffix}`);
  },
  createAccount: (body: CreatePublishAccountRequest) => pubReq<PublishAccountSummary>('/accounts', 'POST', body),
  updateAccount: (accountId: string, body: UpdatePublishAccountRequest) =>
    pubReq<PublishAccountSummary>(`/accounts/${encodeURIComponent(accountId)}`, 'PUT', body),
  deleteAccount: (accountId: string) => pubReq<{ deleted: boolean }>(`/accounts/${encodeURIComponent(accountId)}`, 'DELETE'),
  checkSchedule: (body: { accountId: string; scheduledAt: string; excludePackId?: string; excludeVariantId?: string }) =>
    pubReq<ScheduleCheckResponse>('/schedule/check', 'POST', body),
  calendar: (filter?: { from?: string; to?: string; platform?: PublishPlatform | ''; accountId?: string }) => {
    const query = new URLSearchParams();
    if (filter?.from) query.set('from', filter.from);
    if (filter?.to) query.set('to', filter.to);
    if (filter?.platform) query.set('platform', filter.platform);
    if (filter?.accountId) query.set('accountId', filter.accountId);
    const suffix = query.toString() ? `?${query}` : '';
    return pubReq<PublishCalendarResponse>(`/calendar${suffix}`);
  },
  listReminders: (status?: PublishReminderStatus | '') => {
    const suffix = status ? `?status=${encodeURIComponent(status)}` : '';
    return pubReq<{ items: PublishReminder[]; summary: PublishReminderSummary }>(`/reminders${suffix}`);
  },
  reminderSummary: () => pubReq<PublishReminderSummary>('/reminders/summary'),
  scanReminders: () => pubReq<{ triggeredCount: number; reminders: PublishReminder[] }>('/reminders/scan', 'POST', {}),
  ackReminder: (reminderId: string) => pubReq<PublishReminder>(`/reminders/${encodeURIComponent(reminderId)}/ack`, 'POST', {}),
  dismissReminder: (reminderId: string) => pubReq<PublishReminder>(`/reminders/${encodeURIComponent(reminderId)}/dismiss`, 'POST', {}),
  assetUrl: (packId: string, assetId: string, download = false) =>
    `${AGENT_BASE}/api/publish/packs/${encodeURIComponent(packId)}/assets/${encodeURIComponent(assetId)}${download ? '?download=1' : ''}`,
  exportUrl: (packId: string, platform?: PublishPlatform) =>
    `${AGENT_BASE}/api/publish/packs/${encodeURIComponent(packId)}/export${platform ? `?platform=${encodeURIComponent(platform)}` : ''}`,
};
