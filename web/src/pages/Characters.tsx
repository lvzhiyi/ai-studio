import { Image, Modal } from 'antd';
import { useEffect, useMemo, useState } from "react";
import {
  API_BASE,
  api,
  portraitViewsFor,
  SUBJECT_LABELS,
  SUBJECT_TYPES,
  VOICE_OPTIONS,
  VOICES,
  type CharacterFields,
  type CharacterProfile,
  type CharacterRefList,
  type PortraitView,
  type SubjectType,
} from "../api";
import { Empty, ErrorBox, Field, Loading } from "../components/ui";
import { href, useAsync } from "../hooks";
import { CardDelete } from '../components/CardDelete';
import { useConfirmAction } from '../components/WorkspaceTheme';
import { vlogApi } from '../vlog-api';

const blank: CharacterFields = { name: "", look: "", background: "", voice: "", emotion: "", voice_id: "", subject_type: "human" };
const DEFAULT_FEMALE_REF_LOOK = "Young East Asian woman matching the reference portrait, natural skin texture and hair, clean casual outfit";
const REF_CATEGORY_LABELS: Record<string, string> = {
  face: '人脸参考 face',
  styling: '造型参考 styling',
};

type RefSource =
  | { kind: 'library'; refId: string }
  | { kind: 'file'; file: File; previewUrl: string };

function normalizeFields(profile?: CharacterProfile): CharacterFields {
  return {
    name: profile?.name ?? "",
    look: profile?.look ?? "",
    background: profile?.background ?? "",
    voice: profile?.voice ?? "",
    emotion: profile?.emotion ?? "",
    voice_id: profile?.voice_id ?? "",
    subject_type: profile?.subject_type ?? "human",
  };
}

export function Characters({ embedded = false }: { embedded?: boolean }) {
  const { data, error, reload } = useAsync(api.characters, []);
  const [selected, select] = useState<string>();
  const [activeJob, setActiveJob] = useState<{ character: string; id: string }>();
  const profile = data?.find((item) => item.id === selected);
  return <div className="stack">
    {!embedded && <div className="page-head"><div><h1>角色管理</h1><p className="muted">定妆照、音色和语气可以在多个项目的镜头里复用。</p></div></div>}
    {error ? <ErrorBox error={error} onRetry={reload} /> : !data ? <Loading /> : <div className="split">
      <aside className="card stack side-list character-picker">
        <button className="btn" onClick={() => select(undefined)}>＋ 新建角色</button>
        {data.map((item) => <div key={item.id} className="deletable role-row"><button className={`list-row ${item.id === selected ? 'on' : ''}`} onClick={() => select(item.id)}>{item.name}{item.subject_type && item.subject_type !== 'human' ? ` · ${SUBJECT_LABELS[item.subject_type]}` : ''}</button><CardDelete name={item.name} detail="将从资产库移除此角色，现有作品中的素材保留。" remove={async () => { await vlogApi.removeRole(item.id); if (selected === item.id) select(undefined); reload(); }} /></div>)}
      </aside>
      {selected && !profile ? <Loading /> : (
        <CharacterForm
          key={selected ?? 'new'}
          profile={profile}
          activeJob={profile && activeJob?.character === profile.id ? activeJob : undefined}
          onJobChange={setActiveJob}
          onSaved={(id) => { select(id); reload(); }}
          reload={reload}
        />
      )}
    </div>}
  </div>;
}

function CharacterForm({
  profile,
  activeJob,
  onJobChange,
  onSaved,
  reload,
}: {
  profile?: CharacterProfile;
  activeJob?: { character: string; id: string };
  onJobChange: (job?: { character: string; id: string }) => void;
  onSaved: (id: string) => void;
  reload: () => void;
}) {
  const voiceLibrary = useAsync(api.voices, []);
  const [fields, setFields] = useState<CharacterFields>(() => normalizeFields(profile));
  const [line, setLine] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [refSource, setRefSource] = useState<RefSource | null>(null);
  const [refModalOpen, setRefModalOpen] = useState(false);
  const confirmAction = useConfirmAction();
  const baseline = normalizeFields(profile);
  const dirty = (Object.keys(blank) as Array<keyof CharacterFields>).some((key) => (fields[key] ?? '') !== (baseline[key] ?? ''));

  useEffect(() => {
    return () => {
      if (refSource?.kind === 'file') URL.revokeObjectURL(refSource.previewUrl);
    };
  }, [refSource]);

  useEffect(() => {
    if (!activeJob) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      if (!activeJob) return;
      try {
        const result = await api.characterJob(activeJob.character, activeJob.id);
        if (!active) return;
        if (result.status === 'queued' || result.status === 'running') {
          setStatus(result.status === 'queued' ? '已排队' : '生成中…');
          timer = setTimeout(poll, 2000);
          return;
        }
        setStatus(result.status === 'succeeded' ? '生成完成' : '任务未全部完成，已生成的图片会保留。请检查模型服务后重试。');
        setError("");
        onJobChange(undefined);
        reload();
      } catch (e) {
        if (!active) return;
        setError((e as Error).message);
        timer = setTimeout(poll, 4000);
      }
    }
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [activeJob, onJobChange, reload]);

  const change = (field: keyof CharacterFields, value: string) => setFields((old) => ({ ...old, [field]: value }));
  const subjectType: SubjectType = fields.subject_type ?? 'human';
  const portraitViews = portraitViewsFor(subjectType);
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await action(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  async function submitReferencePortrait(characterId: string, source: RefSource, view: PortraitView | 'missing') {
    const result = source.kind === 'library'
      ? await api.generateLibraryReferencePortrait(characterId, source.refId, view)
      : await api.generateReferencePortrait(characterId, source.file, view);
    setStatus('已提交参考图生成任务');
    onJobChange({ character: characterId, id: result.id });
  }

  const generate = (action: 'portrait' | 'sample', view?: PortraitView) => void run(async () => {
    if (!profile) return;
    if (action === 'portrait' && refSource && view) {
      await submitReferencePortrait(profile.id, refSource, view);
      return;
    }
    const result = await api.generateCharacter(profile.id, action, line, view);
    setStatus('已提交');
    onJobChange({ character: profile.id, id: result.id });
  });

  const saveAndGenerateFromRef = () => void run(async () => {
    if (!refSource) return;
    if (!fields.name.trim()) {
      setError('请先填写角色名称');
      return;
    }
    const payload: CharacterFields = fields.look.trim()
      ? fields
      : { ...fields, look: DEFAULT_FEMALE_REF_LOOK };
    const saved = await api.saveCharacter(payload, profile?.id);
    setFields(normalizeFields(saved));
    await submitReferencePortrait(saved.id, refSource, 'half');
    onSaved(saved.id);
  });

  const generateWithRef = (view: PortraitView | 'missing') => void run(async () => {
    if (!profile || !refSource) return;
    await submitReferencePortrait(profile.id, refSource, view);
  });

  const portrait = (view: PortraitView) => profile?.portraits?.[view] ?? (view === 'half' ? profile?.portrait : null);
  const locked = !profile || dirty || busy || !!activeJob;
  const missing = portraitViews.filter(([view]) => !portrait(view)).length;
  const refPreviewUrl = refSource
    ? (refSource.kind === 'library' ? api.characterRefImageUrl(refSource.refId, true) : refSource.previewUrl)
    : null;

  function portraitCard(view: PortraitView, label: string) {
    const url = portrait(view);
    const btnPrefix = refSource ? '按参考图' : '';
    return <div key={view} className="sub-panel stack tight">
      <h4>{label}</h4>
      <div className="portrait-frame">
        {url ? (
          <Image
            src={API_BASE + url}
            alt={`${profile?.name} · ${label}`}
            styles={{ root: { width: '100%', height: '100%' }, image: { width: '100%', height: '100%', objectFit: 'contain' } }}
          />
        ) : <span className="muted small">尚未生成</span>}
      </div>
      <button className="btn small" disabled={locked} onClick={() => generate('portrait', view)}>
        {btnPrefix}{url ? '重画' : '生成'}{label}
      </button>
      <Field size="full" label={`${url ? '更换' : '直接上传'}${label}`}>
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
      {profile && url && <button type="button" className="btn small danger" disabled={locked} aria-label={`删除${label}`} onClick={async () => {
        if (!await confirmAction(`删除「${profile.name}」的${label}定妆照？其他角度会保留。`)) return;
        void run(async () => {
          await api.deletePortrait(profile.id, view);
          setStatus(`${label}已删除`);
          reload();
        });
      }}>删除此图</button>}
    </div>;
  }

  return <section className="card stack grow">
    <h2>{profile?.name ?? '新建角色'}</h2>
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      void run(async () => {
        const saved = await api.saveCharacter(fields, profile?.id);
        setFields(normalizeFields(saved));
        onSaved(saved.id);
      });
    }}>
      <div className="form-row">
        <Field size="md" label="角色名称"><input required maxLength={80} value={fields.name} onChange={(e) => change('name', e.target.value)} /></Field>
        <Field size="sm" label="主体类型" hint="非人主体在质检时自动跳过人脸识别，改走看图主体一致性比对">
          <select value={subjectType} onChange={(e) => change('subject_type', e.target.value)}>
            {SUBJECT_TYPES.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
          </select>
        </Field>
      </div>
      <Field size="full" label="背景设定（选填）" hint="复制即梦提示词和 Vlog 创作时会参考。建议用两三句话写性格、身份或生活习惯。"><textarea rows={3} maxLength={1000} value={fields.background ?? ''} onChange={(e) => change('background', e.target.value)} /></Field>
      <Field size="full" label="外貌描述" hint={subjectType === 'animal' ? '用于生成定妆照和镜头；建议英文描述品种、毛色花纹、瞳色与配饰' : subjectType === 'object' ? '用于生成定妆照和镜头；建议英文描述造型、材质、颜色与标志细节' : '用于生成定妆照和镜头；建议写英文'}><textarea required rows={3} maxLength={2000} value={fields.look} onChange={(e) => change('look', e.target.value)} /></Field>
      <div className="form-row">
        <Field size="md" label="音色" hint="可选内置音色，或资产库里创建的克隆/捏音色">
          <select value={fields.voice_id ? `asset:${fields.voice_id}` : fields.voice} onChange={(e) => {
            const val = e.target.value;
            if (val.startsWith('asset:')) {
              const id = val.slice('asset:'.length);
              const asset = voiceLibrary.data?.find((item) => item.id === id);
              setFields((old) => ({
                ...old,
                voice_id: id,
                voice: asset?.mode === 'clone' ? '' : (asset?.voice ?? old.voice),
                emotion: asset?.mode === 'clone' ? '' : old.emotion,
              }));
            } else {
              setFields((old) => ({ ...old, voice_id: '', voice: val }));
            }
          }}>
            <option value="">跟随默认音色</option>
            {(voiceLibrary.data?.length || fields.voice_id) && <optgroup label="资产库音色">
              {fields.voice_id && !voiceLibrary.data?.some((v) => v.id === fields.voice_id) && (
                <option value={`asset:${fields.voice_id}`}>{profile?.voice_name || '已绑定的音色'}</option>
              )}
              {voiceLibrary.data?.map((v) => (
                <option key={v.id} value={`asset:${v.id}`}>{v.name}{v.mode === 'clone' ? '（克隆）' : '（内置）'}</option>
              ))}
            </optgroup>}
            <optgroup label="内置音色（9 个）">
              {!fields.voice_id && fields.voice && !VOICES.includes(fields.voice) && (
                <option value={fields.voice}>{fields.voice}</option>
              )}
              {VOICE_OPTIONS.map((voice) => <option key={voice.id} value={voice.id}>{voice.label}</option>)}
            </optgroup>
          </select>
        </Field>
        <a className="btn small ghost" href={href('assets', 'voices')}>管理音色库</a>
        {(() => {
          const boundAsset = fields.voice_id ? voiceLibrary.data?.find((v) => v.id === fields.voice_id) : undefined;
          const isClone = boundAsset?.mode === 'clone' || (!!fields.voice_id && !boundAsset && profile?.voice_mode === 'clone');
          return <Field size="md" label="语气" hint={isClone ? '克隆音色由参考干声决定语气' : undefined}>
            <input maxLength={300} disabled={isClone} value={fields.emotion} placeholder={isClone ? '由参考干声决定' : '例如：平静、放慢语速'} onChange={(e) => change('emotion', e.target.value)} />
          </Field>;
        })()}
      </div>
      <div><button className="btn primary" disabled={!dirty || busy || !!activeJob}>保存角色</button></div>
    </form>

    <div className="char-ref-panel stack tight">
      <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <div>
          <h3>参考人物图（选填，用于生成定妆照）</h3>
          <p className="muted small">可从内置女性人物库选图或本地上传人物照，新建角色时也能直接作为底图生成定妆照。</p>
        </div>
      </div>
      <div className="row wrap" style={{ alignItems: 'center', gap: 16 }}>
        <div className="char-ref-preview">
          {refPreviewUrl ? (
            <img src={refPreviewUrl} alt="已选参考人物" />
          ) : (
            <span className="muted small">未选择参考图</span>
          )}
        </div>
        <div className="stack tight" style={{ flex: 1, minWidth: 240 }}>
          <div className="muted small">
            {refSource?.kind === 'library'
              ? `已选女性人物库：${refSource.refId}`
              : refSource?.kind === 'file'
                ? `已选本地参考图：${refSource.file.name}`
                : '不选参考图时，点击下方生成按钮将按外貌描述纯文生图。'}
          </div>
          <div className="row wrap">
            <button type="button" className="btn small" disabled={busy || !!activeJob} onClick={() => setRefModalOpen(true)}>
              从女性人物库选择
            </button>
            <label className="btn small">
              上传本地参考图
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                hidden
                disabled={busy || !!activeJob}
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = '';
                  if (!file) return;
                  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || !file.size || file.size > 5 * 1024 * 1024) {
                    setError('请上传不超过 5 MB 的 PNG、JPEG 或 WebP 图片');
                    return;
                  }
                  setError('');
                  setRefSource({ kind: 'file', file, previewUrl: URL.createObjectURL(file) });
                  if (!fields.look.trim()) {
                    change('look', DEFAULT_FEMALE_REF_LOOK);
                  }
                }}
              />
            </label>
            {refSource && (
              <button type="button" className="btn small" disabled={busy || !!activeJob} onClick={() => setRefSource(null)}>
                清除参考图
              </button>
            )}
          </div>
          {refSource && (
            <div className="row wrap">
              {(!profile || dirty) ? (
                <button
                  type="button"
                  className="btn primary small"
                  disabled={busy || !!activeJob}
                  onClick={saveAndGenerateFromRef}
                >
                  保存并按参考图生成正面半身
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="btn primary small"
                    disabled={busy || !!activeJob}
                    onClick={() => generateWithRef('half')}
                  >
                    按参考图生成正面半身
                  </button>
                  <button
                    type="button"
                    className="btn small"
                    disabled={busy || !!activeJob || missing === 0}
                    onClick={() => generateWithRef('missing')}
                  >
                    按参考图补齐全部定妆照{missing > 0 ? `（缺 ${missing} 张）` : '（已齐全）'}
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>

    <div className="stack tight">
      <h3>定妆照 · {portraitViews.length - missing}/{portraitViews.length}</h3>
      <p className="muted small">
        {subjectType === 'human'
          ? '选图后即保存。左右以画面方向为准，Vlog 自拍优先用正面半身照。'
          : '选图后即保存。非人主体优先生成首张「正面肖像 / 主视图」即可开拍首期视频。'}
      </p>
      <Image.PreviewGroup>
        <div className="portrait-grid">{portraitViews.map(([view, label]) => portraitCard(view, label))}</div>
      </Image.PreviewGroup>
      {portrait('close') && <details>
        <summary>旧版面部特写</summary>
        {portraitCard('close', '面部特写')}
      </details>}
      <h3>旁白测试</h3>
      <Field size="lg" label="试听文本"><textarea rows={2} maxLength={500} value={line} onChange={(e) => setLine(e.target.value)} /></Field>
      <div><button className="btn" disabled={!profile || dirty || busy || !!activeJob || !line.trim()} onClick={() => generate('sample')}>生成试听</button></div>
      {profile?.sample && <div className="stack tight"><span className="muted small">上一次生成的试听</span><audio controls src={API_BASE + profile.sample} /></div>}
      {dirty && <p className="muted small">保存后可以用当前音色和语气生成试听。</p>}
      {status && <div role="status">{status}</div>}
      {error && <ErrorBox error={error} />}
    </div>

    <CharacterRefPickerModal
      open={refModalOpen}
      selectedId={refSource?.kind === 'library' ? refSource.refId : ''}
      onSelect={(refId) => {
        setError('');
        setRefSource({ kind: 'library', refId });
        if (!fields.look.trim()) {
          change('look', DEFAULT_FEMALE_REF_LOOK);
        }
        setRefModalOpen(false);
      }}
      onClear={() => {
        setRefSource(null);
        setRefModalOpen(false);
      }}
      onClose={() => setRefModalOpen(false)}
    />
  </section>;
}

const CHAR_REF_PAGE_SIZE = 36;

function CharacterRefPickerModal({
  open,
  selectedId,
  onSelect,
  onClear,
  onClose,
}: {
  open: boolean;
  selectedId: string;
  onSelect: (id: string) => void;
  onClear: () => void;
  onClose: () => void;
}) {
  const [category, setCategory] = useState('');
  const [query, setQuery] = useState('');
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState<CharacterRefList | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    const timer = setTimeout(() => {
      setLoading(true);
      setError(null);
      void api
        .characterRefs({ category, q: query.trim(), offset, limit: CHAR_REF_PAGE_SIZE })
        .then((res) => {
          if (alive) setData(res);
        })
        .catch((err) => {
          if (alive) setError((err as Error).message);
        })
        .finally(() => {
          if (alive) setLoading(false);
        });
    }, query ? 180 : 0);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [open, category, query, offset]);

  const totalCount = useMemo(
    () => (data?.categories ?? []).reduce((sum, c) => sum + c.count, 0),
    [data?.categories],
  );
  const totalPages = Math.max(1, Math.ceil((data?.total ?? 0) / CHAR_REF_PAGE_SIZE));
  const currentPage = Math.floor(offset / CHAR_REF_PAGE_SIZE) + 1;

  return (
    <Modal
      title="从女性人物库选择参考图"
      open={open}
      centered
      footer={null}
      onCancel={onClose}
      width="min(92vw, 960px)"
    >
      <div className="stack" style={{ marginTop: 8 }}>
        <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <div className="dance-outfit-cats">
            <button
              type="button"
              className={`btn small ${category === '' ? 'primary' : ''}`}
              onClick={() => {
                setCategory('');
                setOffset(0);
              }}
            >
              全部{totalCount > 0 ? ` (${totalCount})` : ''}
            </button>
            {(data?.categories ?? []).map((cat) => (
              <button
                key={cat.name}
                type="button"
                className={`btn small ${category === cat.name ? 'primary' : ''}`}
                onClick={() => {
                  setCategory(cat.name);
                  setOffset(0);
                }}
              >
                {REF_CATEGORY_LABELS[cat.name] ?? cat.name} ({cat.count})
              </button>
            ))}
          </div>
          <input
            className="ctrl-sm"
            value={query}
            placeholder="搜索文件名编号…"
            onChange={(e) => {
              setQuery(e.target.value);
              setOffset(0);
            }}
          />
        </div>

        {error && <ErrorBox error={error} />}
        {loading && !data ? (
          <Loading text="加载人物图库…" />
        ) : data && data.items.length === 0 ? (
          <Empty title="没有找到匹配的人物图">
            <p className="muted">可以切换分类或清空搜索关键词。</p>
          </Empty>
        ) : (
          <div className="dance-outfit-grid">
            {(data?.items ?? []).map((item) => (
              <button
                key={item.id}
                type="button"
                className={`dance-outfit-card ${item.id === selectedId ? 'on' : ''}`}
                onClick={() => onSelect(item.id)}
              >
                <img
                  className="dance-outfit-thumb"
                  src={api.characterRefImageUrl(item.id, true)}
                  alt={item.name}
                  loading="lazy"
                />
                <div className="dance-outfit-name" title={item.id}>
                  {item.category} · {item.name}
                </div>
              </button>
            ))}
          </div>
        )}

        <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <div className="row wrap" style={{ alignItems: 'center' }}>
            <button
              type="button"
              className="btn small"
              disabled={offset === 0 || loading}
              onClick={() => setOffset((cur) => Math.max(0, cur - CHAR_REF_PAGE_SIZE))}
            >
              上一页
            </button>
            <span className="muted small">
              第 {currentPage} / {totalPages} 页（共 {data?.total ?? 0} 张）
            </span>
            <button
              type="button"
              className="btn small"
              disabled={!data || offset + CHAR_REF_PAGE_SIZE >= data.total || loading}
              onClick={() => setOffset((cur) => cur + CHAR_REF_PAGE_SIZE)}
            >
              下一页
            </button>
          </div>
          <div className="row wrap">
            {selectedId && (
              <button type="button" className="btn small" onClick={onClear}>
                清除选择
              </button>
            )}
            <button type="button" className="btn small" onClick={onClose}>
              关闭
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
