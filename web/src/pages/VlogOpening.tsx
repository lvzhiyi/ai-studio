import { useEffect, useRef, useState } from 'react';
import { Modal } from 'antd';
import { Field } from '../components/ui';
import { vlogApi, type Episode, type Opening } from '../vlog-api';

export function VlogOpening({ project, episode, disabled }: { project: string; episode: Episode; disabled: boolean }) {
  const beat = episode.beats[0];
  const fallback = [beat?.type === 'selfie' ? `9:16 竖屏手机自拍，${episode.snapshot.character.name}，脸部清晰入镜` : '9:16 竖屏第一人称空镜，不露正脸', beat?.scene, beat?.detail, beat?.action].filter(Boolean).join('。');
  const [state, setState] = useState<Opening>();
  const [draft, setDraft] = useState<string>();
  const [pending, setPending] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [error, setError] = useState('');
  const picker = useRef<HTMLInputElement>(null);
  const running = state?.status === 'running' || state?.status === 'queued';
  useEffect(() => {
    let alive = true;
    async function read() {
      try { const result = await vlogApi.opening(project, episode.id); if (alive) { setState(result); setError(''); } }
      catch (e) { if (alive) setError((e as Error).message); }
    }
    if (!state) void read();
    const timer = running ? setInterval(read, 3000) : undefined;
    return () => { alive = false; clearInterval(timer); };
  }, [project, episode.id, !!state, running]);
  const prompt = draft ?? state?.prompt ?? fallback;
  const imageUrl = state?.version ? `${vlogApi.openingUrl(project, episode.id)}/image?v=${state.version}` : undefined;
  async function apply(action: () => Promise<Opening>) {
    setPending(true); setError('');
    try { setState(await action()); } catch (e) { setError((e as Error).message); }
    finally { setPending(false); }
  }
  return <fieldset className="card stack" disabled={disabled || pending || running}>
    <legend>开场画面（可选）</legend>
    <div className="vlog-beat-columns">
    <div className="stack">
      <Field size="full" label="首帧提示词"><textarea value={prompt} rows={6} maxLength={4000} onChange={e => setDraft(e.target.value)} /></Field>
      <div><button type="button" className="btn" disabled={!prompt.trim()} onClick={() => void apply(() => vlogApi.saveOpening(project, episode.id, prompt, false))}>保存提示词</button></div>
    </div>
    <div className="stack vlog-beat-media"><strong>首帧预览</strong>
    <div className="row wrap">
      <button type="button" className="btn primary" disabled={!prompt.trim()} onClick={() => void apply(() => vlogApi.saveOpening(project, episode.id, prompt, true))}>{running ? '正在生成首帧…' : state?.version ? '重新生成首帧' : '生成首帧'}</button>
      <button type="button" className="btn" onClick={() => picker.current?.click()}>上传自定义首帧</button>
      {state && !state.noImage && <button type="button" className="btn" onClick={() => void apply(() => vlogApi.clearOpening(project, episode.id))}>{state.version ? '清除首帧' : '不使用首帧'}</button>}
      <input hidden ref={picker} type="file" accept="image/png,image/jpeg,image/webp" onChange={e => { const file = e.currentTarget.files?.[0]; e.currentTarget.value = ''; if (file) void apply(() => vlogApi.uploadOpening(project, episode.id, file)); }} /></div>
    <small className="muted">{state?.noImage ? '已设为不使用开场首帧。H3 的出镜片段会自动将角色定妆照发给 fal 作人物参考，空镜只用文字。角色参考模式单独计费：768P 视频 $0.08/秒。' : state?.version ? '首帧供第 1 段下次生成或重拍使用。建议上传竖图，最大 5 MB。' : '未设置开场画面时，H3 / H3 Turbo 会自动使用角色定妆照作为出镜人物参考，无需手动生成首帧；Kling 或本地模型可点击「生成首帧」。'}已有视频会保留。</small>
    {imageUrl && <>
      <a href={imageUrl} aria-label="放大查看故事首帧" title="点击放大查看" style={{ width: 'fit-content', maxWidth: '100%', cursor: 'zoom-in' }}
        onClick={event => { event.preventDefault(); setPreviewOpen(true); }}>
        <img width={180} style={{ display: 'block', maxWidth: '100%', maxHeight: 300, objectFit: 'contain' }} alt="本故事已选首帧" src={imageUrl} />
      </a>
      <Modal title="故事首帧" open={previewOpen} centered footer={null} onCancel={() => setPreviewOpen(false)} width="min(92vw, 920px)">
        <img src={imageUrl} alt="故事首帧大图" style={{ display: 'block', width: '100%', height: '75vh', objectFit: 'contain' }} />
      </Modal>
    </>}
    {(error || state?.status === 'failed' || state?.status === 'cancelled') && <span role="alert">{error || '首帧生成未完成，可以重试或上传图片。'}</span>}
    </div></div>
  </fieldset>;
}
