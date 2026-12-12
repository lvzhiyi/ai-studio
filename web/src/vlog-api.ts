import type { CharacterProfile, SubjectType } from './api';
import { AGENT_BASE } from './agent-api';
import { sessionResponse } from './session';

export type TargetPlatform =
  | 'channels_video'
  | 'douyin'
  | 'xiaohongshu'
  | 'kuaishou'
  | 'bilibili'
  | 'tiktok'
  | 'youtube_shorts'
  | 'instagram';

export const TARGET_PLATFORMS: readonly TargetPlatform[] = [
  'channels_video',
  'douyin',
  'xiaohongshu',
  'kuaishou',
  'bilibili',
  'tiktok',
  'youtube_shorts',
  'instagram',
];

export type ChannelLanguage = 'zh' | 'en';
export type ChannelStatus = 'incubating' | 'active' | 'paused';
export type ChannelAlertLevel = 'overdue' | 'due_soon' | 'low_stock' | 'ok' | 'paused';

export const PLATFORM_LABELS: Record<TargetPlatform, string> = {
  channels_video: '微信视频号',
  douyin: '抖音',
  xiaohongshu: '小红书',
  kuaishou: '快手',
  bilibili: 'B站',
  tiktok: 'TikTok',
  youtube_shorts: 'YouTube Shorts',
  instagram: 'Instagram',
};

export const CHANNEL_ALERT_LABELS: Record<ChannelAlertLevel, { text: string; cls: string }> = {
  overdue: { text: '已超期断更', cls: 'fail' },
  due_soon: { text: '即将到期', cls: 'warn' },
  low_stock: { text: '待补库存', cls: 'warn' },
  ok: { text: '节奏正常', cls: 'ok' },
  paused: { text: '已暂停', cls: 'job-cancelled' },
};

export const CHANNEL_STATUS_LABELS: Record<ChannelStatus, string> = {
  incubating: '孵化测试中',
  active: '稳定更新中',
  paused: '已暂停',
};

export type SafeZonePreset = 'universal' | 'douyin' | 'tiktok' | 'instagram';
export type SubtitleStylePreset = 'pill' | 'clean' | 'bold_outline';
export type BgmPreset = 'none' | 'warm_lofi' | 'light_acoustic' | 'upbeat_pop' | 'ambient_piano';
export type SegmentMode = 'auto' | 'single' | 'standard';
export type BeatTransition = 'cut' | 'continue' | 'pov_switch' | 'time_jump';

export const SEGMENT_MODE_LABELS: Record<SegmentMode, string> = {
  auto: '自动精简（1–3 段，推荐）',
  single: '单段一镜（1 段，零衔接）',
  standard: '标准分段（3–5 段）',
};

export const BEAT_TRANSITION_LABELS: Record<BeatTransition, string> = {
  continue: '尾帧接力延续（同场景）',
  pov_switch: '视角切换（主角 / POV / 特写）',
  time_jump: '时间或场景跳切',
  cut: '标准硬切',
};

export interface PackagingConfig {
  hardSubtitles: boolean;
  safeZone: SafeZonePreset;
  subtitleStyle: SubtitleStylePreset;
  bgmPreset: BgmPreset;
  bgmVolume: number;
  bgmDucking: boolean;
  generateCover: boolean;
  coverTitle?: string;
  coverSubtitle?: string;
}

export const SAFE_ZONE_LABELS: Record<SafeZonePreset, string> = {
  universal: '三端通用安全区（抖音 / TikTok / IG）',
  douyin: '抖音安全区',
  tiktok: 'TikTok 安全区',
  instagram: 'Instagram Reels 安全区',
};

export const SUBTITLE_STYLE_LABELS: Record<SubtitleStylePreset, string> = {
  pill: '圆角半透胶囊底',
  clean: '极简白字描边',
  bold_outline: '醒目暖黄粗描边',
};

export const BGM_PRESET_LABELS: Record<BgmPreset, string> = {
  none: '关闭背景音乐',
  warm_lofi: '暖调 Lo-Fi（日常治愈）',
  light_acoustic: '轻快木吉他（生活/萌宠）',
  upbeat_pop: '活力轻快节奏（打卡/吐槽）',
  ambient_piano: '舒缓空灵钢琴（独白/睡前）',
};

export const DEFAULT_PACKAGING: PackagingConfig = {
  hardSubtitles: true,
  safeZone: 'universal',
  subtitleStyle: 'pill',
  bgmPreset: 'warm_lofi',
  bgmVolume: 0.18,
  bgmDucking: true,
  generateCover: true,
};

export interface ChannelProfile {
  niche: string;
  trendSummary?: string;
  hookFormula?: string;
  platforms: TargetPlatform[];
  language: ChannelLanguage;
  cadenceDays: number;
  status: ChannelStatus;
  packaging?: PackagingConfig;
}

export interface PublishMeta {
  caption: string;
  hashtags: string[];
  coverPrompt?: string;
}

export interface ChannelProposal {
  channelTitle: string;
  niche: string;
  trendSummary: string;
  hookFormula: string;
  platforms: TargetPlatform[];
  language: ChannelLanguage;
  cadenceDays: number;
  subjectType: SubjectType;
  character: {
    name: string;
    look: string;
    background: string;
    voice: string;
    emotion: string;
    initialSettings: string[];
  };
  scene: { name: string; description: string };
  firstEpisode: {
    title: string;
    story: string;
    caption: string;
    hashtags: string[];
  };
}

export interface Diary {
  version: number;
  entries: Array<{ id: string; text: string } & ({ kind: 'setting' } | { kind: 'event'; at: string })>;
}

export interface Beat {
  sceneAssetId?: string;
  type: 'selfie' | 'pov' | 'third_person' | 'closeup';
  seconds: number;
  transition?: BeatTransition;
  scene: string;
  detail: string;
  action: string;
  line: string;
  sound: string;
  continuity: string;
}

export interface EpisodeVariant {
  language: ChannelLanguage;
  topic: string;
  lines: string[];
  voice?: string;
  publishMeta?: PublishMeta;
  packaging: PackagingConfig;
  export?: RenderTask | null;
  updatedAt: string;
}

export interface Episode {
  filmingStyle?: string;
  segmentMode?: SegmentMode;
  id: string;
  topic: string;
  story?: string;
  publishMeta?: PublishMeta;
  packaging?: PackagingConfig;
  variants?: Partial<Record<ChannelLanguage, EpisodeVariant>>;
  revision: number;
  beats: Beat[];
  event: string;
  source: 'model' | 'demo';
  snapshot: { character: CharacterProfile; diary: Diary; scene?: { id: string; name: string; description: string } };
  render?: unknown;
}

export interface StoryBatch {
  id: string;
  stories: Array<{ title: string; story: string; scene?: { id: string; name: string } }>;
}

export interface ManualStory { id?: string; title: string; story: string }

export interface RenderTask {
  status: string;
  id?: string;
  stage?: string;
  voiceConvert?: { status: string; voice?: string; engine?: string; sec?: number; reason?: string; error?: string };
  speechCheck?: { status: string; reason?: string; expected_sec?: number; active_sec?: number };
}
export interface Opening { prompt: string | null; version: string | null; status: string | null; noImage: boolean }
export interface RenderStatus {
  shots: Array<RenderTask | null>;
  export: RenderTask | null;
  locked: boolean;
  diary: Diary;
  variants?: Partial<Record<ChannelLanguage, EpisodeVariant>>;
}
const renderPath = (id: string, episode: string) => `/${encodeURIComponent(id)}/episodes/${encodeURIComponent(episode)}`;

export interface Vlog {
  id: string;
  title: string;
  characterName: string;
  characterId: string;
  channel?: ChannelProfile;
}

export interface BootstrapResult {
  project: Vlog;
  character: CharacterProfile;
  scene: { id: string; name: string; description: string } | null;
  episode: Episode | null;
  jobs: { portrait: { id: string; status: string } | null; scene: { id: string; status: string } | null };
  warnings: string[];
}

async function request<T>(path = '', method = 'GET', body?: object): Promise<T> {
  return apiRequest<T>(`/api/vlogs${path}`, method, body, '角色 Vlog 服务暂不可用');
}

async function apiRequest<T>(path: string, method = 'GET', body?: object, fallback = '频道孵化服务暂不可用'): Promise<T> {
  const response = await fetch(`${AGENT_BASE}${path}`, {
    cache: 'no-store', method,
    ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  sessionResponse(response.status);
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(typeof data?.message === 'string' ? data.message : `${fallback}（HTTP ${response.status}）`);
  }
  return response.json();
}

export const vlogApi = {
  saveFilmingStyle: (id: string, episode: Episode, filmingStyle: string) => request<Episode>(`${renderPath(id, episode.id)}/filming-style`, 'PUT', { revision: episode.revision, filmingStyle }),
  structure: (id: string, episode: Episode, number: number, action: 'insert' | 'remove') =>
    request<Episode>(`${renderPath(id, episode.id)}/structure`, 'POST', { revision: episode.revision, number, action }),
  opening: (id: string, eid: string) => request<Opening>(`${renderPath(id, eid)}/opening`),
  clearOpening: (id: string, eid: string) => request<Opening>(`${renderPath(id, eid)}/opening`, 'DELETE'),
  saveOpening: (id: string, eid: string, prompt: string, generate: boolean) => request<Opening>(`${renderPath(id, eid)}/opening`, 'POST', { prompt, generate }),
  openingUrl: (id: string, eid: string) => `${AGENT_BASE}/api/vlogs${renderPath(id, eid)}/opening`,
  uploadOpening: async (id: string, eid: string, file: File): Promise<Opening> => {
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 5 * 1024 * 1024) throw new Error('请选择 5 MB 以内的 PNG、JPEG 或 WebP 图片');
    const res = await fetch(`${AGENT_BASE}/api/vlogs${renderPath(id, eid)}/opening`, { method: 'PUT', body: file });
    sessionResponse(res.status);
    if (!res.ok) throw new Error((await res.json().catch(() => null))?.message || `上传失败（${res.status}）`);
    return res.json();
  },
  prompts: (id: string, episode: Episode) => request<string[]>(`${renderPath(id, episode.id)}/prompts`, 'POST', { beats: episode.beats }),
  editShot: (id: string, episode: Episode, number: number, beat: Beat) =>
    request<Episode>(`${renderPath(id, episode.id)}/shots/${number}`, 'PUT', { revision: episode.revision, beat }),
  status: (id: string, episode: string) => request<RenderStatus>(`${renderPath(id, episode)}/render`),
  render: (id: string, episode: Episode, shot: number | null, redo = false) =>
    request<RenderTask>(`${renderPath(id, episode.id)}/render`, 'POST', { shot, redo, revision: episode.revision }),
  renderAll: (id: string, episode: Episode) =>
    request<{ jobs: RenderTask[] }>(`${renderPath(id, episode.id)}/render-all`, 'POST', { revision: episode.revision }),
  updateChannel: (id: string, channel: ChannelProfile) =>
    request<Vlog>(`/${encodeURIComponent(id)}/channel`, 'PUT', channel),
  savePackaging: (id: string, episodeId: string, packaging: PackagingConfig) =>
    request<Episode>(`${renderPath(id, episodeId)}/packaging`, 'PUT', packaging),
  episodeCover: (id: string, episodeId: string, version?: string) =>
    `${AGENT_BASE}/api/vlogs${renderPath(id, episodeId)}/cover${version ? `?v=${encodeURIComponent(version)}` : ''}`,
  episodeCoverDownload: (id: string, episodeId: string, version?: string) =>
    `${AGENT_BASE}/api/vlogs${renderPath(id, episodeId)}/cover/download${version ? `?v=${encodeURIComponent(version)}` : ''}`,
  createVariant: (id: string, episodeId: string, body: { language: ChannelLanguage; topic?: string; lines?: string[]; packaging?: Partial<PackagingConfig> }) =>
    request<{ variant: EpisodeVariant; job: RenderTask }>(`${renderPath(id, episodeId)}/variants`, 'POST', body),
  variantVideo: (id: string, episodeId: string, lang: ChannelLanguage, part: 'preview' | 'download', version?: string) =>
    `${AGENT_BASE}/api/vlogs${renderPath(id, episodeId)}/variants/${lang}/video/${part}${version ? `?v=${encodeURIComponent(version)}` : ''}`,
  variantCover: (id: string, episodeId: string, lang: ChannelLanguage, download = false, version?: string) =>
    `${AGENT_BASE}/api/vlogs${renderPath(id, episodeId)}/variants/${lang}/cover${download ? '/download' : ''}${version ? `?v=${encodeURIComponent(version)}` : ''}`,
  video: (id: string, episode: string, part: string, version?: string) =>
    `${AGENT_BASE}/api/vlogs${renderPath(id, episode)}/video/${part}${version ? `?v=${encodeURIComponent(version)}` : ''}`,
  list: () => request<Array<Vlog & { episodeCount: number; shotCount: number; episodeIds: string[] }>>(),
  cover: (id: string) => `${AGENT_BASE}/api/vlogs/${encodeURIComponent(id)}/cover`,
  remove: (id: string) => request(`/${encodeURIComponent(id)}`, 'DELETE'),
  removeRole: (id: string) => request(`/characters/${encodeURIComponent(id)}`, 'DELETE'),
  roles: () => request<CharacterProfile[]>('/characters'),
  create: (title: string, characterId: string) => request<Vlog>('', 'POST', { title, characterId }),
  detail: (id: string) => request<{ project: Vlog & { episodes: Episode[]; storyBatch?: StoryBatch; manualStory?: ManualStory }; diary: Diary }>(`/${encodeURIComponent(id)}`),
  saveDiary: (id: string, version: number, corrections: Array<{ id: string; text: string }>) =>
    request<Diary>(`/${encodeURIComponent(id)}/diary`, 'PUT', { version, corrections }),
  proposeStories: (id: string, inspiration: string, references: { sceneId?: string; characterId?: string }) =>
    request<StoryBatch>(`/${encodeURIComponent(id)}/stories`, 'POST', { inspiration, ...references }),
  deleteStory: (id: string, batchId: string, storyIndex: number) =>
    request<{ batch: StoryBatch | null }>(`/${encodeURIComponent(id)}/stories/${encodeURIComponent(batchId)}/${storyIndex}`, 'DELETE'),
  generate: (id: string, storyBatchId: string, storyIndex: number, segmentMode?: SegmentMode) =>
    request<Episode>(`/${encodeURIComponent(id)}/episodes`, 'POST', { storyBatchId, storyIndex, ...(segmentMode && { segmentMode }) }),
  saveManualStory: (id: string, draft: ManualStory) =>
    request<ManualStory & { id: string }>(`/${encodeURIComponent(id)}/manual-story`, 'PUT', draft),
  deleteManualStory: (id: string, draftId: string) =>
    request<{ deleted: boolean }>(`/${encodeURIComponent(id)}/manual-story/${encodeURIComponent(draftId)}`, 'DELETE'),
  generateManual: (id: string, manualStoryId: string, segmentMode?: SegmentMode) =>
    request<Episode>(`/${encodeURIComponent(id)}/episodes`, 'POST', { manualStoryId, ...(segmentMode && { segmentMode }) }),
  deleteEpisode: (id: string, episode: Episode) =>
    request<{ deleted: boolean }>(`${renderPath(id, episode.id)}?revision=${episode.revision}`, 'DELETE'),
  saveEpisode: (id: string, episode: Episode) => request<Episode>(`/${encodeURIComponent(id)}/episodes/${episode.id}`, 'PUT', {
    revision: episode.revision, beats: episode.beats, event: episode.event,
  }),
};

export interface MatrixChannelStats {
  totalEpisodes: number;
  completedEpisodes: number;
  inProgressEpisodes: number;
  draftEpisodes: number;
  failedEpisodes: number;
}

export interface MatrixLatestFilm {
  episodeId: string;
  topic: string;
  createdAt: string;
  completedAt: string;
  downloadPath: string;
  coverDownloadPath?: string;
}

export interface MatrixActiveAutopilot {
  taskId: string;
  episodeId: string;
  phase: string;
  progress: { doneShots: number; totalShots: number };
}

export interface MatrixQuickProduceContext {
  projectId: string;
  characterId: string;
  platforms: TargetPlatform[];
  language: ChannelLanguage;
  latestEpisodeId?: string;
  latestEpisodeTopic?: string;
  latestFailedEpisodeId?: string;
  latestFailedAutopilotTaskId?: string;
}

export interface MatrixChannelItem {
  projectId: string;
  title: string;
  characterId: string;
  characterName: string;
  characterSubjectType?: SubjectType;
  channel: ChannelProfile | null;
  stats: MatrixChannelStats;
  latestFilm: MatrixLatestFilm | null;
  activeAutopilot: MatrixActiveAutopilot | null;
  cadenceDays: number;
  daysSinceLastFilm: number | null;
  daysUntilDue: number | null;
  alertLevel: ChannelAlertLevel;
  alertReason: string;
  quickProduceContext: MatrixQuickProduceContext;
}

export interface ChannelMatrixSummary {
  totalChannels: number;
  activeChannels: number;
  incubatingChannels: number;
  pausedChannels: number;
  overdueChannels: number;
  dueSoonChannels: number;
  lowStockChannels: number;
  healthyChannels: number;
  totalCompletedFilms: number;
  totalInProgressTasks: number;
  platformDistribution: Record<TargetPlatform, number>;
}

export interface ChannelMatrixResponse {
  generatedAt: string;
  supportedPlatforms: readonly TargetPlatform[];
  summary: ChannelMatrixSummary;
  channels: MatrixChannelItem[];
}

export const channelApi = {
  matrix: (filter?: { platform?: TargetPlatform | ''; status?: ChannelStatus | ''; alertLevel?: ChannelAlertLevel | '' }) => {
    const query = new URLSearchParams();
    if (filter?.platform) query.set('platform', filter.platform);
    if (filter?.status) query.set('status', filter.status);
    if (filter?.alertLevel) query.set('alertLevel', filter.alertLevel);
    const suffix = query.toString() ? `?${query}` : '';
    return apiRequest<ChannelMatrixResponse>(`/api/channels/matrix${suffix}`, 'GET', undefined, '矩阵大盘服务暂不可用');
  },
  retryAutopilot: (taskId: string) =>
    apiRequest<{ taskId: string; phase: string }>(`/api/channels/autopilot/${encodeURIComponent(taskId)}/retry`, 'POST', {}, '重试自动出片任务失败'),
  analyzeTrends: (input: {
    trendInput: string;
    platforms: TargetPlatform[];
    language: ChannelLanguage;
    preferredSubject: SubjectType | 'any';
  }) => apiRequest<{ source: 'model' | 'demo'; proposals: ChannelProposal[] }>('/api/channels/analyze-trends', 'POST', input),
  bootstrap: (input: {
    proposal: ChannelProposal;
    generatePortrait: boolean;
    generateSceneImage: boolean;
    generateFirstEpisode: boolean;
  }) => apiRequest<BootstrapResult>('/api/channels/bootstrap', 'POST', input),
};
