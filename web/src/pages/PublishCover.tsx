import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Modal } from 'antd';
import { FilePickerButton } from '../components/FilePickerButton';
import { ErrorBox, Field, Loading } from '../components/ui';
import type { CoverRatio, CoverTemplate, ExplainerProject, ExplainerThemeAccent } from '../explainer-api';
import {
  coverSettings, coverSources, prepareCover, switchCoverSource, THEME_ACCENTS, type CoverDraft,
} from '../explainer-cover';
import { publishApi, type PublishPack } from '../publish-api';
import './explainer.css';

const templateNames: Record<CoverTemplate, string> = {
  portrait: '分身出镜',
  product: '产品实测',
  metric: '数字大字',
};
const ratios: CoverRatio[] = ['16:9', '6:7', '9:16', '3:4'];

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
  const [saving, setSaving] = useState<'save' | 'upload'>();
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<{ title: string; url: string }>();
  const [ratio, setRatio] = useState<CoverRatio>(project.aspectRatio === '16:9' ? '16:9' : '6:7');
  const initialAttempt = useRef(false);
  const mounted = useRef(true);
  const draft = edits ?? pack.explainer?.cover ?? coverSettings(project);
  const dirty = Boolean(edits);
  const design = draft.coverDesign;
  const covers = pack.explainer?.covers;
  const media = { ...project, hasCoverSource: pack.explainer?.hasCoverSource || project.hasCoverSource };
  const sources = coverSources(media);
  const missingSource = !sources.some(item => item.value === design.source);
  const invalidHighlight = !(draft.coverTitle.trim() || project.title).includes(design.highlight.trim());
  const disabled = busy || Boolean(saving);
  const selected = covers?.candidates.find(item => item.template === design.template);
  const asset = selected?.assets[ratio];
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

  async function onSave(next: CoverDraft, file?: File, lockOnly = false) {
    if (disabled) return;
    if (file && (!file.size || file.size > 10 * 1024 * 1024 || !['image/png', 'image/jpeg', 'image/webp'].includes(file.type))) {
      setError('请选择不超过 10 MB 的 PNG、JPEG 或 WebP 图片。');
      return;
    }
    setError('');
    setSaving(file ? 'upload' : 'save');
    onBusyChange(true);
    try {
      // 旧段落可能已被删除。只切换锁定时保留已渲染的封面和来源，不隐式切换底图。
      const fields = lockOnly ? next : prepareCover(media, next, Boolean(file));
      const updated = await publishApi.saveCover(pack.id, fields, pack.updatedAt, file);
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
            <div className="tabs" role="group" aria-label="预览比例">
              {ratios.map(value => (
                <button key={value} type="button" className={`tab${ratio === value ? ' on' : ''}`}
                  aria-pressed={ratio === value} onClick={() => setRatio(value)}>
                  {value}
                </button>
              ))}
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
                const { template, source, assets } = candidate;
                const chosen = template === design.template;
                return (
                  <button type="button" key={template} className="cover-choice"
                    aria-pressed={chosen} disabled={disabled}
                    onClick={() => {
                      if (missingSource || (chosen && !dirty)) {
                        setPreview({ title: `${templateNames[template]} · ${ratio}`, url: url(assets[ratio]) });
                      } else {
                        void onSave({ ...draft, coverDesign: { ...design, template } });
                      }
                    }}>
                    <img alt={`${templateNames[template]} ${ratio} 封面`} src={url(assets[ratio])}
                      style={{ aspectRatio: ratio.replace(':', '/') }}
                      onError={() => setError('封面加载失败，请重新生成封面。')} />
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
            <span className="muted small">{missingSource ? '更换底图后可重新选择模板。' : '选择模板即保存，按各平台比例应用。'}</span>
            {previewReady && (
              <div className="row wrap">
                <button type="button" className="btn small" onClick={() => setPreview({ title: `${templateNames[design.template]} · ${ratio}`, url: url(asset) })}>
                  放大查看
                </button>
                <a className="btn small" href={publishApi.assetUrl(pack.id, asset, true)} download>下载 {ratio} PNG</a>
              </div>
            )}
          </div>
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
