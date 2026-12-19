import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { managedMode } from '../auth/session';

export const kinds = ['text', 'image', 'video', 'voice'] as const;
export type ModelKind = typeof kinds[number];
export const providers = {
  openai: { kind: 'text', label: 'OpenAI', url: 'https://api.openai.com/v1', model: 'gpt-4.1-mini' },
  gemini: { kind: 'text', label: 'Google Gemini · API 独立计费', url: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3.8-flash' },
  chatgpt: { kind: 'text', label: 'ChatGPT 订阅', url: 'https://api.openai.com/v1', model: '' },
  antigravity: { kind: 'text', label: 'Antigravity CLI（本机）', url: 'local://antigravity', model: 'default' },
  openaiCompatible: { kind: 'text', label: '自定义 · OpenAI 兼容', url: '', model: '' },
  deepseek: { kind: 'text', label: 'DeepSeek', url: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  qwen: { kind: 'text', label: '通义千问', url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  gptImage: { kind: 'image', label: 'OpenAI GPT Image', url: 'https://api.openai.com/v1', model: 'gpt-image-2.5-sunburst' },
  seedream: { kind: 'image', label: 'fal · Seedream 4.5 Edit', url: 'https://queue.fal.run', model: 'fal-ai/bytedance/seedream/v4.5/edit' },
  klingImage: { kind: 'image', label: 'fal · Kling Image O1', url: 'https://queue.fal.run', model: 'fal-ai/kling-image/o1' },
  nanoBanana: { kind: 'image', label: 'fal · Nano Banana 2 Edit', url: 'https://queue.fal.run', model: 'fal-ai/nano-banana-2/edit' },
  kling: { kind: 'video', label: 'fal · Kling 2.6 Pro', url: 'https://queue.fal.run', model: 'fal-ai/kling-video/v2.6/pro/image-to-video', maxDurationSec: 10 },
  h3: { kind: 'video', label: 'fal · MiniMax H3 Max', url: 'https://queue.fal.run', model: 'minimax/h3-max/reference-to-video', maxDurationSec: 5 },
  h3Turbo: { kind: 'video', label: 'fal · MiniMax H3 Max Turbo', url: 'https://queue.fal.run', model: 'minimax/h3-max-turbo/image-to-video', maxDurationSec: 15 },
  volcengineVoice2: {
    kind: 'voice',
    label: '火山引擎 · 声音复刻 2.0（seed-icl-2.0）',
    url: 'https://openspeech.bytedance.com/api/v3/tts/unidirectional',
    model: 'seed-icl-2.0',
    apiVersion: 'v3',
  },
  volcengineVoice1: {
    kind: 'voice',
    label: '火山引擎 · 声音复刻 1.0（volcano_icl）',
    url: 'https://openspeech.bytedance.com/api/v1/tts',
    model: 'volcano_icl',
    apiVersion: 'v1',
  },
} as const;
type Provider = keyof typeof providers;
type Profile = {
  signedOut?: boolean;
  catalog?: { slug: string; display_name: string }[];
  id: string;
  name: string;
  provider: string;
  model: string;
  secret: string;
  baseUrl?: string;
  appId?: string;
  speakerId?: string;
  speedRatio?: number;
};
type State = { host?: string; profiles: Profile[]; active: Partial<Record<ModelKind, string>> };

function maskAppId(appId: string): string {
  const trimmed = appId.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 4) return '*'.repeat(trimmed.length);
  if (trimmed.length <= 8) return `${trimmed.slice(0, 2)}***${trimmed.slice(-2)}`;
  return `${trimmed.slice(0, 3)}***${trimmed.slice(-3)}`;
}

function isProvider(provider: string): provider is Provider {
  return Object.hasOwn(providers, provider);
}

function compatibleBaseUrl(value: unknown): string {
  const input = typeof value === 'string' ? value.trim() : '';
  const address = input.length <= 500 && /^https:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[a-z0-9._~/-]*)?$/i.test(input)
    ? URL.parse(input) : null;
  const host = address?.hostname.replace(/\.$/, '');
  if (!address || !host || isIP(host) || !host.includes('.') || /\.(localhost|local|internal|test|home|lan)$/i.test(host)
      || /\/chat\/completions\/?$|\/responses\/?$|\/models\/?$/i.test(address.pathname)) {
    throw new BadRequestException('请输入服务商的 HTTPS 基础地址，例如 https://api.example.com/v1，不要带接口路径或参数');
  }
  const url = `${address.origin}${address.pathname.replace(/\/+$/, '')}`;
  if (managedMode() && !(process.env.STUDIO_TEXT_BASE_URL_ALLOWLIST ?? '').split(',').some(item => item.trim().replace(/\/+$/, '') === url)) {
    throw new BadRequestException('托管模式仅允许管理员配置的文字模型基础地址');
  }
  return url;
}

export function modelOwner(user?: string): string {
  return user ? createHash('sha256').update(user).digest('hex') : 'local';
}

export interface GrantContext {
  projectId?: string;
  episodeId?: string;
  batchId?: string;
  taskId?: string;
}

@Injectable()
export class ModelSettings {
  private get dir() { return process.env.MODEL_DATA_DIR || 'data/models'; }

  private state(owner: string): State {
    if (!/^(local|[a-f0-9]{64})$/.test(owner)) throw new NotFoundException();
    try {
      return JSON.parse(readFileSync(join(this.dir, `${owner}.json`), 'utf8')) as State;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return { profiles: [], active: {} };
    }
  }

  private save(owner: string, state: State) {
    const file = join(this.dir, `${owner}.json`);
    const temp = `${file}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
  }

  private master(): Buffer {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = join(this.dir, '.key');
    try { writeFileSync(file, randomBytes(32), { mode: 0o600, flag: 'wx' }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    return readFileSync(file);
  }

  view(owner: string) {
    const { profiles, active } = this.state(owner);
    const available = profiles.filter(
      (profile): profile is Profile & { provider: Provider } =>
        isProvider(profile.provider)
        && ((profile.provider !== 'chatgpt' && profile.provider !== 'antigravity') || !managedMode()),
    );
    return {
      active: Object.fromEntries(kinds.flatMap(kind => available.some(profile => profile.id === active[kind] && providers[profile.provider].kind === kind)
        ? [[kind, active[kind]]] : [])) as State['active'],
      allowChatGPT: !managedMode(),
      allowAntigravity: !managedMode(),
      providers: Object.entries(providers).filter(([key]) => key !== 'chatgpt' && key !== 'antigravity').map(([id, item]) => ({
        id,
        kind: item.kind,
        label: item.label,
        model: item.model,
        fixed: item.kind === 'video' || item.url === 'https://queue.fal.run',
        voiceConfig: item.kind === 'voice',
        ...('apiVersion' in item && { apiVersion: item.apiVersion }),
        ...('maxDurationSec' in item && { maxDurationSec: item.maxDurationSec }),
        ...(item.kind === 'text' && { baseUrl: item.url, customBaseUrl: id === 'openaiCompatible' }),
      })),
      profiles: available.map(({ id, name, provider, model, baseUrl, catalog, signedOut, appId, speakerId, speedRatio }) => ({
        catalog,
        signedOut,
        id,
        name,
        provider,
        model,
        kind: providers[provider].kind,
        ...(providers[provider].kind === 'text' && { baseUrl: baseUrl ?? providers[provider].url }),
        ...(providers[provider].kind === 'voice' && {
          speakerId,
          appIdMasked: appId ? maskAppId(appId) : undefined,
          speedRatio: speedRatio ?? 1.0,
        }),
      })),
    };
  }

  add(owner: string, body: unknown) {
    const fields = body as Partial<Record<'name' | 'provider' | 'model' | 'apiKey' | 'baseUrl' | 'appId' | 'speakerId' | 'speedRatio', unknown>> | null;
    const provider = fields?.provider as Provider;
    if (provider === 'chatgpt' || provider === 'antigravity' || typeof provider !== 'string' || !Object.hasOwn(providers, provider)) throw new BadRequestException('请选择支持的服务商');
    const preset = providers[provider];
    const name = typeof fields?.name === 'string' ? fields.name.trim() : '';
    const model = (preset.kind === 'video' || preset.url === 'https://queue.fal.run')
      ? preset.model
      : typeof fields?.model === 'string'
        ? (preset.kind === 'voice' && !fields.model.trim() ? preset.model : fields.model.trim())
        : preset.model;
    const apiKey = typeof fields?.apiKey === 'string' ? fields.apiKey.trim() : '';
    if (provider !== 'openaiCompatible' && fields?.baseUrl !== undefined) throw new BadRequestException('请选择自定义服务商填写基础地址');
    const baseUrl = provider === 'openaiCompatible' ? compatibleBaseUrl(fields?.baseUrl) : undefined;
    if (name.length > 60) throw new BadRequestException('模型名称最多 60 个字符');

    let voiceExtras: Pick<Profile, 'appId' | 'speakerId' | 'speedRatio'> | undefined;
    if (preset.kind === 'voice') {
      const appId = typeof fields?.appId === 'string' ? fields.appId.trim() : '';
      const speakerId = typeof fields?.speakerId === 'string' ? fields.speakerId.trim() : '';
      if (!/^[a-zA-Z0-9._:/-]{1,160}$/.test(model)) {
        throw new BadRequestException('请填写有效的 Resource ID 或 Cluster');
      }
      if (provider !== 'volcengineVoice2' && (!appId || !/^[\x21-\x7e]{1,128}$/.test(appId))) {
        throw new BadRequestException('请填写有效的火山引擎 AppID');
      }
      if (appId && !/^[\x21-\x7e]{1,128}$/.test(appId)) {
        throw new BadRequestException('请填写有效的火山引擎 AppID');
      }
      if (!speakerId || !/^[\x21-\x7e]{1,128}$/.test(speakerId)) {
        throw new BadRequestException('请填写有效的 Speaker ID（例如 S_xxxxxxxx）');
      }
      if (!/^[\x21-\x7e]{1,512}$/.test(apiKey)) {
        throw new BadRequestException('请填写有效的 API Key / Access Token');
      }
      let speedRatio = 1.0;
      if (fields?.speedRatio !== undefined && fields?.speedRatio !== '') {
        const parsedSpeed = Number(fields.speedRatio);
        if (!Number.isFinite(parsedSpeed) || parsedSpeed < 0.5 || parsedSpeed > 2.0) {
          throw new BadRequestException('语速须在 0.5 到 2.0 之间');
        }
        speedRatio = Math.round(parsedSpeed * 100) / 100;
      }
      voiceExtras = { ...(appId && { appId }), speakerId, speedRatio };
    } else if (!/^[a-zA-Z0-9._:/-]{1,160}$/.test(model) || !/^[\x21-\x7e]{1,512}$/.test(apiKey)) {
      throw new BadRequestException('请填写有效的模型名和 API Key');
    }

    const state = this.state(owner);
    if (state.profiles.filter(profile => isProvider(profile.provider)).length >= 30) throw new BadRequestException('每个账号最多保存 30 个远端模型');
    const id = randomUUID();
    const secret = this.seal(owner, id, apiKey);
    state.profiles.push({
      id,
      name: name || preset.label,
      provider,
      model,
      secret,
      ...(baseUrl && { baseUrl }),
      ...voiceExtras,
    });
    this.save(owner, state);
    return this.view(owner);
  }

  select(owner: string, kind: string, id: unknown) {
    if (!kinds.includes(kind as ModelKind)) throw new BadRequestException('模型类别不正确');
    const state = this.state(owner);
    if (id === 'local') delete state.active[kind as ModelKind];
    else {
      if (!state.profiles.some((p) => p.id === id && !p.signedOut && ((p.provider !== 'chatgpt' && p.provider !== 'antigravity') || !managedMode()) && isProvider(p.provider) && providers[p.provider].kind === kind)) throw new NotFoundException('找不到该模型');
      state.active[kind as ModelKind] = id as string;
    }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.save(owner, state);
    return this.view(owner);
  }

  update(owner: string, id: string, body: unknown) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException('请求体格式不正确');
    }
    const state = this.state(owner);
    const profile = state.profiles.find((p) => p.id === id);
    if (!profile || !isProvider(profile.provider)) throw new NotFoundException('找不到该模型');
    if (profile.provider === 'chatgpt' || profile.provider === 'antigravity') throw new BadRequestException('不支持编辑该模型配置');

    const fields = body as Partial<Record<'name' | 'model' | 'speakerId' | 'speedRatio', unknown>>;
    if (fields.name !== undefined) {
      const name = typeof fields.name === 'string' ? fields.name.trim() : '';
      if (!name || name.length > 60) {
        throw new BadRequestException('模型名称需为 1–60 个字符');
      }
      profile.name = name;
    }

    if (providers[profile.provider].kind === 'voice') {
      if (fields.speedRatio !== undefined) {
        const parsedSpeed = Number(fields.speedRatio);
        if (!Number.isFinite(parsedSpeed) || parsedSpeed < 0.5 || parsedSpeed > 2.0) {
          throw new BadRequestException('语速须在 0.5 到 2.0 之间');
        }
        profile.speedRatio = Math.round(parsedSpeed * 100) / 100;
      }
      if (fields.speakerId !== undefined) {
        const speakerId = typeof fields.speakerId === 'string' ? fields.speakerId.trim() : '';
        if (!speakerId || !/^[\x21-\x7e]{1,128}$/.test(speakerId)) {
          throw new BadRequestException('请填写有效的 Speaker ID（例如 S_xxxxxxxx）');
        }
        profile.speakerId = speakerId;
      }
      if (fields.model !== undefined) {
        const model = typeof fields.model === 'string' ? fields.model.trim() : '';
        if (!/^[a-zA-Z0-9._:/-]{1,160}$/.test(model)) {
          throw new BadRequestException('请填写有效的 Resource ID 或 Cluster');
        }
        profile.model = model;
      }
    }

    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.save(owner, state);
    return this.view(owner);
  }

  remove(owner: string, id: string) {
    const state = this.state(owner);
    if (!state.profiles.some((p) => p.id === id)) throw new NotFoundException('找不到该模型');
    if (state.profiles.some(p=>p.id===id && p.provider==='chatgpt' && !p.signedOut)) throw new BadRequestException('请先退出 ChatGPT');
    state.profiles = state.profiles.filter((p) => p.id !== id);
    for (const kind of kinds) if (state.active[kind] === id) delete state.active[kind];
    this.save(owner, state);
    return this.view(owner);
  }

  endpoint(owner: string, kind: ModelKind, id?: string) {
    const state = this.state(owner);
    const activeId = id ?? state.active[kind];
    const profile = state.profiles.find(p => p.id === activeId);
    if (!profile || !isProvider(profile.provider) || providers[profile.provider].kind !== kind) {
      if (id !== undefined) throw new NotFoundException('远端模型已移除，请重新提交任务');
      return undefined;
    }
    if (profile.provider==='chatgpt' && (managedMode() || profile.signedOut)) throw new BadRequestException('请在本机重新登录 ChatGPT');
    if (profile.provider === 'antigravity' && managedMode()) throw new BadRequestException('仅支持在本机使用 Antigravity');
    const apiKey = profile.provider === 'chatgpt' ? profile.id : profile.provider === 'antigravity' ? '' : this.open(owner, profile);
    const preset = providers[profile.provider];
    const url = profile.provider === 'openaiCompatible' ? compatibleBaseUrl(profile.baseUrl) : preset.url;
    return {
      ...preset,
      url,
      model: profile.model,
      apiKey,
      provider: profile.provider,
      ...(profile.appId && { appId: profile.appId }),
      ...(profile.speakerId && { speakerId: profile.speakerId }),
      ...(typeof profile.speedRatio === 'number' && { speedRatio: profile.speedRatio }),
    };
  }

  private seal(owner:string,id:string,apiKey:string){
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.master(), iv);
    cipher.setAAD(Buffer.from(`${owner}:${id}`));
    const encrypted = Buffer.concat([cipher.update(apiKey, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
  }
  private open(owner:string,profile:Profile){
    const packed = Buffer.from(profile.secret, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', this.master(), packed.subarray(0, 12));
    decipher.setAAD(Buffer.from(`${owner}:${profile.id}`));
    decipher.setAuthTag(packed.subarray(12, 28));
    return Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString('utf8');
  }
  hostId(){
    const state=this.state('local');
    if(!state.host){
      this.master();
      state.host='urn:uuid:'+randomUUID();
      this.save('local',state);
    }
    return state.host;
  }
  registration(id:string){
    const p=this.state('local').profiles.find(p=>p.id===id && p.provider==='chatgpt');
    if(!p || managedMode()) throw new NotFoundException();
    return JSON.parse(this.open('local',p)) as import('./chatgpt').Registration;
  }
  savePlan(r:import('./chatgpt').Registration,id?:string,catalog?:Profile['catalog'],slug?:string){
    const state=this.state('local');
    if(managedMode()) throw new NotFoundException();
    let p=state.profiles.find(p=>p.id===id && p.provider==='chatgpt');
    if(!p){
      if(id || !catalog?.length || state.profiles.length>=30) throw new BadRequestException('请检查账号数量及可用模型');
      p={id:randomUUID(),name:'ChatGPT · '+r.email+' · '+r.client.slice(-6),provider:'chatgpt',model:catalog[0].slug,secret:''};
      state.profiles.push(p);
    }
    p.secret=this.seal('local',p.id,JSON.stringify(r));
    p.signedOut=!r.access;
    if(p.signedOut && state.active.text===p.id) delete state.active.text;
    if(catalog) p.catalog=catalog;
    if(slug && !p.catalog?.some(m=>m.slug===slug)) throw new BadRequestException('模型不可用');
    if(slug) p.model=slug;
    if(catalog && !catalog.some(m=>m.slug===p!.model)){
      p.model=catalog[0].slug;
      if(state.active.text===p.id) delete state.active.text;
    }
    this.save('local',state);
  }

  saveAntigravity(catalog?: Profile['catalog'], id?: string, slug?: string) {
    const state = this.state('local');
    if (managedMode()) throw new NotFoundException();
    let p = id
      ? state.profiles.find((item) => item.id === id && item.provider === 'antigravity')
      : state.profiles.find((item) => item.provider === 'antigravity');
    if (!p) {
      if (id || !catalog?.length || state.profiles.length >= 30) {
        throw new BadRequestException('请检查账号数量及可用模型');
      }
      p = {
        id: randomUUID(),
        name: 'Antigravity CLI（本机）',
        provider: 'antigravity',
        model: catalog[0].slug,
        secret: '',
      };
      state.profiles.push(p);
    }
    if (catalog?.length) p.catalog = catalog;
    if (slug) {
      if (p.catalog?.length && !p.catalog.some((m) => m.slug === slug)) {
        throw new BadRequestException('模型不可用');
      }
      p.model = slug;
    } else if (catalog?.length && !catalog.some((m) => m.slug === p!.model)) {
      p.model = catalog[0].slug;
    }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.save('local', state);
    return p.id;
  }

  providerOf(owner: string, id: string): string | undefined {
    return this.state(owner).profiles.find((item) => item.id === id)?.provider;
  }

  videoMaxDuration(owner: string): number | null {
    const endpoint = this.endpoint(owner, 'video');
    if (!endpoint) return null;
    return 'maxDurationSec' in endpoint ? endpoint.maxDurationSec : 5;
  }

  grant(owner: string, kind: ModelKind, context?: GrantContext): string | undefined {
    const view = this.view(owner);
    const id = view.active[kind];
    if (!id) return;
    return this.signGrant(owner, kind, id, view.profiles.find(item => item.id === id), context);
  }

  /** 查找当前账号下可用的 fal 视频模型并签发短效 grant（优先指定服务商，其次当前激活项，否则回退首个 fal 配置）。 */
  falGrant(owner: string, preferProvider?: string, context?: GrantContext): string | undefined {
    const view = this.view(owner);
    const activeId = view.active.video;
    const isFal = (provider: string) => isProvider(provider) && providers[provider].kind === 'video' && providers[provider].url === 'https://queue.fal.run';
    const preferred = preferProvider
      ? view.profiles.find(item => item.provider === preferProvider && isFal(item.provider))
      : undefined;
    const activeProfile = activeId ? view.profiles.find(item => item.id === activeId && isFal(item.provider)) : undefined;
    const target = preferred ?? activeProfile ?? view.profiles.find(item => isFal(item.provider));
    if (!target) return;
    return this.signGrant(owner, 'video', target.id, target, context);
  }

  private signGrant(
    owner: string,
    kind: ModelKind,
    id: string,
    profile?: { name: string; model: string },
    context?: GrantContext,
  ): string {
    const ctxFields = {
      ...(context?.projectId && { pid: context.projectId.slice(0, 48) }),
      ...(context?.episodeId && { eid: context.episodeId.slice(0, 48) }),
      ...(context?.batchId && { bid: context.batchId.slice(0, 48) }),
      ...(context?.taskId && { tid: context.taskId.slice(0, 48) }),
    };
    const base = { owner, kind, id, expires: Date.now() + 24 * 3600_000 };
    const candidates = [
      profile ? { ...base, label: profile.name.slice(0, 32), model: profile.model.slice(0, 96), ...ctxFields } : { ...base, ...ctxFields },
      profile ? { ...base, model: profile.model.slice(0, 96), ...ctxFields } : { ...base, ...ctxFields },
      { ...base, ...ctxFields },
      profile ? { ...base, label: profile.name.slice(0, 32), model: profile.model.slice(0, 96) } : base,
      profile ? { ...base, model: profile.model.slice(0, 96) } : base,
      base,
    ];
    let claim = '';
    for (const payload of candidates) {
      claim = Buffer.from(JSON.stringify(payload)).toString('base64url');
      if (claim.length <= 512) break;
    }
    return `${claim}.${this.sign(claim).toString('base64url')}`;
  }

  resolveGrant(token: string, kind: ModelKind) {
    return this.resolveGrantContext(token, kind).endpoint;
  }

  resolveGrantContext(token: string, kind: ModelKind) {
    if (!/^[\w-]{1,512}\.[\w-]{43}$/.test(token)) throw new NotFoundException();
    const [claim, signature] = token.split('.');
    const supplied = Buffer.from(signature, 'base64url');
    const expected = this.sign(claim);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new NotFoundException();
    const parsed = JSON.parse(Buffer.from(claim, 'base64url').toString('utf8')) as {
      owner: string;
      kind: string;
      id: string;
      expires: number;
      pid?: string;
      eid?: string;
      bid?: string;
      tid?: string;
    };
    if (parsed.kind !== kind || typeof parsed.id !== 'string' || parsed.expires < Date.now()) throw new NotFoundException('任务授权已过期，请重新提交');
    return {
      owner: parsed.owner,
      endpoint: this.endpoint(parsed.owner, kind, parsed.id)!,
      ...(typeof parsed.pid === 'string' && { projectId: parsed.pid }),
      ...(typeof parsed.eid === 'string' && { episodeId: parsed.eid }),
      ...(typeof parsed.bid === 'string' && { batchId: parsed.bid }),
      ...(typeof parsed.tid === 'string' && { taskId: parsed.tid }),
    };
  }

  private sign(claim: string) {
    return createHmac('sha256', this.master()).update(`studio-model-job:${claim}`).digest();
  }
}
