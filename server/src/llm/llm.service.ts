import { Injectable, Logger, Optional } from '@nestjs/common';
import { ModelSettings } from './model-settings';
import { ConfigService } from '@nestjs/config';
import { readSseData } from '../common/sse';
import { mockStoryboard } from '../storyboard/mock-storyboard';
import { buildStoryboardMessages, ChatMessage, StoryboardInput } from '../storyboard/storyboard.prompt';

export class UpstreamError extends Error {
  constructor(readonly status: number) {
    super(`upstream responded ${status}`);
  }
}

/**
 * 调用 OpenAI 兼容的 Chat Completions 流式接口（DeepSeek、通义千问、豆包等都兼容），产出文本增量。
 *
 * 按账号读取模型管理设置，默认使用本地 LM Studio。演示数据须显式启用。
 * 各功能共用 `streamChat`，各自只负责拼消息和提供模拟数据。
 */
@Injectable()
export class LlmService {
  private readonly logger = new Logger(LlmService.name);

  constructor(private readonly config: ConfigService, @Optional() private readonly models?: ModelSettings) {}

  streamStoryboard(input: StoryboardInput, signal: AbortSignal, owner = 'local'): AsyncGenerator<string> {
    const endpoint = this.endpoint(owner);
    if (endpoint) return this.streamChat(buildStoryboardMessages(input), { temperature: 0.7 }, signal, endpoint);
    if (this.models) return mockStoryboard(signal);
    if (!this.hasKey) return mockStoryboard(signal);
    return this.streamChat(buildStoryboardMessages(input), { temperature: 0.7 }, signal);
  }

  streamVlog(messages: ChatMessage[], signal: AbortSignal, owner = 'local'): AsyncGenerator<string> | null {
    return this.streamText(messages, signal, owner, 0.5);
  }

  streamText(messages: ChatMessage[], signal: AbortSignal, owner = 'local', temperature = 0.7): AsyncGenerator<string> | null {
    const endpoint = this.endpoint(owner);
    if (endpoint) return this.streamChat(messages, { temperature }, signal, endpoint);
    if (this.models) return null;
    const baseUrl = this.config.get<string>('VLOG_LLM_BASE_URL')?.trim();
    if (baseUrl) {
      const model = this.config.get<string>('VLOG_LLM_MODEL')?.trim();
      if (!model) throw new UpstreamError(503);
      return this.streamChat(messages, { temperature }, signal, {
        baseUrl, model, apiKey: this.config.get<string>('VLOG_LLM_API_KEY'),
      });
    }
    return this.hasKey ? this.streamChat(messages, { temperature }, signal) : null;
  }

  private endpoint(owner: string) {
    if (!this.models) return undefined;
    const remote = this.models.endpoint(owner, 'text');
    if (remote) return { baseUrl: remote.url, model: remote.model, apiKey: remote.apiKey };
    if (this.config.get('LLM_DEMO_MODE') === '1') return undefined;
    return {
      baseUrl: this.config.get('LOCAL_LLM_BASE_URL') || this.config.get('VLOG_LLM_BASE_URL') || 'http://127.0.0.1:1234/v1',
      model: this.config.get('LOCAL_LLM_MODEL') || this.config.get('VLOG_LLM_MODEL') || 'google/gemma-4-e4b',
      apiKey: this.config.get<string>('LOCAL_LLM_API_KEY') || this.config.get<string>('VLOG_LLM_API_KEY'),
    };
  }

  private get hasKey(): boolean {
    return Boolean(this.config.get<string>('LLM_API_KEY'));
  }

  private async *streamChat(
    messages: ChatMessage[],
    options: { temperature: number },
    signal: AbortSignal,
    endpoint?: { baseUrl: string; model: string; apiKey?: string },
  ): AsyncGenerator<string> {
    const { apiKey, baseUrl, model } = endpoint ?? {
      apiKey: this.config.get<string>('LLM_API_KEY'),
      baseUrl: this.config.get<string>('LLM_BASE_URL') ?? 'https://api.deepseek.com/v1',
      model: this.config.get<string>('LLM_MODEL') ?? 'deepseek-chat',
    };
    const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(600_000)]),
      headers: {
        ...(apiKey && { Authorization: `Bearer ${apiKey}` }),
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      // 必须流式：有的中转网关对非流式请求 60 秒就超时，长输出会被截断
      body: JSON.stringify({ model, stream: true, temperature: options.temperature, messages }),
    }).catch(error => { if (signal.aborted) throw error; throw new UpstreamError(503); });
    if (!response.ok || !response.body) {
      // 不记录响应体：可能回显用户的故事内容
      this.logger.warn(`上游模型返回 ${response.status}`);
      throw new UpstreamError(response.status);
    }

    for await (const data of readSseData(response.body)) {
      if (data === '[DONE]') return;
      const text = extractDelta(data);
      if (text) yield text;
    }
  }
}

function extractDelta(data: string): string {
  try {
    const json = JSON.parse(data) as { choices?: Array<{ delta?: { content?: unknown } }> };
    const content = json.choices?.[0]?.delta?.content;
    return typeof content === 'string' ? content : '';
  } catch {
    return '';
  }
}
