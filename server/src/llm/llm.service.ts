import { Antigravity } from './antigravity';
import {ChatGPT} from './chatgpt';
import { BadGatewayException, HttpException, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { readSseData } from '../common/sse';
import { CostService } from '../cost/cost.service';
import type { CostContext } from '../cost/cost.types';
import { mockStoryboard } from '../storyboard/mock-storyboard';
import { buildStoryboardMessages, ChatMessage, StoryboardInput } from '../storyboard/storyboard.prompt';
import { ModelSettings } from './model-settings';

export class UpstreamError extends Error {
  constructor(readonly status: number) {
    super(`upstream responded ${status}`);
  }
}

export type LlmCostContext = Omit<CostContext, 'owner'>;

interface ResolvedLlmEndpoint {
  baseUrl: string;
  model: string;
  apiKey?: string;
  provider: string;
  isLocal: boolean;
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

  constructor(
    private readonly config: ConfigService,
    @Optional() private readonly models?: ModelSettings,
    @Optional() private readonly cost?: CostService,
    @Optional() private readonly plans?:ChatGPT,
    @Optional() private readonly antigravity?: Antigravity,
  ) {}

  streamStoryboard(input: StoryboardInput, signal: AbortSignal, owner = 'local', costContext?: LlmCostContext): AsyncGenerator<string> {
    const endpoint = this.endpoint(owner);
    if (endpoint) return this.streamChat(buildStoryboardMessages(input), { temperature: 0.7 }, signal, endpoint, owner, costContext);
    if (this.models) return mockStoryboard(signal);
    if (!this.hasKey) return mockStoryboard(signal);
    return this.streamChat(buildStoryboardMessages(input), { temperature: 0.7 }, signal, undefined, owner, costContext);
  }

  streamVlog(messages: ChatMessage[], signal: AbortSignal, owner = 'local', costContext?: LlmCostContext): AsyncGenerator<string> | null {
    return this.streamText(messages, signal, owner, 0.5, costContext);
  }

  streamText(messages: ChatMessage[], signal: AbortSignal, owner = 'local', temperature = 0.7, costContext?: LlmCostContext): AsyncGenerator<string> | null {
    const endpoint = this.endpoint(owner);
    if (endpoint) return this.streamChat(messages, { temperature }, signal, endpoint, owner, costContext);
    if (this.models) return null;
    const baseUrl = this.config.get<string>('VLOG_LLM_BASE_URL')?.trim();
    if (baseUrl) {
      const model = this.config.get<string>('VLOG_LLM_MODEL')?.trim();
      if (!model) throw new UpstreamError(503);
      return this.streamChat(messages, { temperature }, signal, {
        baseUrl,
        model,
        apiKey: this.config.get<string>('VLOG_LLM_API_KEY'),
        provider: inferProvider(baseUrl),
        isLocal: isLocalBaseUrl(baseUrl),
      }, owner, costContext);
    }
    return this.hasKey ? this.streamChat(messages, { temperature }, signal, undefined, owner, costContext) : null;
  }

  private endpoint(owner: string): ResolvedLlmEndpoint | undefined {
    if (!this.models) return undefined;
    const remote = this.models.endpoint(owner, 'text');
    if (remote) return { baseUrl: remote.url, model: remote.model, apiKey: remote.apiKey, provider: remote.provider, isLocal: false };
    if (this.config.get('LLM_DEMO_MODE') === '1') return undefined;
    const baseUrl = this.config.get('LOCAL_LLM_BASE_URL') || this.config.get('VLOG_LLM_BASE_URL') || 'http://127.0.0.1:1234/v1';
    return {
      baseUrl,
      model: this.config.get('LOCAL_LLM_MODEL') || this.config.get('VLOG_LLM_MODEL') || 'google/gemma-4-e4b',
      apiKey: this.config.get<string>('LOCAL_LLM_API_KEY') || this.config.get<string>('VLOG_LLM_API_KEY'),
      provider: isLocalBaseUrl(baseUrl) ? 'local' : inferProvider(baseUrl),
      isLocal: isLocalBaseUrl(baseUrl),
    };
  }

  async testProfile(owner:string,id:string){
    const remote=this.models!.endpoint(owner,'text',id)!;
    try{
      let output='';
      for await(const chunk of this.streamChat([{role:'user',content:'Reply only OK'}],{temperature:0.2},AbortSignal.timeout(45000),{baseUrl:remote.url,model:remote.model,apiKey:remote.apiKey,provider:remote.provider,isLocal:false},owner))output+=chunk;
      if(!output.trim())throw new BadGatewayException('测试未返回文字');
    }catch(error){
      if(error instanceof HttpException)throw error;
      throw new BadGatewayException(error instanceof UpstreamError?'文字测试失败 HTTP '+error.status:'文字测试未完成');
    }
  }

  private get hasKey(): boolean {
    return Boolean(this.config.get<string>('LLM_API_KEY'));
  }

  private async *streamChat(
    messages: ChatMessage[],
    options: { temperature: number },
    signal: AbortSignal,
    endpoint?: ResolvedLlmEndpoint,
    owner = 'local',
    costContext?: LlmCostContext,
  ): AsyncGenerator<string> {
    const resolved: ResolvedLlmEndpoint = endpoint ?? (() => {
      const baseUrl = this.config.get<string>('LLM_BASE_URL') ?? 'https://api.deepseek.com/v1';
      return {
        apiKey: this.config.get<string>('LLM_API_KEY'),
        baseUrl,
        model: this.config.get<string>('LLM_MODEL') ?? 'deepseek-chat',
        provider: inferProvider(baseUrl),
        isLocal: isLocalBaseUrl(baseUrl),
      };
    })();

    if(resolved.provider==='chatgpt'){
      if(!this.plans || !resolved.apiKey)throw new UpstreamError(503);
      yield* this.plans.stream(resolved.apiKey,resolved.model,messages,signal);
      return;
    }
    if (resolved.provider === 'antigravity') {
      if (!this.antigravity) throw new UpstreamError(503);
      yield* this.antigravity.stream(resolved.model, messages, signal);
      return;
    }
    if (!resolved.isLocal && this.cost) {
      this.cost.assertWithinBudget(owner, costContext);
    }

    const { apiKey, baseUrl, model, provider } = resolved;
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

    let outputChars = 0;
    let usagePromptTokens: number | undefined;
    let usageCompletionTokens: number | undefined;
    try {
      for await (const data of readSseData(response.body)) {
        if (data === '[DONE]') return;
        const parsed = extractChunk(data);
        if (parsed.usage) {
          usagePromptTokens = parsed.usage.promptTokens;
          usageCompletionTokens = parsed.usage.completionTokens;
        }
        if (parsed.text) {
          outputChars += parsed.text.length;
          yield parsed.text;
        }
      }
    } finally {
      if (this.cost) {
        const inputChars = messages.reduce((sum, item) => sum + item.content.length, 0);
        const inputTokens = usagePromptTokens ?? estimateTokens(inputChars);
        const outputTokens = usageCompletionTokens ?? (outputChars > 0 ? estimateTokens(outputChars) : 0);
        this.cost.recordTextUsage({
          context: { owner, ...costContext },
          provider,
          model,
          inputTokens,
          outputTokens,
          estimated: usagePromptTokens === undefined || usageCompletionTokens === undefined,
        });
      }
    }
  }
}

function estimateTokens(charCount: number): number {
  return charCount > 0 ? Math.max(1, Math.ceil(charCount / 3)) : 0;
}

function isLocalBaseUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1';
  } catch {
    return false;
  }
}

function inferProvider(baseUrl: string): string {
  const lower = baseUrl.toLowerCase();
  if (lower.includes('deepseek.com')) return 'deepseek';
  if (lower.includes('openai.com')) return 'openai';
  if (lower.includes('dashscope.aliyuncs.com')) return 'qwen';
  return isLocalBaseUrl(baseUrl) ? 'local' : 'openaiCompatible';
}

function extractChunk(data: string): { text: string; usage?: { promptTokens: number; completionTokens: number } } {
  try {
    const json = JSON.parse(data) as {
      choices?: Array<{ delta?: { content?: unknown } }>;
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
    };
    const content = json.choices?.[0]?.delta?.content;
    const text = typeof content === 'string' ? content : '';
    const prompt = json.usage?.prompt_tokens;
    const completion = json.usage?.completion_tokens;
    const usage = typeof prompt === 'number' && typeof completion === 'number'
      ? { promptTokens: prompt, completionTokens: completion }
      : undefined;
    return { text, usage };
  } catch {
    return { text: '' };
  }
}
