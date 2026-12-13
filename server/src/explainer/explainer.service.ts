import {
  BadGatewayException,
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { StudioEngineAdapter, type EnginePreviewJob } from '../agent/studio-engine.adapter';
import { BudgetExceededException } from '../cost/cost.types';
import { extractJsonObject } from '../intelligence/ai-research';
import { LlmService, UpstreamError } from '../llm/llm.service';
import type { ChatMessage } from '../storyboard/storyboard.prompt';
import {
  AvatarVideoService,
  DEFAULT_LOCAL_AVATAR_STATUS,
  isLocalAvatarModel,
  listAvatarModels,
  normalizeAvatarModel,
} from './avatar-video.service';
import { ChatCutMcpClient } from './chatcut-mcp.client';
import { ExplainerStore } from './explainer.store';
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
  ExplainerPackaging,
  ExplainerProject,
  ExplainerSegment,
  ExplainerSegmentRole,
  ExplainerSourceRef,
  ExplainerThemeAccent,
  ExplainerVisualType,
  GenerateAvatarItemResult,
  GenerateAvatarResult,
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
  hook: '3 秒钩子',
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
    const msg = (err as { message: string }).message.trim();
    if (msg && msg.length <= 120) return msg;
  }
  return '配音合成失败，请检查配置或重试';
}

function defaultSegments(topic: string, context: string, mode: ExplainerMode): ExplainerSegment[] {
  const shortTopic = topic.slice(0, 26) || '这个 AI 新工具';
  const talkOrCard = (role: ExplainerSegmentRole): ExplainerVisualType => {
    if (mode === 'talking_head' && (role === 'hook' || role === 'cta')) return 'talking_head';
    return 'info_card';
  };
  const ctxHint = context ? context.replace(/\s+/g, ' ').slice(0, 48) : '海外近期讨论热度很高，值得实测验证。';
  return [
    {
      id: 'hook',
      role: 'hook',
      label: ROLE_LABELS.hook,
      narration: `最近都在刷「${shortTopic}」，我实测半小时，直接说真实结论。`,
      visualType: talkOrCard('hook'),
      callout: '热点实测',
      cardKind: 'metric',
      cardTitle: shortTopic,
      cardMetric: '实测拆解',
      cardItems: [ctxHint, '30 分钟上手验证真实效果'],
    },
    {
      id: 'value',
      role: 'value',
      label: ROLE_LABELS.value,
      narration: '简单说，它不是让你看热闹的玩具，而是把原本要折腾半天的步骤压缩成几分钟。',
      visualType: 'info_card',
      callout: '解决什么痛点',
      cardKind: 'compare',
      cardTitle: '以前 vs 现在',
      cardItems: ['以前需要多工具来回倒腾，上手门槛高', '现在输入目标直接出结构化结果，省时省力'],
    },
    {
      id: 'demo',
      role: 'demo',
      label: ROLE_LABELS.demo,
      narration: '核心玩法就三步：先定清楚目标场景，再喂入真实素材，最后做关键节点校验。',
      visualType: 'info_card',
      pipCamera: mode === 'talking_head',
      callout: '三步上手玩法',
      cardKind: 'bullets',
      cardTitle: '核心玩法拆解',
      cardItems: ['第一步：明确应用场景与输入边界', '第二步：套用现成工作流跑出初版', '第三步：人工核对关键细节直接交付'],
    },
    {
      id: 'pitfall',
      role: 'pitfall',
      label: ROLE_LABELS.pitfall,
      narration: '不过丑话说在前面：复杂长链路和强定制需求，目前依然需要人工介入兜底。',
      visualType: 'info_card',
      callout: '局限与避坑',
      cardKind: 'pitfalls',
      cardTitle: '实测边界清单',
      cardItems: ['适合标准化提效与原型验证', '不建议完全脱离人工核验直接商用'],
    },
    {
      id: 'cta',
      role: 'cta',
      label: ROLE_LABELS.cta,
      narration: '想拿现成资料和实测清单的，点个收藏，评论区告诉我你还想测哪个项目。',
      visualType: talkOrCard('cta'),
      callout: '关注持续实测',
      cardKind: 'bullets',
      cardTitle: '下期见',
      cardItems: ['每周实测 2~3 个 AI 前沿项目', '讲清玩法、用途与真实踩坑'],
    },
  ];
}

function defaultTutorialChapters(topic: string): ExplainerChapter[] {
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
  const shortTopic = topic.slice(0, 24) || '这个 AI 工具';
  const ctxHint = context ? context.replace(/\s+/g, ' ').slice(0, 44) : '实测能把原本重复繁琐的流程一次跑通';
  const fullTalkOrVisual = mode === 'talking_head' ? 'talking_full' : 'concept_visual';
  return [
    {
      id: 'hook',
      role: 'hook',
      chapterId: 'ch1',
      label: '开篇钩子',
      narration: `最近很多人问我「${shortTopic}」到底怎么用进真实项目里，今天我用 3 分钟带你从原理到实操一次跑通。`,
      visualType: fullTalkOrVisual,
      callout: '全程实测拆解',
      cardKind: 'metric',
      cardTitle: shortTopic,
      cardMetric: '3 分钟跑通',
      cardItems: [ctxHint, '不讲空话，直接看配置和结果'],
    },
    {
      id: 'agenda',
      role: 'value',
      chapterId: 'ch1',
      label: '今日收获',
      narration: '这一期你会拿到三样东西：第一，看懂它到底省了哪几步；第二，照着抄就能跑通的实操步骤；第三，我实测踩过的两个坑。',
      visualType: 'split_agenda',
      callout: '本期大纲',
      cardKind: 'bullets',
      cardTitle: '看完这期你将掌握',
      cardItems: ['搞懂核心工作原理与适用边界', '两步完成关键配置与演示验证', '避开上线最容易翻车的 2 个坑'],
    },
    {
      id: 'graph_intro',
      role: 'value',
      chapterId: 'ch1',
      label: '原理对比图谱',
      narration: '先用一张图看明白差异：以前我们要在好几个工具之间来回粘贴、反复对齐；现在一条结构化工作流直接串起输入、处理和交付。',
      visualType: 'knowledge_graph',
      graphLayout: 'compare',
      graphNodes: [
        { title: '传统手工流程', subtitle: '多工具割裂切换', badges: ['耗时高', '易出错'], group: '以前' },
        { title: `${shortTopic}`, subtitle: '单链路结构化编排', badges: ['可复用', '省时 80%'], group: '现在' },
      ],
      callout: '原理对比',
      cardKind: 'compare',
      cardTitle: '旧流程 vs 新工作流',
      cardItems: ['以前：人工拼接易出错', '现在：结构化流转一次交付'],
    },
    {
      id: 'bumper_1',
      role: 'demo',
      chapterId: 'ch2',
      label: '步骤 1 导视',
      narration: '话不多说，我们直接进入第一步：先把基础环境和关键配置对齐。',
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
      narration: '看屏幕左上角这一块，先把输入源和预设模板选好，再确认关键参数不要用默认空值，点运行就会开始生成初版。',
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
      narration: '配置跑通之后，第二步最关键：看输出怎么校验，以及怎么快速微调到位。',
      visualType: 'chapter_bumper',
      cardKind: 'metric',
      cardTitle: '结果校验与局部微调',
      cardMetric: '步骤 2',
      cardItems: ['验收输出结构并按需精修'],
    },
    {
      id: 'walkthrough_2',
      role: 'demo',
      chapterId: 'ch2',
      label: '实操演示 2',
      narration: '注意看右侧结果预览区，输出已经按章节自动排好了，如果某一段节奏偏慢，直接点对应卡片改完再局部重跑就行，不用整条重来。',
      visualType: 'screen_walkthrough',
      pipCamera: mode === 'talking_head',
      screenTask: '录制查看输出结果预览、定位局部片段微调并导出成片的画面（静音录屏 10-15 秒）',
      callout: '结果验收与局部重跑',
      calloutBox: { x: 0.28, y: 0.28, w: 0.54, h: 0.42, label: '输出预览区' },
      cardKind: 'bullets',
      cardTitle: '步骤 2 验收要点',
      cardItems: ['逐段检查输出质量', '支持单段局部调整与重跑'],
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
      narration: '整套流程的参数清单和模板我都整理好了，需要自取的点个收藏，评论区告诉我你还想看哪一类工作流拆解，我们下期见。',
      visualType: fullTalkOrVisual,
      callout: '资料自取 · 下期见',
      cardKind: 'bullets',
      cardTitle: '完整清单已整理',
      cardItems: ['点收藏防走丢', '评论区留言想看的实测主题'],
    },
  ];
}

function normalizePackaging(raw: unknown, current?: ExplainerPackaging): ExplainerPackaging {
  const base: ExplainerPackaging = current ?? {
    hardSubtitles: true,
    subtitleStyle: 'highlight',
    bgmPreset: 'tech',
  };
  if (!raw || typeof raw !== 'object') return base;
  const r = raw as Record<string, unknown>;
  return {
    hardSubtitles: r.hardSubtitles !== undefined ? Boolean(r.hardSubtitles) : base.hardSubtitles,
    subtitleStyle: r.subtitleStyle === 'plain' || r.subtitleStyle === 'highlight' ? r.subtitleStyle : base.subtitleStyle,
    bgmPreset:
      r.bgmPreset === 'none' || r.bgmPreset === 'tech' || r.bgmPreset === 'warm' || r.bgmPreset === 'tense'
        ? r.bgmPreset
        : base.bgmPreset,
  };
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

function normalizeSegments(raw: unknown, fallback: ExplainerSegment[]): ExplainerSegment[] {
  if (!Array.isArray(raw) || !raw.length) return fallback;
  const out: ExplainerSegment[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length && i < 20; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const rawId = cleanStr(r.id, 32);
    const id = /^[a-zA-Z0-9_-]{1,32}$/.test(rawId) && !seen.has(rawId) ? rawId : `seg_${i + 1}`;
    seen.add(id);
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
    const voiceProvider = r.voiceProvider === 'local' || r.voiceProvider === 'volcengine' ? r.voiceProvider : undefined;
    const avatarModel = normalizeAvatarModel(r.avatarModel);
    const avatarGeneratedAt = cleanStr(r.avatarGeneratedAt, 48);

    out.push({
      id,
      role,
      label: cleanStr(r.label, 30) || ROLE_LABELS[role],
      narration: cleanStr(r.narration, 400) || '请填写本段口播台词。',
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
      ...(cleanStr(r.recordingAsset, 80) && { recordingAsset: cleanStr(r.recordingAsset, 80) }),
      ...(r.recordingHasVideo !== undefined && { recordingHasVideo: Boolean(r.recordingHasVideo) }),
      ...(typeof r.recordingDurationSec === 'number' && { recordingDurationSec: r.recordingDurationSec }),
      ...(voiceProvider && { voiceProvider }),
      ...(avatarModel && { avatarModel }),
      ...(avatarGeneratedAt && { avatarGeneratedAt }),
      ...(cleanStr(r.brollAsset, 80) && { brollAsset: cleanStr(r.brollAsset, 80) }),
      ...(r.brollKind === 'image' || r.brollKind === 'video' ? { brollKind: r.brollKind } : {}),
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
  ) {}

  list(owner: string): ExplainerProject[] {
    return this.store.list(owner);
  }

  async detail(owner: string, id: string): Promise<{ project: ExplainerProject; renderTask: EnginePreviewJob | null }> {
    let project = this.store.get(owner, id);
    let renderTask: EnginePreviewJob | null = null;
    if (project.composeJobId) {
      renderTask = await this.engine.previewStatus(project.composeJobId, AbortSignal.timeout(5_000)).catch(() => null);
      if (renderTask?.status === 'succeeded' && !project.finalReady) {
        project = this.store.save(owner, { ...project, finalReady: true });
      }
    }
    return { project, renderTask };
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
    const targetDuration: ExplainerDuration =
      parseDuration(f.targetDuration) ?? (formatPreset === 'tutorial_16_9' ? 180 : 60);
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

    const initialChapters =
      formatPreset === 'tutorial_16_9'
        ? normalizeChapters(f.chapters, defaultTutorialChapters(topic))
        : normalizeChapters(f.chapters);
    const initialSegments =
      formatPreset === 'tutorial_16_9'
        ? defaultTutorialSegments(topic, context, mode)
        : defaultSegments(topic, context, mode);

    const now = new Date().toISOString();
    const project: ExplainerProject = {
      id: randomUUID(),
      owner,
      title,
      topic,
      ...(context && { context }),
      ...(personalTake && { personalTake }),
      ...(sourceUrls.length && { sourceUrls }),
      mode,
      formatPreset,
      aspectRatio,
      targetDuration,
      themeAccent,
      ...(initialChapters && { chapters: initialChapters }),
      ...(cleanStr(f.voiceId, 64) && { voiceId: cleanStr(f.voiceId, 64) }),
      builtinVoice: cleanStr(f.builtinVoice, 40) || 'Vivian',
      trimSilence: f.trimSilence === undefined ? true : Boolean(f.trimSilence),
      coverTitle: cleanStr(f.coverTitle, 24) || title.slice(0, 14),
      coverSubtitle: cleanStr(f.coverSubtitle, 32) || (formatPreset === 'tutorial_16_9' ? '深度实操教程' : 'AI 前沿实测拆解'),
      packaging: normalizePackaging(f.packaging),
      segments: initialSegments,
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

    const nextMode: ExplainerMode =
      f.mode === 'talking_head' || f.mode === 'voice_clone' ? f.mode : current.mode;
    const nextFormat = parseFormatPreset(f.formatPreset) ?? current.formatPreset;
    const explicitRatio = parseAspectRatio(f.aspectRatio);
    const nextAspect: ExplainerAspectRatio | undefined =
      explicitRatio ??
      (f.formatPreset !== undefined && nextFormat
        ? nextFormat === 'tutorial_16_9'
          ? '16:9'
          : '9:16'
        : current.aspectRatio);
    const nextDur: ExplainerDuration = parseDuration(f.targetDuration) ?? current.targetDuration;
    const nextTheme = parseThemeAccent(f.themeAccent) ?? current.themeAccent;

    const updated: ExplainerProject = {
      ...current,
      ...(f.title !== undefined && { title: cleanStr(f.title, 80) || current.title }),
      ...(f.topic !== undefined && { topic: cleanStr(f.topic, 240) || current.topic }),
      ...(f.context !== undefined && { context: cleanStr(f.context, 1200) }),
      ...(f.personalTake !== undefined && { personalTake: cleanStr(f.personalTake, 500) }),
      mode: nextMode,
      ...(nextFormat && { formatPreset: nextFormat }),
      ...(nextAspect && { aspectRatio: nextAspect }),
      targetDuration: nextDur,
      ...(nextTheme && { themeAccent: nextTheme }),
      ...(f.chapters !== undefined && { chapters: normalizeChapters(f.chapters, current.chapters) }),
      ...(f.voiceId !== undefined && { voiceId: cleanStr(f.voiceId, 64) || undefined }),
      ...(f.builtinVoice !== undefined && { builtinVoice: cleanStr(f.builtinVoice, 40) || 'Vivian' }),
      ...(normalizeAvatarModel(f.avatarModel) && { avatarModel: normalizeAvatarModel(f.avatarModel) }),
      ...(f.avatarPrompt !== undefined && { avatarPrompt: cleanStr(f.avatarPrompt, 500) || undefined }),
      ...(f.trimSilence !== undefined && { trimSilence: Boolean(f.trimSilence) }),
      ...(f.coverTitle !== undefined && { coverTitle: cleanStr(f.coverTitle, 24) }),
      ...(f.coverSubtitle !== undefined && { coverSubtitle: cleanStr(f.coverSubtitle, 32) }),
      ...(f.packaging !== undefined && { packaging: normalizePackaging(f.packaging, current.packaging) }),
      ...(f.segments !== undefined && { segments: normalizeSegments(f.segments, current.segments) }),
    };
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
  ): Promise<{ data: Record<string, unknown> | null; reason?: string }> {
    if (!this.llm) return { data: null, reason: '未配置文字模型' };
    let stream: AsyncGenerator<string> | null;
    try {
      stream = this.llm.streamText(
        messages,
        AbortSignal.timeout(150_000),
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
        if (raw.length > 36_000) break;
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
        reason = '文字模型响应超时（>150s）';
      }
      this.logger.warn(`口播脚本模型调用失败：${reason}`);
      return { data: null, reason };
    }
  }

  private async callJson(owner: string, projectId: string, messages: ChatMessage[]): Promise<Record<string, unknown> | null> {
    const res = await this.callJsonDetailed(owner, projectId, messages);
    return res.data;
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
    const formatPreset: ExplainerFormatPreset =
      options?.formatPreset ?? current.formatPreset ?? (current.aspectRatio === '16:9' ? 'tutorial_16_9' : 'short_9_16');
    const aspectRatio: ExplainerAspectRatio = formatPreset === 'tutorial_16_9' ? '16:9' : '9:16';
    const targetDuration = options?.targetDuration ?? current.targetDuration;
    const themeAccent = options?.themeAccent ?? current.themeAccent ?? 'lime';

    if (formatPreset === 'tutorial_16_9') {
      const totalWordHint = targetDuration >= 300 ? '800~1050 字' : '500~680 字';
      const messages: ChatMessage[] = [
        {
          role: 'system',
          content:
            '你是 B 站/YouTube 头部 AI 科普教程主理人（秋芝风深度教程）。请把用户输入改写为结构清晰的 3 章节 9 段 16:9 横屏深度教程脚本。' +
            '风格要求：1) 说人话，节奏紧凑有呼吸感，拒绝空洞套话；' +
            '2) 固定 3 个章节 chapters（id 分别为 ch1 / ch2 / ch3，badge 为 "步骤 1" / "步骤 2" / "步骤 3"）；' +
            '3) 固定 9 段 segments，顺序与 visualType 严格为：' +
            'hook(talking_full, ch1) -> agenda(split_agenda, ch1) -> graph_intro(knowledge_graph, ch1, graphLayout:"compare", 含 graphNodes) -> ' +
            'bumper_1(chapter_bumper, ch2, cardMetric:"步骤 1") -> walkthrough_1(screen_walkthrough, ch2, 含 screenTask 与 calloutBox) -> ' +
            'bumper_2(chapter_bumper, ch2, cardMetric:"步骤 2") -> walkthrough_2(screen_walkthrough, ch2, 含 screenTask 与 calloutBox) -> ' +
            'graph_pitfall(knowledge_graph, ch3, graphLayout:"tree", 含 graphNodes) -> cta(talking_full, ch3)；' +
            '4) screen_walkthrough 必须给出可拍的静音录屏指引 screenTask，以及归一化坐标 calloutBox:{x,y,w,h,label}（0~1 之间）；' +
            '5) 只输出合法 JSON：{"coverTitle":"封面主标题(<=12字)","coverSubtitle":"副标题(<=16字)","chapters":[{"id":"ch1","badge":"步骤 1","title":"章节名","items":["要点"]}],"segments":[{"id":"hook","role":"hook","chapterId":"ch1","label":"开篇钩子","visualType":"talking_full","narration":"...","callout":"...","cardKind":"metric","cardTitle":"...","cardMetric":"...","cardItems":["..."]}]}',
        },
        {
          role: 'user',
          content:
            `目标时长：${targetDuration} 秒（总口播约 ${totalWordHint}）\n` +
            `出镜模式：${mode === 'talking_head' ? '真人出镜+左下角圆形人像画中画+动态图谱/录屏' : '声音克隆配音+动态图谱/录屏'}\n` +
            `主题：${current.topic}\n` +
            (current.context ? `参考事实：\n${current.context}\n` : '') +
            (current.personalTake ? `作者实测观点（请融入实操或避坑段）：${current.personalTake}\n` : ''),
        },
      ];

      const { data: parsed, reason } = await this.callJsonDetailed(owner, id, messages);
      const fallbackChapters = defaultTutorialChapters(current.topic);
      const fallbackSegs = defaultTutorialSegments(current.topic, current.context || '', mode);

      if (!parsed || !Array.isArray(parsed.segments) || !parsed.segments.length) {
        if (current.scriptSource === 'ai') {
          throw new BadGatewayException(
            `AI 口播稿生成失败（${reason || '模型未返回有效段落'}），已保留原有 AI 口播稿，请重试或在「模型管理」切换更快的文字模型`,
          );
        }
        const merged = this.preserveMediaSlots(current.segments, fallbackSegs);
        return this.store.save(owner, {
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

      const chapters = normalizeChapters(parsed.chapters, fallbackChapters);
      const generated = normalizeSegments(parsed.segments, fallbackSegs);
      const merged = this.preserveMediaSlots(current.segments, generated);
      return this.store.save(owner, {
        ...current,
        mode,
        formatPreset,
        aspectRatio,
        targetDuration,
        themeAccent,
        chapters,
        coverTitle: cleanStr(parsed.coverTitle, 24) || current.coverTitle,
        coverSubtitle: cleanStr(parsed.coverSubtitle, 32) || current.coverSubtitle,
        segments: merged,
        scriptSource: 'ai',
      });
    }

    const totalWordHint = targetDuration >= 90 ? '260~330 字' : '170~220 字';
    const messages: ChatMessage[] = [
      {
        role: 'system',
        content:
          '你是视频号头部 AI 科技口播编导。请把用户输入改写为适合真人口播的高信任感 5 段脚本。' +
          '风格要求：1) 说人话，短句口语化，每句尽量 <= 15 字，禁止“让我们拭目以待”“颠覆行业”等营销废话；' +
          '2) 固定 5 段 id 分别为 hook / value / demo / pitfall / cta；' +
          '3) 必须给出具体的局限与避坑（pitfall），建立工程师实测信任感；' +
          '4) 每段同时给出视觉编排 visualType（talking_head / screen_demo / info_card）与信息卡数据（cardKind: metric/bullets/compare/pitfalls，cardTitle <=18字，cardMetric <=12字，cardItems 2~3条短句）；' +
          '5) 只输出合法 JSON：{"coverTitle":"封面大字(<=10字)","coverSubtitle":"副标题(<=14字)","segments":[{"id":"hook","role":"hook","label":"3 秒钩子","narration":"口播短句","visualType":"talking_head|info_card","callout":"角标","cardKind":"metric","cardTitle":"标题","cardMetric":"核心指标","cardItems":["要点1","要点2"]}]}',
      },
      {
        role: 'user',
        content:
          `目标时长：${targetDuration} 秒（总口播约 ${totalWordHint}）\n` +
          `出镜模式：${mode === 'talking_head' ? '真人露脸口播+切信息卡/演示' : '声音克隆+信息卡/演示'}\n` +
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
      return this.store.save(owner, {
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

    const generated = normalizeSegments(parsed.segments, current.segments);
    const merged = this.preserveMediaSlots(current.segments, generated);
    return this.store.save(owner, {
      ...current,
      mode,
      formatPreset,
      aspectRatio,
      targetDuration,
      themeAccent,
      coverTitle: cleanStr(parsed.coverTitle, 24) || current.coverTitle,
      coverSubtitle: cleanStr(parsed.coverSubtitle, 32) || current.coverSubtitle,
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
          '你是口播台词润色助手。请把作者提供的真实实测体验自然融入口播脚本的 demo 和 pitfall 段落，保持第一人称口语短句风格，不要删除原有结构。' +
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
        if (!patch) return seg;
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
      const idx = targetIdx >= 0 ? targetIdx : Math.min(2, nextSegments.length - 1);
      if (nextSegments[idx]) {
        const seg = nextSegments[idx];
        seg.narration = `${take.slice(0, 140)}。${seg.narration}`.slice(0, 400);
      }
    }

    return this.store.save(owner, {
      ...current,
      personalTake: take,
      segments: nextSegments,
    });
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
        ...(prev.recordingDurationSec !== undefined && { recordingDurationSec: prev.recordingDurationSec }),
        ...(prev.voiceProvider && { voiceProvider: prev.voiceProvider }),
        ...(prev.avatarModel && { avatarModel: prev.avatarModel }),
        ...(prev.avatarGeneratedAt && { avatarGeneratedAt: prev.avatarGeneratedAt }),
        ...(prev.brollAsset && { brollAsset: prev.brollAsset }),
        ...(prev.brollKind && { brollKind: prev.brollKind }),
      };
    });
  }

  async synthesizeVoice(owner: string, id: string, body: unknown): Promise<SynthesizeVoiceResult> {
    const project = this.store.get(owner, id);
    const f = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    const strategy: 'local_first' | 'local_only' | 'volcengine_only' =
      f.strategy === 'local_only' || f.strategy === 'volcengine_only' || f.strategy === 'local_first'
        ? f.strategy
        : 'local_first';
    const overwrite = Boolean(f.overwrite);
    const segIdsFilter = Array.isArray(f.segIds)
      ? f.segIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
      : null;
    const filterSet = segIdsFilter && segIdsFilter.length ? new Set(segIdsFilter) : null;

    const results: SynthesizeVoiceItemResult[] = [];
    const updatedSegments = project.segments.map((s) => ({ ...s }));
    const byIdIndex = new Map(updatedSegments.map((s, idx) => [s.id, idx]));
    let anySuccess = false;

    const targetIds = segIdsFilter && segIdsFilter.length ? segIdsFilter : updatedSegments.map((s) => s.id);

    for (const segId of targetIds) {
      const idx = byIdIndex.get(segId);
      if (idx === undefined) {
        results.push({ segId, status: 'failed', message: '找不到该口播段落' });
        continue;
      }
      if (filterSet && !filterSet.has(segId)) continue;
      const seg = updatedSegments[idx];

      if (seg.recordingAsset && !overwrite) {
        results.push({ segId: seg.id, status: 'skipped', message: '已有录制或配音' });
        continue;
      }

      const narration = seg.narration?.trim() ?? '';
      if (!narration) {
        results.push({ segId: seg.id, status: 'skipped', message: '口播台词为空' });
        continue;
      }

      let localErr: unknown = null;
      if (strategy === 'local_first' || strategy === 'local_only') {
        try {
          const localRes = await this.engine.synthesizeExplainerSegmentLocalTts(owner, id, seg.id, {
            narration,
            ...(project.voiceId && { voiceId: project.voiceId }),
            ...(project.builtinVoice && { builtinVoice: project.builtinVoice }),
          });
          const nextSeg: ExplainerSegment = {
            ...seg,
            recordingAsset: localRes.asset,
            recordingHasVideo: localRes.hasVideo,
            recordingDurationSec: localRes.durationSec,
            voiceProvider: 'local',
          };
          delete nextSeg.avatarModel;
          delete nextSeg.avatarGeneratedAt;
          updatedSegments[idx] = nextSeg;
          anySuccess = true;
          results.push({
            segId: seg.id,
            status: 'ok',
            provider: 'local',
            durationSec: localRes.durationSec,
          });
          continue;
        } catch (err) {
          localErr = err;
          if (strategy === 'local_only') {
            results.push({
              segId: seg.id,
              status: 'failed',
              message: safeVoiceErrorMessage(err),
            });
            continue;
          }
        }
      }

      if (strategy === 'local_first' || strategy === 'volcengine_only') {
        if (!this.volcengineTts) {
          results.push({
            segId: seg.id,
            status: 'failed',
            message: localErr ? safeVoiceErrorMessage(localErr) : '未启用火山引擎声音复刻服务',
          });
          continue;
        }
        try {
          const wavBuf = await this.volcengineTts.synthesize(owner, narration);
          const uploaded = await this.engine.uploadExplainerRecording(owner, id, seg.id, wavBuf, 'audio/wav');
          const nextSeg: ExplainerSegment = {
            ...seg,
            recordingAsset: uploaded.asset,
            recordingHasVideo: uploaded.hasVideo,
            recordingDurationSec: uploaded.durationSec,
            voiceProvider: 'volcengine',
          };
          delete nextSeg.avatarModel;
          delete nextSeg.avatarGeneratedAt;
          updatedSegments[idx] = nextSeg;
          anySuccess = true;
          results.push({
            segId: seg.id,
            status: 'ok',
            provider: 'volcengine',
            durationSec: uploaded.durationSec,
          });
        } catch (volcErr) {
          const volcMsg = safeVoiceErrorMessage(volcErr);
          const combinedMsg = localErr
            ? `本地 TTS 失败（${safeVoiceErrorMessage(localErr)}）；火山引擎兜底失败（${volcMsg}）`
            : volcMsg;
          results.push({
            segId: seg.id,
            status: 'failed',
            message: combinedMsg,
          });
        }
      }
    }

    const saved = anySuccess
      ? this.store.save(owner, { ...project, segments: updatedSegments, finalReady: false })
      : project;

    return { project: saved, results };
  }

  async uploadRecording(owner: string, id: string, segId: string, body: Buffer, mime: string) {
    const project = this.store.get(owner, id);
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
      delete next.voiceProvider;
      delete next.avatarModel;
      delete next.avatarGeneratedAt;
      return next;
    });
    const saved = this.store.save(owner, { ...project, segments: updatedSegments, finalReady: false });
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
            ...(s.visualType !== 'screen_walkthrough' && s.visualType !== 'concept_visual'
              ? { visualType: 'screen_demo' as const }
              : {}),
          }
        : s,
    );
    const saved = this.store.save(owner, { ...project, segments: updatedSegments, finalReady: false });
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
        delete rest.voiceProvider;
        delete rest.avatarModel;
        delete rest.avatarGeneratedAt;
        return rest;
      }
      const rest = { ...s };
      delete rest.brollAsset;
      delete rest.brollKind;
      return rest;
    });
    const saved = this.store.save(owner, { ...project, segments: updatedSegments, finalReady: false });
    return { project: saved };
  }

  async getAvatarStatus(owner: string): Promise<ExplainerAvatarStatus> {
    const cloud = this.avatarVideo
      ? this.avatarVideo.status(owner)
      : {
          configured: false,
          defaultModel: 'local_musetalk' as const,
          local: { ...DEFAULT_LOCAL_AVATAR_STATUS },
          models: listAvatarModels(),
        };
    const local = await this.engine.getExplainerLocalAvatarStatus(owner);
    return {
      configured: cloud.configured,
      ...(cloud.providerLabel && { providerLabel: cloud.providerLabel }),
      defaultModel: local.available ? 'local_musetalk' : 'kling_avatar_v2_std',
      local,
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
    const f = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    const model: ExplainerAvatarModel =
      normalizeAvatarModel(f.model) ?? project.avatarModel ?? 'local_musetalk';
    const useLocal = isLocalAvatarModel(model);

    if (!useLocal && !this.avatarVideo) {
      throw new ServiceUnavailableException('当前服务未启用云端数字分身生成模块');
    }
    if (useLocal) {
      if (!project.avatarBaseVideoAsset && !project.avatarImageAsset) {
        throw new BadRequestException('请先在「数字分身出镜栏」录制动态底片或上传人像照');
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

    const portraitPng = useLocal
      ? null
      : await this.readProjectAssetBuffer(
          owner,
          id,
          project.avatarImageAsset!,
          '找不到分身人像照文件，请重新上传或套用角色',
        );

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

    for (const segId of targetIds) {
      const idx = byIdIndex.get(segId);
      if (idx === undefined) {
        results.push({ segId, status: 'failed', message: '找不到该口播段落' });
        continue;
      }
      const seg = updatedSegments[idx];
      if (!seg.recordingAsset) {
        results.push({ segId, status: 'failed', message: '该段尚未配音，请先合成声音' });
        continue;
      }
      if (seg.recordingHasVideo && !overwrite) {
        results.push({ segId, status: 'skipped', message: '已有出镜视频' });
        continue;
      }

      let savedVid: { asset: string; hasVideo: boolean; durationSec: number };
      if (useLocal) {
        try {
          await this.readProjectAssetBuffer(
            owner,
            id,
            `seg_${seg.id}_rec.wav`,
            `第「${seg.label}」段缺少原始音频 .wav（可能被真人录像覆盖），请先勾选「重新合成已配音段落」重建音频`,
          );
        } catch (err) {
          results.push({ segId, status: 'failed', message: safeVoiceErrorMessage(err) });
          continue;
        }
        try {
          savedVid = await this.engine.generateExplainerSegmentLocalAvatar(owner, id, seg.id);
        } catch (err) {
          results.push({
            segId: seg.id,
            status: 'failed',
            message: safeVoiceErrorMessage(err),
          });
          continue;
        }
      } else {
        let audioWav: Buffer;
        try {
          audioWav = await this.readProjectAssetBuffer(
            owner,
            id,
            `seg_${seg.id}_rec.wav`,
            `第「${seg.label}」段缺少原始音频 .wav（可能被真人录像覆盖），请先勾选「重新合成已配音段落」重建音频`,
          );
        } catch (err) {
          results.push({ segId, status: 'failed', message: safeVoiceErrorMessage(err) });
          continue;
        }

        try {
          const gen = await this.avatarVideo!.generate(owner, {
            portraitPng: portraitPng!,
            audioWav,
            durationSec: seg.recordingDurationSec ?? 5,
            model,
            prompt,
            projectId: id,
            segId: seg.id,
          });
          savedVid = await this.engine.uploadExplainerSegmentAvatarVideo(owner, id, seg.id, gen.video, 'video/mp4');
        } catch (err) {
          results.push({
            segId: seg.id,
            status: 'failed',
            message: safeVoiceErrorMessage(err),
          });
          continue;
        }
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
      updatedSegments[idx] = nextSeg;
      anySuccess = true;
      project = this.store.save(owner, {
        ...project,
        avatarModel: model,
        ...(!useLocal && prompt && { avatarPrompt: prompt }),
        segments: updatedSegments,
        finalReady: false,
      });
      results.push({
        segId: seg.id,
        status: 'ok',
        model,
        durationSec: savedVid.durationSec,
      });
    }

    if (!anySuccess && (f.model !== undefined || f.prompt !== undefined)) {
      project = this.store.save(owner, {
        ...project,
        avatarModel: model,
        ...(prompt && { avatarPrompt: prompt }),
      });
    }

    return { project, results };
  }

  private mapSegmentForEngine(s: ExplainerSegment) {
    return {
      id: s.id,
      role: s.role,
      label: s.label,
      narration: s.narration,
      visualType: s.visualType,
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

  async compose(owner: string, id: string) {
    const project = this.store.get(owner, id);
    const job = await this.engine.submitExplainerCompose(owner, id, {
      title: project.title,
      coverTitle: project.coverTitle,
      coverSubtitle: project.coverSubtitle,
      trimSilence: project.trimSilence,
      ...(project.formatPreset && { formatPreset: project.formatPreset }),
      ...(project.aspectRatio && { aspectRatio: project.aspectRatio }),
      ...(project.themeAccent && { themeAccent: project.themeAccent }),
      ...(project.chapters && { chapters: project.chapters }),
      ...(project.voiceId && { voiceId: project.voiceId }),
      ...(project.builtinVoice && { builtinVoice: project.builtinVoice }),
      packaging: project.packaging,
      segments: project.segments.map((s) => this.mapSegmentForEngine(s)),
    });
    const saved = this.store.save(owner, { ...project, composeJobId: job.id, finalReady: false });
    return { project: saved, job };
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

  async exportPack(owner: string, id: string): Promise<{ project: ExplainerProject; pack: ExplainerPackSummary }> {
    const project = this.store.get(owner, id);
    const pack = await this.engine.exportExplainerPack(owner, id, {
      title: project.title,
      topic: project.topic,
      coverTitle: project.coverTitle,
      coverSubtitle: project.coverSubtitle,
      ...(project.personalTake && { personalTake: project.personalTake }),
      ...(project.sourceUrls && { sourceUrls: project.sourceUrls }),
      trimSilence: project.trimSilence,
      ...(project.formatPreset && { formatPreset: project.formatPreset }),
      ...(project.aspectRatio && { aspectRatio: project.aspectRatio }),
      ...(project.themeAccent && { themeAccent: project.themeAccent }),
      ...(project.chapters && { chapters: project.chapters }),
      segments: project.segments.map((s) => this.mapSegmentForEngine(s)),
    });
    const saved = this.store.save(owner, { ...project, lastPackExportedAt: new Date().toISOString() });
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
    const result = await this.chatcut.createAndPopulateProject({
      title: project.title,
      topic: project.topic,
      pack,
    });
    const saved = this.store.save(owner, {
      ...project,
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
    this.store.get(owner, id);
    return this.engine.explainerMedia(owner, id, asset, signal, range);
  }
}
