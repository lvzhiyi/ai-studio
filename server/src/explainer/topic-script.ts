import type { ExplainerSegment } from './explainer.types';

export const topicFirstPrompt = [
  '开头先用一句话说清本期主题、具体对象和要验证的能力。也可以直接抛出能独立表达主题的核心问题，例如“24GB 显存能跑 950 亿参数模型吗？”。首段不让观众猜题，不指着尚未介绍的左右画面，不提前揭晓。',
  '先给观众判断所需的线索。互动紧贴对应演示之前，只问一个能从下一段画面验证的问题，给观众时间判断。接着演示，再指出证据。没有可验证的对比就让观众跟做一步，不硬凑猜题。',
  '收尾先用演示证据回扣前面的问题，说明结论或判断条件，再顺势邀请观众试一步或分享自己的结果。不要生硬求赞、承诺资料或编造实测。',
].join('\n');

export function subjectOf(topic: string) {
  return topic.replace(/\s+/g, ' ').replace(/[。！？?!]+$/u, '').trim().slice(0, 36);
}

function isDemo(s: ExplainerSegment) {
  return s.visualType === 'screen_walkthrough' || s.visualType === 'screen_demo' || s.flowLayout === 'demo' ||
    (s.role === 'demo' && s.visualType !== 'chapter_bumper');
}

export function namesTopic(text: string, topic: string) {
  const lower = text.toLowerCase();
  const words = topic.toLowerCase().match(/[a-z0-9]{2,}|[\p{Script=Han}]+/gu) ?? [];
  return words.some(word => {
    if (!/\p{Script=Han}/u.test(word)) {
      return !/^(the|this|how|can|you|and|for|what|is|to|in|it|with|will)$/u.test(word) && lower.includes(word);
    }
    for (let i = 1; i < word.length; i++) {
      const pair = word.slice(i - 1, i + 1);
      if (!/如何|一个|我们|可以|这个|能否|怎么|什么|不能|能不|哪一/u.test(pair) && lower.includes(pair)) return true;
    }
    return false;
  });
}

export function invites(text: string) {
  return /先猜|猜猜|猜一猜|你猜|你来选|请你选|闭上眼|哪边|哪一?张|左边这个|右边这个|\b(guess|pick one|close your eyes|which (one|side))\b/iu.test(text);
}

function topicLine(topic: string, first: string) {
  const english = /[a-z]/i.test(first) && !/\p{Script=Han}/u.test(first);
  // 不猜译主题，不把中文标题塞进英语口播。
  if (english && /\p{Script=Han}/u.test(topic)) return '';
  if (/[?？]$/u.test(topic)) return topic;
  if (english) return 'Today we’re looking at ' + topic.replace(/[.!]$/u, '') + '.';
  return '这一期讲「' + topic.replace(/[。！]$/u, '') + '」。';
}

function availableId(segments: ExplainerSegment[], base: string) {
  let id = base;
  for (let i = 2; segments.some(s => s.id === id); i++) id = base + '_' + i;
  return id;
}

/** 只处理模型刚写出的稿件。beforeDemoId 是临时分镜指引，不进入工程或参与媒体绑定。 */
export function arrangeGeneratedScript(
  segments: ExplainerSegment[], rows: Record<string, unknown>[], topic: string, guided: boolean, flow: boolean, limit: number,
) {
  const first = segments[0];
  if (!first || !topic) return segments;
  const result = [...segments];
  const lead = first.narration.split(/[。！？!?]|\.\s/u)[0];
  const hasTopic = namesTopic(lead, topic) && !invites(lead);
  const intro = topicLine(topic, first.narration);
  const demos = segments.filter(isDemo);
  const claimed = new Set<string>();

  for (const [index, seg] of segments.entries()) {
    if (seg.role === 'cta' || isDemo(seg)) continue;
    // 正常的主题问题保留在片头。只处理独立互动句，或错误挤在主题句末尾的猜题。
    const match = /^([^。！？!?]*[。！]|.+?\.\s+)?([^。！？!?]+[？?])$/u.exec(seg.narration);
    const requested = rows[index]?.beforeDemoId;
    if (!match || (index > 0 && match[1]) || (index === 0 && !match[1] && hasTopic)) continue;
    const question = match[2];
    if (requested === undefined && !invites(question) && !/你觉得|你会选|你认为|do you think/iu.test(question)) continue;
    const target = requested === undefined
      ? demos.length === 1 ? demos[0] : undefined
      : demos.find(d => d.id === requested);
    if (!target || claimed.has(target.id) || (requested === undefined && seg.chapterId &&
        target.chapterId && target.chapterId !== seg.chapterId)) continue;
    const dest = result.indexOf(target);
    if (dest < 1) continue;
    if (index !== 0) {
      if (!guided) continue;
      result.splice(result.indexOf(seg), 1);
      result.splice(result.indexOf(target), 0, seg);
    } else {
      const opening = match[1] && (hasTopic || !intro) ? match[1].trim() : intro;
      if (!opening) continue;
      if (!guided) {
        // 固定 5 段或 9 段时借用演示前的价值段/转场，不能改变原模板的镜头数。
        const prior = result[dest - 1];
        if (prior === first || (prior.role !== 'value' && prior.visualType !== 'chapter_bumper') ||
            prior.narration.length + question.length + 1 > 400 || /[？?]/u.test(prior.narration)) continue;
        const joiner = /[a-z.?!]$/iu.test(prior.narration) ? ' ' : '';
        result[dest - 1] = { ...prior, narration: prior.narration + joiner + question };
      } else {
        if (result.length >= limit) continue;
        result.splice(dest, 0, {
          id: availableId(result, 'interaction'), role: 'value', label: '看线索做判断',
          narration: question, visualType: 'talking_full', chapterId: target.chapterId,
          ...(flow && { flowLayout: 'auto' }),
          speechBeats: first.speechBeats?.filter(b => b.text === question),
        });
      }
      result[0] = {
        ...first, label: '本期主题', narration: opening,
        speechBeats: first.speechBeats?.filter(b => b.text === opening),
      };
    }
    claimed.add(target.id);
  }

  // 无法定位对应演示时保留原句和画面。单段补写不按整片重排。
  if (result[0] === first && !hasTopic && intro && (segments.length > 1 || invites(lead))) {
    const combined = intro + (intro.endsWith('.') ? ' ' : '') + first.narration;
    if (!isDemo(first) && combined.length <= 400 && (!guided || result.length >= limit)) {
      result[0] = { ...first, label: '本期主题', narration: combined };
    } else if (result.length < limit) {
      result.unshift({
        id: availableId(result, 'topic'), role: 'hook', label: '本期主题', narration: intro,
        visualType: guided ? 'talking_full' : 'info_card', chapterId: first.chapterId,
        ...(flow && { flowLayout: 'presenter' }),
      });
    }
  }
  return result;
}
