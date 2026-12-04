import { BadGatewayException, BadRequestException, Body, Controller, Headers, NotFoundException, Param, Post, Req, Res } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { setTimeout as delay } from 'node:timers/promises';
import { ModelSettings } from './model-settings';

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const MAX_IMAGE = 5 * 1024 * 1024;
const MAX_IMAGE_RESPONSE = 25 * 1024 * 1024;
const MAX_VIDEO = 96 * 1024 * 1024;

@Controller('internal/model-media')
@SkipThrottle()
export class ModelMediaController {
  constructor(private readonly models: ModelSettings) {}

  @Post('text')
  async text(@Headers('x-studio-grant') grant: string | undefined,
    @Body() body: { messages?: unknown; response_format?: unknown }, @Req() req: Request, @Res() res: Response) {
    if (!grant || req.get('origin')) throw new NotFoundException();
    const endpoint = this.models.resolveGrant(grant, 'text');
    if (!Array.isArray(body?.messages) || !body.messages.length || body.messages.length > 20) {
      throw new BadRequestException('模型消息无效');
    }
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
      res.set('Cache-Control', 'no-store').type('application/json').send(result);
    } catch (error) {
      if (res.destroyed) return;
      if (error instanceof BadGatewayException) throw error;
      throw new BadGatewayException('远端文字模型请求失败或超时');
    } finally {
      res.off('close', abort);
    }
  }

  @Post(':kind')
  async generate(@Param('kind') kind: string, @Headers('x-studio-grant') grant: string | undefined,
    @Body() body: { prompt?: unknown; image?: unknown; duration?: unknown; seed?: unknown },
    @Req() req: Request, @Res() res: Response) {
    if ((kind !== 'image' && kind !== 'video') || !grant || req.get('origin')) throw new NotFoundException();
    const endpoint = this.models.resolveGrant(grant, kind);
    const prompt = body?.prompt;
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 24000) throw new BadRequestException('提示词无效');
    const ref = body.image;
    const image = typeof ref === 'string' && ref.length <= Math.ceil(MAX_IMAGE / 3) * 4 ? Buffer.from(ref, 'base64') : undefined;
    if ((kind === 'video' || ref !== undefined) && (!image || image.length > MAX_IMAGE || !image.subarray(0, 8).equals(PNG))) {
      throw new BadRequestException('参考图必须为不超过 5 MB 的 PNG');
    }
    const disconnected = new AbortController();
    const abort = () => disconnected.abort();
    res.once('close', abort);
    const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(kind === 'image' ? 240_000 : 900_000)]);
    try {
      const result = kind === 'image'
        ? await this.image(endpoint, prompt, image, signal)
        : await this.video(endpoint, prompt, image!, body, signal);
      res.set('Cache-Control', 'no-store').type(kind === 'image' ? 'image/png' : 'video/mp4').send(result);
    } catch (error) {
      if (req.destroyed && res.destroyed) return;
      if (error instanceof BadGatewayException) throw error;
      throw new BadGatewayException('远端模型请求失败或超时');
    } finally {
      res.off('close', abort);
    }
  }

  private async image(endpoint: { url: string; apiKey: string; model: string; provider: string }, prompt: string, image: Buffer | undefined, signal: AbortSignal) {
    const format = { size: '1024x1536', output_format: 'png' };
    const headers: Record<string, string> = { Authorization: `Bearer ${endpoint.apiKey}` };
    const fields = { model: endpoint.model, prompt, ...format };
    let body: string | FormData;
    if (image) {
      body = new FormData();
      for (const [key, value] of Object.entries(fields)) body.append(key, value);
      body.append('image', new Blob([new Uint8Array(image)], { type: 'image/png' }), 'reference.png');
    } else {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(fields);
    }
    const response = await upstream(`${endpoint.url}/images/${image ? 'edits' : 'generations'}`, { method: 'POST', headers, body, signal });
    const result = JSON.parse((await bounded(response, MAX_IMAGE_RESPONSE)).toString());
    return decodePng(result.data?.[0]?.b64_json);
  }

  private async video(endpoint: { url: string; apiKey: string; model: string; provider: string }, prompt: string, image: Buffer,
    body: { duration?: unknown; seed?: unknown }, signal: AbortSignal) {
    const headers = { Authorization: `Key ${endpoint.apiKey}`, 'Content-Type': 'application/json' };
    const source = `data:image/png;base64,${image.toString('base64')}`;
    const duration = typeof body.duration === 'number' ? Math.min(5, Math.max(2, body.duration)) : 5;
    const seed = typeof body.seed === 'number' && Number.isSafeInteger(body.seed) ? body.seed : undefined;
    const input = endpoint.provider === 'h3'
      ? { prompt, image_url: source, duration: duration + 0.05, resolution: '768P', prompt_expansion_mode: 'disabled', seed }
      : { prompt, start_image_url: source, duration: '5', generate_audio: false };
    const submitted = await upstream(`${endpoint.url}/${endpoint.model}`, { method: 'POST', headers, body: JSON.stringify(input), signal });
    const { request_id: id } = JSON.parse((await bounded(submitted, 65536)).toString());
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new BadGatewayException('服务商未返回任务 ID');
    const path = `${endpoint.url}/${endpoint.model.split('/').slice(0, 2).join('/')}/requests/${id}`;
    for (;;) {
      const status = await upstream(`${path}/status`, { headers, signal });
      const { status: phase } = JSON.parse((await bounded(status, 65536)).toString());
      if (phase === 'COMPLETED') break;
      if (phase !== 'IN_QUEUE' && phase !== 'IN_PROGRESS') throw new BadGatewayException('远端视频生成未完成');
      await delay(3000, undefined, { signal });
    }
    const result = JSON.parse((await bounded(await upstream(path, { headers, signal }), 262144)).toString());
    const url = new URL(result.video?.url);
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.fal.media') || url.username || url.password || url.port) {
      throw new BadGatewayException('服务商返回了无效的下载地址');
    }
    const data = await bounded(await upstream(url.href, { signal }), MAX_VIDEO);
    if (data.subarray(4, 8).toString('ascii') !== 'ftyp') throw new BadGatewayException('服务商未返回 MP4 视频');
    return data;
  }
}

function decodePng(value: unknown) {
  const data = Buffer.from(typeof value === 'string' ? value : '', 'base64');
  if (!data.subarray(0, 8).equals(PNG)) throw new BadGatewayException('服务商未返回 PNG 图片');
  return data;
}

async function upstream(url: string, init: RequestInit) {
  const response = await fetch(url, { ...init, redirect: 'error' });
  if (!response.ok) {
    await response.body?.cancel();
    throw new BadGatewayException(`服务商返回 HTTP ${response.status}`);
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
