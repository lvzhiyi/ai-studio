import { useEffect, useMemo, useRef, useState } from 'react';
import { FilePickerButton } from '../components/FilePickerButton';
import { Field } from '../components/ui';
import { filmDuration } from '../explainer-subtitles';
import { flowMixLocked } from '../explainer-flow-voice';
import {
  explainerApi,
  type ExplainerProject,
  type ExplainerSegment,
  type FlowAutoStatus,
  type FlowLayout,
  type FlowShotAlignment,
  type FlowShotClip,
} from '../explainer-api';
import {
  FLOW_LAYOUT_KEYS,
  FLOW_LAYOUT_LABELS,
  FLOW_SHOT_MAX_SEC,
  FLOW_STUDIO_URL,
  flowLayoutHint,
  flowShotFileIssue,
  formatFlowBatchPrompts,
  longFormTiming,
  matchFlowShotFiles,
  type FlowShotDuplicate,
  type FlowShotStatus,
  type FlowStudioPlannedShot,
  type FlowStudioSegmentSummary,
  type FlowStudioShotEntry,
  type FlowStudioSummary,
} from '../explainer-flow';
import {
  FLOW_AUTO_CREDIT_NOTICE,
  FLOW_AUTO_MAX_SHOTS,
  FLOW_AUTO_MIN_SHOTS,
  FLOW_AUTO_POLL_INTERVAL_MS,
  FLOW_AUTO_REF_MAX_LEN,
  FLOW_AUTO_URL_PLACEHOLDER,
  computeFlowAutoProgress,
  changeFlowProject,
  createDefaultFlowAutoForm,
  flowAutoStateMeta,
  formatFlowAutoStage,
  getFlowAutoControlState,
  isFlowAutoConfigModifiedFromStatus,
  loadSavedFlowAutoDefaults,
  mergeFlowAutoFormFromStatus,
  pollFlowAutoStatus,
  runWithFlowAutoDraftGuard,
  saveFlowAutoDefaults,
  shouldRefreshOnInitialFlowAutoStatus,
  shouldRefreshProjectAfterFlowAutoPoll,
  validateFlowAutoConfig,
  type FlowAutoConfigForm,
  type FlowAutoEditedFields,
} from '../explainer-flow-auto';
import { useToast } from '../hooks';
import { MANAGED } from '../session';
import { FlowPreview } from './ExplainerDelivery';

type BatchUploadState = 'pending' | 'uploading' | 'aligned' | 'warning' | 'skipped' | 'error';

interface BatchUploadRow {
  key: string;
  fileName: string;
  targetFileName: string;
  segId: string;
  shotId: string;
  state: BatchUploadState;
  detail?: string;
}

interface BatchReport {
  rows: BatchUploadRow[];
  unmatched: string[];
  duplicates: FlowShotDuplicate[];
  running: boolean;
}

function formatAlignmentSummary(alignment?: FlowShotAlignment): string {
  if (!alignment) return '';
  const parts = [
    `原片 ${alignment.sourceDurationSec.toFixed(2)}s / 目标 ${alignment.targetDurationSec.toFixed(2)}s`,
    `比例 ${alignment.ratio.toFixed(2)}×`,
    `速率 ${alignment.speedFactor.toFixed(2)}×`,
    `匹配 ${alignment.matchedCues}/${alignment.totalCues} 句`,
  ];
  if (typeof alignment.offsetSec === 'number' && Math.abs(alignment.offsetSec) >= 0.01) {
    parts.push(`偏移 ${alignment.offsetSec > 0 ? '+' : ''}${alignment.offsetSec.toFixed(2)}s`);
  }
  return parts.join(' · ');
}

function FlowShotBadge({ status }: { status: FlowShotStatus }) {
  if (status === 'aligned') return <span className="badge ok">✓ 已对时</span>;
  if (status === 'warning') return <span className="badge warn">! 对时提醒</span>;
  if (status === 'outdated') return <span className="badge fail">✕ 已过期</span>;
  if (status === 'needs_voice') return <span className="badge warn">未配音</span>;
  if (status === 'exempt') return <span className="badge">演示豁免</span>;
  return <span className="badge warn">待导入</span>;
}

function VoiceStatusBadge({ status }: { status: 'ready' | 'missing' | 'outdated' }) {
  if (status === 'ready') return <span className="badge ok">✓ 已配音</span>;
  if (status === 'outdated') return <span className="badge fail">✕ 配音需重配</span>;
  return <span className="badge warn">待配音</span>;
}

function shotActionDisabledReason(
  voiceStatus: 'ready' | 'missing' | 'outdated',
  voiceIssue: string | undefined,
  disabled: boolean,
  disabledReason?: string,
): string | undefined {
  if (disabled) return disabledReason || '当前有正在执行的任务，请稍候';
  if (voiceStatus !== 'ready') return voiceIssue || '请先完成本段分句克隆配音后再导入镜头';
  return undefined;
}

export function ExplainerFlowStudio({
  project,
  summary,
  mediaVersion,
  busy,
  disabled,
  disabledReason,
  otherBusy,
  scriptDirty,
  voiceReady,
  beforeAutoStart,
  onAutoRunningChange,
  onRefreshProject,
  onCopy,
  onSynthesizeVoice,
  onUpdateSegment,
  onBroll,
  onUploadShot,
  onDeleteShot,
  onBatchUpload,
  onExportPack,
  onPreview,
}: {
  project: ExplainerProject;
  summary: FlowStudioSummary;
  mediaVersion: number;
  busy: string;
  disabled: boolean;
  disabledReason?: string;
  otherBusy: boolean;
  scriptDirty: boolean;
  voiceReady: boolean;
  beforeAutoStart: () => Promise<ExplainerProject | null>;
  onAutoRunningChange: (running: boolean) => void;
  onRefreshProject: () => Promise<void>;
  onCopy: (text: string, label: string) => void;
  onSynthesizeVoice: (segIds?: string[]) => void;
  onUpdateSegment: (segId: string, patch: Partial<ExplainerSegment>) => void;
  onBroll: (segId: string, file: File) => Promise<void>;
  onUploadShot: (segId: string, shotId: string, file: File) => Promise<{ ok: boolean; shot?: FlowShotClip; error?: string }>;
  onDeleteShot: (segId: string, shotId: string) => Promise<void>;
  onBatchUpload: (
    items: Array<{ file: File; shot: FlowStudioPlannedShot; voiceStatus: 'ready' | 'missing' | 'outdated'; voiceIssue?: string }>,
    onProgress: (key: string, state: BatchUploadState, detail?: string) => void,
  ) => Promise<void>;
  onExportPack: () => void;
  onPreview: (media: { title: string; url: string; kind: 'video' }) => void;
}) {
  const [onlyPending, setOnlyPending] = useState(false);
  const [batchReport, setBatchReport] = useState<BatchReport | null>(null);

  const allPlannedShots = useMemo(() => summary.shots
    .filter(item => item.shot.flowLayout !== 'demo' && item.voiceStatus === 'ready' && item.shot.durationSec <= FLOW_SHOT_MAX_SEC)
    .map(item => item.shot), [summary.shots]);
  const pendingPromptShots = useMemo(
    () =>
      summary.shots
        .filter(item => allPlannedShots.includes(item.shot) && (item.status === 'missing' || item.status === 'outdated'))
        .map((item) => item.shot),
    [summary.shots, allPlannedShots],
  );
  const needVoiceSegIds = useMemo(
    () => summary.segments.filter((seg) => seg.voiceStatus !== 'ready').map((seg) => seg.segId),
    [summary.segments],
  );
  const segById = useMemo(
    () => new Map(project.segments.map((seg) => [seg.id, seg])),
    [project.segments],
  );
  const segSummaryById = useMemo(
    () => new Map(summary.segments.map((seg) => [seg.segId, seg])),
    [summary.segments],
  );

  const filmUrl = summary.filmReady
    ? `${explainerApi.mediaUrl(project.id, 'flow_studio.mp4')}?v=${mediaVersion}`
    : '';
  const lockedMix = flowMixLocked(project);
  const timing = project.longForm ? longFormTiming(project, summary) : undefined;
  const issue = !scriptDirty && project.longForm ? project.longFormIssue : undefined;
  const renderDisabledReason = disabled
    ? disabledReason
    : issue || (!summary.canRender
      ? summary.missingItems[0]?.message || '请先补齐各段克隆配音与短镜头'
      : undefined);

  async function handleBatchFiles(files: File[]) {
    if (!files.length) return;
    // 先按完整清单消歧，再跳过已有镜头。过滤候选后再匹配可能把同名文件分给另一段。
    const match = matchFlowShotFiles(files, summary.shots.map(item => item.shot));
    const initialRows: BatchUploadRow[] = match.matched.map(({ file, shot }) => {
      const segInfo = segSummaryById.get(shot.segId);
      const entry = segInfo?.shots.find(item => item.shot.shotId === shot.shotId);
      const fileIssue = flowShotFileIssue(file) ||
        (shot.flowLayout === 'demo' ? '全屏演示无需出镜' :
        entry?.status === 'aligned' || entry?.status === 'warning' ? '已有可用镜头，可在单镜中更换' : '');
      if (fileIssue) {
        return {
          key: `${shot.segId}:${shot.shotId}`,
          fileName: file.name,
          targetFileName: shot.fileName,
          segId: shot.segId,
          shotId: shot.shotId,
          state: 'skipped',
          detail: fileIssue,
        };
      }
      if (segInfo && segInfo.voiceStatus !== 'ready') {
        return {
          key: `${shot.segId}:${shot.shotId}`,
          fileName: file.name,
          targetFileName: shot.fileName,
          segId: shot.segId,
          shotId: shot.shotId,
          state: 'skipped',
          detail: segInfo.voiceIssue || '请先完成该段分句克隆配音',
        };
      }
      return {
        key: `${shot.segId}:${shot.shotId}`,
        fileName: file.name,
        targetFileName: shot.fileName,
        segId: shot.segId,
        shotId: shot.shotId,
        state: 'pending',
        detail: '等待上传对时',
      };
    });

    setBatchReport({
      rows: initialRows,
      unmatched: match.unmatched.map((f) => f.name),
      duplicates: match.duplicates,
      running: initialRows.some((r) => r.state === 'pending'),
    });

    const uploadItems = match.matched.filter((_, i) => initialRows[i].state === 'pending').map(({ file, shot }) => {
      const segInfo = segSummaryById.get(shot.segId);
      return {
        file,
        shot,
        voiceStatus: segInfo?.voiceStatus ?? 'missing',
        voiceIssue: segInfo?.voiceIssue,
      };
    });

    if (!uploadItems.some((item) => !flowShotFileIssue(item.file) && item.voiceStatus === 'ready')) {
      return;
    }

    try {
      await onBatchUpload(uploadItems, (key, state, detail) => {
        setBatchReport((curr) =>
          curr
            ? {
                ...curr,
                rows: curr.rows.map((row) => (row.key === key ? { ...row, state, detail } : row)),
              }
            : curr,
        );
      });
    } finally {
      setBatchReport((curr) => (curr ? { ...curr, running: false } : curr));
    }
  }

  return (
    <section className="card stack explainer-flow-studio" aria-label="Flow 数字人工作区">
      <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <div className="stack tight">
          <div className="row wrap" style={{ gap: 8 }}>
            <h2>Flow 数字人工作区（16:9 边操作边讲解）</h2>
            <span className={`badge ${summary.filmReady ? 'ok' : summary.canRender ? 'job-running' : 'warn'}`}>
              {issue ? '待修订' : summary.filmReady ? '✓ 已生成 flow_studio.mp4' : summary.canRender ? '可合成成片' : '待补齐素材'}
            </span>
          </div>
          <p className="muted small">
            {project.delivery
              ? '可逐段切换出镜版式。合成沿用同步的混音和中英字幕，切换版式会保留两路素材。'
              : project.flowNativeVoice
                ? '出镜镜头保留 Flow 原声，请导入带有完整台词的原片。演示段使用本地克隆配音。'
                : '自动生成缺少的镜头，按克隆配音对时后合成。下方也可逐镜替换或批量导入。'}
          </p>
        </div>
        <div className="row wrap">
          {!project.delivery && summary.filmReady && (
            <>
              <button
                type="button"
                className="btn small"
                disabled={disabled}
                onClick={() =>
                  onPreview({
                    title: `${project.title} · Flow 数字人成片 (flow_studio.mp4)`,
                    url: filmUrl,
                    kind: 'video',
                  })
                }
              >
                播放 Flow 成片
              </button>
              <a className="btn small" href={explainerApi.mediaUrl(project.id, 'flow_studio.mp4', true)}>
                下载 flow_studio.mp4
              </a>
            </>
          )}
          <button
            type="button"
            className="btn primary"
            disabled={disabled || !summary.canRender || Boolean(issue)}
            title={renderDisabledReason}
            onClick={onExportPack}
          >
            {busy === 'pack' ? '正在对时并合成 Flow 成片…' : summary.filmReady ? '重新合成 Flow 成片' : '合成 Flow 成片'}
          </button>
        </div>
      </div>

      {timing && <div className="stack tight small" role="status">
        <div className="row wrap">
          <strong>{timing.phase}</strong>
          <span className={`badge explainer-num ${timing.total + 1e-6 < 180 ? 'warn' : ''}`}>
            全片 {filmDuration(timing.total)} / 至少 3:00
          </span>
          <span className={`badge explainer-num ${timing.presenter + 1e-6 < 40 ? 'warn' : ''}`}>
            本人出镜 {Math.floor(timing.presenter * 10 + 1e-6) / 10} / 至少 40 秒
          </span>
        </div>
        <span className="muted">首镜本人全屏出镜，点题、提问并引导演示。片尾回答问题，邀请观众试一试。出镜时长以成片中的动态画面为准。</span>
        {issue && <span className="explainer-flow-error-text">{issue}</span>}
      </div>}

      {/* 全自动制作（Google Flow）面板 */}
      {!lockedMix && <FlowAutoPanel
        project={project}
        summary={summary}
        filmUrl={filmUrl}
        otherBusy={otherBusy}
        scriptDirty={scriptDirty}
        voiceReady={voiceReady}
        beforeAutoStart={beforeAutoStart}
        onAutoRunningChange={onAutoRunningChange}
        onRefreshProject={onRefreshProject}
        onPreview={onPreview}
      />}

      {/* 顶部四项状态总览 */}
      <div className="explainer-flow-stats">
        <div className="explainer-flow-stat-card stack tight">
          <div className="row wrap" style={{ justifyContent: 'space-between' }}>
            <span className="small muted">1. {lockedMix ? '回填音轨' : project.flowNativeVoice ? '演示配音与出镜对时' : '配音状态'}</span>
            <span className={`badge ${needVoiceSegIds.length === 0 && summary.totalSegments > 0 ? 'ok' : 'warn'}`}>
              {needVoiceSegIds.length === 0 && summary.totalSegments > 0 ? '✓ 全部就绪' : `待处理 ${needVoiceSegIds.length} 段`}
            </span>
          </div>
          <strong className="explainer-flow-stat-num explainer-num">
            {summary.voicedSegments} / {summary.totalSegments} 段
          </strong>
          <span className="small muted explainer-num">
            待配音 {summary.missingVoiceSegments} · 需重配 {summary.outdatedVoiceSegments}
          </span>
          {!lockedMix && needVoiceSegIds.length > 0 && (
            <button
              type="button"
              className="btn xs"
              disabled={disabled || !voiceReady}
              title={disabled ? disabledReason : !voiceReady ? '请先检查讲解音色' : undefined}
              onClick={() => onSynthesizeVoice(needVoiceSegIds)}
            >
              {busy === 'synth' ? '配音合成中…' : `合成/重配这 ${needVoiceSegIds.length} 段克隆配音`}
            </button>
          )}
        </div>

        <div className="explainer-flow-stat-card stack tight">
          <div className="row wrap" style={{ justifyContent: 'space-between' }}>
            <span className="small muted">2. 镜头导入与对时</span>
            <span
              className={`badge ${
                summary.outdatedShots > 0
                  ? 'fail'
                  : summary.missingShots === 0 && summary.totalSegments > 0
                    ? summary.warningShots > 0
                      ? 'warn'
                      : 'ok'
                    : 'warn'
              }`}
            >
              {summary.outdatedShots > 0
                ? `✕ 过期 ${summary.outdatedShots}`
                : summary.missingShots === 0 && summary.totalSegments > 0
                  ? summary.warningShots > 0
                    ? `! 含提醒 ${summary.warningShots}`
                    : '✓ 全部对时'
                  : `缺 ${summary.missingShots} 镜`}
            </span>
          </div>
          <strong className="explainer-flow-stat-num explainer-num">
            {summary.readyShots} / {summary.requiredShots} 镜
          </strong>
          <span className="small muted explainer-num">
            已对时 {summary.alignedShots} · 提醒 {summary.warningShots} · 过期 {summary.outdatedShots}
            {summary.exemptShots > 0 ? ` · 演示豁免 ${summary.exemptShots}` : ''}
          </span>
        </div>

        <div className="explainer-flow-stat-card stack tight">
          <div className="row wrap" style={{ justifyContent: 'space-between' }}>
            <span className="small muted">3. 缺失与过期提示</span>
            <span className={`badge ${summary.missingItems.length === 0 && summary.totalSegments > 0 ? 'ok' : 'warn'}`}>
              {summary.missingItems.length === 0 && summary.totalSegments > 0 ? '✓ 无阻塞项' : `${summary.missingItems.length} 项`}
            </span>
          </div>
          <strong className="explainer-flow-stat-num explainer-num">
            {summary.missingItems.length === 0 ? '全部齐备' : `${summary.missingItems.length} 项待补齐`}
          </strong>
          {summary.missingItems.length > 0 ? (
            <span className="small muted explainer-flow-truncate" title={summary.missingItems[0].message}>
              {summary.missingItems[0].message}
              {summary.missingItems.length > 1 ? ` 等 ${summary.missingItems.length} 项` : ''}
            </span>
          ) : (
            <span className="small muted">全部配音与人物镜头均已就绪</span>
          )}
        </div>

        <div className="explainer-flow-stat-card stack tight">
          <div className="row wrap" style={{ justifyContent: 'space-between' }}>
            <span className="small muted">4. 成片状态</span>
            <span className={`badge ${summary.filmReady ? 'ok' : 'warn'}`}>
              {summary.filmReady ? '✓ 已出片' : '待合成'}
            </span>
          </div>
          <strong className="explainer-flow-stat-num">
            {issue ? '待修订' : summary.filmReady ? 'flow_studio.mp4' : summary.canRender ? '可合成成片' : '尚未就绪'}
          </strong>
          <span className="small muted">
            {summary.filmReady ? '可立即播放或下载 16:9 成片' : '全屏、左右分屏与角落画中画'}
          </span>
        </div>
      </div>

      {/* 缺失与过期明细折叠 */}
      {summary.missingItems.length > 0 && (
        <details className="explainer-flow-missing-box small">
          <summary>查看全部 {summary.missingItems.length} 项缺失 / 过期提示</summary>
          <ul>
            {summary.missingItems.map((item, index) => (
              <li key={`${item.kind}-${item.segId}-${item.shotId ?? index}`}>{item.message}</li>
            ))}
          </ul>
        </details>
      )}

      {/* 成片内联回放 */}
      {!project.delivery && summary.filmReady && filmUrl && (
        <div className="explainer-flow-film-bar stack tight">
          <div className="row wrap" style={{ justifyContent: 'space-between' }}>
            <strong className="small">最新 Flow 数字人成片预览（16:9 · {project.flowNativeVoice ? 'Flow 原声 + 演示配音' : '克隆人声'}）</strong>
            <div className="row wrap">
              <button
                type="button"
                className="btn xs"
                onClick={() =>
                  onPreview({
                    title: `${project.title} · Flow 数字人成片 (flow_studio.mp4)`,
                    url: filmUrl,
                    kind: 'video',
                  })
                }
              >
                全屏放大
              </button>
              <a className="btn xs" href={explainerApi.mediaUrl(project.id, 'flow_studio.mp4', true)}>
                下载成片
              </a>
            </div>
          </div>
          <FlowPreview project={project} url={filmUrl} title="Flow 成片预览" />
        </div>
      )}

      {/* 批量工具栏 */}
      <div className="explainer-flow-toolbar row wrap">
        <button
          type="button"
          className="btn small"
          disabled={!allPlannedShots.length}
          onClick={() => onCopy(formatFlowBatchPrompts(allPlannedShots), `全部 ${allPlannedShots.length} 条 Flow 镜头提示词`)}
        >
          复制已配音的出镜提示词（{allPlannedShots.length}）
        </button>
        <button
          type="button"
          className="btn small"
          disabled={!pendingPromptShots.length}
          onClick={() => onCopy(formatFlowBatchPrompts(pendingPromptShots), `${pendingPromptShots.length} 条缺失/过期镜头提示词`)}
        >
          复制待生成镜头（{pendingPromptShots.length}）
        </button>
        <a className="btn small" href={FLOW_STUDIO_URL} target="_blank" rel="noreferrer">
          打开 Google Flow ↗
        </a>
        <FilePickerButton
          multiple
          accept="video/mp4,video/quicktime,video/webm"
          className="btn small primary"
          disabled={disabled || !pendingPromptShots.length}
          disabledReason={disabled ? disabledReason : '没有待导入的出镜镜头'}
          onFiles={(files) => void handleBatchFiles(files)}
        >
          {busy === 'flow-batch' ? '正在匹配和对时…' : '批量补齐镜头'}
        </FilePickerButton>
        <label className="check-opt small" style={{ marginLeft: 'auto' }}>
          <input
            type="checkbox"
            checked={onlyPending}
            onChange={(e) => setOnlyPending(e.target.checked)}
          />
          仅看缺失/过期镜头
        </label>
      </div>

      {/* 批量回填结果反馈 */}
      {batchReport && (
        <div className="explainer-flow-batch-report stack tight small" role="status" aria-live="polite">
          <div className="row wrap" style={{ justifyContent: 'space-between' }}>
            <div className="row wrap">
              <strong>批量回填结果</strong>
              <span className="badge ok explainer-num">匹配 {batchReport.rows.length}</span>
              {batchReport.unmatched.length > 0 && (
                <span className="badge warn explainer-num">未匹配 {batchReport.unmatched.length}</span>
              )}
              {batchReport.duplicates.length > 0 && (
                <span className="badge fail explainer-num">冲突 {batchReport.duplicates.length}</span>
              )}
              {batchReport.running && <span className="badge job-running">上传对时中…</span>}
            </div>
            {!batchReport.running && (
              <button type="button" className="btn xs ghost" onClick={() => setBatchReport(null)}>
                收起报告
              </button>
            )}
          </div>

          {batchReport.rows.length > 0 && (
            <div className="explainer-flow-report-list">
              {batchReport.rows.map((row) => (
                <div key={row.key} className="explainer-flow-report-row">
                  <span
                    className={`badge ${
                      row.state === 'aligned'
                        ? 'ok'
                        : row.state === 'error'
                          ? 'fail'
                          : row.state === 'uploading'
                            ? 'job-running'
                            : 'warn'
                    }`}
                  >
                    {row.state === 'pending'
                      ? '排队中'
                      : row.state === 'uploading'
                        ? '上传对时中…'
                        : row.state === 'aligned'
                          ? '✓ 已对时'
                          : row.state === 'warning'
                            ? '! 对时提醒'
                            : row.state === 'skipped'
                              ? '已跳过'
                              : '✕ 失败'}
                  </span>
                  <code>{row.fileName}</code>
                  <span className="muted">→</span>
                  <code>{row.targetFileName}</code>
                  {row.detail && <span className="muted">{row.detail}</span>}
                </div>
              ))}
            </div>
          )}

          {batchReport.duplicates.length > 0 && (
            <div className="explainer-flow-report-warn stack tight">
              <strong>文件名冲突（已跳过，绝不盲猜）</strong>
              {batchReport.duplicates.map((dup, index) => (
                <div key={`${dup.fileName}-${index}`} className="row wrap">
                  <code>{dup.fileName}</code>
                  <span className="muted">{dup.reason}</span>
                </div>
              ))}
            </div>
          )}

          {batchReport.unmatched.length > 0 && (
            <div className="explainer-flow-report-warn stack tight">
              <strong>未匹配文件（已跳过，绝不按顺序盲猜）</strong>
              <span className="muted">
                请按确定文件名命名（支持 .mp4 / .mov / .webm，例如 <code>01_hook_s1.mp4</code>）：
                {batchReport.unmatched.join('、')}
              </span>
            </div>
          )}
        </div>
      )}

      {/* 短镜头清单（按段分组） */}
      <div className="explainer-flow-groups stack tight">
        {summary.segments.map((segSummary) => {
          const rawSeg = segById.get(segSummary.segId);
          const layoutHint = rawSeg && flowLayoutHint(rawSeg);
          const visibleShots = onlyPending
            ? segSummary.shots.filter(
                (entry) => entry.status === 'missing' || entry.status === 'needs_voice' || entry.status === 'outdated',
              )
            : segSummary.shots;
          const plannedIds = new Set(segSummary.shots.map((s) => s.shot.shotId));
          const orphanOutdatedClips = (rawSeg?.flowClips ?? []).filter(
            (clip) => !plannedIds.has(clip.shotId) && clip.outdated,
          );

          if (onlyPending && visibleShots.length === 0 && orphanOutdatedClips.length === 0) {
            return null;
          }

          return (
            <div key={segSummary.segId} className="explainer-flow-seg-group stack tight">
              <div className="explainer-flow-seg-head row wrap">
                <div className="row wrap" style={{ gap: 8 }}>
                  <span className="chip explainer-num">#{segSummary.segOrder}</span>
                  <strong>{segSummary.segLabel}</strong>
                  <VoiceStatusBadge status={segSummary.voiceStatus} />
                  {segSummary.demoExempt && <span className="badge ok">演示全屏 · 无需人物镜头</span>}
                  {rawSeg?.brollAsset && (
                    <span className="chip">已有演示{rawSeg.brollKind === 'image' ? '截图' : '录屏'}</span>
                  )}
                </div>
                <div className="row wrap" style={{ gap: 8 }}>
                  {!lockedMix && segSummary.voiceStatus !== 'ready' && (
                    <button
                      type="button"
                      className="btn xs"
                      disabled={disabled || !voiceReady}
                      title={disabled ? disabledReason : !voiceReady ? '请先检查讲解音色' : undefined}
                      onClick={() => onSynthesizeVoice([segSummary.segId])}
                    >
                      合成该段配音
                    </button>
                  )}
                  <FilePickerButton accept="image/png,image/jpeg,image/webp,video/mp4,video/quicktime,video/webm"
                    disabled={disabled} className="btn xs" onFile={file => void onBroll(segSummary.segId, file)}>
                    {rawSeg?.brollAsset ? '更换演示' : '上传演示'}
                  </FilePickerButton>
                  <select
                    className="ctrl-compact"
                    aria-label={`${segSummary.segLabel} 画面切换`}
                    disabled={disabled}
                    value={segSummary.flowLayout}
                    onChange={(e) => onUpdateSegment(segSummary.segId, { flowLayout: e.target.value as FlowLayout })}
                  >
                    {FLOW_LAYOUT_KEYS.map((key) => (
                      <option key={key} value={key}>画面：{FLOW_LAYOUT_LABELS[key]}</option>
                    ))}
                  </select>
                </div>
              </div>

              {segSummary.voiceIssue && segSummary.voiceStatus !== 'ready' && (
                <div className="small muted">{segSummary.voiceIssue}</div>
              )}
              {layoutHint && <div className="small muted">{layoutHint}</div>}

              {orphanOutdatedClips.map((clip) => (
                <div key={`orphan-${clip.shotId}`} className="explainer-flow-shot-row outdated">
                  <div className="row wrap" style={{ justifyContent: 'space-between', width: '100%' }}>
                    <div className="row wrap">
                      <span className="badge fail">✕ 冗余过期镜头</span>
                      <code className="explainer-flow-filename">
                        {segSummary.segOrder}_{segSummary.segId}_{clip.shotId}.mp4
                      </code>
                      <span className="small muted">台词缩短后该镜头已不在规划中，请删除后再合成。</span>
                    </div>
                    <button
                      type="button"
                      className="btn xs danger ghost"
                      disabled={disabled}
                      onClick={() => void onDeleteShot(segSummary.segId, clip.shotId)}
                    >
                      删除旧镜头
                    </button>
                  </div>
                </div>
              ))}

              {segSummary.flowLayout === 'demo' && <p className="muted small">
                {rawSeg?.narration} {!segSummary.demoExempt && '请上传录屏或截图，使用全屏演示无需生成数字人。'}
              </p>}
              {visibleShots.filter(entry => segSummary.flowLayout !== 'demo' || entry.clip).map((entry) => (
                <FlowShotRow
                  key={`${segSummary.segId}:${entry.shot.shotId}`}
                  projectId={project.id}
                  segSummary={segSummary}
                  entry={entry}
                  mediaVersion={mediaVersion}
                  busy={busy}
                  disabled={disabled}
                  disabledReason={disabledReason}
                  onCopy={onCopy}
                  onUploadShot={onUploadShot}
                  onDeleteShot={onDeleteShot}
                  onPreview={onPreview}
                />
              ))}
            </div>
          );
        })}

        {onlyPending && summary.shots.every((s) => s.status === 'aligned' || s.status === 'warning' || s.status === 'exempt') && (
          <div className="small muted" style={{ padding: '8px 4px' }}>
            当前没有缺失或过期的短镜头。
          </div>
        )}
      </div>
    </section>
  );
}

function FlowAutoPanel({
  project,
  summary,
  filmUrl,
  otherBusy,
  scriptDirty,
  voiceReady,
  beforeAutoStart,
  onAutoRunningChange,
  onRefreshProject,
  onPreview,
}: {
  project: ExplainerProject;
  summary: FlowStudioSummary;
  filmUrl: string;
  otherBusy: boolean;
  scriptDirty: boolean;
  voiceReady: boolean;
  beforeAutoStart: () => Promise<ExplainerProject | null>;
  onAutoRunningChange: (running: boolean) => void;
  onRefreshProject: () => Promise<void>;
  onPreview: (media: { title: string; url: string; kind: 'video' }) => void;
}) {
  const toast = useToast();
  const managedUnavailable = MANAGED || Boolean(project.owner && project.owner !== 'local');
  const [autoStatus, setAutoStatus] = useState<FlowAutoStatus | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [statusReloadKey, setStatusReloadKey] = useState(0);
  const [autoForm, setAutoForm] = useState<FlowAutoConfigForm>(() => createDefaultFlowAutoForm(undefined, project.longForm));
  const [formTouched, setFormTouched] = useState(false);
  const [autoActionBusy, setAutoActionBusy] = useState<'' | 'open' | 'start' | 'resume' | 'stop'>('');
  const [autoError, setAutoError] = useState('');
  const [openHint, setOpenHint] = useState('');

  const userEditedRef = useRef<FlowAutoEditedFields>({});
  const latestStatusRef = useRef<FlowAutoStatus | null>(null);
  const projectIdRef = useRef(project.id);
  projectIdRef.current = project.id;
  const summaryRef = useRef(summary);
  summaryRef.current = summary;
  const onRefreshProjectRef = useRef(onRefreshProject);
  onRefreshProjectRef.current = onRefreshProject;
  const toastRef = useRef(toast);
  toastRef.current = toast;

  // 切换项目时重置表单并从 localStorage 预填常用配置
  useEffect(() => {
    userEditedRef.current = {};
    latestStatusRef.current = null;
    setAutoStatus(null);
    setAutoError('');
    setOpenHint('');
    setFormTouched(false);
    setAutoForm(createDefaultFlowAutoForm(undefined, project.longForm));
  }, [project.id, project.longForm]);

  // 进入 Flow 项目时拉取初始全自动状态
  useEffect(() => {
    if (managedUnavailable) return;
    const controller = new AbortController();
    const targetId = project.id;
    setLoadingStatus(true);
    explainerApi
      .flowAutoStatus(targetId, controller.signal)
      .then((status) => {
        if (controller.signal.aborted || projectIdRef.current !== targetId) return;
        latestStatusRef.current = status;
        setAutoStatus(status);
        setAutoError('');
        const defaults = loadSavedFlowAutoDefaults(undefined, project.longForm);
        setAutoForm((curr) => mergeFlowAutoFormFromStatus(curr, status, userEditedRef.current, defaults));
        if (shouldRefreshOnInitialFlowAutoStatus(status, summaryRef.current)) {
          void onRefreshProjectRef.current();
        }
      })
      .catch((err) => {
        if (controller.signal.aborted || projectIdRef.current !== targetId) return;
        setAutoError((err as Error).message || '读取 Google Flow 全自动状态失败');
      })
      .finally(() => {
        if (!controller.signal.aborted && projectIdRef.current === targetId) {
          setLoadingStatus(false);
        }
      });
    return () => {
      controller.abort();
    };
  }, [project.id, project.longForm, managedUnavailable, statusReloadKey]);

  const isRunning = autoStatus?.state === 'running';

  // 运行中定时轮询（每 2.8 秒），进度增长或结束时自动刷新项目详情与 mediaVersion
  useEffect(() => {
    if (managedUnavailable || !isRunning || !latestStatusRef.current) return;
    const controller = new AbortController();
    const targetId = project.id;
    const initial = latestStatusRef.current;

    void pollFlowAutoStatus({
      read: (signal) => explainerApi.flowAutoStatus(targetId, signal),
      signal: controller.signal,
      initialStatus: initial,
      intervalMs: FLOW_AUTO_POLL_INTERVAL_MS,
      onStatus: (next, shouldRefresh) => {
        if (controller.signal.aborted || projectIdRef.current !== targetId) return;
        const prevState = latestStatusRef.current?.state;
        latestStatusRef.current = next;
        setAutoStatus(next);
        setAutoError('');
        const defaults = loadSavedFlowAutoDefaults(undefined, project.longForm);
        setAutoForm((curr) => mergeFlowAutoFormFromStatus(curr, next, userEditedRef.current, defaults));
        if (shouldRefresh) {
          void onRefreshProjectRef.current();
        }
        if (prevState === 'running' && next.state === 'completed') {
          toastRef.current('16:9 Flow 全自动成片已完成，可直接播放预览或下载。', 'ok');
        } else if (prevState === 'running' && next.state === 'failed') {
          toastRef.current(next.message || 'Google Flow 全自动制作中断，请查看状态说明。', 'fail');
        } else if (prevState === 'running' && next.state === 'paused') {
          toastRef.current(next.message || 'Google Flow 全自动制作已暂停，可随时断点恢复。', 'info');
        }
      },
      onError: (err) => {
        if (controller.signal.aborted || projectIdRef.current !== targetId) return;
        setAutoError(err.message || '轮询全自动状态失败，正在重试…');
      },
    });

    return () => {
      controller.abort();
    };
  }, [project.id, project.longForm, managedUnavailable, isRunning]);

  // 通知父组件在运行或启动/恢复过渡期锁定脚本修改与冲突操作
  const autoLocked = isRunning || autoActionBusy === 'start' || autoActionBusy === 'resume';
  useEffect(() => {
    onAutoRunningChange(autoLocked);
  }, [autoLocked, onAutoRunningChange]);

  useEffect(() => () => {
    onAutoRunningChange(false);
  }, [onAutoRunningChange]);

  const configValidation = useMemo(() => validateFlowAutoConfig(autoForm), [autoForm]);
  const scriptIssue = scriptDirty ? undefined : project.longFormIssue;
  const needsVoiceSelection =
    (summary.missingVoiceSegments > 0 || summary.outdatedVoiceSegments > 0) && !voiceReady;
  const controls = useMemo(
    () =>
      getFlowAutoControlState({
        status: autoStatus,
        scriptIssue,
        configValidation,
        needsVoiceSelection,
        managedUnavailable,
        otherBusy,
        actionBusy: autoActionBusy,
      }),
    [autoStatus, scriptIssue, configValidation, needsVoiceSelection, managedUnavailable, otherBusy, autoActionBusy],
  );
  const stateMeta = flowAutoStateMeta(autoStatus?.state);
  const progress = computeFlowAutoProgress(autoStatus);
  const configModifiedFromSaved = useMemo(
    () => isFlowAutoConfigModifiedFromStatus(autoForm, autoStatus),
    [autoForm, autoStatus],
  );

  function applyServerStatus(next: FlowAutoStatus, checkRefresh: boolean) {
    const shouldRefresh = checkRefresh && shouldRefreshProjectAfterFlowAutoPoll(latestStatusRef.current, next);
    latestStatusRef.current = next;
    setAutoStatus(next);
    const defaults = loadSavedFlowAutoDefaults(undefined, project.longForm);
    setAutoForm((curr) => mergeFlowAutoFormFromStatus(curr, next, userEditedRef.current, defaults));
    if (shouldRefresh || (next.state === 'completed' && !summaryRef.current.filmReady)) {
      void onRefreshProjectRef.current();
    }
  }

  async function handleOpenChrome() {
    if (!controls.canOpenBrowser) return;
    const targetId = project.id;
    setAutoActionBusy('open');
    setAutoError('');
    setOpenHint('');
    try {
      const status = await explainerApi.openFlowAuto(targetId);
      if (projectIdRef.current !== targetId) return;
      applyServerStatus(status, false);
      const hint =
        status.message?.trim()
        || '已打开专用 Chrome。请在其中登录 Google 账号、打开目标 Flow 项目并核对项目内参考图素材名。';
      setOpenHint(hint);
      toast(hint, 'ok');
    } catch (err) {
      if (projectIdRef.current !== targetId) return;
      const msg = (err as Error).message || '打开专用 Chrome 失败，请稍后重试';
      setAutoError(msg);
      toast(msg, 'fail');
    } finally {
      if (projectIdRef.current === targetId) setAutoActionBusy('');
    }
  }

  function handleSaveDefaults() {
    setFormTouched(true);
    if (!configValidation.valid || !configValidation.payload) {
      toast(configValidation.firstIssue || '请先填写有效的 Flow 网址、参考图素材名和最大生成次数', 'fail');
      return;
    }
    saveFlowAutoDefaults(configValidation.payload, undefined, project.longForm);
    toast(project.longForm ? '已在本机保存该 Flow 工程的本人首帧名称和生成次数上限' : '已保存常用 Flow 配置', 'ok');
  }

  async function handleStart() {
    setFormTouched(true);
    if (!controls.canStart || !configValidation.valid || !configValidation.payload) return;
    const targetId = project.id;
    const payload = configValidation.payload;
    setAutoActionBusy('start');
    setAutoError('');
    try {
      const guarded = await runWithFlowAutoDraftGuard({
        scriptDirty,
        saveDraft: beforeAutoStart,
        action: () => explainerApi.startFlowAuto(targetId, payload),
      });
      if (projectIdRef.current !== targetId) return;
      if (!guarded.ok) {
        setAutoError(guarded.message);
        toast(guarded.message, 'fail');
        return;
      }
      saveFlowAutoDefaults(payload, undefined, project.longForm);
      userEditedRef.current = {};
      applyServerStatus(guarded.result, true);
      toast('已启动 16:9 Flow 全自动制作，进度将自动轮询并在完成后刷新成片。', 'ok');
    } catch (err) {
      if (projectIdRef.current !== targetId) return;
      const msg = (err as Error).message || '启动 Google Flow 全自动制作失败';
      setAutoError(msg);
      toast(msg, 'fail');
    } finally {
      if (projectIdRef.current === targetId) setAutoActionBusy('');
    }
  }

  async function handleResume() {
    if (!controls.canResume) return;
    const targetId = project.id;
    setAutoActionBusy('resume');
    setAutoError('');
    try {
      const guarded = await runWithFlowAutoDraftGuard({
        scriptDirty,
        saveDraft: beforeAutoStart,
        action: () => explainerApi.resumeFlowAuto(targetId),
      });
      if (projectIdRef.current !== targetId) return;
      if (!guarded.ok) {
        setAutoError(guarded.message);
        toast(guarded.message, 'fail');
        return;
      }
      applyServerStatus(guarded.result, true);
      toast('已发起断点恢复（优先查找下载已提交镜头，不重复扣点）。', 'ok');
    } catch (err) {
      if (projectIdRef.current !== targetId) return;
      const msg = (err as Error).message || '恢复 Google Flow 全自动制作失败';
      setAutoError(msg);
      toast(msg, 'fail');
    } finally {
      if (projectIdRef.current === targetId) setAutoActionBusy('');
    }
  }

  async function handleStop() {
    if (!controls.canStop) return;
    const targetId = project.id;
    setAutoActionBusy('stop');
    setAutoError('');
    try {
      const status = await explainerApi.stopFlowAuto(targetId);
      if (projectIdRef.current !== targetId) return;
      applyServerStatus(status, true);
      toast('已停止 / 暂停全自动制作，可随时断点恢复。', 'info');
    } catch (err) {
      if (projectIdRef.current !== targetId) return;
      const msg = (err as Error).message || '停止全自动制作失败';
      setAutoError(msg);
      toast(msg, 'fail');
    } finally {
      if (projectIdRef.current === targetId) setAutoActionBusy('');
    }
  }

  const formDisabled = managedUnavailable || controls.isRunning || otherBusy || Boolean(autoActionBusy);
  const showStatusBox = Boolean(
    autoStatus && (autoStatus.state !== 'idle' || autoStatus.message?.trim() || autoStatus.completed > 0 || autoStatus.submitted > 0),
  );
  const maxShotsDisplay = autoStatus?.maxShots ?? (configValidation.payload?.maxShots ?? Number(autoForm.maxShots || 0));

  return (
    <div className="sub-panel explainer-flow-auto-panel stack tight" aria-label="Google Flow 全自动制作">
      <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <div className="row wrap" style={{ gap: 8 }}>
          <h3>全自动制作（Google Flow）</h3>
          <span className={`badge ${stateMeta.badgeClass}`}>{stateMeta.label}</span>
          {loadingStatus && <span className="small muted">同步状态中…</span>}
        </div>
        <div className="row wrap" style={{ gap: 8 }}>
          <button
            type="button"
            className="btn small"
            disabled={!controls.canOpenBrowser}
            title={managedUnavailable ? '仅限本机单用户模式' : controls.isRunning ? '全自动任务进行中，请先停止后再打开专用浏览器' : '打开专用 Chrome 完成 Google 登录并确认参考图素材名'}
            onClick={() => void handleOpenChrome()}
          >
            {autoActionBusy === 'open' ? '正在打开专用 Chrome…' : '打开专用 Chrome 登录'}
          </button>
          <button
            type="button"
            className="btn small ghost"
            disabled={formDisabled || !configValidation.valid}
            title="将这 3 项非敏感配置保存到本机浏览器，新建或打开其他 Flow 项目时自动预填"
            onClick={handleSaveDefaults}
          >
            保存为常用默认
          </button>
        </div>
      </div>

      {managedUnavailable && (
        <div className="explainer-flow-credit-alert small" role="note">
          Google Flow 全自动制作需要驱动本机专用 Chrome，仅限本机单用户模式使用。托管模式下请继续使用下方手工复制提示词与批量回填流程。
        </div>
      )}

      {!managedUnavailable && (
        <div className="explainer-flow-credit-alert small" role="note">
          <strong>首次设置</strong>{' '}
          {FLOW_AUTO_CREDIT_NOTICE}
          请在专用 Chrome 登录，确认目标项目已有同名参考图。工坊会将出镜提示词和台词发送给 Google Flow。
        </div>
      )}

      {openHint && (
        <div className="small muted" role="status">
          {openHint}
        </div>
      )}

      {showStatusBox && autoStatus && (
        <div className={`explainer-flow-auto-status stack tight ${autoStatus.state}`} role="status" aria-live="polite">
          <div className="row wrap" style={{ justifyContent: 'space-between', gap: 8 }}>
            <div className="row wrap" style={{ gap: 8 }}>
              <span className="chip">阶段：{formatFlowAutoStage(autoStatus.stage)}</span>
              <span className="small explainer-num">
                已完成 <strong>{autoStatus.completed} / {autoStatus.total}</strong> 镜
              </span>
              <span className="small muted explainer-num">
                已提交 {autoStatus.submitted}{maxShotsDisplay > 0 ? ` / ${maxShotsDisplay}` : ''} 次
              </span>
              {autoStatus.current && (
                <span className="small muted">
                  当前镜头：<code className="explainer-flow-filename">{autoStatus.current}</code>
                </span>
              )}
            </div>
            {autoStatus.state === 'completed' && summary.filmReady && filmUrl && (
              <div className="row wrap" style={{ gap: 6 }}>
                <button
                  type="button"
                  className="btn xs primary"
                  onClick={() =>
                    onPreview({
                      title: `${project.title} · Flow 数字人成片 (flow_studio.mp4)`,
                      url: filmUrl,
                      kind: 'video',
                    })
                  }
                >
                  播放最新成片
                </button>
                <a className="btn xs" href={explainerApi.mediaUrl(project.id, 'flow_studio.mp4', true)}>
                  下载 flow_studio.mp4
                </a>
              </div>
            )}
          </div>

          {(autoStatus.state === 'running' || autoStatus.total > 0 || autoStatus.state === 'completed') && (
            <div
              className="progress"
              title={autoStatus.total > 0 ? `${autoStatus.completed} / ${autoStatus.total}` : formatFlowAutoStage(autoStatus.stage)}
            >
              <div
                className={`progress-fill ${progress.indeterminate ? 'indeterminate' : ''}`}
                style={{ width: progress.indeterminate ? '35%' : `${progress.percent ?? 0}%` }}
              />
            </div>
          )}

          {autoStatus.message && <div className="small">{autoStatus.message}</div>}

          {(autoStatus.state === 'paused' || autoStatus.state === 'failed') && controls.canShowResume && (
            <div className="small muted">
              断点恢复说明：点击「继续恢复」会优先查找并下载已提交镜头，避免重复提交扣点。
            </div>
          )}
          {controls.isRunning && (
            <div className="small muted">
              任务进行中，下方脚本编辑、手工配音、手工回填与手工合成已自动锁定，每完成一镜将自动刷新预览。
            </div>
          )}
        </div>
      )}

      {autoError && (
        <div className="explainer-flow-auto-error small row wrap" role="alert" style={{ justifyContent: 'space-between' }}>
          <span>{autoError}</span>
          {!controls.isRunning && !managedUnavailable && (
            <button
              type="button"
              className="btn xs"
              onClick={() => setStatusReloadKey((k) => k + 1)}
            >
              重新读取状态
            </button>
          )}
        </div>
      )}

      <div className="form-row">
        <Field
          size="lg"
          label="Google Flow 项目网址"
          hint={`优先 ${FLOW_AUTO_URL_PLACEHOLDER}（兼容 labs.google）`}
        >
          <input
            type="url"
            placeholder={FLOW_AUTO_URL_PLACEHOLDER}
            value={autoForm.projectUrl}
            disabled={formDisabled}
            onChange={(e) => {
              userEditedRef.current.projectUrl = true;
              setFormTouched(true);
              if (project.longForm) userEditedRef.current.referenceName = true;
              setAutoForm((curr) => changeFlowProject(curr, e.target.value, project.longForm));
            }}
          />
        </Field>
        <Field
          size="md"
          label={project.longForm ? '本人首帧素材名' : '项目内参考图素材名'}
          hint={project.longForm ? '填写已确认的本人照片在 Flow 工程中的完整名称，作为每个出镜镜头的起始帧' : `项目内已上传的参考图名称（1–${FLOW_AUTO_REF_MAX_LEN} 字）`}
        >
          <input
            type="text"
            maxLength={FLOW_AUTO_REF_MAX_LEN}
            placeholder="例如：主讲人_科技工作室.png"
            value={autoForm.referenceName}
            disabled={formDisabled}
            onChange={(e) => {
              userEditedRef.current.referenceName = true;
              setFormTouched(true);
              setAutoForm((curr) => ({ ...curr, referenceName: e.target.value }));
            }}
          />
        </Field>
        <Field
          size="xs"
          label="最大生成次数"
          hint={configValidation.payload ? `最多消耗 ${configValidation.payload.maxShots * 10} 点` : `${FLOW_AUTO_MIN_SHOTS}–${FLOW_AUTO_MAX_SHOTS} 次`}
        >
          <input
            type="number"
            min={FLOW_AUTO_MIN_SHOTS}
            max={FLOW_AUTO_MAX_SHOTS}
            step={1}
            value={autoForm.maxShots}
            disabled={formDisabled}
            onChange={(e) => {
              userEditedRef.current.maxShots = true;
              setFormTouched(true);
              setAutoForm((curr) => ({ ...curr, maxShots: e.target.value }));
            }}
          />
        </Field>
      </div>

      <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
        <div className="row wrap" style={{ gap: 8 }}>
          {controls.isRunning ? (
            <button
              type="button"
              className="btn danger"
              disabled={!controls.canStop}
              onClick={() => void handleStop()}
            >
              {autoActionBusy === 'stop' ? '正在暂停…' : '停止 / 暂停'}
            </button>
          ) : (
            <>
              {controls.canShowResume && (
                <button
                  type="button"
                  className={`btn ${autoStatus?.state === 'paused' ? 'primary' : ''}`}
                  disabled={!controls.canResume}
                  title={controls.resumeDisabledReason || '断点恢复：优先查找下载已提交镜头，不重复扣点'}
                  onClick={() => void handleResume()}
                >
                  {autoActionBusy === 'resume' ? '正在保存并恢复…' : '继续恢复（不重复扣点）'}
                </button>
              )}
              <button
                type="button"
                className={`btn ${autoStatus?.state === 'paused' && controls.canShowResume ? '' : 'primary'}`}
                disabled={!controls.canStart}
                title={controls.startDisabledReason || '自动补齐缺配音、生成 Google Flow 镜头并合成 16:9 成片'}
                onClick={() => void handleStart()}
              >
                {autoActionBusy === 'start'
                  ? '正在保存并启动…'
                  : autoStatus?.state === 'paused' && controls.canShowResume
                    ? '按当前配置重新启动'
                    : autoStatus?.state === 'completed'
                      ? '重新全自动到成片'
                      : '一键自动到成片'}
              </button>
            </>
          )}
          {scriptDirty && !controls.isRunning && (
            <span className="badge warn">有未保存稿件修改 · 启动或恢复前将自动保存草稿</span>
          )}
        </div>
        {!controls.isRunning && !managedUnavailable && (
          <div className="small">
            {!controls.canStart && controls.startDisabledReason ? (
              <span className={formTouched || needsVoiceSelection ? 'explainer-flow-error-text' : 'muted'}>
                {controls.startDisabledReason}
              </span>
            ) : controls.canShowResume && configModifiedFromSaved ? (
              <span className="muted">
                当前配置与上次保存不同：「继续恢复」沿用上次配置，「按当前配置重新启动」将应用新配置。
              </span>
            ) : (
              <span className="muted">自动补齐缺配音 → 逐镜生成并回填对时 → 自动合成 flow_studio.mp4</span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function FlowShotRow({
  projectId,
  segSummary,
  entry,
  mediaVersion,
  busy,
  disabled,
  disabledReason,
  onCopy,
  onUploadShot,
  onDeleteShot,
  onPreview,
}: {
  projectId: string;
  nativeVoice?: boolean;
  segSummary: FlowStudioSegmentSummary;
  entry: FlowStudioShotEntry;
  mediaVersion: number;
  busy: string;
  disabled: boolean;
  disabledReason?: string;
  onCopy: (text: string, label: string) => void;
  onUploadShot: (segId: string, shotId: string, file: File) => Promise<{ ok: boolean; shot?: FlowShotClip; error?: string }>;
  onDeleteShot: (segId: string, shotId: string) => Promise<void>;
  onPreview: (media: { title: string; url: string; kind: 'video' }) => void;
}) {
  const { shot, clip, status } = entry;
  const uploadDisabled = disabled || segSummary.voiceStatus !== 'ready';
  const uploadReason = shotActionDisabledReason(segSummary.voiceStatus, segSummary.voiceIssue, disabled, disabledReason);
  const clipUrl = clip ? `${explainerApi.mediaUrl(projectId, clip.asset)}?v=${mediaVersion}` : '';
  const uploadingThis = busy === `flow-shot:${shot.segId}:${shot.shotId}`;
  const alignmentText = formatAlignmentSummary(clip?.alignment);

  return (
    <div className={`explainer-flow-shot-row ${status}`}>
      <div className="explainer-flow-shot-main stack tight">
        <div className="row wrap" style={{ gap: 8 }}>
          <span className="chip explainer-num">{shot.shotId}</span>
          <code className="explainer-flow-filename">{shot.fileName}</code>
          <button
            type="button"
            className="btn xs ghost"
            onClick={() => onCopy(shot.fileName, '镜头文件名')}
          >
            复制文件名
          </button>
          <FlowShotBadge status={status} />
          <span className="small muted explainer-num">
            第 {shot.beatStart + 1}
            {shot.beatEnd > shot.beatStart ? `–${shot.beatEnd + 1}` : ''} 句 · 约 {shot.durationSec.toFixed(1)}s
            （{shot.hasRealTiming ? '实测' : '估算'}）
            {shot.hasRealTiming && shot.durationSec > FLOW_SHOT_MAX_SEC && (status === 'missing' || status === 'outdated') &&
              <span className="badge warn">单句较长，未加入批量提示词。请拆句重配或改为全屏演示。</span>}
          </span>
        </div>

        <div className="explainer-flow-shot-line">{shot.line}</div>

        {alignmentText && (
          <div className="small muted explainer-num">
            对时：{alignmentText}
            {clip?.alignment?.message ? ` · ${clip.alignment.message}` : ''}
          </div>
        )}
        {status === 'outdated' && (
          <div className="small explainer-flow-warn-text">
            台词或配音已变化，旧镜头已失效，请重新生成并导入 {shot.fileName}。
          </div>
        )}
        {status === 'exempt' && !clip && (
          <div className="small muted">本段已设为演示全屏且有演示素材，无需导入人物镜头。</div>
        )}

        <details className="explainer-flow-prompt-details small">
          <summary>查看手势与表演提示词</summary>
          <textarea readOnly rows={4} aria-label={`${shot.fileName} 提示词`} value={shot.prompt} />
        </details>
      </div>

      <div className="explainer-flow-shot-actions row wrap">
        <button
          type="button"
          className="btn xs"
          onClick={() => onCopy(shot.prompt, `${shot.fileName} 提示词`)}
        >
          复制提示词
        </button>
        <FilePickerButton
          accept="video/mp4,video/quicktime,video/webm"
          className={`btn xs ${clip ? '' : 'primary'}`}
          disabled={uploadDisabled}
          disabledReason={uploadReason}
          onFile={(file) => void onUploadShot(shot.segId, shot.shotId, file)}
        >
          {uploadingThis ? '对时中…' : clip ? '更换视频' : '导入视频'}
        </FilePickerButton>
        {clip && clipUrl && (
          <>
            <button
              type="button"
              className="btn xs"
              onClick={() =>
                onPreview({
                  title: `${shot.fileName} · Flow 短镜头预览`,
                  url: clipUrl,
                  kind: 'video',
                })
              }
            >
              预览
            </button>
            <button
              type="button"
              className="btn xs danger ghost"
              disabled={disabled}
              title={disabled ? disabledReason : undefined}
              onClick={() => void onDeleteShot(shot.segId, shot.shotId)}
            >
              删除
            </button>
          </>
        )}
      </div>
    </div>
  );
}

/** 每段卡片内的 Flow 镜头快速更换区（flowStudio 开启时替代原 FlowSection） */
export function SegmentFlowShots({
  projectId,
  nativeVoice,
  segSummary,
  mediaVersion,
  busy,
  disabled,
  disabledReason,
  onCopy,
  onUploadShot,
  onDeleteShot,
  onPreview,
}: {
  projectId: string;
  nativeVoice?: boolean;
  segSummary: FlowStudioSegmentSummary;
  mediaVersion: number;
  busy: string;
  disabled: boolean;
  disabledReason?: string;
  onCopy: (text: string, label: string) => void;
  onUploadShot: (segId: string, shotId: string, file: File) => Promise<{ ok: boolean; shot?: FlowShotClip; error?: string }>;
  onDeleteShot: (segId: string, shotId: string) => Promise<void>;
  onPreview: (media: { title: string; url: string; kind: 'video' }) => void;
}) {
  const readyCount = segSummary.shots.filter(
    (item) => item.status === 'aligned' || item.status === 'warning' || item.status === 'exempt',
  ).length;
  const uploadDisabled = disabled || segSummary.voiceStatus !== 'ready';
  const uploadReason = shotActionDisabledReason(segSummary.voiceStatus, segSummary.voiceIssue, disabled, disabledReason);

  return (
    <details className="explainer-guidance small" open={segSummary.shots.some((s) => s.status === 'outdated')}>
      <summary>
        Flow 数字人短镜头 · {readyCount}/{segSummary.shots.length} 镜就绪
        {segSummary.demoExempt ? '（演示全屏豁免）' : ''}
      </summary>
      <div className="stack tight">
        <span className="muted">
          {nativeVoice
            ? segSummary.demoExempt ? '演示全屏使用本地克隆配音。' : '成片保留 Flow 原声。请核对新镜头里的台词和口型，合成配音仅用于对时。'
            : '本段沿用已保存的音轨。更换 Flow 视频会调整出镜节奏，保留原配音。'}
        </span>
        <div className="row wrap">
          <button
            type="button"
            className="btn xs"
            disabled={!segSummary.shots.length}
            onClick={() =>
              onCopy(
                formatFlowBatchPrompts(segSummary.shots.map((s) => s.shot)),
                `「${segSummary.segLabel}」全部镜头提示词`,
              )
            }
          >
            复制本段提示词
          </button>
          <a className="btn xs ghost" href={FLOW_STUDIO_URL} target="_blank" rel="noreferrer">
            打开 Google Flow ↗
          </a>
        </div>
        {segSummary.shots.map(({ shot, clip, status }) => {
          const clipUrl = clip ? `${explainerApi.mediaUrl(projectId, clip.asset)}?v=${mediaVersion}` : '';
          const uploadingThis = busy === `flow-shot:${shot.segId}:${shot.shotId}`;
          return (
            <div key={shot.shotId} className="explainer-flow-mini-row">
              <div className="stack tight grow" style={{ minWidth: 0 }}>
                <div className="row wrap" style={{ gap: 6 }}>
                  <code className="explainer-flow-filename">{shot.fileName}</code>
                  <FlowShotBadge status={status} />
                  <span className="muted explainer-num">{shot.durationSec.toFixed(1)}s</span>
                </div>
                <span className="muted explainer-flow-truncate" title={shot.line}>{shot.line}</span>
                {clip?.alignment && (
                  <span className="muted explainer-num">
                    比例 {clip.alignment.ratio.toFixed(2)}× · 匹配 {clip.alignment.matchedCues}/{clip.alignment.totalCues} 句
                    {clip.alignment.message ? ` · ${clip.alignment.message}` : ''}
                  </span>
                )}
              </div>
              <div className="row wrap" style={{ gap: 6 }}>
                <button
                  type="button"
                  className="btn xs ghost"
                  onClick={() => onCopy(shot.fileName, '镜头文件名')}
                >
                  文件名
                </button>
                <button
                  type="button"
                  className="btn xs"
                  onClick={() => onCopy(shot.prompt, `${shot.fileName} 提示词`)}
                >
                  提示词
                </button>
                <FilePickerButton
                  accept="video/mp4,video/quicktime,video/webm"
                  className={`btn xs ${clip ? '' : 'primary'}`}
                  disabled={uploadDisabled}
                  disabledReason={uploadReason}
                  onFile={(file) => void onUploadShot(shot.segId, shot.shotId, file)}
                >
                  {uploadingThis ? '对时中…' : clip ? '更换' : '导入'}
                </FilePickerButton>
                {clip && clipUrl && (
                  <>
                    <button
                      type="button"
                      className="btn xs"
                      onClick={() =>
                        onPreview({
                          title: `${shot.fileName} · Flow 短镜头预览`,
                          url: clipUrl,
                          kind: 'video',
                        })
                      }
                    >
                      预览
                    </button>
                    <button
                      type="button"
                      className="btn xs danger ghost"
                      disabled={disabled}
                      onClick={() => void onDeleteShot(shot.segId, shot.shotId)}
                    >
                      删除
                    </button>
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </details>
  );
}
