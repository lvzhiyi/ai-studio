import type { ExplainerSegment, ExplainerSubtitle } from './explainer-api';

const twoDigits = (value: number) => String(value).padStart(2, '0');

export function filmDuration(seconds: number): string {
  const tenths = Math.round(seconds * 10);
  return `${Math.floor(tenths / 600)}:${twoDigits(Math.floor(tenths / 10) % 60)}.${tenths % 10}`;
}

function timestamp(ms: number): string {
  const s = Math.floor(ms / 1000);
  return `${twoDigits(Math.floor(s / 3600))}:${twoDigits(Math.floor(s / 60) % 60)}:${twoDigits(s % 60)},${String(ms % 1000).padStart(3, '0')}`;
}

export function editSubtitle(cues: ExplainerSubtitle[], index: number, lang: 'zh' | 'en', text: string) {
  return cues.map((cue, i) => i === index ? { ...cue, [lang]: text } : cue);
}

// 保留段长的浮点精度，避免每段四舍五入后越到片尾偏差越大。
export function bilingualSrt(segments: Pick<ExplainerSegment, 'recordingDurationSec' | 'subtitles'>[]) {
  const blocks: string[] = [];
  let offset = 0;
  let previousEnd = 0;
  for (const { recordingDurationSec: duration, subtitles } of segments) {
    if (!duration || !Number.isFinite(duration) || duration < 0 || !subtitles?.length) return '';
    for (const cue of subtitles) {
      const start = Math.round((offset + cue.startSec) * 1000);
      const end = Math.round((offset + cue.endSec) * 1000);
      const zh = cue.zh.trim();
      const en = cue.en.trim();
      if (!zh || !en || !Number.isFinite(start) || !Number.isFinite(end)
        || cue.startSec < 0 || start < previousEnd || end <= start || end > Math.round((offset + duration) * 1000)) return '';
      blocks.push(`${blocks.length + 1}\n${timestamp(start)} --> ${timestamp(end)}\n${zh}\n${en}\n`);
      previousEnd = end;
    }
    offset += duration;
  }
  return blocks.join('\n');
}
