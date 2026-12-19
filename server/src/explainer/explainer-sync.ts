import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import type { StudioEngineAdapter } from '../agent/studio-engine.adapter';
import { managedMode } from '../auth/session';
import { record, text } from '../vlog/vlog-prompt';
import { EXPLAINER_PROJECT_LIMIT, LOCAL_VOICE_ID, SAFE_ID, type ExplainerStore } from './explainer.store';
import type { ExplainerProject, ExplainerSegment, ExplainerSubtitle } from './explainer.types';
import { assertLongFormDuration, assertLongFormScript, isGuaranteedPresenter } from './long-form';
import { FLOW_STUDIO_PREVIEW_ASSET, flowShotAssetName, flowVoiceFingerprint, parseFlowLayout } from './flow-studio';
import { planSpeech } from './guided-script';

export const MAX_EXPLAINER_SEGMENTS = 60;
const DIGEST = /^[a-f0-9]{64}$/;
const MEDIA_CONCURRENCY = 4;
type MediaReader = Pick<StudioEngineAdapter, 'explainerMedia'>;

function fields(value: unknown, names: string[]) {
  const item = record(value);
  if (Object.keys(item).some(key => !names.includes(key))) throw new BadRequestException('同步数据含未支持的字段');
  return item;
}

function line(value: unknown, limit: number) {
  const result = text(value, limit, true);
  if (/[\p{Cc}\u2028\u2029]/u.test(result)) throw new BadRequestException('文字含换行或控制字符');
  return result;
}

function duration(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value >= 86400) {
    throw new BadRequestException('分镜时长无效');
  }
  return value;
}

export function parseSubtitles(value: unknown, durationSec: number): ExplainerSubtitle[] {
  if (!Array.isArray(value) || value.length > 240) throw new BadRequestException('分镜字幕格式或条数无效');
  let previousEnd = 0;
  return value.map(item => {
    const { startSec, endSec, en, zh } = fields(item, ['startSec', 'endSec', 'en', 'zh']);
    if (typeof startSec !== 'number' || !Number.isFinite(startSec) || startSec < previousEnd ||
        typeof endSec !== 'number' || !Number.isFinite(endSec) || endSec <= startSec || endSec > durationSec + 1e-9) {
      throw new BadRequestException('双语字幕须按时间排列、不重叠且位于当前分镜内');
    }
    previousEnd = endSec;
    return { startSec, endSec, en: line(en, 400), zh: line(zh, 400) };
  });
}

function parseSegments(value: unknown, importedAt: string): ExplainerSegment[] {
  if (!Array.isArray(value) || !value.length || value.length > MAX_EXPLAINER_SEGMENTS) {
    throw new BadRequestException(`请提供 1 到 ${MAX_EXPLAINER_SEGMENTS} 段分镜`);
  }
  const seen = new Set<string>();
  return value.map((raw, index) => {
    const s = fields(raw, [
      'id', 'label', 'narration', 'visual', 'durationSec', 'host', 'sourceDurationSec', 'subtitles',
      'hasBroll', 'flowLayout',
    ]);
    const { id, host } = s;
    if (typeof id !== 'string' || !/^shot_\d{2}$/.test(id) || +id.slice(5) < 1 ||
        +id.slice(5) > MAX_EXPLAINER_SEGMENTS || seen.has(id) || typeof host !== 'boolean') {
      throw new BadRequestException('分镜编号重复、超出范围或出镜标记无效');
    }
    seen.add(id);
    // 旧版仅有 host，表示二选一。新版的两路素材独立留存，改版式时可随时切回。
    const hasBroll = s.hasBroll === undefined ? !host : s.hasBroll;
    const flowLayout = s.flowLayout === undefined
      ? !host ? 'demo' : hasBroll ? 'auto' : 'presenter'
      : parseFlowLayout(s.flowLayout);
    if (!flowLayout || typeof hasBroll !== 'boolean' || (!host && flowLayout !== 'demo') ||
        (!hasBroll && flowLayout !== 'presenter' && flowLayout !== 'auto')) {
      throw new BadRequestException('分镜版式与出镜、演示素材不匹配');
    }
    const recordingDurationSec = duration(s.durationSec);
    const sourceDurationSec = s.sourceDurationSec === undefined ? recordingDurationSec : duration(s.sourceDurationSec);
    if (host && sourceDurationSec + 1e-9 < recordingDurationSec) {
      throw new BadRequestException('出镜原片短于分镜，无法原速同步');
    }
    const subtitles = parseSubtitles(s.subtitles, recordingDurationSec);
    if (!subtitles.length) throw new BadRequestException('同步的分镜缺少双语字幕');
    const narration = line(s.narration, 400);
    const segment: ExplainerSegment = {
      id, label: line(s.label, 30), narration, screenTask: line(s.visual, 180),
      role: index === 0 ? 'hook' : index === value.length - 1 ? 'cta' : host ? 'value' : 'demo',
      visualType: hasBroll ? 'screen_walkthrough' : 'talking_full',
      flowLayout,
      pipCamera: false, cardKind: 'bullets',
      recordingAsset: `seg_${id}_rec.wav`, recordingHasVideo: false, recordingDurationSec,
      voiceProvider: 'local', subtitles,
    };
    // 每段最多绑定一条原生出镜镜头。双语字幕可细分，不能参与配音指纹。
    segment.speechBeats = planSpeech(segment, [{ text: narration }]);
    segment.speechCues = [{
      text: narration, tone: segment.speechBeats[0].tone,
      startSec: subtitles[0].startSec, endSec: subtitles.at(-1)!.endSec,
    }];
    if (host) {
      segment.flowClips = [{
        shotId: 's1', shotIndex: 0, beatStart: 0, beatEnd: 0, asset: flowShotAssetName(id, 's1'),
        durationSec: sourceDurationSec, voiceFingerprint: flowVoiceFingerprint(segment), importedAt,
      }];
    }
    if (hasBroll) {
      segment.brollAsset = `seg_${id}_broll.mp4`;
      segment.brollKind = 'video';
    }
    return segment;
  });
}

async function verifyMedia(engine: MediaReader, id: string, asset: string) {
  const res = await engine.explainerMedia('local', id, asset, AbortSignal.timeout(15_000), 'bytes=0-0');
  try {
    const type = asset.endsWith('.wav') ? 'audio/wav' : 'video/mp4';
    const length = Number(res.headers.get('content-length'));
    const valid = res.status === 206
      ? length === 1 && /^bytes 0-0\/[1-9]\d*$/.test(res.headers.get('content-range') ?? '')
      : res.status === 200 && Number.isSafeInteger(length) && length > 0;
    if (!valid || !res.body || res.headers.get('content-type')?.split(';')[0] !== type) {
      throw new BadRequestException(`口播媒体为空或类型错误：${asset}`);
    }
  } finally {
    await res.body?.cancel();
  }
}

export async function syncExplainer(owner: string, body: unknown, store: ExplainerStore, engine: MediaReader) {
  if (owner !== 'local' || managedMode()) throw new ForbiddenException('成片同步仅支持本机单用户模式');
  const raw = fields(body, ['id', 'sourceKey', 'revision', 'title', 'topic', 'segments', 'longForm', 'presenterDurationSec', 'voiceId']);
  const { id, sourceKey, revision, voiceId } = raw;
  if (voiceId !== undefined && (typeof voiceId !== 'string' || !LOCAL_VOICE_ID.test(voiceId))) {
    throw new BadRequestException('回填的本地音色 ID 须为 32 位小写十六进制');
  }
  if (typeof id !== 'string' || !SAFE_ID.test(id) || typeof sourceKey !== 'string' || !DIGEST.test(sourceKey) ||
      typeof revision !== 'string' || !DIGEST.test(revision)) {
    throw new BadRequestException('项目 ID、来源或版本标识无效');
  }
  const title = line(raw.title, 80);
  const topic = line(raw.topic, 240);
  const importedAt = new Date().toISOString();
  const segments = parseSegments(raw.segments, importedAt);
  const durationSec = segments.reduce((sum, s) => sum + s.recordingDurationSec!, 0);
  const lookup = () => {
    const all = store.list(owner);
    const existing = all.find(p => p.delivery?.sourceKey === sourceKey);
    if (all.some(p => p.id === id && p !== existing)) throw new ConflictException('该项目 ID 已被占用');
    if (existing) {
      if (existing.delivery!.revision !== revision) throw new ConflictException('该来源已同步其他版本，已保留原项目');
      return existing;
    }
    if (all.length >= EXPLAINER_PROJECT_LIMIT) throw new ConflictException('口播项目数量已达上限，未覆盖已有项目');
    return undefined;
  };
  const previous = lookup();
  if (previous) return { project: previous, created: false };

  const draft: ExplainerProject = {
    id, owner, title, topic, segments, createdAt: importedAt, updatedAt: importedAt,
    ...(voiceId && { voiceId }),
    delivery: { sourceKey, revision, durationSec, importedAt },
    productionMode: 'avatar', mode: 'voice_clone', flowStudio: true, previewAsset: FLOW_STUDIO_PREVIEW_ASSET,
    presentationStyle: 'guided', formatPreset: 'tutorial_16_9', aspectRatio: '16:9', themeAccent: 'cyan',
    trimSilence: false, localAvatarOptions: { enhance: true, shortenPauses: false, tempo: 1 },
    targetDuration: durationSec > 240 ? 300 : durationSec > 135 ? 180 : durationSec > 75 ? 90 : 60,
    coverTitle: title.slice(0, 24), coverSubtitle: '',
  };
  if (raw.longForm !== undefined || raw.presenterDurationSec !== undefined) {
    const measured = duration(raw.presenterDurationSec);
    const available = segments.filter(s => s.flowClips?.length && isGuaranteedPresenter(s))
      .reduce((sum, s) => sum + s.recordingDurationSec!, 0);
    if (raw.longForm !== true || measured > available + 0.0005) {
      throw new BadRequestException('动态出镜时长与分镜不符');
    }
    assertLongFormDuration(Number(durationSec.toFixed(6)), measured);
    draft.longForm = true;
    draft.presenterDurationSec = measured;
    assertLongFormScript(draft);
  }

  // 只核验按受控编号派生的工作区文件，调用方不可提供路径或素材名。
  const assets = [FLOW_STUDIO_PREVIEW_ASSET, ...segments.flatMap(s => [
    s.recordingAsset!,
    ...(s.brollAsset ? [s.brollAsset] : []),
    ...(s.flowClips ?? []).map(c => c.asset),
  ])];
  for (let i = 0; i < assets.length; i += MEDIA_CONCURRENCY) {
    await Promise.all(assets.slice(i, i + MEDIA_CONCURRENCY).map(asset => verifyMedia(engine, id, asset)));
  }

  // 媒体读取让出了事件循环，提交前重新判断并同步写入，避免并发重试覆盖手工编辑。
  const other = lookup();
  if (other) return { project: other, created: false };
  const project = store.save(owner, draft);
  return { project, created: true };
}
