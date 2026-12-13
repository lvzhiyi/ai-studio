import type { ModelPricingEntry, PricingOverrideInput, UsageKind } from './cost.types';

export const BUILTIN_MODEL_PRICING: readonly ModelPricingEntry[] = [
  // 文字模型（美元 / 百万 Token）
  { provider: 'openai', model: 'gpt-4.1-mini', kind: 'text', currency: 'USD', inputPer1MTokens: 0.4, outputPer1MTokens: 1.6, source: 'builtin' },
  { provider: 'deepseek', model: 'deepseek-chat', kind: 'text', currency: 'USD', inputPer1MTokens: 0.27, outputPer1MTokens: 1.1, source: 'builtin' },
  { provider: 'qwen', model: 'qwen-plus', kind: 'text', currency: 'USD', inputPer1MTokens: 0.4, outputPer1MTokens: 1.2, source: 'builtin' },
  { provider: 'openaiCompatible', model: '*', kind: 'text', currency: 'USD', inputPer1MTokens: 0.5, outputPer1MTokens: 1.5, source: 'builtin' },
  { provider: 'local', model: '*', kind: 'text', currency: 'USD', inputPer1MTokens: 0, outputPer1MTokens: 0, source: 'builtin' },

  // 图片模型（美元 / 张）
  { provider: 'gptImage', model: 'gpt-image-2.5-sunburst', kind: 'image', currency: 'USD', perImage: 0.04, source: 'builtin' },
  { provider: 'seedream', model: 'fal-ai/bytedance/seedream/v4.5/edit', kind: 'image', currency: 'USD', perImage: 0.03, source: 'builtin' },
  { provider: 'klingImage', model: 'fal-ai/kling-image/o1', kind: 'image', currency: 'USD', perImage: 0.04, source: 'builtin' },
  { provider: 'nanoBanana', model: 'fal-ai/nano-banana-2/edit', kind: 'image', currency: 'USD', perImage: 0.035, source: 'builtin' },

  // 视频模型（美元 / 秒）
  { provider: 'kling', model: 'fal-ai/kling-video/v2.6/pro/image-to-video', kind: 'video', currency: 'USD', perVideoSec: 0.07, source: 'builtin' },
  { provider: 'h3', model: 'minimax/h3-max/reference-to-video', kind: 'video', currency: 'USD', perVideoSec: 0.06, source: 'builtin' },
  { provider: 'h3Turbo', model: 'minimax/h3-max-turbo/image-to-video', kind: 'video', currency: 'USD', perVideoSec: 0.04, source: 'builtin' },
  { provider: 'kling', model: 'fal-ai/kling-video/ai-avatar/v2/standard', kind: 'video', currency: 'USD', perVideoSec: 0.056, source: 'builtin' },
  { provider: 'kling', model: 'fal-ai/kling-video/ai-avatar/v2/pro', kind: 'video', currency: 'USD', perVideoSec: 0.115, source: 'builtin' },
  { provider: 'omnihuman', model: 'fal-ai/bytedance/omnihuman/v1.5', kind: 'video', currency: 'USD', perVideoSec: 0.16, source: 'builtin' },

  // 动作驱动（美元 / 秒）
  { provider: 'kling', model: 'fal-ai/kling-video/v2.6/pro/motion-control', kind: 'motion_control', currency: 'USD', perVideoSec: 0.07, source: 'builtin' },
  { provider: 'kling', model: 'fal-ai/kling-video/v2.6/standard/motion-control', kind: 'motion_control', currency: 'USD', perVideoSec: 0.045, source: 'builtin' },
  { provider: 'kling', model: 'fal-ai/kling-video/v3/pro/motion-control', kind: 'motion_control', currency: 'USD', perVideoSec: 0.09, source: 'builtin' },

  // 远端音色转换（美元 / 次）
  { provider: 'falVc', model: 'resemble-ai/chatterboxhd/speech-to-speech', kind: 'voice_convert', currency: 'USD', perCall: 0.02, source: 'builtin' },
];

const KIND_FALLBACK_PRICING: Record<UsageKind, Omit<ModelPricingEntry, 'provider' | 'model'>> = {
  text: { kind: 'text', currency: 'USD', inputPer1MTokens: 0.5, outputPer1MTokens: 1.5, source: 'builtin' },
  image: { kind: 'image', currency: 'USD', perImage: 0.04, source: 'builtin' },
  video: { kind: 'video', currency: 'USD', perVideoSec: 0.06, source: 'builtin' },
  motion_control: { kind: 'motion_control', currency: 'USD', perVideoSec: 0.07, source: 'builtin' },
  voice_convert: { kind: 'voice_convert', currency: 'USD', perCall: 0.02, source: 'builtin' },
};

export function parseEnvPricing(raw: string | undefined): ModelPricingEntry[] {
  if (!raw || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    const rows = Array.isArray(parsed) ? parsed : [];
    const items: ModelPricingEntry[] = [];
    for (const row of rows) {
      const normalized = normalizePricingInput(row as PricingOverrideInput, 'env');
      if (normalized) items.push(normalized);
    }
    return items;
  } catch {
    return [];
  }
}

export function normalizePricingInput(
  raw: Partial<PricingOverrideInput>,
  source: 'env' | 'custom',
): ModelPricingEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.provider !== 'string' || !raw.provider.trim()) return null;
  if (!raw.kind || !['text', 'image', 'video', 'voice_convert', 'motion_control'].includes(raw.kind)) return null;

  const num = (val: unknown) => (typeof val === 'number' && Number.isFinite(val) && val >= 0 ? Math.round(val * 1_000_000) / 1_000_000 : undefined);
  const inputPer1MTokens = num(raw.inputPer1MTokens);
  const outputPer1MTokens = num(raw.outputPer1MTokens);
  const perImage = num(raw.perImage);
  const perVideoSec = num(raw.perVideoSec);
  const perCall = num(raw.perCall);

  return {
    provider: raw.provider.trim().slice(0, 80),
    model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim().slice(0, 160) : '*',
    kind: raw.kind,
    currency: 'USD',
    ...(inputPer1MTokens !== undefined && { inputPer1MTokens }),
    ...(outputPer1MTokens !== undefined && { outputPer1MTokens }),
    ...(perImage !== undefined && { perImage }),
    ...(perVideoSec !== undefined && { perVideoSec }),
    ...(perCall !== undefined && { perCall }),
    source,
  };
}

export function mergePricingCatalog(
  envItems: ModelPricingEntry[],
  customItems: ModelPricingEntry[],
): ModelPricingEntry[] {
  const map = new Map<string, ModelPricingEntry>();
  for (const item of BUILTIN_MODEL_PRICING) {
    map.set(pricingKey(item.kind, item.provider, item.model), item);
  }
  for (const item of envItems) {
    map.set(pricingKey(item.kind, item.provider, item.model), item);
  }
  for (const item of customItems) {
    map.set(pricingKey(item.kind, item.provider, item.model), item);
  }
  return [...map.values()];
}

export function resolveUnitPrice(
  catalog: ModelPricingEntry[],
  kind: UsageKind,
  provider: string,
  model: string,
): ModelPricingEntry {
  const exact = catalog.find((item) => item.kind === kind && item.provider === provider && item.model === model);
  if (exact) return exact;
  const providerWildcard = catalog.find((item) => item.kind === kind && item.provider === provider && item.model === '*');
  if (providerWildcard) return providerWildcard;
  const modelOnly = catalog.find((item) => item.kind === kind && item.model === model);
  if (modelOnly) return modelOnly;
  return {
    provider,
    model: model || '*',
    ...KIND_FALLBACK_PRICING[kind],
  };
}

function pricingKey(kind: UsageKind, provider: string, model: string): string {
  return `${kind}:${provider}:${model}`;
}
