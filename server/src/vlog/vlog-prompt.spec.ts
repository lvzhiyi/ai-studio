import { cleanSpokenLine, renderStoryboard, shotPrompt } from './vlog-prompt';
import type { Character, Episode } from './vlog.store';

function makeEpisode(overrides: Partial<Episode> = {}): Episode {
  const character: Character = {
    id: 'a'.repeat(32),
    name: '林霞',
    look: 'young woman in casual cardigan',
    background: '26岁，在苏州打工，酒吧陪客小姐，性格很直。',
    voice: 'Serena',
    emotion: 'relaxed',
    portrait: `/files/_characters/local/${'a'.repeat(32)}/portrait.png`,
  };
  return {
    id: '11111111-1111-4111-8111-111111111111',
    topic: '钥匙一直在手里',
    filmingStyle: '像本人用手机随手记录生活。不额外添加字幕或配乐。',
    createdAt: '2026-12-06T00:00:00Z',
    revision: 0,
    event: '',
    source: 'model',
    snapshot: { character, diary: { version: 0, entries: [] } },
    beats: [
      {
        sceneAssetId: 'b'.repeat(32),
        type: 'selfie',
        seconds: 10,
        transition: 'cut',
        scene: '酒店玄关（酒店式一室一厅）',
        detail: '手里拿着钥匙',
        action: '摸摸口袋再看向镜头轻笑',
        line: '（轻笑）找半天，原来一直在我手里。@场景:酒店',
        sound: '室内底噪，钥匙轻碰一声',
        continuity: '昨天买过一杯热美式',
      },
    ],
    ...overrides,
  };
}

describe('vlog-prompt 台词净化与参考图指令', () => {
  it('cleanSpokenLine 剥离括号舞台提示与残留 @ 标记', () => {
    expect(cleanSpokenLine('（轻笑）你好啊 [点头] @场景:酒店 (smile)')).toBe('你好啊');
    expect(cleanSpokenLine('【旁白】早安，出发吧')).toBe('早安，出发吧');
  });

  it('shotPrompt 不包含人物背景、记忆延续与否定式拍摄指令，且保留长留白与 @Image 映射', () => {
    const prompt = shotPrompt(makeEpisode(), 0, undefined, 'zh');
    expect(prompt).toContain('【本段镜头】');
    expect(prompt).toContain('@Image1');
    expect(prompt).toContain('@Image2');
    expect(prompt).toContain('找半天，原来一直在我手里。');
    expect(prompt).toContain('先安静完成动作，保持闭嘴');
    expect(prompt).not.toContain('苏州打工');
    expect(prompt).not.toContain('酒吧陪客');
    expect(prompt).not.toContain('昨天买过一杯热美式');
    expect(prompt).not.toContain('林霞的 Vlog');
    expect(prompt).not.toContain('字幕');
    expect(prompt).not.toContain('配乐');
  });

  it('POV 场景绑定仅映射 @Image1 为场景图，英文频道输出纯英文提示词', () => {
    const ep = makeEpisode({
      beats: [
        {
          sceneAssetId: 'b'.repeat(32),
          type: 'pov',
          seconds: 4,
          scene: 'Sunlit hotel lobby',
          detail: 'Keycard on counter',
          action: 'Reaches out to pick up the room keycard',
          line: 'Almost forgot this.',
          sound: 'Soft lobby ambience',
          continuity: 'Checked in last night',
        },
      ],
    });
    const prompt = shotPrompt(ep, 0, undefined, 'en');
    expect(prompt).toContain('@Image1 is the scene reference');
    expect(prompt).not.toContain('@Image2');
    expect(prompt).toContain('saying ONLY: "Almost forgot this."');
    expect(prompt).not.toContain('苏州打工');
    expect(prompt).not.toContain('本段镜头');
  });

  it('renderStoryboard 优先采用最新角色定妆照与音色配置', () => {
    const ep = makeEpisode();
    ep.snapshot.character.portrait = null;
    ep.snapshot.character.voice = '';
    const latestRole: Character = {
      ...ep.snapshot.character,
      portrait: `/files/_characters/local/${ep.snapshot.character.id}/portrait.png?v=99`,
      voice: 'Dylan',
    };
    const sb = renderStoryboard(ep, 'local', 'zh', undefined, latestRole);
    expect(sb.characters.host.ref).toBe(`output/_characters/local/${ep.snapshot.character.id}/portrait.png`);
    expect(sb.defaults.voice).toBe('Dylan');
    expect(sb.shots[0].line).toBe('找半天，原来一直在我手里。');
  });
});
