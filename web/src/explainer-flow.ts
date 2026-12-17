import type { ExplainerAspectRatio, ExplainerSegment, SpeechTone } from './explainer-api';

const direction: Record<SpeechTone, string> = {
  question: '略微前倾，挑眉提问，停下来看镜头，给观众思考的时间',
  explain: '放松肩膀，目视镜头，像对一位朋友解释，语气平实，手势克制',
  action: '转头看向屏幕，示意下一步操作，再把视线转回镜头',
  reaction: '先看屏幕上的变化，再看观众，给出自然的即时反应',
  emphasis: '在关键字上放慢，用一次小幅手势强调，随后放松',
  closing: '直视镜头，轻轻点头，语气放松，最后自然停住',
};

export function matchesNarration(seg: ExplainerSegment) {
  return Boolean(seg.speechBeats?.length)
    && seg.speechBeats?.map(beat => beat.text).join('').replace(/\s/g, '') === seg.narration.replace(/\s/g, '');
}

export function flowShots(seg: ExplainerSegment, aspectRatio: ExplainerAspectRatio = '16:9') {
  const beats = matchesNarration(seg) ? seg.speechBeats! : [{
    text: seg.narration, tone: seg.role === 'cta' ? 'closing' : 'explain' as SpeechTone, pauseAfterMs: 0,
  }];
  const framing = seg.visualType === 'talking_full' || seg.visualType === 'talking_head'
    ? '正面半身中景，手自然入画' : '头肩近景，面部居中，便于后期裁切';
  return beats.flatMap(beat => {
    const lines = beat.text.trim().split(/(?<=[。！？!?])\s*/u).filter(Boolean);
    return lines.map((line, index) => {
      const tone = /[？?]$/u.test(line) ? 'question' : beat.tone;
      const pause = index === lines.length - 1 && beat.pauseAfterMs ? `，句末停留约 ${beat.pauseAfterMs / 1000} 秒` : '';
      const prompt = `${aspectRatio}，沿用参考图人物、服装与灯光，安静的科技工作室，背景轻微虚化，固定机位，${framing}。\n${direction[tone]}${pause}。\n用自然普通话说“${line}”。只保留说话声，不加配乐、字幕或画面文字。`;
      return { line, prompt };
    });
  });
}
