import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export interface Diary {
  version: number;
  entries: MemoryEntry[];
}

export type MemoryEntry = { id: string; text: string } & (
  { kind: 'setting' } | { kind: 'event'; at: string }
);

const LEGACY_FIELDS = [['city', '居住城市'], ['pet', '宠物'], ['wardrobe', '衣橱清单'], ['current', '当前状态']] as const;
type LegacyDiary = { version: number; events: Array<{ episodeId: string; at: string; text: string }> }
  & Partial<Record<typeof LEGACY_FIELDS[number][0], string>>;

function normalizeDiary(data: Diary | LegacyDiary = { version: 0, entries: [] }): Diary {
  if ('entries' in data) return data;
  const entries: MemoryEntry[] = data.events.map(({ episodeId, at, text }) => ({ id: episodeId, kind: 'event', at, text }));
  for (const [field, label] of LEGACY_FIELDS) {
    if (data[field]?.trim()) entries.push({ id: `legacy-${field}`, kind: 'setting', text: `${label}：${data[field]}` });
  }
  return { version: data.version, entries };
}

export type SubjectType = 'human' | 'animal' | 'object';
export type TargetPlatform =
  | 'channels_video'
  | 'douyin'
  | 'xiaohongshu'
  | 'kuaishou'
  | 'bilibili'
  | 'tiktok'
  | 'youtube_shorts'
  | 'instagram';
export type ChannelLanguage = 'zh' | 'en';
export type ChannelStatus = 'incubating' | 'active' | 'paused';
export type SafeZonePreset = 'universal' | 'douyin' | 'tiktok' | 'instagram';
export type SubtitleStylePreset = 'pill' | 'clean' | 'bold_outline';
export type BgmPreset = 'none' | 'warm_lofi' | 'light_acoustic' | 'upbeat_pop' | 'ambient_piano';
export type SegmentMode = 'auto' | 'single' | 'standard';
export type BeatTransition = 'cut' | 'continue' | 'pov_switch' | 'time_jump';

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

export interface Character {
  id: string;
  name: string;
  look: string;
  background?: string;
  voice: string;
  emotion: string;
  voice_id?: string;
  voice_name?: string;
  voice_mode?: 'builtin' | 'clone';
  voice_ref?: string | null;
  voice_ref_text?: string;
  subject_type?: SubjectType;
  portrait: string | null;
  portraits?: Record<string, string | null>;
  sample?: string | null;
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

export interface SceneReference { id: string; name: string; description: string }

export interface StoryCandidate { title: string; story: string; scene?: SceneReference }
export interface StoryBatch { id: string; stories: StoryCandidate[] }
export interface ManualStory { id: string; title: string; story: string }

const DEFAULT_FILMING_STYLE = '像本人用手机随手记录生活。保留现场光线和自然肤质；手持时允许轻微晃动，说话时可以自然停顿、移开视线。';

export function defaultFilmingStyle(subjectType: SubjectType = 'human', language: ChannelLanguage = 'zh'): string {
  if (language === 'en') {
    if (subjectType === 'animal') {
      return 'Candid smartphone vertical video capturing natural pet moments in soft ambient light, eye-level or low-angle framing, rich fur texture, and subtle handheld drift.';
    }
    if (subjectType === 'object') {
      return 'Natural lifestyle macro smartphone footage with crisp surface textures, warm ambient lighting, and gentle handheld motion.';
    }
    return 'Candid handheld smartphone vlog style with natural ambient lighting, authentic skin texture, slight camera drift, and natural pauses while speaking.';
  }
  if (subjectType === 'animal') {
    return '手机近景跟拍真实宠物日常。保留自然光线和毛发质感，多用低机位或平视视角捕捉小动作与眼神，允许轻微手持晃动。';
  }
  if (subjectType === 'object') {
    return '真实生活场景下的微距与桌面视角拍摄。突出材质光泽与拟人神态，采用自然窗光和轻微手持晃动。';
  }
  return DEFAULT_FILMING_STYLE;
}

export interface EpisodeVariant {
  language: ChannelLanguage;
  topic: string;
  lines: string[];
  voice?: string;
  publishMeta?: PublishMeta;
  packaging: PackagingConfig;
  export?: RenderTask;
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
  createdAt: string;
  revision: number;
  beats: Beat[];
  assetNumbers?: number[];
  lastAssetNumber?: number;
  event: string;
  source: 'model' | 'demo';
  snapshot: { character: Character; diary: Diary; scene?: SceneReference };
  render?: { shots: Record<number, RenderTask>; export?: RenderTask };
}

export interface RenderTask {
  requestId: string;
  jobId?: string;
  redo?: boolean;
  rejected?: boolean;
  memorySettled?: boolean;
  succeeded?: boolean;
  settledAt?: string;
}

export interface VlogProject {
  id: string;
  type: 'vlog';
  title: string;
  characterId: string;
  characterName: string;
  channel?: ChannelProfile;
  episodes: Episode[];
  storyBatch?: StoryBatch;
  manualStory?: ManualStory;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const ROLE_ID = /^[0-9a-f]{32}$/;

/** Single Server process; synchronous read/check/replace keeps concurrent edits consistent. */
@Injectable()
export class VlogStore {
  private readonly root: string;

  constructor(config: ConfigService) {
    this.root = config.get<string>('VLOG_DATA_DIR') || join(config.get<string>('RUN_DATA_DIR') || 'data/runs', 'vlog');
  }

  list(scope: string) {
    return this.projects(scope).map(({ episodes, storyBatch: _, manualStory: __, ...project }) => {
      return { ...project, episodeCount: episodes.length, episodeIds: episodes.map(e => e.id),
        shotCount: episodes.reduce((sum, e) => sum + e.beats.length, 0) };
    });
  }

  listProjects(scope: string): VlogProject[] {
    return this.projects(scope);
  }

  private projects(scope: string) {
    return entries(join(this.root, scope, 'projects'))
      .filter((name) => name.endsWith('.json') && UUID.test(name.slice(0, -5)))
      .map((name) => this.project(scope, name.slice(0, -5)));
  }

  removeEmptyProject(scope: string, id: string) {
    if (this.project(scope, id).episodes.length) throw new ConflictException('故事列表已变更，请刷新后重试');
    rmSync(this.projectPath(scope, id));
    return { deleted: true };
  }

  pendingMemory(scope?: string, characterId?: string) {
    const scopes = scope ? [scope] : entries(this.root).filter((name) => /^(local|[0-9a-f]{64})$/.test(name));
    return scopes.flatMap((owner) => this.projects(owner).flatMap((project) => {
      if (characterId && project.characterId !== characterId) return [];
      return project.episodes.flatMap((episode) => {
        const task = episode.render?.export;
        return task?.jobId && !task.memorySettled ? [{ owner, project: project.id, episode: episode.id, task }] : [];
      });
    }));
  }

  create(scope: string, title: string, role: Character, channel?: ChannelProfile) {
    const project: VlogProject = {
      id: randomUUID(), type: 'vlog', title, characterId: role.id, characterName: role.name,
      ...(channel && { channel }), episodes: [],
    };
    this.save(scope, project);
    return project;
  }

  updateChannel(scope: string, id: string, channel: ChannelProfile) {
    const project = this.project(scope, id);
    project.channel = channel;
    this.save(scope, project);
    return project;
  }

  project(scope: string, id: string): VlogProject {
    const project = read<VlogProject>(this.projectPath(scope, id));
    if (!project) throw new NotFoundException('找不到 Vlog 项目');
    for (const episode of project.episodes) {
      episode.snapshot.diary = normalizeDiary(episode.snapshot.diary);
      episode.filmingStyle ??= DEFAULT_FILMING_STYLE;
    }
    return project;
  }

  saveStories(scope: string, id: string, stories: StoryCandidate[]): StoryBatch {
    const project = this.project(scope, id);
    const batch = { id: randomUUID(), stories };
    project.storyBatch = batch;
    this.save(scope, project);
    return batch;
  }

  deleteStory(scope: string, id: string, batchId: string, storyIndex: number): StoryBatch | null {
    const project = this.project(scope, id);
    if (project.storyBatch?.id !== batchId) throw new ConflictException('候选故事已更新或已使用，请刷新后再试');
    if (!project.storyBatch.stories[storyIndex]) throw new NotFoundException('找不到该候选故事');
    const stories = project.storyBatch.stories.filter((_, i) => i !== storyIndex);
    // Invalidate stale selections because their indices may now point at another story.
    if (stories.length) project.storyBatch = { id: randomUUID(), stories };
    else delete project.storyBatch;
    this.save(scope, project);
    return project.storyBatch ?? null;
  }

  saveManualStory(scope: string, id: string, previousId: string | undefined, fields: Pick<ManualStory, 'title' | 'story'>) {
    const project = this.project(scope, id);
    this.checkManualStory(project, previousId);
    project.manualStory = { ...fields, id: randomUUID() };
    this.save(scope, project);
    return project.manualStory;
  }

  deleteManualStory(scope: string, id: string, draftId: string) {
    const project = this.project(scope, id);
    this.checkManualStory(project, draftId);
    delete project.manualStory;
    this.save(scope, project);
    return { deleted: true };
  }

  checkManualStory(project: VlogProject, draftId: string | undefined) {
    if (project.manualStory?.id !== draftId) throw new ConflictException('手写故事已更新或已使用，请刷新后再试');
  }

  addEpisode(scope: string, id: string, draft: Omit<Episode, 'id' | 'createdAt' | 'revision'>,
    storyBatchId?: string, manualStoryId?: string) {
    const project = this.project(scope, id);
    if (storyBatchId !== undefined) {
      if (project.storyBatch?.id !== storyBatchId) throw new ConflictException('候选故事已更新或已使用，请刷新后再试');
      delete project.storyBatch;
    }
    if (manualStoryId !== undefined) {
      this.checkManualStory(project, manualStoryId);
      delete project.manualStory;
    }
    const episode: Episode = {
      filmingStyle: defaultFilmingStyle(draft.snapshot.character.subject_type, project.channel?.language),
      ...draft, id: randomUUID(), createdAt: new Date().toISOString(), revision: 0,
    };
    project.episodes.unshift(episode);
    this.save(scope, project);
    return episode;
  }

  editEpisode(scope: string, id: string, episodeId: string, revision: number, beats: Beat[], event: string) {
    const project = this.project(scope, id);
    const episode = this.episode(project, episodeId);
    if (this.diary(scope, project.characterId).entries.some((entry) => entry.kind === 'event' && entry.id === episodeId)) {
      throw new ConflictException('本期已记入日记，节拍已锁定');
    }
    if (revision !== episode.revision) throw new ConflictException('节拍已变更，请刷新后再编辑');
    if (episode.render && (!isDeepStrictEqual(beats, episode.beats) || event !== episode.event)) {
      throw new ConflictException('开始生成后锁定节拍和本期记忆');
    }
    Object.assign(episode, { revision: revision + 1, beats, event });
    this.save(scope, project);
    return episode;
  }

  deleteEpisode(scope: string, id: string, episodeId: string, revision: number) {
    const project = this.project(scope, id);
    const episode = this.episode(project, episodeId);
    if (revision !== episode.revision) throw new ConflictException('节拍已变更，请刷新后再删除');
    project.episodes = project.episodes.filter((item) => item.id !== episodeId);
    this.save(scope, project);
    return { deleted: true };
  }

  renderEpisode(scope: string, id: string, episodeId: string) { return this.episode(this.project(scope, id), episodeId); }

  saveRetake(scope: string, id: string, episodeId: string, number: number, beat: Beat) {
    const project = this.project(scope, id);
    const episode = this.episode(project, episodeId);
    episode.beats[number - 1] = beat;
    episode.revision++;
    delete episode.render!.shots[number];
    delete episode.render!.export;
    this.save(scope, project);
    return episode;
  }

  saveStructure(scope: string, id: string, next: Episode) {
    const project = this.project(scope, id);
    Object.assign(this.episode(project, next.id), next);
    this.save(scope, project);
    return next;
  }

  updateRender(scope: string, id: string, episodeId: string, render: NonNullable<Episode['render']>) {
    const project = this.project(scope, id);
    const episode = this.episode(project, episodeId);
    episode.render = render;
    this.save(scope, project);
    return episode;
  }

  updateEpisodePackaging(scope: string, id: string, episodeId: string, packaging: PackagingConfig) {
    const project = this.project(scope, id);
    const episode = this.episode(project, episodeId);
    episode.packaging = packaging;
    this.save(scope, project);
    return episode;
  }

  saveVariant(scope: string, id: string, episodeId: string, variant: EpisodeVariant) {
    const project = this.project(scope, id);
    const episode = this.episode(project, episodeId);
    episode.variants = { ...episode.variants, [variant.language]: variant };
    this.save(scope, project);
    return variant;
  }

  updateVariantExport(scope: string, id: string, episodeId: string, language: ChannelLanguage, task: RenderTask) {
    const project = this.project(scope, id);
    const episode = this.episode(project, episodeId);
    const existing = episode.variants?.[language];
    if (!existing) throw new NotFoundException('找不到该语言派生版本');
    existing.export = task;
    existing.updatedAt = new Date().toISOString();
    this.save(scope, project);
    return existing;
  }

  syncCharacterPortrait(scope: string, id: string, episodeId: string, character: Character) {
    const project = this.project(scope, id);
    const episode = project.episodes.find((item) => item.id === episodeId);
    if (!episode || episode.render) return episode;
    episode.snapshot.character.portrait = character.portrait;
    if (character.portraits !== undefined) episode.snapshot.character.portraits = character.portraits;
    this.save(scope, project);
    return episode;
  }

  diary(scope: string, characterId: string): Diary {
    return normalizeDiary(read<Diary | LegacyDiary>(this.diaryPath(scope, characterId)));
  }

  updateDiary(scope: string, characterId: string, version: number, corrections: Array<{ id: string; text: string }>) {
    const diary = this.diary(scope, characterId);
    this.checkVersion(diary, version);
    const changes = new Map(corrections.map(({ id, text }) => [id, text]));
    if (corrections.some(({ id }) => !diary.entries.some((entry) => entry.id === id))) throw new NotFoundException('找不到这条角色记忆');
    const entries = diary.entries.map((entry) => ({ ...entry, text: changes.get(entry.id) ?? entry.text }));
    return this.saveDiary(scope, characterId, { version: version + 1, entries });
  }

  seedDiarySettings(scope: string, characterId: string, settings: string[]) {
    const clean = [...new Set(settings.map((item) => item.trim()).filter(Boolean))];
    const diary = this.diary(scope, characterId);
    if (!clean.length) return diary;
    const existing = new Set(diary.entries.map((entry) => entry.text));
    const added: MemoryEntry[] = clean
      .filter((item) => !existing.has(item))
      .map((item) => ({ id: randomUUID(), kind: 'setting' as const, text: item }));
    if (!added.length) return diary;
    return this.saveDiary(scope, characterId, { version: diary.version + 1, entries: [...diary.entries, ...added] });
  }

  settleMemory(scope: string, id: string, episodeId: string, requestId: string, succeeded: boolean) {
    const project = this.project(scope, id);
    const episode = project.episodes.find((item) => item.id === episodeId);
    if (!episode) return;
    const task = episode.render?.export;
    if (!task || task.requestId !== requestId || task.memorySettled) return;
    if (succeeded && episode.event) {
      const diary = this.diary(scope, project.characterId);
      if (!diary.entries.some((entry) => entry.kind === 'event' && entry.id === episodeId)) {
        diary.entries.unshift({ id: episodeId, kind: 'event', at: new Date().toISOString(), text: episode.event });
        diary.version++;
        this.saveDiary(scope, project.characterId, diary);
      }
    }
    // A restart between writes is safe: the diary entry is deduplicated by episode.
    task.memorySettled = true;
    task.succeeded = succeeded;
    task.settledAt = new Date().toISOString();
    this.save(scope, project);
  }

  private checkVersion(diary: Diary, version: number) {
    if (version !== diary.version) throw new ConflictException('角色日记已更新，请刷新并复核后再提交');
  }

  private episode(project: VlogProject, id: string) {
    const episode = project.episodes.find((item) => item.id === id);
    if (!episode) throw new NotFoundException('找不到本期草稿');
    return episode;
  }

  private projectPath(scope: string, id: string) {
    if (!UUID.test(id)) throw new NotFoundException();
    return join(this.root, scope, 'projects', `${id}.json`);
  }

  private diaryPath(scope: string, id: string) {
    if (!ROLE_ID.test(id)) throw new NotFoundException();
    return join(this.root, scope, 'characters', id, 'character_diary.json');
  }

  private save(scope: string, project: VlogProject) { write(this.projectPath(scope, project.id), project); }

  private saveDiary(scope: string, id: string, diary: Diary) {
    write(this.diaryPath(scope, id), diary);
    return diary;
  }
}

function entries(dir: string) {
  try { return readdirSync(dir); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}

function read<T>(file: string): T | undefined {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

function write(file: string, data: unknown) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' });
    renameSync(temporary, file);
  } finally { rmSync(temporary, { force: true }); }
}
