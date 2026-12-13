import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { VolcengineVoiceStatus } from './explainer.types';

const VOLCENGINE_TTS_ENDPOINT = 'https://openspeech.bytedance.com/api/v1/tts';
const DEFAULT_CLUSTER = 'volcano_icl';

interface StoredVolcengineConfig {
  id: string;
  appId: string;
  secret: string;
  cluster: string;
  speakerId: string;
  updatedAt: string;
}

interface ResolvedCredentials {
  source: 'user' | 'env';
  appId: string;
  accessToken: string;
  cluster: string;
  speakerId: string;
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
    const cluster = cleanField(process.env.VOLCENGINE_TTS_CLUSTER, 64) || DEFAULT_CLUSTER;
    if (!appId || !accessToken || !speakerId) return null;
    return { source: 'env', appId, accessToken, cluster, speakerId };
  }

  private defaultCluster(): string {
    return cleanField(process.env.VOLCENGINE_TTS_CLUSTER, 64) || DEFAULT_CLUSTER;
  }

  private resolveCredentials(owner: string): ResolvedCredentials | null {
    const userCfg = this.loadUserConfig(owner);
    if (userCfg) {
      const accessToken = this.open(owner, userCfg);
      if (accessToken) {
        return {
          source: 'user',
          appId: userCfg.appId,
          accessToken,
          cluster: userCfg.cluster || DEFAULT_CLUSTER,
          speakerId: userCfg.speakerId,
        };
      }
    }
    return this.envConfig();
  }

  status(owner: string): VolcengineVoiceStatus {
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
    opts?: { speedRatio?: number; signal?: AbortSignal },
  ): Promise<Buffer> {
    const creds = this.resolveCredentials(owner);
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
        : 1.0;

    let response: Response;
    try {
      response = await fetch(VOLCENGINE_TTS_ENDPOINT, {
        method: 'POST',
        redirect: 'error',
        signal: opts?.signal ?? AbortSignal.timeout(30_000),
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
      await response.body?.cancel().catch(() => undefined);
      this.logger.warn(`火山引擎 TTS 调用失败：HTTP ${response.status}`);
      throw new BadGatewayException(`火山引擎声音合成失败（HTTP ${response.status}）`);
    }

    let json: Record<string, unknown>;
    try {
      const parsed = (await response.json()) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('invalid');
      }
      json = parsed as Record<string, unknown>;
    } catch {
      this.logger.warn('火山引擎 TTS 响应格式异常');
      throw new BadGatewayException('火山引擎声音合成响应格式异常');
    }

    if (json.code !== 3000 || typeof json.data !== 'string' || !json.data) {
      const codeStr = typeof json.code === 'number' || typeof json.code === 'string' ? String(json.code) : 'unknown';
      this.logger.warn(`火山引擎 TTS 业务失败：code=${codeStr}`);
      throw new BadGatewayException(`火山引擎声音合成未成功（code=${codeStr}）`);
    }

    const audioBuf = Buffer.from(json.data, 'base64');
    if (!audioBuf.length) {
      throw new BadGatewayException('火山引擎返回空音频数据');
    }
    return audioBuf;
  }
}
