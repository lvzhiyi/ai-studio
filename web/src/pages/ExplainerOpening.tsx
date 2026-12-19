import { useMemo, useState } from 'react';
import { Field } from '../components/ui';
import type { ExplainerProject, ExplainerSegment } from '../explainer-api';
import { arrangeOpening, canLead, suggestOpening, type OpeningEdit } from '../explainer-opening';
import { filmDuration } from '../explainer-subtitles';

function previewLine(seg: ExplainerSegment) {
  return seg.subtitles?.map(s => s.zh).join('') || seg.narration;
}

/** 选择和预览完全在本地完成。「应用」也只影响未保存的草稿。 */
export function ExplainerOpening({ project, saved, disabled, onDraft }: {
  project: ExplainerProject;
  saved: ExplainerProject | null;
  disabled: boolean;
  onDraft: (next: ExplainerProject) => void;
}) {
  const { segments, topic } = project;
  const suggestion = useMemo(() => suggestOpening(topic, segments, project.longForm), [topic, segments, project.longForm]);
  const [selection, setSelection] = useState<OpeningEdit | null>(null);
  const edit = selection ?? suggestion;
  const next = arrangeOpening(segments, edit);
  const options = segments.filter(canLead);
  const changed = next !== segments;
  const current = new Map(segments.map(s => [s.id, s]));
  const previous = saved?.id === project.id ? saved.segments : [];
  const canUndo = previous.length === current.size && previous.every(s => current.has(s.id))
    && previous.some((s, i) => s.id !== segments[i].id);
  if (options.length < 2) return null;

  function apply(order: ExplainerSegment[]) {
    setSelection(null);
    onDraft({ ...project, segments: order, previewAsset: undefined, flowTimeline: undefined });
  }

  function undo() {
    if (!canUndo || !saved) return;
    const restored = previous.map(s => current.get(s.id)!);
    // 仅撤销顺序，不回滚同时编辑的字幕、台词和画面设置。
    const fields = Object.keys({ ...saved, ...project }) as (keyof ExplainerProject)[];
    const orderOnly = fields.every(k => k === 'segments' || k === 'previewAsset' || k === 'flowTimeline'
      || project[k] === saved[k]);
    if (orderOnly && restored.every((s, i) => s === previous[i])) {
      setSelection(null);
      onDraft(saved);
    } else apply(restored);
  }

  function option(seg: ExplainerSegment) {
    return <option key={seg.id} value={seg.id}>
      {segments.indexOf(seg) + 1} · {seg.label}　{previewLine(seg).slice(0, 40)}
    </option>;
  }

  const invitation = next.find(s => s.id === edit.invitation);
  const before = next.find(s => s.id === edit.before);
  const focus = new Set([next[0], invitation, before, next.at(-1)]);
  let elapsed = 0;
  return (
    <details className="explainer-guidance small">
      <summary>
        <strong>开场与互动</strong>　{canUndo ? '顺序已调整 · 待保存' :
          suggestion.lead !== segments[0].id ? '建议先讲主题，再邀请观众参与' : '检查第一句话、互动时机和片尾'}
      </summary>
      <div className="stack tight">
        <p>本期主题　{topic}</p>
        <div className="form-grid cols-3">
          <Field size="full" label={project.longForm ? '本人全屏开场' : '主题开场'}
            hint={project.longForm ? '请在首段修改点题和提问台词，互动可移到对应演示前。' : undefined}>
            <select disabled={disabled || project.longForm} value={edit.lead} onChange={e =>
              setSelection({ lead: e.target.value, invitation: '', before: '' })}>
              {options.map(option)}
            </select>
          </Field>
          <Field size="full" label="互动提问">
            <select disabled={disabled || options.length < 3} value={edit.invitation}
              onChange={e => setSelection({ ...edit, invitation: e.target.value, before: '' })}>
              <option value="">保留其余镜头顺序</option>
              {options.filter(s => s.id !== edit.lead).map(option)}
            </select>
          </Field>
          <Field size="full" label="提问后紧接哪段演示">
            <select disabled={disabled || !invitation} value={edit.before}
              onChange={e => setSelection({ ...edit, before: e.target.value })}>
              <option value="">选择演示段落</option>
              {options.filter(s => s !== invitation && s.id !== edit.lead).map(option)}
            </select>
          </Field>
        </div>
        {invitation && !before ? <p className="muted">请先选定互动后的演示，预览会按新顺序排列。</p> :
          <ol aria-label="关键段落预览">
            {next.map((s, i) => {
              const start = elapsed;
              elapsed += s.recordingDurationSec ?? NaN;
              if (!focus.has(s)) return null;
              const label = i === 0 ? '开场' : s === invitation ? '互动' : s === before ? '演示' : '片尾';
              return <li key={s.id}>
                <span className="badge">{label}</span>
                <span>{previewLine(s)}
                  {Boolean(s.subtitles?.length) && <span className="muted" lang="en"><br />{s.narration}</span>}
                </span>
                <span className="muted explainer-num">{Number.isFinite(start) ? filmDuration(start) : '第 ' + (i + 1) + ' 段'}</span>
              </li>;
            })}
          </ol>}
        {changed && segments.some(s => s.chapterId || s.visualType === 'chapter_bumper') &&
          <p className="muted">分镜会保留原章节标记。跨章移动后请核对章节标题和转场。</p>}
        <div className="row wrap">
          <button type="button" className="btn small primary" disabled={disabled || !changed}
            onClick={() => apply(next)}>应用到草稿</button>
          {selection && <button type="button" className="btn small" disabled={disabled}
            onClick={() => setSelection(null)}>重置选择</button>}
          {canUndo && <button type="button" className="btn small" disabled={disabled}
            onClick={undo}>还原已保存顺序</button>}
          <span className="muted">原声、画面和字幕随整段移动。调序不调用 Flow，保存后需重新合成。</span>
        </div>
      </div>
    </details>
  );
}
