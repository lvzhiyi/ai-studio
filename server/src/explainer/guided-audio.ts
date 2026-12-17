import { randomUUID } from 'node:crypto';
import type { SpeechBeat, SpeechCue } from './explainer.types';
import type { VolcengineTtsService } from './volcengine-tts.service';

export function pcm16MonoToWav(pcm: Buffer, sampleRate = 24000): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

const delivery: Record<SpeechBeat['tone'], [number, string]> = {
  question: [.96, '像在向一个朋友提问，语尾自然上扬，等他回答。'],
  action: [1, '边操作边说，干脆利落，读清楚操作对象。'],
  explain: [.98, '用自然的聊天语气解释，语速平稳。'],
  reaction: [1, '刚看到结果，带一点好奇，语气轻松。'],
  emphasis: [.92, '稍微放慢，强调这一句的关键差异。'],
  closing: [.94, '轻松地和朋友道别，句尾自然收住。'],
};

// v1 可能有额外 RIFF 块，不能假设采样数据总从第 44 字节开始。
function readSpeech(wav: Buffer) {
  const invalid = new Error('分句配音不是有效的单声道 PCM16 WAV，请检查音频格式');
  if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') throw invalid;
  let rate = 0;
  for (let pos = 12; pos + 8 <= wav.length;) {
    const kind = wav.toString('ascii', pos, pos + 4);
    const size = wav.readUInt32LE(pos + 4);
    const start = pos + 8;
    if (start + size > wav.length) throw invalid;
    if (kind === 'fmt ') {
      if (size < 16 || wav.readUInt16LE(start) !== 1 || wav.readUInt16LE(start + 2) !== 1 ||
          wav.readUInt16LE(start + 14) !== 16) throw invalid;
      rate = wav.readUInt32LE(start + 4);
    }
    if (kind === 'data' && rate >= 8000 && rate <= 96000 && size > 0 && size % 2 === 0) {
      // 仅去掉合成器在首尾添加的低电平空白，保留 30ms 边缘和句中呼吸。
      const samples = wav.subarray(start, start + size);
      let left = 0, right = size;
      while (left < size && Math.abs(samples.readInt16LE(left)) < 80) left += 2;
      while (right > left && Math.abs(samples.readInt16LE(right - 2)) < 80) right -= 2;
      if (left === right) throw new Error('分句配音未检测到人声，请检查音色');
      const pad = 2 * Math.round(rate * .03);
      return { rate, pcm: samples.subarray(Math.max(0, left - pad), right + pad) };
    }
    pos = start + size + (size % 2);
  }
  throw invalid;
}

export async function synthesizeBeats(
  service: Pick<VolcengineTtsService, 'synthesize'>, owner: string, beats: SpeechBeat[], baseSpeed: number,
) {
  const buffers: Buffer[] = [];
  const speechCues: SpeechCue[] = [];
  const sectionId = randomUUID();
  let sampleCount = 0, rate = 0;
  for (const { text, tone, pauseAfterMs } of beats) {
    const [factor, direction] = delivery[tone];
    const speedRatio = Math.max(.5, Math.round(baseSpeed * factor * 100) / 100);
    const speech = readSpeech(await service.synthesize(owner, text, { speedRatio, direction, sectionId }));
    if (rate && rate !== speech.rate) throw new Error('配音采样率发生变化，请重新合成本段');
    rate = speech.rate;
    const startSec = sampleCount / rate;
    sampleCount += speech.pcm.length / 2;
    speechCues.push({ text, tone, startSec, endSec: sampleCount / rate });
    const silence = Math.round(pauseAfterMs * rate / 1000);
    buffers.push(speech.pcm, Buffer.alloc(silence * 2));
    sampleCount += silence;
  }
  return { wav: pcm16MonoToWav(Buffer.concat(buffers), rate), speechCues };
}
