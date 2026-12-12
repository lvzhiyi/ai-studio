import { AGENT_BASE } from './agent-api';
import type { DanceAudioMode, DanceOrientation } from './dance-api';
import { sessionResponse } from './session';
import type { PublishMeta, SegmentMode } from './vlog-api';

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

export const BATCH_KIND_LABELS: Record<BatchKind, string> = {
  vlog_topics: '单频道多选题',
  vlog_template: '一模板分发多频道',
  dance_variants: '动作 × 多角色/服装',
};

export const BATCH_STATUS_LABELS: Record<BatchStatus, { text: string; cls: string }> = {
  queued: { text: '排队中', cls: 'job-queued' },
  running: { text: '进行中', cls: 'job-running' },
  succeeded: { text: '全部完成', cls: 'job-succeeded' },
  partial_failed: { text: '部分失败', cls: 'warn' },
  failed: { text: '全部失败', cls: 'job-failed' },
};

export const BATCH_ITEM_STATUS_LABELS: Record<BatchItemStatus, { text: string; cls: string }> = {
  queued: { text: '排队中', cls: 'job-queued' },
  running: { text: '执行中', cls: 'job-running' },
  succeeded: { text: '已完成', cls: 'job-succeeded' },
  failed: { text: '失败', cls: 'job-failed' },
};

export const BATCH_STAGE_LABELS: Record<string, string> = {
  queued: '排队中',
  waiting_portrait: '等待定妆照',
  drafting: '生成脚本与节拍',
  rendering: '渲染视频片段',
  exporting: '合成成片与包装',
  prepare: '准备参考视频',
  frameA: '合成角色首帧',
  motionA: '生成动作视频',
  compose: '合成最终成片',
  succeeded: '已完成',
  failed: '失败',
};

async function batchReq<T>(
  path = '',
  method = 'GET',
  body?: unknown,
  headers?: Record<string, string>,
): Promise<T> {
  const response = await fetch(`${AGENT_BASE}/api/batches${path}`, {
    cache: 'no-store',
    method,
    headers: {
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
      ...headers,
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  sessionResponse(response.status);
  if (!response.ok) {
    const data = await response.json().catch(() => null) as { message?: string; error?: string } | null;
    throw new Error(data?.message || data?.error || `批量任务请求失败（HTTP ${response.status}）`);
  }
  return response.json();
}

export const batchApi = {
  list: (filter?: { kind?: BatchKind | ''; status?: BatchStatus | '' }) => {
    const query = new URLSearchParams();
    if (filter?.kind) query.set('kind', filter.kind);
    if (filter?.status) query.set('status', filter.status);
    const suffix = query.toString() ? `?${query}` : '';
    return batchReq<BatchListItemView[]>(suffix);
  },
  get: (id: string) => batchReq<BatchView>(`/${encodeURIComponent(id)}`),
  create: (body: CreateBatchRequest, idempotencyKey?: string) =>
    batchReq<BatchView>('', 'POST', body, idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined),
  retryFailed: (id: string, itemIds?: string[]) =>
    batchReq<RetryFailedBatchResponse>(
      `/${encodeURIComponent(id)}/retry-failed`,
      'POST',
      itemIds?.length ? { itemIds } : {},
    ),
  remove: (id: string) => batchReq<{ deleted: boolean }>(`/${encodeURIComponent(id)}`, 'DELETE'),
  mediaUrl: (path: string) => (path.startsWith('http') ? path : `${AGENT_BASE}${path}`),
};
