import { AGENT_BASE } from './agent-api';
import type { RenderTask } from './vlog-api';
import { sessionResponse } from './session';

export type ExplainerMode = 'talking_head' | 'voice_clone';
export type ExplainerDuration = 60 | 90 | 180 | 300;
export type ExplainerFormatPreset = 'tutorial_16_9' | 'short_9_16';
export type ExplainerAspectRatio = '16:9' | '9:16';
export type ExplainerThemeAccent = 'lime' | 'cyan' | 'amber';
export type ExplainerSegmentRole = 'hook' | 'value' | 'demo' | 'pitfall' | 'cta';
export type ExplainerVisualType =
  | 'talking_full'
  | 'split_agenda'
  | 'knowledge_graph'
  | 'chapter_bumper'
  | 'screen_walkthrough'
  | 'concept_visual'
  | 'talking_head'
  | 'screen_demo'
  | 'info_card';
export type ExplainerCardKind = 'metric' | 'bullets' | 'compare' | 'pitfalls';
export type ExplainerGraphLayout = 'compare' | 'tree' | 'flow' | 'unlock_cards';
export type ExplainerVoiceProvider = 'local' | 'volcengine';
export type SynthesizeVoiceStrategy = 'local_first' | 'local_only' | 'volcengine_only';
export type ExplainerAvatarModel =
  | 'local_musetalk'
  | 'kling_avatar_v2_std'
  | 'kling_avatar_v2_pro'
  | 'omnihuman_v1_5';
export type ExplainerAvatarScope = 'key_presenter' | 'all_on_camera';

export interface ExplainerAvatarModelInfo {
  id: ExplainerAvatarModel;
  provider: 'local' | 'cloud';
  label: string;
  endpoint: string;
  pricePerSecUsd: number;
  maxDurationSec: number;
  description: string;
}

export interface ExplainerAvatarLocalStatus {
  available: boolean;
  cached: boolean;
  modelRepo: string;
  hasDefaultPortrait: boolean;
  hasDefaultBaseVideo: boolean;
  reason?: string;
}

export interface ExplainerAvatarStatus {
  configured: boolean;
  providerLabel?: string;
  defaultModel: ExplainerAvatarModel;
  local: ExplainerAvatarLocalStatus;
  models: ExplainerAvatarModelInfo[];
}

export interface GenerateAvatarItemResult {
  segId: string;
  status: 'ok' | 'skipped' | 'failed';
  model?: ExplainerAvatarModel;
  durationSec?: number;
  message?: string;
}

export interface GenerateAvatarResult {
  project: ExplainerProject;
  results: GenerateAvatarItemResult[];
}

export interface ExplainerChapter {
  id: string;
  badge: string;
  title: string;
  items?: string[];
}

export interface ExplainerGraphNode {
  title: string;
  subtitle?: string;
  badges?: string[];
  group?: string;
}

export interface ExplainerCalloutBox {
  x: number;
  y: number;
  w: number;
  h: number;
  label?: string;
}

export interface VolcengineVoiceStatus {
  configured: boolean;
  source: 'user' | 'env' | 'none';
  appIdMasked?: string;
  cluster: string;
  speakerId?: string;
}

export interface SynthesizeVoiceItemResult {
  segId: string;
  status: 'ok' | 'skipped' | 'failed';
  provider?: ExplainerVoiceProvider;
  durationSec?: number;
  message?: string;
}

export interface SynthesizeVoiceResult {
  project: ExplainerProject;
  results: SynthesizeVoiceItemResult[];
}

export interface ExplainerSegment {
  id: string;
  role: ExplainerSegmentRole;
  label: string;
  narration: string;
  visualType: ExplainerVisualType;
  chapterId?: string;
  pipCamera?: boolean;
  callout?: string;
  cardKind?: ExplainerCardKind;
  cardTitle?: string;
  cardMetric?: string;
  cardItems?: string[];
  graphLayout?: ExplainerGraphLayout;
  graphNodes?: ExplainerGraphNode[];
  screenTask?: string;
  calloutBox?: ExplainerCalloutBox;
  recordingAsset?: string;
  recordingHasVideo?: boolean;
  recordingDurationSec?: number;
  voiceProvider?: ExplainerVoiceProvider;
  avatarModel?: ExplainerAvatarModel;
  avatarGeneratedAt?: string;
  brollAsset?: string;
  brollKind?: 'image' | 'video';
}

export interface ExplainerSourceRef {
  title: string;
  url: string;
  platform: string;
}

export interface ExplainerPackaging {
  hardSubtitles: boolean;
  subtitleStyle: 'plain' | 'highlight';
  bgmPreset: 'none' | 'tech' | 'warm' | 'tense';
}

export interface ExplainerPackClip {
  index: number;
  segId: string;
  role: string;
  label: string;
  narration: string;
  visualType: string;
  chapterId?: string | null;
  pipCamera: boolean;
  callout: string;
  cardTitle: string;
  cardMetric: string;
  cardItems: string[];
  kind: 'video' | 'audio' | 'none';
  relPath: string | null;
  absPath: string | null;
  durationSec: number;
  startSec: number;
  endSec: number;
  mgAssetPath?: string | null;
  navOverlayPath?: string | null;
  calloutOverlayPath?: string | null;
  screenFitPath?: string | null;
  broll: {
    kind: 'image' | 'video';
    fileName: string;
    relPath: string;
    absPath: string;
  } | null;
}

export interface ExplainerPackSummary {
  packDir: string;
  zipAsset: string;
  arollAsset: string | null;
  srtPath: string;
  scriptPath: string;
  promptPath: string;
  prompt: string;
  cover6x7Path: string | null;
  cover16x9Path?: string | null;
  aspectRatio?: ExplainerAspectRatio;
  canvasWidth?: number;
  canvasHeight?: number;
  sfxPath?: string | null;
  chapters?: ExplainerChapter[];
  totalDurationSec: number;
  recordedCount: number;
  segmentCount: number;
  clips: ExplainerPackClip[];
  files: Array<{ relPath: string; sizeBytes: number }>;
}

export interface ChatCutStatus {
  state: 'ready' | 'not_installed' | 'not_initialized' | 'not_running' | 'signed_out';
  installed: boolean;
  launcherExists: boolean;
  appVersion?: string;
  activeProjectId?: string | null;
  availableCredits?: number | null;
  toolCount?: number;
  message: string;
}

export interface ChatCutSendResult {
  chatcutProjectId: string;
  timelineId?: string;
  importedCount: number;
  placedClips: number;
  markersAdded: number;
  captionsImported: boolean;
  warnings: string[];
}

export interface ExplainerProject {
  id: string;
  owner: string;
  title: string;
  topic: string;
  context?: string;
  personalTake?: string;
  sourceUrls?: ExplainerSourceRef[];
  mode: ExplainerMode;
  formatPreset?: ExplainerFormatPreset;
  aspectRatio?: ExplainerAspectRatio;
  themeAccent?: ExplainerThemeAccent;
  targetDuration: ExplainerDuration;
  voiceId?: string;
  builtinVoice?: string;
  avatarImageAsset?: string;
  avatarBaseVideoAsset?: string;
  avatarBaseVideoDurationSec?: number;
  avatarCharacterId?: string;
  avatarModel?: ExplainerAvatarModel;
  avatarPrompt?: string;
  trimSilence: boolean;
  coverTitle: string;
  coverSubtitle: string;
  packaging: ExplainerPackaging;
  chapters?: ExplainerChapter[];
  segments: ExplainerSegment[];
  scriptSource?: 'ai' | 'fallback';
  composeJobId?: string;
  finalReady?: boolean;
  chatcutProjectId?: string;
  chatcutSyncedAt?: string;
  lastPackExportedAt?: string;
  createdAt: string;
  updatedAt: string;
}

const BASE = `${AGENT_BASE}/api/explainer`;

async function request<T>(path = '', init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    cache: 'no-store',
    signal: init?.signal ?? AbortSignal.timeout(95_000),
    ...init,
  });
  sessionResponse(res.status);
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    // ignore non-json
  }
  if (!res.ok) {
    throw new Error(typeof data.message === 'string' ? data.message : `请求失败（HTTP ${res.status}）`);
  }
  return data as unknown as T;
}

export const explainerApi = {
  list: () => request<ExplainerProject[]>(),
  create: (body: {
    title?: string;
    topic: string;
    context?: string;
    personalTake?: string;
    sourceUrls?: ExplainerSourceRef[];
    mode?: ExplainerMode;
    formatPreset?: ExplainerFormatPreset;
    aspectRatio?: ExplainerAspectRatio;
    themeAccent?: ExplainerThemeAccent;
    targetDuration?: ExplainerDuration;
    voiceId?: string;
    autoGenerate?: boolean;
  }) =>
    request<ExplainerProject>('', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  detail: (id: string) =>
    request<{ project: ExplainerProject; renderTask: RenderTask | null }>(`/${encodeURIComponent(id)}`),
  update: (id: string, body: Partial<ExplainerProject>) =>
    request<ExplainerProject>(`/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  remove: (id: string) =>
    request<{ deleted: boolean }>(`/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  generateScript: (
    id: string,
    body?: { mode?: ExplainerMode; targetDuration?: ExplainerDuration; formatPreset?: ExplainerFormatPreset },
  ) =>
    request<ExplainerProject>(`/${encodeURIComponent(id)}/generate-script`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(160_000),
    }),
  polish: (id: string, personalTake: string) =>
    request<ExplainerProject>(`/${encodeURIComponent(id)}/polish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ personalTake }),
    }),
  volcengineVoiceStatus: () => request<VolcengineVoiceStatus>('/voice/volcengine'),
  saveVolcengineVoice: (body: { appId: string; accessToken: string; cluster?: string; speakerId: string }) =>
    request<VolcengineVoiceStatus>('/voice/volcengine', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  deleteVolcengineVoice: () =>
    request<VolcengineVoiceStatus>('/voice/volcengine', { method: 'DELETE' }),
  synthesizeVoice: (
    id: string,
    body?: { segIds?: string[]; strategy?: SynthesizeVoiceStrategy; overwrite?: boolean },
  ) =>
    request<SynthesizeVoiceResult>(`/${encodeURIComponent(id)}/synthesize-voice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(180_000),
    }),
  avatarStatus: () => request<ExplainerAvatarStatus>('/avatar/status'),
  uploadAvatarPortrait: (id: string, blob: Blob) => {
    const contentType = (blob.type || 'image/png').split(';', 1)[0].trim();
    return request<{ project: ExplainerProject; uploaded: { asset: string; width: number; height: number } }>(
      `/${encodeURIComponent(id)}/avatar-portrait`,
      {
        method: 'PUT',
        headers: { 'Content-Type': contentType },
        body: blob,
        signal: AbortSignal.timeout(35_000),
      },
    );
  },
  setAvatarFromCharacter: (id: string, characterId: string) =>
    request<{ project: ExplainerProject; uploaded: { asset: string; characterId: string; width: number; height: number } }>(
      `/${encodeURIComponent(id)}/avatar-portrait/character`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ characterId }),
      },
    ),
  deleteAvatarPortrait: (id: string) =>
    request<{ project: ExplainerProject }>(`/${encodeURIComponent(id)}/avatar-portrait`, {
      method: 'DELETE',
    }),
  uploadAvatarBaseVideo: (id: string, blob: Blob, saveDefault = true) => {
    const contentType = (blob.type || 'video/mp4').split(';', 1)[0].trim();
    const qs = saveDefault ? '?saveDefault=1' : '';
    return request<{
      project: ExplainerProject;
      uploaded: {
        asset: string;
        durationSec: number;
        width: number;
        height: number;
        portraitAsset: string | null;
        hasDefaultBaseVideo?: boolean;
      };
    }>(`/${encodeURIComponent(id)}/avatar-base-video${qs}`, {
      method: 'PUT',
      headers: { 'Content-Type': contentType },
      body: blob,
      signal: AbortSignal.timeout(120_000),
    });
  },
  deleteAvatarBaseVideo: (id: string) =>
    request<{ project: ExplainerProject }>(`/${encodeURIComponent(id)}/avatar-base-video`, {
      method: 'DELETE',
    }),
  saveDefaultAvatar: (id: string) =>
    request<{ hasDefaultPortrait: boolean; hasDefaultBaseVideo: boolean }>(
      `/${encodeURIComponent(id)}/avatar/save-default`,
      { method: 'POST' },
    ),
  applyDefaultAvatar: (id: string) =>
    request<{
      project: ExplainerProject;
      applied: {
        portraitAsset: string | null;
        baseVideoAsset: string | null;
        baseVideoDurationSec: number | null;
      };
    }>(`/${encodeURIComponent(id)}/avatar/apply-default`, { method: 'POST' }),
  generateAvatar: (
    id: string,
    body?: {
      segIds?: string[];
      model?: ExplainerAvatarModel;
      scope?: ExplainerAvatarScope;
      prompt?: string;
      overwrite?: boolean;
    },
  ) =>
    request<GenerateAvatarResult>(`/${encodeURIComponent(id)}/generate-avatar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(600_000),
    }),
  uploadRecording: (id: string, segId: string, blob: Blob) => {
    const contentType = (blob.type || 'application/octet-stream').split(';', 1)[0].trim();
    return request<{ project: ExplainerProject; uploaded: { asset: string; hasVideo: boolean; durationSec: number } }>(
      `/${encodeURIComponent(id)}/segments/${encodeURIComponent(segId)}/recording`,
      {
        method: 'PUT',
        headers: { 'Content-Type': contentType },
        body: blob,
        signal: AbortSignal.timeout(120_000),
      },
    );
  },
  uploadBroll: (id: string, segId: string, file: File) =>
    request<{ project: ExplainerProject; uploaded: { asset: string; kind: 'image' | 'video' } }>(
      `/${encodeURIComponent(id)}/segments/${encodeURIComponent(segId)}/broll`,
      {
        method: 'PUT',
        headers: { 'Content-Type': file.type || 'application/octet-stream' },
        body: file,
        signal: AbortSignal.timeout(90_000),
      },
    ),
  deleteMedia: (id: string, segId: string, slot: 'recording' | 'broll') =>
    request<{ project: ExplainerProject }>(
      `/${encodeURIComponent(id)}/segments/${encodeURIComponent(segId)}/${slot}`,
      { method: 'DELETE' },
    ),
  compose: (id: string) =>
    request<{ project: ExplainerProject; job: RenderTask }>(`/${encodeURIComponent(id)}/compose`, {
      method: 'POST',
    }),
  chatcutStatus: () => request<ChatCutStatus>('/chatcut/status'),
  exportPack: (id: string) =>
    request<{ project: ExplainerProject; pack: ExplainerPackSummary }>(`/${encodeURIComponent(id)}/export-pack`, {
      method: 'POST',
      signal: AbortSignal.timeout(180_000),
    }),
  sendToChatCut: (id: string) =>
    request<{ project: ExplainerProject; pack: ExplainerPackSummary; chatcut: ChatCutSendResult }>(
      `/${encodeURIComponent(id)}/chatcut/send`,
      {
        method: 'POST',
        signal: AbortSignal.timeout(240_000),
      },
    ),
  openInChatCut: (id: string) =>
    request<{ opened: boolean; projectId: string }>(`/${encodeURIComponent(id)}/chatcut/open`, {
      method: 'POST',
    }),
  mediaUrl: (id: string, asset: string, download = false) =>
    `${BASE}/${encodeURIComponent(id)}/media/${encodeURIComponent(asset)}${download ? '?download=1' : ''}`,
};
