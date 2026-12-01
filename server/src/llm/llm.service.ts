import { Injectable, Logger } from '@nestjs/common';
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
 * 不绑定某一家 SDK：换模型只改环境变量。没有配置 Key 时走模拟数据。
 * 各功能共用 `streamChat`，各自只负责拼消息和提供模拟数据。
 */
@Injectable()
export class LlmService {
  private readonly logger = new Logger(LlmService.name);

  constructor(private readonly config: ConfigService) {}

  streamStoryboard(input: StoryboardInput, signal: AbortSignal): AsyncGenerator<string> {
    if (!this.hasKey) return mockStoryboard(signal);
    return this.streamChat(buildStoryboardMessages(input), { temperature: 0.7 }, signal);
  }

  streamVlog(messages: ChatMessage[], signal: AbortSignal): AsyncGenerator<string> | null {
    const baseUrl = this.config.get<string>('VLOG_LLM_BASE_URL')?.trim();
    if (baseUrl) {
      const model = this.config.get<string>('VLOG_LLM_MODEL')?.trim();
      if (!model) throw new UpstreamError(503);
      return this.streamChat(messages, { temperature: 0.5 }, signal, {
        baseUrl, model, apiKey: this.config.get<string>('VLOG_LLM_API_KEY'),
      });
    }
    return this.hasKey ? this.streamChat(messages, { temperature: 0.5 }, signal) : null;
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
      signal,
      headers: {
        ...(apiKey && { Authorization: `Bearer ${apiKey}` }),
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      // 必须流式：有的中转网关对非流式请求 60 秒就超时，长输出会被截断
      body: JSON.stringify({ model, stream: true, temperature: options.temperature, messages }),
    });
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
