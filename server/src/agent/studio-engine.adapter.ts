import { BadGatewayException, BadRequestException, ConflictException, Injectable, Logger, NotFoundException, Optional, PayloadTooLargeException } from '@nestjs/common';
import { ModelSettings, type GrantContext } from '../llm/model-settings';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type {
  ExplainerAspectRatio,
  ExplainerAvatarLocalStatus,
  ExplainerCalloutBox,
  ExplainerChapter,
  ExplainerCoverDesign,
  ExplainerCovers,
  ExplainerFormatPreset,
  ExplainerGraphLayout,
  ExplainerGraphNode,
  ExplainerPackSummary,
  ExplainerSubtitle,
  FlowLayout,
  FlowShotAlignment,
  PresentationStyle,
  SpeechBeat,
  SpeechCue,
  ExplainerThemeAccent,
  LocalAvatarOptions,
  LiveTake,
  LiveOptions,
} from '../explainer/explainer.types';
import type { ChannelLanguage, Character, PackagingConfig, SceneReference, SubjectType } from '../vlog/vlog.store';
import {
  ENGINE_STEPS,
  EngineAdapter,
  EngineError,
  EngineHandoff,
  EngineHandoffResult,
  EngineJobRef,
  EngineStep,
  storyboardFileName,
} from './engine-port';

interface ExplainerPackPayload {
  presentationStyle?: PresentationStyle;
  flowStudio?: boolean;
  longForm?: boolean;
  flowNativeVoice?: boolean;
  preserveMix?: boolean;
  title: string;
  topic: string;
  coverTitle: string;
  coverSubtitle: string;
  coverTitleEn?: string;
  coverSubtitleEn?: string;
  highlightEn?: string;
  brandName?: string;
  brandNameEn?: string;
  avatarPreset?: string;
  textStyle?: { font?: string; fontScale?: number; textColor?: string; accentColor?: string };
  coverDesign?: ExplainerCoverDesign;
  publishAvatarUploadId?: string;
  personalTake?: string;
  sourceUrls?: Array<{ title: string; url: string; platform: string }>;
  trimSilence: boolean;
  formatPreset?: ExplainerFormatPreset;
  aspectRatio?: ExplainerAspectRatio;
  themeAccent?: ExplainerThemeAccent;
  chapters?: ExplainerChapter[];
  segments: Array<{
    id: string;
    role: string;
    label: string;
    narration: string;
    visualType: string;
    localPausesShortened?: boolean;
    speechCues?: SpeechCue[];
    subtitles?: ExplainerSubtitle[];
    recordingAsset?: string | null;
    brollAsset?: string | null;
    flowLayout?: FlowLayout;
    flowClips?: Array<{
      shotId: string;
      shotIndex: number;
      beatStart: number;
      beatEnd: number;
      asset: string;
      targetStartSec: number;
      targetEndSec: number;
    }>;
    chapterId?: string;
    pipCamera?: boolean;
    callout?: string;
    calloutBox?: ExplainerCalloutBox;
    screenTask?: string;
    graphLayout?: ExplainerGraphLayout;
    graphNodes?: ExplainerGraphNode[];
    cardKind?: string;
    cardTitle?: string;
    cardMetric?: string;
    cardItems?: string[];
  }>;
}

interface HttpResult {
  ok: boolean;
  status: number;
  /** 仅用于判断「同名已存在」和取出任务 id。调用方不得写入日志。 */
  text: string;
}

export interface EnginePreviewJob {
  id: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  stage: string | null;
  progress: [number, number] | null;
  retryable?: boolean;
  errorKind?: string | null;
}

export interface EngineMediaProbe {
  kind: 'video' | 'image' | 'audio';
  relPath?: string;
  width?: number;
  height?: number;
  durationSec?: number;
  fps?: number;
  bitrateKbps?: number;
  videoCodec?: string | null;
  audioCodec?: string | null;
  audioSampleRate?: number | null;
  hasAudio: boolean;
  sizeBytes: number;
  format?: string;
}

export interface EngineSpecCheckResult {
  passed: boolean;
  needsTranscode: boolean;
  issues: string[];
  warnings: string[];
  metrics: EngineMediaProbe;
}

export interface EngineAdaptedCover {
  relPath: string;
  url: string;
  ratio: string;
  width: number;
  height: number;
  sizeBytes: number;
}

/**
 * studio-engine 控制台的 HTTP 适配器（默认 `http://127.0.0.1:8780`）。
 *
 * 跟 MCP 一样走现成的 `/api/storyboards` 和 `/api/jobs`，不新开引擎协议。
 * 探活用分镜列表而不是 `/api/checks`：后者会去探 ComfyUI / LM Studio，要几秒，不适合每次 handoff。
 * 请求体是分镜表本身，日志只留方法、路径和状态码。
 */
@Injectable()
export class StudioEngineAdapter implements EngineAdapter {
  private readonly logger = new Logger(StudioEngineAdapter.name);

  constructor(private readonly config: ConfigService, @Optional() private readonly models?: ModelSettings) {}

  async characters(scope: string): Promise<Character[]> {
    const result = await this.send('GET', `/api/characters/${scope}`, AbortSignal.timeout(10_000));
    if (!result.ok) throw new BadGatewayException('暂时无法读取角色资产库');
    try {
      const rows: unknown = JSON.parse(result.text);
      if (!Array.isArray(rows)) throw new Error();
      return rows;
    } catch {
      throw new BadGatewayException('角色资产库返回格式不正确');
    }
  }

  async scenes(scope: string): Promise<SceneReference[]> {
    const result = await this.send('GET', `/api/assets/${scope}/scenes`, AbortSignal.timeout(10_000));
    if (!result.ok) throw new BadGatewayException('暂时无法读取场景资产库');
    try {
      const rows: unknown = JSON.parse(result.text);
      if (!Array.isArray(rows)) throw new Error();
      return rows;
    } catch {
      throw new BadGatewayException('场景资产库返回格式不正确');
    }
  }

  /** 仅查本机可用克隆。固定实际参考音频和文本，避免同 ID、同一秒替换素材时误用新版本。 */
  async localFlowCloneVersion(voiceId: string): Promise<string | null> {
    if (!/^[0-9a-f]{32}$/.test(voiceId)) return null;
    const signal = AbortSignal.timeout(10_000);
    try {
      const result = await this.send('GET', '/api/assets/local/voices', signal);
      const rows: unknown = result.ok ? JSON.parse(result.text) : null;
      if (!Array.isArray(rows)) throw new Error();
      const row = rows.find(v => v?.id === voiceId);
      const path = `/files/_assets/local/voices/${voiceId}/ref.wav`;
      if (row?.mode !== 'clone' || typeof row.ref_text !== 'string' || !row.ref_text.trim() ||
          typeof row.ref_audio !== 'string' || row.ref_audio.split('?')[0] !== path) return null;

      // 不直接请求资产返回的 URL，只读取由本机作用域和已校验的音色 ID 构造的路径。
      const response = await fetch(`${this.baseUrl}${path}`, { signal, redirect: 'error' });
      if (response.status !== 200) {
        await response.body?.cancel();
        if (response.status === 404) return null;
        throw new Error();
      }
      const wav = Buffer.from(await response.arrayBuffer());
      if (wav.length <= 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
        return null;
      }
      const audioHex = createHash('sha256').update(wav).digest('hex');
      return createHash('sha256').update(`${audioHex}\n${row.ref_text.trim()}`).digest('hex');
    } catch {
      throw new BadGatewayException('无法核验本机 Flow 克隆音色，请检查本机引擎后重试');
    }
  }

  async createCharacter(scope: string, body: {
    name: string; look: string; background?: string; voice?: string; emotion?: string; subject_type?: SubjectType;
  }): Promise<Character> {
    const result = await this.send('POST', `/api/characters/${scope}`, AbortSignal.timeout(10_000), body);
    if (!result.ok) this.fail('创建角色', result);
    return this.parseJson<Character>(result.text, '创建角色返回格式不正确');
  }

  async generatePortrait(scope: string, roleId: string, view: string, owner: string, costContext?: GrantContext): Promise<{ id: string; status: string }> {
    const result = await this.send('POST', `/api/characters/${scope}/${roleId}/portrait?view=${encodeURIComponent(view)}`,
      AbortSignal.timeout(10_000), {}, this.mediaHeadersWithContext(owner, costContext, 'image'));
    if (!result.ok) this.fail('提交定妆照任务', result);
    return this.parseJson<{ id: string; status: string }>(result.text, '定妆照任务返回格式不正确');
  }

  async characterJobStatus(scope: string, roleId: string, jobId: string): Promise<{ id: string; status: string; retryable?: boolean; errorKind?: string | null } | null> {
    const result = await this.send('GET', `/api/characters/${scope}/${roleId}/jobs/${encodeURIComponent(jobId)}`, AbortSignal.timeout(10_000));
    if (result.status === 404) return null;
    if (!result.ok) this.fail('查询角色任务', result);
    const parsed = this.parseJson<{ id: string; status: string; retryable?: boolean; error_kind?: string | null }>(result.text, '角色任务状态返回格式不正确');
    return {
      id: parsed.id,
      status: parsed.status,
      ...(typeof parsed.retryable === 'boolean' && { retryable: parsed.retryable }),
      ...(parsed.error_kind !== undefined && { errorKind: parsed.error_kind }),
    };
  }

  async createScene(scope: string, body: { name: string; description: string }): Promise<SceneReference> {
    const result = await this.send('POST', `/api/assets/${scope}/scenes`, AbortSignal.timeout(10_000), body);
    if (!result.ok) this.fail('创建场景', result);
    return this.parseJson<SceneReference>(result.text, '创建场景返回格式不正确');
  }

  async generateSceneImage(scope: string, sceneId: string, owner: string, costContext?: GrantContext): Promise<{ id: string; status: string }> {
    const result = await this.send('POST', `/api/assets/${scope}/scenes/${sceneId}/image/generate`,
      AbortSignal.timeout(10_000), undefined, this.mediaHeadersWithContext(owner, costContext, 'image'));
    if (!result.ok) this.fail('提交场景图任务', result);
    return this.parseJson<{ id: string; status: string }>(result.text, '场景图任务返回格式不正确');
  }

  private parseJson<T>(raw: string, message: string): T {
    try { return JSON.parse(raw) as T; }
    catch { throw new BadGatewayException(message); }
  }

  async handoff(input: EngineHandoff, signal: AbortSignal, owner = 'local'): Promise<EngineHandoffResult> {
    const file = storyboardFileName(input.file);
    if (!file || (input.step !== undefined && !ENGINE_STEPS.includes(input.step))) {
      throw new EngineError('engine_rejected');
    }

    const probe = await this.send('GET', '/api/storyboards', signal);
    if (!probe.ok) this.fail('探活', probe);

    const created = await this.send('POST', '/api/storyboards', signal, { file, title: input.title });
    // 引擎没有「有则覆盖」的创建接口：同名 400 时直接 PUT。其它 4xx 不再继续，避免把占位分镜表留下来。
    if (!created.ok && !(created.status === 400 && created.text.includes('已经有同名'))) {
      this.fail('创建分镜表', created);
    }

    const saved = await this.send('PUT', `/api/storyboards/${encodeURIComponent(file)}`, signal, {
      data: input.storyboard,
    });
    if (!saved.ok) this.fail('保存分镜表', saved);

    const job = input.step ? await this.submit(file, input.step, signal, input.requestId, owner) : null;
    return { file, shotCount: input.storyboard.shots.length, job };
  }

  async submitPreview(file: string, requestId: string, signal: AbortSignal, owner = 'local'): Promise<EnginePreviewJob> {
    const result = await this.send('POST', '/api/jobs', signal, { kind: 'run', file, request_id: requestId }, this.mediaHeaders(owner, 'image', 'text'));
    if (!result.ok) this.fail('提交预览', result);
    return this.previewJob(result);
  }

  async replaceVlogShot(file: string, shot: EngineHandoff['storyboard']['shots'][number], signal: AbortSignal) {
    const result = await this.send('PUT', `/api/storyboards/${encodeURIComponent(file)}`, signal, { replacement_shot: shot });
    if (result.status === 409) throw new ConflictException('本期仍有任务，请等结束后再编辑重拍');
    if (!result.ok) this.fail('更新重拍镜头', result);
  }

  async updateVlogOrder(file: string, storyboard: EngineHandoff['storyboard']) {
    const result = await this.send('PUT', `/api/storyboards/${encodeURIComponent(file)}`, AbortSignal.timeout(10000), { vlog_order: storyboard });
    if (result.status === 409) throw new ConflictException('本期仍有任务，请稍后再调整片段');
    if (!result.ok) throw new BadGatewayException('未能更新片段顺序，请重试');
  }

  async updateVlogPackaging(file: string, packaging: PackagingConfig, signal = AbortSignal.timeout(10_000)) {
    const result = await this.send('PUT', `/api/storyboards/${encodeURIComponent(file)}`, signal, { vlog_packaging: packaging });
    if (result.status === 409) throw new ConflictException('本期仍有任务，请稍后再更新成片包装');
    if (!result.ok) this.fail('同步成片包装', result);
  }

  async saveVlogVariant(
    file: string,
    variant: { language: ChannelLanguage; topic: string; lines: string[]; voice?: string; packaging: PackagingConfig },
    signal = AbortSignal.timeout(10_000),
  ) {
    const result = await this.send('PUT', `/api/storyboards/${encodeURIComponent(file)}`, signal, { vlog_variant: variant });
    if (result.status === 409) throw new ConflictException('本期仍有任务，请稍后再生成多语版本');
    if (!result.ok) this.fail('保存多语版本', result);
  }

  async submitVlogVariant(file: string, requestId: string, language: ChannelLanguage, signal: AbortSignal) {
    const result = await this.send('POST', '/api/jobs', signal, {
      kind: 'vlog-variant', file, request_id: requestId, options: { language },
    });
    if (!result.ok) this.fail('提交多语派生任务', result);
    return this.previewJob(result);
  }

  async submitVlog(
    file: string,
    requestId: string,
    shot: number | null,
    redo: boolean,
    signal: AbortSignal,
    owner = 'local',
    prompt?: string,
    costContext?: GrantContext,
  ) {
    const result = await this.send('POST', '/api/jobs', signal, {
      kind: shot === null ? 'vlog-export' : 'vlog-shot', file, request_id: requestId, options: { shot, redo, prompt },
    }, shot === null
      ? this.mediaHeadersWithContext(owner, costContext, 'video')
      : this.mediaHeadersWithContext(owner, costContext, 'image', 'video', 'text'));
    if (!result.ok) this.fail('提交 Vlog', result);
    return this.previewJob(result);
  }

  async opening(file: string, method: string, owner: string, body?: Record<string, unknown> | Buffer, mime?: string) {
    const binary = Buffer.isBuffer(body);
    const response = await fetch(`${this.baseUrl}/api/vlog-opening/${encodeURIComponent(file)}`, {
      method, signal: AbortSignal.timeout(15000), redirect: 'error',
      headers: { ...(body && { 'content-type': binary ? mime! : 'application/json' }),
        ...(body && !Buffer.isBuffer(body) && body.generate === true ? this.mediaHeaders(owner, 'image') : {}) },
      body: binary ? new Uint8Array(body) : body ? JSON.stringify(body) : undefined,
    }).catch(() => { throw new BadGatewayException('首帧服务暂不可用'); });
    if (response.status === 409) throw new ConflictException('本期任务进行中，请完成后再修改首帧');
    if (!response.ok) {
      const failure = await response.json().catch(() => null) as { error?: string } | null;
      throw new BadRequestException(failure?.error || '首帧操作失败');
    }
    return response.json();
  }

  async vlogMedia(file: string, asset: string, signal: AbortSignal, range?: string) {
    const response = await fetch(`${this.baseUrl}/files/agent/${file.slice(0, -5)}/${asset}`, {
      signal, redirect: 'error', headers: range ? { range } : {},
    }).catch(() => { throw new BadGatewayException('执行引擎暂不可用'); });
    if (response.ok || response.status === 416) return response;
    await response.body?.cancel();
    if (response.status === 404) throw new NotFoundException('视频文件不存在');
    throw new BadGatewayException('读取视频失败');
  }

  async previewStatus(id: string, signal: AbortSignal): Promise<EnginePreviewJob | null> {
    const result = await this.send('GET', `/api/jobs/${encodeURIComponent(id)}?lines=0`, signal);
    if (result.status === 404) return null;
    if (!result.ok) this.fail('查询预览', result);
    return this.previewJob(result);
  }

  async deleteProject(file: string, signal: AbortSignal): Promise<void> {
    const result = await this.send('DELETE', `/api/projects/${encodeURIComponent(file)}`, signal);
    if (result.ok) return;
    if (result.status === 409) throw new ConflictException('请先完成或取消任务，再删除项目');
    if (result.status === 400) throw new BadRequestException('引擎无法确认项目素材的归属');
    throw new BadGatewayException('引擎未完成删除，可以重试');
  }

  async removeRole(owner: string, role: string) {
    const result = await this.send('DELETE', `/api/characters/${owner}/${role}`, AbortSignal.timeout(10000));
    if (result.status === 409) throw new ConflictException('角色任务尚未完成');
    if (result.status === 404) throw new NotFoundException('角色不存在');
    if (!result.ok) throw new BadGatewayException('删除角色失败');
  }

  private previewJob(result: HttpResult): EnginePreviewJob {
    const parsed = parseJob(result.text, 'images');
    if (!parsed || !['queued', 'running', 'succeeded', 'failed', 'cancelled'].includes(parsed.status)) {
      // A malformed success response still may mean the job was queued.
      throw new EngineError('engine_unavailable');
    }
    const { stage, progress, retryable, error_kind } = JSON.parse(result.text) as {
      stage: string | null;
      progress: [number, number] | null;
      retryable?: boolean;
      error_kind?: string | null;
    };
    return {
      id: parsed.id,
      status: parsed.status as EnginePreviewJob['status'],
      stage: stage ?? null,
      progress: progress ?? null,
      ...(typeof retryable === 'boolean' && { retryable }),
      ...(error_kind !== undefined && { errorKind: error_kind }),
    };
  }

  private async submit(file: string, step: EngineStep, signal: AbortSignal, requestId: string | undefined, owner: string): Promise<EngineJobRef> {
    const posted = await this.send('POST', '/api/jobs', signal, { ...jobBody(file, step), request_id: requestId },
      step === 'audio' ? {} : this.mediaHeaders(owner, 'image', 'text'));
    if (!posted.ok) this.fail('提交步骤', posted);
    const parsed = parseJob(posted.text, step);
    if (!parsed) throw new EngineError('engine_rejected');
    return parsed;
  }

  private fail(action: string, result: HttpResult): never {
    if (result.status > 0) this.logger.warn(`引擎${action}失败：${result.status}`);
    throw new EngineError(result.status === 0 || result.status === 429 || result.status >= 500 ? 'engine_unavailable' : 'engine_rejected');
  }

  private get baseUrl(): string {
    return (this.config.get<string>('ENGINE_BASE_URL') ?? 'http://127.0.0.1:8780').replace(/\/+$/, '');
  }

  /** 测试通过 ConfigService 把 ENGINE_TIMEOUT_MS 收短。不放进 .env.example，避免多一个要记的运维项。 */
  private get timeoutMs(): number {
    const raw = Number(this.config.get<string>('ENGINE_TIMEOUT_MS') ?? 10_000);
    return Number.isFinite(raw) && raw > 0 ? raw : 10_000;
  }

  falMediaHeaders(owner: string, preferProvider?: string, costContext?: GrantContext) {
    const grant = costContext
      ? this.models?.falGrant(owner, preferProvider, costContext)
      : this.models?.falGrant(owner, preferProvider);
    return grant ? { 'x-studio-video-grant': grant } : {};
  }

  async uploadDanceReference(scope: string, id: string, body: Buffer, mime: string) {
    const response = await fetch(`${this.baseUrl}/api/dance/${scope}/${encodeURIComponent(id)}/reference`, {
      method: 'PUT',
      signal: AbortSignal.timeout(120_000),
      redirect: 'error',
      headers: { 'content-type': mime },
      body: new Uint8Array(body),
    }).catch(() => { throw new BadGatewayException('动作参考视频预处理服务暂不可用'); });
    if (!response.ok) {
      const failure = await response.json().catch(() => null) as { error?: string } | null;
      throw new BadRequestException(failure?.error || '参考视频处理失败');
    }
    return response.json() as Promise<{
      durationSec: number; width: number; height: number; fps: number; hasAudio: boolean;
      warnings: string[];
    }>;
  }

  async uploadDanceFrame(scope: string, id: string, track: 'a', body: Buffer, mime: string) {
    const response = await fetch(`${this.baseUrl}/api/dance/${scope}/${encodeURIComponent(id)}/frame/${track}`, {
      method: 'PUT',
      signal: AbortSignal.timeout(30_000),
      redirect: 'error',
      headers: { 'content-type': mime },
      body: new Uint8Array(body),
    }).catch(() => { throw new BadGatewayException('首帧上传服务暂不可用'); });
    if (response.status === 409) throw new ConflictException('当前有任务正在执行，请完成后再更换首帧');
    if (!response.ok) {
      const failure = await response.json().catch(() => null) as { error?: string } | null;
      throw new BadRequestException(failure?.error || '首帧上传失败');
    }
    return response.json();
  }

  async generateDanceFrame(
    scope: string,
    id: string,
    track: 'a',
    payload: {
      characterId: string;
      sceneId?: string;
      prompt: string;
      useReferenceFirst?: boolean;
      usePortrait?: boolean;
      useScene?: boolean;
      outfitId?: string;
    },
    signal = AbortSignal.timeout(15_000),
    costContext?: GrantContext,
  ): Promise<EnginePreviewJob> {
    const result = await this.send(
      'POST',
      `/api/dance/${scope}/${encodeURIComponent(id)}/frame/${track}/generate`,
      signal,
      payload,
      this.mediaHeadersWithContext(scope, costContext, 'image'),
    );
    if (result.status === 409) throw new ConflictException('当前有首帧生成任务正在执行');
    if (result.status === 400) {
      const msg = (() => { try { return (JSON.parse(result.text) as { error?: string }).error; } catch { return undefined; } })();
      throw new BadRequestException(msg || '无法提交首帧生成任务，请检查参考图与提示词设置');
    }
    if (!result.ok) this.fail('提交首帧生成', result);
    return this.previewJob(result);
  }

  async danceFrameBrief(
    scope: string,
    id: string,
    track: 'a',
    payload: {
      characterId: string;
      sceneId?: string;
      prompt: string;
      useReferenceFirst?: boolean;
      usePortrait?: boolean;
      useScene?: boolean;
      outfitId?: string;
    },
    signal = AbortSignal.timeout(10_000),
  ) {
    const result = await this.send(
      'POST',
      `/api/dance/${scope}/${encodeURIComponent(id)}/frame/${track}/brief`,
      signal,
      payload,
    );
    if (!result.ok) this.fail('读取首帧参考图清单', result);
    return this.parseJson<{
      track: 'a';
      prompt: string;
      targetPath: string;
      references: Array<{
        key: 'reference_first' | 'portrait' | 'outfit' | 'scene';
        index: number;
        label: string;
        purpose: string;
        localPath: string;
      }>;
    }>(result.text, '首帧参考图清单返回格式不正确');
  }

  async listDanceOutfits(
    params: { category?: string; q?: string; offset?: number; limit?: number },
    signal = AbortSignal.timeout(10_000),
  ) {
    const search = new URLSearchParams();
    if (params.category) search.set('category', params.category);
    if (params.q) search.set('q', params.q);
    if (params.offset !== undefined) search.set('offset', String(params.offset));
    if (params.limit !== undefined) search.set('limit', String(params.limit));
    const qs = search.toString();
    const result = await this.send('GET', `/api/dance-outfits${qs ? `?${qs}` : ''}`, signal);
    if (!result.ok) this.fail('读取服装图库', result);
    return this.parseJson<{
      categories: Array<{ name: string; count: number }>;
      total: number;
      offset: number;
      limit: number;
      items: Array<{ id: string; category: string; name: string }>;
    }>(result.text, '服装图库返回格式不正确');
  }

  async danceOutfitImage(id: string, thumb: boolean, signal: AbortSignal) {
    const search = new URLSearchParams({ id });
    if (thumb) search.set('thumb', '1');
    const response = await fetch(`${this.baseUrl}/api/dance-outfits/image?${search.toString()}`, {
      signal,
      redirect: 'error',
    }).catch(() => { throw new BadGatewayException('执行引擎暂不可用'); });
    if (response.ok) return response;
    await response.body?.cancel();
    if (response.status === 400 || response.status === 404) throw new NotFoundException('找不到指定的服装参考图');
    throw new BadGatewayException('读取服装参考图失败');
  }

  async submitDanceMotion(
    scope: string,
    id: string,
    track: 'a',
    payload: { model: string; characterOrientation: 'video' | 'image'; keepOriginalSound: boolean; prompt: string },
    signal = AbortSignal.timeout(15_000),
    costContext?: GrantContext,
  ): Promise<EnginePreviewJob> {
    const headers = this.falMediaHeaders(scope, 'kling', costContext);
    if (!headers['x-studio-video-grant']) {
      throw new BadRequestException('请先在左侧「模型管理」添加并保存一个 fal 视频模型（填写 fal API Key）');
    }
    const result = await this.send(
      'POST',
      `/api/dance/${scope}/${encodeURIComponent(id)}/motion/${track}`,
      signal,
      payload,
      headers,
    );
    if (result.status === 409) throw new ConflictException('当前动作驱动任务正在执行');
    if (result.status === 400) {
      const msg = (() => { try { return (JSON.parse(result.text) as { error?: string }).error; } catch { return undefined; } })();
      throw new BadRequestException(msg || '无法提交动作驱动任务，请确认已上传参考视频和角色首帧');
    }
    if (!result.ok) this.fail('提交动作驱动', result);
    return this.previewJob(result);
  }

  async submitDanceCompose(
    scope: string,
    id: string,
    payload: {
      keepAudio: 'reference' | 'none';
      title: string;
      coverTitle: string;
      coverSubtitle: string;
    },
    signal = AbortSignal.timeout(15_000),
  ): Promise<EnginePreviewJob> {
    const result = await this.send('POST', `/api/dance/${scope}/${encodeURIComponent(id)}/compose`, signal, payload);
    if (result.status === 409) throw new ConflictException('合成任务正在执行，请稍候');
    if (result.status === 400) {
      const msg = (() => { try { return (JSON.parse(result.text) as { error?: string }).error; } catch { return undefined; } })();
      throw new BadRequestException(msg || '请先完成动作驱动生成后再合成');
    }
    if (!result.ok) this.fail('提交成片合成', result);
    return this.previewJob(result);
  }

  async danceMedia(scope: string, id: string, asset: string, signal: AbortSignal, range?: string) {
    const response = await fetch(`${this.baseUrl}/api/dance/${scope}/${encodeURIComponent(id)}/media/${encodeURIComponent(asset)}`, {
      signal, redirect: 'error', headers: range ? { range } : {},
    }).catch(() => { throw new BadGatewayException('执行引擎暂不可用'); });
    if (response.ok || response.status === 416) return response;
    await response.body?.cancel();
    if (response.status === 404) throw new NotFoundException('媒体文件尚未生成');
    throw new BadGatewayException('读取媒体文件失败');
  }

  async deleteDanceWorkspace(scope: string, id: string, signal = AbortSignal.timeout(10_000)) {
    const result = await this.send('DELETE', `/api/dance/${scope}/${encodeURIComponent(id)}`, signal);
    if (result.status === 409) throw new ConflictException('当前项目仍有运行中的任务，请结束后再删除');
    if (!result.ok && result.status !== 404) this.fail('清理动作复刻目录', result);
  }

  async uploadDancePoolVideo(scope: string, id: string, body: Buffer, mime: string, title = '') {
    const query = title ? `?title=${encodeURIComponent(title)}` : '';
    const response = await fetch(`${this.baseUrl}/api/dance-pool/${scope}/${encodeURIComponent(id)}/upload${query}`, {
      method: 'PUT',
      signal: AbortSignal.timeout(120_000),
      redirect: 'error',
      headers: { 'content-type': mime },
      body: new Uint8Array(body),
    }).catch(() => { throw new BadGatewayException('选材预处理服务暂不可用'); });
    if (!response.ok) {
      const failure = await response.json().catch(() => null) as { error?: string } | null;
      throw new BadRequestException(failure?.error || '选材视频分析失败');
    }
    return response.json() as Promise<{
      id: string;
      title: string;
      verdict: 'pass' | 'warn' | 'reject';
      score: number;
      warnings: string[];
      metrics: Record<string, unknown>;
    }>;
  }

  async submitDancePoolUrlImport(
    scope: string,
    batchId: string,
    items: Array<{ id: string; url: string }>,
    signal = AbortSignal.timeout(15_000),
  ): Promise<EnginePreviewJob> {
    const result = await this.send('POST', `/api/dance-pool/${scope}/import-urls`, signal, { batchId, items });
    if (result.status === 409) throw new ConflictException('批量导入任务已在执行中');
    if (result.status === 400) {
      const msg = (() => { try { return (JSON.parse(result.text) as { error?: string }).error; } catch { return undefined; } })();
      throw new BadRequestException(msg || '批量导入链接参数无效');
    }
    if (!result.ok) this.fail('提交批量选材导入', result);
    return this.previewJob(result);
  }

  async dancePoolBatchStatus(scope: string, batchId: string, signal = AbortSignal.timeout(10_000)) {
    const result = await this.send('GET', `/api/dance-pool/${scope}/import-batch/${encodeURIComponent(batchId)}`, signal);
    if (result.status === 404) return null;
    if (!result.ok) return null;
    return this.parseJson<{
      batchId: string;
      items: Array<{
        id: string;
        url: string;
        status: 'pending' | 'downloading' | 'ready' | 'failed';
        error?: string;
        analysis?: {
          title: string;
          verdict: 'pass' | 'warn' | 'reject';
          score: number;
          warnings: string[];
          metrics: Record<string, unknown>;
        };
      }>;
    }>(result.text, '批量导入状态格式不正确');
  }

  async promoteDancePoolItem(scope: string, itemId: string, projectId: string, signal = AbortSignal.timeout(30_000)) {
    const result = await this.send(
      'POST',
      `/api/dance-pool/${scope}/${encodeURIComponent(itemId)}/promote/${encodeURIComponent(projectId)}`,
      signal,
      {},
    );
    if (result.status === 404) throw new NotFoundException('选材视频尚未就绪或不存在');
    if (result.status === 409) throw new ConflictException('目标动作复刻项目正在执行任务');
    if (!result.ok) this.fail('转入动作复刻项目', result);
    return this.parseJson<{
      durationSec: number; width: number; height: number; fps: number; hasAudio: boolean;
      warnings: string[];
    }>(result.text, '转入参考视频返回格式不正确');
  }

  async dancePoolMedia(scope: string, id: string, asset: string, signal: AbortSignal, range?: string) {
    const response = await fetch(`${this.baseUrl}/api/dance-pool/${scope}/${encodeURIComponent(id)}/media/${encodeURIComponent(asset)}`, {
      signal, redirect: 'error', headers: range ? { range } : {},
    }).catch(() => { throw new BadGatewayException('执行引擎暂不可用'); });
    if (response.ok || response.status === 416) return response;
    await response.body?.cancel();
    if (response.status === 404) throw new NotFoundException('选材媒体文件尚未生成');
    throw new BadGatewayException('读取选材媒体文件失败');
  }

  async deleteDancePoolWorkspace(scope: string, id: string, signal = AbortSignal.timeout(10_000)) {
    const result = await this.send('DELETE', `/api/dance-pool/${scope}/${encodeURIComponent(id)}`, signal);
    if (!result.ok && result.status !== 404) this.fail('清理选材目录', result);
  }

  async uploadExplainerRecording(scope: string, id: string, segId: string, body: Buffer, mime: string) {
    const response = await fetch(
      `${this.baseUrl}/api/explainer/${scope}/${encodeURIComponent(id)}/segments/${encodeURIComponent(segId)}/recording`,
      {
        method: 'PUT',
        signal: AbortSignal.timeout(120_000),
        redirect: 'error',
        headers: { 'content-type': mime },
        body: new Uint8Array(body),
      },
    ).catch(() => { throw new BadGatewayException('口播录制处理服务暂不可用'); });
    if (!response.ok) {
      const failure = await response.json().catch(() => null) as { error?: string } | null;
      if (response.status === 404 && !failure?.error) {
        throw new BadGatewayException('执行引擎未加载口播接口（HTTP 404），请重启本机 studio web 引擎后重试');
      }
      throw new BadRequestException(failure?.error || `口播录制文件处理失败（HTTP ${response.status}）`);
    }
    return response.json() as Promise<{ asset: string; hasVideo: boolean; durationSec: number }>;
  }

  async uploadExplainerBroll(scope: string, id: string, segId: string, body: Buffer, mime: string) {
    const response = await fetch(
      `${this.baseUrl}/api/explainer/${scope}/${encodeURIComponent(id)}/segments/${encodeURIComponent(segId)}/broll`,
      {
        method: 'PUT',
        signal: AbortSignal.timeout(90_000),
        redirect: 'error',
        headers: { 'content-type': mime },
        body: new Uint8Array(body),
      },
    ).catch(() => { throw new BadGatewayException('演示素材处理服务暂不可用'); });
    if (!response.ok) {
      const failure = await response.json().catch(() => null) as { error?: string } | null;
      if (response.status === 404 && !failure?.error) {
        throw new BadGatewayException('执行引擎未加载口播接口（HTTP 404），请重启本机 studio web 引擎后重试');
      }
      throw new BadRequestException(failure?.error || `演示素材上传失败（HTTP ${response.status}）`);
    }
    return response.json() as Promise<{ asset: string; kind: 'image' | 'video' }>;
  }

  async deleteExplainerSegmentMedia(
    scope: string,
    id: string,
    segId: string,
    slot: 'recording' | 'broll',
    signal = AbortSignal.timeout(10_000),
  ) {
    const result = await this.send(
      'DELETE',
      `/api/explainer/${scope}/${encodeURIComponent(id)}/segments/${encodeURIComponent(segId)}/${slot}`,
      signal,
    );
    if (!result.ok && result.status !== 404) this.fail('删除分段素材', result);
    return { deleted: true };
  }

  async uploadExplainerFlowShot(
    scope: string,
    id: string,
    segId: string,
    shotId: string,
    timing: {
      longForm?: boolean;
      flowNativeVoice?: boolean;
      voiceId?: string;
      targetDurationSec: number;
      cues: Array<{ startSec: number; endSec: number; tone?: SpeechBeat['tone'] }>;
    },
    body: Buffer,
    mime: string,
  ) {
    const query = `timing=${encodeURIComponent(JSON.stringify(timing))}`;
    const response = await fetch(
      `${this.baseUrl}/api/explainer/${scope}/${encodeURIComponent(id)}/segments/${encodeURIComponent(segId)}/flow-shots/${encodeURIComponent(shotId)}?${query}`,
      {
        method: 'PUT',
        signal: AbortSignal.timeout(180_000),
        redirect: 'error',
        headers: { 'content-type': mime },
        body: new Uint8Array(body),
      },
    ).catch(() => { throw new BadGatewayException('Flow 短镜头对时服务暂不可用'); });
    if (!response.ok) {
      const failure = await response.json().catch(() => null) as { error?: string } | null;
      if (response.status === 404 && !failure?.error) {
        throw new BadGatewayException('执行引擎未加载 Flow 短镜头接口（HTTP 404），请重启本机 studio web 引擎后重试');
      }
      if (response.status === 409) throw new ConflictException(failure?.error || '口播项目正在处理，请稍后重试');
      if (response.status === 413) throw new PayloadTooLargeException(failure?.error || 'Flow 短镜头视频不能超过 64 MB');
      if (response.status >= 500) {
        throw new BadGatewayException(failure?.error || `Flow 短镜头处理服务异常（HTTP ${response.status}）`);
      }
      throw new BadRequestException(failure?.error || `Flow 短镜头校验或转码失败（HTTP ${response.status}）`);
    }
    return response.json().catch(() => {
      throw new BadGatewayException('Flow 短镜头返回格式不正确');
    }) as Promise<{
      asset: string;
      durationSec: number;
      width?: number;
      height?: number;
      alignment?: FlowShotAlignment;
    }>;
  }

  async deleteExplainerFlowShot(
    scope: string,
    id: string,
    segId: string,
    shotId: string,
    signal = AbortSignal.timeout(10_000),
  ) {
    const result = await this.send(
      'DELETE',
      `/api/explainer/${scope}/${encodeURIComponent(id)}/segments/${encodeURIComponent(segId)}/flow-shots/${encodeURIComponent(shotId)}`,
      signal,
    );
    if (result.status === 409) throw new ConflictException('口播项目正在处理，请稍后重试');
    if (!result.ok && result.status !== 404) this.fail('删除 Flow 短镜头', result);
    return { deleted: true };
  }

  async synthesizeExplainerSegmentLocalTts(
    scope: string,
    id: string,
    segId: string,
    payload: {
      narration: string;
      voiceId?: string;
      requireClone?: boolean;
      cloneVersion?: string;
      builtinVoice?: string;
      speechBeats?: SpeechBeat[];
    },
    signal = AbortSignal.timeout(payload.speechBeats?.length ? 480_000 : 90_000),
  ): Promise<{ asset: string; hasVideo: boolean; durationSec: number; provider?: 'local'; speechCues?: SpeechCue[] }> {
    const result = await this.send(
      'POST',
      `/api/explainer/${scope}/${encodeURIComponent(id)}/segments/${encodeURIComponent(segId)}/tts`,
      signal,
      payload,
      undefined,
      payload.speechBeats?.length ? 480_000 : 90_000,
    );
    if (result.status === 404) {
      const msg = (() => { try { return (JSON.parse(result.text) as { error?: string }).error; } catch { return undefined; } })();
      if (!msg) {
        throw new BadGatewayException('执行引擎未加载口播本地配音接口（HTTP 404），请重启本机 studio web 引擎后重试');
      }
      throw new NotFoundException(msg);
    }
    if (result.status === 400) {
      const msg = (() => { try { return (JSON.parse(result.text) as { error?: string }).error; } catch { return undefined; } })();
      throw new BadRequestException(msg || '本地配音参数有误');
    }
    if (!result.ok) this.fail('口播本地配音', result);
    return this.parseJson<{ asset: string; hasVideo: boolean; durationSec: number; provider?: 'local' }>(
      result.text,
      '本地配音返回格式不正确',
    );
  }

  private async uploadExplainerImage(
    scope: string, id: string, slot: 'avatar-portrait' | 'cover-source' | 'cover-avatar', body: Buffer, mime: string,
  ) {
    const label = slot === 'cover-source' ? '封面底图' : slot === 'cover-avatar' ? '封面头像' : '分身人像';
    const response = await fetch(
      `${this.baseUrl}/api/explainer/${scope}/${encodeURIComponent(id)}/${slot}`,
      {
        method: 'PUT',
        signal: AbortSignal.timeout(30_000),
        redirect: 'error',
        headers: { 'content-type': mime },
        body: new Uint8Array(body),
      },
    ).catch(() => { throw new BadGatewayException(`${label}保存服务暂不可用`); });
    if (!response.ok) {
      const failure = await response.json().catch(() => null) as { error?: string } | null;
      if (response.status === 404 && !failure?.error) {
        throw new BadGatewayException(`执行引擎未加载${label}接口（HTTP 404），请重启本机 studio web 引擎后重试`);
      }
      if (response.status === 409) throw new ConflictException('口播项目正在处理，请稍后重试');
      if (response.status >= 500) throw new BadGatewayException(`${label}保存服务暂不可用`);
      throw new BadRequestException(failure?.error || `${label}上传失败（HTTP ${response.status}）`);
    }
    return response.json().catch(() => { throw new BadGatewayException(`${label}返回格式不正确`); });
  }

  async uploadExplainerAvatarPortrait(scope: string, id: string, body: Buffer, mime: string) {
    return this.uploadExplainerImage(scope, id, 'avatar-portrait', body, mime) as Promise<{
      asset: string; width: number; height: number;
    }>;
  }

  async uploadExplainerCoverSource(scope: string, id: string, body: Buffer, mime: string) {
    const saved = await this.uploadExplainerImage(scope, id, 'cover-source', body, mime);
    if (!saved || typeof saved !== 'object' || !('asset' in saved) || saved.asset !== 'cover_source.png') {
      throw new BadGatewayException('封面底图返回格式不正确');
    }
    return { asset: saved.asset } as const;
  }

  async uploadExplainerCoverAvatar(scope: string, id: string, body: Buffer, mime: string) {
    const saved = await this.uploadExplainerImage(scope, id, 'cover-avatar', body, mime);
    if (!saved || typeof saved !== 'object' || !('asset' in saved) || saved.asset !== 'cover_avatar.png') {
      throw new BadGatewayException('封面头像返回格式不正确');
    }
    return { asset: saved.asset } as const;
  }

  async setExplainerAvatarFromCharacter(
    scope: string,
    id: string,
    characterId: string,
    signal = AbortSignal.timeout(15_000),
  ): Promise<{ asset: string; characterId: string; width: number; height: number }> {
    const result = await this.send(
      'POST',
      `/api/explainer/${scope}/${encodeURIComponent(id)}/avatar-portrait/character`,
      signal,
      { characterId },
    );
    if (result.status === 404) {
      const msg = (() => { try { return (JSON.parse(result.text) as { error?: string }).error; } catch { return undefined; } })();
      throw new NotFoundException(msg || '找不到所选角色或引擎尚未重启加载新接口');
    }
    if (result.status === 400) {
      const msg = (() => { try { return (JSON.parse(result.text) as { error?: string }).error; } catch { return undefined; } })();
      throw new BadRequestException(msg || '角色定妆照参数无效');
    }
    if (!result.ok) this.fail('套用角色定妆照', result);
    return this.parseJson<{ asset: string; characterId: string; width: number; height: number }>(
      result.text,
      '角色套用返回格式不正确',
    );
  }

  async deleteExplainerAvatarPortrait(scope: string, id: string, signal = AbortSignal.timeout(10_000)) {
    const result = await this.send(
      'DELETE',
      `/api/explainer/${scope}/${encodeURIComponent(id)}/avatar-portrait`,
      signal,
    );
    if (!result.ok && result.status !== 404) this.fail('删除分身人像', result);
    return { deleted: true };
  }

  async uploadExplainerSegmentAvatarVideo(
    scope: string, id: string, segId: string, body: Buffer, mime = 'video/mp4', preserveVoice = false,
  ) {
    const query = preserveVoice ? '?preserveVoice=1' : '';
    const response = await fetch(
      `${this.baseUrl}/api/explainer/${scope}/${encodeURIComponent(id)}/segments/${encodeURIComponent(segId)}/avatar-video${query}`,
      {
        method: 'PUT',
        signal: AbortSignal.timeout(90_000),
        redirect: 'error',
        headers: { 'content-type': mime },
        body: new Uint8Array(body),
      },
    ).catch(() => { throw new BadGatewayException('数字分身视频保存服务暂不可用'); });
    if (!response.ok) {
      const failure = await response.json().catch(() => null) as { error?: string } | null;
      if (response.status === 404 && !failure?.error) {
        throw new BadGatewayException('执行引擎未加载数字分身视频接口（HTTP 404），请重启本机 studio web 引擎后重试');
      }
      throw new BadRequestException(failure?.error || `数字分身视频保存失败（HTTP ${response.status}）`);
    }
    return response.json() as Promise<{ asset: string; hasVideo: boolean; durationSec: number }>;
  }

  async getExplainerLocalAvatarStatus(scope: string): Promise<ExplainerAvatarLocalStatus> {
    try {
      const result = await this.send(
        'GET',
        `/api/explainer/${scope}/avatar/local-status`,
        AbortSignal.timeout(5_000),
      );
      if (!result.ok) {
        return {
          available: false,
          cached: false,
          modelRepo: 'mlx-community/MuseTalk-1.5-fp16',
          hasDefaultPortrait: false,
          hasDefaultBaseVideo: false,
          reason: result.status === 404 ? '执行引擎尚未加载本地数字分身接口，请重启 studio web 引擎' : '获取本机数字分身状态失败',
        };
      }
      return this.parseJson<ExplainerAvatarLocalStatus>(result.text, '本地数字分身状态格式不正确');
    } catch {
      return {
        available: false,
        cached: false,
        modelRepo: 'mlx-community/MuseTalk-1.5-fp16',
        hasDefaultPortrait: false,
        hasDefaultBaseVideo: false,
        reason: '执行引擎暂不可用',
      };
    }
  }

  async uploadExplainerAvatarBaseVideo(
    scope: string,
    id: string,
    body: Buffer,
    mime: string,
    saveDefault = false,
  ) {
    const qs = saveDefault ? '?saveDefault=1' : '';
    const response = await fetch(
      `${this.baseUrl}/api/explainer/${scope}/${encodeURIComponent(id)}/avatar-base-video${qs}`,
      {
        method: 'PUT',
        signal: AbortSignal.timeout(120_000),
        redirect: 'error',
        headers: { 'content-type': mime },
        body: new Uint8Array(body),
      },
    ).catch(() => { throw new BadGatewayException('分身底片视频保存服务暂不可用'); });
    if (!response.ok) {
      const failure = await response.json().catch(() => null) as { error?: string } | null;
      if (response.status === 404 && !failure?.error) {
        throw new BadGatewayException('执行引擎未加载数字分身底片接口（HTTP 404），请重启本机 studio web 引擎后重试');
      }
      throw new BadRequestException(failure?.error || `分身底片视频保存失败（HTTP ${response.status}）`);
    }
    return response.json() as Promise<{
      asset: string;
      durationSec: number;
      width: number;
      height: number;
      portraitAsset: string | null;
      hasDefaultBaseVideo?: boolean;
    }>;
  }

  async deleteExplainerAvatarBaseVideo(scope: string, id: string, signal = AbortSignal.timeout(10_000)) {
    const result = await this.send(
      'DELETE',
      `/api/explainer/${scope}/${encodeURIComponent(id)}/avatar-base-video`,
      signal,
    );
    if (!result.ok && result.status !== 404) this.fail('删除分身底片视频', result);
    return { deleted: true };
  }

  async saveExplainerDefaultAvatar(scope: string, id: string, signal = AbortSignal.timeout(15_000)) {
    const result = await this.send(
      'POST',
      `/api/explainer/${scope}/${encodeURIComponent(id)}/avatar/save-default`,
      signal,
      {},
    );
    if (result.status === 400) {
      const msg = (() => { try { return (JSON.parse(result.text) as { error?: string }).error; } catch { return undefined; } })();
      throw new BadRequestException(msg || '无法保存全局默认分身');
    }
    if (!result.ok) this.fail('保存全局默认分身', result);
    return this.parseJson<{ hasDefaultPortrait: boolean; hasDefaultBaseVideo: boolean }>(
      result.text,
      '全局默认分身返回格式不正确',
    );
  }

  async applyExplainerDefaultAvatar(scope: string, id: string, signal = AbortSignal.timeout(15_000)) {
    const result = await this.send(
      'POST',
      `/api/explainer/${scope}/${encodeURIComponent(id)}/avatar/apply-default`,
      signal,
      {},
    );
    if (result.status === 400) {
      const msg = (() => { try { return (JSON.parse(result.text) as { error?: string }).error; } catch { return undefined; } })();
      throw new BadRequestException(msg || '尚未设置全局默认分身');
    }
    if (!result.ok) this.fail('套用全局默认分身', result);
    return this.parseJson<{
      portraitAsset: string | null;
      baseVideoAsset: string | null;
      baseVideoDurationSec: number | null;
    }>(result.text, '套用全局默认分身返回格式不正确');
  }

  async generateExplainerSegmentLocalAvatar(
    scope: string,
    id: string,
    segId: string,
    localAvatarOptions: LocalAvatarOptions,
    signal = AbortSignal.timeout(600_000),
  ) {
    const result = await this.send(
      'POST',
      `/api/explainer/${scope}/${encodeURIComponent(id)}/segments/${encodeURIComponent(segId)}/local-avatar`,
      signal,
      { localAvatarOptions },
      undefined,
      600_000,
    );
    return this.localAvatarResult(result);
  }

  async generateExplainerSegmentLocalLatentSync(
    scope: string,
    id: string,
    segId: string,
    localAvatarOptions: LocalAvatarOptions,
    signal = AbortSignal.timeout(90 * 60_000),
  ) {
    // 推理结束才会收到响应头。为此长请求单独控制整个等待期限，避免 fetch 的响应头超时提前中断。
    const url = new URL(`${this.baseUrl}/api/explainer/${scope}/${encodeURIComponent(id)}/segments/${encodeURIComponent(segId)}/local-latentsync`);
    const result = await this.longMediaRequest(url, { localAvatarOptions }, signal, '本地 LatentSync');
    return this.localAvatarResult(result);
  }

  private longMediaRequest(url: URL, payload: unknown, signal: AbortSignal, label: string) {
    const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
    return new Promise<HttpResult>((resolve, reject) => {
      const req = request(url, {
        method: 'POST', agent: false, signal,
        headers: { 'content-type': 'application/json', accept: 'application/json' },
      }, (res) => {
        const status = res.statusCode ?? 0;
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (part: string) => {
          text += part;
          if (text.length > 1024 * 1024) res.destroy(new Error('invalid response'));
        });
        res.once('error', reject);
        res.once('end', () => resolve({ ok: status >= 200 && status < 300, status, text }));
      });
      req.once('error', reject);
      req.end(JSON.stringify(payload));
    }).catch(() => {
      throw new BadGatewayException(signal.aborted
        ? label + ' 等待超时，请先刷新项目确认生成结果'
        : label + ' 与执行引擎连接中断，请检查引擎状态');
    });
  }

  async saveLiveSource(scope: string, id: string, data: Buffer, mime: string) {
    const response = await fetch(`${this.baseUrl}/api/explainer/${scope}/${id}/live/source`, {
      method: 'PUT', redirect: 'error', body: new Uint8Array(data), headers: { 'content-type': mime },
      signal: AbortSignal.timeout(180_000),
    }).catch(() => { throw new BadGatewayException('真人原片上传失败，请检查本机引擎'); });
    const value = await response.json().catch(() => null) as { sourceAsset?: string; error?: string } | null;
    if ([400, 409, 413].includes(response.status) && typeof value?.error === 'string') {
      throw new BadRequestException(value.error);
    }
    if (!response.ok || typeof value?.sourceAsset !== 'string' || !/^live_raw_[a-f0-9]{32}\.(mp4|mov|webm)$/.test(value.sourceAsset)) {
      throw new BadGatewayException('无法保存原片，请检查引擎版本');
    }
    return value.sourceAsset;
  }

  private async liveOperation<T>(scope: string, id: string, action: 'process' | 'render', payload: unknown) {
    const url = new URL(`${this.baseUrl}/api/explainer/${scope}/${id}/live/${action}`);
    const result = await this.longMediaRequest(url, payload, AbortSignal.timeout(15 * 60_000), '真人后期');
    if ([400, 409, 413].includes(result.status)) {
      const details = this.parseJson<{ error?: string }>(result.text, '后期处理请求失败');
      throw new BadRequestException(details.error || '后期处理请求失败');
    }
    if (!result.ok) this.fail('真人后期', result);
    return this.parseJson<T>(result.text, '真人后期返回格式不正确');
  }

  processLiveTake(scope: string, id: string, data: LiveOptions & { sourceAsset: string; hint: string }) {
    return this.liveOperation<Omit<LiveTake, keyof LiveOptions | 'sourceAsset'>>(scope, id, 'process', data);
  }

  renderLiveFilm(scope: string, id: string, aspectRatio: ExplainerAspectRatio, takes: LiveTake[], studio = false) {
    return this.liveOperation<{ filmAsset: string; filmDurationSec: number; studio?: boolean; studioShots?: number }>(scope, id, 'render', {
      aspectRatio, ...(studio && { studio: true }),
      takes: takes.map(({ asset, cues, matches }) => ({ asset, cues, matches })),
    });
  }

  private localAvatarResult(result: HttpResult) {
    if (result.status === 404) {
      const msg = (() => { try { return (JSON.parse(result.text) as { error?: string }).error; } catch { return undefined; } })();
      if (!msg) {
        throw new BadGatewayException('执行引擎未加载本地数字分身接口（HTTP 404），请重启本机 studio web 引擎后重试');
      }
      throw new NotFoundException(msg);
    }
    if (result.status === 400) {
      const msg = (() => { try { return (JSON.parse(result.text) as { error?: string }).error; } catch { return undefined; } })();
      throw new BadRequestException(msg || '本地数字分身生成参数有误');
    }
    if (!result.ok) this.fail('本地数字分身生成', result);
    return this.parseJson<{
      asset: string;
      hasVideo: boolean;
      durationSec: number;
      sourceAudioDurationSec?: number;
      sourceKind?: 'image' | 'video';
      frames?: number;
      elapsedSec?: number;
    }>(result.text, '本地数字分身生成返回格式不正确');
  }

  async listCoverAvatars(signal = AbortSignal.timeout(5_000)): Promise<Array<{ id: string; label: string }>> {
    const result = await this.send('GET', '/api/explainer/cover-avatars', signal);
    if (!result.ok) return [];
    const data = this.parseJson<{ items?: Array<{ id: string; label: string }> }>(result.text, '头像预设格式不正确');
    return Array.isArray(data?.items) ? data.items : [];
  }

  async getCoverAvatar(presetId: string, signal = AbortSignal.timeout(5_000)) {
    const response = await fetch(
      `${this.baseUrl}/api/explainer/cover-avatars/${encodeURIComponent(presetId)}`,
      { signal, redirect: 'error' },
    ).catch(() => { throw new BadGatewayException('执行引擎暂不可用'); });
    if (response.ok) return response;
    await response.body?.cancel();
    if (response.status === 404) throw new NotFoundException('未找到虚拟人头像预设');
    throw new BadGatewayException('读取虚拟人头像预设失败');
  }

  async explainerMedia(scope: string, id: string, asset: string, signal: AbortSignal, range?: string) {
    const response = await fetch(
      `${this.baseUrl}/api/explainer/${scope}/${encodeURIComponent(id)}/media/${encodeURIComponent(asset)}`,
      {
        signal,
        redirect: 'error',
        headers: range ? { range } : {},
      },
    ).catch(() => { throw new BadGatewayException('执行引擎暂不可用'); });
    if (response.ok || response.status === 416) return response;
    await response.body?.cancel();
    if (response.status === 404) throw new NotFoundException('口播媒体文件尚未生成');
    throw new BadGatewayException('读取口播媒体文件失败');
  }

  async deleteExplainerWorkspace(scope: string, id: string, signal = AbortSignal.timeout(10_000)) {
    const result = await this.send('DELETE', `/api/explainer/${scope}/${encodeURIComponent(id)}`, signal);
    if (result.status === 409) throw new ConflictException('当前项目仍有运行中的口播任务，请结束后再删除');
    if (!result.ok && result.status !== 404) this.fail('清理口播目录', result);
  }

  private async renderExplainerAssets<T>(
    scope: string,
    id: string,
    action: 'covers' | 'export-pack',
    payload: ExplainerPackPayload,
    signal = AbortSignal.timeout(action === 'export-pack' && payload.presentationStyle === 'guided' ? 900_000 : 180_000),
  ): Promise<T> {
    const label = action === 'covers' ? '封面生成' : '素材包导出';
    const result = await this.send(
      'POST',
      `/api/explainer/${scope}/${encodeURIComponent(id)}/${action}`,
      signal,
      payload,
      undefined,
      action === 'export-pack' && payload.presentationStyle === 'guided' ? 900_000 : 180_000,
    );
    if (result.status === 404) {
      throw new BadGatewayException(`执行引擎未加载${label}接口（HTTP 404），请重启本机 studio web 引擎后重试`);
    }
    if (result.status === 409) throw new ConflictException('口播项目正在处理，请稍后重试');
    if (result.status === 400) {
      const msg = (() => { try { return (JSON.parse(result.text) as { error?: string }).error; } catch { return undefined; } })();
      throw new BadRequestException(msg || `${label}参数有误`);
    }
    if (!result.ok) this.fail(label, result);
    return this.parseJson<T>(result.text, `${label}返回格式不正确`);
  }

  async exportExplainerPack(scope: string, id: string, payload: ExplainerPackPayload, signal?: AbortSignal) {
    return this.renderExplainerAssets<ExplainerPackSummary>(scope, id, 'export-pack', payload, signal);
  }

  async generateExplainerCovers(scope: string, id: string, payload: ExplainerPackPayload, signal?: AbortSignal) {
    return this.renderExplainerAssets<ExplainerCovers>(scope, id, 'covers', payload, signal);
  }

  private publishVideoUrl(packId: string, videoId: string): string {
    const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
    if (!uuid.test(packId) || !uuid.test(videoId)) throw new BadRequestException('发布包或成片标识无效');
    return `${this.baseUrl}/api/media/master-video/${packId}/${videoId}`;
  }

  async deletePublishVideo(packId: string, videoId: string): Promise<void> {
    const response = await fetch(this.publishVideoUrl(packId, videoId), {
      method: 'DELETE', signal: AbortSignal.timeout(5_000), redirect: 'error',
    }).catch(() => { throw new BadGatewayException('成片清理服务暂不可用'); });
    await response.body?.cancel();
    if (!response.ok) throw new BadGatewayException('成片清理失败');
  }

  async uploadPublishVideo(
    packId: string, videoId: string, input: NodeJS.ReadableStream, length?: number,
  ): Promise<EngineMediaProbe> {
    const url = this.publishVideoUrl(packId, videoId);
    const limit = 1024 ** 3;
    if (length !== undefined && (!Number.isSafeInteger(length) || length < 1)) {
      throw new BadRequestException('请上传非空的 MP4 成片');
    }
    if (length !== undefined && length > limit) throw new PayloadTooLargeException('成片不能超过 1 GiB');

    // 保持 HTTP 流背压。无 Content-Length 时引擎也会按实际写入量校验。
    let size = 0;
    async function* chunks() {
      for await (const chunk of input) {
        const data = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        size += data.byteLength;
        if (size > limit) throw new PayloadTooLargeException('成片不能超过 1 GiB');
        yield data;
      }
    }
    const response = await fetch(url, {
      method: 'PUT',
      signal: AbortSignal.timeout(15 * 60_000),
      redirect: 'error',
      headers: { 'content-type': 'video/mp4', ...(length !== undefined && { 'content-length': String(length) }) },
      duplex: 'half',
      body: chunks(),
    }).catch(() => {
      if (size > limit) throw new PayloadTooLargeException('成片不能超过 1 GiB');
      throw new BadGatewayException('成片上传中断，请检查引擎后重试');
    });
    if (!response.ok) {
      const failure = await response.json().catch(() => null) as { error?: string } | null;
      if (response.status === 413) throw new PayloadTooLargeException('成片不能超过 1 GiB');
      if (response.status === 409) throw new ConflictException('成片标识已存在，请重试');
      if (response.status === 404) throw new BadGatewayException('执行引擎未加载成片上传接口，请重启引擎');
      if (response.status >= 500) throw new BadGatewayException('成片保存失败，请检查引擎和磁盘空间');
      throw new BadRequestException(failure?.error || '无法解析成片，请上传有效的 MP4 视频');
    }
    const result = await response.json().catch(() => null) as EngineMediaProbe | null;
    if (result?.kind !== 'video' || result.relPath !== `_publish/${packId}/${videoId}.mp4`
      || !result.width || !result.height || !result.durationSec || !result.sizeBytes || result.sizeBytes !== size) {
      throw new BadGatewayException('成片规格或文件路径校验失败');
    }
    return result;
  }

  async probeMedia(sourceRelPath: string, signal = AbortSignal.timeout(10_000)): Promise<EngineMediaProbe | null> {
    const result = await this.send('POST', '/api/media/probe', signal, { sourceRelPath });
    if (result.status === 404) return null;
    if (!result.ok) this.fail('探测媒体规格', result);
    return this.parseJson<EngineMediaProbe>(result.text, '媒体探测返回格式不正确');
  }

  async checkMediaSpec(
    sourceRelPath: string,
    spec: Record<string, unknown>,
    signal = AbortSignal.timeout(10_000),
  ): Promise<EngineSpecCheckResult> {
    const result = await this.send('POST', '/api/media/check-spec', signal, { sourceRelPath, spec });
    if (result.status === 404) throw new NotFoundException('媒体源文件不存在');
    if (!result.ok) this.fail('校验媒体规格', result);
    return this.parseJson<EngineSpecCheckResult>(result.text, '媒体规格校验返回格式不正确');
  }

  async adaptMediaCover(
    payload: {
      sourceRelPath: string;
      outputRelPath: string;
      ratio?: string;
      width?: number;
      height?: number;
      coverTitle?: string;
      coverSubtitle?: string;
      language?: string;
      fit?: 'contain' | 'cover';
    },
    signal = AbortSignal.timeout(20_000),
  ): Promise<EngineAdaptedCover> {
    const result = await this.send('POST', '/api/media/adapt-cover', signal, payload);
    if (result.status === 404) throw new NotFoundException('封面源文件不存在');
    if (result.status === 400) {
      const msg = (() => { try { return (JSON.parse(result.text) as { error?: string }).error; } catch { return undefined; } })();
      throw new BadRequestException(msg || '封面比例参数无效');
    }
    if (!result.ok) this.fail('生成平台封面', result);
    return this.parseJson<EngineAdaptedCover>(result.text, '平台封面生成返回格式不正确');
  }

  async transcodeMediaSpec(
    payload: {
      sourceRelPath: string;
      outputRelPath: string;
      spec: Record<string, unknown>;
      requestId?: string;
    },
    signal = AbortSignal.timeout(15_000),
  ): Promise<EnginePreviewJob & { outputRelPath: string }> {
    const result = await this.send('POST', '/api/media/transcode-spec', signal, {
      sourceRelPath: payload.sourceRelPath,
      outputRelPath: payload.outputRelPath,
      spec: payload.spec,
      ...(payload.requestId && { request_id: payload.requestId }),
    });
    if (result.status === 404) throw new NotFoundException('源视频文件不存在');
    if (result.status === 400) {
      const msg = (() => { try { return (JSON.parse(result.text) as { error?: string }).error; } catch { return undefined; } })();
      throw new BadRequestException(msg || '视频转码规格参数无效');
    }
    if (!result.ok) this.fail('提交视频规格转码', result);
    const job = this.previewJob(result);
    const parsed = this.parseJson<{ outputRelPath?: string }>(result.text, '转码任务返回格式不正确');
    return { ...job, outputRelPath: parsed.outputRelPath || payload.outputRelPath };
  }

  async buildMediaBundle(
    payload: Record<string, unknown>,
    signal = AbortSignal.timeout(30_000),
  ) {
    const result = await this.send('POST', '/api/media/bundle', signal, payload);
    if (result.status === 404) throw new NotFoundException('打包源文件不存在');
    if (!result.ok) this.fail('生成标准化发布目录', result);
    return this.parseJson<{
      bundleRelDir: string;
      files: Array<{ arcPath: string; relPath: string; sizeBytes: number; mimeType: string }>;
    }>(result.text, '标准化发布目录返回格式不正确');
  }

  async publishFile(relPath: string, signal: AbortSignal, range?: string) {
    const clean = relPath.replace(/^\/+/, '');
    if (!clean || clean.includes('..')) throw new BadRequestException('无效的媒体文件路径');
    const encoded = clean.split('/').map((seg) => encodeURIComponent(seg)).join('/');
    const response = await fetch(`${this.baseUrl}/files/${encoded}`, {
      signal,
      redirect: 'error',
      headers: range ? { range } : {},
    }).catch(() => { throw new BadGatewayException('执行引擎暂不可用'); });
    if (response.ok || response.status === 416) return response;
    await response.body?.cancel();
    if (response.status === 404) throw new NotFoundException('发布包媒体文件不存在');
    throw new BadGatewayException('读取发布包媒体文件失败');
  }

  async startExternalJob(body: {
    kind: 'explainer-voice' | 'explainer-avatar' | 'explainer-live' | 'explainer-export';
    title: string;
    argv: string[];
    project: string;
    queue?: 'local' | 'remote';
    total?: number;
    lines?: string[];
  }): Promise<{ id: string } | null> {
    try {
      const result = await this.send('POST', '/api/jobs/external', AbortSignal.timeout(3_000), body, undefined, 3_000);
      if (!result.ok) return null;
      const parsed = JSON.parse(result.text) as { id?: unknown };
      return typeof parsed?.id === 'string' && parsed.id ? { id: parsed.id } : null;
    } catch {
      return null;
    }
  }

  async updateExternalJob(
    jobId: string,
    body: {
      lines?: string[];
      progress?: [number, number];
      stage?: string;
      status?: 'succeeded' | 'failed' | 'cancelled';
    },
  ): Promise<void> {
    if (!jobId) return;
    try {
      await this.send(
        'POST',
        `/api/jobs/${encodeURIComponent(jobId)}/external`,
        AbortSignal.timeout(3_000),
        body,
        undefined,
        3_000,
      );
    } catch {
      // 引擎未重启或离线时忽略任务日志上报失败，不影响主流程
    }
  }

  mediaHeaders(owner: string, ...kinds: Array<'text' | 'image' | 'video'>) {
    return this.mediaHeadersWithContext(owner, undefined, ...kinds);
  }

  mediaHeadersWithContext(owner: string, costContext?: GrantContext, ...kinds: Array<'text' | 'image' | 'video'>) {
    const headers: Record<string, string> = {};
    for (const kind of kinds) {
      const grant = costContext ? this.models?.grant(owner, kind, costContext) : this.models?.grant(owner, kind);
      if (grant) headers[`x-studio-${kind}-grant`] = grant;
    }
    return headers;
  }

  private async send(
    method: string,
    path: string,
    signal: AbortSignal,
    body?: unknown,
    headers?: Record<string, string>,
    timeoutMs = this.timeoutMs,
  ): Promise<HttpResult> {
    // 自己计时并在结束后清掉，避免成功请求也把超时句柄留到 10 秒后。
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), timeoutMs);
    const combined = AbortSignal.any([signal, timeout.signal]);
    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        method,
        signal: combined,
        headers: {
          accept: 'application/json',
          ...headers,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      // 读完正文才能归还连接。正文可能含分镜，只留在这个返回值里，不进日志。
      const text = await response.text();
      return { ok: response.ok, status: response.status, text };
    } catch (error) {
      if (signal.aborted) throw error;
      this.logger.warn(`引擎请求失败：${method} ${path} ${timeout.signal.aborted ? 'timeout' : 'network'}`);
      return { ok: false, status: 0, text: '' };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** 与引擎 `build_job` 的白名单对齐，不接受调用方拼的任意参数。 */
function jobBody(file: string, step: EngineStep): { kind: string; file: string; options: Record<string, unknown> } {
  if (step === 'cast' || step === 'qa') return { kind: step, file, options: {} };
  return { kind: 'run', file, options: { only: step } };
}

function parseJob(text: string, step: EngineStep): EngineJobRef | null {
  try {
    const json = JSON.parse(text) as { id?: unknown; status?: unknown };
    if (typeof json.id !== 'string' || json.id === '' || typeof json.status !== 'string' || json.status === '') {
      return null;
    }
    return { id: json.id, status: json.status, step };
  } catch {
    return null;
  }
}
