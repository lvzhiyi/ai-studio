import type { ExplainerSegment, LiveMatch, LiveTake } from './explainer.types';
import { WHOLE } from './live-edit';
import { planStudioShots } from './studio-shots';

function scene(id: string, narration: string, visualType: ExplainerSegment['visualType'] = 'screen_demo'): ExplainerSegment {
  return {
    id, label: id, narration, role: 'demo', visualType,
    ...(visualType === 'screen_demo' && { brollAsset: `seg_${id}_broll.mp4` }),
  };
}

function take(...lines: string[]): LiveTake {
  return {
    sourceAsset: 'raw.mp4', asset: 'edit.mp4', cleanup: true, denoise: true, beauty: true,
    durationSec: lines.length * 2, transcript: lines.join(''), removedSec: 0, removedCount: 0,
    cues: lines.map((text, i) => ({ text, startSec: i * 2, endSec: i * 2 + 1.9 })),
  };
}

function verify(shots: LiveMatch[], duration: number) {
  let cursor = 0;
  for (const shot of shots) {
    expect(shot.startSec).toBe(cursor);
    expect(shot.endSec).toBeGreaterThan(cursor);
    cursor = shot.endSec;
  }
  expect(cursor).toBe(duration);
}

const pens = scene('pens', '红色铅笔。蓝色铅笔。');
const ask = scene('ask', '我们来猜猜看', 'talking_head');
const rubber = scene('rubber', '橡皮切开是什么颜色');
const end = scene('end', '猜对了吗？评论区说说你的想法', 'talking_full');
const scenes = [pens, ask, rubber, end];

describe('虚拟演播室剪辑', () => {
  it('按讲话推进，片尾连续提及开场两条细节时回到对应演示', () => {
    const film = take('红色铅笔', '蓝色铅笔', '我们来猜猜看', rubber.narration, '猜对了吗', '红色铅笔', '蓝色铅笔');
    const shots = planStudioShots(film, scenes, WHOLE);
    verify(shots, film.durationSec);
    expect(shots.map(s => s.label)).toEqual(['pens', 'ask', 'rubber', 'end', 'pens']);
    expect(shots.filter(s => !s.brollAsset)).toHaveLength(2);
    expect(shots.at(-1)).toMatchObject({ startSec: 10, brollAsset: pens.brollAsset });
  });

  it('片尾只提到一个短词不闪切，单句长回顾可切回演示', () => {
    const run = (line: string) => {
      const film = take('红色铅笔', '蓝色铅笔', rubber.narration, '猜对了吗', line);
      const shots = planStudioShots(film, scenes, WHOLE);
      verify(shots, film.durationSec);
      return shots.at(-1)?.label;
    };
    expect(run('红色铅笔')).toBe('end');
    expect(run('红色铅笔蓝色铅笔')).toBe('pens');
  });

  it('长过渡句组在完整句尾让出画面，没讲的分镜可以跳过', () => {
    const film = take('红色铅笔', ask.narration, '我们来猜', '来猜猜看', '继续聊', rubber.narration);
    const shots = planStudioShots(film, scenes, WHOLE);
    verify(shots, film.durationSec);
    expect(shots.map(s => s.label)).toEqual(['pens', 'ask', 'rubber']);
    expect(shots[1].endSec).toBe(6);
    expect(planStudioShots(take('红色铅笔', rubber.narration), scenes, WHOLE).map(s => s.label)).toEqual(['pens', 'rubber']);
  });

  it('缺少演示或关键词无法验证时，不在普通提示卡、停顿和无关口述中插入出镜', () => {
    const missing = scene('empty', '延伸问题', 'info_card');
    const invalid = { ...pens, brollAsset: '../other.mp4' };
    const film = take(...Array(60).fill('陌生话题'));
    const shots = planStudioShots(film, [invalid, missing, ...scenes], WHOLE);
    verify(shots, film.durationSec);
    expect(shots.every(s => s.brollAsset === pens.brollAsset || s.brollAsset === rubber.brollAsset)).toBe(true);
    expect(planStudioShots({ ...film, cues: [] }, scenes, WHOLE)[0].label).toBe('pens');
    expect(planStudioShots(take(), scenes, WHOLE)).toEqual([]);
  });

  it('分段尊重当前演示及显式出镜，其他缺素材段沿用前一演示。整片无演示时全程棚拍', () => {
    const film = take('一段讲解');
    const missing = scene('more', '补充说明', 'info_card');
    expect(planStudioShots(film, scenes, 'ask')[0].brollAsset).toBeUndefined();
    expect(planStudioShots(film, scenes, 'rubber')[0].brollAsset).toBe(rubber.brollAsset);
    expect(planStudioShots(film, [...scenes, missing], 'more')[0].brollAsset).toBe(rubber.brollAsset);
    expect(planStudioShots(film, [missing, ...scenes], 'more')[0].brollAsset).toBe(pens.brollAsset);
    expect(planStudioShots(film, [ask, missing, end], WHOLE)).toEqual([
      { label: '演播室出镜', startSec: 0, endSec: film.durationSec },
    ]);
  });
});
