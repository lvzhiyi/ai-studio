import { strToU8, zipSync } from 'fflate';
import { PORTRAIT_VIEWS, type CharacterProfile, type SceneAsset } from './api';
import type { Diary, Episode } from './vlog-api';

export function shotPrompt(episode: Episode, index: number, role?: CharacterProfile) {
  const beat = episode.beats[index];
  const { character } = episode.snapshot;
  const subjectType = (role ?? character).subject_type ?? 'human';
  const subjectWord = subjectType === 'human' ? '人物' : '主体';
  const cameraMap: Record<typeof beat.type, string> = {
    selfie: `对镜自拍，${subjectWord}与参考图一致`,
    pov: subjectType === 'animal' ? '宠物第一视角低机位空镜，不出现主角' : '第一人称视角，不出现主角正脸',
    third_person: `第三人称跟拍，${subjectWord}与参考图一致`,
    closeup: `主体细节特写，${subjectWord}与参考图一致`,
  };
  const camera = cameraMap[beat.type];
  const scene = beat.scene.trim().replace(/[（(]([^（）()]+)[）)]/g, (original, name: string, offset: number, text: string) =>
    text.slice(0, offset).trimEnd().endsWith(name.trim()) ? '' : original);
  const memory = beat.continuity.trim();
  const background = (role ?? character).background?.trim();
  const transitionHint: Record<string, string> = {
    continue: '衔接要求：承接上一段结尾画面与光线继续运动，保持场景连续。',
    pov_switch: '衔接要求：从上一段切换至当前视角/特写。',
    time_jump: '衔接要求：时间或场景自然跳切进入本段。',
  };
  const transitionLine = index > 0 && beat.transition && transitionHint[beat.transition];
  return [
    `【任务背景】\n${character.name}的 Vlog，${beat.seconds} 秒，9:16 竖屏。${camera}。`,
    episode.filmingStyle && `【本期拍摄要求】\n${episode.filmingStyle}\n如与本段镜头冲突，以本段为准。`,
    background && `【人物背景】\n${background}`,
    '\n【本段镜头】',
    transitionLine,
    scene && `场景与光线：${scene}`,
    beat.detail.trim() && `服装与道具：${beat.detail.trim()}`,
    beat.action.trim() && `动作、视线与表情：${beat.action.trim()}`,
    `台词或旁白：${beat.line.trim() || '无'}`,
    beat.sound.trim() && `环境音：${beat.sound.trim()}`,
    memory && !/^(?:无|暂无|待填|(\d)\1{2,})$/.test(memory) && `延续的记忆：${memory}`,
  ].filter(Boolean).join('\n');
}

export async function scriptPackage(episode: Episode, index: number | null, diary: Diary,
  role: CharacterProfile | undefined, sceneAsset: SceneAsset | undefined, base: string) {
  const { character, scene } = episode.snapshot;
  const files: Record<string, Uint8Array> = {};
  const missing: string[] = [];
  async function asset(name: string, path?: string | null) {
    if (!path) { missing.push(`${name}：未配置`); return; }
    if (!path.startsWith('/files/') || path.includes('\\') || path.includes('..')) throw new Error('素材地址无效');
    const response = await fetch(base + path, { redirect: 'error' });
    if (!response.ok || response.headers.get('content-type')?.includes('text/')) throw new Error(`无法读取${name}，请检查资产库后重试`);
    files[`素材/${name}`] = new Uint8Array(await response.arrayBuffer());
  }
  for (const [view, label] of PORTRAIT_VIEWS) {
    await asset(`角色-${label}.png`, character.portraits?.[view] ?? (view === 'half' ? character.portrait : null) ?? role?.portraits?.[view]);
  }
  const close = character.portraits?.close ?? role?.portraits?.close;
  if (close) await asset('角色-面部特写.png', close);
  await asset('角色-声音样本.wav', character.sample ?? role?.sample);
  await asset('场景参考.png', sceneAsset?.image);
  const memory = (entries: Diary['entries']) => entries.map(e => e.text).join('；') || '暂无记录';
  const background = `角色：${character.name}\n外形：${character.look}\n声音：${character.voice}；情绪：${character.emotion}\n角色背景：${memory(episode.snapshot.diary.entries.filter(e => e.kind === 'setting'))}\n故事发生前的角色记忆：${memory(episode.snapshot.diary.entries.filter(e => e.kind === 'event'))}\n参考场景：${scene ? `${scene.name}。${scene.description}` : '以本段场景描述为准'}`;
  const prompts: string[] = [];
  episode.beats.forEach((_, i) => {
    if (index !== null && i !== index) return;
    const prompt = shotPrompt(episode, i, role);
    prompts.push(`第 ${i + 1} 段\n${prompt}`);
    files[`逐段提示词/第${i + 1}段.txt`] = strToU8(prompt);
  });
  const publishLine = episode.publishMeta
    ? `\n\n【发布文案】\n${episode.publishMeta.caption}${episode.publishMeta.hashtags.length ? `\n${episode.publishMeta.hashtags.map((t) => `#${t}`).join(' ')}` : ''}`
    : '';
  files['脚本.txt'] = strToU8([episode.topic, episode.story, ...prompts].filter(Boolean).join('\n\n') + publishLine);
  files['角色资料与记忆.txt'] = strToU8(`${background}\n\n当前角色档案（与创作时快照区分）\n${diary.entries.map(e => `${e.kind === 'setting' ? '设定' : `事件 ${e.at.slice(0, 10)}`}：${e.text}`).join('\n') || '暂无记录'}\n本期拟记录事件：${episode.event || '无'}`);
  files['使用说明.txt'] = strToU8(`解压后，在即梦或 MiniMax 的参考素材入口手动上传适用的角色照、场景图，再复制「逐段提示词」中的对应文本。分别生成后按段号剪辑。声音样本按平台能力使用。\n\n已打包素材：\n${Object.keys(files).filter(p => p.startsWith('素材/')).join('\n') || '无'}\n\n未提供素材：\n${missing.join('\n') || '无'}`);
  return { bytes: zipSync(files, { level: 0 }), missing };
}
