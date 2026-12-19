import { BadRequestException } from '@nestjs/common';
import type { ExplainerProject, ExplainerSegment } from './explainer.types';
import { hasReadyClonedVoiceForFlow, isFlowSegmentDemoExempt, planSegmentFlowShots } from './flow-studio';
import { invites, namesTopic } from './topic-script';

export const LONG_FORM_MIN_SEC = 180;
export const LONG_FORM_PRESENTER_MIN_SEC = 40;
export const LONG_FORM_SCRIPT_SEC = 200;
export const LONG_FORM_PRESENTER_TARGET_SEC = 48;

/** 双轨自动版式可能因遮挡退为全屏演示，排镜时不把这段算进保底出镜时长。 */
export function isGuaranteedPresenter(seg: ExplainerSegment) {
  return seg.flowLayout === 'presenter' || seg.flowLayout === 'split' || seg.flowLayout === 'pip' ||
    ((!seg.flowLayout || seg.flowLayout === 'auto') && !seg.brollAsset);
}

function durationIssues(totalSec: number, presenterSec: number) {
  const issues: string[] = [];
  if (!Number.isFinite(totalSec) || totalSec < LONG_FORM_MIN_SEC) {
    issues.push('全片不足 180 秒，请补充操作、对照或结果解释');
  }
  if (!Number.isFinite(presenterSec) || presenterSec < LONG_FORM_PRESENTER_MIN_SEC) {
    issues.push('本人出镜不足 40 秒，请增加出镜讲解或点评');
  }
  return issues;
}

export function assertLongFormDuration(totalSec: number, presenterSec: number) {
  const issues = durationIssues(totalSec, presenterSec);
  if (issues.length) throw new BadRequestException(issues.join('。'));
}

function speaksToCamera(seg: ExplainerSegment | undefined, role: 'hook' | 'cta', originalAudio: boolean) {
  return seg?.role === role && (originalAudio || seg.visualType === 'talking_full') && seg.flowLayout === 'presenter';
}

function openingNamesQuestion(text: string, topic: string) {
  const lead = text.split(/[。！？!?]|\.\s/u)[0];
  const question = text.match(/[^。！？!?]+[?？]/u)?.[0].trim() ?? '';
  const guide = /看|测|验|比|试|对照|演示|操作|检查|观察|跟我|动手|实操|\b(watch|check|compare|try|test|look|see|show|measure|run)\b/iu;
  return namesTopic(lead, topic) && !invites(text) && question.length >= 4 &&
    !/^(准备好了吗|好奇吗|想知道吗|知道吗|你觉得呢|are you ready)[?？]$/iu.test(question) &&
    guide.test(text);
}

function closesWithAction(text: string) {
  // 允许同一句话用逗号连接结论和邀请。单独的关注、道别、提问都不能代替结论。
  const clauses = text.split(/[，,。！!？?；;]|\.\s/u).map(s => s.trim()).filter(Boolean);
  const invitation = /试试|试一|试下|也试|你来|你会|你选|你也|换成你的|请|动手|跟做|留言|评论|分享|告诉我|说说|晒出|贴出|聊聊|\b(try|share|tell me|comment|let me know|what would you|which would you)\b/iu;
  return clauses.length >= 2 && clauses[0].length >= 3 && !invitation.test(clauses[0]) &&
    clauses.slice(1).some(s => invitation.test(s) && !/点赞|关注|订阅|subscribe/iu.test(s));
}

function spokenLines(segment: ExplainerSegment | undefined, originalAudio: boolean): string[] {
  if (!segment) return [];
  if (!originalAudio || !segment.subtitles?.length) return [segment.narration];
  return [segment.narration, segment.subtitles.map(s => s.zh).join(''), segment.subtitles.map(s => s.en).join(' ')];
}

/** 配音完整后改按录音实测时长检查，最后以引擎测得的成片为准。 */
export function longFormScriptIssue(project: ExplainerProject): string | undefined {
  if (!project.longForm) return;
  const segments = project.segments;
  const first = segments[0];
  const last = segments.at(-1);
  const issues: string[] = [];
  const originalAudio = Boolean(project.delivery);
  if (!speaksToCamera(first, 'hook', originalAudio) || !spokenLines(first, originalAudio).some(text =>
    openingNamesQuestion(text, project.topic) || (originalAudio && openingNamesQuestion(text, project.title)))) {
    issues.push('第一段请用本人全屏出镜，开口点明主题、提出具体问题并引导观众观察，猜题放到演示前');
  }
  if (!speaksToCamera(last, 'cta', originalAudio) || !spokenLines(last, originalAudio).some(closesWithAction) ||
      (!originalAudio && (last?.speechBeats?.at(-1)?.pauseAfterMs ?? 0) < 1200)) {
    issues.push('末段请本人全屏出镜，先用结果回答问题，再邀请观众尝试或讨论，留出收尾停顿');
  }
  if (segments.some(s => s.flowLayout === 'demo' && !isFlowSegmentDemoExempt(s))) {
    issues.push('全屏演示需补齐录屏，或提供图卡标题和要点或读数');
  }
  let totalSec = 0;
  let presenterSec = 0;
  const measured = segments.length > 0 && segments.every(seg =>
    hasReadyClonedVoiceForFlow(seg).ok && (seg.recordingDurationSec ?? 0) > 0);
  for (const seg of segments) {
    // 不能让旧录音时码影响改稿的估时，也不能因已配音片段的语速变化阻断后续配音。
    const seconds = measured ? seg.recordingDurationSec! : planSegmentFlowShots({ ...seg, speechCues: undefined })
      .reduce((sum, shot) => sum + shot.targetDurationSec, 0);
    totalSec += seconds;
    if (isGuaranteedPresenter(seg)) presenterSec += seconds;
  }
  const shortage = durationIssues(Math.round(totalSec * 1e6) / 1e6, Math.round(presenterSec * 1e6) / 1e6);
  if (shortage.length) {
    issues.push((measured ? '配音实测' : '按稿估计') + '全片 ' + Math.floor(totalSec) + ' 秒，出镜 ' + Math.floor(presenterSec) + ' 秒。' + shortage.join('。'));
  }
  return issues.length ? issues.join('。') : undefined;
}

export function assertLongFormScript(project: ExplainerProject) {
  const issue = longFormScriptIssue(project);
  if (issue) throw new BadRequestException(issue);
}
