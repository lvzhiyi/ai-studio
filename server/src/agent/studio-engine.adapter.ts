import { BadGatewayException, BadRequestException, ConflictException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { ModelSettings } from '../llm/model-settings';
import { ConfigService } from '@nestjs/config';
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

  async createCharacter(scope: string, body: {
    name: string; look: string; background?: string; voice?: string; emotion?: string; subject_type?: SubjectType;
  }): Promise<Character> {
    const result = await this.send('POST', `/api/characters/${scope}`, AbortSignal.timeout(10_000), body);
    if (!result.ok) this.fail('创建角色', result);
    return this.parseJson<Character>(result.text, '创建角色返回格式不正确');
  }

  async generatePortrait(scope: string, roleId: string, view: string, owner: string): Promise<{ id: string; status: string }> {
    const result = await this.send('POST', `/api/characters/${scope}/${roleId}/portrait?view=${encodeURIComponent(view)}`,
      AbortSignal.timeout(10_000), {}, this.mediaHeaders(owner, 'image'));
    if (!result.ok) this.fail('提交定妆照任务', result);
    return this.parseJson<{ id: string; status: string }>(result.text, '定妆照任务返回格式不正确');
  }

  async characterJobStatus(scope: string, roleId: string, jobId: string): Promise<{ id: string; status: string } | null> {
    const result = await this.send('GET', `/api/characters/${scope}/${roleId}/jobs/${encodeURIComponent(jobId)}`, AbortSignal.timeout(10_000));
    if (result.status === 404) return null;
    if (!result.ok) this.fail('查询角色任务', result);
    return this.parseJson<{ id: string; status: string }>(result.text, '角色任务状态返回格式不正确');
  }

  async createScene(scope: string, body: { name: string; description: string }): Promise<SceneReference> {
    const result = await this.send('POST', `/api/assets/${scope}/scenes`, AbortSignal.timeout(10_000), body);
    if (!result.ok) this.fail('创建场景', result);
    return this.parseJson<SceneReference>(result.text, '创建场景返回格式不正确');
  }

  async generateSceneImage(scope: string, sceneId: string, owner: string): Promise<{ id: string; status: string }> {
    const result = await this.send('POST', `/api/assets/${scope}/scenes/${sceneId}/image/generate`,
      AbortSignal.timeout(10_000), undefined, this.mediaHeaders(owner, 'image'));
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

  async submitVlog(file: string, requestId: string, shot: number | null, redo: boolean, signal: AbortSignal, owner = 'local') {
    const result = await this.send('POST', '/api/jobs', signal, {
      kind: shot === null ? 'vlog-export' : 'vlog-shot', file, request_id: requestId, options: { shot, redo },
    }, shot === null ? this.mediaHeaders(owner, 'video') : this.mediaHeaders(owner, 'image', 'video', 'text'));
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
    const { stage, progress } = JSON.parse(result.text);
    return { id: parsed.id, status: parsed.status as EnginePreviewJob['status'], stage, progress };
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
    throw new EngineError(result.status === 0 || result.status >= 500 ? 'engine_unavailable' : 'engine_rejected');
  }

  private get baseUrl(): string {
    return (this.config.get<string>('ENGINE_BASE_URL') ?? 'http://127.0.0.1:8780').replace(/\/+$/, '');
  }

  /** 测试通过 ConfigService 把 ENGINE_TIMEOUT_MS 收短。不放进 .env.example，避免多一个要记的运维项。 */
  private get timeoutMs(): number {
    const raw = Number(this.config.get<string>('ENGINE_TIMEOUT_MS') ?? 10_000);
    return Number.isFinite(raw) && raw > 0 ? raw : 10_000;
  }

  mediaHeaders(owner: string, ...kinds: Array<'text' | 'image' | 'video'>) {
    const headers: Record<string, string> = {};
    for (const kind of kinds) {
      const grant = this.models?.grant(owner, kind);
      if (grant) headers[`x-studio-${kind}-grant`] = grant;
    }
    return headers;
  }

  private async send(method: string, path: string, signal: AbortSignal, body?: unknown, headers?: Record<string, string>): Promise<HttpResult> {
    // 自己计时并在结束后清掉，避免成功请求也把超时句柄留到 10 秒后。
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), this.timeoutMs);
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
