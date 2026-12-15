import { MANAGED, sessionResponse } from "./session";
import { AGENT_BASE } from "./agent-api";

export type Status = "ok" | "warn" | "fail";
export interface Check { name: string; status: Status; detail: string }

export type JobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";
export interface Job {
  id: string; kind: string; title: string; argv: string[]; command: string;
  project: string | null; status: JobStatus;
  created: number; started: number | null; finished: number | null;
  returncode: number | null; progress: [number, number] | null; stage: string | null;
  line_count: number; lines?: string[];
  prompts?: { stage: string; model?: string; text: string }[];
}

export interface StoryboardItem {
  file: string; title: string; error: string | null; shots: number; characters: number; updated: number;
  done: { images: number; audio: number; lines: number; clips: number; preview: boolean };
  cover: string | null;
}

export type SubjectType = 'human' | 'animal' | 'object';
export const SUBJECT_TYPES: Array<{ value: SubjectType; label: string }> = [
  { value: 'human', label: '人物' },
  { value: 'animal', label: '动物 / 宠物' },
  { value: 'object', label: '拟人 / 物件 IP' },
];
export const SUBJECT_LABELS: Record<SubjectType, string> = {
  human: '人物',
  animal: '动物',
  object: 'IP / 物件',
};

export interface Character { name?: string; look: string; ref?: string; library_id?: string; subject_type?: SubjectType }
export const PORTRAIT_VIEWS = [
  ['half', '正面半身'], ['slight-left', '向左微转'], ['three-quarter-left', '左四分之三侧脸'],
  ['three-quarter-right', '右四分之三侧脸'], ['side', '左 90° 侧脸'], ['profile-right', '右 90° 侧脸'],
  ['full', '正面全身'], ['full-side-left', '左侧全身'], ['full-side-right', '右侧全身'], ['full-back', '背面全身'],
] as const;
const ANIMAL_PORTRAIT_LABELS: Record<string, string> = {
  half: '正面肖像', 'slight-left': '向左微转', 'three-quarter-left': '左四分之三', 'three-quarter-right': '右四分之三',
  side: '左 90° 侧面', 'profile-right': '右 90° 侧面', full: '正面全身', 'full-side-left': '左侧全身', 'full-side-right': '右侧全身', 'full-back': '背面全身',
};
const OBJECT_PORTRAIT_LABELS: Record<string, string> = {
  half: '正面主视图', 'slight-left': '向左微转', 'three-quarter-left': '左四分之三', 'three-quarter-right': '右四分之三',
  side: '左侧视图', 'profile-right': '右侧视图', full: '完整全貌', 'full-side-left': '左侧全貌', 'full-side-right': '右侧全貌', 'full-back': '背面全貌',
};
export function portraitViewsFor(subjectType: SubjectType = 'human'): Array<readonly [typeof PORTRAIT_VIEWS[number][0], string]> {
  if (subjectType === 'animal') return PORTRAIT_VIEWS.map(([view, label]) => [view, ANIMAL_PORTRAIT_LABELS[view] ?? label]);
  if (subjectType === 'object') return PORTRAIT_VIEWS.map(([view, label]) => [view, OBJECT_PORTRAIT_LABELS[view] ?? label]);
  return [...PORTRAIT_VIEWS];
}
export type PortraitView = typeof PORTRAIT_VIEWS[number][0] | 'close';
export interface CharacterProfile {
  id: string; name: string; look: string; background?: string; voice: string; emotion: string;
  voice_id?: string; voice_name?: string; voice_mode?: 'builtin' | 'clone'; voice_ref?: string | null; voice_ref_text?: string;
  subject_type?: SubjectType; portrait: string | null; portraits?: Partial<Record<PortraitView, string | null>>; sample: string | null;
}
export interface CharacterRefCategory { name: string; count: number }
export interface CharacterRefItem { id: string; category: string; name: string }
export interface CharacterRefList {
  categories: CharacterRefCategory[];
  total: number;
  offset: number;
  limit: number;
  items: CharacterRefItem[];
}
export type CharacterFields = Pick<CharacterProfile, 'name' | 'look' | 'background' | 'voice' | 'emotion' | 'voice_id' | 'subject_type'>;
export interface SceneAsset { id: string; name: string; description: string; image?: string | null }
export interface VoiceAsset {
  id: string; name: string; mode?: 'builtin' | 'clone'; voice: string; emotion: string;
  design_prompt?: string; ref_text?: string; ref_audio?: string | null; sample: string | null;
}
export interface Shot {
  id: number | string; image: string; motion?: string; line?: string; voice?: string;
  emotion?: string; seed?: number; duration?: number; characters?: string[]; speaker?: string;
  scene_id?: string; voice_id?: string;
}
export interface Storyboard {
  title: string; defaults?: Record<string, string>;
  characters: Record<string, Character>; shots: Shot[];
}

export interface ShotQA {
  passed: boolean; attempts: number; mode: string;
  face: Record<string, number | null>; face_ref: Record<string, string>;
  match_score: number | null; summary: string | null; defects: string[];
  extreme_expression: boolean | null; notes: string[]; gen_sec: number | null;
}
export interface ClipQA {
  sec: number; frames: number; video_sec: number; peak_gb: number | null; seed?: number;
  review?: boolean; prompt?: string; time?: string;
  face?: { frames: number; skipped: number; identity_min?: number; identity_median?: number; drift_min?: number | null };
}
export interface ShotView {
  name: string; id: number | string; image_prompt: string; motion: string; line: string;
  voice: string | null; emotion: string | null; characters: string[];
  image: string | null; candidates: { name: string; url: string }[];
  clip: string | null; audio: string | null;
  timeline: { start: number; duration: number; speech: number } | null;
  qa: ShotQA | null; i2v: ClipQA | null;
}
export interface RunRow {
  id: string; status: string; command: string; started: string; git: string;
  total_sec: number; stage_sec: Record<string, number>;
}
export interface Project {
  file: string; title: string; dir: string; shots: ShotView[];
  cast: { id: string; name: string; look: string; images: { label: string; url: string }[] }[];
  preview: string | null; subtitles: string | null; qa_report: string | null; runs: RunRow[];
  storyboard_locked?: boolean;
}
export interface HistoryRow { [k: string]: string }
export interface Overview {
  checks: Check[]; jobs: { current: Job | null; queued: number }; recent_jobs: Job[];
  history: HistoryRow[]; storyboards: number;
}
export interface LabelPair { key: string; a: string; b: string; a_url: string; b_url: string; character: string }
export interface Calibration {
  profile: string; report: string; svg: string | null; updated: number;
  summary: { verdict?: string; suggested?: number; separable?: boolean;
    compare?: { threshold: number; false_reject_rate: number; false_accept_rate: number; agreement?: number }[] };
}
export interface LabVideoItem {
  name: string; url: string; created: number; prompt: string;
  mode: string; duration: number | null; seed: number | null; source_label: string; elapsed_sec: number | null;
}
export interface LabAudioItem {
  name: string; url: string; created: number; text: string;
  mode: string; voice_label: string; instruct: string; duration: number | null; elapsed_sec: number | null;
}
export interface LabQaFace {
  index: number; box: number[]; det_score: number; face_h: number; yaw: number;
  similarity: number | null; best_ref_label: string | null;
}
export interface LabQaReport {
  id: string; created: number; candidate_label: string; candidate_url: string;
  ref_type: string; ref_label: string; ref_url: string | null; reference_error: string | null;
  threshold: number; faces_found: number; faces: LabQaFace[];
  best_similarity: number | null; best_ref_label: string | null;
  vision: { match_score: number; defects: string[]; summary: string; extreme_expression: boolean } | null;
  vision_error: string | null; description: string;
}
export type LabItemKind = "image" | "video" | "audio" | "qa";
export interface LabItemsResponse {
  directory: string;
  images: string[];
  videos: LabVideoItem[];
  audios: LabAudioItem[];
  qa_reports: LabQaReport[];
}

export class ApiError extends Error {}

/** 接口地址前缀：留空为同源；前后端分开部署时用 VITE_API_BASE 指定。 */
export const API_BASE = MANAGED ? "" : (import.meta.env.VITE_API_BASE ?? "").replace(/\/$/, "");

async function req<T>(method: string, url: string, body?: unknown, base = API_BASE): Promise<T> {
  const r = await fetch(base + url, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const ct = r.headers.get("content-type") || "";
  sessionResponse(r.status);
  const data = ct.includes("json") ? await r.json() : await r.text();
  if (!r.ok) throw new ApiError(r.status === 404 && MANAGED ? "找不到该项目、任务或素材。" :
    (data && (data as { error?: string; message?: string }).message) || (data && (data as { error?: string }).error) || `${r.status} ${r.statusText}`);
  return data as T;
}

const enc = encodeURIComponent;
const library = '/api/characters/local';
const assets = '/api/assets/local';
export const VOICE_OPTIONS = [
  { id: 'Vivian', label: 'Vivian · 明亮微锐女声（中文）', lang: 'zh' },
  { id: 'Serena', label: 'Serena · 温柔女声（中文）', lang: 'zh' },
  { id: 'Uncle_Fu', label: 'Uncle_Fu · 沉稳低沉男声 / 旁白（中文）', lang: 'zh' },
  { id: 'Dylan', label: 'Dylan · 清爽北京男声（北京话）', lang: 'zh' },
  { id: 'Eric', label: 'Eric · 活泼成都男声（四川话）', lang: 'zh' },
  { id: 'Ryan', label: 'Ryan · 节奏感男声（英文）', lang: 'en' },
  { id: 'Aiden', label: 'Aiden · 阳光美式男声（英文）', lang: 'en' },
  { id: 'Ono_Anna', label: 'Ono_Anna · 轻快俏皮女声（日文）', lang: 'ja' },
  { id: 'Sohee', label: 'Sohee · 温暖情感女声（韩文）', lang: 'ko' },
] as const;
export const VOICES: string[] = VOICE_OPTIONS.map((v) => v.id);

const AUDIO_MIME_BY_EXT: Record<string, string> = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.webm': 'audio/webm',
};
const ALLOWED_AUDIO_MIMES = new Set([
  'audio/wav', 'audio/x-wav', 'audio/mpeg', 'audio/mp3', 'audio/mp4',
  'audio/x-m4a', 'audio/m4a', 'audio/flac', 'audio/ogg', 'audio/webm',
]);

async function uploadAudio<T>(path: string, file: File): Promise<T> {
  const rawType = (file.type || '').split(';', 1)[0].trim().toLowerCase();
  const extMatch = /\.([a-z0-9]+)$/i.exec(file.name);
  const extType = extMatch ? AUDIO_MIME_BY_EXT[`.${extMatch[1].toLowerCase()}`] : undefined;
  const contentType = ALLOWED_AUDIO_MIMES.has(rawType) ? rawType : extType;
  if (!contentType || !file.size || file.size > 10 * 1024 * 1024) {
    throw new ApiError('请上传不超过 10 MB 的 WAV、MP3、M4A、FLAC 或 OGG 音频');
  }
  const response = await fetch(API_BASE + path, { method: 'PUT', headers: { 'Content-Type': contentType }, body: file });
  sessionResponse(response.status);
  if (!response.ok) {
    if (response.status === 413) throw new ApiError('参考音频不能超过 10 MB');
    const data = await response.json().catch(() => null);
    throw new ApiError(data?.message || data?.error || '音频上传失败，请重试');
  }
  return response.json();
}
export const agentProjectId = (file: string) => /^agent-run-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.json$/.exec(file)?.[1];
export const downloadUrl = (url: string) => `${url}${url.includes("?") ? "&" : "?"}download=1`;
async function uploadImage<T>(path: string, file: File, method: 'PUT' | 'POST' = 'PUT', base = API_BASE): Promise<T> {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || !file.size || file.size > 5 * 1024 * 1024) {
    throw new ApiError('请上传不超过 5 MB 的 PNG、JPEG 或 WebP 图片');
  }
  const response = await fetch(base + path, { method, headers: { 'Content-Type': file.type }, body: file });
  sessionResponse(response.status);
  if (!response.ok) {
    if (response.status === 413) throw new ApiError('图片不能超过 5 MB');
    const data = await response.json().catch(() => null);
    throw new ApiError(data?.message || data?.error || '图片上传失败，请重试');
  }
  return response.json();
}

export const api = {
  overview: () => req<Overview>("GET", "/api/overview"),
  checks: () => req<Check[]>("GET", "/api/checks"),
  config: () => req<Record<string, unknown>>("GET", "/api/config"),
  history: (project?: string) => req<HistoryRow[]>("GET", "/api/history" + (project ? `?project=${enc(project)}` : "")),
  storyboards: () => req<StoryboardItem[]>("GET", "/api/storyboards"),
  newStoryboard: (file: string, title: string) => req<{ file: string }>("POST", "/api/storyboards", { file, title }),
  storyboard: (file: string) => req<{ file: string; data: Storyboard }>("GET", `/api/storyboards/${enc(file)}`),
  saveStoryboard: (file: string, data: Storyboard) => {
    const id = agentProjectId(file);
    return id ? req<{ file: string; data: Storyboard }>("PUT", `/runs/${id}/storyboard`, { data }, AGENT_BASE)
      : req<{ file: string; data: Storyboard }>("PUT", `/api/storyboards/${enc(file)}`, { data });
  },
  project: (file: string) => req<Project>("GET", `/api/projects/${enc(file)}`),
  deleteProject: (file: string) => {
    const id = agentProjectId(file);
    return id ? req<{ deleted: boolean }>('DELETE', `/runs/${id}`, undefined, AGENT_BASE)
      : req<{ deleted: boolean }>('DELETE', `/api/projects/${enc(file)}`);
  },
  characters: () => req<CharacterProfile[]>('GET', library),
  saveCharacter: (data: CharacterFields, id?: string) => req<CharacterProfile>(id ? 'PUT' : 'POST', id ? `${library}/${enc(id)}` : library, data),
  generateCharacter: async (id: string, action: 'portrait' | 'sample', line?: string, view?: PortraitView | 'missing') => {
    const remote = !MANAGED && action === 'portrait';
    const path = remote ? '/api/local-model-jobs/characters' : library;
    return req<{ id: string; status: JobStatus }>('POST', `${path}/${enc(id)}/${action}${view ? `?view=${view}` : ''}`,
      { line }, remote ? AGENT_BASE : API_BASE);
  },
  generateReferencePortrait: async (id: string, file: File, view: PortraitView | 'missing') => {
    const remote = !MANAGED;
    const path = remote ? '/api/local-model-jobs/characters' : library;
    return uploadImage<{ id: string; status: JobStatus }>(`${path}/${enc(id)}/portrait-reference?view=${view}`, file, 'POST', remote ? AGENT_BASE : API_BASE);
  },
  generateLibraryReferencePortrait: async (id: string, refId: string, view: PortraitView | 'missing') => {
    const remote = !MANAGED;
    const path = remote ? '/api/local-model-jobs/characters' : library;
    return req<{ id: string; status: JobStatus }>('POST', `${path}/${enc(id)}/portrait-reference?view=${view}`, { refId }, remote ? AGENT_BASE : API_BASE);
  },
  characterRefs: (params?: { category?: string; q?: string; offset?: number; limit?: number }) => {
    const search = new URLSearchParams();
    if (params?.category) search.set('category', params.category);
    if (params?.q) search.set('q', params.q);
    if (params?.offset !== undefined) search.set('offset', String(params.offset));
    if (params?.limit !== undefined) search.set('limit', String(params.limit));
    const qs = search.toString();
    return req<CharacterRefList>('GET', `/api/character-refs${qs ? `?${qs}` : ''}`);
  },
  characterRefImageUrl: (id: string, thumb = true) =>
    `${API_BASE}/api/character-refs/image?id=${enc(id)}${thumb ? '&thumb=1' : ''}`,
  uploadPortrait: (id: string, file: File, view: PortraitView) =>
    uploadImage<CharacterProfile>(`${library}/${enc(id)}/portrait-upload?view=${view}`, file),
  deletePortrait: (id: string, view: PortraitView) =>
    req<CharacterProfile>('DELETE', `${library}/${enc(id)}/portraits/${view}`),
  characterJob: (id: string, job: string) => req<{ status: JobStatus }>('GET', `${library}/${enc(id)}/jobs/${enc(job)}`),
  scenes: () => req<SceneAsset[]>('GET', `${assets}/scenes`),
  voices: () => req<VoiceAsset[]>('GET', `${assets}/voices`),
  removeAsset: (kind: 'scenes' | 'voices', id: string) => req('DELETE', `${assets}/${kind}/${enc(id)}`),
  saveScene: (data: Pick<SceneAsset, 'name' | 'description'>, id?: string) =>
    req<SceneAsset>(id ? 'PUT' : 'POST', `${assets}/scenes${id ? `/${enc(id)}` : ''}`, data),
  uploadScene: (id: string, file: File) => uploadImage<SceneAsset>(`${assets}/scenes/${enc(id)}/image`, file),
  generateSceneImage: async (id: string) => {
    const remote = !MANAGED;
    return req<{ id: string }>('POST', remote ? `/api/local-model-jobs/scenes/${enc(id)}` : `${assets}/scenes/${enc(id)}/image/generate`,
      undefined, remote ? AGENT_BASE : API_BASE);
  },
  sceneJob: (id: string, job: string) => req<{ status: JobStatus }>('GET', `${assets}/scenes/${enc(id)}/jobs/${enc(job)}`),
  saveVoice: (data: Pick<VoiceAsset, 'name' | 'mode' | 'voice' | 'emotion' | 'design_prompt' | 'ref_text'>, id?: string) =>
    req<VoiceAsset>(id ? 'PUT' : 'POST', `${assets}/voices${id ? `/${enc(id)}` : ''}`, data),
  uploadVoiceReference: (id: string, file: File) => uploadAudio<VoiceAsset>(`${assets}/voices/${enc(id)}/reference`, file),
  designVoiceReference: (id: string, body: { design_prompt: string; ref_text: string; lang_code?: 'chinese' | 'english' }) =>
    req<{ id: string; status: JobStatus }>('POST', `${assets}/voices/${enc(id)}/design`, body),
  generateVoiceSample: (id: string, line: string) => req<{ id: string }>('POST', `${assets}/voices/${enc(id)}/sample`, { line }),
  voiceJob: (id: string, job: string) => req<{ status: JobStatus }>('GET', `${assets}/voices/${enc(id)}/jobs/${enc(job)}`),
  runReport: (file: string, run: string) => req<string>("GET", `/api/projects/${enc(file)}/runs/${enc(run)}`),
  redo: async (file: string, kind: "image" | "audio" | "clip", shot: string) => {
    const remote = !MANAGED && kind !== 'audio';
    return req<{ job: Job; archived: string | null }>("POST", `/api/${remote ? 'local-model-jobs' : 'projects'}/${enc(file)}/redo`,
      { kind, shot }, remote ? AGENT_BASE : API_BASE);
  },
  labels: (file: string) =>
    req<{ pairs: LabelPair[]; labels: Record<string, string>; stale: number }>("GET", `/api/projects/${enc(file)}/label`),
  label: (file: string, key: string, value: string) => req("POST", `/api/projects/${enc(file)}/label`, { key, value }),
  scripts: () => req<{ file: string; chars: number; updated: number; storyboard: boolean }[]>("GET", "/api/scripts"),
  script: (file: string) => req<string>("GET", `/api/scripts/${enc(file)}`),
  saveScript: (file: string, text: string) => req<{ file: string }>("POST", "/api/scripts", { file, text }),
  calibrations: () => req<Calibration[]>("GET", "/api/calibrations"),
  jobs: () => req<Job[]>("GET", "/api/jobs"),
  quickImages: () => req<{ directory: string; filenames: string[] }>('GET', '/api/quick-images'),
  labItems: () => req<LabItemsResponse>('GET', '/api/lab/items'),
  labDownloadUrl: (name: string) => `${API_BASE}/api/lab/download/${enc(name)}`,
  deleteLabItem: (kind: LabItemKind, name: string) =>
    req<{ deleted: boolean; kind: LabItemKind; name: string }>('DELETE', `/api/lab/items/${enc(kind)}/${enc(name)}`),
  job: (id: string) => req<Job>("GET", `/api/jobs/${enc(id)}`),
  submit: async (kind: string, file: string | null, options: Record<string, unknown> = {}) => {
    const remote = !MANAGED;
    return req<Job>("POST", remote ? "/api/local-model-jobs" : "/api/jobs", { kind, file, options }, remote ? AGENT_BASE : API_BASE);
  },
  cancel: (id: string) => req<Job>("POST", `/api/jobs/${enc(id)}/cancel`),
};

export const fmtSec = (s: number | string | null | undefined): string => {
  if (s === null || s === undefined || s === "") return "-";
  const n = Number(s);
  if (n >= 90) return `${(n / 60).toFixed(1)} 分钟`;
  return `${n.toFixed(n < 10 ? 1 : 0)} 秒`;
};

export const fmtTime = (t: number | null | undefined): string =>
  t ? new Date(t * 1000).toLocaleString("zh-CN", { hour12: false }) : "-";
