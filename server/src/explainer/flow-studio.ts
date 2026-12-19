import { createHash } from 'node:crypto';
import type {
  ExplainerPackClip,
  ExplainerProject,
  ExplainerSegment,
  FlowLayout,
  FlowShotClip,
  SpeechBeat,
} from './explainer.types';

export const FLOW_SHOT_MAX_SEC = 7.5;
export const FLOW_SHOT_MAX_CHARS = 38;
export const FLOW_STUDIO_PREVIEW_ASSET = 'flow_studio.mp4';
export const FLOW_SHOT_ID_RE = /^s[1-9]\d?$/;
export const FLOW_SHOT_ASSET_RE = /^seg_([a-zA-Z0-9_-]{1,32})_flow_(s[1-9]\d?)\.mp4$/;
export const VALID_FLOW_LAYOUTS: ReadonlySet<FlowLayout> = new Set([
  'auto',
  'presenter',
  'split',
  'pip',
  'left',
  'right',
  'demo',
]);

export interface FlowShotCue {
  startSec: number;
  endSec: number;
  tone: SpeechBeat['tone'];
}

export interface PlannedFlowShot {
  shotIndex: number;
  shotId: string;
  beatStart: number;
  beatEnd: number;
  targetStartSec: number;
  targetEndSec: number;
  targetDurationSec: number;
  cues: FlowShotCue[];
  fileName: string;
}

export interface FlowExportClipPayload {
  shotId: string;
  shotIndex: number;
  beatStart: number;
  beatEnd: number;
  asset: string;
  targetStartSec: number;
  targetEndSec: number;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function compactLength(text: string): number {
  return text.replace(/\s/g, '').length;
}

export function parseFlowLayout(value: unknown): FlowLayout | undefined {
  return typeof value === 'string' && VALID_FLOW_LAYOUTS.has(value as FlowLayout)
    ? (value as FlowLayout)
    : undefined;
}

/** 仅保存引擎实际合成的连续版式区间。缺少时间轴的旧预览不推算出镜秒数。 */
export function renderedFlowTimeline(clips?: ExplainerPackClip[]): ExplainerProject['flowTimeline'] {
  if (!clips?.length) return;
  const result = [];
  let offset = 0;
  for (const { segId, startSec: clipStart, durationSec, flowTimeline } of clips) {
    if (!flowTimeline?.length || !Number.isFinite(clipStart) || !Number.isFinite(durationSec)
      || Math.abs(offset - clipStart) > .001) return;
    let previous = 0;
    for (const { startSec, endSec, mode } of flowTimeline) {
      const layout = parseFlowLayout(mode);
      if (!layout || layout === 'auto' || startSec !== previous || !Number.isFinite(endSec) || endSec <= startSec) return;
      result.push({ segId, mode: layout, startSec: offset + startSec, endSec: offset + endSec });
      previous = endSec;
    }
    if (Math.abs(previous - durationSec) > .001) return;
    offset += previous; // 引擎的分镜起点仅保留三位小数，段内时间仍有完整精度。
  }
  return result;
}

export function isValidFlowShotId(shotId: string): boolean {
  return FLOW_SHOT_ID_RE.test(shotId);
}

export function flowShotAssetName(segId: string, shotId: string): string {
  return `seg_${segId}_flow_${shotId}.mp4`;
}

export function isValidRecordingAsset(segId: string, asset: string): boolean {
  return asset === `seg_${segId}_rec.wav` || asset === `seg_${segId}_rec.mp4`;
}

export function isValidBrollAsset(segId: string, asset: string): boolean {
  return asset === `seg_${segId}_broll.png` || asset === `seg_${segId}_broll.mp4`;
}

export function matchesSpeechBeats(seg: Pick<ExplainerSegment, 'narration' | 'speechBeats'>): boolean {
  if (!seg.speechBeats?.length) return false;
  return (
    seg.speechBeats.map((b) => b.text).join('').replace(/\s/g, '') ===
    (seg.narration ?? '').replace(/\s/g, '')
  );
}

export function effectiveFlowBeats(seg: Pick<ExplainerSegment, 'role' | 'narration' | 'speechBeats'>): SpeechBeat[] {
  if (matchesSpeechBeats(seg)) {
    return seg.speechBeats!;
  }
  return [
    {
      text: seg.narration ?? '',
      tone: seg.role === 'cta' ? 'closing' : 'explain',
      pauseAfterMs: 0,
    },
  ];
}

export function planSegmentFlowShots(
  seg: Pick<
    ExplainerSegment,
    'id' | 'role' | 'narration' | 'speechBeats' | 'speechCues' | 'recordingOutdated' | 'recordingDurationSec'
  >,
  segIndex = 0,
): PlannedFlowShot[] {
  const beats = effectiveFlowBeats(seg);
  const n = beats.length;
  const hasRealTiming =
    !seg.recordingOutdated &&
    Array.isArray(seg.speechCues) &&
    seg.speechCues.length === n;

  const starts: number[] = new Array(n);
  const ends: number[] = new Array(n);
  const durs: number[] = new Array(n);
  const chars: number[] = new Array(n);

  let cursor = 0;
  for (let i = 0; i < n; i++) {
    chars[i] = compactLength(beats[i].text);
    if (hasRealTiming) {
      const cue = seg.speechCues![i];
      // 首镜从时间零开始，不能漏算开口前的留白。
      const start = i === 0 ? 0 : cue.startSec;
      const end =
        i + 1 < n
          ? seg.speechCues![i + 1].startSec
          : Math.max(cue.endSec, seg.recordingDurationSec ?? cue.endSec);
      starts[i] = start;
      ends[i] = end;
      durs[i] = Math.max(0.2, end - start);
    } else {
      const dur = Math.max(0.8, chars[i] / 4.2 + (beats[i].pauseAfterMs ?? 0) / 1000);
      starts[i] = cursor;
      ends[i] = cursor + dur;
      durs[i] = dur;
      cursor += dur;
    }
  }

  const groups: Array<{ beatStart: number; beatEnd: number }> = [];
  let groupStart = 0;
  let accDur = 0;
  let accChars = 0;
  for (let i = 0; i < n; i++) {
    if (i === groupStart) {
      accDur = durs[i];
      accChars = chars[i];
      continue;
    }
    if (accDur + durs[i] <= FLOW_SHOT_MAX_SEC && accChars + chars[i] <= FLOW_SHOT_MAX_CHARS) {
      accDur += durs[i];
      accChars += chars[i];
    } else {
      groups.push({ beatStart: groupStart, beatEnd: i - 1 });
      groupStart = i;
      accDur = durs[i];
      accChars = chars[i];
    }
  }
  groups.push({ beatStart: groupStart, beatEnd: n - 1 });

  const segOrder = String(segIndex + 1).padStart(2, '0');
  return groups.map(({ beatStart, beatEnd }, shotIndex) => {
    const shotId = `s${shotIndex + 1}`;
    const targetStartSec = round3(shotIndex === 0 ? 0 : starts[beatStart]);
    const rawTargetEndSec = ends[beatEnd];
    const targetEndSec = round3(Math.max(targetStartSec + 0.2, rawTargetEndSec));
    const targetDurationSec = round3(targetEndSec - targetStartSec);

    const cues: FlowShotCue[] = [];
    for (let k = beatStart; k <= beatEnd; k++) {
      if (hasRealTiming) {
        const cue = seg.speechCues![k];
        const relStart = round3(Math.max(0, cue.startSec - targetStartSec));
        const relEnd = round3(Math.min(targetDurationSec, Math.max(relStart, cue.endSec - targetStartSec)));
        cues.push({ startSec: relStart, endSec: relEnd, tone: cue.tone });
      } else {
        const speechDur = Math.max(0.2, durs[k] - (beats[k].pauseAfterMs ?? 0) / 1000);
        const relStart = round3(Math.max(0, starts[k] - targetStartSec));
        const relEnd = round3(Math.min(targetDurationSec, Math.max(relStart, relStart + speechDur)));
        cues.push({ startSec: relStart, endSec: relEnd, tone: beats[k].tone });
      }
    }

    return {
      shotIndex,
      shotId,
      beatStart,
      beatEnd,
      targetStartSec,
      targetEndSec,
      targetDurationSec,
      cues,
      fileName: `${segOrder}_${seg.id}_${shotId}.mp4`,
    };
  });
}

export function flowVoiceFingerprint(
  seg: Pick<
    ExplainerSegment,
    | 'recordingAsset'
    | 'recordingDurationSec'
    | 'voiceProvider'
    | 'voiceModelKey'
    | 'voiceSpeedRatio'
    | 'narration'
    | 'speechBeats'
    | 'speechCues'
  >,
): string {
  const payload = {
    recordingAsset: seg.recordingAsset ?? null,
    recordingDurationSec: seg.recordingDurationSec ?? null,
    voiceProvider: seg.voiceProvider ?? null,
    voiceModelKey: seg.voiceModelKey ?? null,
    voiceSpeedRatio: seg.voiceSpeedRatio ?? null,
    narration: seg.narration ?? '',
    speechBeats: seg.speechBeats
      ? seg.speechBeats.map((b) => ({ text: b.text, tone: b.tone, pauseAfterMs: b.pauseAfterMs }))
      : null,
    speechCues: seg.speechCues
      ? seg.speechCues.map((c) => ({
          text: c.text,
          tone: c.tone,
          startSec: c.startSec,
          endSec: c.endSec,
        }))
      : null,
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function cloneFlowClips(clips: FlowShotClip[]): FlowShotClip[] {
  return clips.map((clip) => ({
    ...clip,
    ...(clip.alignment ? { alignment: { ...clip.alignment } } : {}),
  }));
}

export function markFlowClipsOutdated(clips: FlowShotClip[] | undefined): FlowShotClip[] | undefined {
  if (!clips?.length) return undefined;
  return clips.map((clip) => ({
    ...clip,
    ...(clip.alignment ? { alignment: { ...clip.alignment } } : {}),
    outdated: true,
  }));
}

export function isFlowSegmentDemoExempt(
  seg: Pick<ExplainerSegment, 'id' | 'flowLayout' | 'brollAsset' | 'cardTitle' | 'cardItems' | 'cardMetric'>,
): boolean {
  // A titled full-screen graphic already has everything the compositor will use.
  if (seg.flowLayout !== 'demo') return false;
  if (seg.brollAsset) return isValidBrollAsset(seg.id, seg.brollAsset);
  return Boolean(seg.cardTitle?.trim() && (seg.cardMetric?.trim() || seg.cardItems?.some(s => s.trim())));
}

export function hasReadyClonedVoiceForFlow(seg: ExplainerSegment): { ok: true } | { ok: false; reason: string } {
  if (seg.recordingOutdated) {
    return { ok: false, reason: '台词或节奏已变化，请先重新合成克隆配音' };
  }
  if (seg.recordingAsset !== `seg_${seg.id}_rec.wav` || seg.recordingHasVideo || !seg.voiceProvider) {
    return { ok: false, reason: '缺少有效的分句克隆配音（WAV）' };
  }
  if (!matchesSpeechBeats(seg) || !seg.speechCues?.length || seg.speechCues.length !== seg.speechBeats?.length) {
    return { ok: false, reason: '缺少与分句一致的讲解时间轴（speechCues）' };
  }
  return { ok: true };
}

export function ownsFlowShotAsset(project: ExplainerProject, asset: string): boolean {
  const match = FLOW_SHOT_ASSET_RE.exec(asset);
  if (!match) return false;
  const [, segId, shotId] = match;
  const seg = project.segments.find((s) => s.id === segId);
  if (!seg?.flowClips?.length) return false;
  return seg.flowClips.some((clip) => clip.shotId === shotId && clip.asset === asset);
}

export function buildVerifiedFlowExportClips(seg: ExplainerSegment, segIndex: number): FlowExportClipPayload[] {
  if (!seg.flowClips?.length) return [];
  const voiceCheck = hasReadyClonedVoiceForFlow(seg);
  if (!voiceCheck.ok) return [];
  const planned = planSegmentFlowShots(seg, segIndex);
  const expectedFp = flowVoiceFingerprint(seg);
  const byShotId = new Map(seg.flowClips.map((c) => [c.shotId, c]));
  const out: FlowExportClipPayload[] = [];
  for (const shot of planned) {
    const clip = byShotId.get(shot.shotId);
    const expectedAsset = flowShotAssetName(seg.id, shot.shotId);
    if (
      !clip ||
      clip.outdated ||
      clip.asset !== expectedAsset ||
      clip.voiceFingerprint !== expectedFp ||
      clip.beatStart !== shot.beatStart ||
      clip.beatEnd !== shot.beatEnd
    ) {
      continue;
    }
    out.push({
      shotId: shot.shotId,
      shotIndex: shot.shotIndex,
      beatStart: shot.beatStart,
      beatEnd: shot.beatEnd,
      asset: expectedAsset,
      targetStartSec: shot.targetStartSec,
      targetEndSec: shot.targetEndSec,
    });
  }
  return out;
}
