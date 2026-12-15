import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ModelSettings } from '../llm/model-settings';
import type { VolcengineVoiceStatus } from './explainer.types';

const VOLCENGINE_TTS_ENDPOINT = 'https://openspeech.bytedance.com/api/v1/tts';
const VOLCENGINE_TTS_V3_ENDPOINT = 'https://openspeech.bytedance.com/api/v3/tts/unidirectional';
const DEFAULT_CLUSTER = 'volcano_icl';

function sanitizeUpstreamMessage(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/Bearer[;\s]+\S+/gi, '')
    .replace(/\b[A-Za-z0-9._-]{24,}\b/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 96);
}

function formatVolcengineFailure(httpStatus: number | null, rawBody: string): { code: string; message: string } {
  let code = '';
  let rawMsg = '';
  for (const rawLine of rawBody.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('data:')) line = line.slice(5).trim();
    if (!line || line === '[DONE]') continue;
    try {
      const parsed = JSON.parse(line) as {
        code?: unknown;
        message?: unknown;
        header?: { code?: unknown; message?: unknown };
      };
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rawCode = parsed.code ?? parsed.header?.code;
        if (typeof rawCode === 'number' || typeof rawCode === 'string') code = String(rawCode).trim();
        const msgCandidate = parsed.message ?? parsed.header?.message;
        if (typeof msgCandidate === 'string') rawMsg = msgCandidate;
        break;
      }
    } catch {
      // 非 JSON 行忽略
    }
  }

  const cleanMsg = sanitizeUpstreamMessage(rawMsg);
  let hint = '';
  if (code === '45000010' || code === '3001' || httpStatus === 401 || httpStatus === 403) {
    hint = '鉴权失败：请检查 API Key / Access Token 是否有效，以及所选 1.0/2.0 服务商是否匹配';
  } else if (code === '55000000' || /resource\s*id\s*is\s*mismatched/i.test(rawMsg)) {
    hint = 'Resource ID 与音色版本不匹配（声音复刻 2.0 请用 seed-icl-2.0）';
  } else if (/speaker/i.test(rawMsg)) {
    hint = '请确认 Speaker ID 是否正确且已在控制台完成复刻';
  } else if (code === '3010' || httpStatus === 429 || /quota/i.test(rawMsg)) {
    hint = '字数额度不足或请求频率超限';
  }

  const parts = [
    httpStatus !== null ? `HTTP ${httpStatus}` : '',
    code ? `code=${code}` : '',
    hint || cleanMsg,
  ].filter(Boolean);
  const message = parts.length ? `火山引擎声音合成失败（${parts.join(' · ')}）` : '火山引擎声音合成失败';
  return { code: code || 'unknown', message };
}

async function readErrorSnippet(response: Response, limit = 4096): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (total < limit) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      const take = value.subarray(0, limit - total);
      chunks.push(Buffer.from(take));
      total += take.byteLength;
    }
  } catch {
    return '';
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

function pcm16MonoToWav(pcm: Buffer, sampleRate = 24000): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

interface StoredVolcengineConfig {
  id: string;
  appId: string;
  secret: string;
  cluster: string;
  speakerId: string;
  updatedAt: string;
}

interface ResolvedCredentials {
  source: 'model' | 'user' | 'env';
  apiVersion: 'v1' | 'v3';
  appId: string;
  accessToken: string;
  cluster: string;
  speakerId: string;
  speedRatio: number;
}

function maskAppId(appId: string): string {
  const trimmed = appId.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 4) return '*'.repeat(trimmed.length);
  if (trimmed.length <= 8) return `${trimmed.slice(0, 2)}***${trimmed.slice(-2)}`;
  return `${trimmed.slice(0, 3)}***${trimmed.slice(-3)}`;
}

function cleanField(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

@Injectable()
export class VolcengineTtsService {
  private readonly logger = new Logger(VolcengineTtsService.name);

  constructor(@Optional() private readonly models?: ModelSettings) {}

  private get dir(): string {
    return process.env.VOLCENGINE_VOICE_DIR || 'data/explainer-voice';
  }

  private fileOf(owner: string): string {
    if (!/^(local|[a-f0-9]{64})$/.test(owner)) throw new NotFoundException();
    return join(this.dir, `${owner}.json`);
  }

  private master(): Buffer {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = join(this.dir, '.key');
    try {
      writeFileSync(file, randomBytes(32), { mode: 0o600, flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    return readFileSync(file);
  }

  private seal(owner: string, recordId: string, token: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.master(), iv);
    cipher.setAAD(Buffer.from(`volcengine:${owner}:${recordId}`));
    const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
  }

  private open(owner: string, record: StoredVolcengineConfig): string {
    const packed = Buffer.from(record.secret, 'base64url');
    if (packed.length < 29) {
      throw new BadRequestException('火山引擎声音复刻凭据已损坏，请重新保存');
    }
    const decipher = createDecipheriv('aes-256-gcm', this.master(), packed.subarray(0, 12));
    decipher.setAAD(Buffer.from(`volcengine:${owner}:${record.id}`));
    decipher.setAuthTag(packed.subarray(12, 28));
    return Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString('utf8');
  }

  private loadUserConfig(owner: string): StoredVolcengineConfig | null {
    const file = this.fileOf(owner);
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      const r = parsed as Partial<StoredVolcengineConfig>;
      if (!r.id || !r.appId || !r.secret || !r.speakerId) return null;
      return {
        id: String(r.id),
        appId: String(r.appId),
        secret: String(r.secret),
        cluster: cleanField(r.cluster, 64) || DEFAULT_CLUSTER,
        speakerId: String(r.speakerId),
        updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : '',
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  private envConfig(): ResolvedCredentials | null {
    const appId = cleanField(process.env.VOLCENGINE_TTS_APP_ID, 128);
    const accessToken = cleanField(process.env.VOLCENGINE_TTS_ACCESS_TOKEN, 512);
    const speakerId = cleanField(process.env.VOLCENGINE_TTS_SPEAKER_ID, 128);
    const resourceId = cleanField(process.env.VOLCENGINE_TTS_RESOURCE_ID, 64);
    const rawVer = cleanField(process.env.VOLCENGINE_TTS_API_VERSION, 16);
    const apiVersion: 'v1' | 'v3' =
      rawVer === 'v3' || (!rawVer && resourceId.startsWith('seed-icl-2')) ? 'v3' : 'v1';
    const cluster = resourceId || cleanField(process.env.VOLCENGINE_TTS_CLUSTER, 64) || DEFAULT_CLUSTER;
    if (!appId || !accessToken || !speakerId) return null;
    return { source: 'env', apiVersion, appId, accessToken, cluster, speakerId, speedRatio: 1.0 };
  }

  private defaultCluster(): string {
    return cleanField(process.env.VOLCENGINE_TTS_CLUSTER, 64) || DEFAULT_CLUSTER;
  }

  private resolveFromModels(owner: string, profileId?: string): ResolvedCredentials | null {
    const ep = this.models?.endpoint(owner, 'voice', profileId);
    if (!ep || (ep.provider !== 'volcengineVoice2' && ep.provider !== 'volcengineVoice1')) {
      return null;
    }
    const apiVersion: 'v1' | 'v3' = ep.provider === 'volcengineVoice2' ? 'v3' : 'v1';
    const appId = ep.appId?.trim() || '';
    const speakerId = ep.speakerId?.trim() || '';
    const accessToken = ep.apiKey?.trim() || '';
    if (!speakerId || !accessToken || (apiVersion === 'v1' && !appId)) return null;
    return {
      source: 'model',
      apiVersion,
      appId,
      accessToken,
      cluster: ep.model || (apiVersion === 'v3' ? 'seed-icl-2.0' : DEFAULT_CLUSTER),
      speakerId,
      speedRatio: typeof ep.speedRatio === 'number' ? ep.speedRatio : 1.0,
    };
  }

  private resolveCredentials(owner: string, profileId?: string): ResolvedCredentials | null {
    if (profileId) {
      const target = this.resolveFromModels(owner, profileId);
      if (!target) {
        throw new BadRequestException('该火山声音配置不完整，请检查 Speaker ID 与凭据');
      }
      return target;
    }
    const fromModels = this.resolveFromModels(owner);
    if (fromModels) return fromModels;
    const userCfg = this.loadUserConfig(owner);
    if (userCfg) {
      const accessToken = this.open(owner, userCfg);
      if (accessToken) {
        return {
          source: 'user',
          apiVersion: 'v1',
          appId: userCfg.appId,
          accessToken,
          cluster: userCfg.cluster || DEFAULT_CLUSTER,
          speakerId: userCfg.speakerId,
          speedRatio: 1.0,
        };
      }
    }
    return this.envConfig();
  }

  status(owner: string): VolcengineVoiceStatus {
    const ep = this.models?.endpoint(owner, 'voice');
    if (
      ep &&
      (ep.provider === 'volcengineVoice2' || ep.provider === 'volcengineVoice1') &&
      ep.speakerId &&
      (ep.provider === 'volcengineVoice2' || ep.appId)
    ) {
      return {
        configured: true,
        source: 'user',
        ...(ep.appId && { appIdMasked: maskAppId(ep.appId) }),
        cluster: ep.model || DEFAULT_CLUSTER,
        speakerId: ep.speakerId,
      };
    }
    const userCfg = this.loadUserConfig(owner);
    if (userCfg) {
      return {
        configured: true,
        source: 'user',
        appIdMasked: maskAppId(userCfg.appId),
        cluster: userCfg.cluster || DEFAULT_CLUSTER,
        speakerId: userCfg.speakerId,
      };
    }
    const envCfg = this.envConfig();
    if (envCfg) {
      return {
        configured: true,
        source: 'env',
        appIdMasked: maskAppId(envCfg.appId),
        cluster: envCfg.cluster,
        speakerId: envCfg.speakerId,
      };
    }
    return {
      configured: false,
      source: 'none',
      cluster: this.defaultCluster(),
    };
  }

  save(owner: string, body: unknown): VolcengineVoiceStatus {
    const file = this.fileOf(owner);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException('请求体格式不正确');
    }
    const f = body as Record<string, unknown>;
    const appId = cleanField(f.appId, 128);
    const accessToken = cleanField(f.accessToken, 512);
    const speakerId = cleanField(f.speakerId, 128);
    const cluster = cleanField(f.cluster, 64) || DEFAULT_CLUSTER;

    if (!appId || !/^[\x21-\x7e]{1,128}$/.test(appId)) {
      throw new BadRequestException('请填写有效的火山引擎 AppID');
    }
    if (!accessToken || !/^[\x21-\x7e]{1,512}$/.test(accessToken)) {
      throw new BadRequestException('请填写有效的火山引擎 Access Token');
    }
    if (!speakerId || !/^[\x21-\x7e]{1,128}$/.test(speakerId)) {
      throw new BadRequestException('请填写有效的火山引擎 Speaker ID');
    }
    if (!/^[\x21-\x7e]{1,64}$/.test(cluster)) {
      throw new BadRequestException('Cluster 格式不正确');
    }

    const recordId = randomUUID();
    const secret = this.seal(owner, recordId, accessToken);
    const record: StoredVolcengineConfig = {
      id: recordId,
      appId,
      secret,
      cluster,
      speakerId,
      updatedAt: new Date().toISOString(),
    };

    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, file);

    return this.status(owner);
  }

  remove(owner: string): VolcengineVoiceStatus {
    const file = this.fileOf(owner);
    try {
      unlinkSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return this.status(owner);
  }

  async synthesize(
    owner: string,
    text: string,
    opts?: { speedRatio?: number; profileId?: string; signal?: AbortSignal },
  ): Promise<Buffer> {
    const creds = this.resolveCredentials(owner, opts?.profileId);
    if (!creds) {
      throw new BadRequestException('尚未配置火山引擎声音复刻凭据');
    }
    const cleanText = typeof text === 'string' ? text.trim() : '';
    if (!cleanText) {
      throw new BadRequestException('合成文本不能为空');
    }
    const rawSpeed = opts?.speedRatio;
    const speedRatio =
      typeof rawSpeed === 'number' && Number.isFinite(rawSpeed) && rawSpeed >= 0.5 && rawSpeed <= 2.0
        ? rawSpeed
        : creds.speedRatio >= 0.5 && creds.speedRatio <= 2.0
          ? creds.speedRatio
          : 1.0;

    if (creds.apiVersion === 'v3') {
      return this.synthesizeV3(owner, cleanText, creds, speedRatio, opts?.signal);
    }
    return this.synthesizeV1(owner, cleanText, creds, speedRatio, opts?.signal);
  }

  private async synthesizeV1(
    owner: string,
    cleanText: string,
    creds: ResolvedCredentials,
    speedRatio: number,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    let response: Response;
    try {
      response = await fetch(VOLCENGINE_TTS_ENDPOINT, {
        method: 'POST',
        redirect: 'error',
        signal: signal ?? AbortSignal.timeout(30_000),
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer;${creds.accessToken}`,
        },
        body: JSON.stringify({
          app: {
            appid: creds.appId,
            token: creds.accessToken,
            cluster: creds.cluster,
          },
          user: {
            uid: owner,
          },
          audio: {
            voice_type: creds.speakerId,
            encoding: 'wav',
            speed_ratio: speedRatio,
          },
          request: {
            reqid: randomUUID(),
            text: cleanText,
            text_type: 'plain',
            operation: 'query',
          },
        }),
      });
    } catch {
      this.logger.warn('火山引擎 TTS 网络请求失败');
      throw new BadGatewayException('火山引擎声音合成服务暂不可用');
    }

    if (!response.ok) {
      const bodyText = await readErrorSnippet(response);
      const failure = formatVolcengineFailure(response.status, bodyText);
      this.logger.warn(`火山引擎 TTS 调用失败：HTTP ${response.status} code=${failure.code}`);
      throw new BadGatewayException(failure.message);
    }

    let rawJsonText: string;
    let json: Record<string, unknown>;
    try {
      rawJsonText = await response.text();
      const parsed = JSON.parse(rawJsonText) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('invalid');
      }
      json = parsed as Record<string, unknown>;
    } catch {
      this.logger.warn('火山引擎 TTS 响应格式异常');
      throw new BadGatewayException('火山引擎声音合成响应格式异常');
    }

    if (json.code !== 3000 || typeof json.data !== 'string' || !json.data) {
      const failure = formatVolcengineFailure(null, rawJsonText);
      this.logger.warn(`火山引擎 TTS 业务失败：code=${failure.code}`);
      throw new BadGatewayException(failure.message);
    }

    const audioBuf = Buffer.from(json.data, 'base64');
    if (!audioBuf.length) {
      throw new BadGatewayException('火山引擎返回空音频数据');
    }
    return audioBuf;
  }

  private async synthesizeV3(
    owner: string,
    cleanText: string,
    creds: ResolvedCredentials,
    speedRatio: number,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    const payload = JSON.stringify({
      user: { uid: owner },
      req_params: {
        text: cleanText,
        speaker: creds.speakerId,
        audio_params: {
          format: 'pcm',
          sample_rate: 24000,
          speech_rate: Math.max(-50, Math.min(100, Math.round((speedRatio - 1) * 100))),
        },
      },
    });
    const sendV3 = (authHeaders: Record<string, string>) =>
      fetch(VOLCENGINE_TTS_V3_ENDPOINT, {
        method: 'POST',
        redirect: 'error',
        signal: signal ?? AbortSignal.timeout(45_000),
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders,
          'X-Api-Resource-Id': creds.cluster,
          'X-Api-Request-Id': randomUUID(),
        },
        body: payload,
      });

    let response: Response;
    try {
      response = await sendV3({ 'X-Api-Key': creds.accessToken });
      if ((response.status === 401 || response.status === 403) && creds.appId) {
        await response.body?.cancel().catch(() => undefined);
        response = await sendV3({
          'X-Api-App-Key': creds.appId,
          'X-Api-Access-Key': creds.accessToken,
        });
      }
    } catch {
      this.logger.warn('火山引擎 TTS 网络请求失败');
      throw new BadGatewayException('火山引擎声音合成服务暂不可用');
    }

    if (!response.ok) {
      const bodyText = await readErrorSnippet(response);
      const failure = formatVolcengineFailure(response.status, bodyText);
      this.logger.warn(`火山引擎 TTS 调用失败：HTTP ${response.status} code=${failure.code}`);
      throw new BadGatewayException(failure.message);
    }

    let rawText: string;
    try {
      rawText = await response.text();
    } catch {
      this.logger.warn('火山引擎 TTS 响应格式异常');
      throw new BadGatewayException('火山引擎声音合成响应格式异常');
    }

    const pcmChunks: Buffer[] = [];
    for (const rawLine of rawText.split(/\r?\n/)) {
      let line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('data:')) line = line.slice(5).trim();
      if (!line || line === '[DONE]') continue;
      let chunk: Record<string, unknown>;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('invalid');
        }
        chunk = parsed as Record<string, unknown>;
      } catch {
        this.logger.warn('火山引擎 TTS v3 响应格式异常');
        throw new BadGatewayException('火山引擎声音合成响应格式异常');
      }
      const code = chunk.code;
      if (code === 0 && typeof chunk.data === 'string' && chunk.data) {
        pcmChunks.push(Buffer.from(chunk.data, 'base64'));
      } else if (code === 20000000) {
        break;
      } else if (typeof code === 'number' && code !== 0) {
        const failure = formatVolcengineFailure(null, line);
        this.logger.warn(`火山引擎 TTS 业务失败：code=${failure.code}`);
        throw new BadGatewayException(failure.message);
      }
    }

    if (!pcmChunks.length) {
      throw new BadGatewayException('火山引擎返回空音频数据');
    }
    return pcm16MonoToWav(Buffer.concat(pcmChunks), 24000);
  }
}
