import {ChatGPT} from './chatgpt';
import { BadGatewayException, BadRequestException, Body, Controller, Headers, HttpException, NotFoundException, Optional, Param, Post, Req, Res } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { setTimeout as delay } from 'node:timers/promises';
import { CostService } from '../cost/cost.service';
import type { CostContext } from '../cost/cost.types';
import { ModelSettings } from './model-settings';

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const RIFF = Buffer.from('RIFF', 'ascii');
const WAVE = Buffer.from('WAVE', 'ascii');
const MAX_IMAGE = 5 * 1024 * 1024;
const MAX_IMAGE_RESPONSE = 25 * 1024 * 1024;
const MAX_VIDEO = 96 * 1024 * 1024;
const MAX_DRIVING_VIDEO = 25 * 1024 * 1024;
const MAX_AUDIO = 2_500_000;
const MAX_AUDIO_RESPONSE = 25 * 1024 * 1024;
const MOTION_CONTROL_MODELS = new Set([
  'fal-ai/kling-video/v2.6/pro/motion-control',
  'fal-ai/kling-video/v2.6/standard/motion-control',
  'fal-ai/kling-video/v3/pro/motion-control',
]);
const MOTION_ORIENTATIONS = new Set(['video', 'image']);

@Controller('internal/model-media')
@SkipThrottle()
export class ModelMediaController {
  constructor(
    private readonly models: ModelSettings,
    @Optional() private readonly cost?: CostService,
    @Optional() private readonly plans?: ChatGPT,
  ) {}

  @Post('text')
  async text(@Headers('x-studio-grant') grant: string | undefined,
    @Body() body: { messages?: unknown; response_format?: unknown }, @Req() req: Request, @Res() res: Response) {
    if (!grant || req.get('origin')) throw new NotFoundException();
    const grantCtx = this.models.resolveGrantContext(grant, 'text');
    const endpoint = grantCtx.endpoint;
    if (!Array.isArray(body?.messages) || !body.messages.length || body.messages.length > 20) {
      throw new BadRequestException('模型消息无效');
    }
    if(endpoint.provider==='chatgpt'){
      if(!this.plans) throw new BadGatewayException();
      let content='';
      const controller=new AbortController();
      res.once('close',()=>controller.abort());
      for await(const chunk of this.plans.stream(endpoint.apiKey,endpoint.model,body.messages,controller.signal,!!body.response_format))content+=chunk;
      res.set('Cache-Control','no-store').json({choices:[{message:{role:'assistant',content}}]});
      return;
    }
    this.cost?.assertWithinBudget(grantCtx.owner, grantCtx);
    const disconnected = new AbortController();
    const abort = () => disconnected.abort();
    res.once('close', abort);
    try {
      const response = await upstream(`${endpoint.url}/chat/completions`, {
        method: 'POST', headers: { Authorization: `Bearer ${endpoint.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: endpoint.model, messages: body.messages, response_format: body.response_format }),
        signal: AbortSignal.any([disconnected.signal, AbortSignal.timeout(290_000)]),
      });
      const result = await bounded(response, 1024 * 1024);
      this.recordTextResponse(grantCtx, endpoint.provider, endpoint.model, body.messages, result);
      res.set('Cache-Control', 'no-store').type('application/json').send(result);
    } catch (error) {
      if (res.destroyed) return;
      if (error instanceof HttpException) throw error;
      throw new BadGatewayException('远端文字模型请求失败或超时');
    } finally {
      res.off('close', abort);
    }
  }

  @Post('voice-convert')
  async voiceConvert(@Headers('x-studio-grant') grant: string | undefined,
    @Body() body: { sourceAudio?: unknown; targetAudio?: unknown; highQuality?: unknown },
    @Req() req: Request, @Res() res: Response) {
    if (!grant || req.get('origin')) throw new NotFoundException();
    const grantCtx = this.models.resolveGrantContext(grant, 'video');
    const endpoint = grantCtx.endpoint;
    if (endpoint.url !== 'https://queue.fal.run') {
      throw new BadRequestException('当前视频模型服务商不支持远端音色转换');
    }
    const sourceAudio = decodeWav(body?.sourceAudio, MAX_AUDIO);
    const targetAudio = decodeWav(body?.targetAudio, MAX_AUDIO);
    if (!sourceAudio || !targetAudio) {
      throw new BadRequestException('音频必须为不超过 2.5 MB 的 WAV');
    }
    this.cost?.assertWithinBudget(grantCtx.owner, grantCtx);
    const disconnected = new AbortController();
    const abort = () => disconnected.abort();
    res.once('close', abort);
    const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(240_000)]);
    try {
      const result = await this.voiceConvertFal(endpoint, sourceAudio, targetAudio, body?.highQuality !== false, signal);
      this.cost?.recordVoiceConvertUsage({
        context: costContextFromGrant(grantCtx),
        provider: 'falVc',
        model: 'resemble-ai/chatterboxhd/speech-to-speech',
      });
      res.set('Cache-Control', 'no-store').type('audio/wav').send(result);
    } catch (error) {
      if (req.destroyed && res.destroyed) return;
      if (error instanceof HttpException) throw error;
      throw new BadGatewayException('远端音色转换请求失败或超时');
    } finally {
      res.off('close', abort);
    }
  }

  @Post('motion-control')
  async motionControl(@Headers('x-studio-grant') grant: string | undefined,
    @Body() body: { image?: unknown; video?: unknown; model?: unknown; characterOrientation?: unknown; keepOriginalSound?: unknown; prompt?: unknown; durationSec?: unknown },
    @Req() req: Request, @Res() res: Response) {
    if (!grant || req.get('origin')) throw new NotFoundException();
    const grantCtx = this.models.resolveGrantContext(grant, 'video');
    const endpoint = grantCtx.endpoint;
    if (endpoint.url !== 'https://queue.fal.run') {
      throw new BadRequestException('当前视频模型服务商不支持动作驱动（需要 fal）');
    }
    const image = decodeBase64Header(body?.image, MAX_IMAGE, (buf) => buf.subarray(0, 8).equals(PNG));
    if (!image) throw new BadRequestException('首帧参考图必须为不超过 5 MB 的 PNG');
    const video = decodeBase64Header(body?.video, MAX_DRIVING_VIDEO, (buf) => buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp');
    if (!video) throw new BadRequestException('参考动作视频必须为不超过 25 MB 的 MP4');
    const model = typeof body?.model === 'string' && MOTION_CONTROL_MODELS.has(body.model)
      ? body.model
      : 'fal-ai/kling-video/v2.6/pro/motion-control';
    if (body?.model !== undefined && (typeof body.model !== 'string' || !MOTION_CONTROL_MODELS.has(body.model))) {
      throw new BadRequestException('不支持的动作驱动模型');
    }
    const characterOrientation = body?.characterOrientation === undefined ? 'video' : body.characterOrientation;
    if (typeof characterOrientation !== 'string' || !MOTION_ORIENTATIONS.has(characterOrientation)) {
      throw new BadRequestException('characterOrientation 须为 video 或 image');
    }
    const keepOriginalSound = body?.keepOriginalSound === true;
    const prompt = body?.prompt === undefined ? '' : typeof body.prompt === 'string' ? body.prompt.trim() : null;
    if (prompt === null || prompt.length > 2000) throw new BadRequestException('动作驱动提示词无效（最多 2000 字）');
    const durationSec = typeof body?.durationSec === 'number' && Number.isFinite(body.durationSec) && body.durationSec > 0
      ? Math.min(30, body.durationSec)
      : 5;

    this.cost?.assertWithinBudget(grantCtx.owner, grantCtx);
    const disconnected = new AbortController();
    const abort = () => disconnected.abort();
    res.once('close', abort);
    const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(900_000)]);
    try {
      const result = await this.motionControlFal(endpoint, {
        image, video, model, characterOrientation, keepOriginalSound, prompt,
      }, signal);
      this.cost?.recordVideoUsage({
        context: costContextFromGrant(grantCtx),
        kind: 'motion_control',
        provider: 'kling',
        model,
        videoSec: durationSec,
      });
      res.set('Cache-Control', 'no-store').type('video/mp4').send(result);
    } catch (error) {
      if (req.destroyed && res.destroyed) return;
      if (error instanceof HttpException) throw error;
      throw new BadGatewayException('远端动作驱动请求失败或超时');
    } finally {
      res.off('close', abort);
    }
  }

  @Post(':kind')
  async generate(@Param('kind') kind: string, @Headers('x-studio-grant') grant: string | undefined,
    @Body() body: { prompt?: unknown; image?: unknown; images?: unknown; duration?: unknown; seed?: unknown; characterReference?: boolean; sceneReferences?: unknown; dialogueAudio?: unknown },
    @Req() req: Request, @Res() res: Response) {
    if ((kind !== 'image' && kind !== 'video') || !grant || req.get('origin')) throw new NotFoundException();
    const grantCtx = this.models.resolveGrantContext(grant, kind);
    const endpoint = grantCtx.endpoint;
    const prompt = body?.prompt;
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 24000) throw new BadRequestException('提示词无效');
    const ref = body.image;
    const image = typeof ref === 'string' && ref.length <= Math.ceil(MAX_IMAGE / 3) * 4 ? Buffer.from(ref, 'base64') : undefined;
    if (ref !== undefined && (!image || image.length > MAX_IMAGE || !image.subarray(0, 8).equals(PNG))) {
      throw new BadRequestException('参考图必须为不超过 5 MB 的 PNG');
    }
    let multiImages: Buffer[] | undefined;
    if (body.images !== undefined) {
      if (kind !== 'image' || !Array.isArray(body.images) || body.images.length < 1 || body.images.length > 4) {
        throw new BadRequestException('多参考图数量须在 1 到 4 张之间');
      }
      multiImages = body.images.map((item) => {
        const png = typeof item === 'string' && item.length <= Math.ceil(MAX_IMAGE / 3) * 4 ? Buffer.from(item, 'base64') : undefined;
        if (!png || png.length > MAX_IMAGE || !png.subarray(0, 8).equals(PNG)) {
          throw new BadRequestException('参考图必须为不超过 5 MB 的 PNG');
        }
        return png;
      });
    }
    if (body.characterReference && (!image || kind !== 'video')) throw new BadRequestException('角色参考需要定妆照和视频任务');
    if (body.characterReference && !['h3', 'h3Turbo'].includes(endpoint.provider)) {
      throw new BadRequestException('当前模型不支持单独参考定妆照。请在开场画面中点击「生成首帧」，再生成视频。');
    }
    let sceneReferences: string[] | undefined;
    const dialogue = body.dialogueAudio === undefined ? undefined : decodeWav(body.dialogueAudio, MAX_AUDIO);
    if (body.dialogueAudio !== undefined && (!dialogue || kind !== 'video' || !['h3', 'h3Turbo'].includes(endpoint.provider))) throw new BadRequestException('指定对白音频无效或模型不支持');
    if (body.sceneReferences !== undefined) {
      if (kind !== 'video' || !['h3', 'h3Turbo'].includes(endpoint.provider)) throw new BadRequestException('当前模型不支持场景参考图，请选 H3 或解除本段场景绑定。');
      if (image && endpoint.provider === 'h3Turbo') throw new BadRequestException('H3 Turbo 无法同时指定首帧（或尾帧接力）和场景参考图，请选「不使用首帧」、将本段衔接改为「标准硬切」或切换 H3 Max。');
      if (!Array.isArray(body.sceneReferences) || ![1, 2].includes(body.sceneReferences.length)) throw new BadRequestException('参考图数量无效');
      sceneReferences = body.sceneReferences.map(value => {
        const png = typeof value === 'string' && value.length <= Math.ceil(MAX_IMAGE / 3) * 4 ? Buffer.from(value, 'base64') : undefined;
        if (!png || png.length > MAX_IMAGE || !png.subarray(0, 8).equals(PNG)) throw new BadRequestException('场景与角色参考图必须为不超过 5 MB 的 PNG');
        return `data:image/png;base64,${png.toString('base64')}`;
      });
    }
    this.cost?.assertWithinBudget(grantCtx.owner, grantCtx);
    const disconnected = new AbortController();
    const abort = () => disconnected.abort();
    res.once('close', abort);
    const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(kind === 'image' ? 240_000 : 900_000)]);
    try {
      if (kind === 'image') {
        const { data, contentType } = await this.image(endpoint, prompt, multiImages ?? (image ? [image] : []), signal);
        this.cost?.recordImageUsage({
          context: costContextFromGrant(grantCtx),
          provider: endpoint.provider,
          model: endpoint.model,
          imageCount: 1,
        });
        res.set('Cache-Control', 'no-store').type(contentType).send(data);
        return;
      }
      const result = await this.video(endpoint, prompt, image, body, signal, sceneReferences, dialogue);
      const rawDuration = typeof body.duration === 'number' && Number.isFinite(body.duration) ? body.duration : 5;
      const videoSec = endpoint.provider === 'kling'
        ? (rawDuration > 5 ? 10 : 5)
        : endpoint.provider === 'h3Turbo'
          ? Math.min(15, Math.max(2, rawDuration))
          : Math.min(5, Math.max(2, rawDuration));
      this.cost?.recordVideoUsage({
        context: costContextFromGrant(grantCtx),
        kind: 'video',
        provider: endpoint.provider,
        model: endpoint.model,
        videoSec,
      });
      res.set('Cache-Control', 'no-store').type('video/mp4').send(result);
    } catch (error) {
      if (req.destroyed && res.destroyed) return;
      if (error instanceof HttpException) throw error;
      throw new BadGatewayException('远端模型请求失败或超时');
    } finally {
      res.off('close', abort);
    }
  }

  private recordTextResponse(
    grantCtx: { owner: string; projectId?: string; episodeId?: string; batchId?: string; taskId?: string },
    provider: string,
    model: string,
    messages: unknown[],
    result: Buffer,
  ) {
    if (!this.cost) return;
    let promptTokens: number | undefined;
    let completionTokens: number | undefined;
    try {
      const parsed = JSON.parse(result.toString('utf8')) as {
        usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
      };
      if (typeof parsed.usage?.prompt_tokens === 'number') promptTokens = parsed.usage.prompt_tokens;
      if (typeof parsed.usage?.completion_tokens === 'number') completionTokens = parsed.usage.completion_tokens;
    } catch {
      // Fallback to estimation if upstream response omits usage.
    }
    const inputChars = messages.reduce<number>((sum, item) => {
      const content = item && typeof item === 'object' ? (item as { content?: unknown }).content : undefined;
      return sum + (typeof content === 'string' ? content.length : 0);
    }, 0);
    this.cost.recordTextUsage({
      context: costContextFromGrant(grantCtx),
      provider,
      model,
      inputTokens: promptTokens ?? (inputChars > 0 ? Math.max(1, Math.ceil(inputChars / 3)) : 0),
      outputTokens: completionTokens ?? Math.max(1, Math.ceil(result.length / 4)),
      estimated: promptTokens === undefined || completionTokens === undefined,
    });
  }

  private async image(endpoint: { url: string; apiKey: string; model: string; provider: string }, prompt: string, images: Buffer[], signal: AbortSignal): Promise<{ data: Buffer; contentType: string }> {
    if (endpoint.url === 'https://queue.fal.run') {
      return this.falImage(endpoint, prompt, images, signal);
    }
    const format = { size: '1024x1536', output_format: 'png' };
    const headers: Record<string, string> = { Authorization: `Bearer ${endpoint.apiKey}` };
    const fields = { model: endpoint.model, prompt, ...format };
    let body: string | FormData;
    if (images.length > 0) {
      body = new FormData();
      for (const [key, value] of Object.entries(fields)) body.append(key, value);
      if (images.length === 1) {
        body.append('image', new Blob([new Uint8Array(images[0])], { type: 'image/png' }), 'reference.png');
      } else {
        images.forEach((img, idx) => {
          body instanceof FormData && body.append('image[]', new Blob([new Uint8Array(img)], { type: 'image/png' }), `reference_${idx + 1}.png`);
        });
      }
    } else {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(fields);
    }
    const response = await upstream(`${endpoint.url}/images/${images.length > 0 ? 'edits' : 'generations'}`, { method: 'POST', headers, body, signal });
    const result = JSON.parse((await bounded(response, MAX_IMAGE_RESPONSE)).toString());
    return { data: decodePng(result.data?.[0]?.b64_json), contentType: 'image/png' };
  }

  private async falImage(
    endpoint: { url: string; apiKey: string; model: string; provider: string },
    prompt: string,
    images: Buffer[],
    signal: AbortSignal,
  ): Promise<{ data: Buffer; contentType: string }> {
    const hasRefs = images.length > 0;
    const imageUrls = hasRefs
      ? await Promise.all(
          images.map((img, idx) => this.uploadFalFile(endpoint.apiKey, `ref_${idx + 1}.png`, 'image/png', img, signal)),
        )
      : [];

    let model = endpoint.model;
    let input: Record<string, unknown>;
    if (endpoint.provider === 'seedream') {
      model = hasRefs ? endpoint.model : 'fal-ai/bytedance/seedream/v4.5/text-to-image';
      input = {
        prompt,
        ...(hasRefs && { image_urls: imageUrls }),
        image_size: 'portrait_16_9',
        num_images: 1,
        max_images: 1,
      };
    } else if (endpoint.provider === 'klingImage') {
      model = hasRefs ? endpoint.model : 'fal-ai/kling-image/v3/text-to-image';
      input = {
        prompt: hasRefs ? formatKlingImagePrompt(prompt, images.length) : prompt,
        ...(hasRefs && { image_urls: imageUrls }),
        aspect_ratio: '9:16',
        resolution: '1K',
        output_format: 'png',
        num_images: 1,
      };
    } else {
      model = hasRefs ? endpoint.model : 'fal-ai/nano-banana-2';
      input = {
        prompt,
        ...(hasRefs && { image_urls: imageUrls }),
        aspect_ratio: '9:16',
        resolution: '1K',
        output_format: 'png',
        num_images: 1,
      };
    }

    const headers = { Authorization: `Key ${endpoint.apiKey}`, 'Content-Type': 'application/json' };
    const submitted = await upstream(`${endpoint.url}/${model}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(input),
      signal,
    }, '提交图片生成任务');
    const submitBody = JSON.parse((await bounded(submitted, 65536)).toString()) as {
      request_id?: unknown;
      status_url?: unknown;
      response_url?: unknown;
    };
    const id = submitBody.request_id;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) {
      throw new BadGatewayException('服务商未返回任务 ID');
    }
    const fallbackBase = `${endpoint.url}/${model.split('/').slice(0, 2).join('/')}/requests/${id}`;
    const statusUrl = resolveFalQueueUrl(submitBody.status_url, `${fallbackBase}/status`, endpoint.url);
    const responseUrl = resolveFalQueueUrl(submitBody.response_url, fallbackBase, endpoint.url);

    for (;;) {
      const status = await upstream(statusUrl, { headers, signal }, '查询图片生成状态');
      const { status: phase } = JSON.parse((await bounded(status, 65536)).toString());
      if (phase === 'COMPLETED') break;
      if (phase !== 'IN_QUEUE' && phase !== 'IN_PROGRESS') throw new BadGatewayException('远端图片生成未完成');
      await delay(1500, undefined, { signal });
    }

    const result = JSON.parse((await bounded(await upstream(responseUrl, { headers, signal }, '获取图片生成结果'), 262144)).toString()) as {
      images?: Array<{ url?: unknown }>;
    };
    const rawImageUrl = result.images?.[0]?.url;
    let imageUrl: URL;
    try {
      imageUrl = new URL(typeof rawImageUrl === 'string' ? rawImageUrl : '');
    } catch {
      throw new BadGatewayException('服务商返回了无效的图片下载地址');
    }
    if (imageUrl.protocol !== 'https:' || !imageUrl.hostname.endsWith('.fal.media') || imageUrl.username || imageUrl.password || imageUrl.port) {
      throw new BadGatewayException('服务商返回了无效的图片下载地址');
    }
    const data = await bounded(await upstream(imageUrl.href, { signal }, '下载图片文件'), MAX_IMAGE_RESPONSE);
    return { data, contentType: detectImageMime(data) };
  }

  private async video(endpoint: { url: string; apiKey: string; model: string; provider: string }, prompt: string, image: Buffer | undefined,
    body: { duration?: unknown; seed?: unknown; characterReference?: boolean }, signal: AbortSignal, sceneReferences?: string[], dialogue?: Buffer) {
    const headers = { Authorization: `Key ${endpoint.apiKey}`, 'Content-Type': 'application/json' };
    let model = image ? endpoint.model : endpoint.model.replace(/\/(image|reference)-to-video$/, '/text-to-video');
    let visualInput: Record<string, unknown> = image
      ? { [endpoint.provider === 'kling' ? 'start_image_url' : 'image_url']: `data:image/png;base64,${image.toString('base64')}` }
      : { aspect_ratio: '9:16' };
    if (image && body.characterReference) {
      model = endpoint.model.replace(/\/(image|reference)-to-video$/, '/reference-to-video');
      visualInput = { reference_image_urls: [`data:image/png;base64,${image.toString('base64')}`], aspect_ratio: '9:16' };
    }
    if (sceneReferences) {
      model = endpoint.model.replace(/\/(image|reference)-to-video$/, '/reference-to-video');
      visualInput.reference_image_urls = sceneReferences;
    }
    const rawDuration = typeof body.duration === 'number' && Number.isFinite(body.duration) ? body.duration : 5;
    const h3Duration = Math.min(5, Math.max(2, rawDuration));
    const h3TurboDuration = Math.min(15, Math.max(2, rawDuration) + 0.05);
    const seed = typeof body.seed === 'number' && Number.isSafeInteger(body.seed) ? body.seed : undefined;
    const input = endpoint.provider === 'kling'
      ? { prompt, ...visualInput, duration: rawDuration > 5 ? '10' : '5', generate_audio: true }
      : { prompt, ...visualInput, duration: endpoint.provider === 'h3Turbo' ? h3TurboDuration : h3Duration + 0.05,
          resolution: '768P', prompt_expansion_mode: 'disabled', seed,
          ...(dialogue && { target_audio_url: `data:audio/wav;base64,${dialogue.toString('base64')}` }) };
    const submitted = await upstream(`${endpoint.url}/${model}`, { method: 'POST', headers, body: JSON.stringify(input), signal }, '提交视频生成任务');
    const { request_id: id } = JSON.parse((await bounded(submitted, 65536)).toString());
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new BadGatewayException('服务商未返回任务 ID');
    const path = `${endpoint.url}/${endpoint.model.split('/').slice(0, 2).join('/')}/requests/${id}`;
    for (;;) {
      const status = await upstream(`${path}/status`, { headers, signal }, '查询视频生成状态');
      const { status: phase } = JSON.parse((await bounded(status, 65536)).toString());
      if (phase === 'COMPLETED') break;
      if (phase !== 'IN_QUEUE' && phase !== 'IN_PROGRESS') throw new BadGatewayException('远端视频生成未完成');
      await delay(3000, undefined, { signal });
    }
    const result = JSON.parse((await bounded(await upstream(path, { headers, signal }, '获取视频生成结果'), 262144)).toString());
    const url = new URL(result.video?.url);
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.fal.media') || url.username || url.password || url.port) {
      throw new BadGatewayException('服务商返回了无效的下载地址');
    }
    const data = await bounded(await upstream(url.href, { signal }, '下载视频文件'), MAX_VIDEO);
    if (data.subarray(4, 8).toString('ascii') !== 'ftyp') throw new BadGatewayException('服务商未返回 MP4 视频');
    return data;
  }

  private async voiceConvertFal(
    endpoint: { url: string; apiKey: string },
    sourceAudio: Buffer,
    targetAudio: Buffer,
    highQuality: boolean,
    signal: AbortSignal,
  ) {
    const headers = { Authorization: `Key ${endpoint.apiKey}`, 'Content-Type': 'application/json' };
    const input = {
      source_audio_url: `data:audio/wav;base64,${sourceAudio.toString('base64')}`,
      target_voice_audio_url: `data:audio/wav;base64,${targetAudio.toString('base64')}`,
      high_quality_audio: highQuality,
    };
    const submitted = await upstream(`${endpoint.url}/resemble-ai/chatterboxhd/speech-to-speech`, {
      method: 'POST', headers, body: JSON.stringify(input), signal,
    }, '提交音色转换任务');
    const { request_id: id } = JSON.parse((await bounded(submitted, 65536)).toString());
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new BadGatewayException('服务商未返回任务 ID');
    const path = `${endpoint.url}/resemble-ai/chatterboxhd/requests/${id}`;
    for (;;) {
      const status = await upstream(`${path}/status`, { headers, signal }, '查询音色转换状态');
      const { status: phase } = JSON.parse((await bounded(status, 65536)).toString());
      if (phase === 'COMPLETED') break;
      if (phase !== 'IN_QUEUE' && phase !== 'IN_PROGRESS') throw new BadGatewayException('远端音色转换未完成');
      await delay(1500, undefined, { signal });
    }
    const result = JSON.parse((await bounded(await upstream(path, { headers, signal }, '获取音色转换结果'), 262144)).toString());
    const url = new URL(result.audio?.url);
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.fal.media') || url.username || url.password || url.port) {
      throw new BadGatewayException('服务商返回了无效的音频地址');
    }
    const data = await bounded(await upstream(url.href, { signal }, '下载音色转换音频'), MAX_AUDIO_RESPONSE);
    if (!isWavBuffer(data)) throw new BadGatewayException('服务商未返回 WAV 音频');
    return data;
  }

  private async uploadFalFile(
    apiKey: string,
    fileName: string,
    contentType: string,
    data: Buffer,
    signal: AbortSignal,
  ): Promise<string> {
    const storageBase = (process.env.FAL_STORAGE_BASE_URL ?? 'https://rest.alpha.fal.ai').replace(/\/+$/, '');
    const initRes = await upstream(`${storageBase}/storage/upload/initiate?storage_type=fal-cdn-v3`, {
      method: 'POST',
      headers: { Authorization: `Key ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ file_name: fileName, content_type: contentType }),
      signal,
    }, '初始化素材上传');
    const parsed = JSON.parse((await bounded(initRes, 65536)).toString()) as { upload_url?: unknown; file_url?: unknown };
    if (typeof parsed.upload_url !== 'string' || typeof parsed.file_url !== 'string') {
      throw new BadGatewayException('文件上传初始化失败');
    }
    const uploadUrl = new URL(parsed.upload_url);
    const fileUrl = new URL(parsed.file_url);
    const allowLocal = Boolean(process.env.FAL_STORAGE_BASE_URL);
    if (!allowLocal && (uploadUrl.protocol !== 'https:' || uploadUrl.username || uploadUrl.password || uploadUrl.port)) {
      throw new BadGatewayException('文件上传地址无效');
    }
    if (!allowLocal && (fileUrl.protocol !== 'https:' || (!fileUrl.hostname.endsWith('.fal.media') && !fileUrl.hostname.endsWith('.fal.ai')) || fileUrl.username || fileUrl.password || fileUrl.port)) {
      throw new BadGatewayException('上传后的文件地址无效');
    }
    await upstream(uploadUrl.href, {
      method: 'PUT',
      headers: { 'Content-Type': contentType },
      body: new Uint8Array(data),
      signal,
    }, '上传素材到存储');
    return fileUrl.href;
  }

  private async motionControlFal(
    endpoint: { url: string; apiKey: string },
    opts: {
      image: Buffer;
      video: Buffer;
      model: string;
      characterOrientation: string;
      keepOriginalSound: boolean;
      prompt: string;
    },
    signal: AbortSignal,
  ) {
    const [imageUrl, videoUrl] = await Promise.all([
      this.uploadFalFile(endpoint.apiKey, 'character.png', 'image/png', opts.image, signal),
      this.uploadFalFile(endpoint.apiKey, 'driving.mp4', 'video/mp4', opts.video, signal),
    ]);
    const headers = { Authorization: `Key ${endpoint.apiKey}`, 'Content-Type': 'application/json' };
    const input: Record<string, unknown> = {
      image_url: imageUrl,
      video_url: videoUrl,
      character_orientation: opts.characterOrientation,
      keep_original_sound: opts.keepOriginalSound,
      ...(opts.prompt && { prompt: opts.prompt }),
    };
    const submitted = await upstream(`${endpoint.url}/${opts.model}`, {
      method: 'POST', headers, body: JSON.stringify(input), signal,
    }, '提交动作驱动任务');
    const { request_id: id } = JSON.parse((await bounded(submitted, 65536)).toString());
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new BadGatewayException('服务商未返回任务 ID');
    const path = `${endpoint.url}/fal-ai/kling-video/requests/${id}`;
    for (;;) {
      const status = await upstream(`${path}/status`, { headers, signal }, '查询动作驱动状态');
      const { status: phase } = JSON.parse((await bounded(status, 65536)).toString());
      if (phase === 'COMPLETED') break;
      if (phase !== 'IN_QUEUE' && phase !== 'IN_PROGRESS') throw new BadGatewayException('远端动作驱动生成未完成');
      await delay(3000, undefined, { signal });
    }
    const result = JSON.parse((await bounded(await upstream(path, { headers, signal }, '获取动作驱动结果'), 262144)).toString());
    const url = new URL(result.video?.url);
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.fal.media') || url.username || url.password || url.port) {
      throw new BadGatewayException('服务商返回了无效的下载地址');
    }
    const data = await bounded(await upstream(url.href, { signal }, '下载动作驱动视频'), MAX_VIDEO);
    if (data.subarray(4, 8).toString('ascii') !== 'ftyp') throw new BadGatewayException('服务商未返回 MP4 视频');
    return data;
  }
}

function costContextFromGrant(grantCtx: {
  owner: string;
  projectId?: string;
  episodeId?: string;
  batchId?: string;
  taskId?: string;
}): CostContext {
  return {
    owner: grantCtx.owner,
    ...(grantCtx.projectId && { projectId: grantCtx.projectId }),
    ...(grantCtx.episodeId && { episodeId: grantCtx.episodeId }),
    ...(grantCtx.batchId && { batchId: grantCtx.batchId }),
    ...(grantCtx.taskId && { taskId: grantCtx.taskId }),
  };
}

function decodeBase64Header(value: unknown, maxBytes: number, check: (buf: Buffer) => boolean): Buffer | undefined {
  if (typeof value !== 'string' || value.length > Math.ceil(maxBytes / 3) * 4) return undefined;
  const data = Buffer.from(value, 'base64');
  if (!data.length || data.length > maxBytes || !check(data)) return undefined;
  return data;
}

function isWavBuffer(data: Buffer) {
  return data.length >= 12 && data.subarray(0, 4).equals(RIFF) && data.subarray(8, 12).equals(WAVE);
}

function decodeWav(value: unknown, maxBytes: number): Buffer | undefined {
  if (typeof value !== 'string' || value.length > Math.ceil(maxBytes / 3) * 4) return undefined;
  const data = Buffer.from(value, 'base64');
  if (!data.length || data.length > maxBytes || !isWavBuffer(data)) return undefined;
  return data;
}

function decodePng(value: unknown) {
  const data = Buffer.from(typeof value === 'string' ? value : '', 'base64');
  if (!data.subarray(0, 8).equals(PNG)) throw new BadGatewayException('服务商未返回 PNG 图片');
  return data;
}

function detectImageMime(data: Buffer): string {
  if (data.length >= 8 && data.subarray(0, 8).equals(PNG)) return 'image/png';
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length >= 12 && data.subarray(0, 4).equals(RIFF) && data.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  throw new BadGatewayException('服务商未返回有效图片');
}

function resolveFalQueueUrl(raw: unknown, fallback: string, baseUrl: string): string {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    const parsed = new URL(raw);
    const base = new URL(baseUrl);
    if (parsed.origin !== base.origin || parsed.username || parsed.password || !parsed.pathname.startsWith('/')) {
      return fallback;
    }
    return parsed.href;
  } catch {
    return fallback;
  }
}

export function formatKlingImagePrompt(prompt: string, imageCount: number): string {
  const normalized = prompt.replace(/(?<!@)\bImage\s+([1-9]\d*)\b/gi, '@Image$1');
  if (imageCount <= 0 || /@Image[1-9]\d*/.test(normalized)) return normalized;
  const refs = Array.from({ length: imageCount }, (_, idx) => `@Image${idx + 1}`).join(', ');
  return `Based on ${refs}: ${normalized}`;
}

function sanitizeUpstreamDetail(raw: string): string {
  let msg = '';
  try {
    const parsed = JSON.parse(raw) as { detail?: unknown; message?: unknown; error?: unknown };
    if (typeof parsed.detail === 'string') msg = parsed.detail;
    else if (Array.isArray(parsed.detail)) {
      msg = parsed.detail
        .map((item) => (typeof item === 'string' ? item : item && typeof item === 'object' && 'msg' in item ? String((item as { msg: unknown }).msg) : ''))
        .filter(Boolean)
        .join('; ');
    } else if (typeof parsed.message === 'string') msg = parsed.message;
    else if (typeof parsed.error === 'string') msg = parsed.error;
  } catch {
    msg = raw;
  }
  return msg.replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 180);
}

async function upstream(url: string, init: RequestInit, stage?: string) {
  const response = await fetch(url, { ...init, redirect: 'error' });
  if (!response.ok) {
    let detail = '';
    try {
      const snippet = (await bounded(response, 2048)).toString('utf8');
      detail = sanitizeUpstreamDetail(snippet);
    } catch {
      await response.body?.cancel().catch(() => {});
    }
    const prefix = stage ? `[${stage}] ` : '';
    const hint = response.status === 403 && /exhausted\s*balance|locked/i.test(detail)
      ? '（fal 账户余额不足或已锁定，请到 fal.ai/dashboard/billing 检查余额）'
      : '';
    throw new BadGatewayException(`${prefix}服务商返回 HTTP ${response.status}${detail ? `：${detail}` : ''}${hint}`);
  }
  return response;
}

async function bounded(response: globalThis.Response, limit: number) {
  const reader = response.body?.getReader();
  if (!reader) throw new BadGatewayException('服务商返回空响应');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.length;
      if (size > limit) throw new BadGatewayException('服务商响应超过大小限制');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
