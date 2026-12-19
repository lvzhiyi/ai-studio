import type { ExplainerSegment } from './explainer.types';
import { arrangeGeneratedScript } from './topic-script';

const opening: ExplainerSegment = {
  id: 'hook', role: 'hook', label: '主题', narration: '24GB 显存能跑 950 亿参数模型吗？', visualType: 'talking_full',
};
const guess: ExplainerSegment = {
  id: 'vote', role: 'value', label: '猜测', narration: '你猜哪边更快？', visualType: 'talking_full',
  speechBeats: [{ text: '你猜哪边更快？', tone: 'question', pauseAfterMs: 1300 }],
};
const demo: ExplainerSegment = {
  id: 'run', role: 'demo', label: '演示', narration: '读一下速度。', visualType: 'screen_walkthrough',
  screenTask: '停在速度读数', calloutBox: { x: .2, y: .2, w: .2, h: .2 }, flowLayout: 'demo',
};
const end: ExplainerSegment = {
  id: 'cta', role: 'cta', label: '回扣', narration: '你会选哪边？', visualType: 'talking_full',
};
const topic = '显卡跑大模型';
const arrange = (segments: ExplainerSegment[], rows: Record<string, unknown>[] = [], guided = true) =>
  arrangeGeneratedScript(segments, rows, topic, guided, guided, 60);

describe('新口播稿的主题与互动', () => {
  it('能点明主题的核心问题不挪走，也不把结尾的邀请当作猜题', () => {
    const segments = [opening, demo, end];
    expect(arrange(segments, [{ beforeDemoId: demo.id }])).toEqual(segments);
    expect(arrange(segments, [], false)).toEqual(segments);
  });

  it('只移动有对应演示的完整提问段，保留语气和角色，歧义或无效指向时保持原位', () => {
    const firstDemo = { ...demo, id: 'load', narration: '先读取内存占用。' };
    const segments = [opening, guess, firstDemo, demo, end];
    expect(arrange(segments, [{}, { beforeDemoId: demo.id }])).toEqual([opening, firstDemo, guess, demo, end]);
    expect(arrange(segments)).toEqual(segments);
    expect(arrange(segments, [{}, { beforeDemoId: 'cta' }])).toEqual(segments);
    expect(arrange([opening, demo, guess, end])).toEqual([opening, guess, demo, end]);
    expect(arrange([opening, { ...guess, chapterId: 'ch1' }, { ...demo, chapterId: 'ch2' }, end])
      .map(s => s.id)).toEqual(['hook', 'vote', 'run', 'cta']);
  });

  it('中英文稿分别保留原文，不用中文标题替代英文口播', () => {
    const question = { ...opening, narration: 'Which one is faster?' };
    const playback = { ...demo, narration: 'Look at the clock.' };
    expect(arrange([question, playback])).toEqual([question, playback]);
    const shots = arrangeGeneratedScript([question, playback], [], 'Local music generation', true, true, 60);
    expect(shots.map(s => s.narration).join('')).not.toMatch(/\p{Script=Han}/u);
    expect(shots[0].narration).toContain('Local music generation');
    expect(shots[1].narration).toBe(question.narration);
    expect(shots[2]).toEqual(playback);
    const named = { ...opening, narration: 'Can a 24 GB GPU run this model?' };
    expect(arrangeGeneratedScript([named, playback], [], 'GPU memory', true, true, 60)[0]).toEqual(named);
  });

  it('主题与互动挤在一段时拆开，沿用画面字段、问题原停顿，生成的编号不冲突', () => {
    const first = { ...opening, screenTask: '展示显卡', narration: '今天对比两张显卡。' + guess.narration,
      speechBeats: [{ text: '今天对比两张显卡。', tone: 'explain' as const, pauseAfterMs: 510 }, ...guess.speechBeats!] };
    const interaction = { ...demo, id: 'interaction' };
    const arranged = arrange([first, interaction, end]);
    expect(arranged[0]).toMatchObject({ id: 'hook', narration: '今天对比两张显卡。', screenTask: first.screenTask });
    expect(arranged[1]).toMatchObject({ id: 'interaction_2', narration: guess.narration, speechBeats: guess.speechBeats });
    expect(arranged.slice(2)).toEqual([interaction, end]);
  });

  it('保留首段演示的原有字段和 400 字原句，无空位时也不截断', () => {
    const long = { ...demo, narration: '看'.repeat(399) + '。' };
    const shots = arrange([long, end]);
    expect(shots[0].narration).toContain(topic);
    expect(shots.slice(1)).toEqual([long, end]);
    expect(arrangeGeneratedScript([long, end], [], topic, true, true, 2)).toEqual([long, end]);
    const statement = { ...opening, narration: long.narration };
    expect(arrange([statement, demo], [], false)[1]).toEqual(statement);
  });

  it('固定短片把互动放在演示前的用途段末尾，镜头数量和定位不变', () => {
    const first = { ...opening, narration: guess.narration };
    const value = { ...guess, id: 'value', narration: '先看这两个目标。', speechBeats: undefined };
    const shots = arrange([first, value, demo, end], [], false);
    expect(shots.map(s => s.id)).toEqual(['hook', 'value', 'run', 'cta']);
    expect(shots[0].narration).toContain(topic);
    expect(shots[1].narration).toBe(value.narration + guess.narration);
    expect(shots[2]).toEqual(demo);
  });
});
