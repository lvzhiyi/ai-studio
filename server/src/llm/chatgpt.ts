import { BadGatewayException, BadRequestException, Injectable, OnModuleDestroy } from '@nestjs/common';
import { createHash, randomBytes, createPublicKey, verify } from 'node:crypto';
import { createServer, Server } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { managedMode } from '../auth/session';
import { readSseData } from '../common/sse';
import { ModelSettings } from './model-settings';

const issuer = 'https://auth.openai.com';
const resource = 'https://api.openai.com/v1';
const random = () => randomBytes(32).toString('base64url');
export interface Registration {
  client: string;
  sub: string;
  email: string;
  access?: string;
  refresh?: string;
  expires?: number;
  scope?: string;
}
type Message = { role: string; content: string | { type: string; text?: string; image_url?: { url: string } }[] };
async function remote(url: string, init: RequestInit = {}) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15000), ...init, redirect: 'error' }).catch(
    () => {
      throw new BadGatewayException('无法连接 OpenAI');
    },
  );
  if (!response.ok)
    throw new BadGatewayException('ChatGPT 请求失败 HTTP ' + response.status + '，请检查授权与额度');
  return response;
}
async function exchange(
  fields: Record<string, string>,
  previous?: Registration,
  nonce?: string,
): Promise<Registration> {
  const result = (await (
    await remote(issuer + '/api/accounts/oauth/token', {
      method: 'POST',
      body: new URLSearchParams({ ...fields, resource }),
    })
  ).json()) as {
    scope?: string;
    refresh_token?: string;
    access_token: string;
    expires_in: number;
    id_token?: string;
  };
  const scope = result.scope ?? previous?.scope;
  const refresh = result.refresh_token ?? previous?.refresh;
  if (
    !scope?.split(' ').includes('chatgpt.tokens.use.direct') ||
    !result.access_token ||
    !refresh ||
    !(result.expires_in > 0)
  )
    throw new BadRequestException('请重新授权 ChatGPT 套餐使用权限');
  let identity = previous;
  if (nonce || result.id_token) {
    const pieces = String(result.id_token).split('.');
    if (pieces.length !== 3) throw new BadRequestException('身份令牌无效');
    const [h, p, s] = pieces;
    const header = JSON.parse(Buffer.from(h, 'base64url').toString());
    const keys = (await (await remote(issuer + '/.well-known/jwks.json')).json()) as {
      keys: Array<{ kid: string; alg: string; kty: string }>;
    };
    const key = keys.keys.find(
      (k: { kid: string; alg: string; kty: string }) =>
        k.kid === header.kid && k.alg === 'RS256' && k.kty === 'RSA',
    );
    if (
      header.alg !== 'RS256' ||
      !key ||
      !verify(
        'RSA-SHA256',
        Buffer.from(h + '.' + p),
        createPublicKey({ key, format: 'jwk' }),
        Buffer.from(s, 'base64url'),
      )
    )
      throw new BadRequestException('签名无效');
    const c = JSON.parse(Buffer.from(p, 'base64url').toString());
    const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
    if (
      c.iss !== issuer ||
      !aud.includes(fields.client_id) ||
      ((aud.length > 1 || c.azp) && c.azp !== fields.client_id) ||
      !(c.exp > Date.now() / 1000) ||
      c.nbf > Date.now() / 1000 ||
      (nonce && c.nonce !== nonce) ||
      typeof c.sub !== 'string' ||
      !c.sub ||
      (previous && previous.sub !== c.sub)
    )
      throw new BadRequestException('账号校验失败');
    identity = { client: fields.client_id, sub: c.sub, email: c.email || previous?.email || '个人账号' };
  }
  if (!identity) throw new BadRequestException('请登录');
  return {
    ...identity,
    access: result.access_token,
    refresh,
    expires: Date.now() + result.expires_in * 1000,
    scope,
  };
}
async function catalog(r: Registration) {
  const data = (await (
    await remote(resource + '/models', { headers: { Authorization: 'Bearer ' + r.access } })
  ).json()) as { models: Record<string, string>[] };
  const models: { slug: string; display_name: string }[] = data.models
    ?.filter((m: Record<string, string>) => m.visibility === 'list' && m.slug)
    .map((m: Record<string, string>) => ({ slug: m.slug, display_name: m.display_name || m.slug }));
  if (!models?.length) throw new BadRequestException('该账号没有可用的 ChatGPT 模型');
  return models;
}

@Injectable()
export class ChatGPT implements OnModuleDestroy {
  constructor(private readonly settings: ModelSettings) {}
  private listener?: Server;
  private pending?: string;
  private locks = new Map<string, Promise<unknown>>();
  private active = new Map<string, Set<AbortController>>();
  private closing = new Set<string>();
  private async serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id);
    const job = Promise.resolve(previous)
      .catch(() => {})
      .then(fn);
    this.locks.set(id, job);
    try {
      return await job;
    } finally {
      if (this.locks.get(id) === job) this.locks.delete(id);
    }
  }
  onModuleDestroy() {
    this.listener?.close();
    this.pending = undefined;
  }
  async login(id?: string) {
    if (managedMode() || (process.env.HOST && !['127.0.0.1', 'localhost', '::1'].includes(process.env.HOST)))
      throw new BadRequestException('仅支持本机登录');
    const saved = id ? this.settings.registration(id) : undefined;
    const state = random(),
      nonce = random(),
      verifier = random(),
      host = this.settings.hostId();
    this.onModuleDestroy();
    this.pending = state;
    let redirect = '';
    const server = (this.listener = createServer(async (req, res) => {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      const url = URL.parse(req.url || '', redirect);
      if (!url || url.origin !== new URL(redirect).origin || req.headers.host !== url.host) {
        res.writeHead(400).end();
        return;
      }
      const q = url.searchParams;
      if (
        req.method !== 'GET' ||
        url.pathname !== '/auth/callback' ||
        q.get('state') !== state ||
        this.pending !== state
      ) {
        res.writeHead(400).end('授权已失效');
        return;
      }
      this.pending = undefined;
      server.close();
      try {
        const client = q.get('client_id') ?? saved?.client,
          code = q.get('code');
        if (
          q.has('error') ||
          !client ||
          client === 'dynamic_agent_client' ||
          (saved && client !== saved.client) ||
          !code
        )
          throw new Error();
        const r = await exchange(
          {
            grant_type: 'authorization_code',
            client_id: client,
            code,
            code_verifier: verifier,
            redirect_uri: redirect,
          },
          saved,
          nonce,
        );
        const choices = await catalog(r);
        await this.serial(id || client, async () => {
          if (id && this.settings.registration(id).refresh !== saved?.refresh) throw new Error();
          this.settings.savePlan(r, id, choices);
        });
        res.end(
          'ChatGPT 已连接。请返回 AI Studio，在文字模型中选择账号后使用套餐额度。可在 ChatGPT 设置管理用量。',
        );
      } catch {
        res.writeHead(400).end('授权未完成，请检查套餐使用权限、网络和可用模型，返回 AI Studio 重试。');
      }
    }));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    setTimeout(() => {
      if (this.pending === state) this.onModuleDestroy();
    }, 300000).unref();
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error();
    redirect = 'http://127.0.0.1:' + addr.port + '/auth/callback';
    const params = new URLSearchParams({
      client_id: saved?.client || 'dynamic_agent_client',
      ...(!saved && { agent_name_hint: 'AI Studio' }),
      ext_agent_host_id: host,
      response_type: 'code',
      redirect_uri: redirect,
      scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
      resource,
      state,
      nonce,
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    });
    return { url: issuer + '/api/accounts/authorize?' + params };
  }
  async session(id: string, force = false) {
    return this.serial(id, async () => {
      let r = this.settings.registration(id);
      if (this.closing.has(id) || !r.refresh || !r.access) throw new BadRequestException('请重新登录');
      if (force || (r.expires || 0) < Date.now() + 90000) {
        r = await exchange({ grant_type: 'refresh_token', client_id: r.client, refresh_token: r.refresh }, r);
        this.settings.savePlan(r, id);
      }
      if (force) this.settings.savePlan(r, id, await catalog(r));
      return r;
    });
  }
  async logout(id: string) {
    this.closing.add(id);
    for (const controller of this.active.get(id) || []) controller.abort();
    this.onModuleDestroy();
    try {
      return await this.serial(id, async () => {
        const { client, email, sub, refresh } = this.settings.registration(id);
        this.settings.savePlan({ client, email, sub }, id);
        if (!refresh) return;
        for (let i = 0; i < 2; i++) {
          try {
            const config = (await (await remote(issuer + '/.well-known/openid-configuration')).json()) as {
              revocation_endpoint: string;
            };
            if (new URL(config.revocation_endpoint).origin !== issuer) throw new Error();
            await remote(config.revocation_endpoint, {
              method: 'POST',
              body: new URLSearchParams({ client_id: client, token: refresh, token_type_hint: 'refresh_token' }),
            });
            return;
          } catch {
            if (!i) await delay(500);
          }
        }
        throw new BadGatewayException('本机已退出，远端撤销未确认，请在 ChatGPT 设置中断开连接');
      });
    } finally {
      this.closing.delete(id);
    }
  }
  async *stream(id: string, model: string, messages: Message[], signal: AbortSignal, json = false) {
    const r = await this.session(id);
    const input = messages.map((m) => ({
      role: m.role === 'system' ? 'developer' : m.role,
      content:
        typeof m.content === 'string'
          ? m.content
          : m.content.map((p) =>
              p.type === 'image_url'
                ? { type: 'input_image', image_url: p.image_url?.url }
                : { type: 'input_text', text: p.text },
            ),
    }));
    const controller = new AbortController();
    const running = this.active.get(id) || new Set<AbortController>();
    this.active.set(id, running);
    running.add(controller);
    try {
      const response = await remote(resource + '/responses', {
        method: 'POST',
        signal: AbortSignal.any([signal, controller.signal, AbortSignal.timeout(300000)]),
        headers: { Authorization: 'Bearer ' + r.access, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          input,
          store: false,
          stream: true,
          ...(json && { text: { format: { type: 'json_object' } } }),
        }),
      });
      if (response.body)
        for await (const data of readSseData(response.body)) {
          if (data === '[DONE]') break;
          const event = JSON.parse(data);
          if (event.type === 'response.completed') return;
          if (event.type === 'response.output_text.delta') yield String(event.delta);
          if (['response.failed', 'response.incomplete', 'error'].includes(event.type)) break;
        }
      throw new BadGatewayException('ChatGPT 未完成响应');
    } finally {
      running.delete(controller);
      if (!running.size) this.active.delete(id);
    }
  }
}
