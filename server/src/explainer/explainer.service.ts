import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { StudioEngineAdapter } from '../agent/studio-engine.adapter';
import { managedMode } from '../auth/session';
import { BudgetExceededException } from '../cost/cost.types';
import { extractJsonObject } from '../intelligence/ai-research';
import { LlmService, UpstreamError } from '../llm/llm.service';
import { PublishPackStore } from '../publish/publish-pack.store';
import { ModelSettings } from '../llm/model-settings';
import type { ChatMessage } from '../storyboard/storyboard.prompt';
import {
  AvatarVideoService,
  COLAB_AVATAR_MODEL_SPEC,
  DEFAULT_LOCAL_AVATAR_STATUS,
  LOCAL_LATENTSYNC_MODEL_SPEC,
  MISSING_LOCAL_LATENTSYNC,
  isLocalAvatarModel,
  listAvatarModels,
  normalizeAvatarModel,
} from './avatar-video.service';
import { ChatCutMcpClient } from './chatcut-mcp.client';
import { ColabAvatarService } from './colab-avatar.service';
import { parseCoverDesign, reconcileCoverSource } from './explainer-cover';
import { guidedAvatarPrompt, guidedDraft, guidedPrompt, prepareSpeech } from './guided-script';
import { synthesizeBeats } from './guided-audio';
import { arrangeGeneratedScript, subjectOf, topicFirstPrompt } from './topic-script';
import {
  assertLongFormDuration,
  assertLongFormScript,
  LONG_FORM_MIN_SEC,
  LONG_FORM_SCRIPT_SEC,
  longFormScriptIssue,
} from './long-form';
import { assertLongFormTimings } from './flow-auto-plan';
import {
  FLOW_SHOT_ASSET_RE,
  FLOW_STUDIO_PREVIEW_ASSET,
  buildVerifiedFlowExportClips,
  cloneFlowClips,
  flowShotAssetName,
  flowVoiceFingerprint,
  hasReadyClonedVoiceForFlow,
  isFlowSegmentDemoExempt,
  isValidBrollAsset,
  isValidFlowShotId,
  isValidRecordingAsset,
  markFlowClipsOutdated,
  ownsFlowShotAsset,
  parseFlowLayout,
  planSegmentFlowShots,
  renderedFlowTimeline,
} from './flow-studio';
import { ExplainerStore, LOCAL_VOICE_ID } from './explainer.store';
import { MAX_EXPLAINER_SEGMENTS, parseSubtitles, syncExplainer } from './explainer-sync';
import { invalidateFilm, livePrompt, ownsLiveAsset, WHOLE } from './live-edit';
import type {
  ChatCutSendResult,
  ChatCutStatus,
  ExplainerAspectRatio,
  ExplainerAvatarModel,
  ExplainerAvatarScope,
  ExplainerAvatarStatus,
  ExplainerCalloutBox,
  ExplainerCardKind,
  ExplainerChapter,
  ExplainerDuration,
  ExplainerFormatPreset,
  ExplainerGraphLayout,
  ExplainerGraphNode,
  ExplainerMode,
  ExplainerPackSummary,
  ExplainerProject,
  ExplainerSegment,
  ExplainerSegmentRole,
  ExplainerSourceRef,
  ExplainerThemeAccent,
  ExplainerVisualType,
  FlowShotClip,
  GenerateAvatarItemResult,
  GenerateAvatarResult,
  LocalAvatarOptions,
  SynthesizeVoiceItemResult,
  SynthesizeVoiceResult,
  VolcengineVoiceStatus,
} from './explainer.types';
import { VolcengineTtsService } from './volcengine-tts.service';

const SEGMENT_ROLES: ExplainerSegmentRole[] = ['hook', 'value', 'demo', 'pitfall', 'cta'];
const VALID_VISUAL_TYPES: ReadonlySet<ExplainerVisualType> = new Set([
  'talking_full',
  'split_agenda',
  'knowledge_graph',
  'chapter_bumper',
  'screen_walkthrough',
  'concept_visual',
  'talking_head',
  'screen_demo',
  'info_card',
]);
const VALID_GRAPH_LAYOUTS: ReadonlySet<ExplainerGraphLayout> = new Set([
  'compare',
  'tree',
  'flow',
  'unlock_cards',
]);
const VALID_THEMES: ReadonlySet<ExplainerThemeAccent> = new Set(['lime', 'cyan', 'amber']);

const ROLE_LABELS: Record<ExplainerSegmentRole, string> = {
  hook: '本期主题',
  value: '用途翻译',
  demo: '核心玩法',
  pitfall: '局限避坑',
  cta: '互动收尾',
};
const DEFAULT_CARD_KINDS: Record<ExplainerSegmentRole, ExplainerCardKind> = {
  hook: 'metric',
  value: 'compare',
  demo: 'bullets',
  pitfall: 'pitfalls',
  cta: 'bullets',
};

function cleanStr(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function parseDuration(value: unknown): ExplainerDuration | undefined {
  return value === 60 || value === 90 || value === 180 || value === 300 ? value : undefined;
}

function parseLocalAvatarOptions(value: unknown): LocalAvatarOptions {
  if (value === undefined) return { enhance: true, shortenPauses: true, tempo: 1 };
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new BadRequestException('本机分身参数格式不正确');
  }
  const { enhance, shortenPauses, tempo } = value as Record<string, unknown>;
  if (typeof enhance !== 'boolean' || typeof shortenPauses !== 'boolean' ||
      Object.keys(value).some(key => !['enhance', 'shortenPauses', 'tempo'].includes(key))) {
    throw new BadRequestException('本机分身参数仅支持画面增强、缩短停顿和节奏，前两项须为布尔值');
  }
  if (typeof tempo !== 'number' || !Number.isFinite(tempo) || tempo < 0.9 || tempo > 1.25) {
    throw new BadRequestException('本机分身节奏须为 0.9 到 1.25 之间的数字');
  }
  return { enhance, shortenPauses, tempo };
}

function projectAvatarOptions(project: ExplainerProject, model: ExplainerAvatarModel, value: unknown) {
  const options = parseLocalAvatarOptions(value === undefined ? project.localAvatarOptions : value);
  // LatentSync 只使用节奏设置，保留单独的 MuseTalk 画面增强偏好。
  if (model === 'local_latentsync') options.enhance = project.localAvatarOptions?.enhance ?? true;
  if (project.presentationStyle === 'guided') return { ...options, shortenPauses: false, tempo: 1 };
  return options;
}

function presentationSettings(guided: boolean, options: LocalAvatarOptions | undefined) {
  return guided ? {
    presentationStyle: 'guided' as const,
    localAvatarOptions: { enhance: options?.enhance ?? true, shortenPauses: false, tempo: 1 },
    trimSilence: false,
  } : { presentationStyle: 'classic' as const, ...(options && { localAvatarOptions: options }) };
}

type VoiceEndpoint = ReturnType<ModelSettings['endpoint']>;

function assertLocalFlowVoiceOwner(owner: string) {
  if (owner !== 'local' || managedMode()) throw new ForbiddenException('固定 Flow 音色仅支持本机单用户模式');
}

function localFlowVoice(project: ExplainerProject, voiceId = project.voiceId) {
  return project.owner === 'local' && Boolean(project.flowNativeVoice || (project.flowStudio && voiceId));
}

function usesNativeVoice(project: ExplainerProject) {
  return Boolean(project.flowStudio && project.flowNativeVoice && !project.delivery);
}

function voiceTarget(project: Pick<ExplainerProject, 'voiceId' | 'builtinVoice' | 'presentationStyle' | 'flowVoiceVersion'>, ep: VoiceEndpoint) {
  // 只比较影响发声的模型和音色，配置改名或轮换密钥不触发付费重配。
  const identity = ep ? [ep.provider, ep.model, ep.speakerId]
    : project.voiceId ? ['asset', project.voiceId] : ['builtin', project.builtinVoice || 'Vivian'];
  if (!ep && project.flowVoiceVersion) identity.push(project.flowVoiceVersion);
  const modelKey = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  const guided = project.presentationStyle === 'guided';
  const speedRatio = Math.min(ep?.speedRatio ?? 1, guided ? 1.05 : 2);
  return {
    provider: ep ? 'volcengine' as const : 'local' as const,
    model: ep?.model ?? 'Qwen3-TTS',
    modelKey,
    speedRatio,
    guided,
    key: `${modelKey}:${speedRatio}${guided ? ':guided' : ''}`,
  };
}

function voiceMismatch(seg: ExplainerSegment, target: ReturnType<typeof voiceTarget>) {
  // 实录和外部上传没有合成来源，绝不自动覆盖。老项目只比较确实有记录的字段。
  if (!seg.recordingAsset || !seg.voiceProvider) return '';
  const reasons: string[] = [];
  if (seg.recordingOutdated) reasons.push('台词或节奏已变化');
  else if (target.guided && !seg.speechCues?.length) reasons.push('缺少讲解节奏');
  if (seg.voiceProvider !== target.provider) {
    reasons.push(seg.voiceProvider === 'local' ? '本地配音' : '火山配音');
  } else if (seg.voiceModelKey && seg.voiceModelKey !== target.modelKey) {
    reasons.push('模型或音色已变化');
  }
  const speed = seg.voiceSpeedRatio ?? 1;
  if (Math.abs(speed - target.speedRatio) > 0.001) reasons.push(`原语速 ${speed}×`);
  return reasons.join(' · ');
}

function voiceSnapshot(seg: ExplainerSegment) {
  return {
    ...(seg.fullScreenRecording && { fullScreenRecording: true }),
    ...(seg.voiceProvider && { voiceProvider: seg.voiceProvider }),
    ...(seg.voiceSpeedRatio !== undefined && { voiceSpeedRatio: seg.voiceSpeedRatio }),
    ...(seg.voiceModelKey && { voiceModelKey: seg.voiceModelKey }),
  };
}

function clearRecordingDerivedData(seg: ExplainerSegment) {
  delete seg.subtitles;
  delete seg.fullScreenRecording;
  delete seg.avatarModel;
  delete seg.avatarGeneratedAt;
  delete seg.localAvatarOptions;
  delete seg.sourceAudioDurationSec;
}

function localAvatarSnapshot(seg: ExplainerSegment) {
  if (!seg.recordingHasVideo || !isLocalAvatarModel(seg.avatarModel)) return {};
  return {
    ...(seg.localAvatarOptions && { localAvatarOptions: seg.localAvatarOptions }),
    ...(seg.sourceAudioDurationSec !== undefined && { sourceAudioDurationSec: seg.sourceAudioDurationSec }),
  };
}

function parseFormatPreset(value: unknown): ExplainerFormatPreset | undefined {
  return value === 'tutorial_16_9' || value === 'short_9_16' ? value : undefined;
}

function parseAspectRatio(value: unknown): ExplainerAspectRatio | undefined {
  return value === '16:9' || value === '9:16' ? value : undefined;
}

function parseThemeAccent(value: unknown): ExplainerThemeAccent | undefined {
  return typeof value === 'string' && VALID_THEMES.has(value as ExplainerThemeAccent)
    ? (value as ExplainerThemeAccent)
    : undefined;
}

function safeVoiceErrorMessage(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err && typeof (err as { message: unknown }).message === 'string') {
    const msg = (err as { message: string }).message.replace(/\s+/g, ' ').trim();
    if (msg && msg.length <= 200) return msg;
  }
  return '配音合成失败，请检查配置或重试';
}

function jobTimestamp(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `[${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}]`;
}

function parseExternalJobBatch(f: Record<string, unknown>, defaultTotal: number) {
  const rawJobId = typeof f.jobId === 'string' ? f.jobId.trim() : '';
  const jobId = /^[\w-]{6,64}$/.test(rawJobId) ? rawJobId : undefined;
  const total =
    typeof f.jobTotal === 'number' && Number.isInteger(f.jobTotal) && f.jobTotal > 0 ? f.jobTotal : defaultTotal;
  const baseIndex =
    typeof f.jobIndex === 'number' && Number.isInteger(f.jobIndex) && f.jobIndex >= 1 ? f.jobIndex - 1 : 0;
  const finalizeJob = f.finalizeJob !== false;
  const priorFailed = Boolean(f.priorFailed);
  return { jobId, total, baseIndex, finalizeJob, priorFailed };
}

function defaultSegments(topic: string, context: string, mode: ExplainerMode): ExplainerSegment[] {
  const shortTopic = subjectOf(topic).slice(0, 26) || '这个 AI 新工具';
  const talkOrCard = (role: ExplainerSegmentRole): ExplainerVisualType => {
    if (mode === 'talking_head' && (role === 'hook' || role === 'cta')) return 'talking_head';
    return 'info_card';
  };
  const ctxHint = context ? context.replace(/\s+/g, ' ').slice(0, 48) : '先写下任务要求';
  return [
    {
      id: 'hook',
      role: 'hook',
      label: ROLE_LABELS.hook,
      narration: /[?？]$/u.test(topic) ? topic : `今天用「${shortTopic}」做个小任务，看看能满足几条要求。`,
      visualType: talkOrCard('hook'),
      callout: '本期任务',
      cardKind: 'metric',
      cardTitle: shortTopic,
      cardMetric: '逐项核对',
      cardItems: [ctxHint, '对照要求检查结果'],
    },
    {
      id: 'value',
      role: 'value',
      label: ROLE_LABELS.value,
      narration: '先列出两条最重要的要求。第一次运行，能做到几条？',
      visualType: 'info_card',
      callout: '先做个判断',
      cardKind: 'compare',
      cardTitle: '两条要求',
      cardItems: ['最重要的条件', '容易漏掉的细节'],
    },
    {
      id: 'demo',
      role: 'demo',
      label: ROLE_LABELS.demo,
      narration: '用这两条要求跑一次任务。把输出和原要求并排，满足一条就打一个勾。',
      visualType: 'info_card',
      pipCamera: mode === 'talking_head',
      callout: '核对输出',
      cardKind: 'bullets',
      cardTitle: '对照要求',
      cardItems: ['保留原始要求', '运行一次', '逐项勾选'],
    },
    {
      id: 'pitfall',
      role: 'pitfall',
      label: ROLE_LABELS.pitfall,
      narration: '一次跑通还不能说明每次都行。换份输入，再看同样的要求有没有遗漏。',
      visualType: 'info_card',
      callout: '局限与避坑',
      cardKind: 'pitfalls',
      cardTitle: '实测边界清单',
      cardItems: ['换一份输入复查', '保留相同的验收条件'],
    },
    {
      id: 'cta',
      role: 'cta',
      label: ROLE_LABELS.cta,
      narration: '两个勾都打上，这次任务才算完成。试试你的任务，看看能打几个勾。',
      visualType: talkOrCard('cta'),
      callout: '换你的任务试试',
      cardKind: 'bullets',
      cardTitle: '两条都要满足',
      cardItems: ['保留输入', '核对结果'],
    },
  ];
}

function defaultTutorialChapters(topic: string, guided = false): ExplainerChapter[] {
  if (guided) return [
    { id: 'ch1', badge: '步骤 1', title: '本期任务', items: [subjectOf(topic), '怎样才算成功'] },
    { id: 'ch2', badge: '步骤 2', title: '动手对照', items: ['保留输入', '只改一个条件'] },
    { id: 'ch3', badge: '步骤 3', title: '比较结果', items: ['有没有漏项', '总耗时'] },
  ];
  const shortTopic = topic.slice(0, 22) || '这套工作流';
  return [
    {
      id: 'ch1',
      badge: '步骤 1',
      title: '看懂原理与定位',
      items: [`${shortTopic} 解决什么问题`, '传统做法与新方案对比'],
    },
    {
      id: 'ch2',
      badge: '步骤 2',
      title: '实操部署与演示',
      items: ['关键参数配置实操', '真实结果与效果验收'],
    },
    {
      id: 'ch3',
      badge: '步骤 3',
      title: '进阶架构与避坑',
      items: ['常见踩坑边界', '生产落地最佳姿势'],
    },
  ];
}

function defaultTutorialSegments(topic: string, context: string, mode: ExplainerMode): ExplainerSegment[] {
  const shortTopic = subjectOf(topic).slice(0, 24) || '这个 AI 工具';
  const ctxHint = context ? context.replace(/\s+/g, ' ').slice(0, 44) : '用同一个任务对照两种做法';
  const fullTalkOrVisual = mode === 'talking_head' ? 'talking_full' : 'concept_visual';
  return [
    {
      id: 'hook',
      role: 'hook',
      chapterId: 'ch1',
      label: '本期主题',
      narration: /[?？]$/u.test(topic) ? topic : `今天用「${shortTopic}」做一次任务，看看怎样判断输出能不能直接用。`,
      visualType: fullTalkOrVisual,
      callout: '本期任务',
      cardKind: 'metric',
      cardTitle: shortTopic,
      cardMetric: '对照验证',
      cardItems: [ctxHint, '对照原始要求验收'],
    },
    {
      id: 'agenda',
      role: 'value',
      chapterId: 'ch1',
      label: '今日收获',
      narration: '先保留一份原始输入和一份手工完成的结果。跑完同一个任务，照着要求一项一项核对。',
      visualType: 'split_agenda',
      callout: '本期大纲',
      cardKind: 'bullets',
      cardTitle: '看完这期你将掌握',
      cardItems: ['保留任务要求', '用同一份输入运行', '对照输出逐项核验'],
    },
    {
      id: 'graph_intro',
      role: 'value',
      chapterId: 'ch1',
      label: '原理对比图谱',
      narration: '左边留着手工结果，右边放新结果。两边都要满足同样的要求，才好比较。',
      visualType: 'knowledge_graph',
      graphLayout: 'compare',
      graphNodes: [
        { title: '传统手工流程', subtitle: '保留一份手工结果', badges: ['参考'], group: '左侧' },
        { title: `${shortTopic}`, subtitle: '用相同输入运行', badges: ['待核验'], group: '右侧' },
      ],
      callout: '原理对比',
      cardKind: 'compare',
      cardTitle: '旧流程 vs 新工作流',
      cardItems: ['左侧：手工结果', '右侧：本次输出'],
    },
    {
      id: 'bumper_1',
      role: 'demo',
      chapterId: 'ch2',
      label: '步骤 1 导视',
      narration: '先把输入和配置记下来。',
      visualType: 'chapter_bumper',
      cardKind: 'metric',
      cardTitle: '准备工作与核心配置',
      cardMetric: '步骤 1',
      cardItems: ['环境初始化与关键选项说明'],
    },
    {
      id: 'walkthrough_1',
      role: 'demo',
      chapterId: 'ch2',
      label: '实操演示 1',
      narration: '选好刚才那份输入，记下关键设置。现在运行一次，把结果留在屏幕上。',
      visualType: 'screen_walkthrough',
      pipCamera: mode === 'talking_head',
      screenTask: '录制打开配置面板、选择输入源并修改关键参数点击运行的画面（静音录屏 10-15 秒）',
      callout: '关键配置区',
      calloutBox: { x: 0.18, y: 0.22, w: 0.56, h: 0.34, label: '参数配置面板' },
      cardKind: 'bullets',
      cardTitle: '步骤 1 实操要点',
      cardItems: ['选定输入源与预设模式', '核对核心参数后触发运行'],
    },
    {
      id: 'bumper_2',
      role: 'demo',
      chapterId: 'ch2',
      label: '步骤 2 导视',
      narration: '看右边的结果，原来的要求都满足了吗？',
      visualType: 'chapter_bumper',
      cardKind: 'metric',
      cardTitle: '核对任务要求',
      cardMetric: '步骤 2',
      cardItems: ['逐项检查'],
    },
    {
      id: 'walkthrough_2',
      role: 'demo',
      chapterId: 'ch2',
      label: '实操演示 2',
      narration: '把原要求放在旁边，指着右侧输出逐项核对。找不到对应内容的地方，先标出来。',
      visualType: 'screen_walkthrough',
      pipCamera: mode === 'talking_head',
      screenTask: '录制并排展示原要求和输出，逐项核对并在细节处停留两秒',
      callout: '对照要求验收',
      calloutBox: { x: 0.28, y: 0.28, w: 0.54, h: 0.42, label: '输出预览区' },
      cardKind: 'bullets',
      cardTitle: '步骤 2 验收要点',
      cardItems: ['逐项检查', '标出需要补充的内容'],
    },
    {
      id: 'graph_pitfall',
      role: 'pitfall',
      chapterId: 'ch3',
      label: '进阶架构与避坑',
      narration: '最后把最容易踩的坑一次讲透：第一，长链路一定要拆成小节点验收；第二，关键对外交付前务必保留人工终审；第三，高频任务记得固化成模板。',
      visualType: 'knowledge_graph',
      graphLayout: 'tree',
      graphNodes: [
        { title: '节点拆分', subtitle: '复杂任务分阶段校验', badges: ['稳态可控'] },
        { title: '人工终审', subtitle: '核心指标与事实核验', badges: ['避免幻觉'] },
        { title: '模板固化', subtitle: '沉淀固定参数与风格', badges: ['团队复用'] },
      ],
      callout: '进阶架构与避坑',
      cardKind: 'pitfalls',
      cardTitle: '落地三原则',
      cardItems: ['复杂任务分阶段验收', '关键输出保留人工核验', '高频流程沉淀为复用模板'],
    },
    {
      id: 'cta',
      role: 'cta',
      chapterId: 'ch3',
      label: '总结收尾',
      narration: '回到刚才的输出，关键要求都满足了才算能用。用你的任务试一次，也欢迎分享最容易漏掉的细节。',
      visualType: fullTalkOrVisual,
      callout: '试试你的任务',
      cardKind: 'bullets',
      cardTitle: '关键要求是否满足',
      cardItems: ['按要求核对', '分享容易漏掉的细节'],
    },
  ];
}

function normalizeChapters(raw: unknown, fallback?: ExplainerChapter[]): ExplainerChapter[] | undefined {
  if (!Array.isArray(raw)) return fallback;
  const out: ExplainerChapter[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length && i < 8; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const rawId = cleanStr(r.id, 32);
    const id = /^[a-zA-Z0-9_-]{1,32}$/.test(rawId) && !seen.has(rawId) ? rawId : `ch_${i + 1}`;
    seen.add(id);
    const badge = cleanStr(r.badge, 24) || `步骤 ${i + 1}`;
    const title = cleanStr(r.title, 60);
    if (!title) continue;
    const items = Array.isArray(r.items)
      ? r.items.map((x) => cleanStr(x, 80)).filter(Boolean).slice(0, 6)
      : undefined;
    out.push({
      id,
      badge,
      title,
      ...(items && items.length ? { items } : {}),
    });
  }
  return out.length ? out : fallback;
}

function normalizeGraphNodes(raw: unknown): ExplainerGraphNode[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ExplainerGraphNode[] = [];
  for (let i = 0; i < raw.length && i < 8; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const title = cleanStr(r.title, 40);
    if (!title) continue;
    const subtitle = cleanStr(r.subtitle, 60);
    const group = cleanStr(r.group, 24);
    const badges = Array.isArray(r.badges)
      ? r.badges.map((x) => cleanStr(x, 24)).filter(Boolean).slice(0, 4)
      : undefined;
    out.push({
      title,
      ...(subtitle && { subtitle }),
      ...(badges && badges.length ? { badges } : {}),
      ...(group && { group }),
    });
  }
  return out.length ? out : undefined;
}

function clamp01(val: unknown): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  return Math.max(0, Math.min(1, Number(val.toFixed(4))));
}

function normalizeCalloutBox(raw: unknown): ExplainerCalloutBox | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const x = clamp01(r.x);
  const y = clamp01(r.y);
  const w = clamp01(r.w);
  const h = clamp01(r.h);
  if (x === null || y === null || w === null || h === null || w <= 0 || h <= 0) return undefined;
  const label = cleanStr(r.label, 32);
  return {
    x,
    y,
    w,
    h,
    ...(label && { label }),
  };
}

function reconcileFlowClips(seg: ExplainerSegment, prev?: ExplainerSegment): ExplainerSegment {
  if (!seg.flowClips?.length) return seg;
  const changed =
    !prev ||
    prev.narration !== seg.narration ||
    !isDeepStrictEqual(prev.speechBeats, seg.speechBeats) ||
    prev.recordingAsset !== seg.recordingAsset ||
    Boolean(seg.recordingOutdated);
  if (!changed) return seg;
  return {
    ...seg,
    flowClips: markFlowClipsOutdated(seg.flowClips),
  };
}

function normalizeSegments(
  raw: unknown,
  fallback: ExplainerSegment[],
  live = false,
  onRawBeats?: (id: string, speechBeats: unknown) => void,
): ExplainerSegment[] {
  if (!Array.isArray(raw) || !raw.length) return fallback;
  if (raw.length > MAX_EXPLAINER_SEGMENTS) {
    throw new BadRequestException(`口播分镜不能超过 ${MAX_EXPLAINER_SEGMENTS} 段`);
  }
  const out: ExplainerSegment[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const rawId = cleanStr(r.id, 32);
    let id = /^[a-zA-Z0-9_-]{1,32}$/.test(rawId) && rawId !== WHOLE && !(rawId in Object.prototype)
      && !seen.has(rawId) ? rawId : `seg_${i + 1}`;
    while (seen.has(id)) id += '_';
    seen.add(id);
    if (onRawBeats && r.speechBeats !== undefined) {
      onRawBeats(id, r.speechBeats);
    }
    const role = SEGMENT_ROLES.includes(r.role as ExplainerSegmentRole)
      ? (r.role as ExplainerSegmentRole)
      : SEGMENT_ROLES[Math.min(i, SEGMENT_ROLES.length - 1)];
    const visualType: ExplainerVisualType = VALID_VISUAL_TYPES.has(r.visualType as ExplainerVisualType)
      ? (r.visualType as ExplainerVisualType)
      : 'info_card';
    const cardKind: ExplainerCardKind =
      r.cardKind === 'metric' || r.cardKind === 'bullets' || r.cardKind === 'compare' || r.cardKind === 'pitfalls'
        ? r.cardKind
        : DEFAULT_CARD_KINDS[role];
    const cardItems = Array.isArray(r.cardItems)
      ? r.cardItems.map((x) => cleanStr(x, 80)).filter(Boolean).slice(0, 6)
      : undefined;

    const rawChapterId = cleanStr(r.chapterId, 32);
    const chapterId = /^[a-zA-Z0-9_-]{1,32}$/.test(rawChapterId) ? rawChapterId : undefined;
    const graphLayout =
      typeof r.graphLayout === 'string' && VALID_GRAPH_LAYOUTS.has(r.graphLayout as ExplainerGraphLayout)
        ? (r.graphLayout as ExplainerGraphLayout)
        : undefined;
    const graphNodes = normalizeGraphNodes(r.graphNodes);
    const screenTask = cleanStr(r.screenTask, 180);
    const calloutBox = normalizeCalloutBox(r.calloutBox);
    const flowLayout = parseFlowLayout(r.flowLayout);
    const avatarModel = normalizeAvatarModel(r.avatarModel);
    const avatarGeneratedAt = cleanStr(r.avatarGeneratedAt, 48);
    // 生成快照与已上传资产只取自规范格式或服务端历史状态，绝不信任客户端伪造。
    const previous = fallback.find(s => s.id === id);

    const rawRecordingAsset = cleanStr(r.recordingAsset, 80);
    const recordingAssetValid = Boolean(
      rawRecordingAsset &&
        (isValidRecordingAsset(id, rawRecordingAsset) || rawRecordingAsset === previous?.recordingAsset),
    );
    const recordingAsset = recordingAssetValid
      ? rawRecordingAsset
      : rawRecordingAsset
        ? previous?.recordingAsset
        : undefined;
    const matchesPreviousRecording = Boolean(recordingAsset && previous?.recordingAsset === recordingAsset);
    const recordingHasVideo = matchesPreviousRecording
      ? previous?.recordingHasVideo
      : recordingAssetValid && r.recordingHasVideo !== undefined
        ? Boolean(r.recordingHasVideo)
        : undefined;
    const recordingDurationSec = matchesPreviousRecording
      ? previous?.recordingDurationSec
      : recordingAssetValid && typeof r.recordingDurationSec === 'number' && Number.isFinite(r.recordingDurationSec) && r.recordingDurationSec > 0
        ? r.recordingDurationSec
        : undefined;
    const subtitles = matchesPreviousRecording && recordingDurationSec && !previous?.recordingOutdated
      ? onRawBeats && r.subtitles !== undefined
        ? parseSubtitles(r.subtitles, recordingDurationSec)
        : previous?.subtitles
      : undefined;
    const effectiveAvatarModel = matchesPreviousRecording
      ? previous?.avatarModel
      : recordingAssetValid
        ? avatarModel
        : undefined;
    const effectiveAvatarGeneratedAt = matchesPreviousRecording
      ? previous?.avatarGeneratedAt
      : recordingAssetValid
        ? avatarGeneratedAt || undefined
        : undefined;

    const rawBrollAsset = cleanStr(r.brollAsset, 80);
    const brollAssetValid = Boolean(
      rawBrollAsset && (isValidBrollAsset(id, rawBrollAsset) || rawBrollAsset === previous?.brollAsset),
    );
    const brollAsset = brollAssetValid
      ? rawBrollAsset
      : rawBrollAsset
        ? previous?.brollAsset
        : undefined;
    const brollKind = !brollAsset
      ? undefined
      : brollAssetValid
        ? (r.brollKind === 'image' || r.brollKind === 'video' ? r.brollKind : previous?.brollKind)
        : previous?.brollKind;

    out.push({
      id,
      role,
      label: cleanStr(r.label, 30) || ROLE_LABELS[role],
      narration: cleanStr(r.narration, 400) || (live ? '' : '请填写本段口播台词。'),
      visualType,
      ...(chapterId && { chapterId }),
      pipCamera: Boolean(r.pipCamera),
      ...(cleanStr(r.callout, 32) && { callout: cleanStr(r.callout, 32) }),
      ...(calloutBox && { calloutBox }),
      ...(screenTask && { screenTask }),
      ...(graphLayout && { graphLayout }),
      ...(graphNodes && { graphNodes }),
      cardKind,
      ...(cleanStr(r.cardTitle, 40) && { cardTitle: cleanStr(r.cardTitle, 40) }),
      ...(cleanStr(r.cardMetric, 24) && { cardMetric: cleanStr(r.cardMetric, 24) }),
      ...(cardItems && cardItems.length ? { cardItems } : {}),
      ...(flowLayout && { flowLayout }),
      ...(recordingAsset && { recordingAsset }),
      ...(recordingHasVideo !== undefined && { recordingHasVideo }),
      ...(recordingDurationSec !== undefined && { recordingDurationSec }),
      ...(subtitles?.length && { subtitles }),
      ...(matchesPreviousRecording && previous && voiceSnapshot(previous)),
      ...(effectiveAvatarModel && { avatarModel: effectiveAvatarModel }),
      ...(effectiveAvatarGeneratedAt && { avatarGeneratedAt: effectiveAvatarGeneratedAt }),
      ...(matchesPreviousRecording && previous && isLocalAvatarModel(effectiveAvatarModel) &&
        recordingHasVideo === true && previous.avatarModel === effectiveAvatarModel && localAvatarSnapshot(previous)),
      ...(brollAsset && { brollAsset }),
      ...(brollKind && { brollKind }),
      ...(previous?.flowClips?.length ? { flowClips: cloneFlowClips(previous.flowClips) } : {}),
    });
  }
  return out.length ? out : fallback;
}

@Injectable()
export class ExplainerService {
  private readonly logger = new Logger(ExplainerService.name);

  constructor(
    private readonly store: ExplainerStore,
    private readonly engine: StudioEngineAdapter,
    @Optional() private readonly llm?: LlmService,
    @Optional() private readonly chatcut?: ChatCutMcpClient,
    @Optional() private readonly volcengineTts?: VolcengineTtsService,
    @Optional() private readonly avatarVideo?: AvatarVideoService,
    @Optional() private readonly colabAvatar?: ColabAvatarService,
    @Optional() private readonly models?: ModelSettings,
    @Optional() private readonly publishes?: PublishPackStore,
  ) {}

  list(owner: string): ExplainerProject[] {
    return this.store.list(owner).filter(project => !project.archivedAt);
  }

  sync(owner: string, body: unknown) {
    return syncExplainer(owner, body, this.store, this.engine);
  }

  private async verifiedClone(voiceId: unknown, expected?: string) {
    if (typeof voiceId !== 'string' || !LOCAL_VOICE_ID.test(voiceId)) {
      throw new BadRequestException('请选择有效的本机克隆音色，音色 ID 须为 32 位小写十六进制');
    }
    const version = await this.engine.localFlowCloneVersion(voiceId);
    if (!version || (expected && version !== expected)) {
      throw new BadRequestException('本机克隆音色已移除、缺少参考音频或文本，或已被替换。请重新固定或选择其他音色');
    }
    return { voiceId, version };
  }

  async getFlowVoiceDefault(owner: string) {
    assertLocalFlowVoiceOwner(owner);
    const binding = this.store.localFlowVoice();
    if (binding) await this.verifiedClone(binding.voiceId, binding.version);
    return { voiceId: binding?.voiceId ?? null };
  }

  async saveFlowVoiceDefault(owner: string, body: unknown) {
    assertLocalFlowVoiceOwner(owner);
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        !Object.hasOwn(body, 'voiceId') || Object.keys(body).length !== 1) {
      throw new BadRequestException('请只提交 voiceId，传 null 可取消固定');
    }
    const { voiceId } = body as { voiceId: unknown };
    const binding = voiceId === null ? null : await this.verifiedClone(voiceId);
    this.store.saveLocalFlowVoice(binding);
    return { voiceId: binding?.voiceId ?? null };
  }

  async verifyFlowProjectVoice(project: ExplainerProject) {
    if (project.delivery || !localFlowVoice(project)) return;
    assertLocalFlowVoiceOwner(project.owner);
    if (project.flowNativeVoice && !project.flowVoiceVersion) {
      throw new BadRequestException('项目缺少固定音色的版本记录，请重新选择音色');
    }
    return (await this.verifiedClone(project.voiceId, project.flowVoiceVersion)).version;
  }

  async detail(owner: string, id: string): Promise<{ project: ExplainerProject }> {
    return { project: this.store.get(owner, id) };
  }

  getVolcengineVoiceStatus(owner: string): VolcengineVoiceStatus {
    if (!this.volcengineTts) {
      return { configured: false, source: 'none', cluster: 'volcano_icl' };
    }
    return this.volcengineTts.status(owner);
  }

  saveVolcengineVoice(owner: string, body: unknown): VolcengineVoiceStatus {
    if (!this.volcengineTts) {
      throw new ServiceUnavailableException('未启用火山引擎声音复刻服务');
    }
    return this.volcengineTts.save(owner, body);
  }

  deleteVolcengineVoice(owner: string): VolcengineVoiceStatus {
    if (!this.volcengineTts) {
      throw new ServiceUnavailableException('未启用火山引擎声音复刻服务');
    }
    return this.volcengineTts.remove(owner);
  }

  async previewVolcengineVoice(owner: string, body: unknown, signal?: AbortSignal): Promise<Buffer> {
    if (!this.volcengineTts) {
      throw new ServiceUnavailableException('未启用火山引擎声音复刻服务');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException('请求体格式不正确');
    }
    const f = body as Record<string, unknown>;
    const text = cleanStr(f.text, 200);
    if (!text) {
      throw new BadRequestException('请输入试听文本');
    }
    let profileId: string | undefined;
    if (f.profileId !== undefined && f.profileId !== null && f.profileId !== '') {
      if (typeof f.profileId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(f.profileId.trim())) {
        throw new BadRequestException('无效的声音配置 ID');
      }
      profileId = f.profileId.trim();
    }
    let speedRatio: number | undefined;
    if (f.speedRatio !== undefined && f.speedRatio !== null && f.speedRatio !== '') {
      if (typeof f.speedRatio !== 'number' || !Number.isFinite(f.speedRatio) || f.speedRatio < 0.5 || f.speedRatio > 2.0) {
        throw new BadRequestException('语速须在 0.5 到 2.0 之间');
      }
      speedRatio = Math.round(f.speedRatio * 100) / 100;
    }
    return this.volcengineTts.synthesize(owner, text, {
      ...(profileId && { profileId }),
      ...(speedRatio !== undefined && { speedRatio }),
      signal,
    });
  }

  async create(owner: string, body: unknown): Promise<ExplainerProject> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException('请求体格式不正确');
    }
    const f = body as Record<string, unknown>;
    const topic = cleanStr(f.topic, 240);
    if (!topic) throw new BadRequestException('请填写口播主题或研究问题');
    const title = cleanStr(f.title, 80) || topic.slice(0, 60);
    const context = cleanStr(f.context, 1200);
    const personalTake = cleanStr(f.personalTake, 500);
    const mode: ExplainerMode = f.mode === 'voice_clone' ? 'voice_clone' : 'talking_head';
    const explicitPreset = parseFormatPreset(f.formatPreset);
    const explicitRatio = parseAspectRatio(f.aspectRatio);
    const formatPreset: ExplainerFormatPreset =
      explicitPreset ?? (explicitRatio === '16:9' ? 'tutorial_16_9' : 'short_9_16');
    const aspectRatio: ExplainerAspectRatio =
      explicitRatio ?? (formatPreset === 'tutorial_16_9' ? '16:9' : '9:16');
    const requestedDuration = parseDuration(f.targetDuration) ?? (formatPreset === 'tutorial_16_9' ? 180 : 60);
    const targetDuration = f.flowStudio === true && requestedDuration < LONG_FORM_MIN_SEC ? LONG_FORM_MIN_SEC : requestedDuration;
    const themeAccent: ExplainerThemeAccent = parseThemeAccent(f.themeAccent) ?? 'lime';

    const sourceUrls: ExplainerSourceRef[] = Array.isArray(f.sourceUrls)
      ? f.sourceUrls
          .slice(0, 8)
          .map((item): ExplainerSourceRef | null => {
            if (!item || typeof item !== 'object') return null;
            const rec = item as Record<string, unknown>;
            const url = cleanStr(rec.url, 500);
            const sTitle = cleanStr(rec.title, 200);
            const platform = cleanStr(rec.platform, 40);
            if (!url || !sTitle) return null;
            return { title: sTitle, url, platform: platform || '来源' };
          })
          .filter((x): x is ExplainerSourceRef => x !== null)
      : [];

    if (f.flowStudio !== undefined && typeof f.flowStudio !== 'boolean') {
      throw new BadRequestException('flowStudio 参数须为布尔值');
    }
    const productionMode = f.productionMode === 'live' ? 'live' : 'avatar';
    const flowStudio = f.flowStudio === true;
    let voiceId = cleanStr(f.voiceId, 64);
    let flowVoiceVersion: string | undefined;
    if (flowStudio) {
      if (productionMode === 'live') {
        throw new BadRequestException('Flow 数字人模式不支持真人演播室（live）项目');
      }
      if (formatPreset !== 'tutorial_16_9' || aspectRatio !== '16:9') {
        throw new BadRequestException('Flow 数字人模式仅支持 16:9 横屏项目');
      }
      if (owner === 'local' && !managedMode()) {
        const binding = this.store.localFlowVoice();
        const selected = f.voiceId === undefined || f.voiceId === '' || f.voiceId === null ? binding?.voiceId : f.voiceId;
        if (selected !== undefined) {
          const useDefault = selected === binding?.voiceId;
          const clone = await this.verifiedClone(selected, useDefault ? binding?.version : undefined);
          voiceId = clone.voiceId;
          if (useDefault) flowVoiceVersion = clone.version;
        }
      }
    }

    const guided = flowStudio || (formatPreset === 'tutorial_16_9' && f.presentationStyle !== 'classic');
    const initialChapters =
      formatPreset === 'tutorial_16_9'
        ? normalizeChapters(f.chapters, defaultTutorialChapters(topic, guided))
        : normalizeChapters(f.chapters);
    const initialSegments =
      formatPreset === 'tutorial_16_9'
        ? defaultTutorialSegments(topic, context, mode)
        : defaultSegments(topic, context, mode);

    const segments = guided
      ? guidedDraft(initialSegments, topic, flowStudio, flowStudio).map(seg => prepareSpeech(seg, true, undefined, undefined, flowStudio))
      : initialSegments;
    const now = new Date().toISOString();
    const project: ExplainerProject = {
      id: randomUUID(),
      owner,
      title,
      topic,
      ...(context && { context }),
      ...(personalTake && { personalTake }),
      ...(sourceUrls.length && { sourceUrls }),
      productionMode,
      mode,
      formatPreset,
      aspectRatio,
      targetDuration,
      themeAccent,
      ...(initialChapters && { chapters: initialChapters }),
      ...(voiceId && { voiceId }),
      ...(flowVoiceVersion && { flowNativeVoice: true, flowVoiceVersion }),
      builtinVoice: cleanStr(f.builtinVoice, 40) || 'Vivian',
      trimSilence: f.trimSilence === undefined ? true : Boolean(f.trimSilence),
      ...presentationSettings(guided, f.localAvatarOptions === undefined ? undefined : parseLocalAvatarOptions(f.localAvatarOptions)),
      ...(flowStudio && { flowStudio: true }),
      longForm: flowStudio,
      coverTitle: cleanStr(f.coverTitle, 24) || title.slice(0, 14),
      coverSubtitle: cleanStr(f.coverSubtitle, 32),
      ...(f.coverDesign !== undefined && { coverDesign: parseCoverDesign(f.coverDesign, initialSegments) }),
      segments,
      scriptSource: 'fallback',
      createdAt: now,
      updatedAt: now,
    };

    const saved = this.store.save(owner, project);
    if (f.autoGenerate !== false) {
      return this.generateScript(owner, saved.id, { mode, targetDuration, formatPreset, themeAccent });
    }
    return saved;
  }

  update(owner: string, id: string, body: unknown): ExplainerProject {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException('请求体格式不正确');
    }
    const current = this.store.get(owner, id);
    const f = body as Record<string, unknown>;

    if (f.expectedUpdatedAt !== undefined && f.expectedUpdatedAt !== current.updatedAt) {
      throw new BadRequestException('项目已更新，请刷新后重试');
    }
    if (f.flowStudio !== undefined && typeof f.flowStudio !== 'boolean') {
      throw new BadRequestException('flowStudio 参数须为布尔值');
    }
    const nextMode: ExplainerMode =
      f.mode === 'talking_head' || f.mode === 'voice_clone' ? f.mode : current.mode;
    const explicitFormat = parseFormatPreset(f.formatPreset);
    const explicitRatio = parseAspectRatio(f.aspectRatio);
    const nextFormat =
      explicitFormat ??
      (explicitRatio === '16:9' ? 'tutorial_16_9' : explicitRatio === '9:16' ? 'short_9_16' : current.formatPreset);
    const nextAspect: ExplainerAspectRatio | undefined =
      explicitRatio ??
      (explicitFormat !== undefined
        ? explicitFormat === 'tutorial_16_9'
          ? '16:9'
          : '9:16'
        : current.aspectRatio);
    const nextDur: ExplainerDuration = parseDuration(f.targetDuration) ?? current.targetDuration;
    const nextTheme = parseThemeAccent(f.themeAccent) ?? current.themeAccent;
    const avatarModel = normalizeAvatarModel(f.avatarModel) ?? current.avatarModel;

    const live = (f.productionMode ?? current.productionMode) === 'live';
    const isLandscape16x9 = nextFormat === 'tutorial_16_9' && (nextAspect === '16:9' || nextAspect === undefined);
    let nextFlowStudio: boolean;
    if (f.flowStudio === true) {
      if (live) {
        throw new BadRequestException('Flow 数字人模式不支持真人演播室（live）项目');
      }
      if (!isLandscape16x9) {
        throw new BadRequestException('Flow 数字人模式仅支持 16:9 横屏项目');
      }
      nextFlowStudio = true;
    } else if (f.flowStudio === false) {
      nextFlowStudio = false;
    } else {
      nextFlowStudio = Boolean(current.flowStudio) && !live && isLandscape16x9 && f.presentationStyle !== 'classic';
    }

    const guided =
      nextFlowStudio ||
      (nextFormat === 'tutorial_16_9' && (f.presentationStyle ?? current.presentationStyle) === 'guided');
    // 只有新建工程拥有这个版本标记。旧工程和导入交付版即使再次保存也不迁移。
    const longForm = current.longForm !== undefined && nextFlowStudio;
    const rawBeats = new Map<string, unknown>();
    const normalized =
      f.segments === undefined
        ? current.segments
        : normalizeSegments(f.segments, current.segments, live, (segId, beats) => {
            rawBeats.set(segId, beats);
          });
    const segments = normalized.map((seg) => {
      const prev = current.segments.find((s) => s.id === seg.id);
      const raw = rawBeats.has(seg.id)
        ? rawBeats.get(seg.id)
        : prev?.narration === seg.narration
          ? prev.speechBeats
          : undefined;
      return reconcileFlowClips(prepareSpeech(seg, guided, prev, raw), prev);
    });
    const coverDesign = f.coverDesign === undefined
      ? reconcileCoverSource(current.coverDesign, segments)
      : parseCoverDesign(f.coverDesign, segments);
    const updated: ExplainerProject = {
      ...current,
      ...(f.productionMode === 'live' || f.productionMode === 'avatar' ? { productionMode: f.productionMode } : {}),
      ...(f.title !== undefined && { title: cleanStr(f.title, 80) || current.title }),
      ...(f.topic !== undefined && { topic: cleanStr(f.topic, 240) || current.topic }),
      ...(f.context !== undefined && { context: cleanStr(f.context, 1200) }),
      ...(f.personalTake !== undefined && { personalTake: cleanStr(f.personalTake, 500) }),
      mode: nextMode,
      ...(nextFormat && { formatPreset: nextFormat }),
      ...(nextAspect && { aspectRatio: nextAspect }),
      targetDuration: longForm && nextDur < LONG_FORM_MIN_SEC ? LONG_FORM_MIN_SEC : nextDur,
      ...(current.longForm !== undefined && { longForm }),
      ...(nextTheme && { themeAccent: nextTheme }),
      ...(f.chapters !== undefined && { chapters: normalizeChapters(f.chapters, current.chapters) }),
      ...(f.voiceId !== undefined && !current.delivery && { voiceId: cleanStr(f.voiceId, 64) || undefined }),
      ...(f.builtinVoice !== undefined && { builtinVoice: cleanStr(f.builtinVoice, 40) || 'Vivian' }),
      ...(avatarModel && { avatarModel }),
      ...(f.avatarPrompt !== undefined && { avatarPrompt: cleanStr(f.avatarPrompt, 500) || undefined }),
      ...(f.trimSilence !== undefined && { trimSilence: Boolean(f.trimSilence) }),
      ...presentationSettings(guided, f.localAvatarOptions === undefined
        ? current.localAvatarOptions : parseLocalAvatarOptions(f.localAvatarOptions)),
      ...(f.coverTitle !== undefined && { coverTitle: cleanStr(f.coverTitle, 24) }),
      ...(f.coverSubtitle !== undefined && { coverSubtitle: cleanStr(f.coverSubtitle, 32) }),
      ...(coverDesign && { coverDesign }),
      segments,
    };
    if (nextFlowStudio) {
      updated.flowStudio = true;
    } else {
      delete updated.flowStudio;
    }
    if (current.voiceId !== updated.voiceId) {
      if (owner === 'local' && (nextFlowStudio || current.flowNativeVoice) &&
          (typeof f.voiceId !== 'string' || !LOCAL_VOICE_ID.test(f.voiceId))) {
        throw new BadRequestException('本机 Flow 项目已绑定克隆音色，请明确选择另一个本机克隆音色');
      }
      delete updated.flowNativeVoice;
      delete updated.flowVoiceVersion;
    }
    if (
      !isDeepStrictEqual(current.segments, updated.segments) ||
      current.themeAccent !== updated.themeAccent ||
      current.aspectRatio !== updated.aspectRatio ||
      !isDeepStrictEqual(current.chapters, updated.chapters) ||
      Boolean(current.flowStudio) !== Boolean(updated.flowStudio) ||
      current.flowNativeVoice !== updated.flowNativeVoice ||
      current.presentationStyle !== updated.presentationStyle
    ) {
      delete updated.previewAsset;
    }
    return this.store.save(owner, updated);
  }

  async remove(owner: string, id: string): Promise<{ deleted: boolean }> {
    this.store.get(owner, id);
    await this.engine.deleteExplainerWorkspace(owner, id).catch((err) => {
      if (err?.status === 409) throw err;
    });
    this.store.remove(owner, id);
    return { deleted: true };
  }

  private async callJsonDetailed(
    owner: string,
    projectId: string,
    messages: ChatMessage[],
    longForm = false,
  ): Promise<{ data: Record<string, unknown> | null; reason?: string }> {
    if (!this.llm) return { data: null, reason: '未配置文字模型' };
    const timeoutSec = longForm ? 300 : 150;
    let stream: AsyncGenerator<string> | null;
    try {
      stream = this.llm.streamText(
        messages,
        AbortSignal.timeout(timeoutSec * 1000),
        owner,
        0.45,
        { projectId, taskId: `explainer:script:${randomUUID().slice(0, 8)}` },
      );
    } catch (error) {
      if (error instanceof BudgetExceededException) throw error;
      const reason = error instanceof UpstreamError ? `上游模型返回 HTTP ${error.status}` : '模型服务初始化失败';
      this.logger.warn(`口播脚本模型调用失败：${reason}`);
      return { data: null, reason };
    }
    if (!stream) return { data: null, reason: '未配置可用文字模型' };
    let raw = '';
    try {
      for await (const chunk of stream) {
        raw += chunk;
        if (raw.length > (longForm ? 72_000 : 36_000)) break;
      }
      const parsed = extractJsonObject(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { data: parsed as Record<string, unknown> };
      }
      this.logger.warn('口播脚本模型调用失败：模型输出非对象 JSON');
      return { data: null, reason: '模型输出非合法 JSON' };
    } catch (error) {
      if (error instanceof BudgetExceededException) throw error;
      let reason = '模型输出非合法 JSON';
      if (error instanceof UpstreamError) {
        reason = `上游模型返回 HTTP ${error.status}`;
      } else if (error instanceof HttpException) {
        reason = error.message || `模型服务返回 HTTP ${error.getStatus()}`;
      } else if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        reason = `文字模型响应超时（>${timeoutSec}s）`;
      }
      this.logger.warn(`口播脚本模型调用失败：${reason}`);
      return { data: null, reason };
    }
  }

  private async callJson(owner: string, projectId: string, messages: ChatMessage[]): Promise<Record<string, unknown> | null> {
    const res = await this.callJsonDetailed(owner, projectId, messages);
    return res.data;
  }

  private assertUnchanged(owner: string, snapshot: ExplainerProject) {
    if (!isDeepStrictEqual(this.store.get(owner, snapshot.id), snapshot)) {
      throw new ConflictException('处理期间项目已更新，请刷新后重试');
    }
  }

  private saveGeneratedScript(owner: string, current: ExplainerProject, next: ExplainerProject) {
    this.assertUnchanged(owner, current);
    const design = reconcileCoverSource(current.coverDesign, next.segments);
    const isGuided = next.formatPreset === 'tutorial_16_9' && next.presentationStyle === 'guided';
    const keepFlowStudio = Boolean(next.flowStudio) && isGuided && next.productionMode !== 'live';
    const nextProject: ExplainerProject = {
      ...next,
      previewAsset: undefined,
      ...presentationSettings(isGuided, next.localAvatarOptions),
      segments: next.segments.map((seg) => {
        const prev = current.segments.find((p) => p.id === seg.id);
        return reconcileFlowClips(prepareSpeech(seg, isGuided, prev, seg.speechBeats), prev);
      }),
      ...(design && { coverDesign: design }),
      ...(design?.locked && { coverTitle: current.coverTitle, coverSubtitle: current.coverSubtitle }),
    };
    if (keepFlowStudio) nextProject.flowStudio = true;
    else delete nextProject.flowStudio;
    if (nextProject.longForm !== undefined) nextProject.longForm = keepFlowStudio;
    return this.store.save(owner, nextProject);
  }

  async generateScript(
    owner: string,
    id: string,
    options?: {
      mode?: ExplainerMode;
      targetDuration?: ExplainerDuration;
      formatPreset?: ExplainerFormatPreset;
      themeAccent?: ExplainerThemeAccent;
    },
  ): Promise<ExplainerProject> {
    const current = this.store.get(owner, id);
    const mode = options?.mode ?? current.mode;
    const live = current.productionMode === 'live';
    const formatPreset: ExplainerFormatPreset =
      options?.formatPreset ?? current.formatPreset ?? (current.aspectRatio === '16:9' ? 'tutorial_16_9' : 'short_9_16');
    const aspectRatio: ExplainerAspectRatio = formatPreset === 'tutorial_16_9' ? '16:9' : '9:16';
    const longForm = current.longForm === true && formatPreset === 'tutorial_16_9' && !live;
    const requestedDuration = options?.targetDuration ?? current.targetDuration;
    const targetDuration = longForm && requestedDuration < LONG_FORM_MIN_SEC ? LONG_FORM_MIN_SEC : requestedDuration;
    const themeAccent = options?.themeAccent ?? current.themeAccent ?? 'lime';

    if (formatPreset === 'tutorial_16_9') {
      const guided = current.presentationStyle === 'guided';
      const flowStudio = Boolean(current.flowStudio) && !live;
      const scriptSec = longForm ? Math.max(LONG_FORM_SCRIPT_SEC, targetDuration) : targetDuration;
      const totalWordHint = longForm ? `${Math.round(scriptSec * 3.4)}~${Math.round(scriptSec * 3.8)} 字，含画面停留时间`
        : guided ? `${Math.round(targetDuration * 2.8)}~${Math.round(targetDuration * 3.5)} 字，含画面停留时间`
        : targetDuration >= 300 ? '800~1050 字' : '500~680 字';
      const messages: ChatMessage[] = [
        {
          role: 'system',
          content: guided ? guidedPrompt(scriptSec, current.flowStudio, longForm) :
            '你是 B 站/YouTube 头部 AI 科普教程主理人（秋芝风深度教程）。请把用户输入改写为结构清晰的 3 章节 9 段 16:9 横屏深度教程脚本。' +
            topicFirstPrompt + '把问题放在对应 walkthrough 之前的 bumper，cta 先给判断再引导。' +
            '风格要求：1) 说人话，节奏紧凑有呼吸感，拒绝空洞套话；' +
            '2) 固定 3 个章节 chapters（id 分别为 ch1 / ch2 / ch3，badge 为 "步骤 1" / "步骤 2" / "步骤 3"）；' +
            '3) 固定 9 段 segments，顺序与 visualType 严格为：' +
            'hook(talking_full, ch1) -> agenda(split_agenda, ch1) -> graph_intro(knowledge_graph, ch1, graphLayout:"compare", 含 graphNodes) -> ' +
            'bumper_1(chapter_bumper, ch2, cardMetric:"步骤 1") -> walkthrough_1(screen_walkthrough, ch2, 含 screenTask 与 calloutBox) -> ' +
            'bumper_2(chapter_bumper, ch2, cardMetric:"步骤 2") -> walkthrough_2(screen_walkthrough, ch2, 含 screenTask 与 calloutBox) -> ' +
            'graph_pitfall(knowledge_graph, ch3, graphLayout:"tree", 含 graphNodes) -> cta(talking_full, ch3)；' +
            '4) screen_walkthrough 必须给出可拍的静音录屏指引 screenTask，以及归一化坐标 calloutBox:{x,y,w,h,label}（0~1 之间）；' +
          '5) 封面突出一个实操结果，副标题只补充有依据的细节，不重复主标题，没有就留空。' +
          '只输出合法 JSON：{"coverTitle":"封面主标题(<=12字)","coverSubtitle":"副标题(<=16字)","chapters":[{"id":"ch1","badge":"步骤 1","title":"章节名","items":["要点"]}],"segments":[{"id":"hook","role":"hook","chapterId":"ch1","label":"本期主题","visualType":"talking_full","narration":"...","callout":"...","cardKind":"metric","cardTitle":"...","cardMetric":"...","cardItems":["..."]}]}',
        },
        {
          role: 'user',
          content:
            `目标时长：${scriptSec} 秒（总口播约 ${totalWordHint}）\n` +
            (live
              ? livePrompt
              : flowStudio
                ? '出镜模式：16:9 Flow 数字人边操作边讲解（根据文案和画面在主讲全屏、左右分屏、角落画中画、演示全屏间切换，不使用圆形画中画）\n'
                : `出镜模式：${mode === 'talking_head' ? '真人出镜+左下角圆形人像画中画+动态图谱/录屏' : '声音克隆配音+动态图谱/录屏'}\n`) +
            `主题：${current.topic}\n` +
            (current.context ? `参考事实：\n${current.context}\n` : '') +
            (current.personalTake ? `作者实测观点（请融入实操或避坑段）：${current.personalTake}\n` : ''),
        },
      ];

      const { data: parsed, reason } = await this.callJsonDetailed(owner, id, messages, longForm);
      const fallbackChapters = defaultTutorialChapters(current.topic, guided);
      const template = defaultTutorialSegments(current.topic, current.context || '', mode);
      const fallbackSegs = guided ? guidedDraft(template, current.topic, flowStudio, longForm) : template;
      const protectDraft = current.scriptSource === 'ai' || (longForm && (
        current.segments.length !== fallbackSegs.length || current.segments.some((seg, i) =>
          seg.recordingAsset || seg.brollAsset || seg.flowClips?.length ||
          seg.id !== fallbackSegs[i].id || seg.narration !== fallbackSegs[i].narration)
      ));

      if (!parsed || !Array.isArray(parsed.segments) || !parsed.segments.length) {
        if (protectDraft) {
          throw new BadGatewayException(
            `AI 口播稿生成失败（${reason || '模型未返回有效段落'}），已保留原有${current.scriptSource === 'ai' ? ' AI ' : ''}口播稿，请重试或在「模型管理」切换更快的文字模型`,
          );
        }
        const merged = this.preserveMediaSlots(current.segments, fallbackSegs);
        return this.saveGeneratedScript(owner, current, {
          ...current,
          mode,
          formatPreset,
          aspectRatio,
          targetDuration,
          themeAccent,
          chapters: fallbackChapters,
          segments: merged,
          scriptSource: 'fallback',
        });
      }

      const buildDraft = (data: Record<string, unknown>, rawSegments: unknown[]): ExplainerProject => {
        const chapters = normalizeChapters(data.chapters, fallbackChapters);
        // 模型只负责脚本，不允许创建已上传录音、出镜或录屏引用。
        const rows = rawSegments.filter((r): r is Record<string, unknown> => !!r && typeof r === 'object')
          .map(r => {
            const { recordingAsset, recordingDurationSec, recordingHasVideo, avatarModel, avatarGeneratedAt,
              brollAsset, brollKind, flowClips, ...script } = r;
            if (guided && Array.isArray(script.speechBeats) && !cleanStr(script.narration, 400)) {
              script.narration = script.speechBeats.slice(0, 8).map(b => cleanStr(b?.text, 400)).join('');
            }
            return script;
          }).filter(r => !guided || cleanStr(r.narration, 400));
        if (guided && !rows.length) throw new BadGatewayException('文字模型未返回可朗读的讲解，请重试');
        const normalized = normalizeSegments(rows, fallbackSegs).map((seg, index) => {
          if (!guided) return seg;
          if (longForm && (seg.role === 'hook' && index === 0 || seg.role === 'cta' && index === rows.length - 1)) {
            seg.flowLayout = 'presenter';
            seg.visualType = 'talking_full';
          }
          if (seg.visualType === 'info_card') seg.visualType = 'concept_visual';
          return prepareSpeech(seg, true, undefined, rows[index].speechBeats, flowStudio);
        });
        const generated = this.arrangeNewDraft(current, normalized, rows, guided, flowStudio);
        const merged = this.preserveMediaSlots(current.segments, generated);
        return {
          ...current,
          mode,
          formatPreset,
          aspectRatio,
          targetDuration,
          themeAccent,
          chapters,
          coverTitle: cleanStr(data.coverTitle, 24) || current.coverTitle,
          coverSubtitle: typeof data.coverSubtitle === 'string' ? cleanStr(data.coverSubtitle, 32) : current.coverSubtitle,
          segments: merged,
          scriptSource: 'ai',
        };
      };

      let draft = buildDraft(parsed, parsed.segments);
      const issue = longFormScriptIssue(draft);
      if (issue) {
        // 一次文字校正，不在这里配音或提交任何付费视频请求。只回传稿件内容，不携带本机素材。
        const outline = draft.segments.map(({ id, role, flowLayout, narration }) => ({ id, role, flowLayout, narration }));
        const correction = await this.callJsonDetailed(owner, id, [...messages, {
          role: 'user',
          content: '上一版未通过交付检查。' + issue + '。请针对这些问题补写或改写，保留有依据的操作细节。按原格式重新输出完整脚本 JSON，不要只返回改动。上一版梗概仅供参考。\n' + JSON.stringify(outline),
        }], true);
        const revised = correction.data;
        if (revised && Array.isArray(revised.segments) && revised.segments.length) {
          draft = buildDraft(revised, revised.segments);
        }
        const remaining = longFormScriptIssue(draft);
        if (remaining && protectDraft) {
          throw new BadGatewayException('新稿仍未通过检查，已保留原稿和素材。' + remaining);
        }
      }
      return this.saveGeneratedScript(owner, current, draft);
    }

    const totalWordHint = targetDuration >= 90 ? '260~330 字' : '170~220 字';
    const messages: ChatMessage[] = [
      {
        role: 'system',
        content:
          '你是视频号头部 AI 科技口播编导。请把用户输入改写为适合真人口播的高信任感 5 段脚本。' +
          topicFirstPrompt + '在 value 末尾提问，接下来的 demo 用画面作答。' +
          '风格要求：1) 说人话，短句口语化，每句尽量 <= 15 字，禁止“让我们拭目以待”“颠覆行业”等营销废话；' +
          '2) 固定 5 段 id 分别为 hook / value / demo / pitfall / cta；' +
          '3) 必须给出具体的局限与避坑（pitfall），建立工程师实测信任感；' +
          '4) 每段同时给出视觉编排 visualType（talking_head / screen_demo / info_card）与信息卡数据（cardKind: metric/bullets/compare/pitfalls，cardTitle <=18字，cardMetric <=12字，cardItems 2~3条短句）；' +
          '5) 封面突出一个具体问题或结论，副标题只补充有依据的细节，不重复主标题，没有就留空。' +
          '只输出合法 JSON：{"coverTitle":"封面大字(<=10字)","coverSubtitle":"副标题(<=14字)","segments":[{"id":"hook","role":"hook","label":"本期主题","narration":"口播短句","visualType":"talking_head|info_card","callout":"角标","cardKind":"metric","cardTitle":"标题","cardMetric":"核心指标","cardItems":["要点1","要点2"]}]}',
      },
      {
        role: 'user',
        content:
          `目标时长：${targetDuration} 秒（总口播约 ${totalWordHint}）\n` +
          (live ? livePrompt : `出镜模式：${mode === 'talking_head' ? '真人露脸口播+切信息卡/演示' : '声音克隆+信息卡/演示'}\n`) +
          `主题：${current.topic}\n` +
          (current.context ? `参考事实：\n${current.context}\n` : '') +
          (current.personalTake ? `作者实测观点（请自然融入 demo 或 pitfall 段）：${current.personalTake}\n` : ''),
      },
    ];

    const { data: parsed, reason } = await this.callJsonDetailed(owner, id, messages);
    if (!parsed || !Array.isArray(parsed.segments) || !parsed.segments.length) {
      if (current.scriptSource === 'ai') {
        throw new BadGatewayException(
          `AI 口播稿生成失败（${reason || '模型未返回有效段落'}），已保留原有 AI 口播稿，请重试或在「模型管理」切换更快的文字模型`,
        );
      }
      const fallback = defaultSegments(current.topic, current.context || '', mode);
      const merged = this.preserveMediaSlots(current.segments, fallback);
      return this.saveGeneratedScript(owner, current, {
        ...current,
        mode,
        formatPreset,
        aspectRatio,
        targetDuration,
        themeAccent,
        segments: merged,
        scriptSource: 'fallback',
      });
    }

    const cleanedShortSegments = parsed.segments
      .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object')
      .map((r) => {
        const {
          recordingAsset, recordingDurationSec, recordingHasVideo, avatarModel, avatarGeneratedAt,
          brollAsset, brollKind, flowClips, ...script
        } = r;
        return script;
      });
    const generated = this.arrangeNewDraft(
      current, normalizeSegments(cleanedShortSegments, current.segments), cleanedShortSegments, false, false,
    );
    const merged = this.preserveMediaSlots(current.segments, generated);
    return this.saveGeneratedScript(owner, current, {
      ...current,
      mode,
      formatPreset,
      aspectRatio,
      targetDuration,
      themeAccent,
      coverTitle: cleanStr(parsed.coverTitle, 24) || current.coverTitle,
      coverSubtitle: typeof parsed.coverSubtitle === 'string' ? cleanStr(parsed.coverSubtitle, 32) : current.coverSubtitle,
      segments: merged,
      scriptSource: 'ai',
    });
  }

  async polishWithTake(owner: string, id: string, rawTake: unknown): Promise<ExplainerProject> {
    const take = cleanStr(rawTake, 500);
    if (!take) throw new BadRequestException('请先填写 1~2 句你的真实上手体验或看法');
    const current = this.store.get(owner, id);

    const messages: ChatMessage[] = [
      {
        role: 'system',
        content:
          '你是口播台词润色助手。请把作者提供的真实实测体验自然融入口播脚本的 demo 和 pitfall 段落，保持第一人称口语短句风格，保留首段主题、互动与演示的对应关系和片尾回扣。不要修改其他段落。' +
          '只输出 JSON：{"segments":[{"id":"...","narration":"...","cardItems":["..."]}]}',
      },
      {
        role: 'user',
        content:
          `作者实测体验：${take}\n` +
          `当前脚本段落：${JSON.stringify(current.segments.map((s) => ({ id: s.id, role: s.role, narration: s.narration, cardItems: s.cardItems ?? [] })))}`,
      },
    ];

    const parsed = await this.callJson(owner, id, messages);
    let nextSegments = current.segments.map((s) => ({ ...s }));
    if (parsed && Array.isArray(parsed.segments)) {
      const patchMap = new Map<string, Record<string, unknown>>();
      for (const item of parsed.segments) {
        if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).id === 'string') {
          patchMap.set((item as Record<string, unknown>).id as string, item as Record<string, unknown>);
        }
      }
      nextSegments = nextSegments.map((seg) => {
        const patch = patchMap.get(seg.id);
        if (!patch || (seg.role !== 'demo' && seg.role !== 'pitfall')) return seg;
        const narration = cleanStr(patch.narration, 400);
        const cardItems = Array.isArray(patch.cardItems)
          ? patch.cardItems.map((x) => cleanStr(x, 80)).filter(Boolean).slice(0, 6)
          : undefined;
        return {
          ...seg,
          ...(narration && { narration }),
          ...(cardItems && cardItems.length ? { cardItems } : {}),
        };
      });
    } else {
      // Deterministic fallback: weave into pitfall or demo segment
      const targetIdx = nextSegments.findIndex((s) => s.role === 'pitfall');
      const idx = targetIdx >= 0 ? targetIdx : nextSegments.findIndex(s => s.role === 'demo');
      if (nextSegments[idx]) {
        const seg = nextSegments[idx];
        seg.narration = `${take.slice(0, 140)}。${seg.narration}`.slice(0, 400);
      }
    }

    return this.saveGeneratedScript(owner, current, {
      ...current,
      personalTake: take,
      segments: nextSegments,
    });
  }

  /** 有实拍、配音或回填素材时不自动调序。保存手写稿和导入成片均不经过此路径。 */
  private arrangeNewDraft(
    current: ExplainerProject, generated: ExplainerSegment[], rows: Record<string, unknown>[], guided: boolean, flow: boolean,
  ) {
    if (!rows.length || current.delivery || current.live ||
        current.segments.some(s => s.recordingAsset || s.brollAsset || s.flowClips?.length)) return generated;
    return arrangeGeneratedScript(generated, rows, current.topic, guided, flow, MAX_EXPLAINER_SEGMENTS);
  }

  private preserveMediaSlots(existing: ExplainerSegment[], next: ExplainerSegment[]): ExplainerSegment[] {
    const byId = new Map(existing.map((s) => [s.id, s]));
    return next.map((seg) => {
      const prev = byId.get(seg.id);
      if (!prev) return seg;
      return {
        ...seg,
        ...(prev.recordingAsset && { recordingAsset: prev.recordingAsset }),
        ...(prev.recordingHasVideo !== undefined && { recordingHasVideo: prev.recordingHasVideo }),
        ...(prev.recordingHasVideo && !prev.voiceProvider &&
          (prev.visualType === 'talking_full' || prev.visualType === 'talking_head') &&
          { visualType: prev.visualType, pipCamera: false }),
        ...(prev.recordingDurationSec !== undefined && { recordingDurationSec: prev.recordingDurationSec }),
        ...voiceSnapshot(prev),
        ...(prev.subtitles?.length && { subtitles: prev.subtitles }),
        ...(prev.avatarModel && { avatarModel: prev.avatarModel }),
        ...(prev.avatarGeneratedAt && { avatarGeneratedAt: prev.avatarGeneratedAt }),
        ...localAvatarSnapshot(prev),
        ...(prev.brollAsset && { brollAsset: prev.brollAsset }),
        ...(prev.brollKind && { brollKind: prev.brollKind }),
        ...(prev.flowClips?.length ? { flowClips: cloneFlowClips(prev.flowClips) } : {}),
      };
    });
  }

  checkVoice(owner: string, id: string, body: unknown) {
    const project = this.store.get(owner, id);
    const f = (body ?? {}) as Record<string, unknown>;
    if (f.updatedAt !== undefined && f.updatedAt !== project.updatedAt) {
      throw new BadRequestException('项目已更新，请刷新后重新检查配音');
    }
    if (!Array.isArray(f.segIds) || !f.segIds.length || f.segIds.length > MAX_EXPLAINER_SEGMENTS) {
      throw new BadRequestException('请选择要检查的口播段落');
    }
    const voiceId = f.voiceId === undefined ? project.voiceId :
      cleanStr(f.voiceId, 64) || (localFlowVoice(project) ? project.voiceId : undefined);
    const target = voiceTarget({
      presentationStyle: project.presentationStyle,
      voiceId,
      flowVoiceVersion: voiceId === project.voiceId ? project.flowVoiceVersion : undefined,
      builtinVoice: f.builtinVoice === undefined ? project.builtinVoice : cleanStr(f.builtinVoice, 40),
    }, localFlowVoice(project, voiceId) ? undefined : this.models?.endpoint(owner, 'voice'));
    const mismatches = [];
    for (const segId of new Set(f.segIds)) {
      const seg = project.segments.find(s => s.id === segId);
      if (!seg) throw new BadRequestException('口播段落已变化，请保存后重新检查配音');
      const reason = voiceMismatch(seg, target);
      if (reason) mismatches.push({ segId: seg.id, reason });
    }
    return { provider: target.provider, model: target.model, speedRatio: target.speedRatio, key: target.key, mismatches };
  }

  async synthesizeVoice(owner: string, id: string, body: unknown): Promise<SynthesizeVoiceResult> {
    const project = this.store.get(owner, id);
    if ((project.longForm || project.voiceId) && project.delivery) throw new BadRequestException('请保留回填项目的原声和双语字幕，不支持合成重配');
    assertLongFormScript(project);
    const f = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    const localOnly = localFlowVoice(project);
    const voiceEp = localOnly ? undefined : this.models?.endpoint(owner, 'voice');
    const checked = f.expectedVoiceKey !== undefined;
    if (f.expectedUpdatedAt !== undefined && f.expectedUpdatedAt !== project.updatedAt) {
      throw new BadRequestException('项目已更新，本段未重配，请刷新后重试');
    }
    if (checked && (f.expectedVoiceKey !== voiceTarget(project, voiceEp).key ||
        f.strategy !== undefined || f.speedRatio !== undefined || !Array.isArray(f.segIds) || f.segIds.length !== 1)) {
      throw new BadRequestException('配音设置已变化，请重新检查后再合成');
    }
    const explicitStrategy =
      f.strategy === 'local_only' || f.strategy === 'volcengine_only' || f.strategy === 'local_first'
        ? f.strategy
        : undefined;
    const strategy: 'local_first' | 'local_only' | 'volcengine_only' =
      localOnly ? 'local_only' : explicitStrategy ?? (voiceEp ? 'volcengine_only' : 'local_only');
    const speedRatio =
      typeof f.speedRatio === 'number' && Number.isFinite(f.speedRatio) && f.speedRatio >= 0.5 && f.speedRatio <= 2.0
        ? f.speedRatio
        : undefined;
    const guided = project.presentationStyle === 'guided';
    const overwrite = Boolean(f.overwrite);
    const segIdsFilter = Array.isArray(f.segIds)
      ? f.segIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
      : null;
    const filterSet = segIdsFilter && segIdsFilter.length ? new Set(segIdsFilter) : null;
    if (checked && !filterSet) throw new BadRequestException('请指定需要重配的段落');
    const cloneVersion = localOnly ? await this.verifyFlowProjectVoice(project) : undefined;
    if (localOnly) this.assertUnchanged(owner, project);

    const results: SynthesizeVoiceItemResult[] = [];
    const updatedSegments = project.segments.map((s) => ({ ...s }));
    const byIdIndex = new Map(updatedSegments.map((s, idx) => [s.id, idx]));
    let anySuccess = false;

    const targetIds = segIdsFilter && segIdsFilter.length ? segIdsFilter : updatedSegments.map((s) => s.id);
    const batch = parseExternalJobBatch(f, targetIds.length);
    let jobId = batch.jobId;
    if (!jobId && targetIds.length > 0) {
      const engineMeta = voiceEp
        ? `模型 ${voiceEp.model}${voiceEp.speakerId ? ` · Speaker ${voiceEp.speakerId}` : ''}${typeof voiceEp.speedRatio === 'number' && voiceEp.speedRatio !== 1 ? ` · ${voiceEp.speedRatio}x` : ''}`
        : '本地 Qwen3-TTS';
      const created = await this.engine.startExternalJob?.({
        kind: 'explainer-voice',
        title: `${project.title} · 配音合成（${batch.total} 段）`,
        argv: ['explainer-voice', id, strategy],
        project: `explainer:${owner}:${id}:voice`,
        queue: strategy === 'volcengine_only' ? 'remote' : 'local',
        total: batch.total,
        lines: [`${jobTimestamp()} 配音：开始合成（共 ${batch.total} 段 · ${engineMeta}）`],
      });
      jobId = created?.id;
    }

    let stepOffset = 0;
    const reportStep = async (segLabel: string, item: SynthesizeVoiceItemResult, charCount = 0) => {
      const curr = Math.min(batch.total, batch.baseIndex + stepOffset + 1);
      stepOffset += 1;
      if (!jobId) return;
      const line =
        item.status === 'ok'
          ? `${jobTimestamp()} 配音：[${curr}/${batch.total}] ${segLabel} 成功（${item.provider === 'volcengine' ? '火山引擎' : '本地克隆'} · ${item.durationSec ?? 0}s · ${charCount} 字）`
          : item.status === 'skipped'
            ? `${jobTimestamp()} 配音：[${curr}/${batch.total}] ${segLabel} 跳过（${item.message || ''}）`
            : `${jobTimestamp()} 配音：[${curr}/${batch.total}] ${segLabel} 失败：${item.message || '未知错误'}`;
      await this.engine.updateExternalJob?.(jobId, {
        stage: '配音',
        progress: [curr, batch.total],
        lines: [line],
      });
    };

    for (const segId of targetIds) {
      const idx = byIdIndex.get(segId);
      if (idx === undefined) {
        const item: SynthesizeVoiceItemResult = { segId, status: 'failed', message: '找不到该口播段落' };
        results.push(item);
        await reportStep(segId, item);
        continue;
      }
      if (filterSet && !filterSet.has(segId)) continue;
      const seg = updatedSegments[idx];

      if (checked) {
        const current = this.store.get(owner, id);
        const target = voiceTarget(current, localFlowVoice(current) ? undefined : this.models?.endpoint(owner, 'voice'));
        if (project.updatedAt !== current.updatedAt || target.key !== f.expectedVoiceKey ||
            (overwrite ? !voiceMismatch(seg, target) : !!seg.recordingAsset)) {
          const item: SynthesizeVoiceItemResult = { segId, status: 'failed', message: '配音设置或段落已变化，请重新检查后再合成' };
          results.push(item);
          await reportStep(seg.label, item);
          continue;
        }
      }
      if (seg.recordingAsset && !overwrite) {
        const item: SynthesizeVoiceItemResult = { segId: seg.id, status: 'skipped', message: '已有录制或配音' };
        results.push(item);
        await reportStep(seg.label, item);
        continue;
      }

      const narration = seg.narration?.trim() ?? '';
      if (!narration) {
        const item: SynthesizeVoiceItemResult = { segId: seg.id, status: 'skipped', message: '口播台词为空' };
        results.push(item);
        await reportStep(seg.label, item);
        continue;
      }

      let localErr: unknown = null;
      if (strategy === 'local_first' || strategy === 'local_only') {
        try {
          const localRes = await this.engine.synthesizeExplainerSegmentLocalTts(owner, id, seg.id, {
            narration,
            ...(guided && { speechBeats: seg.speechBeats }),
            ...(project.voiceId && { voiceId: project.voiceId }),
            ...(localOnly ? { requireClone: true, cloneVersion } : project.builtinVoice && { builtinVoice: project.builtinVoice }),
          });
          const nextSeg: ExplainerSegment = {
            ...seg,
            recordingAsset: localRes.asset,
            recordingHasVideo: localRes.hasVideo,
            recordingDurationSec: localRes.durationSec,
            voiceProvider: 'local',
            voiceModelKey: voiceTarget(project, undefined).modelKey,
            ...(seg.flowClips?.length ? { flowClips: markFlowClipsOutdated(seg.flowClips) } : {}),
          };
          delete nextSeg.recordingOutdated;
          nextSeg.speechCues = guided ? localRes.speechCues : undefined;
          delete nextSeg.voiceSpeedRatio;
          clearRecordingDerivedData(nextSeg);
          updatedSegments[idx] = nextSeg;
          anySuccess = true;
          const item: SynthesizeVoiceItemResult = {
            segId: seg.id,
            status: 'ok',
            provider: 'local',
            durationSec: localRes.durationSec,
          };
          results.push(item);
          await reportStep(seg.label, item, narration.length);
          continue;
        } catch (err) {
          localErr = err;
          if (strategy === 'local_only') {
            const item: SynthesizeVoiceItemResult = {
              segId: seg.id,
              status: 'failed',
              message: safeVoiceErrorMessage(err),
            };
            results.push(item);
            await reportStep(seg.label, item, narration.length);
            continue;
          }
        }
      }

      if (strategy === 'local_first' || strategy === 'volcengine_only') {
        if (!this.volcengineTts) {
          const item: SynthesizeVoiceItemResult = {
            segId: seg.id,
            status: 'failed',
            message: localErr ? safeVoiceErrorMessage(localErr) : '未启用火山引擎声音复刻服务',
          };
          results.push(item);
          await reportStep(seg.label, item, narration.length);
          continue;
        }
        try {
          const rawEffectiveSpeed =
            speedRatio ??
            (typeof voiceEp?.speedRatio === 'number' &&
            Number.isFinite(voiceEp.speedRatio) &&
            voiceEp.speedRatio >= 0.5 &&
            voiceEp.speedRatio <= 2.0
              ? voiceEp.speedRatio
              : 1);
          const effectiveSpeed = Math.min(guided ? 1.05 : 2, Math.round(rawEffectiveSpeed * 100) / 100);
          const paced = guided && seg.speechBeats?.length
            ? await synthesizeBeats(this.volcengineTts, owner, seg.speechBeats, effectiveSpeed) : undefined;
          const wavBuf = paced?.wav ?? (speedRatio !== undefined
            ? await this.volcengineTts.synthesize(owner, narration, { speedRatio })
            : await this.volcengineTts.synthesize(owner, narration));
          this.assertUnchanged(owner, project);
          const uploaded = await this.engine.uploadExplainerRecording(owner, id, seg.id, wavBuf, 'audio/wav');
          const nextSeg: ExplainerSegment = {
            ...seg,
            recordingAsset: uploaded.asset,
            recordingHasVideo: uploaded.hasVideo,
            recordingDurationSec: uploaded.durationSec,
            voiceProvider: 'volcengine',
            voiceModelKey: voiceEp ? voiceTarget(project, voiceEp).modelKey : undefined,
            voiceSpeedRatio: effectiveSpeed,
            speechCues: paced?.speechCues,
            recordingOutdated: undefined,
            ...(seg.flowClips?.length ? { flowClips: markFlowClipsOutdated(seg.flowClips) } : {}),
          };
          clearRecordingDerivedData(nextSeg);
          updatedSegments[idx] = nextSeg;
          anySuccess = true;
          const item: SynthesizeVoiceItemResult = {
            segId: seg.id,
            status: 'ok',
            provider: 'volcengine',
            durationSec: uploaded.durationSec,
          };
          results.push(item);
          await reportStep(seg.label, item, narration.length);
        } catch (volcErr) {
          const volcMsg = safeVoiceErrorMessage(volcErr);
          const combinedMsg = localErr
            ? `本地 TTS 失败（${safeVoiceErrorMessage(localErr)}）；火山引擎兜底失败（${volcMsg}）`
            : volcMsg;
          const item: SynthesizeVoiceItemResult = {
            segId: seg.id,
            status: 'failed',
            message: combinedMsg,
          };
          results.push(item);
          await reportStep(seg.label, item, narration.length);
        }
      }
    }

    if (anySuccess) this.assertUnchanged(owner, project);
    const saved = anySuccess
      ? this.store.save(owner, { ...project, previewAsset: undefined, segments: updatedSegments })
      : project;

    if (jobId && batch.finalizeJob) {
      const failedCount = results.filter((r) => r.status === 'failed').length;
      const okCount = results.filter((r) => r.status === 'ok').length;
      const hasFailed = batch.priorFailed || failedCount > 0;
      await this.engine.updateExternalJob?.(jobId, {
        status: hasFailed ? 'failed' : 'succeeded',
        lines: [`${jobTimestamp()} 配音：任务结束（本批成功 ${okCount} · 失败 ${failedCount}）`],
      });
    }

    return { project: saved, results, ...(jobId && { jobId }) };
  }

  async uploadRecording(owner: string, id: string, segId: string, body: Buffer, mime: string, fullScreen = false) {
    const project = this.store.get(owner, id);
    if (fullScreen && !mime.startsWith('video/')) throw new BadRequestException('请上传带原声的视频');
    const seg = project.segments.find((s) => s.id === segId);
    if (!seg) throw new NotFoundException('找不到该口播段落');
    const uploaded = await this.engine.uploadExplainerRecording(owner, id, segId, body, mime);
    const updatedSegments = project.segments.map((s) => {
      if (s.id !== segId) return s;
      const next: ExplainerSegment = {
        ...s,
        recordingAsset: uploaded.asset,
        recordingHasVideo: uploaded.hasVideo,
        recordingDurationSec: uploaded.durationSec,
        ...(uploaded.hasVideo && s.visualType === 'info_card' ? { visualType: 'talking_head' as const } : {}),
      };
      delete next.speechCues;
      delete next.recordingOutdated;
      delete next.voiceProvider;
      delete next.voiceSpeedRatio;
      delete next.voiceModelKey;
      if (s.flowClips?.length) {
        next.flowClips = markFlowClipsOutdated(s.flowClips);
      }
      clearRecordingDerivedData(next);
      if (fullScreen && uploaded.hasVideo) {
        next.fullScreenRecording = true;
        next.visualType = project.aspectRatio === '16:9' ? 'talking_full' : 'talking_head';
        next.pipCamera = false;
      }
      return next;
    });
    const saved = this.store.save(owner, { ...project, previewAsset: undefined, segments: updatedSegments });
    return { project: saved, uploaded };
  }

  async uploadBroll(owner: string, id: string, segId: string, body: Buffer, mime: string) {
    const project = this.store.get(owner, id);
    const seg = project.segments.find((s) => s.id === segId);
    if (!seg) throw new NotFoundException('找不到该口播段落');
    const uploaded = await this.engine.uploadExplainerBroll(owner, id, segId, body, mime);
    const updatedSegments = project.segments.map((s) =>
      s.id === segId
        ? {
            ...s,
            brollAsset: uploaded.asset,
            brollKind: uploaded.kind,
            ...(!project.flowStudio && project.productionMode !== 'live' && s.visualType !== 'screen_walkthrough' && s.visualType !== 'concept_visual'
              ? { visualType: 'screen_demo' as const }
              : {}),
          }
        : s,
    );
    const saved = this.store.save(owner, {
      ...project, previewAsset: undefined, segments: updatedSegments,
      ...(project.live && { live: invalidateFilm(project.live) }),
    });
    return { project: saved, uploaded };
  }

  async deleteSegmentMedia(owner: string, id: string, segId: string, slot: 'recording' | 'broll') {
    const project = this.store.get(owner, id);
    const seg = project.segments.find((s) => s.id === segId);
    if (!seg) throw new NotFoundException('找不到该口播段落');
    await this.engine.deleteExplainerSegmentMedia(owner, id, segId, slot);
    const updatedSegments = project.segments.map((s) => {
      if (s.id !== segId) return s;
      if (slot === 'recording') {
        const rest = { ...s };
        delete rest.recordingAsset;
        delete rest.recordingHasVideo;
        delete rest.recordingDurationSec;
        delete rest.speechCues;
        delete rest.recordingOutdated;
        delete rest.voiceProvider;
        delete rest.voiceSpeedRatio;
        delete rest.voiceModelKey;
        delete rest.flowClips;
        clearRecordingDerivedData(rest);
        return rest;
      }
      const rest = { ...s };
      delete rest.brollAsset;
      delete rest.brollKind;
      return rest;
    });
    const saved = this.store.save(owner, { ...project, previewAsset: undefined, segments: updatedSegments });
    return { project: saved };
  }

  async uploadFlowShot(
    owner: string,
    id: string,
    segId: string,
    shotId: string,
    body: Buffer,
    mime: string,
  ): Promise<{ project: ExplainerProject; shot: FlowShotClip }> {
    if (!isValidFlowShotId(shotId)) {
      throw new BadRequestException('无效的 Flow 镜头编号');
    }
    const cleanMime = mime.toLowerCase();
    if (!['video/mp4', 'video/quicktime', 'video/webm', 'application/octet-stream'].includes(cleanMime)) {
      throw new BadRequestException('仅支持 MP4、MOV 或 WebM 格式的 Flow 短镜头视频');
    }
    const project = this.store.get(owner, id);
    if (
      !project.flowStudio ||
      project.productionMode === 'live' ||
      project.formatPreset !== 'tutorial_16_9' ||
      project.aspectRatio !== '16:9' ||
      project.presentationStyle !== 'guided'
    ) {
      throw new BadRequestException('请先开启 16:9 讲解模式的「Flow 数字人」后再导入短镜头');
    }
    const segIndex = project.segments.findIndex((s) => s.id === segId);
    if (segIndex < 0) throw new NotFoundException('找不到该口播段落');
    const seg = project.segments[segIndex];
    const voiceCheck = hasReadyClonedVoiceForFlow(seg);
    if (!voiceCheck.ok) {
      throw new BadRequestException(`无法导入 Flow 短镜头：${voiceCheck.reason}`);
    }
    const planned = planSegmentFlowShots(seg, segIndex);
    const targetShot = planned.find((s) => s.shotId === shotId);
    if (!targetShot) {
      throw new BadRequestException(`镜头 ${shotId} 超出当前段落规划范围（共 ${planned.length} 镜）`);
    }
    const fingerprint = flowVoiceFingerprint(seg);
    if (usesNativeVoice(project) && (!project.voiceId || !LOCAL_VOICE_ID.test(project.voiceId))) {
      throw new BadRequestException('项目缺少有效的固定音色，请重新选择音色');
    }
    const timing = {
      ...(project.longForm && owner === 'local' && { longForm: true }),
      ...(usesNativeVoice(project) && { flowNativeVoice: true, voiceId: project.voiceId }),
      targetDurationSec: targetShot.targetDurationSec,
      cues: targetShot.cues,
    };
    const uploaded = await this.engine.uploadExplainerFlowShot(owner, id, segId, shotId, timing, body, cleanMime);
    const expectedAsset = flowShotAssetName(segId, shotId);
    if (
      uploaded.asset !== expectedAsset ||
      typeof uploaded.durationSec !== 'number' ||
      !Number.isFinite(uploaded.durationSec) ||
      uploaded.durationSec <= 0
    ) {
      throw new BadGatewayException('引擎返回的 Flow 短镜头信息无效');
    }

    const latest = this.store.get(owner, id);
    const latestSeg = latest.segments.find((s) => s.id === segId);
    if (
      !latest.flowStudio ||
      usesNativeVoice(latest) !== usesNativeVoice(project) ||
      !latestSeg ||
      latestSeg.recordingOutdated ||
      flowVoiceFingerprint(latestSeg) !== fingerprint
    ) {
      throw new ConflictException('导入期间该段配音或台词已变化，请刷新后重新导入');
    }

    const shot: FlowShotClip = {
      shotId: targetShot.shotId,
      shotIndex: targetShot.shotIndex,
      beatStart: targetShot.beatStart,
      beatEnd: targetShot.beatEnd,
      asset: expectedAsset,
      durationSec: uploaded.durationSec,
      ...(typeof uploaded.width === 'number' && Number.isFinite(uploaded.width) ? { width: uploaded.width } : {}),
      ...(typeof uploaded.height === 'number' && Number.isFinite(uploaded.height) ? { height: uploaded.height } : {}),
      voiceFingerprint: fingerprint,
      outdated: false,
      ...(uploaded.alignment ? { alignment: uploaded.alignment } : {}),
      importedAt: new Date().toISOString(),
    };

    const updatedSegments = latest.segments.map((s) => {
      if (s.id !== segId) return s;
      const nextClips = [...(s.flowClips ?? []).filter((c) => c.shotId !== shot.shotId), shot].sort(
        (a, b) => a.shotIndex - b.shotIndex,
      );
      return {
        ...s,
        flowClips: nextClips,
      };
    });
    const saved = this.store.save(owner, {
      ...latest,
      previewAsset: undefined,
      segments: updatedSegments,
    });
    return { project: saved, shot };
  }

  async deleteFlowShot(
    owner: string,
    id: string,
    segId: string,
    shotId: string,
  ): Promise<{ project: ExplainerProject }> {
    if (!isValidFlowShotId(shotId)) {
      throw new BadRequestException('无效的 Flow 镜头编号');
    }
    const project = this.store.get(owner, id);
    const seg = project.segments.find((s) => s.id === segId);
    if (!seg) throw new NotFoundException('找不到该口播段落');
    await this.engine.deleteExplainerFlowShot(owner, id, segId, shotId);

    const latest = this.store.get(owner, id);
    const updatedSegments = latest.segments.map((s) => {
      if (s.id !== segId) return s;
      const remaining = (s.flowClips ?? []).filter((c) => c.shotId !== shotId);
      const next = { ...s };
      if (remaining.length) next.flowClips = remaining;
      else delete next.flowClips;
      return next;
    });
    const saved = this.store.save(owner, {
      ...latest,
      previewAsset: undefined,
      segments: updatedSegments,
    });
    return { project: saved };
  }

  async getAvatarStatus(owner: string, checkColab = false): Promise<ExplainerAvatarStatus> {
    const cloud = this.avatarVideo
      ? this.avatarVideo.status(owner)
      : {
          configured: false,
          defaultModel: 'local_musetalk' as const,
          local: { ...DEFAULT_LOCAL_AVATAR_STATUS },
          models: listAvatarModels(),
        };
    const [local, colab] = await Promise.all([
      this.engine.getExplainerLocalAvatarStatus(owner),
      checkColab ? this.colabAvatar?.status(owner) : undefined,
    ]);
    return {
      configured: cloud.configured,
      ...(cloud.providerLabel && { providerLabel: cloud.providerLabel }),
      defaultModel: 'local_musetalk',
      local: { ...local, latentsync: local.latentsync ?? MISSING_LOCAL_LATENTSYNC },
      ...(colab && { colab }),
      models: cloud.models,
    };
  }

  async uploadAvatarPortrait(owner: string, id: string, body: Buffer, mime: string) {
    const project = this.store.get(owner, id);
    const uploaded = await this.engine.uploadExplainerAvatarPortrait(owner, id, body, mime);
    const nextProject = { ...project, avatarImageAsset: uploaded.asset };
    delete nextProject.avatarCharacterId;
    const saved = this.store.save(owner, nextProject);
    return { project: saved, uploaded };
  }

  async setAvatarFromCharacter(owner: string, id: string, rawCharId: unknown) {
    const project = this.store.get(owner, id);
    const charId = cleanStr(rawCharId, 64);
    if (!charId) {
      throw new BadRequestException('请选择一个带有定妆照的角色');
    }
    const uploaded = await this.engine.setExplainerAvatarFromCharacter(owner, id, charId);
    const saved = this.store.save(owner, {
      ...project,
      avatarImageAsset: uploaded.asset,
      avatarCharacterId: uploaded.characterId,
    });
    return { project: saved, uploaded };
  }

  async deleteAvatarPortrait(owner: string, id: string) {
    const project = this.store.get(owner, id);
    await this.engine.deleteExplainerAvatarPortrait(owner, id);
    const nextProject = { ...project };
    delete nextProject.avatarImageAsset;
    delete nextProject.avatarCharacterId;
    const saved = this.store.save(owner, nextProject);
    return { project: saved };
  }

  async uploadAvatarBaseVideo(
    owner: string,
    id: string,
    body: Buffer,
    mime: string,
    saveDefault = false,
  ) {
    const project = this.store.get(owner, id);
    const uploaded = await this.engine.uploadExplainerAvatarBaseVideo(owner, id, body, mime, saveDefault);
    const nextProject: ExplainerProject = {
      ...project,
      avatarBaseVideoAsset: uploaded.asset,
      avatarBaseVideoDurationSec: uploaded.durationSec,
      ...(uploaded.portraitAsset && !project.avatarImageAsset ? { avatarImageAsset: uploaded.portraitAsset } : {}),
    };
    const saved = this.store.save(owner, nextProject);
    return { project: saved, uploaded };
  }

  async deleteAvatarBaseVideo(owner: string, id: string) {
    const project = this.store.get(owner, id);
    await this.engine.deleteExplainerAvatarBaseVideo(owner, id);
    const nextProject = { ...project };
    delete nextProject.avatarBaseVideoAsset;
    delete nextProject.avatarBaseVideoDurationSec;
    const saved = this.store.save(owner, nextProject);
    return { project: saved };
  }

  async saveDefaultAvatar(owner: string, id: string) {
    this.store.get(owner, id);
    return this.engine.saveExplainerDefaultAvatar(owner, id);
  }

  async applyDefaultAvatar(owner: string, id: string) {
    const project = this.store.get(owner, id);
    const applied = await this.engine.applyExplainerDefaultAvatar(owner, id);
    const nextProject: ExplainerProject = { ...project };
    if (applied.portraitAsset) {
      nextProject.avatarImageAsset = applied.portraitAsset;
      delete nextProject.avatarCharacterId;
    } else {
      delete nextProject.avatarImageAsset;
      delete nextProject.avatarCharacterId;
    }
    if (applied.baseVideoAsset) {
      nextProject.avatarBaseVideoAsset = applied.baseVideoAsset;
      if (applied.baseVideoDurationSec !== null && applied.baseVideoDurationSec !== undefined) {
        nextProject.avatarBaseVideoDurationSec = applied.baseVideoDurationSec;
      }
    } else {
      delete nextProject.avatarBaseVideoAsset;
      delete nextProject.avatarBaseVideoDurationSec;
    }
    const saved = this.store.save(owner, nextProject);
    return { project: saved, applied };
  }

  private async readProjectAssetBuffer(owner: string, id: string, asset: string, notFoundMsg: string): Promise<Buffer> {
    try {
      const response = await this.engine.explainerMedia(owner, id, asset, AbortSignal.timeout(30_000));
      return Buffer.from(await response.arrayBuffer());
    } catch (err) {
      if (err instanceof NotFoundException) {
        throw new BadRequestException(notFoundMsg);
      }
      throw err;
    }
  }

  async generateAvatar(owner: string, id: string, body: unknown): Promise<GenerateAvatarResult> {
    let project = this.store.get(owner, id);
    if (project.flowStudio) {
      throw new BadRequestException('Flow 数字人模式已禁用自动数字人覆盖，请在 Flow 工作区导入短镜头视频');
    }
    const f = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    if (f.expectedUpdatedAt !== undefined && f.expectedUpdatedAt !== project.updatedAt) {
      throw new ConflictException('项目已更新，分身未生成，请刷新后重试');
    }
    const model = normalizeAvatarModel(f.model === undefined ? project.avatarModel ?? 'local_musetalk' : f.model);
    if (!model) throw new BadRequestException('不支持的数字分身模型，请重新选择');
    const useLocal = isLocalAvatarModel(model);
    const useLocalLatentSync = model === 'local_latentsync';
    if (!useLocal && f.localAvatarOptions !== undefined) {
      throw new BadRequestException('本机分身参数仅适用于 MuseTalk 或本地 LatentSync');
    }
    const localAvatarOptions = useLocal ? projectAvatarOptions(project, model, f.localAvatarOptions) : undefined;
    const renderOptions = useLocalLatentSync && localAvatarOptions
      ? { ...localAvatarOptions, enhance: false }
      : localAvatarOptions;

    const useColab = model === 'colab_latentsync';
    const latentSyncSpec = useLocalLatentSync ? LOCAL_LATENTSYNC_MODEL_SPEC : useColab ? COLAB_AVATAR_MODEL_SPEC : undefined;
    const useFal = !useLocal && !useColab;
    if (useFal && !this.avatarVideo) {
      throw new ServiceUnavailableException('当前服务未启用云端数字分身生成模块');
    }
    if (latentSyncSpec && !project.avatarBaseVideoAsset) {
      throw new BadRequestException('LatentSync 1.6 需要动态底片，请先录制或上传视频');
    }
    if (useLocalLatentSync) {
      const status = (await this.engine.getExplainerLocalAvatarStatus(owner)).latentsync ?? MISSING_LOCAL_LATENTSYNC;
      if (status.available !== true || status.cached !== true) {
        throw new ServiceUnavailableException(status.reason || '本地 LatentSync 尚未就绪，请检查运行环境与本地模型权重');
      }
    } else if (useLocal) {
      if (!project.avatarBaseVideoAsset && !project.avatarImageAsset) {
        throw new BadRequestException('请先在「数字分身出镜栏」录制动态底片或上传人像照');
      }
    } else if (useColab) {
      if (!this.colabAvatar) throw new ServiceUnavailableException('当前服务未启用 Colab');
      if (f.model !== model || f.colabConfirmed !== true) {
        throw new BadRequestException('请明确选择 LatentSync 并确认上传底片与配音、使用 Colab 计算单元');
      }
    } else if (!project.avatarImageAsset) {
      throw new BadRequestException('云端数字人需要静态人像照，请先上传人像照、拍照或从角色库套用形象');
    }

    const scope: ExplainerAvatarScope =
      f.scope === 'all_on_camera' ? 'all_on_camera' : 'key_presenter';
    const overwrite = Boolean(f.overwrite);
    const prompt = cleanStr(f.prompt, 500) || project.avatarPrompt || '';
    const segIdsFilter = Array.isArray(f.segIds)
      ? f.segIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
      : null;

    let source: Buffer | undefined;
    const byIdIndex = new Map(project.segments.map((s, idx) => [s.id, idx]));
    const targetIds =
      segIdsFilter && segIdsFilter.length
        ? segIdsFilter
        : project.segments
            .filter((seg) => {
              if (seg.visualType === 'chapter_bumper') return false;
              if (scope === 'key_presenter') {
                return (
                  seg.visualType === 'talking_full' ||
                  seg.visualType === 'talking_head' ||
                  seg.visualType === 'split_agenda' ||
                  seg.id === 'hook' ||
                  seg.id === 'cta'
                );
              }
              return true;
            })
            .map((seg) => seg.id);

    const results: GenerateAvatarItemResult[] = [];
    const updatedSegments = project.segments.map((s) => ({ ...s }));
    let anySuccess = false;
    const checkProjectVersion = () => {
      if (this.store.get(owner, id).updatedAt !== project.updatedAt) {
        throw new BadRequestException('推理期间项目已更新，已保留最新内容，请刷新后重新生成');
      }
    };
    const batch = parseExternalJobBatch(f, targetIds.length);
    let jobId = batch.jobId;
    if (!jobId && targetIds.length > 0) {
      const created = await this.engine.startExternalJob?.({
        kind: 'explainer-avatar',
        title: `${project.title} · 数字分身（${model}）`,
        argv: ['explainer-avatar', id, model],
        project: `explainer:${owner}:${id}:avatar`,
        queue: useLocal ? 'local' : 'remote',
        total: batch.total,
        lines: [`${jobTimestamp()} 口播：开始生成数字分身（共 ${batch.total} 段 · 模型 ${model}）`],
      });
      jobId = created?.id;
    }

    let stepOffset = 0;
    const reportAvatarStep = async (segLabel: string, item: GenerateAvatarItemResult) => {
      const curr = Math.min(batch.total, batch.baseIndex + stepOffset + 1);
      stepOffset += 1;
      if (!jobId) return;
      const line =
        item.status === 'ok'
          ? `${jobTimestamp()} 口播：[${curr}/${batch.total}] ${segLabel} 数字分身完成（${model} · ${item.durationSec ?? 0}s）`
          : item.status === 'skipped'
            ? `${jobTimestamp()} 口播：[${curr}/${batch.total}] ${segLabel} 跳过（${item.message || ''}）`
            : `${jobTimestamp()} 口播：[${curr}/${batch.total}] ${segLabel} 失败：${item.message || '未知错误'}`;
      await this.engine.updateExternalJob?.(jobId, {
        stage: '数字分身',
        progress: [curr, batch.total],
        lines: [line],
      });
    };

    for (const segId of targetIds) {
      const idx = byIdIndex.get(segId);
      if (idx === undefined) {
        const item: GenerateAvatarItemResult = { segId, status: 'failed', message: '找不到该口播段落' };
        results.push(item);
        await reportAvatarStep(segId, item);
        continue;
      }
      const seg = updatedSegments[idx];
      if (!seg.recordingAsset) {
        const item: GenerateAvatarItemResult = { segId, status: 'failed', message: '该段尚未配音，请先合成声音' };
        results.push(item);
        await reportAvatarStep(seg.label, item);
        continue;
      }
      if (seg.recordingHasVideo && !overwrite) {
        const item: GenerateAvatarItemResult = { segId, status: 'skipped', message: '已有出镜视频' };
        results.push(item);
        await reportAvatarStep(seg.label, item);
        continue;
      }

      let savedVid: { asset: string; hasVideo: boolean; durationSec: number; sourceAudioDurationSec?: number };
      try {
        // 切换模型仍使用原 WAV，不能按上一版本加速、缩短停顿后的时长校验和估价。
        const sourceDuration = seg.sourceAudioDurationSec ?? seg.recordingDurationSec;
        if (latentSyncSpec && (sourceDuration ?? 0) > latentSyncSpec.maxDurationSec) {
          throw new BadRequestException(`LatentSync 单段配音最长 ${latentSyncSpec.maxDurationSec} 秒，请拆分段落`);
        }
        const audioWav = await this.readProjectAssetBuffer(
          owner,
          id,
          `seg_${seg.id}_rec.wav`,
          `第「${seg.label}」段缺少原始音频 .wav（可能被真人录像覆盖），请先勾选「重新合成已配音段落」重建音频`,
        );
        if (renderOptions) {
          checkProjectVersion();
          savedVid = useLocalLatentSync
            ? await this.engine.generateExplainerSegmentLocalLatentSync(owner, id, seg.id, renderOptions)
            : await this.engine.generateExplainerSegmentLocalAvatar(owner, id, seg.id, renderOptions);
          if (!savedVid.hasVideo || !savedVid.asset || !Number.isFinite(savedVid.durationSec) || savedVid.durationSec <= 0) {
            throw new BadGatewayException('本机分身未返回有效视频');
          }
        } else {
          source ??= await this.readProjectAssetBuffer(
            owner,
            id,
            useColab ? project.avatarBaseVideoAsset! : project.avatarImageAsset!,
            useColab ? '找不到动态底片文件，请重新录制或上传' : '找不到分身人像照文件，请重新上传或套用角色',
          );
          let video: Buffer;
          if (useColab) {
            video = await this.colabAvatar!.generate(owner, source, audioWav);
          } else {
            const generated = await this.avatarVideo!.generate(owner, {
              portraitPng: source,
              audioWav,
              durationSec: sourceDuration ?? 5,
              model,
              prompt: project.presentationStyle === 'guided'
                ? [prompt, guidedAvatarPrompt(seg)].filter(Boolean).join('。') : prompt,
              projectId: id,
              segId: seg.id,
            });
            video = generated.video;
          }
          checkProjectVersion();
          savedVid = await this.engine.uploadExplainerSegmentAvatarVideo(
            owner, id, seg.id, video, 'video/mp4', useFal && project.presentationStyle === 'guided',
          );
        }
        checkProjectVersion();
      } catch (err) {
        const item: GenerateAvatarItemResult = { segId, status: 'failed', message: safeVoiceErrorMessage(err) };
        results.push(item);
        await reportAvatarStep(seg.label, item);
        continue;
      }

      const promoteToFull =
        (seg.id === 'hook' || seg.id === 'cta') && seg.visualType === 'concept_visual' && !seg.brollAsset;
      const effectiveVisualType = promoteToFull ? 'talking_full' : seg.visualType;
      const needsPip =
        effectiveVisualType === 'knowledge_graph' ||
        effectiveVisualType === 'screen_walkthrough' ||
        effectiveVisualType === 'concept_visual' ||
        effectiveVisualType === 'screen_demo' ||
        effectiveVisualType === 'info_card';
      const nextSeg: ExplainerSegment = {
        ...seg,
        visualType: effectiveVisualType,
        recordingAsset: savedVid.asset,
        recordingHasVideo: true,
        recordingDurationSec: savedVid.durationSec,
        avatarModel: model,
        avatarGeneratedAt: new Date().toISOString(),
        ...(needsPip && { pipCamera: true }),
      };
      delete nextSeg.subtitles;
      if (renderOptions) {
        nextSeg.localAvatarOptions = renderOptions;
        const duration = savedVid.sourceAudioDurationSec;
        if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0) {
          nextSeg.sourceAudioDurationSec = duration;
        }
      } else {
        delete nextSeg.localAvatarOptions;
        delete nextSeg.sourceAudioDurationSec;
      }
      updatedSegments[idx] = nextSeg;
      anySuccess = true;
      project = this.store.save(owner, {
        ...project,
        avatarModel: model,
        ...(localAvatarOptions && { localAvatarOptions }),
        ...(useFal && prompt && { avatarPrompt: prompt }),
        previewAsset: undefined,
        segments: updatedSegments,
      });
      const item: GenerateAvatarItemResult = {
        segId: seg.id,
        status: 'ok',
        model,
        durationSec: savedVid.durationSec,
      };
      results.push(item);
      await reportAvatarStep(seg.label, item);
    }

    if (!anySuccess) {
      const latest = this.store.get(owner, id);
      const remember = !useColab && latest.updatedAt === project.updatedAt &&
        (f.model !== undefined || f.prompt !== undefined || f.localAvatarOptions !== undefined);
      project = remember
        ? this.store.save(owner, {
            ...latest,
            avatarModel: model,
            ...(localAvatarOptions && { localAvatarOptions }),
            ...(prompt && { avatarPrompt: prompt }),
          })
        : latest;
    }

    if (jobId && batch.finalizeJob) {
      const failedCount = results.filter((r) => r.status === 'failed').length;
      const okCount = results.filter((r) => r.status === 'ok').length;
      const hasFailed = batch.priorFailed || failedCount > 0;
      await this.engine.updateExternalJob?.(jobId, {
        status: hasFailed ? 'failed' : 'succeeded',
        lines: [`${jobTimestamp()} 口播：数字分身结束（本批成功 ${okCount} · 失败 ${failedCount}）`],
      });
    }

    return { project, results, ...(jobId && { jobId }) };
  }

  private mapSegmentForEngine(s: ExplainerSegment) {
    return {
      id: s.id,
      ...(s.subtitles?.length && !s.recordingOutdated && { subtitles: s.subtitles }),
      role: s.role,
      label: s.label,
      narration: s.narration,
      visualType: s.visualType,
      ...(s.recordingHasVideo && isLocalAvatarModel(s.avatarModel) && s.localAvatarOptions?.shortenPauses === true &&
        { localPausesShortened: true }),
      ...(s.chapterId && { chapterId: s.chapterId }),
      ...(s.pipCamera !== undefined && { pipCamera: s.pipCamera }),
      ...(s.callout && { callout: s.callout }),
      ...(s.calloutBox && { calloutBox: s.calloutBox }),
      ...(s.screenTask && { screenTask: s.screenTask }),
      ...(s.graphLayout && { graphLayout: s.graphLayout }),
      ...(s.graphNodes && { graphNodes: s.graphNodes }),
      ...(s.cardKind && { cardKind: s.cardKind }),
      ...(s.cardTitle && { cardTitle: s.cardTitle }),
      ...(s.cardMetric && { cardMetric: s.cardMetric }),
      ...(s.cardItems && { cardItems: s.cardItems }),
    };
  }

  getChatCutStatus(): Promise<ChatCutStatus> {
    if (!this.chatcut) {
      return Promise.resolve({
        state: 'not_installed',
        installed: false,
        launcherExists: false,
        message: '当前服务未启用 ChatCut Desktop MCP 客户端。',
      });
    }
    return this.chatcut.getStatus();
  }

  async uploadCoverSource(owner: string, id: string, body: Buffer, mime: string) {
    this.store.get(owner, id);
    await this.engine.uploadExplainerCoverSource(owner, id, body, mime);
    const project = this.store.save(owner, { ...this.store.get(owner, id), hasCoverSource: true });
    return { project };
  }

  private validateFlowStudioExport(project: ExplainerProject): void {
    if (
      project.productionMode === 'live' ||
      project.formatPreset !== 'tutorial_16_9' ||
      project.aspectRatio !== '16:9' ||
      project.presentationStyle !== 'guided'
    ) {
      throw new BadRequestException('Flow 数字人成片仅支持非真人演播室的 16:9 讲解模式项目');
    }
    if (!project.segments.length) {
      throw new BadRequestException('项目没有可导出的口播段落');
    }
    const issues: string[] = [];
    for (let i = 0; i < project.segments.length; i++) {
      const seg = project.segments[i];
      const segTag = `${seg.label || seg.id}（${seg.id}）`;
      const voiceCheck = hasReadyClonedVoiceForFlow(seg);
      if (!voiceCheck.ok) {
        issues.push(`${segTag}：${voiceCheck.reason}`);
        continue;
      }
      // 重配可能缩减镜头数或切到全屏演示。保留历史素材，只验证当前成片实际使用的镜头。
      if (isFlowSegmentDemoExempt(seg)) continue;

      const planned = planSegmentFlowShots(seg, i);
      const expectedFp = flowVoiceFingerprint(seg);
      const byShotId = new Map((seg.flowClips ?? []).map((c) => [c.shotId, c]));

      for (const shot of planned) {
        const clip = byShotId.get(shot.shotId);
        if (!clip) {
          issues.push(`${segTag} 缺少镜头 ${shot.shotId}`);
          continue;
        }
        if (clip.outdated) {
          issues.push(`${segTag} 镜头 ${shot.shotId} 已过期`);
          continue;
        }
        const expectedAsset = flowShotAssetName(seg.id, shot.shotId);
        if (clip.asset !== expectedAsset) {
          issues.push(`${segTag} 镜头 ${shot.shotId} 素材文件名无效`);
        } else if (clip.voiceFingerprint !== expectedFp || clip.beatStart !== shot.beatStart || clip.beatEnd !== shot.beatEnd) {
          issues.push(`${segTag} 镜头 ${shot.shotId} 与当前配音不匹配（已过期）`);
        }
      }
    }
    if (issues.length) {
      throw new BadRequestException(`Flow 数字人成片条件未满足：${issues.join('；')}`);
    }
    if (project.longForm) assertLongFormTimings(project);
  }

  /** 预览和成包使用同一份已保存的脚本、样式及素材引用。 */
  private packPayload(project: ExplainerProject) {
    return {
      title: project.title,
      topic: project.topic,
      coverTitle: project.coverTitle,
      coverSubtitle: project.coverSubtitle,
      ...(project.coverDesign && { coverDesign: project.coverDesign }),
      ...(project.personalTake && { personalTake: project.personalTake }),
      ...(project.sourceUrls && { sourceUrls: project.sourceUrls }),
      trimSilence: project.presentationStyle === 'guided' ? false : project.trimSilence,
      ...(project.presentationStyle && { presentationStyle: project.presentationStyle }),
      ...(project.flowStudio && { flowStudio: true }),
      ...(usesNativeVoice(project) && { flowNativeVoice: true }),
      ...(project.longForm && { longForm: true }),
      ...(project.delivery && { preserveMix: true }),
      ...(project.formatPreset && { formatPreset: project.formatPreset }),
      ...(project.aspectRatio && { aspectRatio: project.aspectRatio }),
      ...(project.themeAccent && { themeAccent: project.themeAccent }),
      ...(project.chapters && { chapters: project.chapters }),
      segments: project.segments.map((s, index) => ({
        ...this.mapSegmentForEngine(s),
        ...(project.presentationStyle === 'guided' && {
          recordingAsset: s.recordingAsset ?? null,
          brollAsset: s.brollAsset ?? null,
          ...(s.speechCues?.length && { speechCues: s.speechCues }),
        }),
        ...(project.flowStudio && {
          flowLayout: s.flowLayout ?? 'auto',
          flowClips: isFlowSegmentDemoExempt(s) ? [] : buildVerifiedFlowExportClips(s, index),
        }),
      })),
    };
  }

  async generateCovers(owner: string, id: string) {
    const project = this.store.get(owner, id);
    const result = await this.engine.generateExplainerCovers(owner, id, this.packPayload(project));
    this.assertUnchanged(owner, project);
    return result;
  }

  async exportPack(owner: string, id: string): Promise<{ project: ExplainerProject; pack: ExplainerPackSummary }> {
    const project = this.store.get(owner, id);
    if (project.flowStudio) {
      this.validateFlowStudioExport(project);
    } else if (project.presentationStyle === 'guided' && project.segments.some(s => s.recordingOutdated)) {
      throw new BadRequestException('台词或节奏已变化，请先重配对应段落，实录请核对后重新上传');
    }
    const source = this.publishes?.list(owner).find(p => p.source.kind === 'explainer' &&
      p.source.projectId === id && p.explainer?.covers);
    const selected = source?.explainer;
    const payload = {
      ...this.packPayload(project),
      ...(source && selected?.covers && {
        coverTitle: selected.cover.coverTitle, coverSubtitle: selected.cover.coverSubtitle,
        publishCover: {
          packId: source.id, version: selected.covers.version, template: selected.cover.coverDesign.template,
        },
      }),
    };
    const job = await this.engine.startExternalJob?.({
      kind: 'explainer-export',
      title: `${project.title} · 导出素材包与预览`,
      argv: ['explainer-export', id],
      project: `explainer:${owner}:${id}:export`,
      queue: 'local',
      lines: [`${jobTimestamp()} 导出：开始打包素材与预览`],
    });
    let pack: ExplainerPackSummary;
    try {
      pack = await this.engine.exportExplainerPack(owner, id, payload);
      if (project.flowStudio && pack.previewAsset !== FLOW_STUDIO_PREVIEW_ASSET) {
        throw new BadGatewayException('未收到 Flow 成片，请检查引擎版本与镜头素材后重新导出');
      }
      if (usesNativeVoice(project) && (pack.clips?.length !== project.segments.length ||
          pack.clips.some((clip, i) => clip.segId !== project.segments[i].id || !clip.flowTimeline?.length ||
            clip.audioSource !== (clip.flowTimeline.some(step => step.mode !== 'demo') ? 'flow' : 'recording')))) {
        throw new BadGatewayException('未确认出镜段保留 Flow 原声或纯演示段采用本地配音，请检查引擎版本后重新导出');
      }
      if (project.longForm) {
        const timeline = renderedFlowTimeline(pack.clips);
        if (!pack.longForm || pack.presenterDurationSec === undefined || timeline?.[0]?.mode !== 'presenter' ||
            timeline.at(-1)?.mode !== 'presenter' || pack.clips.length !== project.segments.length ||
            pack.clips.some((clip, i) => clip.segId !== project.segments[i].id)) {
          throw new BadGatewayException('未收到本人全屏开场、收尾和动态出镜时长的验收结果，请检查引擎版本和首尾版式');
        }
        assertLongFormDuration(pack.totalDurationSec, pack.presenterDurationSec);
        const visible = timeline.reduce((sum, clip) => sum +
          (['presenter', 'split', 'pip'].includes(clip.mode) ? clip.endSec - clip.startSec : 0), 0);
        // 引擎的文件时长保留两位小数，动态时长保留三位。逐帧版式表仍保留完整精度。
        if (Math.abs(pack.totalDurationSec - timeline.at(-1)!.endSec) > .0051 ||
            pack.presenterDurationSec > visible + .00051) {
          throw new BadGatewayException('成片时长或动态出镜时长与实际版式时间轴不符');
        }
      }
    } catch (err) {
      if (job?.id) {
        const msg = err instanceof HttpException ? err.message : '导出失败';
        await this.engine.updateExternalJob?.(job.id, {
          stage: '打包导出',
          status: 'failed',
          lines: [`${jobTimestamp()} 导出：打包失败（${msg}）`],
        });
      }
      throw err;
    }
    const validPreviewAsset =
      (project.flowStudio && pack.previewAsset === FLOW_STUDIO_PREVIEW_ASSET) ||
      pack.previewAsset === 'guided_preview.mp4'
        ? pack.previewAsset
        : undefined;
    if (job?.id) {
      const previewStatus =
        validPreviewAsset === FLOW_STUDIO_PREVIEW_ASSET
          ? '含 Flow 成片'
          : validPreviewAsset === 'guided_preview.mp4'
            ? '含预览成片'
            : '仅素材包';
      await this.engine.updateExternalJob?.(job.id, {
        stage: '打包导出',
        status: 'succeeded',
        lines: [`${jobTimestamp()} 导出：打包完成（已录制 ${pack.recordedCount}/${pack.segmentCount} 段 · ${previewStatus}）`],
      });
    }
    this.assertUnchanged(owner, project);
    const saved = this.store.save(owner, {
      ...project,
      previewAsset: validPreviewAsset,
      ...(project.longForm && { presenterDurationSec: pack.presenterDurationSec }),
      flowTimeline: project.flowStudio ? renderedFlowTimeline(pack.clips) : undefined,
      lastPackExportedAt: new Date().toISOString(),
    });
    return { project: saved, pack };
  }

  async sendToChatCut(
    owner: string,
    id: string,
  ): Promise<{ project: ExplainerProject; pack: ExplainerPackSummary; chatcut: ChatCutSendResult }> {
    const { project, pack } = await this.exportPack(owner, id);
    const recordedClips = pack.clips.filter((c) => c.kind !== 'none' && Boolean(c.absPath));
    if (!recordedClips.length) {
      throw new BadRequestException('请先至少录制 1 段口播视频或音频，再发送到 ChatCut');
    }
    if (!this.chatcut) {
      throw new ServiceUnavailableException('未启用 ChatCut Desktop MCP 客户端，请先使用素材包 ZIP 导出');
    }
    const status = await this.chatcut.getStatus();
    if (status.state !== 'ready') {
      throw new ServiceUnavailableException(status.message);
    }
    // 竖屏时间线会自动在 V2 铺演示素材。导入的全屏表演片保留原始 B-roll 文件但不遮住人物。
    const fullScreen = new Set(project.segments.filter(s => s.fullScreenRecording && s.recordingHasVideo &&
      s.visualType === 'talking_head').map(s => s.id));
    const result = await this.chatcut.createAndPopulateProject({
      title: project.title,
      topic: project.topic,
      pack: fullScreen.size ? {
        ...pack, clips: pack.clips.map(c => fullScreen.has(c.segId) ? { ...c, broll: null } : c),
      } : pack,
    });
    if (!result.placedClips) {
      throw new BadGatewayException('ChatCut 已创建工程，但未能确认素材写入时间线。请检查工程，口播工坊已保留本地素材包。');
    }
    const saved = this.store.save(owner, {
      ...this.store.get(owner, id),
      chatcutProjectId: result.chatcutProjectId,
      chatcutSyncedAt: new Date().toISOString(),
    });
    return { project: saved, pack, chatcut: result };
  }

  async openInChatCut(owner: string, id: string): Promise<{ opened: boolean; projectId: string }> {
    const project = this.store.get(owner, id);
    if (!project.chatcutProjectId) {
      throw new BadRequestException('当前口播项目尚未同步到 ChatCut Desktop，请先点击“一键发送到 ChatCut”');
    }
    if (!this.chatcut) {
      throw new ServiceUnavailableException('未启用 ChatCut Desktop MCP 客户端');
    }
    return this.chatcut.openProject(project.chatcutProjectId);
  }

  async openMedia(owner: string, id: string, asset: string, signal: AbortSignal, range?: string) {
    const project = this.store.get(owner, id);
    if (asset.startsWith('live_') && !ownsLiveAsset(project, asset)) {
      throw new NotFoundException('真人录制文件不存在或已更新');
    }
    if (asset === 'guided_preview.mp4' && project.previewAsset !== asset) {
      throw new NotFoundException('讲解预览尚未生成或已失效，请重新导出');
    }
    if (asset === FLOW_STUDIO_PREVIEW_ASSET && project.previewAsset !== asset) {
      throw new NotFoundException('Flow 成片尚未生成或已失效，请重新合成');
    }
    if (FLOW_SHOT_ASSET_RE.test(asset) && !ownsFlowShotAsset(project, asset)) {
      throw new NotFoundException('Flow 短镜头视频不存在或已删除');
    }
    return this.engine.explainerMedia(owner, id, asset, signal, range);
  }
}
