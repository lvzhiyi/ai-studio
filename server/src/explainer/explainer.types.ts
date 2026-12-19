export type ExplainerMode = 'talking_head' | 'voice_clone';
export type LiveLayout = 'whole' | 'segments';
export type LiveOptions = { cleanup: boolean; beauty: boolean; denoise: boolean };
export interface LiveCue { text: string; startSec: number; endSec: number }
export interface LiveMatch {
  label: string;
  startSec: number;
  endSec: number;
  brollAsset?: string;
}
export interface LiveTake extends LiveOptions {
  sourceAsset: string;
  asset: string;
  durationSec: number;
  transcript: string;
  removedSec: number;
  removedCount: number;
  cues: LiveCue[];
  error?: string;
  matches?: LiveMatch[];
}
export interface LiveProduction {
  layout: LiveLayout;
  takes: Record<string, LiveTake>;
  /** 项目级合成选项，原片和基础处理片不套用演播室。 */
  studio?: boolean;
  studioShots?: number;
  filmAsset?: string;
  filmDurationSec?: number;
}
export type PresentationStyle = 'classic' | 'guided';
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
export interface SpeechBeat {
  text: string;
  tone: 'question' | 'explain' | 'action' | 'reaction' | 'emphasis' | 'closing';
  pauseAfterMs: number;
}
export interface SpeechCue extends Pick<SpeechBeat, 'text' | 'tone'> {
  startSec: number;
  endSec: number;
}
export type ExplainerFormatPreset = 'tutorial_16_9' | 'short_9_16';
export type ExplainerAspectRatio = '16:9' | '9:16';
export type ExplainerDuration = 60 | 90 | 180 | 300;
export type ExplainerThemeAccent = 'lime' | 'cyan' | 'amber';
export type ExplainerCoverTemplate = 'portrait' | 'product' | 'metric';
export interface ExplainerCoverDesign {
  template: ExplainerCoverTemplate;
  highlight: string;
  source: string;
  focalPoint?: { x: number; y: number };
  locked: boolean;
}

export interface ExplainerCovers {
  version: string;
  candidates: Array<{
    template: ExplainerCoverTemplate;
    source: string;
    assets: Record<'16:9' | '6:7' | '9:16' | '3:4', string> & Partial<Record<'4:3', string>>;
    assetsEn?: Record<'16:9' | '6:7' | '9:16' | '3:4', string> & Partial<Record<'4:3', string>>;
  }>;
}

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

export interface ExplainerSubtitle {
  startSec: number;
  endSec: number;
  en: string;
  zh: string;
}

export interface ExplainerSegment {
  /** 绑定当前录音的双语字幕，按段内相对秒计时。 */
  subtitles?: ExplainerSubtitle[];
  speechBeats?: SpeechBeat[];
  /** 合成后的实际时间（段内秒），不含句后留白。 */
  speechCues?: SpeechCue[];
  recordingOutdated?: boolean;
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
  /** 以自带原声的成片全屏出镜，保留原有演示素材供后续切换。 */
  fullScreenRecording?: boolean;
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
  flowLayout?: FlowLayout;
  flowClips?: FlowShotClip[];
}

export interface ExplainerSourceRef {
  title: string;
  url: string;
  platform: string;
}

export interface ExplainerPackClip {
  audioSource?: 'flow' | 'recording' | 'mix';
  flowTimeline?: FlowInterval[];
  speechCues?: SpeechCue[];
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
  presentationStyle?: PresentationStyle;
  flowStudio?: boolean;
  longForm?: boolean;
  presenterDurationSec?: number;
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
  coverTemplate?: ExplainerCoverTemplate;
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
  /** 新建工程在 Flow 开启时启用长篇要求。旧工程和外部回填工程保留 undefined。 */
  longForm?: boolean;
  longFormIssue?: string;
  /** 引擎从实际成片复核的动态出镜时长。 */
  presenterDurationSec?: number;
  /** 最新预览实际使用的版式和全片时间，不改变分镜的自动选择设置。 */
  flowTimeline?: Array<FlowInterval & { segId: string }>;
  /** 外部成片的原始交付记录，后续手工编辑不修改来源版本。 */
  delivery?: { sourceKey: string; revision: string; durationSec: number; importedAt: string };
  /** 两套轨道独立保存，旧项目不迁移。 */
  productionMode?: 'live' | 'avatar';
  live?: LiveProduction;
  presentationStyle?: PresentationStyle;
  flowStudio?: boolean;
  /** 新项目使用固定音色时，出镜采用原片同期声，演示旁白使用已绑定的本地克隆。 */
  flowNativeVoice?: boolean;
  /** 绑定当时的参考音频及文本摘要，不随全局默认切换。 */
  flowVoiceVersion?: string;
  previewAsset?: string;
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
  coverDesign?: ExplainerCoverDesign;
  hasCoverSource?: boolean;
  segments: ExplainerSegment[];
  scriptSource?: 'ai' | 'fallback';
  chatcutProjectId?: string;
  chatcutSyncedAt?: string;
  lastPackExportedAt?: string;
  /** 归档后从工坊列表隐藏，仍可按 ID 访问项目和关联素材。 */
  archivedAt?: string;
  createdAt: string;
  updatedAt: string;
}
