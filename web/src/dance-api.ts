import { AGENT_BASE } from './agent-api';
import { sessionResponse } from './session';
import type { JobStatus } from './api';

export type DanceTrack = 'a';
export type DanceAudioMode = 'reference' | 'none';
export type DanceOrientation = 'video' | 'image';

export const DANCE_MOTION_MODELS = [
  { id: 'fal-ai/kling-video/v2.6/pro/motion-control', label: 'Kling 2.6 Pro · Motion Control（推荐）' },
  { id: 'fal-ai/kling-video/v2.6/standard/motion-control', label: 'Kling 2.6 Standard · Motion Control' },
  { id: 'fal-ai/kling-video/v3/pro/motion-control', label: 'Kling 3.0 Pro · Motion Control' },
] as const;

export interface DanceReferenceInfo {
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  warnings?: string[];
  uploadedAt: string;
}

export interface DanceFrameOptions {
  useReferenceFirst: boolean;
  usePortrait: boolean;
  useScene: boolean;
  useOutfit: boolean;
}

export interface DanceOutfitCategory {
  name: string;
  count: number;
}

export interface DanceOutfitItem {
  id: string;
  category: string;
  name: string;
}

export interface DanceOutfitList {
  categories: DanceOutfitCategory[];
  total: number;
  offset: number;
  limit: number;
  items: DanceOutfitItem[];
}

export interface DanceProject {
  id: string;
  title: string;
  characterId: string;
  characterName: string;
  sceneId?: string;
  motionModel: string;
  characterOrientation: DanceOrientation;
  keepAudio: DanceAudioMode;
  framePromptA: string;
  frameOutfitId?: string;
  frameOptions?: DanceFrameOptions;
  motionPrompt: string;
  coverTitle: string;
  coverSubtitle: string;
  publishCopy?: string;
  publishCopyEn?: string;
  reference?: DanceReferenceInfo;
  jobs: {
    frameA?: string;
    motionA?: string;
    compose?: string;
  };
  createdAt: string;
  updatedAt: string;
}

export interface DanceJobState {
  id: string;
  status: JobStatus;
  stage: string | null;
  progress: [number, number] | null;
}

export interface DanceDetail {
  project: DanceProject;
  jobStatuses: Partial<Record<keyof DanceProject['jobs'], DanceJobState | null>>;
}

export interface DanceFrameBriefRef {
  key: 'reference_first' | 'portrait' | 'outfit' | 'scene';
  index: number;
  label: string;
  purpose: string;
  downloadUrl: string;
  localPath?: string;
}

export interface DanceFrameBrief {
  projectId: string;
  title: string;
  track: DanceTrack;
  prompt: string;
  targetPath?: string;
  references: DanceFrameBriefRef[];
  upload: {
    method: 'PUT';
    url: string;
    contentTypes: string[];
    maxBytes: number;
    requiresBearerAuth: boolean;
  };
  agentPrompt: string;
}

async function fetchDance(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw error;
    }
    throw new Error('无法连接后端服务，请确认 server（3000 端口）运行正常后重试');
  }
}

async function req<T>(path = '', method = 'GET', body?: unknown): Promise<T> {
  const response = await fetchDance(`${AGENT_BASE}/api/dance-clone${path}`, {
    cache: 'no-store',
    method,
    ...(body !== undefined && {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  sessionResponse(response.status);
  if (!response.ok) {
    const data = await response.json().catch(() => null) as { message?: string; error?: string } | null;
    throw new Error(data?.message || data?.error || `动作复刻请求失败（HTTP ${response.status}）`);
  }
  return response.json();
}

export const danceApi = {
  list: () => req<DanceProject[]>(),
  create: (input: {
    title: string;
    characterId: string;
    sceneId?: string;
    motionModel?: string;
    characterOrientation?: DanceOrientation;
    keepAudio?: DanceAudioMode;
  }) => req<DanceProject>('', 'POST', input),
  detail: (id: string) => req<DanceDetail>(`/${encodeURIComponent(id)}`),
  update: (id: string, patch: Partial<Pick<DanceProject,
    'title' | 'characterId' | 'sceneId' | 'motionModel' | 'characterOrientation' | 'keepAudio' |
    'framePromptA' | 'frameOutfitId' | 'frameOptions' | 'motionPrompt' | 'coverTitle' | 'coverSubtitle' | 'publishCopy' | 'publishCopyEn'
  >>) => req<DanceProject>(`/${encodeURIComponent(id)}`, 'PUT', patch),
  remove: (id: string) => req<{ deleted: boolean }>(`/${encodeURIComponent(id)}`, 'DELETE'),
  uploadReference: async (id: string, file: File): Promise<DanceProject> => {
    if (!file.size || file.size > 30 * 1024 * 1024) {
      throw new Error('请上传不超过 30 MB 的 MP4、MOV 或 WebM 视频');
    }
    const contentType = file.type || 'video/mp4';
    const response = await fetchDance(`${AGENT_BASE}/api/dance-clone/${encodeURIComponent(id)}/reference`, {
      method: 'PUT',
      headers: { 'Content-Type': contentType },
      body: file,
    });
    sessionResponse(response.status);
    if (!response.ok) {
      const data = await response.json().catch(() => null) as { message?: string; error?: string } | null;
      throw new Error(data?.message || data?.error || `参考视频上传失败（HTTP ${response.status}）`);
    }
    return response.json();
  },
  uploadFrame: async (id: string, file: File): Promise<{ saved: boolean; track: DanceTrack }> => {
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 5 * 1024 * 1024) {
      throw new Error('请上传 5 MB 以内的 PNG、JPEG 或 WebP 图片');
    }
    const response = await fetchDance(`${AGENT_BASE}/api/dance-clone/${encodeURIComponent(id)}/frame/a`, {
      method: 'PUT',
      headers: { 'Content-Type': file.type },
      body: file,
    });
    sessionResponse(response.status);
    if (!response.ok) {
      const data = await response.json().catch(() => null) as { message?: string; error?: string } | null;
      throw new Error(data?.message || data?.error || `首帧上传失败（HTTP ${response.status}）`);
    }
    return response.json();
  },
  generateFrame: (
    id: string,
    input: {
      prompt?: string;
      useReferenceFirst?: boolean;
      usePortrait?: boolean;
      useScene?: boolean;
      useOutfit?: boolean;
      outfitId?: string;
      characterId?: string;
      sceneId?: string;
    },
  ) => req<{ project: DanceProject; job: DanceJobState }>(`/${encodeURIComponent(id)}/frame/a/generate`, 'POST', input),
  frameBrief: (id: string) => req<DanceFrameBrief>(`/${encodeURIComponent(id)}/frame-brief`),
  outfits: (params?: { category?: string; q?: string; offset?: number; limit?: number }) => {
    const search = new URLSearchParams();
    if (params?.category) search.set('category', params.category);
    if (params?.q) search.set('q', params.q);
    if (params?.offset !== undefined) search.set('offset', String(params.offset));
    if (params?.limit !== undefined) search.set('limit', String(params.limit));
    const qs = search.toString();
    return req<DanceOutfitList>(`/outfits${qs ? `?${qs}` : ''}`);
  },
  outfitImageUrl: (id: string, thumb = true) =>
    `${AGENT_BASE}/api/dance-clone/outfits/image?id=${encodeURIComponent(id)}${thumb ? '&thumb=1' : ''}`,
  renderTrack: (
    id: string,
    input: { motionModel: string; characterOrientation: DanceOrientation; motionPrompt: string },
  ) => req<{ project: DanceProject; job: DanceJobState }>(`/${encodeURIComponent(id)}/render/a`, 'POST', input),
  compose: (
    id: string,
    input: {
      keepAudio: DanceAudioMode;
      coverTitle: string;
      coverSubtitle: string;
    },
  ) => req<{ project: DanceProject; job: DanceJobState }>(`/${encodeURIComponent(id)}/compose`, 'POST', input),
  generatePublishCopy: (id: string, input?: { hint?: string }) =>
    req<{ project: DanceProject; publishCopy: string; publishCopyEn: string }>(`/${encodeURIComponent(id)}/publish-copy`, 'POST', input ?? {}),
  mediaUrl: (id: string, asset: string, bust?: string | number) =>
    `${AGENT_BASE}/api/dance-clone/${encodeURIComponent(id)}/media/${encodeURIComponent(asset)}${bust !== undefined ? `?v=${encodeURIComponent(String(bust))}` : ''}`,
  downloadUrl: (id: string, asset: string) =>
    `${AGENT_BASE}/api/dance-clone/${encodeURIComponent(id)}/media/${encodeURIComponent(asset)}?download=1`,
};

export type DancePoolVerdict = 'pass' | 'warn' | 'reject';
export type DancePoolStatus = 'pending' | 'downloading' | 'ready' | 'failed';
export type DancePoolSourceType = 'url' | 'upload';

export const DANCE_POOL_PLATFORM_LABEL = {
  douyin: '抖音',
  tiktok: 'TikTok',
  instagram: 'Instagram',
  local: '本地上传',
  unknown: '来源未知',
} as const;
export type DancePoolSourcePlatform = keyof typeof DANCE_POOL_PLATFORM_LABEL;
export type DancePoolPlatformFilterValue = 'all' | DancePoolSourcePlatform;

export interface DancePoolMetrics {
  durationSec: number;
  origDurationSec: number;
  origWidth: number;
  origHeight: number;
  width: number;
  height: number;
  fps: number;
  sceneCuts: number;
  hasDarkFlash: boolean;
  faceChecked: boolean;
  faceCoverage: number | null;
  maxFaces: number | null;
  avgFaceHeight: number | null;
  sourceHasAudio: boolean;
}

export interface DancePoolItem {
  id: string;
  title: string;
  sourceType: DancePoolSourceType;
  sourcePlatform: DancePoolSourcePlatform;
  sourceUrl?: string;
  batchId?: string;
  isVlog?: boolean;
  status: DancePoolStatus;
  verdict?: DancePoolVerdict;
  score?: number;
  warnings?: string[];
  metrics?: DancePoolMetrics;
  error?: string;
  promotedProjectId?: string;
  createdAt: string;
  updatedAt: string;
}

async function poolReq<T>(path = '', method = 'GET', body?: unknown): Promise<T> {
  const response = await fetchDance(`${AGENT_BASE}/api/dance-pool${path}`, {
    cache: 'no-store',
    method,
    ...(body !== undefined && {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  sessionResponse(response.status);
  if (!response.ok) {
    const data = await response.json().catch(() => null) as { message?: string; error?: string } | null;
    throw new Error(data?.message || data?.error || `选材池请求失败（HTTP ${response.status}）`);
  }
  return response.json();
}

export const dancePoolApi = {
  list: () => poolReq<DancePoolItem[]>(),
  setVlog: (id: string, isVlog: boolean) =>
    poolReq<DancePoolItem>(`/${encodeURIComponent(id)}/vlog`, 'PUT', { isVlog }),
  importUrls: (urls: string[]) =>
    poolReq<{ created: DancePoolItem[]; skipped: Array<{ url: string; reason: string }>; job: DanceJobState | null }>(
      '/import-urls',
      'POST',
      { urls },
    ),
  upload: async (file: File, sourceUrl?: string): Promise<DancePoolItem> => {
    if (!file.size || file.size > 30 * 1024 * 1024) {
      throw new Error(`${file.name} 超过 30 MB 上限`);
    }
    const baseTitle = file.name.replace(/\.[^.]+$/, '').slice(0, 80) || '本地参考素材';
    const contentType = file.type || 'video/mp4';
    const query = new URLSearchParams({ title: baseTitle });
    if (sourceUrl) query.set('sourceUrl', sourceUrl);
    const response = await fetchDance(`${AGENT_BASE}/api/dance-pool/upload?${query}`, {
      method: 'POST',
      headers: { 'Content-Type': contentType },
      body: file,
    });
    sessionResponse(response.status);
    if (!response.ok) {
      const data = await response.json().catch(() => null) as { message?: string; error?: string } | null;
      throw new Error(data?.message || data?.error || `上传分析失败（HTTP ${response.status}）`);
    }
    return response.json();
  },
  promote: (id: string, input: { characterId?: string; sceneId?: string; title?: string; projectId?: string }) =>
    poolReq<{ project: DanceProject; item: DancePoolItem }>(`/${encodeURIComponent(id)}/promote`, 'POST', input),
  remove: (id: string) => poolReq<{ deleted: boolean }>(`/${encodeURIComponent(id)}`, 'DELETE'),
  mediaUrl: (id: string, asset: 'normalized.mp4' | 'preview.png' | 'contact.png', bust?: string | number) =>
    `${AGENT_BASE}/api/dance-pool/${encodeURIComponent(id)}/media/${encodeURIComponent(asset)}${bust !== undefined ? `?v=${encodeURIComponent(String(bust))}` : ''}`,
};
