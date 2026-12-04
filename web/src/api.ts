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
}

export interface StoryboardItem {
  file: string; title: string; error: string | null; shots: number; characters: number; updated: number;
  done: { images: number; audio: number; lines: number; clips: number; preview: boolean };
  cover: string | null;
}

export interface Character { name?: string; look: string; ref?: string; library_id?: string }
export const PORTRAIT_VIEWS = [
  ['half', '正面半身'], ['slight-left', '向左微转'], ['three-quarter-left', '左四分之三侧脸'],
  ['three-quarter-right', '右四分之三侧脸'], ['side', '左 90° 侧脸'], ['profile-right', '右 90° 侧脸'],
  ['full', '正面全身'], ['full-side-left', '左侧全身'], ['full-side-right', '右侧全身'], ['full-back', '背面全身'],
] as const;
export type PortraitView = typeof PORTRAIT_VIEWS[number][0] | 'close';
export interface CharacterProfile { id: string; name: string; look: string; background?: string; voice: string; emotion: string; portrait: string | null; portraits?: Partial<Record<PortraitView, string | null>>; sample: string | null }
export type CharacterFields = Pick<CharacterProfile, 'name' | 'look' | 'background' | 'voice' | 'emotion'>;
export interface SceneAsset { id: string; name: string; description: string; image?: string | null }
export interface VoiceAsset { id: string; name: string; voice: string; emotion: string; sample: string | null }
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
export const VOICES = ["Vivian", "Serena", "Uncle_Fu", "Eric", "Dylan"];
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
  uploadPortrait: (id: string, file: File, view: PortraitView) =>
    uploadImage<CharacterProfile>(`${library}/${enc(id)}/portrait-upload?view=${view}`, file),
  characterJob: (id: string, job: string) => req<{ status: JobStatus }>('GET', `${library}/${enc(id)}/jobs/${enc(job)}`),
  scenes: () => req<SceneAsset[]>('GET', `${assets}/scenes`),
  voices: () => req<VoiceAsset[]>('GET', `${assets}/voices`),
  saveScene: (data: Pick<SceneAsset, 'name' | 'description'>, id?: string) =>
    req<SceneAsset>(id ? 'PUT' : 'POST', `${assets}/scenes${id ? `/${enc(id)}` : ''}`, data),
  uploadScene: (id: string, file: File) => uploadImage<SceneAsset>(`${assets}/scenes/${enc(id)}/image`, file),
  generateSceneImage: async (id: string) => {
    const remote = !MANAGED;
    return req<{ id: string }>('POST', remote ? `/api/local-model-jobs/scenes/${enc(id)}` : `${assets}/scenes/${enc(id)}/image/generate`,
      undefined, remote ? AGENT_BASE : API_BASE);
  },
  sceneJob: (id: string, job: string) => req<{ status: JobStatus }>('GET', `${assets}/scenes/${enc(id)}/jobs/${enc(job)}`),
  saveVoice: (data: Omit<VoiceAsset, 'id' | 'sample'>, id?: string) =>
    req<VoiceAsset>(id ? 'PUT' : 'POST', `${assets}/voices${id ? `/${enc(id)}` : ''}`, data),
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
