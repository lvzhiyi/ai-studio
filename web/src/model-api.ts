import { AGENT_BASE } from './agent-api';
import { sessionResponse } from './session';

export type ModelKind = 'text' | 'image' | 'video';
export interface ModelSettingsView {
  active: Partial<Record<ModelKind, string>>;
  providers: { id: string; kind: ModelKind; label: string; model: string; fixed: boolean; baseUrl?: string; customBaseUrl?: boolean }[];
  profiles: { id: string; kind: ModelKind; name: string; model: string; baseUrl?: string }[];
}

async function request(method: string, path = '', body?: object): Promise<ModelSettingsView> {
  const response = await fetch(`${AGENT_BASE}/api/models${path}`, {
    method, cache: 'no-store', signal: AbortSignal.timeout(10_000),
    ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  }).catch(() => { throw new Error('无法连接 AI Studio Server。请确认服务已启动。'); });
  sessionResponse(response.status);
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.message || `模型管理不可用（HTTP ${response.status}）`);
  return data;
}

export const modelApi = {
  get: () => request('GET'),
  add: (body: { provider: string; model: string; name: string; apiKey: string; baseUrl?: string }) => request('POST', '', body),
  select: (kind: ModelKind, id: string) => request('PUT', `/active/${kind}`, { id }),
  remove: (id: string) => request('DELETE', `/${encodeURIComponent(id)}`),
};
