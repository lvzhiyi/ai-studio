import { AGENT_BASE } from './agent-api';
import { LIVE_PROCESS_TIMEOUT_MS } from './explainer-live';
import { sessionResponse } from './session';

export type ExplainerMode = 'talking_head' | 'voice_clone';
export type ProductionMode = 'avatar' | 'live';
export type LiveLayout = 'segments' | 'whole';
export type LiveOptions = { beauty: boolean; cleanup: boolean; denoise: boolean };
type LiveRecordingOptions = LiveOptions & { studio: boolean };
export interface LiveTake extends LiveOptions {
  sourceAsset: string;
  error?: string;
  asset: string;
  durationSec: number;
  transcript: string;
  removedCount: number;
  removedSec: number;
  cues: { text: string; startSec: number; endSec: number }[];
  matches?: { label: string; startSec: number; endSec: number }[];
}
export interface LiveSession {
  url: string;
  expiresAt: number;
  sessionId: string;
}
export interface LiveStatus {
  status: 'waiting' | 'processing' | 'done' | 'error';
  message?: string;
  project?: ExplainerProject;
}
export type LiveResult = { project: ExplainerProject; warning?: string };
export type ExplainerDuration = 60 | 90 | 180 | 300;
export type ExplainerFormatPreset = 'tutorial_16_9' | 'short_9_16';
export type PresentationStyle = 'guided' | 'classic';
export type FlowLayout = 'auto' | 'presenter' | 'split' | 'pip' | 'demo' | 'left' | 'right';
export interface FlowInterval {
  mode: Exclude<FlowLayout, 'auto'>;
  startSec: number;
  endSec: number;
}
export interface FlowShotAlignment {
  status: 'aligned' | 'warning';
  sourceDurationSec: number;
  targetDurationSec: number;
  ratio: number;
  speedFactor: number;
  matchedCues: number;
  totalCues: number;
  offsetSec?: number;
  message?: string;
}
export interface FlowShotClip {
  shotId: string;
  shotIndex: number;
  beatStart: number;
  beatEnd: number;
  asset: string;
  durationSec: number;
  width?: number;
  height?: number;
  voiceFingerprint: string;
  outdated?: boolean;
  alignment?: FlowShotAlignment;
  importedAt: string;
}
export type FlowAutoState = 'idle' | 'running' | 'paused' | 'completed' | 'failed';
export interface FlowAutoStatus {
  state: FlowAutoState;
  stage: string;
  message: string;
  completed: number;
  total: number;
  submitted: number;
  current?: string;
  projectUrl?: string;
  referenceName?: string;
  maxShots?: number;
}
export interface FlowAutoStartInput {
  projectUrl: string;
  referenceName: string;
  maxShots: number;
}
export type SpeechTone = 'question' | 'explain' | 'action' | 'reaction' | 'emphasis' | 'closing';
export interface SpeechBeat {
  text: string;
  tone: SpeechTone;
  pauseAfterMs: number;
}
export type ExplainerAspectRatio = '16:9' | '9:16';
export type ExplainerThemeAccent = 'lime' | 'cyan' | 'amber';
export type CoverTemplate = 'portrait' | 'product' | 'metric';
export type CoverRatio = '16:9' | '4:3' | '6:7' | '9:16' | '3:4';
export interface ExplainerCoverDesign {
  template: CoverTemplate;
  highlight: string;
  source: string;
  focalPoint?: { x: number; y: number };
  locked: boolean;
}
export interface ExplainerCovers {
  version: string;
  candidates: {
    template: CoverTemplate;
    source: string;
    assets: Record<Exclude<CoverRatio, '4:3'>, string> & Partial<Record<'4:3', string>>;
    assetsEn?: Record<Exclude<CoverRatio, '4:3'>, string> & Partial<Record<'4:3', string>>;
  }[];
}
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
export interface VoiceCheck {
  provider: ExplainerVoiceProvider;
  model: string;
  speedRatio: number;
  key: string;
  mismatches: { segId: string; reason: string }[];
}
export type SynthesizeVoiceStrategy = 'local_first' | 'local_only' | 'volcengine_only';
export type ExplainerAvatarModel =
  | 'local_musetalk'
  | 'local_latentsync'
  | 'colab_latentsync'
  | 'kling_avatar_v2_std'
  | 'kling_avatar_v2_pro'
  | 'omnihuman_v1_5';
export type ExplainerAvatarScope = 'key_presenter' | 'all_on_camera';
export type LocalAvatarOptions = {
  enhance: boolean;
  shortenPauses: boolean;
  tempo: number;
};

export interface ExplainerAvatarModelInfo {
  id: ExplainerAvatarModel;
  provider: 'local' | 'colab' | 'cloud';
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
  latentsync?: {
    available: boolean;
    cached: boolean;
    modelRepo: string;
    reason: string | null;
  };
}

export interface ExplainerAvatarStatus {
  configured: boolean;
  providerLabel?: string;
  defaultModel: ExplainerAvatarModel;
  local: ExplainerAvatarLocalStatus;
  colab?: { available: boolean; phase?: 'starting' | 'ready' | 'offline' | 'error'; reason?: string };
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
  jobId?: string;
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
  jobId?: string;
}

export interface ExplainerSubtitle {
  startSec: number;
  endSec: number;
  en: string;
  zh: string;
}

export interface ExplainerSegment {
  id: string;
  role: ExplainerSegmentRole;
  label: string;
  narration: string;
  speechBeats?: SpeechBeat[];
  speechCues?: { text: string; startSec: number; endSec: number; tone: string }[];
  /** 起止时间相对于本段的零点。 */
  subtitles?: ExplainerSubtitle[];
  recordingOutdated?: boolean;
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
  fullScreenRecording?: boolean;
  recordingDurationSec?: number;
  sourceAudioDurationSec?: number;
  voiceProvider?: ExplainerVoiceProvider;
  voiceSpeedRatio?: number;
  avatarModel?: ExplainerAvatarModel;
  avatarGeneratedAt?: string;
  localAvatarOptions?: LocalAvatarOptions;
  brollAsset?: string;
  brollKind?: 'image' | 'video';
  flowLayout?: FlowLayout;
  flowClips?: FlowShotClip[];
}

export interface ExplainerSourceRef {
  title: string;
  url: string;
  platform: string;
}

export interface ExplainerPackClip {
  flowTimeline?: FlowInterval[];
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
  previewAsset?: string;
  packDir: string;
  zipAsset: string;
  arollAsset: string | null;
  srtPath: string;
  scriptPath: string;
  promptPath: string;
  prompt: string;
  cover6x7Path: string | null;
  cover16x9Path?: string | null;
  cover9x16Path?: string | null;
  cover3x4Path?: string | null;
  coverVersion?: string;
  coverTemplate?: CoverTemplate;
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
  longForm?: boolean;
  longFormIssue?: string;
  presenterDurationSec?: number;
  flowTimeline?: Array<FlowInterval & { segId: string }>;
  delivery?: { sourceKey: string; revision: string; durationSec: number; importedAt: string };
  productionMode?: ProductionMode;
  live?: {
    takes: Record<string, LiveTake>;
    layout: LiveLayout;
    studio?: boolean;
    studioShots?: number;
    filmAsset?: string;
    filmDurationSec?: number;
  };
  previewAsset?: string;
  presentationStyle?: PresentationStyle;
  flowStudio?: boolean;
  flowNativeVoice?: boolean;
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
  localAvatarOptions?: LocalAvatarOptions;
  trimSilence: boolean;
  coverTitle: string;
  coverSubtitle: string;
  coverDesign?: ExplainerCoverDesign;
  hasCoverSource?: boolean;
  chapters?: ExplainerChapter[];
  segments: ExplainerSegment[];
  scriptSource?: 'ai' | 'fallback';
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
    if (res.status === 413 && path.includes('/avatar-base-video')) {
      throw new Error('文件超过服务端的上传限制。请检查服务是否已更新，或压缩视频后重试。');
    }
    throw new Error(typeof data.message === 'string' ? data.message : `请求失败（HTTP ${res.status}）`);
  }
  return data as unknown as T;
}

const BROLL_EXT_MIMES: Record<string, string> = {
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
};

function inferBrollMime(file: File): string {
  const raw = (file.type || '').split(';', 1)[0].trim();
  if (raw) return raw;
  const ext = file.name.split('.').pop()?.toLowerCase() || '';
  return BROLL_EXT_MIMES[ext] || 'application/octet-stream';
}

const livePath = (id: string) => `/${encodeURIComponent(id)}/live`;
const flowAutoPath = (id: string) => `/${encodeURIComponent(id)}/flow-auto`;
function livePost<T>(path: string, body: object, timeoutMs = LIVE_PROCESS_TIMEOUT_MS) {
  return request<T>(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

// 长篇生成可以按检查意见补写一次，两次请求的独立上限各为 300 秒。
const LONG_FORM_SCRIPT_TIMEOUT = 630_000;

export const explainerApi = {
  list: () => request<ExplainerProject[]>(),
  getFlowVoiceDefault: () => request<{ voiceId: string | null }>('/flow-voice/default'),
  setFlowVoiceDefault: (voiceId: string | null) =>
    request<{ voiceId: string | null }>('/flow-voice/default', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ voiceId }),
    }),
  create: (body: {
    productionMode?: ProductionMode;
    presentationStyle?: PresentationStyle;
    flowStudio?: boolean;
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
      signal: AbortSignal.timeout(body.flowStudio ? LONG_FORM_SCRIPT_TIMEOUT : 170_000),
    }),
  detail: (id: string) =>
    request<{ project: ExplainerProject }>(`/${encodeURIComponent(id)}`),
  startLivePhone: (id: string, slot: string, options: LiveRecordingOptions) =>
    livePost<LiveSession>(`${livePath(id)}/phone`, { slot, ...options }, 25_000),
  livePhoneStatus: (id: string, sessionId: string, signal: AbortSignal) =>
    request<LiveStatus>(`${livePath(id)}/phone/${encodeURIComponent(sessionId)}`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(18_000)]),
    }),
  closeLivePhone: (id: string, sessionId: string) =>
    request<void>(`${livePath(id)}/phone/${encodeURIComponent(sessionId)}`, { method: 'DELETE', signal: AbortSignal.timeout(12_000) }),
  uploadLiveTake: (id: string, slot: string, blob: Blob, options: LiveRecordingOptions) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(options)) query.set(key, value ? '1' : '0');
    return request<LiveResult>(`${livePath(id)}/takes/${encodeURIComponent(slot)}?${query}`, {
      method: 'PUT', headers: { 'Content-Type': blob instanceof File ? inferBrollMime(blob) : blob.type.split(';')[0] },
      body: blob, signal: AbortSignal.timeout(LIVE_PROCESS_TIMEOUT_MS),
    });
  },
  reprocessLiveTake: (id: string, slot: string, options: LiveRecordingOptions) =>
    livePost<LiveResult>(`${livePath(id)}/takes/${encodeURIComponent(slot)}/reprocess`, options),
  renderLiveFilm: (id: string, layout: LiveLayout, studio: boolean) =>
    livePost<LiveResult>(`${livePath(id)}/render`, { layout, studio }),
  update: (id: string, body: Partial<ExplainerProject> & { expectedUpdatedAt?: string }) =>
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
    longForm = false,
  ) =>
    request<ExplainerProject>(`/${encodeURIComponent(id)}/generate-script`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(longForm ? LONG_FORM_SCRIPT_TIMEOUT : 160_000),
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
  previewVolcengineVoice: async (body: {
    text: string;
    profileId?: string;
    speedRatio?: number;
  }): Promise<Blob> => {
    const response = await fetch(`${AGENT_BASE}/api/explainer/voice/volcengine/preview`, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(50_000),
    }).catch(() => {
      throw new Error('无法连接 AI Studio Server，请确认服务已启动');
    });
    sessionResponse(response.status);
    if (!response.ok) {
      const payload = (await response.json().catch(() => null)) as { message?: string | string[] } | null;
      const msg = Array.isArray(payload?.message) ? payload.message.join('；') : payload?.message;
      throw new Error(msg || `火山引擎试听失败（HTTP ${response.status}）`);
    }
    return response.blob();
  },
  checkVoice: (project: ExplainerProject, segIds: string[]) =>
    request<VoiceCheck>(`/${encodeURIComponent(project.id)}/check-voice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        segIds, updatedAt: project.updatedAt,
        voiceId: project.voiceId || '', builtinVoice: project.builtinVoice,
      }),
    }),
  synthesizeVoice: (
    id: string,
    body?: {
      segIds?: string[];
      strategy?: SynthesizeVoiceStrategy;
      expectedVoiceKey?: string;
      expectedUpdatedAt?: string;
      speedRatio?: number;
      overwrite?: boolean;
      jobId?: string;
      jobIndex?: number;
      jobTotal?: number;
      finalizeJob?: boolean;
      priorFailed?: boolean;
    },
  ) =>
    request<SynthesizeVoiceResult>(`/${encodeURIComponent(id)}/synthesize-voice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(600_000),
    }),
  avatarStatus: (checkColab = false, signal?: AbortSignal) =>
    request<ExplainerAvatarStatus>(checkColab ? '/avatar/status?checkColab=1' : '/avatar/status',
      signal ? { signal: AbortSignal.any([signal, AbortSignal.timeout(95_000)]) } : undefined),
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
      expectedUpdatedAt?: string;
      localAvatarOptions?: LocalAvatarOptions;
      colabConfirmed?: boolean;
      scope?: ExplainerAvatarScope;
      prompt?: string;
      overwrite?: boolean;
      jobId?: string;
      jobIndex?: number;
      jobTotal?: number;
      finalizeJob?: boolean;
      priorFailed?: boolean;
    },
  ) =>
    request<GenerateAvatarResult>(`/${encodeURIComponent(id)}/generate-avatar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(
        body?.model === 'local_latentsync' ? 95 * 60_000 : body?.model === 'colab_latentsync' ? 40 * 60_000 : 600_000,
      ),
    }),
  uploadRecording: (id: string, segId: string, blob: Blob, options?: { fullScreen?: boolean }) => {
    const contentType = (blob.type || 'application/octet-stream').split(';', 1)[0].trim();
    const query = options?.fullScreen ? '?fullScreen=1' : '';
    return request<{ project: ExplainerProject; uploaded: { asset: string; hasVideo: boolean; durationSec: number } }>(
      `/${encodeURIComponent(id)}/segments/${encodeURIComponent(segId)}/recording${query}`,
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
        headers: { 'Content-Type': inferBrollMime(file) },
        body: file,
        signal: AbortSignal.timeout(90_000),
      },
    ),
  deleteMedia: (id: string, segId: string, slot: 'recording' | 'broll') =>
    request<{ project: ExplainerProject }>(
      `/${encodeURIComponent(id)}/segments/${encodeURIComponent(segId)}/${slot}`,
      { method: 'DELETE' },
    ),
  uploadFlowShot: (id: string, segId: string, shotId: string, file: File) =>
    request<{ project: ExplainerProject; shot: FlowShotClip }>(
      `/${encodeURIComponent(id)}/segments/${encodeURIComponent(segId)}/flow-shots/${encodeURIComponent(shotId)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': inferBrollMime(file) },
        body: file,
        signal: AbortSignal.timeout(180_000),
      },
    ),
  deleteFlowShot: (id: string, segId: string, shotId: string) =>
    request<{ project: ExplainerProject }>(
      `/${encodeURIComponent(id)}/segments/${encodeURIComponent(segId)}/flow-shots/${encodeURIComponent(shotId)}`,
      { method: 'DELETE' },
    ),
  flowAutoStatus: (id: string, signal?: AbortSignal) =>
    request<FlowAutoStatus>(
      flowAutoPath(id),
      signal
        ? { signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) }
        : { signal: AbortSignal.timeout(20_000) },
    ),
  startFlowAuto: (id: string, body: FlowAutoStartInput) =>
    request<FlowAutoStatus>(`${flowAutoPath(id)}/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectUrl: body.projectUrl,
        referenceName: body.referenceName,
        maxShots: body.maxShots,
      }),
      signal: AbortSignal.timeout(35_000),
    }),
  stopFlowAuto: (id: string) =>
    request<FlowAutoStatus>(`${flowAutoPath(id)}/stop`, {
      method: 'POST',
      signal: AbortSignal.timeout(20_000),
    }),
  resumeFlowAuto: (id: string) =>
    request<FlowAutoStatus>(`${flowAutoPath(id)}/resume`, {
      method: 'POST',
      signal: AbortSignal.timeout(35_000),
    }),
  openFlowAuto: (id?: string) =>
    request<FlowAutoStatus>(id ? `${flowAutoPath(id)}/open` : '/flow-auto/open', {
      method: 'POST',
      signal: AbortSignal.timeout(60_000),
    }),
  chatcutStatus: () => request<ChatCutStatus>('/chatcut/status'),
  covers: (id: string, signal: AbortSignal) =>
    request<ExplainerCovers>(`/${encodeURIComponent(id)}/covers`, {
      method: 'POST',
      signal: AbortSignal.any([signal, AbortSignal.timeout(95_000)]),
    }),
  uploadCoverSource: (id: string, file: File) =>
    request<{ project: ExplainerProject }>(`/${encodeURIComponent(id)}/cover-source`, {
      method: 'PUT',
      headers: { 'Content-Type': inferBrollMime(file) },
      body: file,
      signal: AbortSignal.timeout(35_000),
    }),
  exportPack: (id: string) =>
    request<{ project: ExplainerProject; pack: ExplainerPackSummary }>(`/${encodeURIComponent(id)}/export-pack`, {
      method: 'POST',
      signal: AbortSignal.timeout(900_000),
    }),
  sendToChatCut: (id: string) =>
    request<{ project: ExplainerProject; pack: ExplainerPackSummary; chatcut: ChatCutSendResult }>(
      `/${encodeURIComponent(id)}/chatcut/send`,
      {
        method: 'POST',
        signal: AbortSignal.timeout(1_020_000),
      },
    ),
  openInChatCut: (id: string) =>
    request<{ opened: boolean; projectId: string }>(`/${encodeURIComponent(id)}/chatcut/open`, {
      method: 'POST',
    }),
  mediaUrl: (id: string, asset: string, download = false) =>
    `${BASE}/${encodeURIComponent(id)}/media/${encodeURIComponent(asset)}${download ? '?download=1' : ''}`,
};
