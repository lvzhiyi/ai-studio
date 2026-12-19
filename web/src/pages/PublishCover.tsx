import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Modal } from 'antd';
import { FilePickerButton } from '../components/FilePickerButton';
import { ErrorBox, Field, Loading } from '../components/ui';
import type { CoverRatio, CoverTemplate, ExplainerProject, ExplainerThemeAccent } from '../explainer-api';
import {
  coverSettings, coverSources, prepareCover, resolveHighlight, switchCoverSource, THEME_ACCENTS,
  type CoverDraft, type CoverFontStyle,
} from '../explainer-cover';
import { publishApi, type PublishPack } from '../publish-api';
import './explainer.css';

const templateNames: Record<CoverTemplate, string> = {
  portrait: '分身出镜',
  product: '产品实测',
  metric: '数字大字',
};
const ratios: CoverRatio[] = ['16:9', '6:7', '9:16'];

interface CoverProps {
  pack: PublishPack;
  project: ExplainerProject;
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
  onDirtyChange: (dirty: boolean) => void;
  onPack: (pack: PublishPack) => void;
}

export function PublishCover(props: CoverProps) {
  return <CoverEditor key={props.pack.id} {...props} />;
}

function CoverEditor({ pack, project, busy, onBusyChange, onDirtyChange, onPack }: CoverProps) {
  const [edits, setEdits] = useState<CoverDraft>();
  const [saving, setSaving] = useState<'save' | 'upload' | 'avatar'>();
  const [avatarPresets, setAvatarPresets] = useState<Array<{ id: string; label: string }>>([]);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<{ title: string; url: string }>();
  const [ratio, setRatio] = useState<CoverRatio>(project.aspectRatio === '16:9' ? '16:9' : '6:7');
  const [coverLang, setCoverLang] = useState<'zh' | 'en'>('zh');
  const initialAttempt = useRef(false);
  const mounted = useRef(true);
  const draft = edits ?? pack.explainer?.cover ?? coverSettings(project);
  const dirty = Boolean(edits);
  const design = draft.coverDesign;
  const covers = pack.explainer?.covers;
  const media = { ...project, hasCoverSource: pack.explainer?.hasCoverSource || project.hasCoverSource };
  const sources = coverSources(media);
  const missingSource = !sources.some(item => item.value === design.source);
  const invalidHighlight = Boolean(design.highlight.trim()) && !resolveHighlight(draft.coverTitle.trim() || project.title, design.highlight);
  const disabled = busy || Boolean(saving);
  const selected = covers?.candidates.find(item => item.template === design.template);
  const pickAsset = (cand: typeof selected) => (coverLang === 'en' ? cand?.assetsEn?.[ratio] : cand?.assets[ratio]);
  const asset = pickAsset(selected);
  const url = (assetId: string) => publishApi.assetUrl(pack.id, assetId);
  const sourceName = (source: string) => sources.find(item => item.value === source)?.label ?? '自动图形';
  const previewReady = asset && !dirty && !saving;
  const focal = design.focalPoint ?? { x: 0.5, y: 0.5 };

  function onChange(next: CoverDraft) {
    setEdits(next);
    onDirtyChange(true);
  }

  function discardChanges() {
    setEdits(undefined);
    setError('');
    onDirtyChange(false);
  }

  async function onSave(next: CoverDraft, file?: File, lockOnly = false, avatarFile?: File) {
    if (disabled) return;
    const upload = avatarFile ?? file;
    if (upload && (!upload.size || upload.size > 10 * 1024 * 1024 || !['image/png', 'image/jpeg', 'image/webp'].includes(upload.type))) {
      setError('请选择不超过 10 MB 的 PNG、JPEG 或 WebP 图片。');
      return;
    }
    setError('');
    setSaving(avatarFile ? 'avatar' : file ? 'upload' : 'save');
    onBusyChange(true);
    try {
      // 旧段落可能已被删除。只切换锁定时保留已渲染的封面和来源，不隐式切换底图。
      const fields = lockOnly ? next : prepareCover(media, next, Boolean(file));
      const updated = await publishApi.saveCover(pack.id, fields, pack.updatedAt, file, avatarFile);
      if (!mounted.current) return;
      onPack(updated);
      discardChanges();
    } catch (err) {
      if (mounted.current) setError((err as Error).message);
    } finally {
      if (mounted.current) {
        setSaving(undefined);
        onBusyChange(false);
      }
    }
  }

  useEffect(() => {
    mounted.current = true;
    publishApi.coverAvatars()
      .then(res => { if (mounted.current) setAvatarPresets(res.items ?? []); })
      .catch(() => {});
    return () => { mounted.current = false; };
  }, []);

  // 已保存的候选图属于当前发布包。首次缺图时只尝试一次，失败后留给用户主动重试。
  useEffect(() => {
    if (covers) {
      initialAttempt.current = false;
    } else if (!initialAttempt.current && !disabled && !dirty && !missingSource) {
      initialAttempt.current = true;
      void onSave(draft);
    }
  }, [covers, disabled, dirty, missingSource, draft]);

  return (
    <section className="card stack publish-cover" aria-labelledby="cover-heading">
      <div className="row wrap cover-bar">
        <h2 id="cover-heading">封面设计</h2>
        <label className="check-opt small">
          <input type="checkbox" checked={design.locked} disabled={disabled || (missingSource && (dirty || !design.locked))}
            onChange={e => void onSave({ ...draft, coverDesign: { ...design, locked: e.target.checked } }, undefined, Boolean(covers && !dirty))} />
          同步口播项目时保留封面设计与文案
        </label>
      </div>

      {error && <ErrorBox error={error} />}
      <div className="cover-workspace">
        <div className="stack cover-preview">
          <div className="row wrap cover-bar">
            <div className="row wrap" style={{ gap: 8 }}>
              <div className="tabs" role="group" aria-label="预览比例">
                {ratios.map(value => (
                  <button key={value} type="button" className={`tab${ratio === value ? ' on' : ''}`}
                    aria-pressed={ratio === value} onClick={() => setRatio(value)}>
                    {value}
                  </button>
                ))}
              </div>
              <div className="tabs" role="group" aria-label="封面语言">
                <button type="button" className={`tab${coverLang === 'zh' ? ' on' : ''}`}
                  aria-pressed={coverLang === 'zh'} onClick={() => setCoverLang('zh')}>
                  中文
                </button>
                <button type="button" className={`tab${coverLang === 'en' ? ' on' : ''}`}
                  aria-pressed={coverLang === 'en'} onClick={() => setCoverLang('en')}>
                  EN (TT/YT)
                </button>
              </div>
            </div>
            <span className="muted small" role="status">
              {saving ? '保存中…' : dirty ? '预览尚未更新' : selected ? `导出使用「${templateNames[design.template]}」` : ''}
            </span>
          </div>

          {missingSource && (
            <div className="row wrap">
              <span className="badge warn">原底图不可用</span>
              <button type="button" className="btn small" disabled={disabled}
                onClick={() => onSave(switchCoverSource(draft, 'auto'))}>改用自动选图</button>
            </div>
          )}
          {!covers && (error || missingSource) ? (
            <p className="muted small">请检查底图和标题后重试。</p>
          ) : !covers ? (
            <Loading text={saving ? '正在挑选画面并生成三款封面…' : busy ? '当前操作完成后更新预览' : '点击生成封面预览三款模板'} />
          ) : (
            <div className="cover-options" role="group" aria-label="选择导出样式">
              {covers.candidates.map(candidate => {
                const { template, source } = candidate;
                const chosen = template === design.template;
                const assetId = pickAsset(candidate);
                return (
                  <button type="button" key={template} className="cover-choice"
                    aria-pressed={chosen} disabled={disabled}
                    onClick={() => {
                      if (missingSource || (chosen && !dirty)) {
                        if (assetId) setPreview({ title: `${templateNames[template]} · ${ratio}${coverLang === 'en' ? ' · EN' : ''}`, url: url(assetId) });
                      } else {
                        void onSave({ ...draft, coverDesign: { ...design, template } });
                      }
                    }}>
                    {assetId ? (
                      <img alt={`${templateNames[template]} ${ratio} ${coverLang === 'en' ? 'EN ' : ''}封面`} src={url(assetId)}
                        style={{ aspectRatio: ratio.replace(':', '/') }}
                        onError={() => setError('封面加载失败，请重新生成封面。')} />
                    ) : (
                      <span className="muted small">
                        {coverLang === 'en' ? '点「重新生成封面」自动生成 EN 封面' : `点击「重新生成封面」补齐 ${ratio}`}
                      </span>
                    )}
                    <span className="cover-name">{chosen && '✓ '}{templateNames[template]}</span>
                    <span className="muted small" title={sourceName(source)}>{sourceName(source)}</span>
                  </button>
                );
              })}
            </div>
          )}
          <div className="row wrap">
            <span className="small muted">封面高亮色</span>
            {(Object.keys(THEME_ACCENTS) as ExplainerThemeAccent[]).map(key => (
              <button type="button" key={key} disabled={disabled}
                className={`explainer-accent-pill compact${draft.themeAccent === key ? ' active' : ''}`}
                aria-pressed={draft.themeAccent === key}
                style={{ '--pill-accent': THEME_ACCENTS[key].hex } as CSSProperties}
                onClick={() => { if (draft.themeAccent !== key) onChange({ ...draft, themeAccent: key }); }}>
                <span className="explainer-accent-dot" style={{ background: THEME_ACCENTS[key].hex }} />
                {THEME_ACCENTS[key].label}
              </button>
            ))}
          </div>
          <div className="row wrap cover-bar">
            <span className="muted small">{missingSource ? '更换底图后可重新选择模板。' : '选择模板即保存，按各平台比例应用（导出自动附带 4:3 / 3:4）。'}</span>
            {previewReady && (
              <div className="row wrap">
                <button type="button" className="btn small" onClick={() => setPreview({ title: `${templateNames[design.template]} · ${ratio}${coverLang === 'en' ? ' · EN' : ''}`, url: url(asset) })}>
                  放大查看
                </button>
                <a className="btn small" href={publishApi.assetUrl(pack.id, asset, true)} download>下载 {ratio} PNG</a>
              </div>
            )}
          </div>
          <fieldset disabled={disabled} className="cover-tools">
            <div className="stack tight cover-tool-card">
              <strong className="small">文字样式 · 字体 / 字号 / 颜色</strong>
              <Field size="full" label="字体">
                <select
                  value={draft.textStyle?.font ?? 'default'}
                  onChange={e => void onSave({
                    ...draft,
                    textStyle: { ...draft.textStyle, font: e.target.value as CoverFontStyle },
                  })}
                >
                  <option value="default">默认黑体（Helvetica / 冬青黑）</option>
                  <option value="impact">粗重标题（Impact）</option>
                  <option value="serif">衬线体（Georgia / 宋体）</option>
                  <option value="mono">等宽科技（Menlo）</option>
                  <option value="rounded">圆润体（Rounded / 华文黑体）</option>
                </select>
              </Field>
              <Field
                size="full"
                label="字体大小"
                hint={`${Math.round((draft.textStyle?.fontScale ?? 1) * 100)}%`}
              >
                <input
                  type="range"
                  min={50}
                  max={180}
                  step={5}
                  value={Math.round((draft.textStyle?.fontScale ?? 1) * 100)}
                  onChange={e => onChange({
                    ...draft,
                    textStyle: { ...draft.textStyle, fontScale: Number(e.target.value) / 100 },
                  })}
                  onPointerUp={() => { if (dirty) void onSave(draft); }}
                  onKeyUp={e => {
                    if (dirty && (e.key.startsWith('Arrow') || e.key === 'Home' || e.key === 'End')) {
                      void onSave(draft);
                    }
                  }}
                />
              </Field>
              <div className="cover-color-row">
                <Field size="full" label="文字颜色" hint={draft.textStyle?.textColor ?? '默认'}>
                  <input
                    type="color"
                    value={draft.textStyle?.textColor ?? (design.template === 'metric' ? '#212c3a' : '#f9fafc')}
                    onChange={e => onChange({
                      ...draft,
                      textStyle: { ...draft.textStyle, textColor: e.target.value },
                    })}
                  />
                </Field>
                <Field size="full" label="强调色" hint={draft.textStyle?.accentColor ?? '随主题'}>
                  <input
                    type="color"
                    value={draft.textStyle?.accentColor ?? THEME_ACCENTS[draft.themeAccent].hex}
                    onChange={e => onChange({
                      ...draft,
                      textStyle: { ...draft.textStyle, accentColor: e.target.value },
                    })}
                  />
                </Field>
              </div>
              {dirty && (
                <button
                  type="button"
                  className="btn primary small"
                  onClick={() => void onSave(draft)}
                >
                  {saving === 'save' ? '生成中…' : '应用文字样式'}
                </button>
              )}
              {draft.textStyle && (
                <button
                  type="button"
                  className="btn ghost small"
                  onClick={() => {
                    const { textStyle: _old, ...rest } = draft;
                    void onSave(rest);
                  }}
                >
                  恢复默认文字样式
                </button>
              )}
            </div>
            <div className="stack tight cover-tool-card">
              <div className="cover-source">
                <Field size="full" label="虚拟人头像">
                  <span className="muted small">
                    {pack.explainer?.hasAvatarSource
                      ? '已使用自定义头像覆盖'
                      : draft.avatarPreset
                        ? `当前：${avatarPresets.find(p => p.id === draft.avatarPreset)?.label ?? draft.avatarPreset}`
                        : project.avatarImageAsset
                          ? '复用项目分身定妆照'
                          : '默认品牌头像'}
                  </span>
                </Field>
                <FilePickerButton disabled={disabled} accept="image/png,image/jpeg,image/webp" className="btn small"
                  onFile={file => onSave(draft, undefined, false, file)}>
                  {saving === 'avatar' ? '上传中…' : pack.explainer?.hasAvatarSource ? '替换头像' : '上传头像'}
                </FilePickerButton>
              </div>
              {avatarPresets.length > 0 && (
                <div className="cover-avatar-presets" role="group" aria-label="选择虚拟人表情">
                  {avatarPresets.map(preset => {
                    const active = !pack.explainer?.hasAvatarSource && (draft.avatarPreset ?? 'default') === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        className={`cover-avatar-preset${active ? ' active' : ''}`}
                        aria-pressed={active}
                        disabled={disabled}
                        title={preset.label}
                        onClick={() => void onSave({ ...draft, avatarPreset: preset.id })}
                      >
                        <img src={publishApi.coverAvatarUrl(preset.id)} alt={preset.label} loading="lazy" />
                        <span>{preset.label}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </fieldset>
        </div>

        <fieldset disabled={disabled} className="stack tight cover-editor">
          <Field size="full" label="封面主标题" hint={`${draft.coverTitle.length} / 80`}>
            <input maxLength={80} value={draft.coverTitle} placeholder="留空使用已保存的作品标题"
              onChange={e => onChange({ ...draft, coverTitle: e.target.value })} />
          </Field>
          <Field size="full" label="强调词" hint="留空自动选择">
            <input maxLength={24} value={design.highlight} placeholder="输入主标题中的关键词或数字"
              onChange={e => onChange({ ...draft, coverDesign: { ...design, highlight: e.target.value } })} />
          </Field>
          {invalidHighlight && <p className="small muted">主标题中没有这个词，保存时将改为自动强调。</p>}
          <Field size="full" label="副标题" hint={`${draft.coverSubtitle.length} / 40`}>
            <input maxLength={40} value={draft.coverSubtitle} placeholder="可选，补充结果或适用场景"
              onChange={e => onChange({ ...draft, coverSubtitle: e.target.value })} />
          </Field>
          <details className="cover-focus" open={Boolean(draft.coverTitleEn || coverLang === 'en')}>
            <summary>英文封面（TikTok / YouTube）{draft.coverTitleEn ? ' · 已设置' : ' · 未设置'}</summary>
            <div className="stack tight">
              <Field size="full" label="英文主标题" hint={`${(draft.coverTitleEn ?? '').length} / 100`}>
                <input maxLength={100} value={draft.coverTitleEn ?? ''} placeholder="e.g. 1.2MB 3D Engine vs Blender"
                  onChange={e => onChange({ ...draft, coverTitleEn: e.target.value })} />
              </Field>
              <Field size="full" label="英文强调词" hint="留空自动选择">
                <input maxLength={32} value={draft.highlightEn ?? ''} placeholder="e.g. 1.2MB"
                  onChange={e => onChange({ ...draft, highlightEn: e.target.value })} />
              </Field>
              <Field size="full" label="英文品牌名" hint={`${(draft.brandNameEn ?? 'Kitemind Lab').length} / 30`}>
                <input maxLength={30} value={draft.brandNameEn ?? 'Kitemind Lab'} placeholder="Kitemind Lab"
                  onChange={e => onChange({ ...draft, brandNameEn: e.target.value })} />
              </Field>
              <Field size="full" label="英文副标题" hint={`${(draft.coverSubtitleEn ?? '').length} / 60`}>
                <input maxLength={60} value={draft.coverSubtitleEn ?? ''} placeholder="Optional subtitle"
                  onChange={e => onChange({ ...draft, coverSubtitleEn: e.target.value })} />
              </Field>
            </div>
          </details>
          <Field size="full" label="品牌名字" hint={`${(draft.brandName ?? '纸鸢实验室').length} / 20`}>
            <input maxLength={20} value={draft.brandName ?? '纸鸢实验室'} placeholder="留空隐藏，例如：纸鸢实验室"
              onChange={e => onChange({ ...draft, brandName: e.target.value })} />
          </Field>
          <div className="cover-source">
            <Field size="full" label="底图">
              <select value={design.source} onChange={e => onSave(switchCoverSource(draft, e.target.value))}>
                {missingSource && <option disabled value={design.source}>原底图不可用</option>}
                {sources.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
              </select>
            </Field>
            <FilePickerButton disabled={disabled} accept="image/png,image/jpeg,image/webp" className="btn"
              onFile={file => onSave(draft, file)}>
              {saving === 'upload' ? '上传中…' : media.hasCoverSource ? '替换底图' : '上传底图'}
            </FilePickerButton>
          </div>
          <details className="cover-focus">
            <summary>裁切焦点 · {design.focalPoint ? '手动' : '自动'}</summary>
            {selected?.source === 'text' && !design.focalPoint ? (
              <p className="muted small">有图片或视频素材后即可调整裁切焦点。</p>
            ) : <div className="stack tight">
              {(['x', 'y'] as const).map(axis => (
                <Field key={axis} size="sm" label={`${axis === 'x' ? '水平' : '垂直'} ${Math.round(focal[axis] * 100)}%`}>
                  <input type="range" min="0" max="100" value={Math.round(focal[axis] * 100)}
                    onChange={e => onChange({ ...draft, coverDesign: { ...design, focalPoint: {
                      ...focal, [axis]: Number(e.target.value) / 100,
                    } } })} />
                </Field>
              ))}
              <button type="button" className="btn small" disabled={!design.focalPoint}
                onClick={() => onSave(switchCoverSource(draft, design.source))}>恢复自动焦点</button>
            </div>}
          </details>
          <button type="button" className={`btn${dirty || !covers ? ' primary' : ''}`} disabled={missingSource}
            onClick={() => void onSave(draft)}>
            {saving ? '生成中…' : dirty ? '保存并更新封面' : covers ? '重新生成封面' : '生成封面'}
          </button>
          {dirty && <button type="button" className="btn ghost small" onClick={discardChanges}>放弃修改</button>}
        </fieldset>
      </div>
      <Modal open={Boolean(preview)} title={preview?.title} footer={null} centered width={1040}
        onCancel={() => setPreview(undefined)}>
        {preview && <img key={preview.url} className="explainer-media-modal-image" alt={preview.title} src={preview.url} />}
      </Modal>
    </section>
  );
}
