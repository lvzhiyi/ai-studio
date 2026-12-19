import type { ExplainerProject, ExplainerSegment, LiveMatch, LiveProduction, LiveTake } from './explainer.types';

export const WHOLE = '__whole';

export function editInputs(p: ExplainerProject) {
  return [p.aspectRatio, p.segments.map(s => [
    s.id, s.label, s.narration, s.cardTitle, s.cardItems, s.cardMetric, s.callout,
    s.visualType, s.screenTask, s.brollAsset,
  ])];
}

export function invalidateFilm(live: LiveProduction): LiveProduction {
  const takes = Object.fromEntries(Object.entries(live.takes).map(([slot, take]) => {
    const clean = { ...take };
    delete clean.matches;
    return [slot, clean];
  }));
  return { layout: live.layout, takes, ...(live.studio && { studio: true }) };
}

export const livePrompt = '真人轻录制。开头先用一句话交代产品是什么、为什么要试，再引出问题。' +
  '每段写成对着画面说的口语参考，允许即兴。cardItems 给 2–4 个可扫一眼的关键词，' +
  '包含画面中的专有名词、操作对象和有依据的数字，避免重复标题或给完整背稿。\n';

export function ownsLiveAsset(project: ExplainerProject, asset: string) {
  const live = project.live;
  return !!live && (live.filmAsset === asset ||
    Object.values(live.takes).some(take => take.asset === asset || take.sourceAsset === asset));
}

export function keywords(s: ExplainerSegment): string[] {
  const terms = [s.cardMetric, ...(s.cardItems ?? []), s.cardTitle, s.callout, s.label]
    .filter((x): x is string => !!x?.trim()).map(x => x.trim().slice(0, 36));
  return [...new Set(terms)].slice(0, 6);
}

// 实际发言可以跳段、倒序和换说法。按句查找匹配，忽略所有镜头共有的口头词。
function normalize(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/(兆字节|兆|mb)/gu, 'mb')
    .replace(/([零一二三四五六七八九两〇])点(?=[零一二三四五六七八九〇])/gu, '$1.')
    .replace(/[零一二三四五六七八九〇两]/gu, c => c === '两' ? '2' : c === '〇' ? '0' : String('零一二三四五六七八九'.indexOf(c)))
    .replace(/(?:大家|我们|这里|接下来|然后|这个|那个|一下|可以|你看|就是|其实|先看)/gu, '')
    .replace(/[\s，。！？、,?!：:()「」“”]/gu, '');
}

function terms(text: string): Set<string> {
  const all = new Set<string>();
  for (const part of normalize(text).match(/[a-z]+|\d+(?:\.\d+)?(?:mb|kb|gb|ms|秒|毫秒)?|[\p{Script=Han}]+/gu) || []) {
    if (/^[a-z\d]/.test(part)) {
      if (part.length >= 2) all.add(part);
    } else {
      for (let i = 1; i < part.length; i++) all.add(part.slice(i - 1, i + 1));
    }
  }
  return all;
}

function candidate(s: ExplainerSegment) {
  const tags = keywords(s);
  const hints = terms(tags.join('|'));
  const words = new Set([...hints, ...terms(s.narration + '|' + (s.screenTask || ''))]);
  const brollAsset = s.brollAsset && /^seg_[\w-]{1,32}_broll\.(png|mp4)$/.test(s.brollAsset) ? s.brollAsset : undefined;
  return { s, words, hints, tags, brollAsset };
}

export function matchLiveVisuals(take: LiveTake, segments: ExplainerSegment[], slot: string): LiveMatch[] {
  const options = segments.map(candidate);
  const occurrences = new Map<string, number>();
  for (const opt of options) for (const word of opt.words) occurrences.set(word, (occurrences.get(word) ?? 0) + 1);
  const matches: LiveMatch[] = [];
  for (const cue of take.cues) {
    const spoken = terms(cue.text);
    let best: typeof options[number] | undefined;
    let high = 0;
    for (const opt of options) {
      let score = 0;
      for (const word of spoken) {
        if (!opt.words.has(word)) continue;
        const specificity = /^[a-z\d]/.test(word) && word.length > 2 ? 2.6 : 1;
        score += (opt.hints.has(word) ? 1.65 : 1) * specificity / Math.sqrt(occurrences.get(word)!);
      }
      // 优先当前段已配的素材，但不能仅凭段号切画面。
      if (opt.s.id === slot) score *= 1.3;
      if (score > high) { high = score; best = opt; }
    }
    if (!best || high < 1.55) continue;
    const { s, brollAsset, tags } = best;
    // 没有演示文件时只强调确实说到的关键词，避免把预设文案里的数字当成实测。
    const keyword = tags.find(tag => tag.length >= 2 && tag.length <= 20 && normalize(cue.text).includes(normalize(tag)) && normalize(tag).length >= 2);
    if (!brollAsset && (!keyword || s.visualType === 'talking_full' || s.visualType === 'talking_head')) continue;
    const label = brollAsset ? s.label : keyword!;
    const last = matches.at(-1);
    const startSec = Math.max(0, cue.startSec - 0.08);
    const endSec = Math.min(take.durationSec, cue.endSec + 0.28, startSec + (brollAsset ? 8 : 3.5));
    if (last && last.label === label && last.brollAsset === brollAsset && startSec - last.endSec < 0.72) {
      last.endSec = Math.min(endSec, last.startSec + (brollAsset ? 9 : 4));
      continue;
    }
    if (endSec - startSec < 0.65 || (last && startSec - last.startSec < 1.1)) continue;
    if (last && startSec < last.endSec) last.endSec = startSec;
    matches.push({ label, startSec, endSec, ...(brollAsset && { brollAsset }) });
  }
  return matches;
}
