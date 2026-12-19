import { useRef } from 'react';
import { Field } from '../components/ui';
import { explainerApi, type ExplainerProject, type ExplainerSubtitle } from '../explainer-api';
import { FLOW_LAYOUT_LABELS, flowPresenterMarkers } from '../explainer-flow';
import { bilingualSrt, editSubtitle, filmDuration } from '../explainer-subtitles';

function downloadSrt(title: string, srt: string) {
  const link = document.createElement('a');
  const url = URL.createObjectURL(new Blob([srt], { type: 'application/x-subrip;charset=utf-8' }));
  link.href = url;
  link.download = `${title}.zh-en.srt`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function FlowPreview({ project, url, title }: {
  project: ExplainerProject;
  url: string;
  title: string;
}) {
  const player = useRef<HTMLVideoElement>(null);
  const markers = project.flowTimeline || (project.delivery && !project.lastPackExportedAt)
    ? flowPresenterMarkers(project.segments, project.flowTimeline).filter(marker =>
      !project.longForm || (marker.layout !== 'left' && marker.layout !== 'right')) : [];
  const seconds = project.presenterDurationSec ?? markers.reduce((sum, m) => sum + m.durationSec, 0);
  function playFrom(startSec: number) {
    if (!player.current) return;
    player.current.currentTime = startSec;
    void player.current.play().catch(() => {});
  }
  return (
    <>
      <video ref={player} key={url} className="explainer-flow-film-video" aria-label={title}
        controls playsInline preload="metadata" src={url} />
      {markers.length > 0 && (
        <div className="row wrap">
          <span className="muted small explainer-num">出镜 {seconds.toFixed(1)} 秒 · 点击跳转</span>
          {markers.map(({ id, label, layout, startSec }) => (
            <button key={`${id}-${startSec}`} type="button" className="btn xs explainer-num" title={label}
              onClick={() => playFrom(startSec)}>
              {filmDuration(startSec)} · {FLOW_LAYOUT_LABELS[layout]}
            </button>
          ))}
        </div>
      )}
    </>
  );
}

export function ExplainerDelivery({ project, dirty, mediaVersion }: {
  project: ExplainerProject;
  dirty: boolean;
  mediaVersion: number;
}) {
  if (!project.delivery) return null;
  const movie = project.previewAsset === 'flow_studio.mp4' ? project.previewAsset : undefined;
  const count = project.segments.reduce((n, seg) => n + (seg.subtitles?.length ?? 0), 0);
  const srt = bilingualSrt(project.segments);
  const url = movie && `${explainerApi.mediaUrl(project.id, movie)}?v=${encodeURIComponent(project.delivery.revision)}-${mediaVersion}`;
  return (
    <section className="card stack tight" aria-label="中英双语成片">
      <div className="row wrap">
        <h2>中英双语成片</h2>
        <span className="chip explainer-num">{filmDuration(project.delivery.durationSec)}</span>
        <span className="muted small">{project.segments.length} 段 · {count} 条字幕</span>
        {movie && <a className="btn small primary" href={explainerApi.mediaUrl(project.id, movie, true)}>下载成片 MP4</a>}
        <button type="button" className="btn small" disabled={!srt} onClick={() => downloadSrt(project.title, srt)}>
          下载中英字幕 SRT
        </button>
        <button type="button" className="btn small" onClick={() => {
          const editor = document.querySelector('details.explainer-subtitles');
          if (editor instanceof HTMLDetailsElement) {
            editor.open = true;
            editor.scrollIntoView({ block: 'center' });
            editor.querySelector('input')?.focus({ preventScroll: true });
          }
        }} disabled={!count}>编辑分段字幕</button>
      </div>
      {url && <FlowPreview project={project} url={url} title="中英双语成片预览" />}
      <div className="row wrap small" role="status">
        {dirty && <span className="badge warn">草稿未保存</span>}
        {!movie && <span className="badge warn">成片待重新导出</span>}
        <span className="muted">{srt
          ? 'SRT 按当前稿件下载。修改字幕或版式后，重新合成 Flow 成片即可更新画面。'
          : '请先检查各段配音时长、字幕时码和中英文内容，再下载完整字幕。'}</span>
      </div>
    </section>
  );
}

export function SubtitleEditor({ cues, disabled, dirty, onChange, onSave }: {
  cues: ExplainerSubtitle[];
  disabled: boolean;
  dirty: boolean;
  onChange: (next: ExplainerSubtitle[]) => void;
  onSave: () => void;
}) {
  return (
    <details className="explainer-guidance explainer-subtitles small">
      <summary>编辑中英字幕 · {cues.length} 条</summary>
      <div className="stack">
        {cues.map((cue, i) => (
          <div className="stack tight" key={i}>
            <span className="muted explainer-num">第 {i + 1} 条 · 段内 {cue.startSec.toFixed(3)} – {cue.endSec.toFixed(3)} 秒</span>
            {(['zh', 'en'] as const).map(lang => (
              <Field key={lang} label={lang === 'zh' ? '中文' : '英文'} size="full">
                <input lang={lang} value={cue[lang]} disabled={disabled} aria-invalid={!cue[lang].trim()}
                  onChange={e => onChange(editSubtitle(cues, i, lang, e.target.value))} />
              </Field>
            ))}
          </div>
        ))}
        <div className="row wrap">
          <button className="btn small" type="button" disabled={disabled || !dirty} onClick={onSave}>保存项目草稿</button>
          <span className="muted">字幕与台词分开编辑。保存后需重新合成成片。</span>
        </div>
      </div>
    </details>
  );
}
