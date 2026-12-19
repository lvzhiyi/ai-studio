import type { ExplainerSegment } from './explainer-api';

export interface OpeningEdit {
  lead: string;
  invitation: string;
  before: string;
}

// 从台词和译文找主题。标题、操作备注里出现产品名不代表观众能听到它。
function speech(seg: ExplainerSegment) {
  return seg.narration + ' ' + (seg.subtitles?.map(c => c.zh).join('') ?? '');
}

function terms(text: string) {
  const words = text.normalize('NFKC').toLowerCase().match(/[a-z0-9]+|\p{Script=Han}+/gu) ?? [];
  const tokens = new Set<string>();
  for (const word of words) {
    if (/^[a-z0-9]/.test(word)) {
      if (word.length > 1 && !/^(ai|the|of|to|is|and|can|how|do|in|on|it|your|you|for|this|with|my|be|right|what|that|me|an|just|try|make|are|will|one|when|could|would|before|happens|listen|about)$/.test(word)) {
        tokens.add(word);
      }
    } else {
      for (let i = 1; i < word.length; i++) {
        const pair = word.slice(i - 1, i + 1);
        if (!/怎么|什么|如何|一个|到底|真的|能否|可以|你的|我们|能不|不能|这个|哪一/.test(pair)) tokens.add(pair);
      }
    }
  }
  return tokens;
}

function relevance(query: Set<string>, text: string) {
  let score = 0;
  for (const word of terms(text)) {
    if (query.has(word)) score += /^[a-z0-9]/.test(word) ? 3 : 1;
  }
  return score;
}

function invitesViewer(seg: ExplainerSegment) {
  return /先猜|猜猜|猜一猜|你猜|请你选|你来选|闭上眼|一起算|和我一起|先说说你的判断|\b(guess|guessing|close your eyes|you get to pick|make your call|try .{0,40}with me)\b/i.test(speech(seg));
}

function isDemo(seg: ExplainerSegment) {
  return seg.brollAsset || seg.role === 'demo' || seg.flowLayout === 'demo'
    || seg.visualType === 'screen_walkthrough' || seg.visualType === 'screen_demo';
}

export function canLead(seg: ExplainerSegment) {
  return seg.role !== 'cta' && seg.visualType !== 'chapter_bumper' && Boolean(seg.narration.trim());
}

/** 只有开头已经在邀请互动时才主动建议调序。找不到主题句时让作者选，绝不自动改稿。 */
export function suggestOpening(topic: string, segments: ExplainerSegment[], longForm = false): OpeningEdit {
  const first = segments[0];
  const unchanged = { lead: first?.id ?? '', invitation: '', before: '' };
  if (!first || !canLead(first)) return unchanged;
  if (longForm || !invitesViewer(first)) {
    // 已经点题的片子直接展示原有互动位置，不因打开审稿面板而移动镜头。
    let i = segments.findIndex((s, index) => index > 0 && canLead(s) && invitesViewer(s));
    if (i < 0) {
      i = segments.findIndex((s, index) => index > 0 && canLead(s) && segments[index + 1]
        && isDemo(segments[index + 1]) && /[?？]\s*$/.test(s.narration)
        && (/互动|提问|判断|竞猜|猜测/.test(s.label) || s.speechBeats?.at(-1)?.tone === 'question'));
    }
    return i > 0 && segments[i + 1] && canLead(segments[i + 1])
      ? { lead: first.id, invitation: segments[i].id, before: segments[i + 1].id } : unchanged;
  }
  const keywords = terms(topic);
  const candidates = segments.slice(1).filter(s => canLead(s) && !invitesViewer(s));
  const ranked = candidates.map((s, i) => {
    const matches = relevance(keywords, speech(s));
    // 主题往往紧跟在互动之后。避免把后段的追问、算式结果或买前建议移到片头。
    const continuation = /^(?:(?:so|and|but|wait|that|this|now|before)\b|所以|然后|等等|再看)/i.test(s.narration);
    const score = matches && (matches + Math.min(2, relevance(keywords, s.label))) / (1 + i / 8);
    return { s, score: continuation ? score / 3 : score };
  })
    .sort((a, b) => b.score - a.score);
  const best = ranked[0];
  if (!best?.score || best.score <= relevance(keywords, speech(first))) return unchanged;

  const request = terms(speech(first));
  const target = candidates.filter(s => s !== best.s && s.flowLayout !== 'pip' && isDemo(s))
    .map((s, i) => ({ s, score: relevance(request, speech(s) + ' ' + s.label) / (1 + i / 6) }))
    .sort((a, b) => b.score - a.score)[0];
  return target?.score
    ? { lead: best.s.id, invitation: first.id, before: target.s.id }
    : { ...unchanged, lead: best.s.id };
}

/** 只移动整段，字幕使用段内时间。镜头 ID、语气、原音和双轨素材始终一起移动。 */
export function arrangeOpening(segments: ExplainerSegment[], edit: OpeningEdit) {
  const lead = segments.find(s => s.id === edit.lead);
  if (!lead || !canLead(lead)) return segments;
  const next = segments.filter(s => s !== lead);
  if (edit.invitation || edit.before) {
    const question = next.find(s => s.id === edit.invitation);
    if (!question || !canLead(question)) return segments;
    next.splice(next.indexOf(question), 1);
    const anchor = next.findIndex(s => s.id === edit.before && canLead(s));
    if (anchor < 0) return segments;
    next.splice(anchor, 0, question);
  }
  next.unshift(lead);
  return next.every((s, i) => s === segments[i]) ? segments : next;
}
