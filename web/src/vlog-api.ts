import type { CharacterProfile } from './api';
import { AGENT_BASE } from './agent-api';
import { sessionResponse } from './session';

export interface Diary {
  version: number;
  entries: Array<{ id: string; text: string } & ({ kind: 'setting' } | { kind: 'event'; at: string })>;
}

export interface Beat {
  type: 'selfie' | 'pov';
  seconds: number;
  scene: string;
  detail: string;
  action: string;
  line: string;
  sound: string;
  continuity: string;
}

export interface Episode {
  filmingStyle?: string;
  id: string;
  topic: string;
  story?: string;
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

export interface RenderTask { status: string; id?: string; stage?: string }
export interface Opening { prompt: string | null; version: string | null; status: string | null; noImage: boolean }
export interface RenderStatus { shots: Array<RenderTask | null>; export: RenderTask | null; locked: boolean; diary: Diary }
const renderPath = (id: string, episode: string) => `/${encodeURIComponent(id)}/episodes/${encodeURIComponent(episode)}`;

interface Vlog {
  id: string;
  title: string;
  characterName: string;
  characterId: string;
}

async function request<T>(path = '', method = 'GET', body?: object): Promise<T> {
  const response = await fetch(`${AGENT_BASE}/api/vlogs${path}`, {
    cache: 'no-store', method,
    ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  sessionResponse(response.status);
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(typeof data?.message === 'string' ? data.message : `角色 Vlog 服务暂不可用（HTTP ${response.status}）`);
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
  editShot: (id: string, episode: Episode, number: number, beat: Beat) =>
    request<Episode>(`${renderPath(id, episode.id)}/shots/${number}`, 'PUT', { revision: episode.revision, beat }),
  status: (id: string, episode: string) => request<RenderStatus>(`${renderPath(id, episode)}/render`),
  render: (id: string, episode: Episode, shot: number | null, redo = false) =>
    request<RenderTask>(`${renderPath(id, episode.id)}/render`, 'POST', { shot, redo, revision: episode.revision }),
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
  generate: (id: string, storyBatchId: string, storyIndex: number) =>
    request<Episode>(`/${encodeURIComponent(id)}/episodes`, 'POST', { storyBatchId, storyIndex }),
  saveManualStory: (id: string, draft: ManualStory) =>
    request<ManualStory & { id: string }>(`/${encodeURIComponent(id)}/manual-story`, 'PUT', draft),
  deleteManualStory: (id: string, draftId: string) =>
    request<{ deleted: boolean }>(`/${encodeURIComponent(id)}/manual-story/${encodeURIComponent(draftId)}`, 'DELETE'),
  generateManual: (id: string, manualStoryId: string) =>
    request<Episode>(`/${encodeURIComponent(id)}/episodes`, 'POST', { manualStoryId }),
  deleteEpisode: (id: string, episode: Episode) =>
    request<{ deleted: boolean }>(`${renderPath(id, episode.id)}?revision=${episode.revision}`, 'DELETE'),
  saveEpisode: (id: string, episode: Episode) => request<Episode>(`/${encodeURIComponent(id)}/episodes/${episode.id}`, 'PUT', {
    revision: episode.revision, beats: episode.beats, event: episode.event,
  }),
};
