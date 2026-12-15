import { useConfirmAction } from "../components/WorkspaceTheme";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { readIntelDraft } from '../intelligence-handoff';
import { api, API_BASE, SUBJECT_LABELS } from '../api';
import { VlogOpening } from './VlogOpening';
import { CardDelete } from '../components/CardDelete';
import { scriptPackage } from '../vlog-export';
import { Empty, ErrorBox, Field, Loading } from '../components/ui';
import { go, href, useAsync, useOnProjectJobFinished, useToast } from '../hooks';
import { publishApi } from '../publish-api';
import {
  BEAT_TRANSITION_LABELS,
  BGM_PRESET_LABELS,
  CHANNEL_STATUS_LABELS,
  DEFAULT_PACKAGING,
  PLATFORM_LABELS,
  SAFE_ZONE_LABELS,
  SEGMENT_MODE_LABELS,
  SUBTITLE_STYLE_LABELS,
  TARGET_PLATFORMS,
  vlogApi,
  type Beat,
  type BeatTransition,
  type BgmPreset,
  type ChannelLanguage,
  type ChannelProfile,
  type ChannelStatus,
  type Diary,
  type Episode,
  type ManualStory,
  type PackagingConfig,
  type RenderStatus,
  type RenderTask,
  type SafeZonePreset,
  type SegmentMode,
  type SubtitleStylePreset,
  type TargetPlatform,
} from '../vlog-api';

export function VlogCreate({ idea, draftId }: { idea?: string; draftId?: string }) {
  const { data: roles, error, reload } = useAsync(vlogApi.roles, []);
  const draft = useMemo(() => readIntelDraft(draftId), [draftId]);
  const [title, setTitle] = useState((draft?.topic || idea || '').slice(0, 80));
  const [role, setRole] = useState('');
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  async function create(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    try {
      const created = await vlogApi.create(title, role);
      if (draftId) go('vlog', created.id, 'draft', draftId);
      else if (idea) go('vlog', created.id, 'idea', idea);
      else go('vlog', created.id);
    }
    catch (error) { toast((error as Error).message, 'fail'); }
    finally { setBusy(false); }
  }

  return <div className="stack">
    <div className="page-head">
      <div><a href={href('vlog')} className="small muted">← Vlog</a><h1>新建角色 Vlog</h1></div>
    </div>
    <p className="muted">选一个角色开一档连载，每期都有独立的节拍草稿。</p>
    {error ? <ErrorBox error={error} onRetry={reload} /> : !roles ? <Loading /> : !roles.length ? (
      <Empty title="还没有角色"><a href={href('assets', 'characters')}>去资产库创建角色</a></Empty>
    ) : <form className="card stack" onSubmit={create}>
      <div className="form-row">
        <Field size="md" label="连载名称"><input required maxLength={80} value={title} onChange={(e) => setTitle(e.target.value)} /></Field>
        <Field size="md" label="角色"><select required value={role} onChange={(e) => setRole(e.target.value)}>
          <option value="">选择资产库角色</option>
          {roles.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></Field>
      </div>
      <div><button className="btn primary" disabled={busy || !title.trim() || !role}>创建 Vlog 项目</button></div>
    </form>}
  </div>;
}

export function VlogList() {
  const { data: vlogs, error, reload } = useAsync(vlogApi.list, []);
  useOnProjectJobFinished(null, reload);
  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>Vlog</h1>
          <div className="muted">角色 Vlog 连载 · 选一个角色开一档连载，按期生成故事与节拍成片</div>
        </div>
        <div className="row wrap">
          <a className="btn" href={href('batches')}>批量生产</a>
          <a className="btn primary" href={href('vlog', 'new')}>新建角色 Vlog</a>
        </div>
      </div>
      {error ? <ErrorBox error={error} onRetry={reload} /> : !vlogs ? <Loading /> : !vlogs.length ? (
        <Empty title="还没有 Vlog 连载">点击右上角「新建角色 Vlog」从已有角色开一档连载。</Empty>
      ) : <VlogProjects data={vlogs} reload={reload} />}
    </div>
  );
}

export function VlogProjects({ data, reload }: { data: Awaited<ReturnType<typeof vlogApi.list>>; reload: () => void }) {
  return <div className="project-grid">
    {data.map((item) => <div key={item.id} className="deletable"><a className="project-card" href={href('vlog', item.id)}>
      <div className="cover vlog-cover"><span className="muted">暂无首帧</span>{!!item.episodeCount && <img loading="lazy" alt="" src={vlogApi.cover(item.id)} onError={e => { e.currentTarget.hidden = true; }} />}</div>
      <div className="project-body"><div className="project-title">{item.title}</div>
        <div className="muted small">{item.characterName} · {item.episodeCount} 个故事 · {item.shotCount} 个片段</div>
        {item.channel && <div className="muted small">
          {item.channel.platforms.map((p) => PLATFORM_LABELS[p]).join('/')} · 每 {item.channel.cadenceDays} 天 · {CHANNEL_STATUS_LABELS[item.channel.status]}
        </div>}</div>
    </a><CardDelete name={item.title} detail={`将删除本项目、草稿、${item.episodeCount} 个故事及其生成素材。角色和角色记忆保留。`} remove={async () => { await vlogApi.remove(item.id); reload(); }} /></div>)}
  </div>;
}

export function VlogDetail({ id, episodeId, idea, draftId }: { idea?: string; draftId?: string; id: string; episodeId?: string }) {
  const { data, error, reload } = useAsync(() => vlogApi.detail(id), [id]);
  if (error) return <ErrorBox error={error} onRetry={reload} />;
  if (!data || data.project.id !== id) return <Loading />;
  return <VlogWorkspace idea={idea} draftId={draftId} key={id} id={id} initial={data} episodeId={episodeId} />;
}

function VlogWorkspace({ id, initial, episodeId, idea, draftId }: { idea?: string; draftId?: string; id: string; initial: Awaited<ReturnType<typeof vlogApi.detail>>; episodeId?: string }) {
  const confirmAction = useConfirmAction();
  const draft = useMemo(() => readIntelDraft(draftId), [draftId]);
  const [diary, setDiary] = useState(initial.diary);
  const receiveDiary = useCallback((next: Diary) => setDiary((current) => next.version > current.version ? next : current), []);
  const [episodes, setEpisodes] = useState(initial.project.episodes);
  const [topic, setTopic] = useState(draft?.topic || idea || '');
  const [batch, setBatch] = useState(initial.project.storyBatch);
  const [selected, setSelected] = useState<number>();
  const [segmentMode, setSegmentMode] = useState<SegmentMode>('auto');
  const [busy, setBusy] = useState<'stories' | 'beats' | 'deleting' | 'manual-save' | 'manual-beats'>();
  const [savedManual, setSavedManual] = useState(initial.project.manualStory);
  const [manual, setManual] = useState(() => {
    if (initial.project.manualStory) return initial.project.manualStory;
    if (draft?.story) return { title: draft.topic.slice(0, 80), story: draft.story.slice(0, 600) };
    return undefined;
  });
  const [draftNoticeDismissed, setDraftNoticeDismissed] = useState(false);
  const manualDirty = manual?.title !== savedManual?.title || manual?.story !== savedManual?.story;
  const { data: scenes, error: sceneError, reload: reloadScenes } = useAsync(api.scenes, []);
  const roles = useAsync(vlogApi.roles, []);
  const input = useRef<HTMLInputElement>(null);
  const [cursor, setCursor] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const [picked, setPicked] = useState<Record<string, string>>({});
  const toast = useToast();
  const { characterId, characterName } = initial.project;
  const [channel, setChannel] = useState<ChannelProfile | undefined>(initial.project.channel);
  const roleProfile = roles.data?.find((item) => item.id === characterId);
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
      const episode = await vlogApi.generate(id, batch.id, selected, segmentMode);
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
        const episode = await vlogApi.generateManual(id, saved.id, segmentMode);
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

  if (episodeId) {
    const episode = episodes.find(item => item.id === episodeId);
    return <div className="stack">
      <div><a href={href('vlog', id)}>← 返回故事列表</a></div>
      {roles.error && <ErrorBox error={roles.error} onRetry={roles.reload} />}
      {episode ? <EpisodeEditor project={id} initial={episode} channel={channel} diary={diary} onDiary={receiveDiary}
        scenes={scenes ?? []} roles={roles.data} onDelete={() => go('vlog', id)} /> : <p>这个故事不存在或已删除。</p>}
    </div>;
  }
  return <div className="stack">
    <div className="page-head"><div><a href={href('vlog')} className="small muted">← Vlog</a><h1>{initial.project.title}</h1></div>
      <span className="muted">角色 Vlog · {initial.project.characterName}{roleProfile?.subject_type && roleProfile.subject_type !== 'human' ? `（${SUBJECT_LABELS[roleProfile.subject_type]}）` : ''}</span></div>
    <section className="stack tight" aria-label="故事列表">
      <h2>故事列表 <small className="muted">{episodes.length} 个故事</small></h2>
      {episodes.length ? <div className="project-grid story-entry-grid">{episodes.map(episode =>
        <a key={episode.id} className="project-card project-body story-entry" href={href('vlog', id, 'story', episode.id)}>
          <strong className="project-title">{episode.topic || '未命名故事'}</strong>
          <span className="row wrap small"><span className="muted">{episode.beats.length} 段 · {episode.beats.reduce((sum, beat) => sum + beat.seconds, 0)} 秒</span><span>进入故事 →</span></span>
        </a>)}</div> : <span className="muted">还没有故事，可在下方新建一期。</span>}
    </section>
    <ChannelCard id={id} saved={channel} role={roleProfile} onSaved={setChannel} />
    {draft?.story && initial.project.manualStory && !draftNoticeDismissed && (
      <div className="card row wrap" style={{ justifyContent: 'space-between' }}>
        <span className="small muted">检测到来自情报中心的选题脚本草稿，当前下方已有手写故事，未自动覆盖。</span>
        <div className="row wrap">
          <button
            type="button"
            className="btn small"
            onClick={() => {
              setManual({ ...initial.project.manualStory, title: draft.topic.slice(0, 80), story: draft.story!.slice(0, 600) });
              setDraftNoticeDismissed(true);
            }}
          >
            用情报选题脚本覆盖下方手写故事
          </button>
          <button type="button" className="btn small" onClick={() => setDraftNoticeDismissed(true)}>忽略</button>
        </div>
      </div>
    )}
    <form className="card stack" onSubmit={proposeStories} onBlur={(e) => {
      if (!e.currentTarget.contains(e.relatedTarget)) setMenuOpen(false);
    }}>
      <h2>新建一期</h2>
      <Field size="lg" label="故事灵感（选填）" hint="留空也可以生成故事。输入 @ 可指定资产库场景。">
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
      {mention && <div className="mention-menu stack tight" aria-label="可引用的资产">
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
        <a className="btn" href={href('batches', 'new', 'vlog_topics', id)}>批量投喂选题</a>
      </div>
    </form>
    {manual && <form className="card stack" id="manual-vlog-story" onSubmit={(e) => { e.preventDefault(); void saveManual(manual); }}>
      <div className="page-head"><h2>手写故事</h2>
        <button type="button" className="btn danger" disabled={!!busy} onClick={() => void deleteManual()}>删除故事</button>
      </div>
      <Field size="md" label="故事标题（选填）"><input id="manual-vlog-title" maxLength={80} value={manual.title} disabled={!!busy}
        onChange={(e) => setManual({ ...manual, title: e.target.value })} /></Field>
      <Field size="full" label="故事正文" hint="写下这期发生了什么。可以先存草稿，写好后再生成节拍。">
        <textarea rows={5} maxLength={600} value={manual.story} disabled={!!busy}
          onChange={(e) => setManual({ ...manual, story: e.target.value })} />
      </Field>
      <div className="form-row">
        <Field size="md" label="片段模式">
          <select value={segmentMode} disabled={!!busy} onChange={(e) => setSegmentMode(e.target.value as SegmentMode)}>
            {(Object.keys(SEGMENT_MODE_LABELS) as SegmentMode[]).map((m) => (
              <option key={m} value={m}>{SEGMENT_MODE_LABELS[m]}</option>
            ))}
          </select>
        </Field>
        <button className="btn" disabled={!!busy || !manualDirty}>保存故事草稿</button>
        <button type="button" className="btn primary" disabled={!!busy || !manual.story.trim()}
          onClick={() => void saveManual(manual, true)}>{busy === 'manual-beats' ? '正在生成节拍…' : '用手写故事生成节拍'}</button>
      </div>
    </form>}
    {batch && <form className="card stack" onSubmit={generateBeats}>
      <fieldset className="stack" disabled={!!busy}>
        <legend>选择本期故事</legend>
        {batch.stories.map((story, i) => <div className={`sub-panel selectable-card stack tight ${selected === i ? 'on' : ''}`} key={story.title}>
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
      <div className="form-row">
        <Field size="md" label="片段模式">
          <select value={segmentMode} disabled={!!busy} onChange={(e) => setSegmentMode(e.target.value as SegmentMode)}>
            {(Object.keys(SEGMENT_MODE_LABELS) as SegmentMode[]).map((m) => (
              <option key={m} value={m}>{SEGMENT_MODE_LABELS[m]}</option>
            ))}
          </select>
        </Field>
        <div><button className="btn primary" disabled={!!busy || selected === undefined}>{busy === 'beats' ? '正在生成节拍…' : '用选中的故事生成节拍'}</button></div>
      </div>
    </form>}
    <DiaryEditor id={id} saved={diary} onSaved={receiveDiary} />
    {roles.error && <ErrorBox error={roles.error} onRetry={roles.reload} />}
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
      {draft.entries.map((item) => <Field size="full" key={item.id} label={item.kind === 'setting' ? '角色设定' : new Date(item.at).toLocaleDateString()}>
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
  label: string; value: string; assets: ClipAsset[]; required: boolean; maxLength: number; change: (value: string, asset?: ClipAsset) => void;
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
    change(insert + end, asset); setCursor(null);
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(insert.length, insert.length); });
  }
  return <div onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setCursor(null); }}>
    <Field size="full" label={label}><input ref={input} value={value} required={required} maxLength={maxLength} autoComplete="off"
      onClick={e => setCursor(e.currentTarget.selectionStart)}
      onChange={e => { change(e.target.value); setCursor(e.target.selectionStart); setActive(0); }}
      onKeyDown={e => {
        if (!mention || e.nativeEvent.isComposing) return;
        if (e.key === 'Escape' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') setCursor(null);
        if (e.key === 'Enter') { e.preventDefault(); if (options[active]) choose(options[active]); }
        if (options.length && ['ArrowUp', 'ArrowDown'].includes(e.key)) { e.preventDefault(); setActive((active + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length); }
      }} /></Field>
    {mention && <div className="mention-menu stack tight" aria-label="片段素材候选">{options.map((asset, i) => <button type="button" className="list-row" key={`${asset.kind}:${asset.id}`} onMouseDown={e => e.preventDefault()} onClick={() => choose(asset)}>{active === i ? '› ' : ''}{asset.kind} · {asset.name}</button>)}{!options.length && <small className="muted" style={{ padding: '4px 8px' }}>没有匹配的素材</small>}</div>}
  </div>;
}

function EpisodeEditor({ project, initial, channel, diary, onDiary, onDelete, scenes, roles }: {
  roles: Awaited<ReturnType<typeof vlogApi.roles>> | null;
  scenes: Awaited<ReturnType<typeof api.scenes>>;
  project: string; initial: Episode; channel?: ChannelProfile; diary: Diary; onDiary: (next: Diary) => void; onDelete: () => void;
}) {
  const confirmAction = useConfirmAction();
  const [saved, setSaved] = useState(initial);
  const [draft, setDraft] = useState(initial);
  const [originalBeats, setOriginalBeats] = useState<Array<Beat | null>>(initial.beats);
  const [styleInput, setStyleInput] = useState(initial.filmingStyle ?? '');
  const singlePlatform = channel?.platforms.length === 1 ? channel.platforms[0] : undefined;
  const fallbackSafeZone: SafeZonePreset =
    singlePlatform && singlePlatform in SAFE_ZONE_LABELS ? (singlePlatform as SafeZonePreset) : 'universal';
  const defaultPack: PackagingConfig = {
    ...DEFAULT_PACKAGING,
    safeZone: fallbackSafeZone,
    ...channel?.packaging,
    ...initial.packaging,
  };
  const [packDraft, setPackDraft] = useState<PackagingConfig>(defaultPack);
  const [packBusy, setPackBusy] = useState(false);
  const [variantBusy, setVariantBusy] = useState(false);
  const [sendingPublish, setSendingPublish] = useState<string | null>(null);

  async function sendToPublishCenter(variantLanguage?: 'zh' | 'en') {
    const key = variantLanguage ?? 'main';
    setSendingPublish(key);
    try {
      const pack = await publishApi.createPack({
        sourceKind: 'vlog',
        projectId: project,
        episodeId: saved.id,
        ...(variantLanguage && { variantLanguage }),
      });
      toast('已导入发布中心', 'ok');
      go('publish', 'pack', pack.id);
    } catch (error) {
      toast((error as Error).message, 'fail');
    } finally {
      setSendingPublish(null);
    }
  }

  async function savePackaging() {
    setPackBusy(true);
    try {
      const next = await vlogApi.savePackaging(project, saved.id, packDraft);
      setSaved(next);
      setDraft((cur) => ({ ...cur, packaging: next.packaging }));
      if (next.packaging) setPackDraft(next.packaging);
      toast('成片后期包装配置已保存（点击“合成/重新合成成片”生效）', 'ok');
    } catch (error) { toast((error as Error).message, 'fail'); }
    finally { setPackBusy(false); }
  }

  async function deriveVariant(targetLang: ChannelLanguage) {
    setVariantBusy(true);
    try {
      await vlogApi.createVariant(project, saved.id, { language: targetLang });
      toast(`已提交${targetLang === 'en' ? '英文' : '中文'}派生版本渲染任务`, 'ok');
      setRefresh((v) => v + 1);
    } catch (error) { toast((error as Error).message, 'fail'); }
    finally { setVariantBusy(false); }
  }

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
      const { bytes, missing } = await scriptPackage(draft, index, diary, roles.find(r => r.id === draft.snapshot.character.id), scenes.find(s => s.id === sceneId), API_BASE, await vlogApi.prompts(project, draft));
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
        const variantRunning = Object.values(next.variants ?? {}).some((item) => activeTask(item?.export));
        if (activeTask(next.export) || next.shots.some(activeTask) || variantRunning) timer = setTimeout(poll, 6000);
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
  const onScreen = draft.beats.reduce((sum, item) => sum + (item.type !== 'pov' ? item.seconds : 0), 0);
  const percentage = total ? Math.round(onScreen / total * 100) : 0;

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
      const redo = shot === null
        ? progress?.export?.status === 'succeeded'
        : progress?.shots[shot - 1]?.status === 'succeeded';
      const task = await vlogApi.render(project, episode, shot, redo);
      setLocked(true);
      setProgress(current => current && (shot === null ? { ...current, export: task } : {
        ...current, export: null, shots: episode.beats.map((_, i) => i === shot - 1 ? task : current.shots[i] ?? null),
      }));
    } catch (error) { toast((error as Error).message, 'fail'); }
    finally { setBusy(false); setRefresh(value => value + 1); }
  }

  async function generateAll() {
    setBusy(true);
    try {
      const episode = dirty ? await vlogApi.saveEpisode(project, draft) : saved;
      if (dirty) { setSaved(episode); setDraft(episode); setOriginalBeats(episode.beats); }
      const { jobs } = await vlogApi.renderAll(project, episode);
      setLocked(true);
      setProgress((current) => ({
        locked: true,
        diary: current?.diary ?? diary,
        export: null,
        shots: jobs,
      }));
      toast(`已为 ${jobs.length} 个片段排队生成视频`, 'ok');
    } catch (error) { toast((error as Error).message, 'fail'); }
    finally { setBusy(false); setRefresh((value) => value + 1); }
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
    {draft.publishMeta && <section className="card stack tight">
      <div className="row wrap" style={{ justifyContent: 'space-between' }}>
        <strong>发布文案与标签</strong>
        <button type="button" className="btn small" onClick={async () => {
          const text = `${draft.publishMeta!.caption}${draft.publishMeta!.hashtags.length ? `\n${draft.publishMeta!.hashtags.map((t) => `#${t}`).join(' ')}` : ''}`;
          try { await navigator.clipboard.writeText(text); toast('发布文案已复制', 'ok'); }
          catch { toast('无法访问剪贴板', 'fail'); }
        }}>复制文案</button>
      </div>
      <div>{draft.publishMeta.caption}</div>
      {draft.publishMeta.hashtags.length > 0 && <div className="muted small">{draft.publishMeta.hashtags.map((t) => `#${t}`).join(' ')}</div>}
    </section>}
    <fieldset className="card stack" disabled={busy || !!filming}><legend>本期拍摄要求</legend>
      <textarea aria-label="本期拍摄要求" maxLength={600} rows={3} value={styleInput} onChange={e => setStyleInput(e.target.value)} />
      <div className="row wrap"><button type="button" className="btn" disabled={styleInput === (saved.filmingStyle ?? '')} onClick={() => void saveStyle()}>保存本期要求</button>
        <small className="muted">保存后用于本故事的首帧生成、片段视频和即梦提示词。留空可关闭。</small></div>
    </fieldset>
    <section className="stack">
      <header className="stack tight">
        <small className="muted">全故事分镜</small>
        <h2 style={{ margin: 0, fontSize: '18px' }}>{draft.beats.length} 段 · 共 {total} 秒</h2>
        <small className="muted">主角入镜 {percentage}% · POV 空镜 {100 - percentage}%{draft.snapshot.scene ? ` · 场景：${draft.snapshot.scene.name}` : ''}{confirmed ? ' · 已记入日记' : ''}{draft.source === 'demo' ? ' · 演示模板（未配置文本模型）' : ''}</small>
      </header>
      <VlogOpening project={project} episode={draft} disabled={!!(busy || filming)} />
      <form className="stack" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <h3 style={{ margin: 0 }}>片段列表</h3>
        {draft.beats.map((beat, index) => <fieldset className="card stack" key={index} disabled={busy}>
          <legend><span className="row wrap"><span>第 {index + 1} 段</span><span className="row">
            {progress?.locked && editing === null && <button type="button" className="btn small" disabled={busy || filming} onClick={() => setEditing(index)}>{progress.shots[index] ? '编辑重拍' : '编辑片段'}</button>}
            <button type="button" className="btn small" disabled={!progress || filming || editing !== null || draft.beats.length >= 8} onClick={() => void changeStructure(index, 'insert')}>在此段后新增</button>
            <button type="button" className="btn small danger" disabled={!progress || filming || editing !== null || draft.beats.length <= 1} onClick={() => void changeStructure(index, 'remove')}>删除此段</button>
          </span></span></legend>
          <div className="vlog-beat-columns"><fieldset className="stack" style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }} disabled={(confirmed || locked) && editing !== index}>
          <div className="form-row">
            <Field size="sm" label="类型"><select value={beat.type} onChange={(e) => changeBeat(index, { type: e.target.value as Beat['type'] })}>
              <option value="selfie">对镜自拍</option>
              <option value="third_person">第三人称跟拍</option>
              <option value="closeup">主体 / 细节特写</option>
              <option value="pov">第一人称空镜</option>
            </select></Field>
            <Field size="xs" label="时长（秒）" hint="1–60 秒，整数"><input type="number" min={1} max={60} step={1} required
              value={beat.seconds || ''} onChange={e => changeBeat(index, { seconds: Number(e.target.value) })} /></Field>
            {index > 0 && <Field size="md" label="与上段衔接">
              <select value={beat.transition ?? 'cut'} onChange={(e) => changeBeat(index, { transition: e.target.value as BeatTransition })}>
                {(Object.keys(BEAT_TRANSITION_LABELS) as BeatTransition[]).map((t) => (
                  <option key={t} value={t}>{BEAT_TRANSITION_LABELS[t]}</option>
                ))}
              </select>
            </Field>}
          </div>
          <small className="muted">输入 @ 引用场景或本档角色</small>
          {BEAT_FIELDS.map(([field, label]) => <ClipField key={field} label={label} value={beat[field]} required={field === 'scene' || field === 'action'} maxLength={field === 'continuity' ? 400 : 240}
            assets={field === 'line'
              ? [{ kind: '角色', id: draft.snapshot.character.id, name: draft.snapshot.character.name, description: draft.snapshot.character.look }]
              : [{ kind: '角色', id: draft.snapshot.character.id, name: draft.snapshot.character.name, description: draft.snapshot.character.look }, ...scenes.map(s => ({ ...s, kind: '场景' }))]}
            change={(value, asset) => changeBeat(index, { [field]: value, ...(field !== 'line' && asset?.kind === '场景' && { sceneAssetId: asset.id }) })} />)}
          {beat.sceneAssetId && (() => {
            const boundScene = scenes.find(s => s.id === beat.sceneAssetId);
            return <div className="stack tight">
              <div className="row wrap"><small>场景参考图：{boundScene?.name || '已绑定场景'} · H3 生成时发送给 fal</small><button className="btn small" type="button" onClick={() => changeBeat(index, { sceneAssetId: undefined })}>解除绑定</button></div>
              {boundScene && !boundScene.image && <small style={{ color: 'var(--danger, #c62828)' }}>⚠ 该场景尚未上传或生成场景图，请先到资产库补图或解除绑定</small>}
            </div>;
          })()}
          </fieldset>
          <div className="stack vlog-beat-media"><strong>片段视频</strong>
          {editing === index ? <div className="row wrap"><button className="btn primary" disabled={busy || filming}>{progress?.shots[index] ? '保存并重拍此段' : '保存并生成此段视频'}</button>
            <button type="button" className="btn" onClick={() => { setDraft(saved); setEditing(null); }}>取消</button>
            <span className="muted">仅重新生成此段。已有整片需重新合成。</span></div> : <div className="row wrap">
            <button type="button" className="btn" disabled={!progress || editing !== null || activeTask(progress.export) || activeTask(progress.shots[index])}
              onClick={() => void generate(index + 1)}>{progress?.shots[index]?.status === 'succeeded' ? '重新生成视频' : JSON.stringify(beat) !== JSON.stringify(originalBeats[index]) ? '保存并生成此段视频' : '生成视频'}</button>
            <span className="muted">{progress ? TASK_LABEL[progress.shots[index]?.status ?? ''] ?? '未生成' : '读取进度中'}</span>
          </div>}
          {index > 0 && beat.transition === 'continue' && (
            <small className="muted">生成时自动截取第 {index} 段尾帧作为本段首帧，请先生成第 {index} 段视频。</small>
          )}
          {progress?.shots[index]?.status === 'succeeded' && <>
            <video controls preload="metadata" width={180} aria-label={`第 ${index + 1} 段视频`} src={vlogApi.video(project, saved.id, String(index + 1), progress.shots[index]?.id)} />
            {(() => {
              const vc = progress.shots[index]?.voiceConvert;
              const sc = progress.shots[index]?.speechCheck;
              const vcReasonLabel: Record<string, string> = {
                no_voice: '未绑定角色音色，已保留原声',
                no_engine: '未启用音色修正，已保留原声',
                no_audible_audio: '未检测到可转换人声，已保留原声',
              };
              const scReasonLabel = sc?.status === 'warn'
                ? sc.reason === 'speech_missing'
                  ? '⚠ 台词检测：未检测到明显说话声'
                  : sc.reason === 'speech_too_long'
                    ? `⚠ 台词检测：语音偏长（约 ${sc.active_sec ?? '-'}s / 预计 ${sc.expected_sec ?? '-'}s），请复听是否夹杂多余语句`
                    : `⚠ 台词检测：静音镜头检测到人声（约 ${sc.active_sec ?? '-'}s），请复听`
                : null;
              return <>
                {vc?.status === 'ok' && <small className="muted">音色已修正：{vc.voice || '角色音色'}（{vc.engine || 'S2S'}）</small>}
                {vc?.status === 'failed' && <small style={{ color: 'var(--danger, #c62828)' }}>⚠ 音色修正失败，当前为视频原声</small>}
                {vc?.status === 'skipped' && vc.reason && vc.reason !== 'no_line' && (
                  <small className="muted">{vcReasonLabel[vc.reason] ?? '音色修正已跳过'}</small>
                )}
                {scReasonLabel && <small style={{ color: 'var(--danger, #c62828)' }}>{scReasonLabel}</small>}
              </>;
            })()}
          </>}
          <div className="row">
            <button type="button" className="btn small" disabled={!roles} onClick={async () => {
              try { await navigator.clipboard.writeText((await vlogApi.prompts(project, draft))[index]); toast('本段完整提示词已复制，可粘贴到即梦', 'ok'); }
              catch (e) { toast(`未能复制：${(e as Error).message}`, 'fail'); }
            }}>复制即梦提示词</button>
            <button type="button" className="btn small" disabled={packing} onClick={() => void exportScript(index)}>导出此段脚本</button>
          </div>
          </div></div>
        </fieldset>)}
        {(recorded || draft.event) && <p className="muted">{recorded ? '已记录' : '合成后自动记录'}：{recorded?.text ?? draft.event}</p>}
      </form>
      <div className="card stack">
        <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <strong>成片后期包装（硬字幕安全区 · BGM 闪避 · 竖屏封面）</strong>
          <button type="button" className="btn small" disabled={packBusy || activeTask(progress?.export)} onClick={() => void savePackaging()}>
            {packBusy ? '保存中…' : '保存包装设置'}
          </button>
        </div>
        <PackagingFields value={packDraft} onChange={setPackDraft} showCoverText topicFallback={draft.topic} nicheFallback={channel?.niche} />
      </div>
      <div className="row wrap">
        <button type="button" className="btn" disabled={busy || editing !== null || !progress || !!filming || progress.shots.every(task => task?.status === 'succeeded')}
          onClick={() => void generateAll()}>一键生成全部片段</button>
        <button type="button" className="btn primary" disabled={busy || dirty || editing !== null || !progress || progress.shots.length !== saved.beats.length || !progress.shots.every(task => task?.status === 'succeeded') || activeTask(progress.export)}
          onClick={() => void generate(null)}>{progress?.export?.status === 'succeeded' ? '重新合成成片' : '合成竖屏成片'}</button>
      </div>
      {progress?.export && <span className="muted">{TASK_LABEL[progress.export.status]}</span>}
      {progress?.export?.status === 'succeeded' && <div className="stack">
        <div className="row wrap" style={{ alignItems: 'flex-start', gap: 16 }}>
          <div className="stack tight">
            <video controls preload="metadata" width={270} src={vlogApi.video(project, saved.id, 'preview', progress.export.id)} />
            <div className="row wrap">
              <a href={vlogApi.video(project, saved.id, 'download', progress.export.id)}>下载成片 MP4</a>
              <button type="button" className="btn small primary" disabled={sendingPublish !== null} onClick={() => void sendToPublishCenter()}>
                {sendingPublish === 'main' ? '导入中…' : '发送到发布中心'}
              </button>
            </div>
          </div>
          {packDraft.generateCover && <div className="stack tight">
            <img alt="竖屏封面预览" src={vlogApi.episodeCover(project, saved.id, progress.export.id)} style={{ width: 152, height: 270, objectFit: 'cover', borderRadius: 8 }}
              onError={(e) => { e.currentTarget.hidden = true; }} />
            <a href={vlogApi.episodeCoverDownload(project, saved.id, progress.export.id)}>下载竖屏封面 PNG</a>
          </div>}
        </div>
        {(() => {
          const otherLang: ChannelLanguage = (channel?.language ?? 'zh') === 'zh' ? 'en' : 'zh';
          const variant = progress.variants?.[otherLang];
          const allShotsReady = progress.shots.length === saved.beats.length && progress.shots.every((task) => task?.status === 'succeeded');
          return <div className="card stack tight">
            <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <strong>一鱼多吃 · 派生{otherLang === 'en' ? '英文版（TikTok / IG）' : '中文版（抖音）'}</strong>
              <button type="button" className="btn small" disabled={!allShotsReady || variantBusy || activeTask(variant?.export)}
                onClick={() => void deriveVariant(otherLang)}>
                {activeTask(variant?.export) ? '派生中…' : variant ? `重新派生${otherLang === 'en' ? '英文版' : '中文版'}` : `一键派生${otherLang === 'en' ? '英文版' : '中文版'}`}
              </button>
            </div>
            <small className="muted">复用已生成的动态片段，自动改编配音、安全区硬字幕与封面。</small>
            {variant && <div className="stack tight">
              <div className="muted small">标题：{variant.topic} · 状态：{TASK_LABEL[variant.export?.status ?? ''] ?? '待处理'}</div>
              {variant.publishMeta && <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
                <span className="small">{variant.publishMeta.caption} {variant.publishMeta.hashtags.map((t) => `#${t}`).join(' ')}</span>
                <button type="button" className="btn small" onClick={async () => {
                  const text = `${variant.publishMeta!.caption}${variant.publishMeta!.hashtags.length ? `\n${variant.publishMeta!.hashtags.map((t) => `#${t}`).join(' ')}` : ''}`;
                  try { await navigator.clipboard.writeText(text); toast('派生版文案已复制', 'ok'); }
                  catch { toast('无法访问剪贴板', 'fail'); }
                }}>复制派生文案</button>
              </div>}
              {variant.export?.status === 'succeeded' && <div className="row wrap" style={{ alignItems: 'flex-start', gap: 16 }}>
                <div className="stack tight">
                  <video controls preload="metadata" width={220} src={vlogApi.variantVideo(project, saved.id, otherLang, 'preview', variant.export.id)} />
                  <div className="row wrap">
                    <a href={vlogApi.variantVideo(project, saved.id, otherLang, 'download', variant.export.id)}>下载 {otherLang.toUpperCase()} 成片 MP4</a>
                    <button type="button" className="btn small" disabled={sendingPublish !== null} onClick={() => void sendToPublishCenter(otherLang)}>
                      {sendingPublish === otherLang ? '导入中…' : '发送到发布中心'}
                    </button>
                  </div>
                </div>
                {variant.packaging.generateCover && <div className="stack tight">
                  <img alt={`${otherLang} 封面`} src={vlogApi.variantCover(project, saved.id, otherLang, false, variant.export.id)}
                    style={{ width: 124, height: 220, objectFit: 'cover', borderRadius: 8 }}
                    onError={(e) => { e.currentTarget.hidden = true; }} />
                  <a href={vlogApi.variantCover(project, saved.id, otherLang, true, variant.export.id)}>下载 {otherLang.toUpperCase()} 封面 PNG</a>
                </div>}
              </div>}
            </div>}
          </div>;
        })()}
      </div>}
    </section>
  </article>;
}

const TASK_LABEL: Record<string, string> = {
  submitting: '待引擎确认，可重新提交', queued: '排队中', running: '生成中', succeeded: '已完成', failed: '失败，可重试', cancelled: '已取消',
};
const activeTask = (task: RenderTask | null | undefined) => task?.status === 'queued' || task?.status === 'running';

const BLANK_CHANNEL: ChannelProfile = {
  niche: '',
  trendSummary: '',
  hookFormula: '',
  platforms: ['douyin'],
  language: 'zh',
  cadenceDays: 2,
  status: 'incubating',
  packaging: DEFAULT_PACKAGING,
};

function PackagingFields({ value, onChange, showCoverText = false, topicFallback, nicheFallback }: {
  value: PackagingConfig;
  onChange: (next: PackagingConfig) => void;
  showCoverText?: boolean;
  topicFallback?: string;
  nicheFallback?: string;
}) {
  return (
    <div className="stack tight">
      <div className="row wrap">
        <label className="check-opt">
          <input type="checkbox" checked={value.hardSubtitles} onChange={(e) => onChange({ ...value, hardSubtitles: e.target.checked })} />
          <span>烧录安全区硬字幕</span>
        </label>
        <label className="check-opt">
          <input type="checkbox" checked={value.bgmDucking} disabled={value.bgmPreset === 'none'} onChange={(e) => onChange({ ...value, bgmDucking: e.target.checked })} />
          <span>人声自动闪避 BGM</span>
        </label>
        <label className="check-opt">
          <input type="checkbox" checked={value.generateCover} onChange={(e) => onChange({ ...value, generateCover: e.target.checked })} />
          <span>自动生成竖屏封面</span>
        </label>
      </div>
      <div className="form-row">
        <Field size="md" label="字幕安全区">
          <select value={value.safeZone} disabled={!value.hardSubtitles} onChange={(e) => onChange({ ...value, safeZone: e.target.value as SafeZonePreset })}>
            {(Object.keys(SAFE_ZONE_LABELS) as SafeZonePreset[]).map((z) => <option key={z} value={z}>{SAFE_ZONE_LABELS[z]}</option>)}
          </select>
        </Field>
        <Field size="sm" label="字幕样式">
          <select value={value.subtitleStyle} disabled={!value.hardSubtitles} onChange={(e) => onChange({ ...value, subtitleStyle: e.target.value as SubtitleStylePreset })}>
            {(Object.keys(SUBTITLE_STYLE_LABELS) as SubtitleStylePreset[]).map((s) => <option key={s} value={s}>{SUBTITLE_STYLE_LABELS[s]}</option>)}
          </select>
        </Field>
        <Field size="md" label="背景音乐">
          <select value={value.bgmPreset} onChange={(e) => onChange({ ...value, bgmPreset: e.target.value as BgmPreset })}>
            {(Object.keys(BGM_PRESET_LABELS) as BgmPreset[]).map((b) => <option key={b} value={b}>{BGM_PRESET_LABELS[b]}</option>)}
          </select>
        </Field>
        <Field size="sm" label={`BGM 音量 (${Math.round(value.bgmVolume * 100)}%)`}>
          <input type="range" min={0.05} max={0.5} step={0.01} disabled={value.bgmPreset === 'none'} value={value.bgmVolume}
            onChange={(e) => onChange({ ...value, bgmVolume: Number(e.target.value) })} />
        </Field>
      </div>
      {showCoverText && value.generateCover && (
        <div className="form-row">
          <Field size="md" label="封面大字标题（选填）">
            <input maxLength={60} value={value.coverTitle ?? ''} placeholder={topicFallback || '默认使用本期标题'}
              onChange={(e) => onChange({ ...value, coverTitle: e.target.value || undefined })} />
          </Field>
          <Field size="md" label="封面角标（选填）">
            <input maxLength={40} value={value.coverSubtitle ?? ''} placeholder={nicheFallback || '默认使用赛道定位'}
              onChange={(e) => onChange({ ...value, coverSubtitle: e.target.value || undefined })} />
          </Field>
        </div>
      )}
    </div>
  );
}

function ChannelCard({ id, saved, role, onSaved }: {
  id: string;
  saved?: ChannelProfile;
  role?: { name: string; subject_type?: 'human' | 'animal' | 'object'; portrait: string | null };
  onSaved: (next: ChannelProfile) => void;
}) {
  const [draft, setDraft] = useState<ChannelProfile>(saved ?? BLANK_CHANNEL);
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  function togglePlatform(platform: TargetPlatform) {
    setDraft((current) => {
      if (current.platforms.includes(platform)) {
        return current.platforms.length > 1 ? { ...current, platforms: current.platforms.filter((p) => p !== platform) } : current;
      }
      return { ...current, platforms: [...current.platforms, platform] };
    });
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    try {
      const updated = await vlogApi.updateChannel(id, draft);
      if (updated.channel) {
        onSaved(updated.channel);
        setDraft(updated.channel);
      }
      toast('频道档案已保存', 'ok');
    } catch (error) {
      toast((error as Error).message, 'fail');
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="card" open={!!saved}>
      <summary>
        <b>频道档案</b>
        {saved ? ` · ${saved.niche} · ${saved.platforms.map((p) => PLATFORM_LABELS[p]).join('/')} · 每 ${saved.cadenceDays} 天 · ${CHANNEL_STATUS_LABELS[saved.status]}` : ' · 尚未设置频道定位'}
      </summary>
      <form className="stack" onSubmit={save}>
        {role && (
          <div className="row wrap" style={{ alignItems: 'center' }}>
            {role.portrait && <img src={API_BASE + role.portrait} alt={role.name} style={{ width: 52, height: 52, objectFit: 'cover', borderRadius: 6 }} />}
            <div className="muted small">
              主角：{role.name}（{SUBJECT_LABELS[role.subject_type ?? 'human']}）· {role.portrait ? '已有主定妆照' : '尚未生成定妆照，可到「资产库 -> 角色管理」查看或生成'}
            </div>
          </div>
        )}
        <div className="form-row">
          <Field size="md" label="赛道定位">
            <input required maxLength={120} value={draft.niche} onChange={(e) => setDraft({ ...draft, niche: e.target.value })} placeholder="例如：萌宠第一视角治愈日常" />
          </Field>
          <Field size="sm" label="内容语言">
            <select value={draft.language} onChange={(e) => setDraft({ ...draft, language: e.target.value as ChannelLanguage })}>
              <option value="zh">中文</option>
              <option value="en">English</option>
            </select>
          </Field>
          <Field size="xs" label="更新周期（天）">
            <input type="number" min={1} max={30} required value={draft.cadenceDays} onChange={(e) => setDraft({ ...draft, cadenceDays: Math.max(1, Math.min(30, Number(e.target.value) || 1)) })} />
          </Field>
          <Field size="sm" label="频道状态">
            <select value={draft.status} onChange={(e) => setDraft({ ...draft, status: e.target.value as ChannelStatus })}>
              {(['incubating', 'active', 'paused'] as const).map((s) => <option key={s} value={s}>{CHANNEL_STATUS_LABELS[s]}</option>)}
            </select>
          </Field>
        </div>
        <div className="field" role="group" aria-label="目标平台">
          <span className="field-label">目标平台</span>
          <div className="row wrap">
            {TARGET_PLATFORMS.map((p) => (
              <label key={p} className="check-opt">
                <input type="checkbox" checked={draft.platforms.includes(p)} onChange={() => togglePlatform(p)} />
                <span>{PLATFORM_LABELS[p]}</span>
              </label>
            ))}
          </div>
        </div>
        <Field size="lg" label="开篇钩子公式（选填）">
          <input maxLength={300} value={draft.hookFormula ?? ''} onChange={(e) => setDraft({ ...draft, hookFormula: e.target.value })} />
        </Field>
        <div className="sub-panel stack tight">
          <strong>默认成片后期包装</strong>
          <PackagingFields value={draft.packaging ?? DEFAULT_PACKAGING} onChange={(packaging) => setDraft({ ...draft, packaging })} />
        </div>
        <div>
          <button className="btn" disabled={busy || !draft.niche.trim()}>保存频道档案</button>
        </div>
      </form>
    </details>
  );
}
