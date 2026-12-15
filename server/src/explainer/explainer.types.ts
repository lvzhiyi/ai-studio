export type ExplainerMode = 'talking_head' | 'voice_clone';
export type ExplainerFormatPreset = 'tutorial_16_9' | 'short_9_16';
export type ExplainerAspectRatio = '16:9' | '9:16';
export type ExplainerDuration = 60 | 90 | 180 | 300;
export type ExplainerThemeAccent = 'lime' | 'cyan' | 'amber';
export type ExplainerGraphLayout = 'compare' | 'tree' | 'flow' | 'unlock_cards';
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
export type LocalAvatarModel = 'local_musetalk' | 'local_latentsync';
export type ExplainerAvatarModel =
  | LocalAvatarModel
  | 'colab_latentsync'
  | 'kling_avatar_v2_std'
  | 'kling_avatar_v2_pro'
  | 'omnihuman_v1_5';
export type ExplainerAvatarScope = 'key_presenter' | 'all_on_camera';

export interface LocalAvatarOptions {
  enhance: boolean;
  shortenPauses: boolean;
  tempo: number;
}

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
  colab?: {
    available: boolean;
    phase?: 'starting' | 'ready' | 'offline' | 'error';
    reason?: string;
  };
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
  provider?: 'local' | 'volcengine';
  durationSec?: number;
  message?: string;
}

export interface SynthesizeVoiceResult {
  project: ExplainerProject;
  results: SynthesizeVoiceItemResult[];
  jobId?: string;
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
  calloutBox?: ExplainerCalloutBox;
  screenTask?: string;
  graphLayout?: ExplainerGraphLayout;
  graphNodes?: ExplainerGraphNode[];
  cardKind?: ExplainerCardKind;
  cardTitle?: string;
  cardMetric?: string;
  cardItems?: string[];
  recordingAsset?: string;
  recordingHasVideo?: boolean;
  recordingDurationSec?: number;
  voiceProvider?: 'local' | 'volcengine';
  voiceSpeedRatio?: number;
  /** 合成时的模型与音色指纹。老录音可能只有来源和语速。 */
  voiceModelKey?: string;
  avatarModel?: ExplainerAvatarModel;
  avatarGeneratedAt?: string;
  /** 本段已生成视频使用的参数。修改项目偏好不影响已有视频。 */
  localAvatarOptions?: LocalAvatarOptions;
  /** 本机调整节奏前的原始 WAV 时长，供切换云端时校验与估算。 */
  sourceAudioDurationSec?: number;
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
  targetDuration: ExplainerDuration;
  themeAccent?: ExplainerThemeAccent;
  chapters?: ExplainerChapter[];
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
  packaging: ExplainerPackaging;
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
