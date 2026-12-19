import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { assertLongFormDuration, assertLongFormScript, isGuaranteedPresenter } from './long-form';
import type {
  ExplainerAspectRatio,
  ExplainerProject,
  ExplainerSegment,
  FlowLayout,
  SpeechBeat,
} from './explainer.types';
import {
  FLOW_SHOT_MAX_CHARS,
  FLOW_SHOT_MAX_SEC,
  type FlowShotCue,
  buildVerifiedFlowExportClips,
  effectiveFlowBeats,
  flowShotAssetName,
  flowVoiceFingerprint,
  hasReadyClonedVoiceForFlow,
  isFlowSegmentDemoExempt,
  parseFlowLayout,
  planSegmentFlowShots,
} from './flow-studio';

export interface FlowAutoPlannedShot {
  segId: string;
  shotId: string;
  key: string;
  prompt: string;
  fileName: string;
  ready: boolean;
  durationSec: number;
}

const DIRECTION_BY_TONE: Record<SpeechBeat['tone'], string> = {
  question: '略微前倾，挑眉提问，停下来看镜头，给观众思考的时间',
  explain: '放松肩膀，目视镜头，像对一位朋友解释，语气平实，手势克制',
  action: '转头看向屏幕，示意下一步操作，再把视线转回镜头',
  reaction: '先看屏幕上的变化，再看观众，给出自然的即时反应',
  emphasis: '在关键字上放慢，用一次小幅手势强调，随后放松',
  closing: '直视镜头，轻轻点头，语气放松，最后自然停住',
};

function compactLength(text: string): number {
  return text.replace(/\s/g, '').length;
}

function formatSegmentTag(seg: Pick<ExplainerSegment, 'id' | 'label'>, segIndex: number): string {
  const order = segIndex + 1;
  const label = seg.label?.trim();
  return label ? `第 ${order} 段「${label}」（${seg.id}）` : `第 ${order} 段（${seg.id}）`;
}

function toneGestureForLayout(tone: SpeechBeat['tone'], flowLayout: FlowLayout): string {
  const sideLabel = flowLayout === 'left' ? '左侧' : flowLayout === 'right' || flowLayout === 'split' ? '右侧' : '';
  if (tone === 'action') {
    if (sideLabel) {
      return `自然抬手或转头示意画面${sideLabel}演示区，引导下一步操作，再把视线转回镜头`;
    }
    return '自然抬手并转头看向演示方向，示意下一步操作，再把视线转回镜头';
  }
  if (tone === 'reaction') {
    if (sideLabel) {
      return `先看向画面${sideLabel}演示区的变化，再转回镜头给出自然的即时反应`;
    }
    return '先看向演示画面变化，再转回镜头给出自然的即时反应';
  }
  return DIRECTION_BY_TONE[tone];
}

function buildPaceHint(charCount: number, durationSec: number, cues: FlowShotCue[]): string {
  const speechSec = cues.reduce((sum, cue) => sum + Math.max(0, cue.endSec - cue.startSec), 0);
  const rateBaseSec = speechSec >= 0.2 ? speechSec : Math.max(0.2, durationSec);
  const charsPerSec = charCount / rateBaseSec;

  let speedDesc: string;
  if (charsPerSec < 3.4) {
    speedDesc = '语速偏慢从容';
  } else if (charsPerSec > 5.0) {
    speedDesc = '语速稍快紧凑';
  } else {
    speedDesc = '语速平稳自然';
  }

  return `目标时长约 ${durationSec.toFixed(1)} 秒，共 ${charCount} 字，${speedDesc}（约每秒 ${charsPerSec.toFixed(1)} 字），请贴合配音语速与停顿节奏`;
}

function buildFlowAutoPrompt(params: {
  seg: ExplainerSegment;
  flowLayout: FlowLayout;
  beats: SpeechBeat[];
  cues: FlowShotCue[];
  line: string;
  charCount: number;
  durationSec: number;
  aspectRatio: ExplainerAspectRatio;
  longForm?: boolean;
  flowNativeVoice?: boolean;
}): string {
  const { seg, flowLayout, beats, cues, line, charCount, durationSec, aspectRatio } = params;
  const english = (params.flowNativeVoice || seg.subtitles?.length) && /[a-z]/i.test(line) && !/\p{Script=Han}/u.test(line);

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
    framing = '正面半身中景，人物居中，自然引导观众关注演示内容，手势自然入画';
  } else {
    framing = '正面半身中景，人物居中，手势自然入画';
  }

  const seenTones = new Set<SpeechBeat['tone']>();
  const gestureParts: string[] = [];
  for (const beat of beats) {
    const effectiveTone: SpeechBeat['tone'] = beat.tone !== 'closing' && /[？?]$/u.test(beat.text.trim())
      ? 'question' : beat.tone;
    if (seenTones.has(effectiveTone)) continue;
    seenTones.add(effectiveTone);
    gestureParts.push(seg.role === 'hook' && effectiveTone === 'explain' && beat === beats[0]
      ? '直视镜头，平实地交代本期主题和任务，双手自然放松'
      : toneGestureForLayout(effectiveTone, flowLayout));
  }

  if (flowLayout === 'left' && !gestureParts.some((part) => part.includes('左侧演示区'))) {
    gestureParts.push('讲到重点时自然抬手或转头示意画面左侧演示区，再把视线转回镜头');
  } else if (flowLayout === 'right' && !gestureParts.some((part) => part.includes('右侧演示区'))) {
    gestureParts.push('讲到重点时自然抬手或转头示意画面右侧演示区，再把视线转回镜头');
  } else if (flowLayout === 'demo') {
    gestureParts.push('简短过渡即可，眼神与手势自然把注意力引向演示画面');
  }

  // The dry cloned voice already exists. Do not quote the lines twice or prescribe the
  // script's estimated pauses when the speaker's measured pause differs.
  const pauses = cues.flatMap((cue, i) => {
    const gap = (cues[i + 1]?.startSec ?? durationSec) - cue.endSec;
    if (gap < 0.03) return [];
    const sec = Number(Math.max(0.1, gap).toFixed(1));
    return [`${beats.length === 1 ? '句末自然' : `第${i + 1}句后`}停顿约 ${sec} 秒`];
  });
  const pauseHint = pauses.length ? '；停顿提示：' + pauses.join('，') : '';
  const lead = Math.max(0, cues[0]?.startSec || 0);
  const paceHint = buildPaceHint(charCount, durationSec, cues);

  return [
    ...(params.longForm ? [`使用已选定的本人照片作为第一帧，人物从开场就自然活动，保持同一身份，不切换场景。${seg.role === 'hook' ? '开口直视镜头，点明本期主题并提出要验证的问题。' : ''}`] : []),
    `${aspectRatio}，沿用参考图人物、服装与灯光，安静的科技工作室，背景轻微虚化，固定机位，${framing}。`,
    ...(params.flowNativeVoice ? ['保留主持人现场原声，使用同一位讲者自然稳定的音色和口音，口型与声音同步，不加入旁白或其他人声。'] : []),
    `${gestureParts.join('；')}${pauseHint}。`,
    `约第 ${lead.toFixed(1)} 秒开口，只讲一遍。用自然${english ? '英语' : '普通话'}完整清晰地说：“${line}”。${paceHint}，说完后保持自然呼吸和眼神，安静到镜头结束。只保留清晰说话声，禁止配乐、字幕或任何画面文字。`,
  ].join('\n');
}

function computeAutoShotKey(input: {
  projectId: string;
  segId: string;
  shotId: string;
  beatStart: number;
  beatEnd: number;
  fileName: string;
  targetDurationSec: number;
  voiceFingerprint: string;
  prompt: string;
}): string {
  const payload = {
    v: 1,
    projectId: input.projectId,
    segId: input.segId,
    shotId: input.shotId,
    beatStart: input.beatStart,
    beatEnd: input.beatEnd,
    fileName: input.fileName,
    targetDurationSec: input.targetDurationSec,
    voiceFingerprint: input.voiceFingerprint,
    prompt: input.prompt,
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 20);
}

/** 付费提交和导出复用同一门槛。按实测音轨计时，不以目标片长或每次生成 8 秒推算。 */
export function assertLongFormTimings(project: ExplainerProject): void {
  if (!project.longForm) return;
  assertLongFormScript(project);
  let totalSec = 0;
  let presenterSec = 0;
  for (const [index, seg] of project.segments.entries()) {
    const duration = seg.recordingDurationSec;
    if (!hasReadyClonedVoiceForFlow(seg).ok || !duration || !Number.isFinite(duration) || duration <= 0) {
      throw new BadRequestException(`第 ${index + 1} 段缺少有效的实测配音时长，请先补齐配音。`);
    }
    let lastEnd = 0;
    for (const cue of seg.speechCues!) {
      if (!Number.isFinite(cue.startSec) || !Number.isFinite(cue.endSec)
        || cue.startSec < lastEnd || cue.endSec <= cue.startSec || cue.endSec > duration + .001) {
        throw new BadRequestException(`第 ${index + 1} 段分句时间轴与实测配音不符，请重新配音。`);
      }
      lastEnd = cue.endSec;
    }
    totalSec += duration;
    if (!isGuaranteedPresenter(seg)) continue;

    // 缺镜按实测需要规划。已导入的短镜头按原片可用时长扣减，过期或多余镜头不得补足缺口。
    const clips = new Map(seg.flowClips?.map(c => [c.shotId, c]));
    let available = duration;
    for (const shot of buildVerifiedFlowExportClips(seg, index)) {
      const source = clips.get(shot.shotId)!.durationSec;
      const usable = Number.isFinite(source) ? Math.max(0, source) : 0;
      // 原片按精确分句边界替换配音计划时长，含分屏和画中画。毫秒取整会误扣临界 40 秒。
      if (project.flowNativeVoice && !project.delivery) {
        const start = shot.beatStart === 0 ? 0 : seg.speechCues![shot.beatStart].startSec;
        const end = seg.speechCues![shot.beatEnd + 1]?.startSec ?? duration;
        const delta = usable - (end - start);
        available += delta;
        totalSec += delta;
      } else {
        const target = project.delivery && shot.beatStart === 0 && shot.beatEnd === seg.speechCues!.length - 1
          ? duration : shot.targetEndSec - shot.targetStartSec;
        available -= Math.max(0, target - usable);
      }
    }
    presenterSec += Math.max(0, available);
  }
  assertLongFormDuration(Number(totalSec.toFixed(6)), Number(presenterSec.toFixed(6)));
}

export function planAutoShots(project: ExplainerProject): FlowAutoPlannedShot[] {
  if (!project || !Array.isArray(project.segments) || project.segments.length === 0) {
    throw new Error('项目没有可规划的口播段落，请先生成或填写口播稿');
  }

  assertLongFormTimings(project);
  const aspectRatio: ExplainerAspectRatio = project.aspectRatio ?? '16:9';
  const result: FlowAutoPlannedShot[] = [];

  for (let segIndex = 0; segIndex < project.segments.length; segIndex += 1) {
    const seg = project.segments[segIndex];
    const segTag = formatSegmentTag(seg, segIndex);

    if (!seg.narration || !seg.narration.trim()) {
      throw new Error(`${segTag}：口播台词为空，请先补充台词并合成克隆配音`);
    }

    const voiceCheck = hasReadyClonedVoiceForFlow(seg);
    if (!voiceCheck.ok) {
      throw new Error(`${segTag}：${voiceCheck.reason}`);
    }

    if (isFlowSegmentDemoExempt(seg)) {
      continue;
    }

    const beats = effectiveFlowBeats(seg);
    const plannedShots = planSegmentFlowShots(seg, segIndex);
    const expectedFp = flowVoiceFingerprint(seg);
    const flowLayout = parseFlowLayout(seg.flowLayout) ?? 'auto';
    const clipByShotId = new Map((seg.flowClips ?? []).map((clip) => [clip.shotId, clip]));

    for (const shot of plannedShots) {
      const shotBeats = beats.slice(shot.beatStart, shot.beatEnd + 1);
      const line = shotBeats
        .map((beat) => beat.text.trim())
        .filter(Boolean)
        .join(project.flowNativeVoice && !/\p{Script=Han}/u.test(seg.narration) ? ' ' : '');
      const charCount = compactLength(line);

      if (charCount === 0) {
        throw new Error(`${segTag} 镜头 ${shot.shotId}：台词为空，请检查分句后重新配音`);
      }

      const clip = clipByShotId.get(shot.shotId);
      const expectedAsset = flowShotAssetName(seg.id, shot.shotId);
      const ready = Boolean(
        clip &&
          !clip.outdated &&
          clip.asset === expectedAsset &&
          clip.voiceFingerprint === expectedFp &&
          clip.beatStart === shot.beatStart &&
          clip.beatEnd === shot.beatEnd,
      );

      // 自动生成的单镜限制不适用于已同步且逐镜校验通过的原片。
      const oversizedReasons: string[] = [];
      if (shot.targetDurationSec > FLOW_SHOT_MAX_SEC) {
        oversizedReasons.push(`目标时长 ${shot.targetDurationSec.toFixed(1)} 秒超过单镜上限 ${FLOW_SHOT_MAX_SEC} 秒`);
      }
      if (charCount > FLOW_SHOT_MAX_CHARS) {
        oversizedReasons.push(`单句字数 ${charCount} 字超过单镜上限 ${FLOW_SHOT_MAX_CHARS} 字`);
      }
      if (oversizedReasons.length > 0 && !(project.delivery && ready)) {
        throw new Error(
          `${segTag} 镜头 ${shot.shotId} 过长（${oversizedReasons.join('，')}），无法生成单个 Flow 镜头，请将该句拆分为更短的句子后重新配音`,
        );
      }

      const prompt = buildFlowAutoPrompt({
        seg,
        flowLayout,
        beats: shotBeats,
        cues: shot.cues,
        line,
        charCount,
        durationSec: shot.targetDurationSec,
        aspectRatio,
        longForm: project.longForm,
        flowNativeVoice: project.flowNativeVoice,
      });

      const key = computeAutoShotKey({
        projectId: project.id,
        segId: seg.id,
        shotId: shot.shotId,
        beatStart: shot.beatStart,
        beatEnd: shot.beatEnd,
        fileName: shot.fileName,
        targetDurationSec: shot.targetDurationSec,
        voiceFingerprint: expectedFp,
        prompt,
      });

      result.push({
        segId: seg.id,
        shotId: shot.shotId,
        key,
        prompt,
        fileName: shot.fileName,
        ready,
        durationSec: shot.targetDurationSec,
      });
    }
  }

  return result;
}
