import { BadGatewayException, BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { CostService } from '../cost/cost.service';
import { ModelSettings } from '../llm/model-settings';
import type {
  ExplainerAvatarLocalStatus,
  ExplainerAvatarModel,
  ExplainerAvatarModelInfo,
  ExplainerAvatarStatus,
  LocalAvatarModel,
} from './explainer.types';

const MAX_VIDEO_BYTES = 96 * 1024 * 1024;
const MAX_JSON_BYTES = 262_144;
const DEFAULT_KLING_AVATAR_PROMPT =
  'Natural presenter speaking clearly to the camera with subtle head movement and authentic facial expressions.';

export type CloudAvatarModel = Exclude<ExplainerAvatarModel, LocalAvatarModel | 'colab_latentsync'>;

const LOCAL_LATENTSYNC_REPO = 'mlpupil/latentsync-1.6-mlx';

export const MISSING_LOCAL_LATENTSYNC = {
  available: false,
  cached: false,
  modelRepo: LOCAL_LATENTSYNC_REPO,
  reason: '执行引擎未提供本地 LatentSync 状态，请检查引擎版本和连接并刷新。',
};

export const DEFAULT_LOCAL_AVATAR_STATUS: ExplainerAvatarLocalStatus = {
  available: false,
  cached: false,
  modelRepo: 'mlx-community/MuseTalk-1.5-fp16',
  hasDefaultPortrait: false,
  hasDefaultBaseVideo: false,
};

export const LOCAL_AVATAR_MODEL_SPEC: ExplainerAvatarModelInfo = {
  id: 'local_musetalk',
  provider: 'local',
  label: '本地 MuseTalk 1.5 MLX（免费 · 离线真对口型）',
  endpoint: 'local/mlx-community/MuseTalk-1.5-fp16',
  pricePerSecUsd: 0,
  maxDurationSec: 600,
  description: '在 Apple Silicon 上本地离线运行，支持静态人像照或最长 60 秒的动态底片。',
};

export const LOCAL_LATENTSYNC_MODEL_SPEC: ExplainerAvatarModelInfo = {
  id: 'local_latentsync',
  provider: 'local',
  label: '本地 LatentSync 1.6 MLX',
  endpoint: `local/${LOCAL_LATENTSYNC_REPO}`,
  pricePerSecUsd: 0,
  maxDurationSec: 60,
  description: '在 Apple Silicon 上本地运行，需动态底片，单段原始配音最长 60 秒。',
};

export const COLAB_AVATAR_MODEL_SPEC: ExplainerAvatarModelInfo = {
  id: 'colab_latentsync',
  provider: 'colab',
  label: 'LatentSync 1.6（Google Colab）',
  endpoint: 'ByteDance/LatentSync-1.6',
  pricePerSecUsd: 0,
  maxDurationSec: 60,
  description: '在个人 Colab A100/L4 上运行 512×512 时序扩散对口型（建议使用 1080p 闭嘴自然微动底片），单段最长 60 秒。',
};

interface AvatarModelSpec extends ExplainerAvatarModelInfo {
  id: CloudAvatarModel;
  provider: 'cloud';
  queuePrefix: string;
  costProvider: string;
}

export const AVATAR_MODEL_SPECS: Readonly<Record<CloudAvatarModel, AvatarModelSpec>> = {
  kling_avatar_v2_std: {
    id: 'kling_avatar_v2_std',
    provider: 'cloud',
    label: '云端备选 · Kling AI Avatar v2（标准版 · 性价比）',
    endpoint: 'fal-ai/kling-video/ai-avatar/v2/standard',
    queuePrefix: 'fal-ai/kling-video',
    costProvider: 'kling',
    pricePerSecUsd: 0.056,
    maxDurationSec: 300,
    description: '单段最长支持 5 分钟，口型自然且性价比高，适合全身/复杂肢体出镜。',
  },
  kling_avatar_v2_pro: {
    id: 'kling_avatar_v2_pro',
    provider: 'cloud',
    label: '云端备选 · Kling AI Avatar v2 Pro（高精度表情）',
    endpoint: 'fal-ai/kling-video/ai-avatar/v2/pro',
    queuePrefix: 'fal-ai/kling-video',
    costProvider: 'kling',
    pricePerSecUsd: 0.115,
    maxDurationSec: 300,
    description: '面部微表情与唇齿细节更细腻，单段最长支持 5 分钟。',
  },
  omnihuman_v1_5: {
    id: 'omnihuman_v1_5',
    provider: 'cloud',
    label: '云端备选 · ByteDance OmniHuman v1.5（全身/肢体动作）',
    endpoint: 'fal-ai/bytedance/omnihuman/v1.5',
    queuePrefix: 'fal-ai/bytedance',
    costProvider: 'omnihuman',
    pricePerSecUsd: 0.16,
    maxDurationSec: 60,
    description: '字节数字人模型，带自然身体姿态与手势（1080p 限 30s，720p 限 60s）。',
  },
};

export function isLocalAvatarModel(model: unknown): model is LocalAvatarModel {
  return model === 'local_musetalk' || model === 'local_latentsync';
}

export function normalizeAvatarModel(value: unknown): ExplainerAvatarModel | undefined {
  if (typeof value !== 'string') return undefined;
  if (isLocalAvatarModel(value) || value === 'colab_latentsync') return value;
  return Object.hasOwn(AVATAR_MODEL_SPECS, value) ? (value as CloudAvatarModel) : undefined;
}

export function listAvatarModels(): ExplainerAvatarModelInfo[] {
  const cloudModels = (Object.keys(AVATAR_MODEL_SPECS) as CloudAvatarModel[]).map((k) => {
    const spec = AVATAR_MODEL_SPECS[k];
    return {
      id: spec.id,
      provider: spec.provider,
      label: spec.label,
      endpoint: spec.endpoint,
      pricePerSecUsd: spec.pricePerSecUsd,
      maxDurationSec: spec.maxDurationSec,
      description: spec.description,
    };
  });
  return [LOCAL_AVATAR_MODEL_SPEC, LOCAL_LATENTSYNC_MODEL_SPEC, COLAB_AVATAR_MODEL_SPEC, ...cloudModels];
}

async function readBounded(response: Response, limit: number): Promise<Buffer> {
  if (!response.body) throw new BadGatewayException('数字人服务未返回数据体');
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > limit) throw new BadGatewayException('数字人服务返回内容超出体积上限');
        chunks.push(Buffer.from(value));
      }
    }
    return Buffer.concat(chunks, total);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function validateAllowedUrl(raw: unknown, allowHostSuffixes: string[], customOverrideBase?: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new BadGatewayException('数字人服务返回了空地址');
  }
  const parsed = URL.parse(raw.trim());
  if (!parsed || parsed.username || parsed.password) {
    throw new BadGatewayException('数字人服务返回了无效地址');
  }
  if (customOverrideBase) {
    const base = URL.parse(customOverrideBase);
    if (base && parsed.origin === base.origin) return parsed.href;
  }
  if (parsed.protocol !== 'https:' || parsed.port) {
    throw new BadGatewayException('数字人服务返回了不安全地址');
  }
  const hostOk = allowHostSuffixes.some((suffix) =>
    suffix.startsWith('.') ? parsed.hostname.endsWith(suffix) : parsed.hostname === suffix,
  );
  if (!hostOk) {
    throw new BadGatewayException('数字人服务返回了非预期域名');
  }
  return parsed.href;
}

@Injectable()
export class AvatarVideoService {
  private readonly logger = new Logger(AvatarVideoService.name);

  constructor(
    @Optional() private readonly models?: ModelSettings,
    @Optional() private readonly cost?: CostService,
  ) {}

  status(owner: string): ExplainerAvatarStatus {
    const models = listAvatarModels();
    if (!this.models) {
      return {
        configured: false,
        defaultModel: 'local_musetalk',
        local: { ...DEFAULT_LOCAL_AVATAR_STATUS },
        models,
      };
    }
    const grant = this.models.falGrant(owner, 'kling');
    if (!grant) {
      return {
        configured: false,
        defaultModel: 'local_musetalk',
        local: { ...DEFAULT_LOCAL_AVATAR_STATUS },
        models,
      };
    }
    try {
      const resolved = this.models.resolveGrantContext(grant, 'video');
      return {
        configured: true,
        ...(resolved.endpoint?.label && { providerLabel: resolved.endpoint.label }),
        defaultModel: 'local_musetalk',
        local: { ...DEFAULT_LOCAL_AVATAR_STATUS },
        models,
      };
    } catch {
      return {
        configured: false,
        defaultModel: 'local_musetalk',
        local: { ...DEFAULT_LOCAL_AVATAR_STATUS },
        models,
      };
    }
  }

  private resolveFalEndpoint(owner: string, projectId: string, taskId: string): { apiKey: string; queueBase: string; storageBase: string } {
    if (!this.models) {
      throw new BadRequestException('尚未配置 fal.ai 视频密钥，请先在「模型管理」添加任意 fal 视频模型（如 Kling 或 MiniMax H3）');
    }
    const grant = this.models.falGrant(owner, 'kling', { projectId, taskId });
    if (!grant) {
      throw new BadRequestException('尚未配置 fal.ai 视频密钥，请先在「模型管理」添加任意 fal 视频模型（如 Kling 或 MiniMax H3）');
    }
    const resolved = this.models.resolveGrantContext(grant, 'video');
    if (!resolved.endpoint.apiKey || resolved.endpoint.url !== 'https://queue.fal.run') {
      throw new BadRequestException('未找到可用的 fal.ai 视频密钥，请在「模型管理」检查配置');
    }
    const queueBase = (process.env.FAL_QUEUE_BASE_URL?.trim() || 'https://queue.fal.run').replace(/\/+$/, '');
    const storageBase = (process.env.FAL_STORAGE_BASE_URL?.trim() || 'https://rest.alpha.fal.ai').replace(/\/+$/, '');
    return {
      apiKey: resolved.endpoint.apiKey,
      queueBase,
      storageBase,
    };
  }

  private async falFetch(url: string, init: RequestInit, action: string): Promise<Response> {
    const response = await fetch(url, { ...init, redirect: 'error' }).catch((err) => {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw err;
      }
      throw new BadGatewayException(`${action}失败：无法连接 fal.ai 服务`);
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      this.logger.warn(`${action}失败：HTTP ${response.status}`);
      throw new BadGatewayException(`${action}失败（HTTP ${response.status}），请检查 fal.ai 余额与密钥权限`);
    }
    return response;
  }

  private async uploadFalFile(
    apiKey: string,
    storageBase: string,
    fileName: string,
    contentType: string,
    data: Buffer,
    signal: AbortSignal,
  ): Promise<string> {
    const customStorage = process.env.FAL_STORAGE_BASE_URL?.trim();
    const initRes = await this.falFetch(
      `${storageBase}/storage/upload/initiate?storage_type=fal-cdn-v3`,
      {
        method: 'POST',
        headers: { Authorization: `Key ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ file_name: fileName, content_type: contentType }),
        signal,
      },
      '初始化数字人素材上传',
    );
    const parsed = JSON.parse((await readBounded(initRes, 65_536)).toString('utf8')) as {
      upload_url?: unknown;
      file_url?: unknown;
    };
    if (typeof parsed.upload_url !== 'string' || typeof parsed.file_url !== 'string') {
      throw new BadGatewayException('fal.ai 素材上传初始化返回格式异常');
    }
    const uploadParsed = URL.parse(parsed.upload_url);
    if (!uploadParsed || uploadParsed.username || uploadParsed.password) {
      throw new BadGatewayException('fal.ai 上传地址无效');
    }
    if (!customStorage && (uploadParsed.protocol !== 'https:' || uploadParsed.port)) {
      throw new BadGatewayException('fal.ai 上传地址不安全');
    }
    const fileUrl = validateAllowedUrl(parsed.file_url, ['.fal.media', '.fal.ai'], customStorage);
    await this.falFetch(
      uploadParsed.href,
      {
        method: 'PUT',
        headers: { 'Content-Type': contentType },
        body: new Uint8Array(data),
        signal,
      },
      '上传数字人参考素材',
    );
    return fileUrl;
  }

  async generate(
    owner: string,
    opts: {
      portraitPng: Buffer;
      audioWav: Buffer;
      durationSec: number;
      model: ExplainerAvatarModel;
      prompt?: string;
      projectId: string;
      segId: string;
      signal?: AbortSignal;
    },
  ): Promise<{ video: Buffer; endpoint: string; model: ExplainerAvatarModel }> {
    if (isLocalAvatarModel(opts.model)) {
      throw new BadRequestException('本地数字分身模型请走本机推理管线');
    }
    if (opts.model === 'colab_latentsync') {
      throw new BadRequestException('LatentSync 1.6 需通过 Colab 会话生成');
    }
    const spec = AVATAR_MODEL_SPECS[opts.model];
    if (!spec) {
      throw new BadRequestException('不支持的云端数字人模型');
    }
    const dur = Math.max(0.5, Number(opts.durationSec) || 1);
    if (dur > spec.maxDurationSec) {
      throw new BadRequestException(
        `当前段落时长 ${dur.toFixed(1)}s 超过 ${spec.label} 单段上限（${spec.maxDurationSec}s），请改选 Kling AI Avatar v2（支持最长 300s）`,
      );
    }

    const taskId = `explainer:avatar:${opts.segId}:${randomUUID().slice(0, 8)}`;
    const { apiKey, queueBase, storageBase } = this.resolveFalEndpoint(owner, opts.projectId, taskId);
    this.cost?.assertWithinBudget(owner, { projectId: opts.projectId, taskId });

    const signal = opts.signal
      ? AbortSignal.any([opts.signal, AbortSignal.timeout(480_000)])
      : AbortSignal.timeout(480_000);

    const [imageUrl, audioUrl] = await Promise.all([
      this.uploadFalFile(apiKey, storageBase, 'avatar.png', 'image/png', opts.portraitPng, signal),
      this.uploadFalFile(apiKey, storageBase, `${opts.segId}.wav`, 'audio/wav', opts.audioWav, signal),
    ]);

    const cleanPrompt = typeof opts.prompt === 'string' ? opts.prompt.trim().slice(0, 500) : '';
    const inputPayload: Record<string, unknown> =
      spec.id === 'omnihuman_v1_5'
        ? {
            image_url: imageUrl,
            audio_url: audioUrl,
            resolution: dur > 28 ? '720p' : '1080p',
            ...(cleanPrompt && { prompt: cleanPrompt }),
          }
        : {
            image_url: imageUrl,
            audio_url: audioUrl,
            prompt: cleanPrompt || DEFAULT_KLING_AVATAR_PROMPT,
          };

    const headers = { Authorization: `Key ${apiKey}`, 'Content-Type': 'application/json' };
    const submittedRes = await this.falFetch(
      `${queueBase}/${spec.endpoint}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(inputPayload),
        signal,
      },
      `提交数字分身任务（${spec.id}）`,
    );
    const submitted = JSON.parse((await readBounded(submittedRes, 65_536)).toString('utf8')) as {
      request_id?: unknown;
      status_url?: unknown;
      response_url?: unknown;
    };
    const requestId = typeof submitted.request_id === 'string' ? submitted.request_id : '';
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(requestId)) {
      throw new BadGatewayException('fal.ai 未返回有效任务 ID');
    }

    const customQueue = process.env.FAL_QUEUE_BASE_URL?.trim();
    const fallbackBase = `${queueBase}/${spec.queuePrefix}/requests/${requestId}`;
    const statusUrl =
      typeof submitted.status_url === 'string' && submitted.status_url
        ? validateAllowedUrl(submitted.status_url, ['queue.fal.run'], customQueue)
        : `${fallbackBase}/status`;
    const responseUrl =
      typeof submitted.response_url === 'string' && submitted.response_url
        ? validateAllowedUrl(submitted.response_url, ['queue.fal.run'], customQueue)
        : fallbackBase;

    for (;;) {
      const statusRes = await this.falFetch(statusUrl, { headers, signal }, '查询数字分身生成进度');
      const statusJson = JSON.parse((await readBounded(statusRes, 65_536)).toString('utf8')) as {
        status?: unknown;
      };
      if (statusJson.status === 'COMPLETED') break;
      if (statusJson.status !== 'IN_QUEUE' && statusJson.status !== 'IN_PROGRESS') {
        this.logger.warn(`数字分身生成中断：model=${spec.endpoint} status=${String(statusJson.status)}`);
        throw new BadGatewayException('数字分身视频生成未完成，请稍后重试');
      }
      await delay(3000, undefined, { signal });
    }

    const resultRes = await this.falFetch(responseUrl, { headers, signal }, '获取数字分身视频结果');
    const resultJson = JSON.parse((await readBounded(resultRes, MAX_JSON_BYTES)).toString('utf8')) as {
      video?: { url?: unknown };
    };
    const videoUrl = validateAllowedUrl(
      resultJson.video?.url,
      ['.fal.media', '.fal.ai'],
      process.env.FAL_STORAGE_BASE_URL?.trim() || customQueue,
    );
    const videoRes = await this.falFetch(videoUrl, { signal }, '下载数字分身视频');
    const videoData = await readBounded(videoRes, MAX_VIDEO_BYTES);
    if (videoData.length < 12 || videoData.subarray(4, 8).toString('ascii') !== 'ftyp') {
      throw new BadGatewayException('fal.ai 返回的数字分身文件不是有效 MP4');
    }

    this.cost?.recordVideoUsage({
      context: { owner, projectId: opts.projectId, taskId },
      kind: 'video',
      provider: spec.costProvider,
      model: spec.endpoint,
      videoSec: Math.max(1, dur),
    });

    return {
      video: videoData,
      endpoint: spec.endpoint,
      model: spec.id,
    };
  }
}
