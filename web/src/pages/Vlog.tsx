import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from '../api';
import { Empty, ErrorBox, Field, Loading } from '../components/ui';
import { go, href, useAsync, useToast } from '../hooks';
import { vlogApi, type Beat, type Diary, type Episode, type RenderStatus, type RenderTask } from '../vlog-api';

export function VlogCreate() {
  const { data: roles, error, reload } = useAsync(vlogApi.roles, []);
  const [title, setTitle] = useState('');
  const [role, setRole] = useState('');
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  async function create(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    try { go('vlog', (await vlogApi.create(title, role)).id); }
    catch (error) { toast((error as Error).message, 'fail'); }
    finally { setBusy(false); }
  }

  return <div className="stack">
    <h1>新建角色 Vlog</h1>
    <p className="muted">选一个角色开一档连载，每期都有独立的节拍草稿。</p>
    {error ? <ErrorBox error={error} onRetry={reload} /> : !roles ? <Loading /> : !roles.length ? (
      <Empty title="还没有角色"><a href={href('assets', 'characters')}>去资产库创建角色</a></Empty>
    ) : <form className="card stack" onSubmit={create}>
      <Field label="连载名称"><input required maxLength={80} value={title} onChange={(e) => setTitle(e.target.value)} /></Field>
      <Field label="角色"><select required value={role} onChange={(e) => setRole(e.target.value)}>
        <option value="">选择资产库角色</option>
        {roles.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></Field>
      <div><button className="btn primary" disabled={busy || !title.trim() || !role}>创建 Vlog 项目</button></div>
    </form>}
  </div>;
}

export function VlogProjects() {
  const { data, error, reload } = useAsync(vlogApi.list, []);
  return <section className="stack">
    <h2>角色 Vlog</h2>
    {error ? <ErrorBox error={error} onRetry={reload} /> : !data ? <Loading /> : data.length ? <div className="project-grid">
      {data.map((item) => <a key={item.id} className="project-card" href={href('vlog', item.id)}>
        <div className="project-body"><div className="project-title">{item.title}</div>
          <div className="muted small">{item.characterName} · {item.episodeCount} 期</div></div>
      </a>)}
    </div> : <p className="muted">还没有 Vlog 连载。</p>}
  </section>;
}

export function VlogDetail({ id }: { id: string }) {
  const { data, error, reload } = useAsync(() => vlogApi.detail(id), [id]);
  if (error) return <ErrorBox error={error} onRetry={reload} />;
  if (!data || data.project.id !== id) return <Loading />;
  return <VlogWorkspace key={id} id={id} initial={data} />;
}

function VlogWorkspace({ id, initial }: { id: string; initial: Awaited<ReturnType<typeof vlogApi.detail>> }) {
  const [diary, setDiary] = useState(initial.diary);
  const receiveDiary = useCallback((next: Diary) => setDiary((current) => next.version > current.version ? next : current), []);
  const [episodes, setEpisodes] = useState(initial.project.episodes);
  const [topic, setTopic] = useState('');
  const [batch, setBatch] = useState(initial.project.storyBatch);
  const [selected, setSelected] = useState<number>();
  const [busy, setBusy] = useState<'stories' | 'beats' | 'deleting'>();
  const { data: scenes, error: sceneError, reload: reloadScenes } = useAsync(api.scenes, []);
  const input = useRef<HTMLInputElement>(null);
  const [cursor, setCursor] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const [picked, setPicked] = useState<Record<string, string>>({});
  const toast = useToast();
  const { characterId, characterName } = initial.project;
  const assets = [
    { kind: 'character' as const, id: characterId, name: characterName },
    ...(scenes ?? []).map(({ id, name }) => ({ kind: 'scene' as const, id, name })),
  ];
  const token = (asset: typeof assets[number]) => `@${asset.kind === 'scene' ? '场景' : '角色'}:${asset.name}`;
  const mention = menuOpen ? /[@＠]([^@＠\s]*)$/.exec(topic.slice(0, cursor)) : null;
  const matches = mention ? assets.filter((asset) =>
    token(asset).slice(1).toLowerCase().includes(mention[1].toLowerCase())) : [];

  function insert(asset: typeof assets[number]) {
    if (!mention) return;
    const prefix = topic.slice(0, mention.index);
    const value = `${prefix}${token(asset)} `;
    const next = value + topic.slice(cursor);
    if (next.length > 300) { toast('主题和引用不能超过 300 字', 'fail'); return; }
    setPicked((previous) => ({ ...previous, [token(asset)]: asset.id }));
    setTopic(next);
    setMenuOpen(false);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(value.length, value.length);
    });
  }

  async function proposeStories(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const names = new Map<string, typeof assets>();
    for (const asset of assets) {
      for (const name of [token(asset).slice(1), asset.name]) {
        names.set(name, [...(names.get(name) ?? []), asset]);
      }
    }
    const alternatives = [...names.keys()].sort((a, b) => b.length - a.length)
      .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    const locations = new Map<string, typeof assets[number]>();
    let host = false;
    let ambiguous = false;
    const prompt = topic.replace(new RegExp(`[@＠](${alternatives})(?=$|[\\s，。！？；、,.!?;@＠])`, 'gu'), (match, name: string) => {
      const candidates = names.get(name) ?? [];
      const asset = candidates.find((item) => picked[`@${name}`] === item.id) ?? (candidates.length === 1 ? candidates[0] : undefined);
      if (!asset) { ambiguous = true; return match; }
      if (asset.kind === 'scene') locations.set(asset.id, asset);
      else host = true;
      return asset.name;
    });
    if (locations.size > 1) { toast('每期请选择一个场景', 'fail'); return; }
    if (ambiguous || /[@＠](场景|角色)[:：]/.test(prompt)) { toast('有未识别或同名的引用，请输入 @ 后从列表重新选择', 'fail'); return; }
    const location = locations.values().next().value;
    setBusy('stories');
    try {
      const next = await vlogApi.proposeStories(id, prompt.trim(), {
        sceneId: location?.id,
        characterId: host ? characterId : undefined,
      });
      setBatch(next);
      setSelected(undefined);
    } catch (error) { toast((error as Error).message, 'fail'); }
    finally { setBusy(undefined); }
  }

  async function generateBeats(event: FormEvent) {
    event.preventDefault();
    if (!batch || selected === undefined || busy) return;
    setBusy('beats');
    try {
      const episode = await vlogApi.generate(id, batch.id, selected);
      setEpisodes((all) => [episode, ...all]);
      receiveDiary(episode.snapshot.diary);
      setBatch(undefined);
      setSelected(undefined);
      setTopic('');
      setPicked({});
      toast('节拍草稿已保存', 'ok');
    } catch (error) { toast((error as Error).message, 'fail'); }
    finally { setBusy(undefined); }
  }

  async function deleteStory(storyIndex: number) {
    if (!batch || busy || !confirm(`删除候选故事「${batch.stories[storyIndex].title}」？`)) return;
    setBusy('deleting');
    try {
      const { batch: remaining } = await vlogApi.deleteStory(id, batch.id, storyIndex);
      setBatch(remaining ?? undefined);
      setSelected((current) => current === undefined || current === storyIndex
        ? undefined : current > storyIndex ? current - 1 : current);
      toast('故事已删除', 'ok');
    } catch (error) { toast((error as Error).message, 'fail'); }
    finally { setBusy(undefined); }
  }

  return <div className="stack">
    <div className="page-head"><div><a href={href('projects')}>← 项目</a><h1>{initial.project.title}</h1></div>
      <span className="muted">角色 Vlog · {initial.project.characterName}</span></div>
    <form className="card stack" onSubmit={proposeStories} onBlur={(e) => {
      if (!e.currentTarget.contains(e.relatedTarget)) setMenuOpen(false);
    }}>
      <h2>新建一期</h2>
      <Field label="故事灵感（选填）" hint="留空也可以生成故事。输入 @ 可指定资产库场景。">
        <input ref={input} maxLength={300} value={topic} disabled={!!busy} autoComplete="off"
          placeholder="例如：在 @ 选择一个场景，再写今天想拍什么"
          onSelect={(e) => setCursor(e.currentTarget.selectionStart ?? 0)}
          onChange={(e) => { setTopic(e.target.value); setCursor(e.target.selectionStart ?? 0); setMenuOpen(true); }}
          onKeyDown={(e) => {
            if (!mention || e.nativeEvent.isComposing) return;
            if (e.key === 'Escape') setMenuOpen(false);
            if (e.key === 'Enter') { e.preventDefault(); if (matches[0]) insert(matches[0]); }
          }} />
      </Field>
      {mention && <div className="stack tight" aria-label="可引用的资产">
        {matches.slice(0, 8).map((asset) => <button type="button" className="list-row" key={`${asset.kind}:${asset.id}`}
          disabled={!!busy} onClick={() => insert(asset)}>
          {asset.kind === 'scene' ? '场景' : '角色 · 本档主角'} · {asset.name}
        </button>)}
        {!matches.length && <span className="muted small">{scenes ? '没有匹配的资产' : '正在读取场景…'}</span>}
        {sceneError && <ErrorBox error={sceneError} onRetry={reloadScenes} />}
      </div>}
      <div><button className="btn primary" disabled={!!busy}>{busy === 'stories' ? '正在生成故事…' : batch ? '重新生成 3 个故事' : '生成 3 个故事'}</button></div>
    </form>
    {batch && <form className="card stack" onSubmit={generateBeats}>
      <fieldset className="stack" disabled={!!busy}>
        <legend>选择本期故事</legend>
        {batch.stories.map((story, i) => <div className="card stack tight" key={story.title}>
          <label className="stack tight">
            <span className="row wrap">
              <input type="radio" name="vlog-story" checked={selected === i} onChange={() => setSelected(i)} />
              <b>{story.title}</b>{story.scene && <span className="muted small">{story.scene.name}</span>}
            </span>
            <span>{story.story}</span>
          </label>
          <div><button type="button" className="btn danger" aria-label={`删除故事：${story.title}`} onClick={() => void deleteStory(i)}>删除故事</button></div>
        </div>)}
      </fieldset>
      <div><button className="btn primary" disabled={!!busy || selected === undefined}>{busy === 'beats' ? '正在生成节拍…' : '用选中的故事生成节拍'}</button></div>
    </form>}
    <DiaryEditor id={id} saved={diary} onSaved={receiveDiary} />
    {episodes.map((episode) => <EpisodeEditor key={episode.id} project={id} initial={episode} diary={diary} onDiary={receiveDiary}
      onDelete={() => setEpisodes((all) => all.filter((item) => item.id !== episode.id))} />)}
  </div>;
}

function DiaryEditor({ id, saved, onSaved }: { id: string; saved: Diary; onSaved: (next: Diary) => void }) {
  const [editing, setDraft] = useState<Diary>();
  const draft = editing ?? saved;
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  async function save(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    try {
      const corrections = draft.entries.filter((item) => item.text !== saved.entries.find((entry) => entry.id === item.id)?.text);
      onSaved(await vlogApi.saveDiary(id, draft.version, corrections.map(({ id, text }) => ({ id, text }))));
      setDraft(undefined);
      toast('角色日记已保存', 'ok');
    } catch (error) { toast((error as Error).message, 'fail'); }
    finally { setBusy(false); }
  }

  return <details className="card">
    <summary><b>角色记忆</b> · {saved.entries.length} 条</summary>
    <form className="stack" onSubmit={save}>
      <p className="muted">同一角色的连载共用记忆。新一期自动读取，成片合成成功后自动记录新事件。</p>
      {!draft.entries.length && <p className="muted">暂无记忆，可以直接开始制作。</p>}
      {draft.entries.map((item) => <Field key={item.id} label={item.kind === 'setting' ? '角色设定' : new Date(item.at).toLocaleDateString()}>
        {editing ? <textarea required rows={2} maxLength={1240} value={item.text} onChange={(e) => setDraft({ ...draft,
          entries: draft.entries.map((entry) => entry.id === item.id ? { ...entry, text: e.target.value } : entry),
        })} /> : <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{item.text}</div>}
      </Field>)}
      {draft.version !== saved.version && <p className="muted">后台已更新记忆。请先取消这次修订，再编辑最新版本。</p>}
      <div className="row wrap">
        {editing ? <>
          <button className="btn" disabled={busy || draft.version !== saved.version || JSON.stringify(draft) === JSON.stringify(saved)}>保存修订</button>
          <button type="button" className="btn" disabled={busy} onClick={() => setDraft(undefined)}>取消修订</button>
        </> : !!saved.entries.length && <button type="button" className="btn" onClick={() => setDraft(saved)}>纠正记忆</button>}
      </div>
    </form>
  </details>;
}

const BEAT_FIELDS = [ ['scene', '场景与光线'], ['detail', '服装与道具'], ['action', '动作、视线与表情'], ['line', '台词或旁白'], ['sound', '环境音'], ['continuity', '延续的记忆'] ] as const;

function EpisodeEditor({ project, initial, diary, onDiary, onDelete }: {
  project: string; initial: Episode; diary: Diary; onDiary: (next: Diary) => void; onDelete: () => void;
}) {
  const [saved, setSaved] = useState(initial);
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const recorded = diary.entries.find((item) => item.kind === 'event' && item.id === draft.id);
  const confirmed = !!recorded;
  const [locked, setLocked] = useState(Boolean(initial.render));
  const lock = useCallback(() => setLocked(true), []);
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  const total = draft.beats.reduce((sum, item) => sum + item.seconds, 0);
  const selfie = draft.beats.reduce((sum, item) => sum + (item.type === 'selfie' ? item.seconds : 0), 0);
  const percentage = Math.round(selfie / total * 100);

  async function submit() {
    setBusy(true);
    try {
      const next = await vlogApi.saveEpisode(project, draft);
      setSaved(next);
      setDraft(next);
      toast('节拍已保存', 'ok');
    } catch (error) { toast((error as Error).message, 'fail'); }
    finally { setBusy(false); }
  }

  async function deleteEpisode() {
    if (busy || !confirm(`永久删除「${saved.topic}」及本期节拍？如果本期已有视频或素材，也会一起删除。角色记忆会保留。`)) return;
    setBusy(true);
    try {
      await vlogApi.deleteEpisode(project, saved);
      onDelete();
      toast('故事已删除', 'ok');
    } catch (error) { toast((error as Error).message, 'fail'); }
    finally { setBusy(false); }
  }

  function changeBeat(index: number, fields: Partial<Beat>) {
    setDraft({ ...draft, beats: draft.beats.map((beat, i) => i === index ? { ...beat, ...fields } : beat) });
  }

  return <article className="card stack">
    <header className="page-head">
      <b>{draft.topic}</b>
      <button className="btn danger" type="button" disabled={busy} aria-label={`删除故事：${draft.topic}`} onClick={() => void deleteEpisode()}>删除故事</button>
    </header>
    <details open>
      <summary>{draft.beats.length} 段 / {total} 秒{draft.snapshot.scene ? ` · 场景：${draft.snapshot.scene.name}` : ''}{confirmed ? ' · 已记入日记' : ''}</summary>
      <form className="stack" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        {draft.story && <p>{draft.story}</p>}
        <p className="muted">对镜 {percentage}% · POV 空镜 {100 - percentage}%
          {draft.source === 'demo' ? ' · 演示模板（未配置文本模型）' : ''}</p>
        {draft.beats.map((beat, index) => <fieldset className="card stack" key={index} disabled={confirmed || busy || locked}>
          <legend>第 {index + 1} 段</legend>
          <div className="row wrap">
            <Field label="类型"><select value={beat.type} onChange={(e) => changeBeat(index, { type: e.target.value as Beat['type'] })}>
              <option value="selfie">对镜自拍</option><option value="pov">第一人称空镜</option>
            </select></Field>
            <Field label="时长（秒）"><select value={beat.seconds} onChange={(e) => changeBeat(index, { seconds: Number(e.target.value) })}>
              {[4, 5, 6, 7, 8].map((seconds) => <option key={seconds}>{seconds}</option>)}
            </select></Field>
            <button type="button" className="btn" disabled={draft.beats.length <= 5} onClick={() => setDraft({ ...draft, beats: draft.beats.filter((_, i) => i !== index) })}>移除此段</button>
          </div>
          {BEAT_FIELDS.map(([field, label]) => <Field key={field} label={label}>
            <input required={field === 'scene' || field === 'action'} value={beat[field]} maxLength={field === 'continuity' ? 400 : 240}
              onChange={(e) => changeBeat(index, { [field]: e.target.value })} />
          </Field>)}
        </fieldset>)}
        {!confirmed && !locked && <button type="button" className="btn" disabled={busy || draft.beats.length >= 8} onClick={() => setDraft({ ...draft,
          beats: [...draft.beats, { type: 'pov', seconds: 5, scene: '', detail: '', action: '', line: '', sound: '', continuity: '' }],
        })}>加一段</button>}
        {(recorded || draft.event) && <p className="muted">{recorded ? '已记录' : '合成后自动记录'}：{recorded?.text ?? draft.event}</p>}
        {!confirmed && !locked && <div><button className="btn primary" disabled={!dirty || busy}>保存节拍</button></div>}
      </form>
      <EpisodeVideo project={project} episode={saved} disabled={dirty || busy} onLock={lock} onDiary={onDiary} />
    </details>
  </article>;
}

const TASK_LABEL: Record<string, string> = {
  submitting: '待引擎确认，可重新提交', queued: '排队中', running: '生成中', succeeded: '已完成', failed: '失败，可重试', cancelled: '已取消',
};
const activeTask = (task: RenderTask | null | undefined) => task?.status === 'queued' || task?.status === 'running';

function EpisodeVideo({ project, episode, disabled, onLock, onDiary }: { project: string; episode: Episode; disabled: boolean; onLock: () => void; onDiary: (next: Diary) => void }) {
  const [status, setStatus] = useState<RenderStatus>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const next = await vlogApi.status(project, episode.id);
        if (!disposed) {
          setStatus(next);
          onDiary(next.diary);
          if (next.locked) onLock();
          if (activeTask(next.export) || next.shots.some(activeTask)) timer = setTimeout(refresh, 6000);
        }
      } catch (error) { if (!disposed) setError((error as Error).message); }
    }
    void refresh();
    return () => { disposed = true; clearTimeout(timer); };
  }, [project, episode.id, onLock, onDiary, refreshKey]);

  async function start(shots: Array<number | null>, redo = false) {
    setPending(true);
    setError('');
    try {
      for (const shot of shots) {
        const task = await vlogApi.render(project, episode, shot, redo);
        onLock();
        setStatus((current) => current && (shot === null ? { ...current, export: task } : {
          ...current, shots: current.shots.map((previous, index) => index === shot - 1 ? task : previous), export: null, locked: true,
        }));
      }
    } catch (error) { setError((error as Error).message); }
    finally { setPending(false); setRefreshKey((key) => key + 1); }
  }

  const remaining = status?.shots.flatMap((task, i) => activeTask(task) || task?.status === 'succeeded' ? [] : [i + 1]) ?? [];
  const tooLong = episode.beats.some((beat) => beat.seconds > 5);
  const exporting = activeTask(status?.export);
  const blocked = disabled || pending || !status || tooLong;
  return <section className="stack">
    <h3>视频制作</h3>
    <p className="muted">开始生成后锁定节拍。对镜镜头使用旁白，未做口型同步。</p>
    {tooLong && <p className="muted">当前模型每段最多生成 5 秒，请先调整时长并保存。</p>}
    {error && <div className="row"><span role="alert">{error}</span>
      <button className="btn small" onClick={() => { setError(''); setRefreshKey((key) => key + 1); }}>刷新进度</button>
    </div>}
    <div><button className="btn" disabled={blocked || exporting || !remaining.length} onClick={() => void start(remaining)}>生成未完成片段</button></div>
    {episode.beats.map((_, index) => {
      const task = status?.shots[index];
      const ready = task?.status === 'succeeded';
      return <div className="row wrap" key={index}>
        <span>第 {index + 1} 段 · {task ? TASK_LABEL[task.status] : '未生成'}</span>
        <button className="btn small" disabled={blocked || exporting || activeTask(task)} onClick={() => void start([index + 1], ready)}>{ready ? '重做此段' : '生成此段'}</button>
        {ready && <video controls preload="none" width={108} src={vlogApi.video(project, episode.id, String(index + 1), task.id)} />}
      </div>;
    })}
    <div className="row wrap">
      <button className="btn primary" disabled={blocked || exporting || !status?.shots.every((task) => task?.status === 'succeeded') || status.export?.status === 'succeeded'}
        onClick={() => void start([null])}>合成竖屏成片</button>
      {status?.export && <span>{exporting ? '正在合成' : TASK_LABEL[status.export.status]}</span>}
      {status?.export?.status === 'succeeded' && <a className="btn" href={vlogApi.video(project, episode.id, 'download', status.export.id)}>下载 MP4</a>}
    </div>
    {status?.export?.status === 'succeeded' && <video controls preload="metadata" width={270} src={vlogApi.video(project, episode.id, 'preview', status.export.id)} />}
  </section>;
}
