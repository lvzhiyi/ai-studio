import type { VoiceAsset } from './api';
import type { ExplainerProject } from './explainer-api';

export function cloneVoiceIssue(asset?: VoiceAsset): string {
  if (!asset) return '音色已移除或不可用';
  if (asset.mode !== 'clone') return '请使用克隆音色';
  if (!asset.ref_audio) return '缺少参考音频';
  if (!asset.ref_text?.trim()) return '缺少参考音频对应的文本';
  return '';
}

// 手动选择只作用于本次创建。异步加载、刷新默认值都不能替用户改选。
export function resolveFlowVoice(input: {
  clones: VoiceAsset[];
  defaultId?: string | null;
  selectedId?: string;
  hasCloud: boolean;
}) {
  const { clones, defaultId, selectedId, hasCloud } = input;
  const voiceId = selectedId || defaultId || '';
  const asset = clones.find(v => v.id === voiceId);
  const issue = voiceId ? cloneVoiceIssue(asset) : '';
  const isDefault = Boolean(voiceId && voiceId === defaultId);
  const cloud = !voiceId && !defaultId && hasCloud;
  return { voiceId, asset, issue, isDefault, cloud, ready: cloud || Boolean(voiceId && !issue) };
}

export function flowVoiceMatches(
  choice: Pick<ReturnType<typeof resolveFlowVoice>, 'voiceId' | 'isDefault'>,
  project: Pick<ExplainerProject, 'voiceId' | 'flowNativeVoice'>,
) {
  return (project.voiceId || '') === choice.voiceId && Boolean(project.flowNativeVoice) === choice.isDefault;
}

export function flowMixLocked(project: Pick<ExplainerProject, 'delivery' | 'longForm' | 'voiceId'>) {
  return Boolean(project.delivery && (project.longForm || project.voiceId));
}
