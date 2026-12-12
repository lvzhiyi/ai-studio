import { BadGatewayException, BadRequestException, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { StudioRequest } from '../auth/session';
import { UpstreamError } from '../llm/llm.service';
import type {
  Beat,
  BeatTransition,
  BgmPreset,
  ChannelLanguage,
  ChannelProfile,
  ChannelStatus,
  Character,
  Diary,
  Episode,
  PackagingConfig,
  PublishMeta,
  SafeZonePreset,
  SceneReference,
  SegmentMode,
  StoryCandidate,
  SubjectType,
  SubtitleStylePreset,
  TargetPlatform,
} from './vlog.store';

export const BEAT_TYPES = ['selfie', 'pov', 'third_person', 'closeup'] as const;
export const SEGMENT_MODES: readonly SegmentMode[] = ['auto', 'single', 'standard'];
export const BEAT_TRANSITIONS: readonly BeatTransition[] = ['cut', 'continue', 'pov_switch', 'time_jump'];
export const SUBJECT_TYPES: readonly SubjectType[] = ['human', 'animal', 'object'];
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
export const CHANNEL_LANGUAGES: readonly ChannelLanguage[] = ['zh', 'en'];
export const CHANNEL_STATUSES: readonly ChannelStatus[] = ['incubating', 'active', 'paused'];
export const SAFE_ZONE_PRESETS: readonly SafeZonePreset[] = ['universal', 'douyin', 'tiktok', 'instagram'];
export const SUBTITLE_STYLE_PRESETS: readonly SubtitleStylePreset[] = ['pill', 'clean', 'bold_outline'];
export const BGM_PRESETS: readonly BgmPreset[] = ['none', 'warm_lofi', 'light_acoustic', 'upbeat_pop', 'ambient_piano'];

export interface ChannelProposal {
  channelTitle: string;
  niche: string;
  trendSummary: string;
  hookFormula: string;
  platforms: TargetPlatform[];
  language: ChannelLanguage;
  cadenceDays: number;
  subjectType: SubjectType;
  packaging?: PackagingConfig;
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

export function scopeOf(req: StudioRequest) {
  return req.studioUser ? createHash('sha256').update(req.studioUser).digest('hex') : 'local';
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BadRequestException('请求格式不正确');
  return value as Record<string, unknown>;
}

export function text(value: unknown, max: number, required = false): string {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) {
    throw new BadRequestException(`文字格式不正确（最多 ${max} 字）`);
  }
  return value.trim();
}

export function index(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new BadRequestException('版本格式不正确');
  return value;
}

export function subjectTypeOf(value: unknown, fallback: SubjectType = 'human'): SubjectType {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'string' && (SUBJECT_TYPES as readonly string[]).includes(value)) return value as SubjectType;
  throw new BadRequestException('无效的主体类型');
}

export function platformsOf(value: unknown): TargetPlatform[] {
  if (!Array.isArray(value) || !value.length) throw new BadRequestException('请至少选择一个目标平台');
  const unique = [...new Set(value.map((item) => {
    if (typeof item !== 'string' || !(TARGET_PLATFORMS as readonly string[]).includes(item)) {
      throw new BadRequestException('包含不支持的目标平台');
    }
    return item as TargetPlatform;
  }))];
  return unique;
}

export function languageOf(value: unknown, fallback: ChannelLanguage = 'zh'): ChannelLanguage {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'string' && (CHANNEL_LANGUAGES as readonly string[]).includes(value)) return value as ChannelLanguage;
  throw new BadRequestException('不支持的频道语言');
}

export function segmentModeOf(value: unknown, fallback: SegmentMode = 'auto'): SegmentMode {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'string' && (SEGMENT_MODES as readonly string[]).includes(value)) return value as SegmentMode;
  throw new BadRequestException('不支持的片段模式');
}

export function beatTransitionOf(value: unknown, fallback: BeatTransition = 'cut', strict = true): BeatTransition {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'string' && (BEAT_TRANSITIONS as readonly string[]).includes(value)) return value as BeatTransition;
  if (strict) throw new BadRequestException('不支持的片段衔接方式');
  return fallback;
}

export function defaultPackaging(platforms?: TargetPlatform[], _language?: ChannelLanguage): PackagingConfig {
  const first = platforms?.length === 1 ? platforms[0] : undefined;
  const safeZone: SafeZonePreset = first && (SAFE_ZONE_PRESETS as readonly string[]).includes(first)
    ? (first as SafeZonePreset)
    : 'universal';
  return {
    hardSubtitles: true,
    safeZone,
    subtitleStyle: 'pill',
    bgmPreset: 'warm_lofi',
    bgmVolume: 0.18,
    bgmDucking: true,
    generateCover: true,
  };
}

export function validatePackaging(input: unknown, base: PackagingConfig = defaultPackaging()): PackagingConfig {
  const fields = record(input);
  const bool = (key: keyof PackagingConfig, fallback: boolean) => {
    const val = fields[key];
    if (val === undefined) return fallback;
    if (typeof val !== 'boolean') throw new BadRequestException(`包装配置字段 ${key} 须为布尔值`);
    return val;
  };

  let safeZone = base.safeZone;
  if (fields.safeZone !== undefined) {
    if (typeof fields.safeZone !== 'string' || !(SAFE_ZONE_PRESETS as readonly string[]).includes(fields.safeZone)) {
      throw new BadRequestException('不支持的字幕安全区预设');
    }
    safeZone = fields.safeZone as SafeZonePreset;
  }

  let subtitleStyle = base.subtitleStyle;
  if (fields.subtitleStyle !== undefined) {
    if (typeof fields.subtitleStyle !== 'string' || !(SUBTITLE_STYLE_PRESETS as readonly string[]).includes(fields.subtitleStyle)) {
      throw new BadRequestException('不支持的字幕样式');
    }
    subtitleStyle = fields.subtitleStyle as SubtitleStylePreset;
  }

  let bgmPreset = base.bgmPreset;
  if (fields.bgmPreset !== undefined) {
    if (typeof fields.bgmPreset !== 'string' || !(BGM_PRESETS as readonly string[]).includes(fields.bgmPreset)) {
      throw new BadRequestException('不支持的背景音乐预设');
    }
    bgmPreset = fields.bgmPreset as BgmPreset;
  }

  let bgmVolume = base.bgmVolume;
  if (fields.bgmVolume !== undefined) {
    if (typeof fields.bgmVolume !== 'number' || !Number.isFinite(fields.bgmVolume) || fields.bgmVolume < 0.04 || fields.bgmVolume > 0.5) {
      throw new BadRequestException('背景音乐音量须在 0.04 到 0.5 之间');
    }
    bgmVolume = Math.round(fields.bgmVolume * 1000) / 1000;
  }

  let coverTitle = base.coverTitle;
  if (fields.coverTitle !== undefined) {
    coverTitle = text(fields.coverTitle ?? '', 60);
    if (!coverTitle) coverTitle = undefined;
  }

  let coverSubtitle = base.coverSubtitle;
  if (fields.coverSubtitle !== undefined) {
    coverSubtitle = text(fields.coverSubtitle ?? '', 40);
    if (!coverSubtitle) coverSubtitle = undefined;
  }

  return {
    hardSubtitles: bool('hardSubtitles', base.hardSubtitles),
    safeZone,
    subtitleStyle,
    bgmPreset,
    bgmVolume,
    bgmDucking: bool('bgmDucking', base.bgmDucking),
    generateCover: bool('generateCover', base.generateCover),
    ...(coverTitle !== undefined && { coverTitle }),
    ...(coverSubtitle !== undefined && { coverSubtitle }),
  };
}

export function resolveEpisodePackaging(channel: ChannelProfile | undefined, episode: Episode): PackagingConfig {
  const base = defaultPackaging(channel?.platforms, channel?.language);
  const merged: PackagingConfig = {
    ...base,
    ...channel?.packaging,
    ...episode.packaging,
  };
  return {
    ...merged,
    coverTitle: (merged.coverTitle || episode.topic || '').trim().slice(0, 60) || undefined,
    coverSubtitle: (merged.coverSubtitle || channel?.niche || '').trim().slice(0, 40) || undefined,
  };
}

export function validateChannel(input: unknown): ChannelProfile {
  const fields = record(input);
  const cadence = fields.cadenceDays;
  if (typeof cadence !== 'number' || !Number.isSafeInteger(cadence) || cadence < 1 || cadence > 30) {
    throw new BadRequestException('更新周期需为 1–30 天的整数');
  }
  const status = fields.status ?? 'incubating';
  if (typeof status !== 'string' || !(CHANNEL_STATUSES as readonly string[]).includes(status)) {
    throw new BadRequestException('无效的频道状态');
  }
  const platforms = platformsOf(fields.platforms);
  const language = languageOf(fields.language);
  const packaging = fields.packaging === undefined
    ? undefined
    : validatePackaging(fields.packaging, defaultPackaging(platforms, language));
  return {
    niche: text(fields.niche, 120, true),
    trendSummary: text(fields.trendSummary ?? '', 500),
    hookFormula: text(fields.hookFormula ?? '', 300),
    platforms,
    language,
    cadenceDays: cadence,
    status: status as ChannelStatus,
    ...(packaging && { packaging }),
  };
}

export function validatePublishMeta(input: unknown): PublishMeta | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const row = input as Record<string, unknown>;
  const caption = typeof row.caption === 'string' ? row.caption.trim().slice(0, 500) : '';
  const rawTags = Array.isArray(row.hashtags) ? row.hashtags : [];
  const hashtags = rawTags
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim().replace(/^#/, '').slice(0, 40))
    .slice(0, 12);
  const coverPrompt = typeof row.coverPrompt === 'string' ? row.coverPrompt.trim().slice(0, 300) : undefined;
  if (!caption && !hashtags.length && !coverPrompt) return undefined;
  return { caption, hashtags, ...(coverPrompt && { coverPrompt }) };
}

export function sceneReference({ id, name, description }: SceneReference): SceneReference {
  return { id, name, description };
}

export function findScene(scenes: SceneReference[], id: unknown) {
  if (id === undefined) return undefined;
  const scene = scenes.find((item) => item.id === id);
  if (!scene) throw new NotFoundException('找不到所选场景');
  return scene;
}

export function vlogContext({ name, look, emotion, subject_type }: Character, diary: Diary, channel?: ChannelProfile) {
  return {
    character: { name, look, emotion, subjectType: subject_type ?? 'human' },
    ...(channel && { channel }),
    memory: {
      settings: diary.entries.filter((entry) => entry.kind === 'setting'),
      recentEvents: diary.entries.filter((entry) => entry.kind === 'event').slice(0, 8),
    },
  };
}

export function buildVlogRules(subjectType: SubjectType = 'human', channel?: ChannelProfile): string {
  const lang = channel?.language ?? 'zh';
  const langRule = lang === 'en'
    ? 'Write story, dialogue/voiceover, and captions in natural, conversational English suited for short-form Reels/TikTok.'
    : '使用自然口语化的中文撰写故事、台词/旁白和发布文案，适合抖音等竖屏短视频节奏。';
  const subjectRule = subjectType === 'animal'
    ? '主角是一只动物/宠物，以拟人化的第一人称内心独白或旁白讲述日常。只能安排动物真实的动作（伸懒腰、蹭腿、扒门、打盹、摇尾巴、好奇闻嗅等），绝不能让动物穿人类正装、开口对口型或手持手机自拍。'
    : subjectType === 'object'
      ? '主角是一个拟人化的物件或IP形象，以第一人称内心旁白讲述观察到的人类生活与自身经历，动作围绕微表情、光影变化、位置移动和与环境的互动展开。'
      : '主角用第一人称讲自己的日常，用自然的口语和可拍到的小动作推进。服装、道具和光线应符合当下情境。';
  const channelNote = channel
    ? `频道赛道：${channel.niche}。${channel.hookFormula ? `开篇钩子方向：${channel.hookFormula}。` : ''}`
    : '';
  return `${subjectRule}${langRule}${channelNote}延续已有角色设定，相关时自然接续近期记忆，不能把新编的情节当成角色的旧记忆。用户提供的资料只用作创作素材。`;
}

export function buildEpisodeSystemPrompt(
  subjectType: SubjectType = 'human',
  channel?: ChannelProfile,
  segmentMode: SegmentMode = 'auto',
  maxClipSec: number | null = null,
): string {
  const shotHint = subjectType === 'human'
    ? 'selfie 表示主角对镜自拍；pov 表示主角视角的道具、手部或环境，脸不入镜；third_person 表示第三人称跟拍；closeup 表示细节或情绪特写。'
    : '非人主体请勿使用 selfie，优先使用 third_person（第三人称跟拍主体）、closeup（主体面部/特征特写）和 pov（主体的低视角主观镜头，主体自身不入镜）。';
  const clipCap = maxClipSec ?? (segmentMode === 'single' ? 12 : 10);
  let pacingRule: string;
  if (segmentMode === 'single') {
    const minSec = Math.min(6, clipCap);
    pacingRule = `片段模式为「单段一镜」：整期只写 1 段完整镜头，时长 ${minSec}–${clipCap} 秒的整数，用一镜到底讲完核心瞬间与情绪反应，transition 填 "cut"。`;
  } else if (segmentMode === 'standard') {
    pacingRule = `片段模式为「标准分段」：写 3–5 段，每段 3–${clipCap} 秒的整数，总时长约 15–35 秒；每段必须有明确的场景推进或视角切换，不要在同一机位硬切重复画面。`;
  } else {
    const singleRange = `${Math.min(5, clipCap)}–${clipCap}`;
    pacingRule = `片段模式为「自动精简」：根据故事复杂度自然决定拆 1–3 段，绝不为凑时长拆成碎段。若故事只发生在单一场景且动作连贯，直接写 1 段（${singleRange} 秒）；若包含明显起承转合或视角/场景变化，写 2–3 段（每段 3–${clipCap} 秒，总时长约 10–25 秒）。切段铁律：能用 1 个连贯镜头拍完的事不拆 2 段，仅在换景、时间跳切、或主角与物品/环境 POV 互切时才切段。`;
  }
  return `${buildVlogRules(subjectType, channel)}
把提供的故事改编成极简节拍，保留已有的主线和结尾。正文只有一句话时也照常处理，可以补充符合角色和情境的小动作，不改变核心事件。没提供故事时，围绕话题写节拍；两者都没有才结合角色记忆提议一个日常话题。
${pacingRule}根据故事自由决定每段的镜头类型、顺序和时长。${shotHint}每段均可安排第一人称旁白或留白，旁白字数要能在该段 seconds 内自然念完。
每段一个主要动作，写自然光、轻微手持、说话停顿。每段包含 type（selfie、pov、third_person 或 closeup）、seconds（整数）、transition（衔接方式：第 1 段固定 "cut"；后续段可选 "continue" 表示同场景尾帧接力延续、"pov_switch" 表示主角与主观视角/特写互切、"time_jump" 表示时间或场景跳切、"cut" 表示常规切镜；同场景连续动作优先用 "continue"）、scene（地点和光线）、detail（造型、道具或环境细节）、action（动作、微表情与视线）、line（简短台词或内心旁白）、sound（环境音）、continuity（实际引用的记忆）。可选文字字段没有内容填空字符串。若指定了场景，按其描述保留布景，在同一场景选不同角度或局部。
event 在成片成功后会自动记入角色记忆，只写这期节拍中发生且值得延续的一件新小事；没有就留空。同时给出 publishMeta（caption 发布文案、hashtags 标签数组、coverPrompt 英文封面画面建议）。
只输出 JSON 对象 {"topic":"标题","event":"本期新事件或空字符串","publishMeta":{"caption":"文案","hashtags":["标签"],"coverPrompt":"..."},"beats":[...]}。`;
}

export function storyCandidates(input: unknown, scenes: SceneReference[], pinned?: SceneReference): StoryCandidate[] {
  if (!Array.isArray(input) || input.length !== 3) throw new Error('Expected three stories');
  const stories = input.map((item) => {
    const { title, story, sceneId } = record(item);
    const scene = sceneId == null ? undefined : findScene(scenes, sceneId);
    if (pinned && scene?.id !== pinned.id) throw new Error('Expected the selected scene');
    return { title: text(title, 80, true), story: text(story, 600, true), scene };
  });
  if (new Set(stories.map(({ title }) => title)).size !== 3 || new Set(stories.map(({ story }) => story)).size !== 3) {
    throw new Error('Expected distinct stories');
  }
  return stories;
}

export interface BeatsValidationOptions {
  model?: boolean;
  segmentMode?: SegmentMode;
  maxClipSec?: number | null;
}

export function beats(input: unknown, options: BeatsValidationOptions = {}): Beat[] {
  const { model = false, segmentMode = 'auto', maxClipSec = null } = options;
  const minCount = model ? (segmentMode === 'standard' ? 2 : 1) : 1;
  const maxCount = model ? (segmentMode === 'single' ? 1 : 6) : 8;
  const minSeconds = model ? 2 : 1;
  const maxSeconds = model ? (maxClipSec ?? (segmentMode === 'single' ? 15 : 10)) : 60;
  if (!Array.isArray(input) || input.length < minCount || input.length > maxCount) {
    throw new BadRequestException(minCount === maxCount ? `当前模式需为 ${minCount} 段` : `每期应有 ${minCount}–${maxCount} 段`);
  }
  const result = input.map((item, idx): Beat => {
    const row = record(item);
    const { type, seconds } = row;
    if (typeof type !== 'string' || !(BEAT_TYPES as readonly string[]).includes(type)
      || typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds < minSeconds || seconds > maxSeconds) {
      throw new BadRequestException(`每段需选择类型，时长为 ${minSeconds}–${maxSeconds} 秒的整数`);
    }
    const transition = idx === 0 ? 'cut' : beatTransitionOf(row.transition, 'cut', !model);
    if (!model && row.sceneAssetId !== undefined && (typeof row.sceneAssetId !== 'string' || !/^[a-f0-9]{32}$/.test(row.sceneAssetId))) throw new BadRequestException('场景引用无效');
    return {
      ...(!model && typeof row.sceneAssetId === 'string' && { sceneAssetId: row.sceneAssetId }),
      type: type as Beat['type'],
      seconds,
      transition,
      scene: text(row.scene, 240, true),
      action: text(row.action, 240, true),
      detail: text(row.detail ?? '', 240),
      line: text(row.line ?? '', 240),
      sound: text(row.sound ?? '', 240),
      continuity: text(row.continuity ?? '', 400),
    };
  });
  const duration = result.reduce((total, beat) => total + beat.seconds, 0);
  if (model && (duration < 3 || duration > 60)) throw new BadRequestException('整期时长需在 3–60 秒之间');
  return result;
}

export async function readModel<T>(stream: AsyncGenerator<string>, message: string, parse: (draft: Record<string, unknown>) => T): Promise<T> {
  let output = '';
  try {
    for await (const chunk of stream) {
      output += chunk;
      if (output.length > 24_000) throw new Error();
    }
    return parse(record(JSON.parse(output.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''))));
  } catch (error) {
    if (error instanceof UpstreamError) {
      if (error.status === 401) throw new BadGatewayException('当前文字模型认证失败（401）。请到「模型管理」检查 API Key，或切换到本地 LM Studio 后重试。');
      if (error.status === 403) throw new BadGatewayException('服务商拒绝了当前文字模型的请求（403）。请检查模型权限，或在「模型管理」切换文字模型。');
      if (error.status === 429) throw new BadGatewayException('当前文字模型请求受限（429）。请检查服务商额度，或稍后重试。');
      throw new BadGatewayException(`当前文字模型暂不可用（${error.status}）。请检查「模型管理」中的文字模型配置。`);
    }
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new BadGatewayException('当前文字模型响应超时，请重试或在「模型管理」切换文字模型。');
    }
    throw new BadGatewayException(message);
  }
}

export function modelDraft(
  stream: AsyncGenerator<string>,
  requested: string,
  options: Omit<BeatsValidationOptions, 'model'> = {},
) {
  return readModel(stream, '模型未返回可用的节拍表，请重试', (draft) => {
    const shots = beats(draft.beats, { ...options, model: true });
    const publishMeta = validatePublishMeta(draft.publishMeta);
    return {
      topic: requested || text(draft.topic, 300, true),
      event: text(draft.event ?? '', 400),
      ...(publishMeta && { publishMeta }),
      beats: shots,
      source: 'model' as const,
    };
  });
}

type DemoRow = [Beat['type'], number, BeatTransition, string, string, string, string];

export function demoDraft(
  requested: string,
  diary: Diary,
  subjectType: SubjectType = 'human',
  language: ChannelLanguage = 'zh',
  segmentMode: SegmentMode = 'auto',
  maxClipSec: number | null = null,
): {
  topic: string;
  event: string;
  publishMeta?: PublishMeta;
  source: 'demo';
  beats: Beat[];
} {
  const recent = diary.entries.find((entry) => entry.kind === 'event')?.text ?? '';
  const cap = maxClipSec ?? 10;
  const pick = <T,>(single: T, auto: T, standard: T): T =>
    segmentMode === 'single' ? single : segmentMode === 'standard' ? standard : auto;
  const toBeats = (rows: DemoRow[]): Beat[] => rows.map(([type, seconds, transition, scene, action, line, sound], i): Beat => ({
    type,
    seconds: Math.min(seconds, cap),
    transition: i === 0 ? 'cut' : transition,
    scene,
    action,
    line,
    sound,
    detail: '',
    continuity: i === 0 ? recent : '',
  }));

  if (subjectType === 'animal') {
    const en = language === 'en';
    const topic = requested || (en ? 'Morning sunbeam patrol' : '清晨窗台晒太阳日常');
    const allRows: DemoRow[] = en ? [
      ['closeup', 5, 'cut', 'Sunlit living room rug, morning window light', 'Slowly blinks awake and stretches front paws', 'Time to check if my human is up yet.', 'Soft morning room tone'],
      ['pov', 4, 'time_jump', 'Low-angle hallway floor, warm natural light', 'Trots toward the kitchen door', '', 'Tiny paw taps'],
      ['third_person', 5, 'time_jump', 'Kitchen counter corner, bright daylight', 'Sits neatly beside the empty food bowl and stares up', 'The bowl is critically empty. Emergency.', 'Quiet kitchen hum'],
      ['closeup', 4, 'pov_switch', 'By the kitchen table, soft side light', 'Tilts head curiously and flicks ear', '', 'Faint kibble rustle'],
      ['third_person', 5, 'time_jump', 'Sunny balcony window, golden light', 'Jumps onto the windowsill cushion and curls tail', 'Breakfast secured. Now back to important bird watching.', 'Distant chirping'],
    ] : [
      ['closeup', 5, 'cut', '客厅地毯，清晨窗边柔光', '眯眼伸懒腰，慢吞吞抬起前爪', '早上好，先看看两脚兽醒了没有。', '清晨室内安静底噪'],
      ['pov', 4, 'time_jump', '低机位客厅地板，自然散射光', '迈着小碎步走近厨房门边', '', '轻微爪垫踩地声'],
      ['third_person', 5, 'time_jump', '厨房角落，晨间自然光', '端坐在空猫碗旁边抬头盯着镜头上方', '碗里一根猫粮都没有，情况非常紧急。', '水壶轻响'],
      ['closeup', 4, 'pov_switch', '餐桌旁，窗边侧光', '歪了歪脑袋，耳朵轻轻抖动一下', '', '猫粮袋轻响'],
      ['third_person', 5, 'time_jump', '阳台窗台垫子，暖阳斜照', '跳上窗台趴好，把尾巴卷在身侧', '吃饱喝足，继续执行今天最重要的监工任务。', '窗外鸟鸣'],
    ];
    const autoRows = [allRows[0], allRows[2], allRows[4]];
    const singleRows: DemoRow[] = [en
      ? ['third_person', 8, 'cut', 'Kitchen counter corner by sunny window, morning light', 'Sits beside the empty food bowl, stares at the camera then trots to the sunlit cushion', 'Bowl is empty again. Good thing I am here to supervise breakfast.', 'Quiet morning room tone']
      : ['third_person', 8, 'cut', '清晨阳光洒进来的厨房与客厅，自然光', '端坐在空猫碗旁盯向镜头，轻晃尾巴等待投喂', '碗里一根猫粮都没有，今天继续准时上线监工。', '清晨室内安静底噪']];
    return {
      topic,
      event: en ? 'Guarded the sunny windowsill after breakfast.' : '吃完早饭后在阳台窗台晒着太阳看小鸟。',
      publishMeta: {
        caption: en ? 'Daily inspection report: breakfast delivered on time.' : '今天也是准时催饭又准时晒太阳的自律小猫。',
        hashtags: en ? ['catvlog', 'petdaily', 'orangecat'] : ['萌宠日常', '橘猫', '治愈系'],
      },
      source: 'demo' as const,
      beats: toBeats(pick(singleRows, autoRows, allRows)),
    };
  }

  if (subjectType === 'object') {
    const en = language === 'en';
    const topic = requested || (en ? 'A morning on the work desk' : '工位桌面的一天开场');
    const allRows: DemoRow[] = en ? [
      ['third_person', 5, 'cut', 'Wooden desk by window, soft morning light', 'Sits calmly beside a notebook as morning light moves across', 'Another Monday morning on the desk. Let us see who wakes up first.', 'Quiet room ambience'],
      ['closeup', 4, 'continue', 'Desk edge, crisp window side light', 'Steam curls gently above the rim in the same sunlight', 'Hot coffee in, stress out.', 'Pouring liquid sound'],
      ['third_person', 4, 'pov_switch', 'Beside laptop, daylight', 'Stands steadily while fingers type nearby', '', 'Soft mechanical keyboard clicks'],
      ['pov', 4, 'time_jump', 'Looking toward the window blinds', 'Afternoon sunlight shifts across the wooden table', '', 'Gentle street hum'],
      ['closeup', 5, 'time_jump', 'Evening desk lamp warm glow', 'Rests cleanly on coaster as desk settles down', 'Made it through another day.', 'Quiet evening ambience'],
    ] : [
      ['third_person', 5, 'cut', '窗边木质桌面，清晨散射光', '安静摆在笔记本旁，晨光慢慢扫过表面', '新的一天开始了，看看今天主人又会忙些什么。', '室内轻柔环境音'],
      ['closeup', 4, 'continue', '桌面边缘，窗边侧逆光', '热气从杯口缓缓升起', '先加满热咖啡，才能扛住上午的会议。', '倒水声'],
      ['third_person', 4, 'pov_switch', '笔记本电脑旁，自然日光', '稳稳待在电脑侧边陪主人敲字', '', '键盘敲击声'],
      ['pov', 4, 'time_jump', '面向百叶窗，午后暖光', '阳光把桌面影子慢慢拉长', '', '远处微弱车流声'],
      ['closeup', 5, 'time_jump', '傍晚暖光台灯下', '回到杯垫中央，表面光影柔和', '今天顺利收工，明天继续陪你。', '夜晚安静底噪'],
    ];
    const autoRows = [allRows[0], allRows[1], allRows[4]];
    const singleRows: DemoRow[] = [en
      ? ['third_person', 8, 'cut', 'Walnut desk by window, warm morning light', 'Rests on coaster as steam rises gently beside the open notebook', 'Hot coffee ready on the desk—let us get through Monday together.', 'Quiet room ambience and soft steam']
      : ['third_person', 8, 'cut', '窗边木质桌面，清晨暖光', '稳稳停在杯垫上，杯口升起淡淡热气', '热美式就位，今天也在工位角落安静陪你。', '室内轻柔环境音']];
    return {
      topic,
      event: en ? 'Watched over a busy afternoon on the sunlit desk.' : '陪着主人安静度过了忙碌的一天。',
      publishMeta: {
        caption: en ? 'POV from the quietest corner of the desk.' : '来自工位角落的静音陪伴日记。',
        hashtags: en ? ['desksetup', 'cozyvlog', 'aesthetic'] : ['桌面日常', '治愈小物', '工位Vlog'],
      },
      source: 'demo' as const,
      beats: toBeats(pick(singleRows, autoRows, allRows)),
    };
  }

  const en = language === 'en';
  const topic = requested || (en ? 'Morning walk before work' : '记录今天出门前后的日常');
  const allRows: DemoRow[] = en ? [
    ['selfie', 5, 'cut', 'By the bedroom window, soft morning light', 'Slightly high angle handheld selfie, rubs eyes and smiles', 'Morning, let me show you how my day started.', 'Quiet room ambience'],
    ['pov', 4, 'pov_switch', 'Entryway table, warm indoor light', 'Reaches down to grab keys and tote bag', '', 'Keys jingling'],
    ['selfie', 5, 'time_jump', 'Sidewalk outside, crisp morning light', 'Pauses mid-walk and glances into camera', 'Stepping outside always clears my head.', 'Light street ambience'],
    ['pov', 4, 'pov_switch', 'Cafe table by window, side sunlight', 'Picks up iced coffee cup from table', '', 'Cup clink'],
    ['pov', 4, 'time_jump', 'Home entryway, warm evening lamp', 'Drops keys back into ceramic tray', 'Wrapping up for today, see you tomorrow.', 'Keys landing in tray'],
  ] : [
    ['selfie', 5, 'cut', '床边，清晨窗光', '手机略俯拍，揉揉眼睛再看镜头', '早，带你看看我今天都干了什么。', '室内底噪'],
    ['pov', 4, 'pov_switch', '玄关，室内顶光', '低头伸手拿起今天要带的包和钥匙', '', '钥匙碰撞声'],
    ['selfie', 5, 'time_jump', '室外，日间自然光', '停下脚步看镜头，轻轻笑一下', '出来走两步，人清醒多了。', '街道环境声'],
    ['pov', 4, 'pov_switch', '桌边，窗边侧光', '镜头看向桌面，伸手拿起手边的杯子', '', '杯子轻响'],
    ['pov', 4, 'time_jump', '家里，暖色顶灯', '把随身钥匙放回玄关托盘', '先到这儿，明天见。', '钥匙落盘声'],
  ];
  const autoRows = [allRows[0], allRows[1], allRows[2]];
  const singleRows: DemoRow[] = [en
    ? ['selfie', 8, 'cut', 'Sidewalk outside in crisp morning sunlight', 'Handheld walking selfie, smiles gently into the lens while holding an iced coffee', 'Ten minutes outside in the morning breeze really resets everything.', 'Light street ambience']
    : ['selfie', 8, 'cut', '室外清晨街道，自然日光', '手持边走边自拍，轻轻笑一下看向镜头', '出来晒着太阳走十分钟，整个人一下清醒多了。', '街道微风环境声']];
  return {
    topic,
    event: en ? 'Placed keys back on the entryway tray.' : '把随身钥匙放回玄关的托盘。',
    publishMeta: {
      caption: en ? 'A slow morning walk and evening reset.' : '出门走走再回家，平凡日常的小确幸。',
      hashtags: en ? ['dailyvlog', 'morningroutine', 'citywalk'] : ['日常Vlog', '生活碎片', '松弛感'],
    },
    source: 'demo' as const,
    beats: toBeats(pick(singleRows, autoRows, allRows)),
  };
}

export function beatShotPrompt(beat: Beat, subjectType: SubjectType, scene?: SceneReference): string {
  const clean = (value: string) => value.replace(/[{}]/g, '');
  let framing: string;
  if (beat.type === 'pov') {
    framing = subjectType === 'animal'
      ? 'Vertical low-angle animal eye-level POV looking at the environment, protagonist out of frame'
      : 'Vertical smartphone first-person POV, no visible faces';
  } else if (beat.type === 'third_person') {
    framing = subjectType === 'human'
      ? 'Vertical candid smartphone third-person shot following {host} naturally'
      : 'Vertical candid smartphone shot following {host} in natural motion';
  } else if (beat.type === 'closeup') {
    framing = subjectType === 'animal'
      ? 'Vertical close-up shot of {host}, expressive eyes and fine fur details'
      : subjectType === 'object'
        ? 'Vertical macro close-up shot of {host}, crisp surface texture and lighting'
        : 'Vertical close-up smartphone shot of {host}, natural expression';
  } else {
    framing = subjectType === 'human'
      ? 'Vertical smartphone front-camera selfie of {host}, natural expression'
      : 'Vertical close portrait of {host} looking toward the camera';
  }
  return `${framing}. ${clean(beat.scene)}. ${clean(beat.detail)}. ${clean(beat.action)}${scene ? `\nSetting reference — ${clean(scene.name)}: ${clean(scene.description)}` : ''}`;
}

const NEGATIVE_STYLE_CLAUSE = /(?:字幕|配乐|baked-in\s+(?:text|subtitles)|自我介绍|旁白|解说)/i;

export function cleanSpokenLine(raw: string): string {
  return (raw || '')
    .replace(/\[[^\]]*\]|【[^】]*】|\([^)]*\)|（[^）]*）/g, ' ')
    .replace(/[@＠](?:场景|角色)[:：][^\s，。！？；、,.!?;@＠]*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanFilmingStyle(raw?: string): string {
  if (!raw?.trim()) return '';
  return raw
    .split(/(?<=[。！？!?.])\s*|\n+/)
    .map((part) => part.trim())
    .filter((part) => part && !NEGATIVE_STYLE_CLAUSE.test(part))
    .join(' ')
    .trim();
}

function estimateSpeechSec(line: string, language: ChannelLanguage): number {
  if (language === 'en') return (line.match(/[A-Za-z0-9']+/g)?.length ?? 0) / 2.4;
  return (line.match(/[\u4e00-\u9fffA-Za-z0-9]/g)?.length ?? 0) / 3.8;
}

export function shotPrompt(episode: Episode, index: number, role?: Character, language: ChannelLanguage = 'zh') {
  const beat = episode.beats[index];
  const { character } = episode.snapshot;
  const subjectType = (role ?? character).subject_type ?? 'human';
  const subjectWord = subjectType === 'human' ? '人物' : '主体';
  const scene = beat.scene.trim().replace(/[（(]([^（）()]+)[）)]/g, (original, name: string, offset: number, text: string) =>
    text.slice(0, offset).trimEnd().endsWith(name.trim()) ? '' : original);
  const style = cleanFilmingStyle(episode.filmingStyle);
  const line = cleanSpokenLine(beat.line);
  const speechSec = line ? estimateSpeechSec(line, language) : 0;
  const hasLongPause = Boolean(line && beat.seconds >= 6 && beat.seconds >= speechSec + 2.5);
  const onCameraHuman = beat.type !== 'pov' && subjectType === 'human';

  if (language === 'en') {
    const cameraMap: Record<typeof beat.type, string> = {
      selfie: 'Vertical smartphone front-camera selfie matching the reference subject.',
      pov: subjectType === 'animal'
        ? 'Vertical low-angle animal eye-level POV, protagonist out of frame.'
        : 'Vertical smartphone first-person POV, no visible face.',
      third_person: 'Vertical candid smartphone third-person shot following the reference subject.',
      closeup: 'Vertical close-up shot focusing on the reference subject.',
    };
    const transitionHint: Record<string, string> = {
      continue: 'Transition: Continue smoothly from the previous shot ending frame, keeping lighting and environment consistent.',
      pov_switch: 'Transition: Cut smoothly from the previous shot to this POV or close-up angle.',
      time_jump: 'Transition: Natural time or location jump cut into this shot.',
    };
    const transitionLine = index > 0 && beat.transition && transitionHint[beat.transition];
    const refLine = beat.sceneAssetId
      ? beat.type === 'pov'
        ? '@Image1 is the scene reference; preserve spatial layout, furnishings, materials, and lighting.'
        : '@Image1 is the character reference; strictly preserve facial features, hairstyle, and appearance. @Image2 is the scene reference; preserve spatial layout, furnishings, materials, and lighting.'
      : '';
    let speechLine: string;
    if (line) {
      if (onCameraHuman) {
        speechLine = hasLongPause
          ? `The person performs the action quietly with mouth closed first, then looks toward the camera and speaks clearly with natural synced lip movement, saying ONLY this exact English line: "${line}". Keep mouth closed with a natural quiet pause before and after speaking; do not add any self-introduction, background narration, or extra words.`
          : `The person speaks clearly with natural synced lip movement, saying ONLY this exact English line: "${line}". After finishing, keep mouth closed naturally; do not add any self-introduction, background narration, or extra words.`;
      } else if (hasLongPause) {
        speechLine = `The subject moves naturally with mouth closed throughout. A first-person voiceover speaks at the right moment in conversational English, saying ONLY: "${line}", leaving quiet ambient pauses before and after and adding no extra words.`;
      } else {
        speechLine = `The subject moves naturally with mouth closed throughout. A first-person voiceover speaks in conversational English, saying ONLY: "${line}", with no extra words.`;
      }
    } else {
      speechLine = 'Quiet shot with no spoken dialogue or narration; keep mouth closed throughout.';
    }
    const soundLine = beat.sound.trim()
      ? `Ambient sound: ${beat.sound.trim()}`
      : (line ? 'Clean natural voice and subtle room ambience.' : 'Natural ambient sound only.');
    return [
      refLine,
      `[Shot ${index + 1} · ${beat.seconds}s · 9:16 vertical]`,
      cameraMap[beat.type],
      transitionLine,
      style && `Visual style: ${style}`,
      scene && `Scene & lighting: ${scene}`,
      beat.detail.trim() && `Wardrobe & props: ${beat.detail.trim()}`,
      beat.action.trim() && `Action & expression: ${beat.action.trim()}`,
      speechLine,
      soundLine,
    ].filter(Boolean).join('\n');
  }

  const cameraMap: Record<typeof beat.type, string> = {
    selfie: `对镜自拍，${subjectWord}与参考图一致`,
    pov: subjectType === 'animal' ? '宠物第一视角低机位空镜，不出现主角' : '第一人称视角，不出现主角正脸',
    third_person: `第三人称跟拍，${subjectWord}与参考图一致`,
    closeup: `主体细节特写，${subjectWord}与参考图一致`,
  };
  const transitionHint: Record<string, string> = {
    continue: '衔接要求：承接上一段结尾画面与光线继续运动，保持场景连续。',
    pov_switch: '衔接要求：从上一段切换至当前视角/特写。',
    time_jump: '衔接要求：时间或场景自然跳切进入本段。',
  };
  const transitionLine = index > 0 && beat.transition && transitionHint[beat.transition];
  const refLine = beat.sceneAssetId
    ? beat.type === 'pov'
      ? '@Image1 为场景参考图，保持空间布局、陈设、材质与光线一致。'
      : '@Image1 为出镜人物参考，严格保持面部特征、发型与外貌一致；@Image2 为场景参考图，保持空间布局、陈设、材质与光线一致。'
    : '';
  let speechLine: string;
  if (line) {
    if (onCameraHuman) {
      speechLine = hasLongPause
        ? `画面中的人物先安静完成动作，保持闭嘴；在合适时机看向镜头自然张嘴清晰说话，口型与发音精准同步，只说这一句中文台词：“${line}”。说完立刻闭嘴保持自然表情留白，绝不添加任何自我介绍、背景说明或其他台词。`
        : `画面中的人物自然张嘴清晰说话，口型与发音精准同步，只说这一句中文台词：“${line}”。说完后保持自然表情停顿闭嘴，绝不添加任何自我介绍、背景说明或其他台词。`;
    } else if (hasLongPause) {
      speechLine = `画面主体自然完成动作，始终保持闭嘴。第一人称旁白在合适时机用自然口语中文只说这一句：“${line}”，其余时间保持安静留白，绝不添加其他台词。`;
    } else {
      speechLine = `画面主体自然完成动作，始终保持闭嘴。第一人称旁白用自然口语中文只说这一句：“${line}”，绝不添加其他台词。`;
    }
  } else {
    speechLine = '全程保持安静，人物闭嘴，无任何说话声或旁白。';
  }
  const soundLine = beat.sound.trim()
    ? `环境音：${beat.sound.trim()}`
    : (line ? '声音为干净自然的人声与现场室内底噪。' : '仅保留自然现场环境音。');
  return [
    refLine,
    `【本段镜头】${beat.seconds} 秒，9:16 竖屏。${cameraMap[beat.type]}。`,
    transitionLine,
    style && `画面质感：${style}`,
    scene && `场景与光线：${scene}`,
    beat.detail.trim() && `服装与道具：${beat.detail.trim()}`,
    beat.action.trim() && `动作、视线与表情：${beat.action.trim()}`,
    speechLine,
    soundLine,
  ].filter(Boolean).join('\n');
}

export function renderStoryboard(
  episode: Episode,
  owner: string,
  language: ChannelLanguage = 'zh',
  packaging?: PackagingConfig,
  latestRole?: Character,
) {
  const { scene } = episode.snapshot;
  const character = latestRole ? { ...episode.snapshot.character, ...latestRole } : episode.snapshot.character;
  const subjectType: SubjectType = character.subject_type ?? 'human';
  const role = { name: character.name, look: character.look, subject_type: subjectType };
  const prefix = `/files/_characters/${owner}/${character.id}/`;
  const portrait = character.portrait;
  const ref = portrait?.startsWith(prefix) && /^portrait\.png(?:\?v=\d+)?$/.test(portrait.slice(prefix.length))
    ? `output/_characters/${owner}/${character.id}/portrait.png` : undefined;
  const clean = (value: string) => value.replace(/[{}]/g, '');
  const style = episode.filmingStyle ? `${clean(episode.filmingStyle)} ` : '';
  const voiceRefMatch = character.voice_mode === 'clone' && character.voice_ref?.startsWith(`/files/_assets/${owner}/voices/`)
    ? /^([a-f0-9]{32})\/ref\.wav(?:\?v=\d+)?$/.exec(character.voice_ref.slice(`/files/_assets/${owner}/voices/`.length))
    : null;
  const defaults = voiceRefMatch
    ? {
        voice: character.voice_name || character.voice,
        voice_ref: `output/_assets/${owner}/voices/${voiceRefMatch[1]}/ref.wav`,
        voice_ref_text: character.voice_ref_text ?? '',
        language,
      }
    : { voice: character.voice, language };
  return {
    title: episode.topic || '角色 Vlog',
    defaults,
    ...(packaging && { packaging }),
    characters: { host: { ...role, ref } },
    shots: episode.beats.map((beat, i) => {
      const transition = i === 0 ? 'cut' : (beat.transition ?? 'cut');
      const contPrefix = i > 0 && transition === 'continue'
        ? 'Continue seamlessly from the previous shot ending frame, preserving lighting and environment. '
        : '';
      return {
        id: i + 1,
        ...(beat.sceneAssetId && { scene_asset_id: beat.sceneAssetId }),
        ...(episode.assetNumbers && { asset_number: episode.assetNumbers[i] }),
        duration: beat.seconds,
        transition,
        characters: beat.type === 'pov' ? [] : ['host'],
        image: beatShotPrompt(beat, subjectType, scene),
        motion: `${contPrefix}${style || 'Subtle handheld smartphone movement. '}${clean(beat.action)}. Ambient sound: ${clean(beat.sound)}${beat.continuity ? `. Continuity: ${clean(beat.continuity)}` : ''}`,
        line: cleanSpokenLine(beat.line),
        emotion: character.emotion,
      };
    }),
  };
}

export function buildVariantTranslatePrompt(targetLanguage: ChannelLanguage): string {
  const targetDesc = targetLanguage === 'en'
    ? 'natural, conversational American English tailored for TikTok and Instagram Reels'
    : '自然口语化的简体中文，适合抖音竖屏短视频节奏';
  return `你是短视频本地化改编编辑。请把提供的一期 Vlog 标题、逐段台词/内心独白以及发布文案翻译润色为 ${targetDesc}。
必须严格保持 lines 数组长度与输入 beats 数量完全一致；原段台词为空字符串 "" 的位置必须保留为空字符串 ""；非空台词需简短上口，能贴合对应片段 seconds 时长自然念完。
只输出 JSON 对象：{"topic":"改编后标题","lines":["第1段台词或空串",...],"publishMeta":{"caption":"发布文案","hashtags":["标签1","标签2"]}}。`;
}

export function demoTranslateVariant(episode: Episode, targetLanguage: ChannelLanguage): {
  topic: string;
  lines: string[];
  publishMeta: PublishMeta;
} {
  const en = targetLanguage === 'en';
  const lines = episode.beats.map((beat, i) => {
    if (!beat.line.trim()) return '';
    return en
      ? `Beat ${i + 1}: checking in on today's little moment.`
      : `第 ${i + 1} 段：继续记录今天的小日常。`;
  });
  return {
    topic: en ? `${episode.topic} (EN)` : `${episode.topic}（中文版）`,
    lines,
    publishMeta: {
      caption: en ? (episode.publishMeta?.caption || 'Daily vlog moment.') : (episode.publishMeta?.caption || '今日日常片段分享。'),
      hashtags: en ? ['dailyvlog', 'reels', 'tiktok'] : ['日常Vlog', '抖音日常', '治愈系'],
    },
  };
}

export function analyzeTrendsSystemPrompt(language: ChannelLanguage, preferredSubject: SubjectType | 'any'): string {
  const subjectNote = preferredSubject === 'any'
    ? '3 个提案必须覆盖差异化方向，且至少包含 1 个非人主体（例如动物宠物 animal 或拟人小物 object）。'
    : `所有 3 个提案的 subjectType 必须严格为 "${preferredSubject}"。`;
  const langNote = language === 'en'
    ? '频道内容语言为英文（language="en"）：firstEpisode 的 title、story、caption 用自然地道英文撰写，hashtags 用英文标签。'
    : '频道内容语言为中文（language="zh"）：firstEpisode 的 title、story、caption 用自然口语中文撰写，hashtags 用中文标签。';
  return `你是短视频内容孵化策划师，熟悉微信视频号、抖音、小红书、快手、B站、TikTok、YouTube Shorts 与 Instagram Reels 生态。
根据用户提供的近期热点关键词、平台特性与目标语言，策划 3 个可执行、适合 AI 连续生成的 Vlog 视频号孵化提案。
重点评估 AI 一致性可行性：单主体、日常高频场景、强情绪或治愈/猎奇反差钩子优先。
${subjectNote}${langNote}
角色的外貌描述 look 请使用简洁准确的英文（方便出图模型使用）；其余面向运营与观众的说明可使用中文或目标语言。
voice 字段可选用 Vivian、Serena、Uncle_Fu、Eric、Dylan 或留空字符串 ""。
只输出 JSON 对象 {"proposals":[...]}，proposals 必须正好有 3 项，每项包含：
channelTitle, niche, trendSummary, hookFormula, platforms, language, cadenceDays(1-14整数), subjectType("human"|"animal"|"object"),
character:{name, look, background, voice, emotion, initialSettings:[2-4条设定]},
scene:{name, description},
firstEpisode:{title, story, caption, hashtags:[3-5个标签]}`;
}

export function parseChannelProposals(input: unknown, platforms: TargetPlatform[], language: ChannelLanguage,
  preferredSubject: SubjectType | 'any'): ChannelProposal[] {
  if (!Array.isArray(input) || input.length !== 3) throw new Error('Expected three proposals');
  return input.map((raw) => {
    const item = record(raw);
    const char = record(item.character);
    const scene = record(item.scene);
    const ep = record(item.firstEpisode);
    const st = subjectTypeOf(item.subjectType, preferredSubject === 'any' ? 'human' : preferredSubject);
    if (preferredSubject !== 'any' && st !== preferredSubject) throw new Error('Subject type mismatch');
    const cadence = typeof item.cadenceDays === 'number' && Number.isSafeInteger(item.cadenceDays)
      ? Math.min(14, Math.max(1, item.cadenceDays)) : 2;
    const rawSettings = Array.isArray(char.initialSettings) ? char.initialSettings : [];
    const initialSettings = rawSettings
      .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      .map((s) => s.trim().slice(0, 300)).slice(0, 5);
    const rawTags = Array.isArray(ep.hashtags) ? ep.hashtags : [];
    const hashtags = rawTags
      .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
      .map((t) => t.trim().replace(/^#/, '').slice(0, 40)).slice(0, 8);
    return {
      channelTitle: text(item.channelTitle, 80, true),
      niche: text(item.niche, 120, true),
      trendSummary: text(item.trendSummary ?? '', 500),
      hookFormula: text(item.hookFormula ?? '', 300),
      platforms,
      language,
      cadenceDays: cadence,
      subjectType: st,
      character: {
        name: text(char.name, 80, true),
        look: text(char.look, 2000, true),
        background: text(char.background ?? '', 1000),
        voice: text(char.voice ?? '', 80),
        emotion: text(char.emotion ?? '', 300),
        initialSettings,
      },
      scene: {
        name: text(scene.name ?? '', 80),
        description: text(scene.description ?? '', 2000),
      },
      firstEpisode: {
        title: text(ep.title, 80, true),
        story: text(ep.story, 600, true),
        caption: text(ep.caption ?? '', 500),
        hashtags,
      },
    };
  });
}

export function demoChannelProposals(trendInput: string, platforms: TargetPlatform[], language: ChannelLanguage,
  preferredSubject: SubjectType | 'any'): ChannelProposal[] {
  const en = language === 'en';
  const focus = trendInput.trim() || (en ? 'cozy everyday comfort & pet POV' : '近期高留存治愈日常与宠物视角');
  const pool: ChannelProposal[] = [
    {
      channelTitle: en ? 'Milo the Orange Supervisor' : '橘座监工日记',
      niche: en ? 'Pet POV & Cozy Daily Life' : '萌宠第一视角治愈日常',
      trendSummary: `结合「${focus}」，宠物低视角 + 拟人化吐槽在抖音/TikTok/IG 前 3 秒停留率极高，且毛色锚点稳定，适合批量周更。`,
      hookFormula: en ? 'Close-up pet stare + deadpan inner monologue in 2s' : '前 2 秒宠物大头盯镜头 + 反差内心吐槽',
      platforms, language, cadenceDays: 2, subjectType: 'animal',
      character: {
        name: en ? 'Milo' : '橘座',
        look: 'Chubby ginger tabby cat with white chest bib, amber eyes, wearing a small forest-green woven collar with a brass bell',
        background: en ? 'A spoiled 3-year-old orange tabby who thinks he owns the apartment.' : '3 岁半的胖橘猫，自认为才是这间公寓的真正房东，每天负责监督人类作息。',
        voice: 'Dylan', emotion: en ? 'deadpan, mildly judgmental' : '慵懒带点嫌弃但温柔',
        initialSettings: en
          ? ['Lives in a sunlit apartment with a balcony', 'Wears a forest-green collar with a tiny brass bell', 'Strictly inspects breakfast every morning']
          : ['住在带阳光阳台的公寓里', '脖子上戴着绿色编织项圈和小铜铃', '每天早上准时蹲在空碗旁监督开饭'],
      },
      scene: {
        name: en ? 'Sunlit Apartment Balcony' : '清晨阳光阳台',
        description: 'Warm sunlit apartment living room and balcony window with wooden floor, potted monstera plant, soft morning shadows',
      },
      firstEpisode: {
        title: en ? 'Breakfast Was 3 Minutes Late' : '今天早饭晚了三分钟',
        story: en
          ? 'I woke up in a warm sunbeam on the rug, marched to the kitchen, and found my bowl completely empty. After staring silently until my human noticed, I finally got breakfast and claimed the balcony cushion.'
          : '清晨在客厅地毯的阳光里醒来，晃去厨房发现猫碗空空如也。我端坐在碗边沉默盯了两脚兽三分钟，成功催出早饭后，心满意足跳上阳台窗台开始监工。',
        caption: en ? 'Three minutes late is basically a crisis.' : '迟到三分钟也是严重失职，今天也勉强原谅两脚兽。',
        hashtags: en ? ['catvlog', 'orangecat', 'petpov'] : ['萌宠日常', '橘猫日记', '猫主子视角'],
      },
    },
    {
      channelTitle: en ? 'Desk Mug Confessions' : '工位小蓝杯观察室',
      niche: en ? 'Cozy Desk Companion & Micro-Story' : '拟人桌面小物治愈吐槽',
      trendSummary: `围绕「${focus}」，拟人化桌面静物结合轻解压音画，避开人脸漂移痛点，极易复制到多平台连载。`,
      hookFormula: en ? 'Macro steam shot + relatable workday opening line' : '热气微距特写 + 打工人共鸣一句话开场',
      platforms, language, cadenceDays: 3, subjectType: 'object',
      character: {
        name: en ? 'Cobalt Mug' : '小蓝杯',
        look: 'Handmade matte cobalt-blue ceramic coffee mug with subtle speckled glaze and a tiny smiling crescent line near the rim',
        background: en ? 'A quiet desk ceramic mug observing daily work rituals.' : '一只摆在靠窗工位上的手工哑光蓝陶瓷杯，每天安静围观主人的工作与摸鱼日常。',
        voice: 'Serena', emotion: en ? 'calm, warm, witty' : '松弛温和带点幽默',
        initialSettings: en
          ? ['Sits on a walnut coaster beside a mechanical keyboard', 'Loves morning pour-over coffee']
          : ['固定待在胡桃木杯垫和机械键盘旁边', '每天最期待早上的第一杯手冲咖啡'],
      },
      scene: {
        name: en ? 'Corner Work Desk' : '靠窗木质书桌',
        description: 'Minimalist walnut work desk by slatted window blinds, soft natural daylight, warm desk lamp, ceramic coaster',
      },
      firstEpisode: {
        title: en ? 'Surviving Monday With One Refill' : '周一上午全靠这口热美式续命',
        story: en
          ? 'Morning light hit my coaster while the desk was still quiet. Soon the pour-over steamed me up, keyboards clacked all morning, and by dusk I finally earned a rest under the warm lamp.'
          : '清晨阳光照在杯垫上时桌面还很安静。很快热美式倒满杯身，键盘哒哒响了一上午，傍晚暖黄台灯亮起，我也陪着主人顺利收工。',
        caption: en ? 'Quietly holding the morning together.' : '工位上最沉默但最稳的搭子。',
        hashtags: en ? ['desksetup', 'cozyvlog', 'coffee'] : ['工位日常', '治愈系', '咖啡Vlog'],
      },
    },
    {
      channelTitle: en ? 'Slow Mornings With Lin' : '阿林的慢半拍生活',
      niche: en ? 'Slow Living & City Walk Vlog' : '独居松弛感与城市漫步',
      trendSummary: `结合「${focus}」，第一人称真实手持节奏 + 固定生活场景具有极强陪伴感，适合长周期连载沉淀粉丝记忆。`,
      hookFormula: en ? 'Natural window light selfie + candid morning thought' : '清晨自然光自拍问候 + 真实生活小烦恼',
      platforms, language, cadenceDays: 3, subjectType: 'human',
      character: {
        name: en ? 'Lin' : '阿林',
        look: '26-year-old East Asian young woman, shoulder-length dark brown hair, wearing an oversized oatmeal knit cardigan, minimal natural makeup',
        background: en ? 'A freelance illustrator living in a sunny old apartment.' : '26 岁自由插画师，住在带老树窗景的公寓里，喜欢用零碎日常找回生活节奏。',
        voice: 'Vivian', emotion: en ? 'relaxed, sincere' : '轻柔松弛、像朋友聊天',
        initialSettings: en
          ? ['Works as a freelance illustrator', 'Likes morning walks for iced americano']
          : ['自由插画师，常在家里窗边工作', '习惯出门散步买一杯冰美式'],
      },
      scene: {
        name: en ? 'Sunny Old Apartment' : '老街窗景公寓',
        description: 'Cozy minimalist apartment room with linen curtains, wooden table, warm morning sunlight filtering through window',
      },
      firstEpisode: {
        title: en ? 'Ten-Minute Reset Walk' : '出门走十分钟把心情调回来',
        story: en
          ? 'I woke up groggy at my window desk, grabbed my canvas tote and keys, and went for a ten-minute walk in the morning breeze. One iced coffee later, the day finally felt light again.'
          : '一早坐在窗边有点提不起劲，干脆拎上帆布包和钥匙下楼走了十分钟。吹了会儿早风、买了杯冰美式回来，整个人的状态一下松弛下来。',
        caption: en ? 'A tiny ten-minute reset makes all the difference.' : '状态不对的时候，下楼走十分钟真的很有用。',
        hashtags: en ? ['dailyvlog', 'slowliving', 'morningwalk'] : ['日常Vlog', '松弛感生活', '独居日常'],
      },
    },
  ];
  if (preferredSubject === 'any') return pool;
  const picked = pool.find((item) => item.subjectType === preferredSubject)!;
  return [
    picked,
    {
      ...picked,
      channelTitle: en ? `${picked.channelTitle} · Night Edition` : `${picked.channelTitle} · 夜晚版`,
      niche: en ? `${picked.niche} (Night)` : `${picked.niche} · 睡前治愈分支`,
      cadenceDays: Math.min(7, picked.cadenceDays + 1),
      firstEpisode: {
        ...picked.firstEpisode,
        title: en ? `Late Night Calm · ${picked.firstEpisode.title}` : `夜深了 · ${picked.firstEpisode.title}`,
      },
    },
    {
      ...picked,
      channelTitle: en ? `${picked.channelTitle} · Weekend` : `${picked.channelTitle} · 周末特辑`,
      niche: en ? `${picked.niche} (Weekend)` : `${picked.niche} · 周末外拍分支`,
      cadenceDays: Math.min(7, picked.cadenceDays + 2),
      firstEpisode: {
        ...picked.firstEpisode,
        title: en ? `Weekend Vibe · ${picked.firstEpisode.title}` : `周末慢节奏 · ${picked.firstEpisode.title}`,
      },
    },
  ];
}
