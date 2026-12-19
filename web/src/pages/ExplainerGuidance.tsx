import { useState } from 'react';
import { Field } from '../components/ui';
import { FilePickerButton } from '../components/FilePickerButton';
import type { ExplainerAspectRatio, ExplainerSegment, FlowLayout, PresentationStyle } from '../explainer-api';
import { FLOW_LAYOUT_KEYS, FLOW_LAYOUT_LABELS, flowShots, matchesNarration } from '../explainer-flow';
import { TONE_LABELS } from '../explainer-production';

export function PresentationField({ value, disabled, hint, onChange }: {
  value?: PresentationStyle;
  disabled: boolean;
  hint?: string;
  onChange: (style: PresentationStyle) => void;
}) {
  return (
    <Field label="讲解节奏" size="sm" hint={hint}>
      <select disabled={disabled} value={value ?? 'classic'} onChange={e => onChange(e.target.value as PresentationStyle)}>
        <option value="guided">边操作边讲解</option>
        <option value="classic">经典连贯口播</option>
      </select>
    </Field>
  );
}

export function FlowLayoutField({ value, disabled, hint, onChange }: {
  value?: FlowLayout;
  disabled?: boolean;
  hint?: string;
  onChange: (layout: FlowLayout) => void;
}) {
  return (
    <Field label="画面切换" size="sm" hint={hint}>
      <select disabled={disabled} value={value ?? 'auto'} onChange={e => onChange(e.target.value as FlowLayout)}>
        {FLOW_LAYOUT_KEYS.map((key) => (
          <option key={key} value={key}>{FLOW_LAYOUT_LABELS[key]}</option>
        ))}
      </select>
    </Field>
  );
}

export function BeatSheet({ seg }: { seg: ExplainerSegment }) {
  if (!matchesNarration(seg)) return <span className="muted small">保存后根据新台词安排分句和停顿。</span>;
  const beats = seg.speechBeats!;
  const cues = !seg.recordingOutdated && seg.speechCues?.length === beats.length ? seg.speechCues : undefined;
  const pause = beats.reduce((sum, beat) => sum + beat.pauseAfterMs, 0);
  return (
    <details className="explainer-guidance small">
      <summary>{beats.length} 句 · 计划停顿 {(pause / 1000).toFixed(1)} 秒 · {cues ? '查看配音时间' : '查看讲解节奏'}</summary>
      <ol>
        {beats.map((beat, i) => (
          <li key={i}>
            <span className="badge">{TONE_LABELS[beat.tone]}</span>
            <span>{beat.text}</span>
            <span className="muted explainer-num">
              {cues && `${cues[i].startSec.toFixed(2)}–${cues[i].endSec.toFixed(2)}s · `}
              停 {beat.pauseAfterMs / 1000}s
            </span>
          </li>
        ))}
      </ol>
    </details>
  );
}

export function FlowSection({ seg, aspectRatio, disabled, onCopy, onImport }: {
  seg: ExplainerSegment;
  aspectRatio?: ExplainerAspectRatio;
  disabled: boolean;
  onCopy: (text: string) => void;
  onImport: (file: File) => void;
}) {
  const [index, setIndex] = useState(0);
  const shots = flowShots(seg, aspectRatio);
  const selected = Math.min(index, shots.length - 1);
  return (
    <details className="explainer-guidance small">
      <summary>Google Flow（Veo）· 表演提示词与成片导入</summary>
      <div className="stack tight">
        <p className="muted">
          复制提示词到 Flow，使用已获授权的参考图，按镜头生成。可为角色选择预设音色，生成结果需核对声音、台词和口型。
          多个镜头需先合并，再上传整段带声视频。只想沿用动作，可到数字分身栏上传为底片。
        </p>
        {shots.length > 1 && (
          <Field label="选取台词" size="full">
            <select disabled={disabled} value={selected} onChange={e => setIndex(Number(e.target.value))}>
              {shots.map((shot, i) => <option key={i} value={i}>镜头 {i + 1} · {shot.line.slice(0, 22)}</option>)}
            </select>
          </Field>
        )}
        {shots.length > 0 && <textarea readOnly rows={4} aria-label="Flow 表演提示词" value={shots[selected].prompt} />}
        <div className="row wrap">
          <button className="btn small" type="button" disabled={disabled || !shots.length}
            onClick={() => onCopy(shots[selected].prompt)}>复制当前镜头</button>
          <a href="https://labs.google/fx/tools/flow" target="_blank" rel="noreferrer">打开 Flow ↗</a>
          <FilePickerButton disabled={disabled} accept="video/mp4,video/quicktime,video/webm" onFile={onImport}>
            导入整段视频与原声
          </FilePickerButton>
        </div>
        <span className="muted">导入会替换本段配音及出镜视频，保留演示素材。仅支持带音轨的 MP4、MOV 或 WebM，最大 40 MB。</span>
      </div>
    </details>
  );
}
