import { AGENT_BASE } from './agent-api';
import { sessionResponse } from './session';

export type ModelKind = 'text' | 'image' | 'video' | 'voice';
export const VOICE_SPEED_OPTIONS = [
  { value: '0.85', label: '0.85x（稍慢）' },
  { value: '0.9', label: '0.9x（偏稳）' },
  { value: '1', label: '1.0x（原速）' },
  { value: '1.05', label: '1.05x（轻快）' },
  { value: '1.1', label: '1.1x（推荐口播）' },
  { value: '1.15', label: '1.15x（更有力量）' },
  { value: '1.2', label: '1.2x（紧凑节奏）' },
  { value: '1.3', label: '1.3x（快节奏）' },
] as const;

export interface ModelSettingsView {
  allowChatGPT?: boolean;
  allowAntigravity?: boolean;
  active: Partial<Record<ModelKind, string>>;
  providers: {
    id: string;
    kind: ModelKind;
    label: string;
    model: string;
    fixed: boolean;
    baseUrl?: string;
    customBaseUrl?: boolean;
    voiceConfig?: boolean;
    apiVersion?: 'v1' | 'v3';
  }[];
  profiles: {
    provider: string;
    signedOut?: boolean;
    catalog?: { slug: string; display_name: string }[];
    id: string;
    kind: ModelKind;
    name: string;
    model: string;
    baseUrl?: string;
    appIdMasked?: string;
    speakerId?: string;
    speedRatio?: number;
  }[];
}
export type ModelProfile = ModelSettingsView['profiles'][number];

async function request(method: string, path = '', body?: object): Promise<ModelSettingsView> {
  const response = await fetch(`${AGENT_BASE}/api/models${path}`, {
    method, cache: 'no-store', signal: AbortSignal.timeout(75_000),
    ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  }).catch(() => { throw new Error('无法连接 AI Studio Server。请确认服务已启动。'); });
  sessionResponse(response.status);
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.message || `模型管理不可用（HTTP ${response.status}）`);
  return data;
}

export const modelApi = {
  async login(id?:string){
    const response=await fetch(AGENT_BASE+'/api/models/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id})});
    const result=await response.json();
    if(!response.ok||!result.url)throw new Error(result.message||'登录失败');
    return result.url as string;
  },
  action:(id:string,action:string,model?:string)=>request('POST','/'+encodeURIComponent(id)+'/'+action,{model}),
  connectAntigravity: (id?: string) => request('POST', '/antigravity', { id }),
  get: () => request('GET'),
  add: (body: {
    provider: string;
    model: string;
    name: string;
    apiKey: string;
    baseUrl?: string;
    appId?: string;
    speakerId?: string;
    speedRatio?: number;
  }) => request('POST', '', body),
  update: (
    id: string,
    body: { name?: string; model?: string; speakerId?: string; speedRatio?: number },
  ) => request('PATCH', `/${encodeURIComponent(id)}`, body),
  select: (kind: ModelKind, id: string) => request('PUT', `/active/${kind}`, { id }),
  remove: (id: string) => request('DELETE', `/${encodeURIComponent(id)}`),
};
