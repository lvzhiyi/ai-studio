import { useEffect, useState } from "react";
import { API_BASE, api, PORTRAIT_VIEWS, VOICES, type CharacterFields, type CharacterProfile, type PortraitView } from "../api";
import { ErrorBox, Field, Loading } from "../components/ui";
import { useAsync } from "../hooks";
import { CardDelete } from '../components/CardDelete';
import { vlogApi } from '../vlog-api';

const blank: CharacterFields = { name: "", look: "", background: "", voice: "", emotion: "" };

export function Characters() {
  const { data, error, reload } = useAsync(api.characters, []);
  const [selected, select] = useState<string>();
  const profile = data?.find((item) => item.id === selected);
  return <div className="stack">
    <div className="page-head"><div><h1>角色管理</h1><p className="muted">定妆照、音色和语气可以在多个项目的镜头里复用。</p></div></div>
    {error ? <ErrorBox error={error} onRetry={reload} /> : !data ? <Loading /> : <div className="split">
      <aside className="card stack side-list character-picker">
        <button className="btn" onClick={() => select(undefined)}>＋ 新建角色</button>
        {data.map((item) => <div key={item.id} className="deletable role-row"><button className={`list-row ${item.id === selected ? 'on' : ''}`} onClick={() => select(item.id)}>{item.name}</button><CardDelete name={item.name} detail="将从资产库移除此角色，现有作品中的素材保留。" remove={async () => { await vlogApi.removeRole(item.id); if (selected === item.id) select(undefined); reload(); }} /></div>)}
      </aside>
      {selected && !profile ? <Loading /> : <CharacterForm key={selected ?? 'new'} profile={profile} onSaved={(id) => { select(id); reload(); }} reload={reload} />}
    </div>}
  </div>;
}

function CharacterForm({ profile, onSaved, reload }: { profile?: CharacterProfile; onSaved: (id: string) => void; reload: () => void }) {
  const [fields, setFields] = useState<CharacterFields>(profile ?? blank);
  const [line, setLine] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [job, setJob] = useState<{ character: string; id: string }>();
  const [reference, setReference] = useState<File>();
  const [referencePreview, setReferencePreview] = useState<string>();
  const dirty = (Object.keys(blank) as Array<keyof CharacterFields>).some((key) => fields[key] !== (profile ?? blank)[key]);

  useEffect(() => {
    if (!reference) { setReferencePreview(undefined); return; }
    const url = URL.createObjectURL(reference);
    setReferencePreview(url);
    return () => URL.revokeObjectURL(url);
  }, [reference]);

  useEffect(() => {
    if (!job) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      if (!job) return;
      try {
        const result = await api.characterJob(job.character, job.id);
        if (!active) return;
        if (result.status === 'queued' || result.status === 'running') {
          setStatus(result.status === 'queued' ? '已排队' : '生成中…');
          timer = setTimeout(poll, 2000);
          return;
        }
        setStatus(result.status === 'succeeded' ? '生成完成' : '任务未全部完成，已生成的图片会保留。请检查模型服务后重试。');
        setError("");
        setJob(undefined);
        reload();
      } catch (e) {
        if (!active) return;
        setError((e as Error).message);
        timer = setTimeout(poll, 4000);
      }
    }
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [job, reload]);

  const change = (field: keyof CharacterFields, value: string) => setFields((old) => ({ ...old, [field]: value }));
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await action(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  const generate = (action: 'portrait' | 'sample', view?: PortraitView | 'missing') => void run(async () => {
    if (!profile) return;
    const result = action === 'portrait' && reference && view
      ? await api.generateReferencePortrait(profile.id, reference, view)
      : await api.generateCharacter(profile.id, action, line, view);
    setStatus('已提交');
    setJob({ character: profile.id, id: result.id });
  });
  const portrait = (view: PortraitView) => profile?.portraits?.[view] ?? (view === 'half' ? profile?.portrait : null);
  const locked = !profile || dirty || busy || !!job;
  const missing = PORTRAIT_VIEWS.filter(([view]) => !portrait(view)).length;

  function portraitCard(view: PortraitView, label: string) {
    const url = portrait(view);
    return <div key={view} className="stack tight">
      <h4>{label}</h4>
      <div className="portrait-frame">
        {url ? <a href={API_BASE + url} target="_blank" rel="noreferrer"><img src={API_BASE + url} alt={`${profile?.name} · ${label}`} /></a>
          : <span className="muted small">尚未生成</span>}
      </div>
      <button className="btn small" disabled={locked} onClick={() => generate('portrait', view)}>
        {url ? '重画' : '生成'}{label}
      </button>
      <Field label={`${url ? '更换' : '直接上传'}${label}`}>
        <input type="file" accept="image/png,image/jpeg,image/webp" disabled={locked} onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (profile && file) void run(async () => {
            await api.uploadPortrait(profile.id, file, view);
            setStatus(`${label}已保存`);
            reload();
          });
        }} />
      </Field>
    </div>;
  }

  return <section className="card stack grow">
    <h2>{profile?.name ?? '新建角色'}</h2>
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      void run(async () => {
        const saved = await api.saveCharacter(fields, profile?.id);
        setFields(saved);
        onSaved(saved.id);
      });
    }}>
      <Field label="角色名称"><input required maxLength={80} value={fields.name} onChange={(e) => change('name', e.target.value)} /></Field>
      <Field label="人物背景（选填）" hint="复制即梦提示词时会附上。建议用两三句话写年龄、身份和性格。"><textarea rows={3} maxLength={1000} value={fields.background ?? ''} onChange={(e) => change('background', e.target.value)} /></Field>
      <Field label="外貌描述" hint="用于生成定妆照和镜头；建议写英文"><textarea required rows={3} maxLength={2000} value={fields.look} onChange={(e) => change('look', e.target.value)} /></Field>
      <div className="row wrap">
        <Field label="音色"><select value={fields.voice} onChange={(e) => change('voice', e.target.value)}>
          <option value="">跟随默认音色</option>{VOICES.map((voice) => <option key={voice}>{voice}</option>)}
        </select></Field>
        <Field label="语气"><input maxLength={300} value={fields.emotion} placeholder="例如：平静、放慢语速" onChange={(e) => change('emotion', e.target.value)} /></Field>
      </div>
      <div><button className="btn primary" disabled={!dirty || busy || !!job}>保存角色</button></div>
    </form>
    <div className="stack tight">
      <h3>定妆照 · {PORTRAIT_VIEWS.length - missing}/{PORTRAIT_VIEWS.length}</h3>
      <p className="muted small">选图后即保存。左右以画面方向为准，Vlog 自拍优先用正面半身照。</p>
      <Field label="上传参考图（可选）" hint="先保存角色。推荐清晰的单人正脸照，支持 PNG、JPEG、WebP，最大 5 MB，最长边 4096 像素。">
        <input type="file" accept="image/png,image/jpeg,image/webp" disabled={!profile || busy || !!job} onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (!file) return;
          setError('');
          if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 5 * 1024 * 1024) {
            setError('请上传不超过 5 MB 的 PNG、JPEG 或 WebP 图片');
            return;
          }
          setReference(file);
        }} />
      </Field>
      {referencePreview && <div className="row wrap">
        <img src={referencePreview} alt="待上传的参考图" style={{ width: 120, maxWidth: '100%' }} />
        <button className="btn ghost" disabled={busy || !!job} onClick={() => setReference(undefined)}>移除参考图</button>
      </div>}
      <div><button className="btn primary" disabled={locked || !missing} onClick={() => generate('portrait', 'missing')}>
        {reference ? '用参考图补齐定妆照' : '补齐定妆照'}
      </button></div>
      <p className="muted small">补齐只生成缺少的图片。未上传参考图时，其他角度优先参考正面半身照。</p>
      <div className="portrait-grid">{PORTRAIT_VIEWS.map(([view, label]) => portraitCard(view, label))}</div>
      {portrait('close') && <details>
        <summary>旧版面部特写</summary>
        {portraitCard('close', '面部特写')}
      </details>}
      <h3>旁白测试</h3>
      <Field label="试听文本"><textarea rows={2} maxLength={500} value={line} onChange={(e) => setLine(e.target.value)} /></Field>
      <div><button className="btn" disabled={!profile || dirty || busy || !!job || !line.trim()} onClick={() => generate('sample')}>生成试听</button></div>
      {profile?.sample && <div className="stack tight"><span className="muted small">上一次生成的试听</span><audio controls src={API_BASE + profile.sample} /></div>}
      {dirty && <p className="muted small">保存后可以用当前音色和语气生成试听。</p>}
      {status && <div role="status">{status}</div>}
      {error && <ErrorBox error={error} />}
    </div>
  </section>;
}
