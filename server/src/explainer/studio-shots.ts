import type { ExplainerSegment, LiveCue, LiveMatch, LiveTake } from './explainer.types';
import { keywords, WHOLE } from './live-edit';

// 只比较实说内容和分镜，切点始终来自处理片的时间轴。
function normalize(text: string) {
  return text.normalize('NFKC').toLowerCase()
    .replace(/兆字节|兆/gu, 'mb')
    .replace(/([零一二三四五六七八九〇两])点(?=[零一二三四五六七八九〇])/gu, '$1.')
    .replace(/[零一二三四五六七八九〇两]/gu, n => n === '两' ? '2' : n === '〇' ? '0' : String('零一二三四五六七八九'.indexOf(n)))
    .replace(/\s|其实|那个|这个/g, '');
}

function words(clean: string) {
  const tokens = new Set<string>();
  for (const part of clean.match(/[a-z]+|\d+(?:\.\d+)*(?:mb|kb|gb|ms|毫秒|厘米|米|秒)?|[\p{Script=Han}]+/gu) ?? []) {
    if (/^[a-z\d]/.test(part)) tokens.add(part);
    else for (let i = 1; i < part.length; i++) tokens.add(part.slice(i - 1, i + 1));
  }
  return tokens;
}

function similarities(cues: LiveCue[], scenes: ExplainerSegment[]) {
  const texts = scenes.map(s => normalize([s.narration, s.screenTask, ...keywords(s)].join('|')));
  const documents = texts.map(words);
  const occurrence = new Map<string, number>();
  for (const doc of documents) for (const term of doc) occurrence.set(term, (occurrence.get(term) ?? 0) + 1);
  return cues.map(cue => {
    const text = normalize(cue.text).replace(/[。？！,!?，]/g, '');
    const spoken = words(text);
    return documents.map((doc, j) => {
      if (text.length >= 4 && texts[j].includes(text)) return 1;
      let weight = 0, hits = 0;
      for (const term of spoken) {
        if (!doc.has(term)) continue;
        hits++;
        weight += 1 / Math.sqrt(occurrence.get(term)!);
      }
      if (hits >= 4 && hits >= spoken.size * 0.8) return 1;
      return weight / Math.max(2, spoken.size);
    });
  });
}

// 中段出镜保留一组完整的短句。片尾仅在长句或连续两句明确指向同一已展示画面时切回。
function trimPresenter(shots: LiveMatch[], cues: LiveCue[], scores: number[][], scenes: ExplainerSegment[]) {
  for (let j = 0; j < shots.length; j++) {
    const host = shots[j];
    if (host.brollAsset) continue;
    const next = shots[j + 1];
    const from = host.startSec + 2;
    const until = host.startSec + 5.5;
    if (next && host.endSec > until) {
      const end = cues.filter(c => c.endSec >= from && c.endSec <= until).at(-1);
      if (end) {
        const following = cues.find(c => c.startSec >= end.endSec);
        next.startSec = host.endSec = Math.min(end.endSec + 0.24, following?.startSec ?? Infinity, host.endSec);
      }
    } else if (!next) {
      const seen = new Set(shots.map(s => s.brollAsset));
      for (let i = 1; i < cues.length; i++) {
        const cut = cues[i].startSec;
        if (cut < from || cut > host.endSec - 1.5) continue;
        const long = words(normalize(cues[i].text)).size >= 4;
        const candidates = scenes.filter((s, k) => asset(s) && seen.has(s.brollAsset) &&
          ((long && scores[i][k] === 1) || (scores[i][k] >= 0.6 && scores[i + 1]?.[k] >= 0.6)));
        if (candidates.length !== 1) continue;
        shots.push(shot(candidates[0], cut, host.endSec));
        host.endSec = cut;
        break;
      }
    }
  }
}

// 单调动态规划。整段按讲解顺序推进，允许跳过没讲的分镜。弱匹配时参考各段稿长，
// 有明确口述证据时则以内容为准。用前缀最大值给跨镜头转移降到 O(字幕数 × 分镜数)。
function align(scores: number[][], lengths: number[]): number[] {
  const total = lengths.reduce((a, b) => a + b, 0);
  const mean = scores.length / lengths.length;
  const change = 0.2 + 0.14 * Math.log1p(mean);
  const weakPrior = Math.min(0.25, Math.max(0.06, 1.5 / mean));
  const edges = [0], skip = [0];
  for (const [j, n] of lengths.entries()) {
    const share = n / total;
    edges.push(edges[j] + share);
    skip.push(skip[j] + change * 0.45 * Math.min(1.5, share * lengths.length));
  }
  const path: number[][] = [];
  let last = lengths.map((_, j) => -skip[j]);
  for (const [i, row] of scores.entries()) {
    const previous: number[] = [];
    const low = Math.min(...row);
    const confidence = Math.min(1, (Math.max(...row) - low) * 4);
    const prior = weakPrior + (0.04 - weakPrior) * confidence;
    const t = (i + 0.5) / scores.length;
    let best = -Infinity, bestIndex = 0;
    last = row.map((match, j) => {
      const distance = Math.max(0, edges[j] - t, t - edges[j + 1]);
      const scale = Math.max(lengths[j] / total, 1 / lengths.length) / 2;
      // 没有新证据的短停顿尽量停留在当前镜头。
      const jump = best - skip[j] - change * (1 + 0.25 * (1 - Math.min(1, (match - low) * 4)));
      previous.push(jump > last[j] ? bestIndex : j);
      const candidate = last[j] + skip[j + 1];
      if (candidate >= best) { best = candidate; bestIndex = j; }
      return Math.max(jump, last[j]) + match + prior * Math.exp(-distance / scale);
    });
    path.push(previous);
  }
  last = last.map((score, j) => score + skip[j + 1]);
  let scene = last.indexOf(Math.max(...last));
  const plan: number[] = [];
  for (let i = path.length - 1; i >= 0; i--) {
    plan[i] = scene;
    scene = path[i][scene];
  }
  return plan;
}

function asset(s: ExplainerSegment) {
  return s.brollAsset && /^seg_[\w-]{1,32}_broll\.(png|mp4)$/.test(s.brollAsset) ? s.brollAsset : undefined;
}

function presenter(s: ExplainerSegment) {
  return s.visualType === 'talking_head' || s.visualType === 'talking_full';
}

function shot(s: ExplainerSegment | undefined, startSec: number, endSec: number): LiveMatch {
  const brollAsset = s && asset(s);
  return { startSec, endSec, label: s?.label.trim() || '演播室出镜', ...(brollAsset && { brollAsset }) };
}

/** 演播室的时间轴必须完整覆盖整条录像。没有素材的普通提示卡不触发出镜。 */
export function planStudioShots(take: LiveTake, segments: ExplainerSegment[], slot: string): LiveMatch[] {
  const duration = take.durationSec;
  if (!(duration > 0)) return [];
  const firstDemo = segments.find(asset);
  if (slot !== WHOLE) {
    const index = segments.findIndex(s => s.id === slot);
    const current = segments[index];
    const fallback = segments.slice(0, Math.max(index, 0)).reverse().find(asset) ?? firstDemo;
    return [shot(current && (presenter(current) || asset(current)) ? current : fallback, 0, duration)];
  }
  if (!firstDemo) return [shot(undefined, 0, duration)];
  const scenes = segments.filter(s => asset(s) || presenter(s));
  const cues = take.cues.filter(c => c.startSec >= 0 && c.startSec < duration && c.endSec > c.startSec)
    .sort((a, b) => a.startSec - b.startSec);
  if (!cues.length) return [shot(firstDemo, 0, duration)];
  const scores = similarities(cues, scenes);
  const alignment = align(scores, scenes.map(s => Math.max(8, s.narration.length)));
  const shots: LiveMatch[] = [];
  for (const [i, index] of alignment.entries()) {
    const s = scenes[index];
    const previous = shots.at(-1);
    if (previous && previous.brollAsset === asset(s)) continue;
    if (!asset(s) && !scores[i][index]) continue;
    if (previous && !scores[i][index] && cues[i].endSec - cues[i].startSec < 0.8) continue;
    const start = previous ? Math.max(cues[i].startSec - 0.15, 0) : 0;
    if (previous) {
      if (start <= previous.startSec) continue;
      previous.endSec = start;
    }
    shots.push(shot(s, start, duration));
  }
  if (!shots.length) return [shot(firstDemo, 0, duration)];
  trimPresenter(shots, cues, scores, scenes);
  return shots;
}
