import type { ExplainerCoverDesign, ExplainerCovers, ExplainerThemeAccent } from '../explainer/explainer.types';

export type CoverFontStyle = 'default' | 'impact' | 'serif' | 'mono' | 'rounded';

export interface CoverTextStyle {
  font?: CoverFontStyle;
  fontScale?: number;
  textColor?: string;
  accentColor?: string;
}

export interface CoverDraft {
  coverTitle: string;
  coverSubtitle: string;
  coverTitleEn?: string;
  coverSubtitleEn?: string;
  highlightEn?: string;
  brandName?: string;
  brandNameEn?: string;
  avatarPreset?: string;
  textStyle?: CoverTextStyle;
  themeAccent: ExplainerThemeAccent;
  coverDesign: ExplainerCoverDesign;
}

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
  sourceKind: 'explainer' | 'vlog' | 'dance_clone' | 'drama';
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

export type CadenceStatus = 'unlinked' | 'healthy' | 'due_soon' | 'overdue';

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

