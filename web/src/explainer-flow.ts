import type {
  ExplainerAspectRatio,
  ExplainerProject,
  ExplainerSegment,
  ExplainerVisualType,
  FlowLayout,
  FlowShotClip,
  SpeechBeat,
  SpeechTone,
} from './explainer-api';

export const FLOW_STUDIO_URL = 'https://labs.google/fx/tools/flow';
export const FLOW_SHOT_MAX_SEC = 7.5;
export const FLOW_SHOT_MAX_CHARS = 38;
export const FLOW_SHOT_MAX_BYTES = 64 * 1024 * 1024;

export const FLOW_LAYOUT_LABELS: Record<FlowLayout, string> = {
  auto: '自动（按文案和画面）',
  presenter: '主讲全屏',
  split: '左右分屏',
  pip: '角落画中画',
  demo: '演示全屏',
  left: '左侧演示卡',
  right: '右侧演示卡',
};
export const FLOW_LAYOUT_KEYS = Object.keys(FLOW_LAYOUT_LABELS) as FlowLayout[];

export function flowLayoutHint(seg: Pick<ExplainerSegment, 'flowLayout' | 'brollAsset'>) {
  if (seg.flowLayout === 'split' || seg.flowLayout === 'pip') {
    if (!seg.brollAsset) return '请上传演示素材，否则合成时将显示主讲全屏。';
    return seg.flowLayout === 'split'
      ? '左侧显示主讲人，右侧完整展示演示画面。'
      : '主讲人放在演示的空角。若四角都有内容，将缩小演示来留出位置。';
  }
  if (!seg.flowLayout || seg.flowLayout === 'auto') {
    return '合成时根据台词和画面选择版式，优先保留操作与读数。';
  }
}

/** 回编使用引擎实际合成的区间，首次同步使用已剪到混音长度的分镜。 */
export function flowPresenterMarkers(segments: ExplainerSegment[], timeline?: ExplainerProject['flowTimeline']) {
  if (timeline) {
    const labels = new Map(segments.map(s => [s.id, s.label]));
    return timeline.filter(t => t.mode !== 'demo').map(t => ({
      id: t.segId, label: labels.get(t.segId) ?? t.segId, layout: t.mode,
      startSec: t.startSec, durationSec: t.endSec - t.startSec,
    }));
  }
  let offset = 0;
  const markers = [];
  for (const seg of segments) {
    const duration = seg.recordingDurationSec;
    if (!duration || !Number.isFinite(duration) || duration < 0) return [];
    if (!seg.recordingOutdated && seg.flowLayout !== 'demo' && seg.flowClips?.some(c => !c.outdated)) {
      if (!seg.flowLayout || seg.flowLayout === 'auto') return [];
      markers.push({ id: seg.id, label: seg.label, layout: seg.flowLayout, startSec: offset, durationSec: duration });
    }
    offset += duration;
  }
  return markers;
}

const FLOW_VIDEO_EXTENSIONS = new Set(['mp4', 'mov', 'webm']);

const direction: Record<SpeechTone, string> = {
  question: '略微前倾，挑眉提问，停下来看镜头，给观众思考的时间',
  explain: '放松肩膀，目视镜头，像对一位朋友解释，语气平实，手势克制',
  action: '转头看向屏幕，示意下一步操作，再把视线转回镜头',
  reaction: '先看屏幕上的变化，再看观众，给出自然的即时反应',
  emphasis: '在关键字上放慢，用一次小幅手势强调，随后放松',
  closing: '直视镜头，轻轻点头，语气放松，最后自然停住',
};

export function matchesNarration(seg: ExplainerSegment) {
  return Boolean(seg.speechBeats?.length)
    && seg.speechBeats?.map(beat => beat.text).join('').replace(/\s/g, '') === seg.narration.replace(/\s/g, '');
}

export function flowShots(seg: ExplainerSegment, aspectRatio: ExplainerAspectRatio = '16:9') {
  const beats = matchesNarration(seg) ? seg.speechBeats! : [{
    text: seg.narration, tone: seg.role === 'cta' ? 'closing' : 'explain' as SpeechTone, pauseAfterMs: 0,
  }];
  const framing = seg.visualType === 'talking_full' || seg.visualType === 'talking_head'
    ? '正面半身中景，手自然入画' : '头肩近景，面部居中，便于后期裁切';
  return beats.flatMap(beat => {
    const lines = beat.text.trim().split(/(?<=[。！？!?])\s*/u).filter(Boolean);
    return lines.map((line, index) => {
      const tone = /[？?]$/u.test(line) ? 'question' : beat.tone;
      const pause = index === lines.length - 1 && beat.pauseAfterMs ? `，句末停留约 ${beat.pauseAfterMs / 1000} 秒` : '';
      const prompt = `${aspectRatio}，沿用参考图人物、服装与灯光，安静的科技工作室，背景轻微虚化，固定机位，${framing}。\n${direction[tone]}${pause}。\n用自然普通话说“${line}”。只保留说话声，不加配乐、字幕或画面文字。`;
      return { line, prompt };
    });
  });
}

export interface FlowStudioPlannedShot {
  segId: string;
  segIndex: number;
  segOrder: string;
  segLabel: string;
  shotIndex: number;
  shotId: string;
  beatStart: number;
  beatEnd: number;
  beats: SpeechBeat[];
  line: string;
  durationSec: number;
  targetStartSec?: number;
  targetEndSec?: number;
  hasRealTiming: boolean;
  fileName: string;
  flowLayout: FlowLayout;
  visualType: ExplainerVisualType;
  prompt: string;
}

export interface FlowShotMatchItem<F extends { name: string } = File> {
  file: F;
  shot: FlowStudioPlannedShot;
}

export interface FlowShotDuplicate {
  fileName: string;
  reason: string;
}

export interface FlowShotMatchResult<F extends { name: string } = File> {
  matched: FlowShotMatchItem<F>[];
  unmatched: F[];
  duplicates: FlowShotDuplicate[];
}

export type FlowShotStatus =
  | 'needs_voice'
  | 'missing'
  | 'aligned'
  | 'warning'
  | 'outdated'
  | 'exempt';

export interface FlowStudioMissingItem {
  kind: 'voice_missing' | 'voice_outdated' | 'shot_missing' | 'shot_outdated';
  segId: string;
  segOrder: string;
  segLabel: string;
  shotId?: string;
  fileName?: string;
  message: string;
}

export interface FlowStudioShotEntry {
  shot: FlowStudioPlannedShot;
  clip?: FlowShotClip;
  status: FlowShotStatus;
  voiceStatus: 'ready' | 'missing' | 'outdated';
  demoExempt: boolean;
}

export interface FlowStudioSegmentSummary {
  segId: string;
  segOrder: string;
  segLabel: string;
  flowLayout: FlowLayout;
  voiceStatus: 'ready' | 'missing' | 'outdated';
  voiceIssue?: string;
  demoExempt: boolean;
  shots: FlowStudioShotEntry[];
}

export interface FlowStudioSummary {
  totalSegments: number;
  voicedSegments: number;
  missingVoiceSegments: number;
  outdatedVoiceSegments: number;
  totalPlannedShots: number;
  exemptShots: number;
  requiredShots: number;
  readyShots: number;
  importedShots: number;
  alignedShots: number;
  warningShots: number;
  outdatedShots: number;
  missingShots: number;
  missingItems: FlowStudioMissingItem[];
  canRender: boolean;
  filmReady: boolean;
  segments: FlowStudioSegmentSummary[];
  shots: FlowStudioShotEntry[];
}

/** 素材不全时只报排镜预算，合成后才展示引擎验过的动态出镜时间。 */
export function longFormTiming(project: ExplainerProject, summary: FlowStudioSummary) {
  const end = Math.max(0, ...(project.flowTimeline ?? []).map(interval => interval.endSec))
    || project.delivery?.durationSec;
  if (summary.filmReady && end && project.presenterDurationSec !== undefined) {
    return { phase: '成片实测', total: end, presenter: project.presenterDurationSec };
  }
  const measured = project.segments.length > 0 && summary.voicedSegments === project.segments.length
    && project.segments.every(s => s.recordingDurationSec && s.recordingDurationSec > 0);
  let total = 0;
  let presenter = 0;
  project.segments.forEach((seg, i) => {
    const duration = measured ? seg.recordingDurationSec! : planSegmentFlowShots({ ...seg, speechCues: undefined }, i)
      .reduce((sum, shot) => sum + shot.durationSec, 0);
    total += duration;
    // 双轨自动布局可能选中演示全屏，因此预检不计入保底出镜时长。
    if (seg.flowLayout === 'presenter' || seg.flowLayout === 'split' || seg.flowLayout === 'pip'
        || ((!seg.flowLayout || seg.flowLayout === 'auto') && !seg.brollAsset)) {
      const lost = measured ? summary.segments[i].shots.reduce((sum, entry) => {
        if (!entry.clip || entry.status === 'outdated') return sum;
        return sum + Math.max(0, entry.shot.durationSec - entry.clip.durationSec);
      }, 0) : 0;
      presenter += Math.max(0, duration - lost);
    }
  });
  return { phase: measured ? '按配音排镜' : '按稿估算', total, presenter };
}

function countNonWhitespaceChars(text: string): number {
  return text.replace(/\s+/g, '').length;
}

function roundSec(sec: number): number {
  return Math.round(sec * 1000) / 1000;
}

function resolveSegmentBeats(seg: ExplainerSegment): SpeechBeat[] {
  if (matchesNarration(seg)) return seg.speechBeats!;
  const text = (seg.narration || '').trim();
  if (!text) return [];
  return [{
    text,
    tone: seg.role === 'cta' ? 'closing' : 'explain',
    pauseAfterMs: 0,
  }];
}

function toneGestureForLayout(tone: SpeechTone, flowLayout: FlowLayout): string {
  const sideLabel = flowLayout === 'left' ? '左侧' : flowLayout === 'right' || flowLayout === 'split' ? '右侧' : '';
  if (tone === 'action') {
    if (sideLabel) return `自然抬手或转头示意画面${sideLabel}演示区，引导下一步操作，再把视线转回镜头`;
    return '自然抬手并转头看向演示方向，示意下一步操作，再把视线转回镜头';
  }
  if (tone === 'reaction') {
    if (sideLabel) return `先看向画面${sideLabel}演示区的变化，再转回镜头给出自然的即时反应`;
    return '先看向演示画面变化，再转回镜头给出自然的即时反应';
  }
  return direction[tone];
}

function buildFlowStudioPrompt(params: {
  seg: ExplainerSegment;
  flowLayout: FlowLayout;
  beats: SpeechBeat[];
  line: string;
  durationSec: number;
  hasRealTiming: boolean;
  aspectRatio: ExplainerAspectRatio;
}): string {
  const { seg, flowLayout, beats, line, durationSec, hasRealTiming, aspectRatio } = params;
  const english = seg.subtitles?.length && /[a-z]/i.test(line) && !/\p{Script=Han}/u.test(line);

  // 分屏与画中画由合成器完成，源镜头始终只拍居中的主讲人。
  let framing: string;
  if (flowLayout === 'split') {
    framing = '单人正面半身中景，人物居中，双肩完整入画，手势收在胸前';
  } else if (flowLayout === 'pip') {
    framing = '单人正面头肩近景，面部居中，保留头顶和下巴，用眼神与表情回应';
  } else if (flowLayout === 'left') {
    framing = '半身中景，人物略偏画面右侧构图（为左侧演示卡片留出空间），手势自然入画';
  } else if (flowLayout === 'right') {
    framing = '半身中景，人物略偏画面左侧构图（为右侧演示卡片留出空间），手势自然入画';
  } else if (flowLayout === 'demo') {
    framing = '演示全屏简短过渡镜头（如本段已有录屏或截图，此人物镜头可选），正面半身中景，自然引导观众关注演示内容';
  } else {
    framing = '正面半身中景，人物居中，手势自然入画';
  }

  const seenTones = new Set<SpeechTone>();
  const gestureParts: string[] = [];
  for (const beat of beats) {
    const effectiveTone: SpeechTone = /[？?]$/u.test(beat.text.trim()) ? 'question' : beat.tone;
    if (seenTones.has(effectiveTone)) continue;
    seenTones.add(effectiveTone);
    gestureParts.push(toneGestureForLayout(effectiveTone, flowLayout));
  }

  if (flowLayout === 'left' && !gestureParts.some((part) => part.includes('左侧演示区'))) {
    gestureParts.push('讲到重点时自然抬手或转头示意画面左侧演示区，再把视线转回镜头');
  } else if (flowLayout === 'right' && !gestureParts.some((part) => part.includes('右侧演示区'))) {
    gestureParts.push('讲到重点时自然抬手或转头示意画面右侧演示区，再把视线转回镜头');
  } else if (flowLayout === 'demo') {
    gestureParts.push('简短过渡即可，眼神与手势自然把注意力引向演示画面');
  }

  const pauses = beats
    .filter((beat) => beat.pauseAfterMs > 0)
    .map((beat) => ({ text: beat.text.trim(), sec: Number((beat.pauseAfterMs / 1000).toFixed(1)) }));

  let pauseHint = '';
  if (pauses.length === 1 && beats.length === 1) {
    pauseHint = `；句末自然停顿约 ${pauses[0].sec} 秒`;
  } else if (pauses.length > 0) {
    pauseHint = `；停顿提示：${pauses.map((p) => `说完“${p.text}”后停顿约 ${p.sec} 秒`).join('，')}`;
  }

  const timingNote = hasRealTiming
    ? `目标时长约 ${durationSec.toFixed(1)} 秒（请贴合配音停顿节奏）`
    : `预计时长约 ${durationSec.toFixed(1)} 秒`;

  return [
    `${aspectRatio}，沿用参考图人物、服装与灯光，安静的科技工作室，背景轻微虚化，固定机位，${framing}。`,
    `${gestureParts.join('；')}${pauseHint}。`,
    `用自然${english ? '英语' : '普通话'}完整清晰地说：“${line}”。${timingNote}，只保留清晰说话声，禁止配乐、字幕或任何画面文字。`,
  ].join('\n');
}

export function planSegmentFlowShots(
  seg: ExplainerSegment,
  segIndex: number,
  aspectRatio: ExplainerAspectRatio = '16:9',
): FlowStudioPlannedShot[] {
  const beats = resolveSegmentBeats(seg);
  if (!beats.length) return [];

  const hasRealTiming = Boolean(
    !seg.recordingOutdated
    && seg.speechCues
    && seg.speechCues.length === beats.length,
  );

  const beatDurs = beats.map((beat, i) => {
    if (hasRealTiming) {
      const cues = seg.speechCues!;
      const start = i === 0 ? 0 : cues[i].startSec;
      const end = i + 1 < beats.length
        ? cues[i + 1].startSec
        : Math.max(cues[i].endSec, seg.recordingDurationSec ?? cues[i].endSec);
      return Math.max(0.2, end - start);
    }
    const chars = countNonWhitespaceChars(beat.text);
    return Math.max(0.8, chars / 4.2 + (beat.pauseAfterMs || 0) / 1000);
  });

  const groups: Array<{ beatStart: number; beatEnd: number; accDur: number }> = [];
  let current: { beatStart: number; beatEnd: number; accDur: number; accChars: number } | null = null;

  for (let i = 0; i < beats.length; i += 1) {
    const dur = beatDurs[i];
    const chars = countNonWhitespaceChars(beats[i].text);
    if (current && current.accDur + dur <= FLOW_SHOT_MAX_SEC && current.accChars + chars <= FLOW_SHOT_MAX_CHARS) {
      current.beatEnd = i;
      current.accDur += dur;
      current.accChars += chars;
    } else {
      if (current) {
        groups.push({ beatStart: current.beatStart, beatEnd: current.beatEnd, accDur: current.accDur });
      }
      current = { beatStart: i, beatEnd: i, accDur: dur, accChars: chars };
    }
  }
  if (current) {
    groups.push({ beatStart: current.beatStart, beatEnd: current.beatEnd, accDur: current.accDur });
  }

  const segOrder = String(segIndex + 1).padStart(2, '0');
  const flowLayout: FlowLayout = seg.flowLayout ?? 'auto';

  return groups.map((group, shotIndex) => {
    const shotId = `s${shotIndex + 1}`;
    const shotBeats = beats.slice(group.beatStart, group.beatEnd + 1);
    const line = shotBeats.map((b) => b.text.trim()).filter(Boolean).join('');
    const fileName = `${segOrder}_${seg.id}_${shotId}.mp4`;

    let targetStartSec: number | undefined;
    let targetEndSec: number | undefined;
    let durationSec: number;
    if (hasRealTiming) {
      const cues = seg.speechCues!;
      targetStartSec = roundSec(shotIndex === 0 ? 0 : cues[group.beatStart].startSec);
      const rawEnd = group.beatEnd + 1 < beats.length
        ? cues[group.beatEnd + 1].startSec
        : Math.max(cues[group.beatEnd].endSec, seg.recordingDurationSec ?? cues[group.beatEnd].endSec);
      targetEndSec = roundSec(Math.max(targetStartSec + 0.2, rawEnd));
      durationSec = roundSec(targetEndSec - targetStartSec);
    } else {
      durationSec = roundSec(group.accDur);
    }

    const prompt = buildFlowStudioPrompt({
      seg,
      flowLayout,
      beats: shotBeats,
      line,
      durationSec,
      hasRealTiming,
      aspectRatio,
    });

    return {
      segId: seg.id,
      segIndex,
      segOrder,
      segLabel: seg.label,
      shotIndex,
      shotId,
      beatStart: group.beatStart,
      beatEnd: group.beatEnd,
      beats: shotBeats,
      line,
      durationSec,
      ...(hasRealTiming ? { targetStartSec, targetEndSec } : {}),
      hasRealTiming,
      fileName,
      flowLayout,
      visualType: seg.visualType,
      prompt,
    };
  });
}

export function planFlowStudioShots(
  projectOrSegments: (Pick<ExplainerProject, 'segments'> & { aspectRatio?: ExplainerAspectRatio }) | ExplainerSegment[],
): FlowStudioPlannedShot[] {
  const segments = Array.isArray(projectOrSegments) ? projectOrSegments : projectOrSegments.segments;
  const aspectRatio: ExplainerAspectRatio = Array.isArray(projectOrSegments)
    ? '16:9'
    : projectOrSegments.aspectRatio ?? '16:9';
  return segments.flatMap((seg, segIndex) => planSegmentFlowShots(seg, segIndex, aspectRatio));
}

export function formatFlowBatchPrompts(shots: FlowStudioPlannedShot[]): string {
  if (!shots.length) return '';
  return shots
    .map((shot) => [
      `【${shot.fileName}】#${shot.segOrder} ${shot.segLabel} · ${shot.shotId}（约 ${shot.durationSec.toFixed(1)}s${shot.hasRealTiming ? ' · 实测配音' : ' · 估算'} · ${FLOW_LAYOUT_LABELS[shot.flowLayout]}）`,
      `台词：${shot.line}`,
      `提示词：\n${shot.prompt}`,
    ].join('\n'))
    .join('\n\n---\n\n');
}

function splitFileExtension(name: string): { stem: string; ext: string } | null {
  const base = name.trim().split(/[\\/]/).pop()?.trim() ?? '';
  const match = base.match(/^(.*)\.([a-z0-9]+)$/i);
  if (!match) return null;
  return {
    stem: match[1].trim().toLowerCase(),
    ext: match[2].toLowerCase(),
  };
}

export function flowShotFileIssue(file: { name: string; size?: number }): string {
  const parsed = splitFileExtension(file.name);
  if (!parsed || !FLOW_VIDEO_EXTENSIONS.has(parsed.ext)) {
    return '仅支持 MP4、MOV 或 WebM 视频文件';
  }
  if (typeof file.size === 'number') {
    if (file.size <= 0) return '视频文件为空，请重新导出后再上传';
    if (file.size > FLOW_SHOT_MAX_BYTES) return '视频不能超过 64 MB，请压缩后重试';
  }
  return '';
}

function addLookup(map: Map<string, FlowStudioPlannedShot[]>, key: string, shot: FlowStudioPlannedShot) {
  const normalized = key.trim().toLowerCase();
  const list = map.get(normalized);
  if (list) list.push(shot);
  else map.set(normalized, [shot]);
}

export function matchFlowShotFiles<F extends { name: string } = File>(
  files: Iterable<F> | ArrayLike<F>,
  plannedShots: FlowStudioPlannedShot[],
): FlowShotMatchResult<F> {
  const inputFiles = Array.from(files);
  const p1 = new Map<string, FlowStudioPlannedShot[]>();
  const p2 = new Map<string, FlowStudioPlannedShot[]>();
  const p3 = new Map<string, FlowStudioPlannedShot[]>();
  const p4 = new Map<string, FlowStudioPlannedShot[]>();

  for (const shot of plannedShots) {
    addLookup(p1, `${shot.segOrder}_${shot.segId}_${shot.shotId}`, shot);
    addLookup(p2, `seg_${shot.segId}_flow_${shot.shotId}`, shot);
    addLookup(p3, `${shot.segId}_${shot.shotId}`, shot);
    addLookup(p4, `${shot.segOrder}_${shot.shotId}`, shot);
  }

  const levels = [p1, p2, p3, p4];
  const unmatched: F[] = [];
  const duplicates: FlowShotDuplicate[] = [];
  const candidatesByShot = new Map<string, Array<{ file: F; shot: FlowStudioPlannedShot }>>();

  for (const file of inputFiles) {
    const parsed = splitFileExtension(file.name);
    if (!parsed || !FLOW_VIDEO_EXTENSIONS.has(parsed.ext) || !parsed.stem) {
      unmatched.push(file);
      continue;
    }

    let resolved: FlowStudioPlannedShot | null = null;
    let ambiguousHits: FlowStudioPlannedShot[] | null = null;

    for (const level of levels) {
      const hits = level.get(parsed.stem);
      if (!hits?.length) continue;
      if (hits.length === 1) {
        resolved = hits[0];
      } else {
        ambiguousHits = hits;
      }
      break;
    }

    if (ambiguousHits) {
      duplicates.push({
        fileName: file.name,
        reason: `文件名在全项目中不唯一（可能匹配 ${ambiguousHits.map((h) => h.fileName).join('、')}），请改用完整规范名`,
      });
      continue;
    }

    if (!resolved) {
      unmatched.push(file);
      continue;
    }

    const shotKey = `${resolved.segIndex}:${resolved.segId}:${resolved.shotId}`;
    const bucket = candidatesByShot.get(shotKey);
    if (bucket) bucket.push({ file, shot: resolved });
    else candidatesByShot.set(shotKey, [{ file, shot: resolved }]);
  }

  const matched: FlowShotMatchItem<F>[] = [];
  for (const bucket of candidatesByShot.values()) {
    if (bucket.length === 1) {
      matched.push(bucket[0]);
    } else {
      const targetName = bucket[0].shot.fileName;
      for (const item of bucket) {
        duplicates.push({
          fileName: item.file.name,
          reason: `多个文件同时匹配到 ${targetName}，已跳过避免误覆盖`,
        });
      }
    }
  }

  matched.sort((a, b) => a.shot.segIndex - b.shot.segIndex || a.shot.shotIndex - b.shot.shotIndex);

  return { matched, unmatched, duplicates };
}

function inspectSegmentVoice(seg: ExplainerSegment, beatsCount: number): {
  status: 'ready' | 'missing' | 'outdated';
  issue?: string;
} {
  if (!seg.recordingAsset) {
    return { status: 'missing', issue: '尚未合成克隆配音' };
  }
  if (seg.recordingOutdated) {
    return { status: 'outdated', issue: '台词或节奏已变更，请重新合成克隆配音' };
  }
  const expectedWav = `seg_${seg.id}_rec.wav`;
  const isClonedWav = !seg.recordingHasVideo
    && Boolean(seg.voiceProvider)
    && seg.recordingAsset === expectedWav;
  if (!isClonedWav) {
    return { status: 'outdated', issue: '当前配音不是分句克隆 WAV，请重新合成声音' };
  }
  if (!matchesNarration(seg) || !seg.speechCues?.length || seg.speechCues.length !== beatsCount) {
    return { status: 'outdated', issue: '当前台词与分句配音不一致，请先保存并重配' };
  }
  return { status: 'ready' };
}

export function summarizeFlowStudio(
  project: Pick<ExplainerProject, 'segments' | 'previewAsset' | 'aspectRatio' | 'longForm'>,
): FlowStudioSummary {
  const aspectRatio: ExplainerAspectRatio = project.aspectRatio ?? '16:9';
  let voicedSegments = 0;
  let missingVoiceSegments = 0;
  let outdatedVoiceSegments = 0;
  let totalPlannedShots = 0;
  let exemptShots = 0;
  let alignedShots = 0;
  let warningShots = 0;
  let outdatedShots = 0;
  let missingShots = 0;

  const missingItems: FlowStudioMissingItem[] = [];
  const segmentSummaries: FlowStudioSegmentSummary[] = [];
  const allShots: FlowStudioShotEntry[] = [];

  for (let segIndex = 0; segIndex < project.segments.length; segIndex += 1) {
    const seg = project.segments[segIndex];
    const segOrder = String(segIndex + 1).padStart(2, '0');
    const flowLayout: FlowLayout = seg.flowLayout ?? 'auto';
    const beats = resolveSegmentBeats(seg);
    const voice = inspectSegmentVoice(seg, beats.length);

    if (voice.status === 'ready') {
      voicedSegments += 1;
    } else if (voice.status === 'missing') {
      missingVoiceSegments += 1;
      missingItems.push({
        kind: 'voice_missing',
        segId: seg.id,
        segOrder,
        segLabel: seg.label,
        message: `#${segOrder} ${seg.label}：尚未合成克隆配音`,
      });
    } else {
      outdatedVoiceSegments += 1;
      missingItems.push({
        kind: 'voice_outdated',
        segId: seg.id,
        segOrder,
        segLabel: seg.label,
        message: `#${segOrder} ${seg.label}：${voice.issue || '配音已过期，需重新合成'}`,
      });
    }

    const demoExempt = flowLayout === 'demo' && (
      seg.brollAsset
        ? seg.brollAsset === `seg_${seg.id}_broll.png` || seg.brollAsset === `seg_${seg.id}_broll.mp4`
        : Boolean(seg.cardTitle?.trim() && (seg.cardMetric?.trim() || seg.cardItems?.some(s => s.trim())))
    );
    const planned = planSegmentFlowShots(seg, segIndex, aspectRatio);
    totalPlannedShots += planned.length;

    const segEntries: FlowStudioShotEntry[] = [];

    for (const shot of planned) {
      if (project.longForm && flowLayout !== 'demo') {
        const direction = segIndex === 0 ? '开口就直视镜头，点明主题并自然发问。'
          : segIndex === project.segments.length - 1 ? '回应开场问题，邀请观众尝试，最后自然停顿。' : '';
        shot.prompt = '使用已确认的本人照片作为起始帧，从第一帧自然活动。' + direction + '\n' + shot.prompt;
      }
      const clip = seg.flowClips?.find((c) => c.shotId === shot.shotId);
      const stale = clip && (clip.outdated || voice.status !== 'ready' ||
        clip.beatStart !== shot.beatStart || clip.beatEnd !== shot.beatEnd ||
        clip.asset !== `seg_${seg.id}_flow_${shot.shotId}.mp4`);
      let status: FlowShotStatus;

      if (demoExempt) {
        status = 'exempt';
        exemptShots += 1;
      } else if (!clip) {
        status = voice.status === 'ready' ? 'missing' : 'needs_voice';
        missingShots += 1;
        missingItems.push({
          kind: 'shot_missing',
          segId: seg.id,
          segOrder,
          segLabel: seg.label,
          shotId: shot.shotId,
          fileName: shot.fileName,
          message: flowLayout === 'demo' ? `#${segOrder} ${seg.label} 需要上传录屏或截图` : voice.status === 'ready'
            ? `缺失镜头 ${shot.fileName}`
            : `待配音并导入 ${shot.fileName}`,
        });
      } else if (stale) {
        status = 'outdated';
        outdatedShots += 1;
        missingItems.push({
          kind: 'shot_outdated',
          segId: seg.id,
          segOrder,
          segLabel: seg.label,
          shotId: shot.shotId,
          fileName: shot.fileName,
          message: `镜头 ${shot.fileName} 已过期，请重新导入`,
        });
      } else if (clip.alignment?.status === 'warning') {
        status = 'warning';
        warningShots += 1;
      } else {
        status = 'aligned';
        alignedShots += 1;
      }

      const entry: FlowStudioShotEntry = {
        shot,
        clip,
        status,
        voiceStatus: voice.status,
        demoExempt,
      };
      segEntries.push(entry);
      allShots.push(entry);
    }

    segmentSummaries.push({
      segId: seg.id,
      segOrder,
      segLabel: seg.label,
      flowLayout,
      voiceStatus: voice.status,
      voiceIssue: voice.issue,
      demoExempt,
      shots: segEntries,
    });
  }

  const requiredShots = totalPlannedShots - exemptShots;
  const readyShots = alignedShots + warningShots;
  const importedShots = readyShots + outdatedShots;
  const canRender = project.segments.length > 0
    && missingVoiceSegments === 0
    && outdatedVoiceSegments === 0
    && missingShots === 0
    && outdatedShots === 0
    && missingItems.length === 0;
  const filmReady = canRender && project.previewAsset === 'flow_studio.mp4';

  return {
    totalSegments: project.segments.length,
    voicedSegments,
    missingVoiceSegments,
    outdatedVoiceSegments,
    totalPlannedShots,
    exemptShots,
    requiredShots,
    readyShots,
    importedShots,
    alignedShots,
    warningShots,
    outdatedShots,
    missingShots,
    missingItems,
    canRender,
    filmReady,
    segments: segmentSummaries,
    shots: allShots,
  };
}
