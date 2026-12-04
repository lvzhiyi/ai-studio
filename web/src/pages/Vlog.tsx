import { useConfirmAction } from "../components/WorkspaceTheme";
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, API_BASE } from '../api';
import { VlogOpening } from './VlogOpening';
import { CardDelete } from '../components/CardDelete';
import { scriptPackage, shotPrompt } from '../vlog-export';
import { Empty, ErrorBox, Field, Loading } from '../components/ui';
import { go, href, useAsync, useToast } from '../hooks';
import { vlogApi, type Beat, type Diary, type Episode, type ManualStory, type RenderStatus, type RenderTask } from '../vlog-api';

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

export function VlogProjects({ data, reload }: { data: Awaited<ReturnType<typeof vlogApi.list>>; reload: () => void }) {
  return <section className="stack">
    <h2>角色 Vlog</h2>
    {data.length ? <div className="project-grid">
      {data.map((item) => <div key={item.id} className="deletable"><a className="project-card" href={href('vlog', item.id)}>
        <div className="cover vlog-cover"><span className="muted">暂无首帧</span>{!!item.episodeCount && <img loading="lazy" alt="" src={vlogApi.cover(item.id)} onError={e => { e.currentTarget.hidden = true; }} />}</div>
        <div className="project-body"><div className="project-title">{item.title}</div>
          <div className="muted small">{item.characterName} · {item.episodeCount} 个故事 · {item.shotCount} 个片段</div></div>
      </a><CardDelete name={item.title} detail={`将删除本项目、草稿、${item.episodeCount} 个故事及其生成素材。角色和角色记忆保留。`} remove={async () => { await vlogApi.remove(item.id); reload(); }} /></div>)}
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
  const confirmAction = useConfirmAction();
  const [diary, setDiary] = useState(initial.diary);
  const receiveDiary = useCallback((next: Diary) => setDiary((current) => next.version > current.version ? next : current), []);
  const [episodes, setEpisodes] = useState(initial.project.episodes);
  const [topic, setTopic] = useState('');
  const [batch, setBatch] = useState(initial.project.storyBatch);
  const [selected, setSelected] = useState<number>();
  const [busy, setBusy] = useState<'stories' | 'beats' | 'deleting' | 'manual-save' | 'manual-beats'>();
  const [savedManual, setSavedManual] = useState(initial.project.manualStory);
  const [manual, setManual] = useState(initial.project.manualStory);
  const manualDirty = manual?.title !== savedManual?.title || manual?.story !== savedManual?.story;
  const { data: scenes, error: sceneError, reload: reloadScenes } = useAsync(api.scenes, []);
  const roles = useAsync(vlogApi.roles, []);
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
    if (!batch || busy || !await confirmAction(`删除候选故事「${batch.stories[storyIndex].title}」？`)) return;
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

  async function saveManual(draft: ManualStory, generate = false) {
    if (busy) return;
    setBusy(generate ? 'manual-beats' : 'manual-save');
    try {
      const saved = draft.id && !manualDirty ? { ...draft, id: draft.id } : await vlogApi.saveManualStory(id, draft);
      setManual(saved);
      setSavedManual(saved);
      if (generate) {
        const episode = await vlogApi.generateManual(id, saved.id);
        setEpisodes((all) => [episode, ...all]);
        receiveDiary(episode.snapshot.diary);
        setManual(undefined);
        setSavedManual(undefined);
        toast('节拍草稿已保存', 'ok');
      } else if (draft.id) toast('故事草稿已保存', 'ok');
    } catch (error) { toast((error as Error).message, 'fail'); }
    finally { setBusy(undefined); }
  }

  async function deleteManual() {
    if (!manual?.id || busy || !await confirmAction('删除手写故事草稿？')) return;
    setBusy('deleting');
    try {
      await vlogApi.deleteManualStory(id, manual.id);
      setManual(undefined);
      setSavedManual(undefined);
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
      <div className="row wrap">
        <button className="btn primary" disabled={!!busy}>{busy === 'stories' ? '正在生成故事…' : batch ? '重新生成 3 个故事' : '生成 3 个故事'}</button>
        {manual ? <button type="button" className="btn" disabled={!!busy}
          onClick={() => document.getElementById('manual-vlog-title')?.focus()}>继续编辑手写故事</button> : <button type="button" className="btn" disabled={!!busy}
          onClick={() => void saveManual({ title: '', story: '' })}>新增空白故事</button>}
      </div>
    </form>
    {manual && <form className="card stack" id="manual-vlog-story" onSubmit={(e) => { e.preventDefault(); void saveManual(manual); }}>
      <div className="page-head"><h2>手写故事</h2>
        <button type="button" className="btn danger" disabled={!!busy} onClick={() => void deleteManual()}>删除故事</button>
      </div>
      <Field label="故事标题（选填）"><input id="manual-vlog-title" maxLength={80} value={manual.title} disabled={!!busy}
        onChange={(e) => setManual({ ...manual, title: e.target.value })} /></Field>
      <Field label="故事正文" hint="写下这期发生了什么。可以先存草稿，写好后再生成节拍。">
        <textarea rows={5} maxLength={600} value={manual.story} disabled={!!busy}
          onChange={(e) => setManual({ ...manual, story: e.target.value })} />
      </Field>
      <div className="row wrap">
        <button className="btn" disabled={!!busy || !manualDirty}>保存故事草稿</button>
        <button type="button" className="btn primary" disabled={!!busy || !manual.story.trim()}
          onClick={() => void saveManual(manual, true)}>{busy === 'manual-beats' ? '正在生成节拍…' : '用手写故事生成节拍'}</button>
      </div>
    </form>}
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
    {roles.error && <ErrorBox error={roles.error} onRetry={roles.reload} />}
    {episodes.map((episode) => <EpisodeEditor key={episode.id} project={id} initial={episode} diary={diary} onDiary={receiveDiary} scenes={scenes ?? []} roles={roles.data}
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

type ClipAsset = { kind: string; id: string; name: string; description: string };

function ClipField({ label, value, assets, required, maxLength, change }: {
  label: string; value: string; assets: ClipAsset[]; required: boolean; maxLength: number; change: (value: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [cursor, setCursor] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  const toast = useToast();
  const mention = cursor === null ? null : /[@＠]([^@＠\s]*)$/.exec(value.slice(0, cursor));
  const options = mention ? assets.filter(a => `${a.kind}:${a.name}`.toLowerCase().includes(mention[1].toLowerCase())).slice(0, 12) : [];
  function choose(asset: ClipAsset) {
    if (!mention || cursor === null) return;
    const end = value.slice(cursor);
    // Store ordinary prompt text so older renderers and external tools can use the reference too.
    const prefix = value.slice(0, mention.index) + asset.name;
    const detail = asset.kind === '场景' && asset.description?.trim() && asset.description.trim() !== asset.name.trim() && label !== '台词或旁白' ? `（${asset.description.trim()}）` : '';
    const insert = prefix + (prefix.length + detail.length + end.length <= maxLength ? detail : '');
    if (insert.length + end.length > maxLength) { toast(`引用后超过 ${maxLength} 字`, 'fail'); return; }
    change(insert + end); setCursor(null);
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(insert.length, insert.length); });
  }
  return <div onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setCursor(null); }}>
    <Field label={label}><input ref={input} value={value} required={required} maxLength={maxLength} autoComplete="off"
      onClick={e => setCursor(e.currentTarget.selectionStart)}
      onChange={e => { change(e.target.value); setCursor(e.target.selectionStart); setActive(0); }}
      onKeyDown={e => {
        if (!mention || e.nativeEvent.isComposing) return;
        if (e.key === 'Escape' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') setCursor(null);
        if (e.key === 'Enter') { e.preventDefault(); if (options[active]) choose(options[active]); }
        if (options.length && ['ArrowUp', 'ArrowDown'].includes(e.key)) { e.preventDefault(); setActive((active + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length); }
      }} /></Field>
    {mention && <div className="stack tight" aria-label="片段素材候选">{options.map((asset, i) => <button type="button" className="list-row" key={`${asset.kind}:${asset.id}`} onMouseDown={e => e.preventDefault()} onClick={() => choose(asset)}>{active === i ? '› ' : ''}{asset.kind} · {asset.name}</button>)}{!options.length && <small>没有匹配的素材</small>}</div>}
  </div>;
}

function EpisodeEditor({ project, initial, diary, onDiary, onDelete, scenes, roles }: {
  roles: Awaited<ReturnType<typeof vlogApi.roles>> | null;
  scenes: Awaited<ReturnType<typeof api.scenes>>;
  project: string; initial: Episode; diary: Diary; onDiary: (next: Diary) => void; onDelete: () => void;
}) {
  const confirmAction = useConfirmAction();
  const [saved, setSaved] = useState(initial);
  const [draft, setDraft] = useState(initial);
  const [originalBeats, setOriginalBeats] = useState<Array<Beat | null>>(initial.beats);
  const [styleInput, setStyleInput] = useState(initial.filmingStyle ?? '');
  async function saveStyle() {
    setBusy(true);
    try {
      const next = await vlogApi.saveFilmingStyle(project, saved, styleInput);
      setSaved(next);
      setDraft(current => ({ ...current, revision: next.revision, filmingStyle: next.filmingStyle }));
      setStyleInput(next.filmingStyle ?? '');
      toast('本期拍摄要求已保存', 'ok');
    } catch (error) { toast((error as Error).message, 'fail'); }
    finally { setBusy(false); }
  }
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const recorded = diary.entries.find((item) => item.kind === 'event' && item.id === draft.id);
  const confirmed = !!recorded;
  const [locked, setLocked] = useState(Boolean(initial.render));
  const [editing, setEditing] = useState<number | null>(null);
  const [packing, setPacking] = useState(false);
  async function exportScript(index: number | null) {
    setPacking(true);
    try {
      const sceneId = draft.snapshot.scene?.id;
      const [roles, scenes] = await Promise.all([vlogApi.roles(), sceneId ? api.scenes() : Promise.resolve([])]);
      const { bytes, missing } = await scriptPackage(draft, index, diary, roles.find(r => r.id === draft.snapshot.character.id), scenes.find(s => s.id === sceneId), API_BASE);
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'application/zip' }));
      link.download = `${draft.topic.replace(/[\\/:*?"<>|]/g, '_').slice(0, 70)}-${index === null ? '整期' : `第${index + 1}段`}-脚本.zip`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
      toast(missing.length ? '脚本已导出，未配置的素材已列在使用说明中' : '脚本和素材已导出', 'ok');
    } catch (error) { toast((error as Error).message, 'fail'); }
    finally { setPacking(false); }
  }
  const [progress, setProgress] = useState<RenderStatus>();
  const [refresh, setRefresh] = useState(0);
  const filming = activeTask(progress?.export) || progress?.shots.some(activeTask);
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const next = await vlogApi.status(project, initial.id);
        if (disposed) return;
        setProgress(next);
        onDiary(next.diary);
        if (next.locked) setLocked(true);
        if (activeTask(next.export) || next.shots.some(activeTask)) timer = setTimeout(poll, 6000);
      } catch (error) {
        if (!disposed) {
          toast((error as Error).message, 'fail');
          timer = setTimeout(poll, 10000);
        }
      }
    }
    void poll();
    return () => { disposed = true; clearTimeout(timer); };
  }, [project, initial.id, onDiary, refresh, toast]);
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  const total = draft.beats.reduce((sum, item) => sum + item.seconds, 0);
  const selfie = draft.beats.reduce((sum, item) => sum + (item.type === 'selfie' ? item.seconds : 0), 0);
  const percentage = total ? Math.round(selfie / total * 100) : 0;

  async function submit() {
    if (editing === null) return;
    setBusy(true);
    try {
        const shot = editing + 1;
        const next = await vlogApi.editShot(project, saved, shot, draft.beats[editing]);
        setSaved(next);
        setDraft(next);
        setOriginalBeats(next.beats);
        setEditing(null);
        try {
          const retake = Boolean(progress?.shots[editing]);
          await vlogApi.render(project, next, shot, retake);
          toast(`已提交第 ${shot} 段${retake ? '重拍' : '生成'}`, 'ok');
        } catch (error) { toast(`修改已保存，请在此段重试：${(error as Error).message}`, 'fail'); }
        finally { setProgress(undefined); setRefresh((value) => value + 1); }
    } catch (error) { toast((error as Error).message, 'fail'); }
    finally { setBusy(false); }
  }

  async function generate(shot: number | null) {
    setBusy(true);
    try {
      const episode = dirty ? await vlogApi.saveEpisode(project, draft) : saved;
      if (dirty) { setSaved(episode); setDraft(episode); setOriginalBeats(episode.beats); }
      const redo = shot !== null && progress?.shots[shot - 1]?.status === 'succeeded';
      const task = await vlogApi.render(project, episode, shot, redo);
      setLocked(true);
      setProgress(current => current && (shot === null ? { ...current, export: task } : {
        ...current, export: null, shots: episode.beats.map((_, i) => i === shot - 1 ? task : current.shots[i] ?? null),
      }));
    } catch (error) { toast((error as Error).message, 'fail'); }
    finally { setBusy(false); setRefresh(value => value + 1); }
  }

  async function deleteEpisode() {
    if (busy || !await confirmAction(`永久删除「${saved.topic}」及本期节拍？如果本期已有视频或素材，也会一起删除。角色记忆会保留。`)) return;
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

  async function changeStructure(index: number, action: 'insert' | 'remove') {
    if (action === 'remove' && !await confirmAction(`删除第 ${index + 1} 段？其余片段会重新编号并保留已有视频。`)) return;
    setBusy(true);
    try {
      const next = await vlogApi.structure(project, saved, index + 1, action);
      const remaining = [...draft.beats];
      if (action === 'insert') remaining.splice(index + 1, 0, next.beats[index + 1]);
      else remaining.splice(index, 1);
      setSaved(next); setDraft({ ...next, beats: remaining }); setOriginalBeats(next.beats);
      setProgress(undefined); setRefresh(v => v + 1);
    } catch (error) { toast((error as Error).message, 'fail'); }
    finally { setBusy(false); }
  }

  return <article className="card stack">
    <header className="page-head">
      <b>{draft.topic}</b>
      <div className="row wrap" style={{ marginInlineStart: 'auto', gap: 8 }}>
        <button type="button" className="btn primary" disabled={busy || !progress || filming || editing !== null || draft.beats.length >= 8}
          onClick={() => void changeStructure(draft.beats.length - 1, 'insert')}>{draft.beats.length >= 8 ? '已满 8 段' : '新增片段'}</button>
        <button type="button" className="btn" disabled={packing} onClick={() => void exportScript(null)}>导出整期脚本</button>
        <button className="btn danger" type="button" disabled={busy} aria-label={`删除故事：${draft.topic}`} onClick={() => void deleteEpisode()}>删除故事</button>
      </div>
    </header>
    {draft.story && <section className="stack tight"><strong>故事正文</strong><div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{draft.story}</div></section>}
    <fieldset className="card stack" disabled={busy || !!filming}><legend>本期拍摄要求</legend>
      <textarea aria-label="本期拍摄要求" maxLength={600} rows={3} value={styleInput} onChange={e => setStyleInput(e.target.value)} />
      <div className="row wrap"><button type="button" className="btn" disabled={styleInput === (saved.filmingStyle ?? '')} onClick={() => void saveStyle()}>保存本期要求</button>
        <small className="muted">保存后用于本故事的首帧生成、片段视频和即梦提示词。留空可关闭。</small></div>
    </fieldset>
    <details open>
      <summary>{draft.beats.length} 段 / {total} 秒{draft.snapshot.scene ? ` · 场景：${draft.snapshot.scene.name}` : ''}{confirmed ? ' · 已记入日记' : ''}</summary>
      <VlogOpening project={project} episode={draft} disabled={!!(busy || filming)} />
      <form className="stack" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <p className="muted">对镜 {percentage}% · POV 空镜 {100 - percentage}%
          {draft.source === 'demo' ? ' · 演示模板（未配置文本模型）' : ''}</p>
        {draft.beats.map((beat, index) => <fieldset className="card stack" key={index} disabled={busy}>
          <legend><span className="row wrap"><span>第 {index + 1} 段</span><span className="row">
            {progress?.locked && editing === null && <button type="button" className="btn small" disabled={busy || filming} onClick={() => setEditing(index)}>{progress.shots[index] ? '编辑重拍' : '编辑片段'}</button>}
            <button type="button" className="btn small" disabled={!progress || filming || editing !== null || draft.beats.length >= 8} onClick={() => void changeStructure(index, 'insert')}>在此段后新增</button>
            <button type="button" className="btn small danger" disabled={!progress || filming || editing !== null || draft.beats.length <= 1} onClick={() => void changeStructure(index, 'remove')}>删除此段</button>
          </span></span></legend>
          <div className="vlog-beat-columns"><fieldset className="stack" style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }} disabled={(confirmed || locked) && editing !== index}>
          <div className="row wrap">
            <Field label="类型"><select value={beat.type} onChange={(e) => changeBeat(index, { type: e.target.value as Beat['type'] })}>
              <option value="selfie">对镜自拍</option><option value="pov">第一人称空镜</option>
            </select></Field>
            <Field label="时长（秒）" hint="1–60 秒，整数"><input type="number" min={1} max={60} step={1} required
              value={beat.seconds || ''} onChange={e => changeBeat(index, { seconds: Number(e.target.value) })} /></Field>
          </div>
          <small className="muted">输入 @ 引用场景或本档角色</small>
          {BEAT_FIELDS.map(([field, label]) => <ClipField key={field} label={label} value={beat[field]} required={field === 'scene' || field === 'action'} maxLength={field === 'continuity' ? 400 : 240}
            assets={[{ kind: '角色', id: draft.snapshot.character.id, name: draft.snapshot.character.name, description: draft.snapshot.character.look }, ...scenes.map(s => ({ ...s, kind: '场景' }))]}
            change={value => changeBeat(index, { [field]: value })} />)}
          </fieldset>
          <div className="stack vlog-beat-media"><strong>片段视频</strong>
          {editing === index ? <div className="row wrap"><button className="btn primary" disabled={busy || filming}>{progress?.shots[index] ? '保存并重拍此段' : '保存并生成此段视频'}</button>
            <button type="button" className="btn" onClick={() => { setDraft(saved); setEditing(null); }}>取消</button>
            <span className="muted">仅重新生成此段。已有整片需重新合成。</span></div> : <div className="row wrap">
            <button type="button" className="btn" disabled={!progress || editing !== null || activeTask(progress.export) || activeTask(progress.shots[index])}
              onClick={() => void generate(index + 1)}>{progress?.shots[index]?.status === 'succeeded' ? '重新生成视频' : JSON.stringify(beat) !== JSON.stringify(originalBeats[index]) ? '保存并生成此段视频' : '生成视频'}</button>
            <span className="muted">{progress ? TASK_LABEL[progress.shots[index]?.status ?? ''] ?? '未生成' : '读取进度中'}</span>
          </div>}
          {progress?.shots[index]?.status === 'succeeded' && <video controls preload="metadata" width={180} aria-label={`第 ${index + 1} 段视频`} src={vlogApi.video(project, saved.id, String(index + 1), progress.shots[index]?.id)} />}
          <div className="row">
            <button type="button" className="btn small" disabled={!roles} onClick={async () => {
              try { await navigator.clipboard.writeText(shotPrompt(draft, index, roles?.find(r => r.id === draft.snapshot.character.id))); toast('本段完整提示词已复制，可粘贴到即梦', 'ok'); }
              catch { toast('无法访问剪贴板，请导出此段脚本并复制逐段提示词', 'fail'); }
            }}>复制即梦提示词</button>
            <button type="button" className="btn small" disabled={packing} onClick={() => void exportScript(index)}>导出此段脚本</button>
          </div>
          </div></div>
        </fieldset>)}
        {(recorded || draft.event) && <p className="muted">{recorded ? '已记录' : '合成后自动记录'}：{recorded?.text ?? draft.event}</p>}
      </form>
      <button type="button" className="btn primary" disabled={busy || dirty || editing !== null || !progress || progress.shots.length !== saved.beats.length || !progress.shots.every(task => task?.status === 'succeeded') || activeTask(progress.export) || progress.export?.status === 'succeeded'}
        onClick={() => void generate(null)}>合成竖屏成片</button>
      {progress?.export && <span className="muted">{TASK_LABEL[progress.export.status]}</span>}
      {progress?.export?.status === 'succeeded' && <div className="stack"><video controls preload="metadata" width={270} src={vlogApi.video(project, saved.id, 'preview', progress.export.id)} />
        <a href={vlogApi.video(project, saved.id, 'download', progress.export.id)}>下载成片 MP4</a></div>}
    </details>
  </article>;
}

const TASK_LABEL: Record<string, string> = {
  submitting: '待引擎确认，可重新提交', queued: '排队中', running: '生成中', succeeded: '已完成', failed: '失败，可重试', cancelled: '已取消',
};
const activeTask = (task: RenderTask | null | undefined) => task?.status === 'queued' || task?.status === 'running';
