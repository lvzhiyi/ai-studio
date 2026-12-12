import type { DanceAudioMode, DanceOrientation } from '../dance/dance-clone.store';
import type { PublishMeta, SegmentMode } from '../vlog/vlog.store';

export type BatchKind = 'vlog_topics' | 'vlog_template' | 'dance_variants';
export type BatchItemStatus = 'queued' | 'running' | 'succeeded' | 'failed';
export type BatchStatus = 'queued' | 'running' | 'succeeded' | 'partial_failed' | 'failed';
export type DanceVariantStage = 'prepare' | 'frameA' | 'motionA' | 'compose' | 'succeeded' | 'failed';

export interface VlogTopicBatchInputItem {
  topic: string;
  story?: string;
  sceneId?: string;
  segmentMode?: SegmentMode;
  publishMeta?: PublishMeta;
}

export interface CreateVlogTopicsBatchRequest {
  kind: 'vlog_topics';
  title?: string;
  idempotencyKey?: string;
  projectId: string;
  segmentMode?: SegmentMode;
  sceneId?: string;
  webhookUrl?: string;
  topics: VlogTopicBatchInputItem[];
}

export interface CreateVlogTemplateBatchRequest {
  kind: 'vlog_template';
  title?: string;
  idempotencyKey?: string;
  projectIds: string[];
  topic: string;
  story?: string;
  segmentMode?: SegmentMode;
  sceneId?: string;
  publishMeta?: PublishMeta;
  webhookUrl?: string;
}

export interface DanceVariantBatchInputItem {
  characterId: string;
  sceneId?: string;
  outfitId?: string;
  title?: string;
  framePromptA?: string;
  motionPrompt?: string;
  coverTitle?: string;
  coverSubtitle?: string;
}

export interface CreateDanceVariantsBatchRequest {
  kind: 'dance_variants';
  title?: string;
  idempotencyKey?: string;
  sourcePoolItemId?: string;
  sourceDanceProjectId?: string;
  motionModel?: string;
  characterOrientation?: DanceOrientation;
  keepAudio?: DanceAudioMode;
  framePromptA?: string;
  motionPrompt?: string;
  useReferenceFirst?: boolean;
  usePortrait?: boolean;
  useScene?: boolean;
  variants: DanceVariantBatchInputItem[];
}

export type CreateBatchRequest =
  | CreateVlogTopicsBatchRequest
  | CreateVlogTemplateBatchRequest
  | CreateDanceVariantsBatchRequest;

export interface RetryFailedBatchRequest {
  itemIds?: string[];
}

export interface BatchSummary {
  total: number;
  queued: number;
  running: number;
  succeeded: number;
  failed: number;
  completionRate: number;
  progressRate: number;
}

export interface BatchItemView {
  id: string;
  index: number;
  label: string;
  status: BatchItemStatus;
  stage?: string;
  progress: number;
  projectId?: string;
  episodeId?: string;
  autopilotTaskId?: string;
  danceProjectId?: string;
  characterId?: string;
  characterName?: string;
  outfitId?: string;
  error?: string;
  downloadPath?: string;
  coverDownloadPath?: string;
  retryCount: number;
  updatedAt: string;
}

export interface BatchView {
  id: string;
  kind: BatchKind;
  title: string;
  status: BatchStatus;
  summary: BatchSummary;
  projectId?: string;
  sourcePoolItemId?: string;
  sourceDanceProjectId?: string;
  items: BatchItemView[];
  createdAt: string;
  updatedAt: string;
}

export interface BatchListItemView extends Omit<BatchView, 'items'> {
  itemCount: number;
}

export interface RetryFailedBatchResponse {
  batch: BatchView;
  retriedItemIds: string[];
}

/** 内部持久化记录结构（不直接透出未脱敏草稿正文字段） */
export interface BatchItemRecord {
  id: string;
  index: number;
  label: string;
  status: BatchItemStatus;
  stage?: string;
  progress: number;
  projectId?: string;
  episodeId?: string;
  autopilotTaskId?: string;
  danceProjectId?: string;
  characterId?: string;
  characterName?: string;
  sceneId?: string;
  outfitId?: string;
  /** 仅在尚未创建成功剧集时临时保留以支持失败重试；成功后清空 */
  pendingVlogDraft?: {
    topic: string;
    story?: string;
    sceneId?: string;
    segmentMode?: SegmentMode;
    publishMeta?: PublishMeta;
    webhookUrl?: string;
  };
  pendingDanceConfig?: {
    title: string;
    motionModel: string;
    characterOrientation: DanceOrientation;
    keepAudio: DanceAudioMode;
    framePromptA: string;
    motionPrompt: string;
    coverTitle: string;
    coverSubtitle: string;
    useReferenceFirst: boolean;
    usePortrait: boolean;
    useScene: boolean;
    failedStage?: DanceVariantStage;
    attempts?: number;
    nextRetryAt?: string;
  };
  error?: string;
  downloadPath?: string;
  coverDownloadPath?: string;
  retryCount: number;
  updatedAt: string;
}

export interface BatchRecord {
  id: string;
  owner: string;
  kind: BatchKind;
  title: string;
  projectId?: string;
  sourcePoolItemId?: string;
  sourceDanceProjectId?: string;
  items: BatchItemRecord[];
  createdAt: string;
  updatedAt: string;
}
