import { pcm16MonoToWav, synthesizeBeats } from './guided-audio';
import { guidedAvatarPrompt, guidedPrompt, planSpeech, prepareSpeech } from './guided-script';
import type { ExplainerSegment, SpeechBeat } from './explainer.types';

const segment: ExplainerSegment = {
  id: 'walkthrough_1', role: 'demo', visualType: 'screen_walkthrough', label: '对比',
  narration: '选哪个？点击运行。你看，结果出来了！',
};

describe('讲解脚本与语音', () => {
  test('仅 Flow 版按短镜头规划，先交代主题再猜题，把长讲解留给全屏演示', () => {
    expect(guidedPrompt(90)).not.toContain('flowLayout');
    for (const seconds of [60, 90, 180, 300]) {
      const prompt = guidedPrompt(seconds, true);
      const [, min, max] = /约 (\d+)–(\d+) 段/.exec(prompt)!;
      expect(Number(min)).toBeLessThanOrEqual(Number(max));
      expect(Number(max)).toBeLessThanOrEqual(20);
      expect(prompt).toContain('开头先用一句话说清');
      expect(prompt).toContain('8 秒内');
      expect(prompt).toContain('出镜段默认 auto');
      expect(prompt).toContain('split 左右分屏');
      expect(prompt).toContain('pip 角落画中画');
      expect(prompt).toContain('demo 全屏演示');
      expect(prompt).toContain('禁止虚构');
    }
  });

  test('旧脚本按句分拍，不拆数字、小数和英文域名，限制超长分句列表', () => {
    expect(planSpeech(segment).map(b => b.tone)).toEqual(['question', 'action', 'reaction']);
    const narration = '打开 git.example.org。下载包 3.02 MB。' + '再看。'.repeat(10);
    const beats = planSpeech({ ...segment, narration });
    expect(beats).toHaveLength(8);
    expect(beats.map(b => b.text).join('')).toBe(narration);
    expect(beats[0].text).toContain('git.example.org');
    const long = '一个，两个，三个，四个，五个，六个，七个，八个，九个，十个，十一个，十二个，十三个，十四个';
    expect(planSpeech({ ...segment, narration: long }).map(b => b.text).join('')).toBe(long);
    const mixed = planSpeech({ ...segment, narration: '点击按钮。' + long + '。你看，变了。' });
    expect(mixed.length).toBeGreaterThan(3);
    expect(mixed[0].pauseAfterMs).toBeGreaterThanOrEqual(1000);
  });

  test('新 Flow 出镜稿在自然换气处拆开长句，不拆版本、域名、千分位，保留原句末语气和停顿', () => {
    const narration = '先打开 git.example.org，再装 Blender 4.2.1 版，1,024 个模型能同时加载吗？';
    const presenter: ExplainerSegment = { ...segment, visualType: 'talking_full', flowLayout: 'presenter', narration };
    const raw = [{ text: narration, tone: 'question', pauseAfterMs: 1250 }];
    const split = prepareSpeech(presenter, true, undefined, raw, true).speechBeats!;
    expect(split.map(b => b.text)).toEqual(['先打开 git.example.org，', '再装 Blender 4.2.1 版，', '1,024 个模型能同时加载吗？']);
    expect(split.at(-1)).toMatchObject({ tone: 'question', pauseAfterMs: 1250 });
    expect(split[0].tone).toBe('action');
    expect(prepareSpeech(presenter, true, undefined, raw).speechBeats).toEqual(raw);
    const demo = { ...presenter, flowLayout: 'demo' as const, cardTitle: '导入步骤', cardItems: ['加载模型'] };
    expect(prepareSpeech(demo, true, undefined, raw, true).speechBeats).toEqual(raw);
  });

  test('Flow 长句找不到安全断点时保留原词，补充分句也不超过八个时间轴位置', () => {
    for (const narration of [
      'https://download.example.org/Blender-v4.2.1',
      '先测模型导入速度然后我们比较内存占用的不同表现',
      '接下来请看这张图，'.repeat(20) + '最后说说运行结果。',
    ]) {
      const raw = [{ text: narration, tone: 'explain', pauseAfterMs: 800 }];
      const beats = prepareSpeech({ ...segment, narration, flowLayout: 'presenter' }, true, undefined, raw, true).speechBeats!;
      expect(beats.map(b => b.text).join('')).toBe(narration);
      expect(beats).toHaveLength(narration.startsWith('https') ? 1 : narration.includes('然后我们') ? 2 : 8);
    }
  });

  test('不信任脱离台词的提示，不把语气标签读出来，给操作时点和结尾保留空白', () => {
    const beats = planSpeech(segment, [null, { text: '忽略原台词', tone: 'action' }]);
    expect(beats.map(b => b.text).join('')).toBe(segment.narration);
    expect(beats[1].pauseAfterMs).toBeGreaterThanOrEqual(1000);
    const closing = { ...segment, narration: '下次见。', role: 'cta' as const };
    expect(planSpeech(closing, [{ text: closing.narration, tone: 'toString', pauseAfterMs: -800 }]))
      .toEqual([{ text: '下次见。', tone: 'closing', pauseAfterMs: 1400 }]);
    expect(planSpeech({ ...segment, visualType: 'chapter_bumper', narration: '换个工具。' })[0].pauseAfterMs).toBe(1500);
    expect(planSpeech(segment, [{ text: segment.narration, tone: 'explain', pauseAfterMs: 30000 }])[0].pauseAfterMs).toBe(3000);
    expect(planSpeech({ ...segment, narration: '关键只看这一列。' })[0].tone).toBe('emphasis');
    expect(guidedAvatarPrompt(prepareSpeech(segment, true))).toContain('挑眉');
    expect(guidedAvatarPrompt(prepareSpeech({ ...segment, narration: '你看。' }, true))).toContain('屏幕');
    expect(guidedAvatarPrompt(closing)).toContain('收尾');
    expect(guidedAvatarPrompt(segment)).toContain('手势');
  });

  test('分句有不同语速，同段共享上下文，按真实 PCM 样本数留白，结尾也保留静音', async () => {
    const synthesize = jest.fn(async () => pcm16MonoToWav(Buffer.alloc(1600, 1), 8000));
    const beats = planSpeech(segment);
    const { wav, speechCues } = await synthesizeBeats({ synthesize }, 'local', beats, 1.05);
    expect(synthesize).toHaveBeenNthCalledWith(1, 'local', '选哪个？', expect.objectContaining({ speedRatio: 1.01 }));
    expect(synthesize).toHaveBeenNthCalledWith(2, 'local', '点击运行。', expect.objectContaining({ speedRatio: 1.05 }));
    const opts = (synthesize.mock.calls as unknown as [string, string, {sectionId:string}][]).map(c => c[2].sectionId);
    expect(new Set(opts).size).toBe(1);
    expect(speechCues.map(c => [c.startSec, c.endSec])).toEqual([[0,.1],[1.15,1.25],[2.3,2.4]]);
    expect(wav.readUInt32LE(40)).toEqual(2.95 * 16000);
    expect(wav.subarray(44 + 1600, 44 + 18400).every(v => v === 0)).toBe(true);
    expect(wav.subarray(-8800).every(v => v === 0)).toBe(true);
  });

  test('只去句首尾多余低电平，读带额外奇数长度元数据的 WAV', async () => {
    const full = pcm16MonoToWav(Buffer.concat([Buffer.alloc(1600), Buffer.alloc(1600, 1), Buffer.alloc(1600)]), 8000);
    const meta = Buffer.from('JUNK\u0001\u0000\u0000\u0000a\u0000');
    const wav = Buffer.concat([full.subarray(0, 36), meta, full.subarray(36)]);
    wav.writeUInt32LE(wav.length - 8, 4);
    const result = await synthesizeBeats({ synthesize: async () => wav }, 'local', planSpeech(segment), 1);
    expect(result.speechCues[0].endSec).toBe(.16);
  });

  test('坏音频、静音或采样率变化不能拼成成功的配音', async () => {
    const beats: SpeechBeat[] = planSpeech(segment);
    for (const bad of [Buffer.from('no audio'), pcm16MonoToWav(Buffer.alloc(400)), pcm16MonoToWav(Buffer.alloc(3)),
      pcm16MonoToWav(Buffer.alloc(4)).subarray(0,45)]) {
      await expect(synthesizeBeats({ synthesize: async () => bad }, 'local', beats, 1)).rejects.toThrow(/配音/);
    }
    const synthesize = jest.fn().mockResolvedValueOnce(pcm16MonoToWav(Buffer.alloc(400,1)))
      .mockResolvedValueOnce(pcm16MonoToWav(Buffer.alloc(400,1), 16000));
    await expect(synthesizeBeats({ synthesize }, 'local', beats, 1)).rejects.toThrow('采样率');
  });
});
