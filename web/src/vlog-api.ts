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

export interface RenderTask { status: string; id?: string; stage?: string }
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
  status: (id: string, episode: string) => request<RenderStatus>(`${renderPath(id, episode)}/render`),
  render: (id: string, episode: Episode, shot: number | null, redo = false) =>
    request<RenderTask>(`${renderPath(id, episode.id)}/render`, 'POST', { shot, redo, revision: episode.revision }),
  video: (id: string, episode: string, part: string, version?: string) =>
    `${AGENT_BASE}/api/vlogs${renderPath(id, episode)}/video/${part}${version ? `?v=${encodeURIComponent(version)}` : ''}`,
  list: () => request<Array<Vlog & { episodeCount: number }>>(),
  roles: () => request<CharacterProfile[]>('/characters'),
  create: (title: string, characterId: string) => request<Vlog>('', 'POST', { title, characterId }),
  detail: (id: string) => request<{ project: Vlog & { episodes: Episode[]; storyBatch?: StoryBatch }; diary: Diary }>(`/${encodeURIComponent(id)}`),
  saveDiary: (id: string, version: number, corrections: Array<{ id: string; text: string }>) =>
    request<Diary>(`/${encodeURIComponent(id)}/diary`, 'PUT', { version, corrections }),
  proposeStories: (id: string, inspiration: string, references: { sceneId?: string; characterId?: string }) =>
    request<StoryBatch>(`/${encodeURIComponent(id)}/stories`, 'POST', { inspiration, ...references }),
  deleteStory: (id: string, batchId: string, storyIndex: number) =>
    request<{ batch: StoryBatch | null }>(`/${encodeURIComponent(id)}/stories/${encodeURIComponent(batchId)}/${storyIndex}`, 'DELETE'),
  generate: (id: string, storyBatchId: string, storyIndex: number) =>
    request<Episode>(`/${encodeURIComponent(id)}/episodes`, 'POST', { storyBatchId, storyIndex }),
  deleteEpisode: (id: string, episode: Episode) =>
    request<{ deleted: boolean }>(`${renderPath(id, episode.id)}?revision=${episode.revision}`, 'DELETE'),
  saveEpisode: (id: string, episode: Episode) => request<Episode>(`/${encodeURIComponent(id)}/episodes/${episode.id}`, 'PUT', {
    revision: episode.revision, beats: episode.beats, event: episode.event,
  }),
};
