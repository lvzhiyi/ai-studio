import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { Modal } from 'antd';
import { api } from '../api';
import { planAvatarBatch } from '../avatar-batch';
import { FilePickerButton } from '../components/FilePickerButton';
import { THEME_ACCENTS } from '../explainer-cover';
import { avatarTiming, isKeyPresenterVisual, prepareExplainerVoice, produceExplainer, voiceSpeed, type Delivery } from '../explainer-production';
import { flowLayoutHint, flowShotFileIssue, summarizeFlowStudio, type FlowStudioPlannedShot } from '../explainer-flow';
import {
  FLOW_AUTO_CREDIT_NOTICE,
  FLOW_AUTO_MAX_SHOTS,
  FLOW_AUTO_MIN_SHOTS,
  FLOW_AUTO_REF_MAX_LEN,
  FLOW_AUTO_URL_PLACEHOLDER,
  changeFlowProject,
  createDefaultFlowAutoForm,
  planFlowCreate,
  runFlowPostCreate,
  saveFlowAutoDefaults,
  validateFlowAutoConfig,
  type FlowAutoConfigForm,
  type FlowCreateTarget,
} from '../explainer-flow-auto';
import { BeatSheet, FlowLayoutField, FlowSection, PresentationField } from './ExplainerGuidance';
import { FlowVoiceSettings, useFlowVoice } from './ExplainerFlowVoice';
import { cloneVoiceIssue, flowMixLocked, flowVoiceMatches } from '../explainer-flow-voice';
import { ExplainerFlowStudio, SegmentFlowShots } from './ExplainerFlowStudio';
import { ExplainerDelivery, SubtitleEditor } from './ExplainerDelivery';
import { ExplainerOpening } from './ExplainerOpening';
import { filmDuration } from '../explainer-subtitles';
import { LiveRecordingRoom, ProductionModePicker } from './LiveRecordingRoom';
import { liveDraftIssue, liveProgress, pickRecorderMime } from '../explainer-live';
import { publishApi } from '../publish-api';
import { useConfirmAction } from '../components/WorkspaceTheme';
import { Empty, ErrorBox, Field, Loading } from '../components/ui';
import {
  explainerApi,
  type ChatCutSendResult,
  type ChatCutStatus,
  type ExplainerAspectRatio,
  type ExplainerAvatarModel,
  type ExplainerAvatarModelInfo,
  type ExplainerAvatarScope,
  type ExplainerAvatarStatus,
  type ExplainerCalloutBox,
  type ExplainerCardKind,
  type ExplainerDuration,
  type ExplainerFormatPreset,
  type ExplainerGraphLayout,
  type ExplainerGraphNode,
  type ExplainerMode,
  type ExplainerPackSummary,
  type ExplainerProject,
  type ExplainerSegment,
  type ExplainerThemeAccent,
  type ExplainerVisualType,
  type FlowLayout,
  type FlowShotClip,
  type GenerateAvatarItemResult,
  type LocalAvatarOptions,
  type PresentationStyle,
  type ProductionMode,
  type SynthesizeVoiceItemResult,
  type VoiceCheck,
} from '../explainer-api';
import { go, href, useAsync, useJobs, useToast } from '../hooks';
import { readIntelDraft } from '../intelligence-handoff';
import { modelApi, type ModelSettingsView } from '../model-api';
import { MANAGED } from '../session';
import './explainer.css';

const VISUAL_PRIMITIVES: Array<{ value: ExplainerVisualType; label: string }> = [
  { value: 'talking_full', label: '真人全屏口播 (talking_full)' },
  { value: 'split_agenda', label: '分屏目录大纲 (split_agenda)' },
  { value: 'knowledge_graph', label: '知识图谱 / 卡片阵列 (knowledge_graph)' },
  { value: 'chapter_bumper', label: '章节过渡黑卡 (chapter_bumper)' },
  { value: 'screen_walkthrough', label: '高光框实操录屏 (screen_walkthrough)' },
  { value: 'concept_visual', label: '概念图 / 截图特写 (concept_visual)' },
];

const LEGACY_VISUAL_TYPES: Array<{ value: ExplainerVisualType; label: string }> = [
  { value: 'talking_head', label: '真人出镜（兼容旧版）' },
  { value: 'screen_demo', label: '演示画面（兼容旧版）' },
  { value: 'info_card', label: '自动信息卡（兼容旧版）' },
];

const GRAPH_LAYOUT_LABELS: Record<ExplainerGraphLayout, string> = {
  compare: '左右对比 (compare)',
  tree: '层级树状 (tree)',
  flow: '步骤流程 (flow)',
  unlock_cards: '解锁卡片阵列 (unlock_cards)',
};

const CALLOUT_PRESETS: Array<{ id: string; label: string; box?: Omit<ExplainerCalloutBox, 'label'> }> = [
  { id: 'none', label: '无高光框' },
  { id: 'center', label: '居中主视窗', box: { x: 0.12, y: 0.18, w: 0.76, h: 0.58 } },
  { id: 'top_left', label: '左上操作区', box: { x: 0.06, y: 0.12, w: 0.45, h: 0.42 } },
  { id: 'right_panel', label: '右侧面板区', box: { x: 0.52, y: 0.14, w: 0.42, h: 0.68 } },
  { id: 'bottom_bar', label: '底部命令行/轨区', box: { x: 0.08, y: 0.58, w: 0.84, h: 0.32 } },
];

const CARD_KIND_LABELS: Record<ExplainerCardKind, string> = {
  metric: '数据飙升卡',
  bullets: '三要点总结卡',
  compare: '新旧对比卡',
  pitfalls: '避坑清单卡',
};

const BUILTIN_VOICE_OPTIONS = ['Vivian', 'Serena', 'Dylan', 'Eric', 'Ryan', 'Aiden'];
const AVATAR_BASE_MAX_SECONDS = 60;
const AVATAR_BASE_MAX_MB = 128;
const DEFAULT_LOCAL_AVATAR: LocalAvatarOptions = { enhance: true, shortenPauses: true, tempo: 1 };
// 旧视频没有记录生成设置，沿用当时的经典口型和原声。
const CLASSIC_LOCAL_AVATAR: LocalAvatarOptions = { enhance: false, shortenPauses: false, tempo: 1 };
const LOCAL_AVATAR_TEMPOS = [0.9, 0.95, 1, 1.05, 1.1, 1.15, 1.2, 1.25];

const AVATAR_MODEL_SHORT_LABELS: Record<ExplainerAvatarModel, string> = {
  local_musetalk: '本地 MuseTalk',
  local_latentsync: '本地 LatentSync 1.6',
  colab_latentsync: 'Colab · LatentSync 1.6',
  kling_avatar_v2_std: 'Kling v2',
  kling_avatar_v2_pro: 'Kling v2 Pro',
  omnihuman_v1_5: 'OmniHuman 1.5',
};

const LOCAL_LATENTSYNC_MODEL: ExplainerAvatarModelInfo = {
  id: 'local_latentsync',
  provider: 'local',
  label: '本地 LatentSync 1.6 MLX',
  endpoint: 'local/mlpupil/latentsync-1.6-mlx',
  pricePerSecUsd: 0,
  maxDurationSec: 60,
  description: '在 Apple Silicon 上本地运行，需动态底片，单段原始配音最长 60 秒。',
};

const AVATAR_FALLBACK_MODELS: ExplainerAvatarStatus['models'] = [
  {
    id: 'local_musetalk',
    provider: 'local',
    label: '本地 MuseTalk 1.5 MLX（免费 · 离线真对口型）',
    endpoint: 'local/mlx-community/MuseTalk-1.5-fp16',
    pricePerSecUsd: 0,
    maxDurationSec: 600,
    description: `在 Apple Silicon 上本地离线运行，支持静态人像照或最长 ${AVATAR_BASE_MAX_SECONDS} 秒的动态底片。`,
  },
  LOCAL_LATENTSYNC_MODEL,
  {
    id: 'colab_latentsync',
    provider: 'colab',
    label: 'LatentSync 1.6（Google Colab）',
    endpoint: 'ByteDance/LatentSync-1.6',
    pricePerSecUsd: 0,
    maxDurationSec: 60,
    description: '使用本人 Colab 的 GPU 对齐动态底片和配音，单段最长 60 秒。运行时消耗计算单元。',
  },
  {
    id: 'kling_avatar_v2_std',
    provider: 'cloud',
    label: '云端备选 · Kling AI Avatar v2（标准版 · 性价比）',
    endpoint: 'fal-ai/kling-video/ai-avatar/v2/standard',
    pricePerSecUsd: 0.056,
    maxDurationSec: 300,
    description: '单段最长支持 5 分钟，口型自然且性价比高，适合全身/复杂肢体出镜。',
  },
  {
    id: 'kling_avatar_v2_pro',
    provider: 'cloud',
    label: '云端备选 · Kling AI Avatar v2 Pro（高精度表情）',
    endpoint: 'fal-ai/kling-video/ai-avatar/v2/pro',
    pricePerSecUsd: 0.115,
    maxDurationSec: 300,
    description: '面部微表情与唇齿细节更细腻，单段最长支持 5 分钟。',
  },
  {
    id: 'omnihuman_v1_5',
    provider: 'cloud',
    label: '云端备选 · ByteDance OmniHuman v1.5（全身/肢体动作）',
    endpoint: 'fal-ai/bytedance/omnihuman/v1.5',
    pricePerSecUsd: 0.16,
    maxDurationSec: 60,
    description: '字节数字人模型，带自然身体姿态与手势（1080p 限 30s，720p 限 60s）。',
  },
];

function isColabReady(colab: ExplainerAvatarStatus['colab']): boolean {
  return Boolean(colab?.available && (!colab.phase || colab.phase === 'ready'));
}

function localLatentSyncIssue(status: ExplainerAvatarStatus | null, checking: boolean) {
  if (checking) return '正在检查本地 LatentSync…';
  if (!status) return '暂时无法获取本地引擎状态，请检查服务连接。';
  const runtime = status.local?.latentsync;
  if (!runtime || !status.models?.some((model) => model.id === 'local_latentsync')) {
    return '当前服务未提供本地 LatentSync 状态，请更新并重启服务端和执行引擎。';
  }
  if (runtime.available !== true) return runtime.reason || '本地 LatentSync 尚未就绪，请检查运行环境。';
  if (runtime.cached !== true) return runtime.reason || '本机缺少 LatentSync 权重，请先准备模型。生成时不会自动下载。';
  return '';
}

function isSegmentVoiceSpeedStale(
  seg: ExplainerSegment,
  voiceProfile: { speedRatio?: number } | undefined,
  guided: boolean,
): boolean {
  if (!voiceProfile || seg.voiceProvider !== 'volcengine' || !seg.recordingAsset) return false;
  const target = voiceSpeed(voiceProfile.speedRatio, guided);
  const actual = typeof seg.voiceSpeedRatio === 'number' ? seg.voiceSpeedRatio : 1;
  return Math.abs(actual - target) > 0.001;
}

function sameLocalAvatarOptions(a: LocalAvatarOptions, b: LocalAvatarOptions, latentSync: boolean) {
  return (latentSync || a.enhance === b.enhance) && a.shortenPauses === b.shortenPauses && a.tempo === b.tempo;
}

function describeLocalAvatar({ enhance, shortenPauses, tempo }: LocalAvatarOptions, latentSync: boolean) {
  const mode = latentSync ? '512 px 口型' : enhance ? '增强 25 fps' : '经典 30 fps';
  return `${mode} · ${shortenPauses ? '缩短停顿' : '保留停顿'} · 后期 ${tempo}×`;
}

function sourceAudioSeconds(seg: ExplainerSegment) {
  return seg.sourceAudioDurationSec ?? seg.recordingDurationSec ?? 0;
}

function estimateSourceSeconds(segments: ExplainerSegment[]) {
  return segments.reduce((sum, seg) => sum + (sourceAudioSeconds(seg) || 5), 0);
}

type VoiceDecision = 'resynthesize' | 'keep' | 'cancel';
interface VoiceReview {
  check: VoiceCheck;
  segments: ExplainerSegment[];
  engineNotice: string;
  refreshSummary: string;
  keepSummary: string;
  refreshVideoCount: number;
  choose: (decision: VoiceDecision) => void;
}

function VoiceReviewModal({ check, segments, engineNotice, refreshSummary, keepSummary, refreshVideoCount, choose }: VoiceReview) {
  const count = check.mismatches.length;
  const cloud = check.provider === 'volcengine';
  const canKeep = !segments.some(seg => seg.recordingOutdated);
  const rows = segments.flatMap((seg, index) => {
    const issue = check.mismatches.find(item => item.segId === seg.id);
    return issue ? [{ seg, number: index + 1, reason: issue.reason }] : [];
  });
  return (
    <Modal open centered footer={null} width="min(94vw, 580px)" onCancel={() => choose('cancel')}
      title={`有 ${count} 段配音与当前设置不一致`}>
      <div className="stack" style={{ marginTop: 14 }}>
        <div>
          当前声音模型为 <strong>{cloud ? '火山引擎' : '本地'} · {check.model}</strong>，基准语速为 <strong>{check.speedRatio}×</strong>。
        </div>
        <div style={{ maxHeight: '32vh', overflowY: 'auto' }}>
          {rows.map(({ seg, number, reason }) => (
            <div key={seg.id} className="row wrap" style={{ justifyContent: 'space-between', padding: '8px 0', borderTop: '1px solid var(--border)' }}>
              <strong>{segments.length > 1 && `第 ${number} 段 · `}{seg.label}</strong>
              <span className="muted small">{reason}</span>
            </div>
          ))}
        </div>
        <div className="stack tight small">
          <div><strong>重配后生成</strong> · {refreshSummary}</div>
          <div>只重配上面列出的音频{rows.some(({ seg }) => seg.recordingHasVideo) && '，并移除对应的旧出镜视频'}。{cloud && '这些段落的台词会发送到火山引擎，可能消耗配音额度。'}</div>
          {canKeep ? <div><strong>沿用原配音</strong> · {keepSummary}</div>
            : <div>台词或节奏已更改，需要重配后再生成分身。</div>}
          <div className="muted">{engineNotice}</div>
        </div>
        <div className="row wrap" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn ghost" onClick={() => choose('cancel')}>取消</button>
          {canKeep && <button type="button" className="btn" onClick={() => choose('keep')}>沿用原配音生成 {segments.length} 段</button>}
          <button type="button" className="btn primary" onClick={() => choose('resynthesize')}>
            {refreshVideoCount === count ? `只重配并生成这 ${count} 段` : `重配 ${count} 段并生成 ${refreshVideoCount} 段`}
          </button>
        </div>
      </div>
    </Modal>
  );
}

function LocalAvatarControls({
  latentSync,
  guided,
  options,
  onChange,
  disabled,
}: {
  latentSync: boolean;
  guided: boolean;
  options: LocalAvatarOptions;
  onChange: (options: LocalAvatarOptions) => void;
  disabled: boolean;
}) {
  return (
    <fieldset className="explainer-local-avatar stack tight" disabled={disabled} aria-label="本地口型与配音节奏">
      <div className="row wrap">
        {!latentSync && (
          <label className="check-opt small">
            <input
              type="checkbox"
              checked={options.enhance}
              onChange={(e) => onChange({ ...options, enhance: e.target.checked })}
            />
            增强口型
          </label>
        )}
        <label className="check-opt small">
          <input
            type="checkbox"
            disabled={guided}
            checked={options.shortenPauses}
            onChange={(e) => onChange({ ...options, shortenPauses: e.target.checked })}
          />
          缩短停顿
        </label>
        <label className="row small">
          配音后期变速
          <select
            className="ctrl-compact explainer-num"
            disabled={guided}
            value={options.tempo}
            onChange={(e) => onChange({ ...options, tempo: Number(e.target.value) })}
          >
            {!LOCAL_AVATAR_TEMPOS.includes(options.tempo) && (
              <option value={options.tempo}>{options.tempo}×</option>
            )}
            {LOCAL_AVATAR_TEMPOS.map((tempo) => (
              <option key={tempo} value={tempo}>{tempo}×{tempo === 1 ? ' 原速' : ''}</option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="btn small ghost"
          disabled={sameLocalAvatarOptions(options, CLASSIC_LOCAL_AVATAR, latentSync)}
          onClick={() => onChange(latentSync ? { ...CLASSIC_LOCAL_AVATAR, enhance: options.enhance } : CLASSIC_LOCAL_AVATAR)}
        >
          {latentSync ? '恢复原声' : '恢复经典口型与原声'}
        </button>
      </div>
      <div className="field-help">
        {latentSync
          ? <p>本机以 512 × 512 像素处理人脸，仅支持动态底片。首次渲染较慢，建议先试一段短配音。</p>
          : <p>增强口型适合自然闭口的安静底片，优化停顿时的闭口和嘴周融合。开启保留原生 25 fps，关闭使用经典 30 fps。</p>}
        <p>{guided ? '边操作边讲解保留原速与句间停顿，字幕和演示画面按配音时间安排。'
          : '每次从原始 WAV 处理一次，保留音调和原文件。后期倍速独立于火山合成语速，会叠加在已有配音上。'}</p>
      </div>
    </fieldset>
  );
}

function AvatarCameraModal({
  uploading,
  videoOnly,
  onCapturePhoto,
  onCaptureVideo,
  onClose,
}: {
  uploading: boolean;
  videoOnly: boolean;
  onCapturePhoto: (blob: Blob) => Promise<void>;
  onCaptureVideo: (blob: Blob, saveDefault: boolean) => Promise<void>;
  onClose: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const countdownTimerRef = useRef<number | null>(null);
  const elapsedTimerRef = useRef<number | null>(null);

  const [selectedMode, setCamMode] = useState<'video' | 'photo'>('video');
  const camMode = videoOnly ? 'video' : selectedMode;
  const [phase, setPhase] = useState<'ready' | 'countdown' | 'recording' | 'review'>('ready');
  const [countdown, setCountdown] = useState(3);
  const [elapsed, setElapsed] = useState(0);
  const [saveDefault, setSaveDefault] = useState(true);
  const [recordedBlob, setRecordedBlob] = useState<Blob | null>(null);
  const [previewUrl, setPreviewUrl] = useState('');
  const [camError, setCamError] = useState('');
  const [ready, setReady] = useState(false);

  const clearTimers = useCallback(() => {
    if (countdownTimerRef.current !== null) {
      window.clearInterval(countdownTimerRef.current);
      countdownTimerRef.current = null;
    }
    if (elapsedTimerRef.current !== null) {
      window.clearInterval(elapsedTimerRef.current);
      elapsedTimerRef.current = null;
    }
  }, []);

  const stopAll = useCallback(() => {
    clearTimers();
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      try {
        recorderRef.current.stop();
      } catch {
        // ignore
      }
    }
    recorderRef.current = null;
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, [clearTimers]);

  const startCamera = useCallback(async () => {
    stopAll();
    setCamError('');
    setRecordedBlob(null);
    setElapsed(0);
    setPhase('ready');
    setPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return '';
    });
    if (!navigator.mediaDevices?.getUserMedia) {
      setCamError('当前浏览器不支持摄像头访问，请改用文件上传。');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } },
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        void videoRef.current.play().catch(() => {});
      }
      setReady(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '无法打开摄像头';
      setCamError(`摄像头不可用（${msg}），可检查权限或改用文件上传。`);
      setReady(false);
    }
  }, [stopAll]);

  useEffect(() => {
    void startCamera();
    return () => {
      stopAll();
    };
  }, [startCamera, stopAll]);

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  function stopVideoRecording() {
    const rec = recorderRef.current;
    if (rec && rec.state === 'recording') {
      try {
        rec.requestData();
      } catch {
        // ignore
      }
      rec.stop();
    }
  }

  function startVideoRecordingNow() {
    const stream = streamRef.current;
    if (!stream || typeof MediaRecorder === 'undefined') {
      setCamError('当前浏览器不支持网页录像，请改用本地上传 MP4/MOV 视频。');
      setPhase('ready');
      return;
    }
    chunksRef.current = [];
    const mimeType = [
      'video/mp4;codecs=avc1.42E01E',
      'video/mp4',
      'video/webm;codecs=vp8',
      'video/webm',
    ].find((m) => MediaRecorder.isTypeSupported(m));
    const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    recorderRef.current = recorder;

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) chunksRef.current.push(ev.data);
    };
    recorder.onstop = () => {
      clearTimers();
      const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'video/webm' });
      recorderRef.current = null;
      if (!blob.size) {
        setCamError('未录制到有效画面，请重试');
        setPhase('ready');
        return;
      }
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
      if (videoRef.current) {
        videoRef.current.srcObject = null;
      }
      setRecordedBlob(blob);
      const url = URL.createObjectURL(blob);
      setPreviewUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return url;
      });
      setPhase('review');
    };

    recorder.start(250);
    setElapsed(0);
    setPhase('recording');
    const startedAt = Date.now();
    elapsedTimerRef.current = window.setInterval(() => {
      const sec = Math.floor((Date.now() - startedAt) / 1000);
      setElapsed(Math.min(sec, AVATAR_BASE_MAX_SECONDS));
      if (sec >= AVATAR_BASE_MAX_SECONDS) {
        stopVideoRecording();
      }
    }, 250);
  }

  function triggerVideoCountdown() {
    setCountdown(3);
    setPhase('countdown');
    let left = 3;
    countdownTimerRef.current = window.setInterval(() => {
      left -= 1;
      if (left <= 0) {
        clearTimers();
        startVideoRecordingNow();
      } else {
        setCountdown(left);
      }
    }, 1000);
  }

  function snapPhoto() {
    const videoEl = videoRef.current;
    if (!videoEl || !videoEl.videoWidth || !videoEl.videoHeight) {
      setCamError('画面尚未就绪，请稍候再试');
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = videoEl.videoWidth;
    canvas.height = videoEl.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
    canvas.toBlob((blob) => {
      if (blob) void onCapturePhoto(blob);
    }, 'image/png');
  }

  return (
    <div className="explainer-avatar-cam card stack tight">
      <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <div className="row wrap" style={{ gap: 8 }}>
          <strong>{camMode === 'video' ? `录制真人底片（最长 ${AVATAR_BASE_MAX_SECONDS} 秒，可提前停止）` : '拍摄 16:9 数字分身人像照'}</strong>
          {!videoOnly && <div className="seg">
            <button
              type="button"
              className={camMode === 'video' ? 'on' : ''}
              disabled={phase === 'recording' || phase === 'countdown' || uploading}
              onClick={() => {
                setCamMode('video');
                if (phase === 'review') void startCamera();
              }}
            >
              录底片视频（推荐）
            </button>
            <button
              type="button"
              className={camMode === 'photo' ? 'on' : ''}
              disabled={phase === 'recording' || phase === 'countdown' || uploading}
              onClick={() => {
                setCamMode('photo');
                if (phase === 'review') void startCamera();
              }}
            >
              拍一张人像照
            </button>
          </div>}
        </div>
        <button type="button" className="btn small ghost" disabled={uploading} onClick={onClose}>
          关闭
        </button>
      </div>
      <span className="muted small">
        {camMode === 'video'
          ? '正对镜头，保持半身入镜，脸占画面约 1/3，下巴下方留出空间。自然闭口，偶尔眨眼或轻点头，无需说话。'
          : '正对镜头半身坐姿（脸占画面约 1/3）、面部光线均匀、头顶与下巴留出空间，口型和头部比例最好。'}
      </span>
      {camError ? (
        <div className="small" style={{ color: 'var(--critical)' }}>
          {camError}
        </div>
      ) : camMode === 'video' && phase === 'review' && previewUrl ? (
        <video
          key={previewUrl}
          src={previewUrl}
          controls
          loop
          muted
          playsInline
          autoPlay
          style={{ width: '100%', maxHeight: 320, borderRadius: 8, background: '#000' }}
        />
      ) : (
        <div style={{ position: 'relative' }}>
          <video
            ref={videoRef}
            muted
            playsInline
            autoPlay
            style={{ width: '100%', maxHeight: 320, borderRadius: 8, background: '#000', transform: 'scaleX(-1)' }}
          />
          {phase === 'countdown' && <div className="explainer-countdown">{countdown}</div>}
          {phase === 'recording' && (
            <div className="explainer-rec-badge">
              <span className="pulse" />
              <span>底片录制中 {String(elapsed).padStart(2, '0')}s / {AVATAR_BASE_MAX_SECONDS}s</span>
            </div>
          )}
        </div>
      )}

      {camMode === 'video' && (
        <label className="check-opt small">
          <input
            type="checkbox"
            checked={saveDefault}
            disabled={uploading}
            onChange={(e) => setSaveDefault(e.target.checked)}
          />
          同时存为我的全局默认分身底片（以后新建口播直接一键套用）
        </label>
      )}

      <div className="row wrap" style={{ justifyContent: 'flex-end' }}>
        {camMode === 'photo' ? (
          <button type="button" className="btn primary" disabled={!ready || uploading} onClick={snapPhoto}>
            {uploading ? '保存中…' : '📷 拍照并设为分身形象'}
          </button>
        ) : phase === 'review' && recordedBlob ? (
          <>
            <button type="button" className="btn" disabled={uploading} onClick={() => void startCamera()}>
              重录底片
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={uploading}
              onClick={() => void onCaptureVideo(recordedBlob, saveDefault)}
            >
              {uploading ? '验证人脸并转码保存中…' : '保存并设为分身底片'}
            </button>
          </>
        ) : phase === 'recording' ? (
          <button type="button" className="btn danger" onClick={stopVideoRecording}>
            停止录制（{elapsed}s）
          </button>
        ) : phase === 'countdown' ? (
          <button
            type="button"
            className="btn"
            onClick={() => {
              clearTimers();
              setPhase('ready');
            }}
          >
            取消倒计时
          </button>
        ) : (
          <button type="button" className="btn primary" disabled={!ready || uploading} onClick={triggerVideoCountdown}>
            开始录制底片（3 秒倒计时）
          </button>
        )}
      </div>
    </div>
  );
}

function serializeGraphNodes(nodes?: ExplainerGraphNode[]): string {
  if (!nodes?.length) return '';
  return nodes
    .map((node) => {
      const badges = node.badges?.length ? ` | ${node.badges.join(',')}` : '';
      const subtitle = node.subtitle ? ` | ${node.subtitle}` : '';
      if (subtitle && !badges) return `${node.title} |  | ${node.subtitle}`;
      return `${node.title}${badges}${subtitle}`;
    })
    .join('\n');
}

function parseGraphNodes(raw: string): ExplainerGraphNode[] {
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const parts = line.split('|').map((p) => p.trim());
      const title = parts[0] || '';
      const badges = parts[1]
        ? parts[1]
            .split(/[,，]/)
            .map((b) => b.trim())
            .filter(Boolean)
        : undefined;
      const subtitle = parts[2] || undefined;
      return {
        title,
        ...(badges?.length ? { badges } : {}),
        ...(subtitle ? { subtitle } : {}),
      };
    })
    .filter((n) => Boolean(n.title));
}

function GraphNodesEditor({
  nodes,
  onChange,
}: {
  nodes?: ExplainerGraphNode[];
  onChange: (next: ExplainerGraphNode[]) => void;
}) {
  const [text, setText] = useState(() => serializeGraphNodes(nodes));
  const lastEmittedRef = useRef<string>(JSON.stringify(nodes ?? []));

  useEffect(() => {
    const incoming = JSON.stringify(nodes ?? []);
    if (incoming !== lastEmittedRef.current) {
      lastEmittedRef.current = incoming;
      setText(serializeGraphNodes(nodes));
    }
  }, [nodes]);

  return (
    <Field
      size="full"
      label="知识图谱节点（每行一条：标题 | 标签1,标签2 | 副标题）"
      hint={`当前 ${parseGraphNodes(text).length} 个节点`}
    >
      <textarea
        rows={4}
        placeholder={'传统方案 | 慢,手动配置\n新方案 | 自动装配,本地优先 | 节省 80% 时间'}
        value={text}
        onChange={(e) => {
          const nextText = e.target.value;
          setText(nextText);
          const parsed = parseGraphNodes(nextText);
          lastEmittedRef.current = JSON.stringify(parsed);
          onChange(parsed);
        }}
      />
    </Field>
  );
}

function matchCalloutPresetId(box?: ExplainerCalloutBox): string {
  if (!box) return 'none';
  const hit = CALLOUT_PRESETS.find(
    (p) =>
      p.box &&
      Math.abs(p.box.x - box.x) < 0.015 &&
      Math.abs(p.box.y - box.y) < 0.015 &&
      Math.abs(p.box.w - box.w) < 0.015 &&
      Math.abs(p.box.h - box.h) < 0.015,
  );
  return hit ? hit.id : 'custom';
}

function TeleprompterRecorder({
  segment,
  aspectRatio,
  defaultWithVideo,
  hasNext,
  uploading,
  onSave,
  onClose,
}: {
  segment: ExplainerSegment;
  aspectRatio?: ExplainerAspectRatio;
  defaultWithVideo: boolean;
  hasNext: boolean;
  uploading: boolean;
  onSave: (blob: Blob, goNext: boolean) => Promise<void>;
  onClose: () => void;
}) {
  const [withVideo, setWithVideo] = useState(defaultWithVideo);
  const [fontSize, setFontSize] = useState(20);
  const [phase, setPhase] = useState<'idle' | 'ready' | 'countdown' | 'recording' | 'review'>('idle');
  const [countdown, setCountdown] = useState(3);
  const [elapsed, setElapsed] = useState(0);
  const [recordedDuration, setRecordedDuration] = useState(0);
  const [camError, setCamError] = useState('');
  const [playbackError, setPlaybackError] = useState('');
  const [recordedBlob, setRecordedBlob] = useState<Blob | null>(null);
  const [previewUrl, setPreviewUrl] = useState('');
  const [streamTick, setStreamTick] = useState(0);

  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const liveVideoRef = useRef<HTMLVideoElement>(null);
  const reviewVideoRef = useRef<HTMLVideoElement>(null);
  const countdownTimerRef = useRef<number | null>(null);
  const elapsedTimerRef = useRef<number | null>(null);
  const openSeqRef = useRef(0);
  const recordedStartRef = useRef(0);

  const stopStream = useCallback(() => {
    if (countdownTimerRef.current !== null) {
      window.clearInterval(countdownTimerRef.current);
      countdownTimerRef.current = null;
    }
    if (elapsedTimerRef.current !== null) {
      window.clearInterval(elapsedTimerRef.current);
      elapsedTimerRef.current = null;
    }
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      try {
        recorderRef.current.stop();
      } catch {
        // ignore
      }
    }
    recorderRef.current = null;
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (liveVideoRef.current) {
      liveVideoRef.current.srcObject = null;
    }
  }, []);

  const openCamera = useCallback(
    async (wantVideo: boolean) => {
      const seq = ++openSeqRef.current;
      stopStream();
      setCamError('');
      setPlaybackError('');
      setRecordedBlob(null);
      setRecordedDuration(0);
      setPreviewUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return '';
      });

      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
        setCamError('当前浏览器不支持网页直录，请改用本地上传按钮导入录制好的视频或音频。');
        return;
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true },
          video: wantVideo ? { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } } : false,
        });
        if (seq !== openSeqRef.current) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        setPhase('ready');
        setStreamTick((t) => t + 1);
      } catch (err) {
        if (seq !== openSeqRef.current) return;
        const msg = err instanceof Error ? err.message : '无法打开摄像头或麦克风';
        setCamError(`设备权限未开启或不可用（${msg}）。可检查浏览器权限或改用「上传本地视频/音频」。`);
        setPhase('idle');
      }
    },
    [stopStream],
  );

  useEffect(() => {
    if (phase === 'review' || !withVideo) return;
    const videoEl = liveVideoRef.current;
    const stream = streamRef.current;
    if (!videoEl || !stream) return;
    if (videoEl.srcObject !== stream) {
      videoEl.srcObject = stream;
    }
    void videoEl.play().catch(() => {});
  }, [phase, withVideo, streamTick]);

  useEffect(() => {
    void openCamera(withVideo);
    return () => {
      openSeqRef.current += 1;
      stopStream();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [segment.id]);

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  function startRecordingNow() {
    const stream = streamRef.current;
    if (!stream) return;
    chunksRef.current = [];
    setPlaybackError('');
    const mimeType = pickRecorderMime(withVideo);
    const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    recorderRef.current = recorder;

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) chunksRef.current.push(ev.data);
    };
    recorder.onerror = () => {
      setCamError('录制过程中发生错误，请尝试重录或改用本地上传。');
      setPhase('ready');
    };
    recorder.onstop = () => {
      if (elapsedTimerRef.current !== null) {
        window.clearInterval(elapsedTimerRef.current);
        elapsedTimerRef.current = null;
      }
      const dur = Math.max(0.5, (Date.now() - recordedStartRef.current) / 1000);
      const type = recorder.mimeType || (withVideo ? 'video/webm' : 'audio/webm');
      const blob = new Blob(chunksRef.current, { type });
      recorderRef.current = null;

      if (blob.size === 0) {
        setCamError('未录到有效音视频数据，请检查摄像头/麦克风权限后重录。');
        setPhase('ready');
        return;
      }

      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
      if (liveVideoRef.current) {
        liveVideoRef.current.srcObject = null;
      }

      setRecordedDuration(dur);
      setRecordedBlob(blob);
      const url = URL.createObjectURL(blob);
      setPreviewUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return url;
      });
      setPhase('review');
    };

    recorder.start(250);
    setElapsed(0);
    setPhase('recording');
    const startedAt = Date.now();
    recordedStartRef.current = startedAt;
    elapsedTimerRef.current = window.setInterval(() => {
      setElapsed(Math.floor((Date.now() - startedAt) / 1000));
    }, 300);
  }

  function triggerCountdown() {
    setCountdown(3);
    setPhase('countdown');
    let left = 3;
    countdownTimerRef.current = window.setInterval(() => {
      left -= 1;
      if (left <= 0) {
        if (countdownTimerRef.current !== null) {
          window.clearInterval(countdownTimerRef.current);
          countdownTimerRef.current = null;
        }
        startRecordingNow();
      } else {
        setCountdown(left);
      }
    }, 1000);
  }

  function stopRecording() {
    const rec = recorderRef.current;
    if (rec && rec.state === 'recording') {
      try {
        rec.requestData();
      } catch {
        // ignore
      }
      rec.stop();
    }
  }

  return (
    <div className="explainer-recorder">
      <div className="row wrap" style={{ justifyContent: 'space-between' }}>
        <div className="row wrap">
          <strong>提词直录 · {segment.label}</strong>
          <div className="seg">
            <button
              type="button"
              className={withVideo ? 'on' : ''}
              disabled={phase === 'recording' || phase === 'countdown' || uploading}
              onClick={() => {
                setWithVideo(true);
                void openCamera(true);
              }}
            >
              露脸录像
            </button>
            <button
              type="button"
              className={!withVideo ? 'on' : ''}
              disabled={phase === 'recording' || phase === 'countdown' || uploading}
              onClick={() => {
                setWithVideo(false);
                void openCamera(false);
              }}
            >
              仅录声音
            </button>
          </div>
        </div>
        <div className="row wrap">
          <label className="small muted row" style={{ gap: 6 }}>
            字号
            <input
              type="range"
              min={15}
              max={28}
              value={fontSize}
              onChange={(e) => setFontSize(Number(e.target.value))}
            />
          </label>
          <button
            type="button"
            className="btn small ghost"
            disabled={uploading}
            onClick={() => {
              openSeqRef.current += 1;
              stopStream();
              onClose();
            }}
          >
            关闭录制台
          </button>
        </div>
      </div>

      {camError && <div className="error-box">{camError}</div>}
      {playbackError && <div className="error-box">{playbackError}</div>}

      <div className={`explainer-stage-wrap${aspectRatio === '16:9' ? ' wide' : ''}`}>
        {phase === 'review' && previewUrl ? (
          withVideo ? (
            <video
              key={previewUrl}
              ref={reviewVideoRef}
              className="explainer-stage-video review"
              controls
              playsInline
              preload="auto"
              src={previewUrl}
              onError={() =>
                setPlaybackError(
                  '当前浏览器回放该录制流失败，但仍可点击「保存本段」由本机 ffmpeg 自动转码为标准 MP4 后播放。',
                )
              }
            />
          ) : (
            <div className="explainer-audio-stage">
              <span className="muted">本段录音试听</span>
              <audio key={previewUrl} controls src={previewUrl} style={{ width: '100%' }} />
            </div>
          )
        ) : (
          <>
            {withVideo ? (
              <video ref={liveVideoRef} className="explainer-stage-video mirrored" muted playsInline autoPlay />
            ) : (
              <div className="explainer-audio-stage">
                <span className="muted small">纯麦克风模式 · 看上方提词开讲即可</span>
              </div>
            )}
            <div className="explainer-prompter-overlay" style={{ fontSize }}>
              {segment.narration}
            </div>
            {phase === 'countdown' && <div className="explainer-countdown">{countdown}</div>}
            {phase === 'recording' && (
              <div className="explainer-rec-badge">
                <span className="pulse" />
                <span>录制中 {String(Math.floor(elapsed / 60)).padStart(2, '0')}:{String(elapsed % 60).padStart(2, '0')}</span>
              </div>
            )}
          </>
        )}
      </div>

      {phase === 'review' && recordedBlob && (
        <div className="row wrap small muted" style={{ justifyContent: 'center' }}>
          <span className="explainer-num">
            已录制约 {recordedDuration.toFixed(1)} 秒 · {(recordedBlob.size / 1024).toFixed(0)} KB
          </span>
          {withVideo && (
            <>
              <button
                type="button"
                className="btn small"
                onClick={() => void reviewVideoRef.current?.play().catch(() => {})}
              >
                播放回看
              </button>
              <button
                type="button"
                className="btn small"
                onClick={() => reviewVideoRef.current?.pause()}
              >
                暂停
              </button>
            </>
          )}
        </div>
      )}

      <div className="row wrap" style={{ justifyContent: 'center' }}>
        {phase === 'ready' && (
          <button type="button" className="btn primary" onClick={triggerCountdown}>
            开始录制（3 秒倒计时）
          </button>
        )}
        {phase === 'countdown' && (
          <button
            type="button"
            className="btn"
            onClick={() => {
              if (countdownTimerRef.current !== null) {
                window.clearInterval(countdownTimerRef.current);
                countdownTimerRef.current = null;
              }
              setPhase('ready');
            }}
          >
            取消倒计时
          </button>
        )}
        {phase === 'recording' && (
          <button type="button" className="btn danger" onClick={stopRecording}>
            停止录制
          </button>
        )}
        {phase === 'review' && recordedBlob && (
          <>
            <button
              type="button"
              className="btn"
              disabled={uploading}
              onClick={() => void openCamera(withVideo)}
            >
              重录本段
            </button>
            <button
              type="button"
              className="btn"
              disabled={uploading}
              onClick={() => void onSave(recordedBlob, false)}
            >
              {uploading ? '保存中…' : '保存本段'}
            </button>
            {hasNext && (
              <button
                type="button"
                className="btn primary"
                disabled={uploading}
                onClick={() => void onSave(recordedBlob, true)}
              >
                {uploading ? '保存中…' : '保存并录下一段 →'}
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

// 取消只阻止后续任务，已经提交的合成由服务端完成，避免重复扣费。
function useProductionRun() {
  const run = useRef<AbortController | null>(null);
  useEffect(() => () => run.current?.abort(), []);
  return run;
}

function productionError(error: unknown) {
  if (error instanceof Error && error.name === 'AbortError') return '已停止后续步骤，已完成的素材保留在项目中。';
  if (error instanceof Error && error.name === 'TimeoutError') return '请求超时。请先查看任务记录与项目状态，确认结果后再继续。';
  return (error as Error).message || '制作未完成，请检查项目状态';
}

function ExplainerList({ draftId }: { draftId?: string }) {
  const toast = useToast();
  const confirmAction = useConfirmAction();
  const draft = useMemo(() => readIntelDraft(draftId), [draftId]);
  const { data: list, error, loading, reload } = useAsync(explainerApi.list, []);

  const [topic, setTopic] = useState(draft?.topic || '');
  const [context, setContext] = useState(draft?.context || draft?.story || '');
  const [personalTake, setPersonalTake] = useState('');
  const [formatPreset, setFormatPreset] = useState<ExplainerFormatPreset>('tutorial_16_9');
  const [themeAccent, setThemeAccent] = useState<ExplainerThemeAccent>('lime');
  const [mode, setMode] = useState<ExplainerMode>('voice_clone');
  const [productionMode, setProductionMode] = useState<ProductionMode>('avatar');
  const live = productionMode === 'live';
  const [targetDuration, setTargetDuration] = useState<ExplainerDuration>(180);
  const [creating, setCreating] = useState(false);
  const [style, setStyle] = useState<PresentationStyle>('guided');
  // 本机新建横屏默认按长篇出镜标准审稿，只有主动选择全自动成片才会提交 Flow。
  const [flowStudio, setFlowStudio] = useState(!MANAGED);
  const [delivery, setDelivery] = useState<'script' | Delivery>('script');
  const [defaultPresenter, setDefaultPresenter] = useState<ExplainerAvatarModel | ''>('');
  const [progress, setProgress] = useState('');
  const production = useProductionRun();
  const wide = formatPreset === 'tutorial_16_9';
  const flowStudioActive = !live && wide && flowStudio;
  const flowVoice = useFlowVoice(flowStudioActive);
  const [flowCreateTarget, setFlowCreateTarget] = useState<FlowCreateTarget>('script');
  const [flowAutoForm, setFlowAutoForm] = useState<FlowAutoConfigForm>(() => createDefaultFlowAutoForm(undefined, true));
  const [flowAutoTouched, setFlowAutoTouched] = useState(false);
  const [openingFlowChrome, setOpeningFlowChrome] = useState(false);
  const [flowChromeNotice, setFlowChromeNotice] = useState('');
  const canAutoVoice = flowVoice.ready && !flowVoice.blockingReason;
  const flowConfigCheck = useMemo(() => validateFlowAutoConfig(flowAutoForm), [flowAutoForm]);
  const flowCreatePlan = useMemo(
    () =>
      planFlowCreate({
        flowStudioActive,
        target: flowCreateTarget,
        topic,
        canAutoVoice,
        voiceLoading: flowVoice.loading,
        managed: MANAGED,
        config: flowAutoForm,
      }),
    [flowStudioActive, flowCreateTarget, topic, canAutoVoice, flowVoice.loading, flowAutoForm],
  );
  const flowCreateIssue = flowVoice.blockingReason || flowCreatePlan.blockingReason;
  const flowCreateBlocked = flowStudioActive && (!flowCreatePlan.canSubmit || Boolean(flowVoice.blockingReason));
  const showFlowAutoConfig = flowStudioActive && flowCreateTarget === 'auto_film';
  const automatic = !live && !flowStudioActive && mode === 'voice_clone' && wide && delivery !== 'script';
  const { data: defaults, loading: checkingDefaults } = useAsync(
    () => automatic ? explainerApi.avatarStatus() : Promise.resolve(null), [automatic],
  );
  const automaticModels = (defaults?.models || []).filter(model => model.provider === 'cloud' || model.id === 'local_musetalk');
  const presenterModel = automaticModels.find(model => model.id === defaultPresenter);
  const defaultIssue = !defaultPresenter ? '' : checkingDefaults ? '正在检查分身素材…'
    : !presenterModel || !defaults ? '未获取到分身状态，请重新选择。'
    : presenterModel.provider === 'cloud'
      ? !defaults.configured ? '请先在模型管理配置 fal.ai。' : !defaults.local.hasDefaultPortrait ? '请先把一张人像照设为全局默认。' : ''
      : !defaults.local.available ? '本机 MuseTalk 尚未就绪。'
      : !(defaults.local.hasDefaultBaseVideo || defaults.local.hasDefaultPortrait) ? '请先将底片或人像照设为全局默认。' : '';

  function selectFormatPreset(next: ExplainerFormatPreset) {
    setFormatPreset(next);
    if (next === 'tutorial_16_9') {
      if (targetDuration === 60) setTargetDuration(180);
    } else {
      setFlowStudio(false);
      setFlowCreateTarget('script');
      if (targetDuration === 180 || targetDuration === 300) setTargetDuration(60);
    }
  }

  async function handleOpenFlowChromeBeforeCreate() {
    if (openingFlowChrome || creating || MANAGED) return;
    setOpeningFlowChrome(true);
    setFlowChromeNotice('');
    try {
      const status = await explainerApi.openFlowAuto();
      const msg = status.message?.trim()
        || '已打开专用 Chrome。请在其中登录 Google 账号、打开目标 Flow 项目并核对项目内参考图素材名。';
      setFlowChromeNotice(msg);
      toast(msg, 'ok');
    } catch (err) {
      const msg = (err as Error).message || '打开专用 Chrome 失败，请确认本机服务正常运行';
      setFlowChromeNotice(msg);
      toast(msg, 'fail');
    } finally {
      setOpeningFlowChrome(false);
    }
  }

  function handleSaveFlowDefaultsBeforeCreate() {
    setFlowAutoTouched(true);
    if (!flowConfigCheck.valid || !flowConfigCheck.payload) {
      toast(flowConfigCheck.firstIssue || '请先填好有效的 Flow 网址、参考图素材名与最大生成次数', 'fail');
      return;
    }
    saveFlowAutoDefaults(flowConfigCheck.payload, undefined, true);
    toast('已在本机保存该 Flow 工程的本人首帧名称和生成次数上限', 'ok');
  }

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    if (showFlowAutoConfig) setFlowAutoTouched(true);
    if (!topic.trim() || creating || production.current || (automatic && defaultIssue) || flowCreateBlocked) return;
    setCreating(true);
    setProgress('正在生成口播稿与画面安排…');
    const controller = new AbortController();
    production.current = controller;
    let createdId: string | undefined;
    try {
      const aspectRatio: ExplainerAspectRatio = formatPreset === 'tutorial_16_9' ? '16:9' : '9:16';
      const created = await explainerApi.create({
        topic: topic.trim(),
        context: context.trim() || undefined,
        personalTake: personalTake.trim() || undefined,
        sourceUrls: draft?.sourceUrls,
        productionMode,
        mode: live ? 'talking_head' : flowStudioActive ? 'voice_clone' : mode,
        formatPreset,
        presentationStyle: wide ? (flowStudioActive ? 'guided' : style) : 'classic',
        ...(flowStudioActive ? { flowStudio: true } : {}),
        ...(flowStudioActive && flowVoice.voiceId && { voiceId: flowVoice.voiceId }),
        aspectRatio,
        themeAccent,
        targetDuration,
        autoGenerate: true,
      });
      createdId = created.id;
      if (flowStudioActive) {
        if (!MANAGED && !flowVoiceMatches(flowVoice, created)) {
          throw new Error('口播稿已保存。创建期间本机默认音色发生变化，请在项目中核对讲解音色后继续。');
        }
        if (flowCreatePlan.runStartFlowAuto) {
          setProgress('口播稿已生成，正在启动 16:9 Flow 全自动后台制作…');
        }
        const post = await runFlowPostCreate(flowCreatePlan, created, {
          prepareVoice: () => prepareExplainerVoice(explainerApi, created, { signal: controller.signal, progress: setProgress }),
          startFlowAuto: (projectId, payload) => explainerApi.startFlowAuto(projectId, payload),
          onSaveDefaults: (payload) => {
            saveFlowAutoDefaults(payload, undefined, true);
          },
        });
        if (controller.signal.aborted) return;
        toast(post.notice, post.tone);
      } else if (automatic) {
        if (created.scriptSource !== 'ai') throw new Error('文字模型未返回有效脚本，已保留模板。请核对稿件后继续制作。');
        const result = await produceExplainer(explainerApi, created, {
          destination: delivery, signal: controller.signal, progress: setProgress, confirm: confirmAction,
          presenter: presenterModel ? {
            model: presenterModel, useDefault: true, scope: 'key_presenter',
            localAvatarOptions: avatarTiming(DEFAULT_LOCAL_AVATAR, style === 'guided'),
          } : undefined,
        });
        if (controller.signal.aborted) return;
        if (result) toast(result.notice, result.hasWarnings ? 'info' : 'ok');
        else toast('已保留当前稿件和配音，可在项目中继续制作', 'info');
      } else {
        toast(created.scriptSource === 'ai' ? '口播脚本已生成' : '文字模型未返回有效脚本，已生成模板', 'info');
      }
      if (controller.signal.aborted) return;
      go('explainer', created.id);
    } catch (err) {
      if (!controller.signal.aborted) {
        toast(productionError(err), 'fail');
        if (createdId) go('explainer', createdId);
      }
    } finally {
      production.current = null;
      setProgress('');
      setCreating(false);
      reload();
    }
  }

  return (
    <div className="explainer stack">
      <div className="page-head">
        <div>
          <h1>口播工坊</h1>
          <div className="muted">
            从主题生成脚本和分镜。可以自动配音，让数字人出镜，也可以自己讲，由工坊完成后期。
          </div>
        </div>
        <a className="btn small" href={href('intelligence')}>
          ← 去热点雷达选话题
        </a>
      </div>

      <form className="card stack" onSubmit={handleCreate}>
        <h2>新建一期口播</h2>
        <ProductionModePicker value={productionMode} disabled={creating} onChange={next => {
          setProductionMode(next);
          setDelivery('script');
          if (next === 'live') {
            setFlowStudio(false);
            setFlowCreateTarget('script');
          }
        }} />

        <div className="stack tight">
          <span className="field-label">成片形态</span>
          <div className="explainer-preset-grid">
            <button
              type="button"
              disabled={creating}
              className={`explainer-preset-card ${formatPreset === 'tutorial_16_9' ? 'active' : ''}`}
              onClick={() => selectFormatPreset('tutorial_16_9')}
            >
              <div className="row wrap" style={{ justifyContent: 'space-between', width: '100%' }}>
                <strong>横屏实操教程</strong>
                <span className="badge ok">16:9 横屏</span>
              </div>
              <span className="muted small">
                用问题引导操作，给观众留出看结果的时间。支持分句配音、录屏和动态图卡。
              </span>
            </button>
            <button
              type="button"
              disabled={creating}
              className={`explainer-preset-card ${formatPreset === 'short_9_16' ? 'active' : ''}`}
              onClick={() => selectFormatPreset('short_9_16')}
            >
              <div className="row wrap" style={{ justifyContent: 'space-between', width: '100%' }}>
                <strong>9:16 竖屏口播快讯（60–90 秒）</strong>
                <span className="badge warn">9:16 竖屏</span>
              </div>
              <span className="muted small">
                5 段快节奏拆解 + 信息卡 + 视频号 6:7 封面，适合热点速评与短视频分发
              </span>
            </button>
          </div>
        </div>

        <Field size="full" label="这期讲什么主题 / 热点问题？" hint="建议直接写清楚热点是什么 + 你想给出的判断">
          <input
            required
            maxLength={240}
            placeholder="例如：一夜涨 5000 星的开源工具实测，到底值不值得用？"
            value={topic}
            disabled={creating}
            onChange={(e) => setTopic(e.target.value)}
          />
        </Field>
        <Field size="full" label="参考事实与背景（选填）" hint="从热点雷达或深度研究导入时会自动填好">
          <textarea
            rows={3}
            maxLength={1200}
            placeholder="可粘贴项目介绍、核心指标、原文重点或草稿（最多 1200 字）"
            value={context}
            disabled={creating}
            onChange={(e) => setContext(e.target.value)}
          />
        </Field>
        <Field size="full" label="你的真实实测 / 看法（选填，决定视频差异化）">
          <input
            maxLength={500}
            placeholder="例如：我本地试跑了半小时，中文长文本断句还不够稳，但比传统方案快十倍"
            value={personalTake}
            disabled={creating}
            onChange={(e) => setPersonalTake(e.target.value)}
          />
        </Field>

        <div className="stack tight">
          <span className="field-label">品牌高亮色（用于章节胶囊、知识图谱重点、高光框与封面大字）</span>
          <div className="explainer-accent-row">
            {(Object.keys(THEME_ACCENTS) as ExplainerThemeAccent[]).map((key) => {
              const meta = THEME_ACCENTS[key];
              const selected = themeAccent === key;
              return (
                <button
                  key={key}
                  type="button"
                  disabled={creating}
                  className={`explainer-accent-pill ${selected ? 'active' : ''}`}
                  style={{ '--pill-accent': meta.hex } as CSSProperties}
                  onClick={() => setThemeAccent(key)}
                >
                  <span className="explainer-accent-dot" style={{ background: meta.hex }} />
                  <span>{meta.label}</span>
                  <span className="muted small">{meta.hex}</span>
                </button>
              );
            })}
          </div>
        </div>

        {!live && wide && (
          <div className="explainer-flow-toggle stack tight">
            <div className="row wrap">
              <label className="check-opt">
                <input
                  type="checkbox"
                  checked={flowStudio}
                  disabled={creating}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setFlowStudio(checked);
                    if (checked) {
                      if (targetDuration < 180) setTargetDuration(180);
                      setStyle('guided');
                      setMode('voice_clone');
                      setDelivery('script');
                    } else {
                      setFlowCreateTarget('script');
                    }
                  }}
                />
                <strong>Flow 数字人（边操作边讲解）</strong>
              </label>
              <span className={`badge ${flowStudio ? 'ok' : ''}`}>
                {flowStudio ? '已开启 · 自动切换边操作边讲解' : '可选 · 16:9 专属'}
              </span>
            </div>
            <p className="muted small">
              {flowStudio
                ? '第一镜本人出镜，点明主题并提出问题。结尾用实测结果回应，再邀请观众尝试。成片至少 3 分钟，本人动态出镜累计至少 40 秒。'
                : '用 Google Flow 生成出镜镜头，穿插录屏或讲解图卡。'}
            </p>
            {flowStudioActive && !MANAGED && <FlowVoiceSettings voice={flowVoice} disabled={creating} />}
          </div>
        )}

        <div className="form-row">
          {wide && (
            <PresentationField
              value={flowStudioActive ? 'guided' : style}
              disabled={creating || flowStudioActive}
              hint={flowStudioActive ? 'Flow 数字人固定使用边操作边讲解' : undefined}
              onChange={(nextStyle) => {
                setStyle(nextStyle);
                if (nextStyle !== 'guided') {
                  setFlowStudio(false);
                  setFlowCreateTarget('script');
                }
              }}
            />
          )}
          {!live && <Field size="sm" label="出镜模式">
            <select value={flowStudioActive ? 'voice_clone' : mode} disabled={creating || flowStudioActive} onChange={(e) => {
              setMode(e.target.value as ExplainerMode);
              if (e.target.value === 'talking_head') setDelivery('script');
            }}>
              <option value="talking_head">真人露脸 + 演示/图谱</option>
              <option value="voice_clone">声音克隆 + 数字分身 / 纯配音</option>
            </select>
          </Field>}
          <Field size="sm" label="目标时长">
            <select
              value={targetDuration}
              disabled={creating}
              onChange={(e) => setTargetDuration(Number(e.target.value) as ExplainerDuration)}
            >
              {formatPreset === 'tutorial_16_9' ? (
                <>
                  {!flowStudioActive && <option value={90}>90 秒（精简实操）</option>}
                  <option value={180}>{flowStudioActive ? '3 分钟起（按 3 分 20 秒写稿）' : '180 秒（3 分钟深度教程）'}</option>
                  <option value={300}>300 秒（5 分钟完整实操）</option>
                </>
              ) : (
                <>
                  <option value={60}>60 秒快拆</option>
                  <option value={90}>90 秒深讲</option>
                </>
              )}
            </select>
          </Field>
          {flowStudioActive && <>
            {MANAGED && <Field label="讲解声音" size="md">
              {flowVoice.cloudName ? <span>{flowVoice.cloudName} · 火山配音</span> :
                <select value={flowVoice.voiceId} disabled={creating || flowVoice.loading} onChange={e => flowVoice.select(e.target.value)}>
                  <option value="">{flowVoice.loading ? '读取音色中…' : '选择本地克隆音色'}</option>
                  {flowVoice.clones.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
                </select>}
            </Field>}
            <Field
              label="自动制作到"
              size="md"
              hint={
                flowCreateTarget === 'auto_film'
                  ? '后台自动补配音、提交 Google Flow 并合成成片'
                  : flowCreateTarget === 'script' ? '只生成口播稿，不提交 Flow。长稿未达标时文字模型会自动补写一次。'
                  : flowVoice.cloud
                    ? '自动配音将发送台词并消耗火山配音额度'
                    : flowVoice.isDefault ? '本地生成演示配音和出镜对时参考，不提交 Flow' : '选好克隆音色后可自动配音或全自动成片'
              }
            >
              <select
                value={flowCreateTarget}
                disabled={creating}
                onChange={(e) => {
                  setFlowCreateTarget(e.target.value as FlowCreateTarget);
                  setFlowAutoTouched(false);
                }}
              >
                <option value="script">口播稿 · 先审稿</option>
                <option value="voice" disabled={!canAutoVoice}>克隆配音和 Flow 镜头清单</option>
                <option value="auto_film" disabled={MANAGED}>全自动到 16:9 成片（Google Flow）</option>
              </select>
            </Field>
          </>}
          {!live && !flowStudioActive && wide && mode === 'voice_clone' && (
            <Field label="自动制作到" size="md">
              <select value={delivery} disabled={creating} onChange={e => setDelivery(e.target.value as typeof delivery)}>
                <option value="script">口播稿 · 先审稿或准备录屏</option>
                <option value="pack">{style === 'guided' ? '本地预览 MP4 和素材包' : '配音和本地素材包'}</option>
                <option value="chatcut">配音、素材包和 ChatCut 工程</option>
              </select>
            </Field>
          )}
          {automatic && (
            <Field label="主出镜段" size="md">
              <select value={defaultPresenter} disabled={creating || checkingDefaults}
                onChange={e => setDefaultPresenter(e.target.value as typeof defaultPresenter)}>
                <option value="">纯配音和图卡</option>
                {automaticModels.map(model => <option key={model.id} value={model.id}>
                  {AVATAR_MODEL_SHORT_LABELS[model.id]}
                  {model.provider === 'cloud' ? ` · 默认照片 · $${model.pricePerSecUsd}/秒` : ' · 默认分身'}
                </option>)}
              </select>
            </Field>
          )}
          <button
            className="btn primary"
            disabled={creating || !topic.trim() || Boolean(automatic && defaultIssue) || flowCreateBlocked}
            title={flowStudioActive ? flowCreateIssue || undefined : undefined}
          >
            {creating
              ? '正在制作…'
              : live
                ? '生成脚本并进入录制间'
                : showFlowAutoConfig
                  ? '生成讲稿并启动 Flow 全自动成片'
                  : flowStudioActive && flowCreateTarget === 'voice'
                    ? '生成讲稿、配音和镜头清单'
                    : automatic
                      ? '从主题一键制作'
                      : '创建并生成口播脚本'}
          </button>
        </div>
        {showFlowAutoConfig && (
          <div className="sub-panel explainer-flow-auto-create stack tight">
            <div className="row wrap" style={{ justifyContent: 'space-between' }}>
              <div className="row wrap" style={{ gap: 8 }}>
                <strong>Google Flow 设置</strong>
                <span className="badge warn">消耗 Google Flow 点数</span>
              </div>
              <div className="row wrap" style={{ gap: 8 }}>
                <button
                  type="button"
                  className="btn small"
                  disabled={creating || openingFlowChrome || MANAGED}
                  title={MANAGED ? '仅限本机单用户模式' : '打开专用 Chrome 完成 Google Flow 登录与参考图核对'}
                  onClick={() => void handleOpenFlowChromeBeforeCreate()}
                >
                  {openingFlowChrome ? '正在打开专用 Chrome…' : '打开专用 Chrome 登录'}
                </button>
                <button
                  type="button"
                  className="btn small ghost"
                  disabled={creating || !flowConfigCheck.valid}
                  onClick={handleSaveFlowDefaultsBeforeCreate}
                >
                  保存为常用默认
                </button>
              </div>
            </div>
            <div className="explainer-flow-credit-alert small" role="note">
              <strong>首次设置</strong>{' '}
              {FLOW_AUTO_CREDIT_NOTICE}
              请在专用 Chrome 登录，确认项目中已上传本人正式首帧。使用同一张照片的等比例压缩版也可以。工坊会将出镜提示词和台词发送给 Google Flow。
            </div>
            {flowChromeNotice && (
              <div className="small muted" role="status">
                {flowChromeNotice}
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
                  value={flowAutoForm.projectUrl}
                  disabled={creating}
                  onChange={(e) => {
                    setFlowAutoTouched(true);
                    setFlowAutoForm((curr) => changeFlowProject(curr, e.target.value, true));
                  }}
                />
              </Field>
              <Field
                size="md"
                label="本人首帧素材名"
                hint={`1–${FLOW_AUTO_REF_MAX_LEN} 字，填写 Flow 工程内唯一的完整素材名`}
              >
                <input
                  type="text"
                  maxLength={FLOW_AUTO_REF_MAX_LEN}
                  placeholder="例如：主讲人_科技工作室.png"
                  value={flowAutoForm.referenceName}
                  disabled={creating}
                  onChange={(e) => {
                    setFlowAutoTouched(true);
                    setFlowAutoForm((curr) => ({ ...curr, referenceName: e.target.value }));
                  }}
                />
              </Field>
              <Field
                size="xs"
                label="最大生成次数"
                hint={flowConfigCheck.payload ? `最多消耗 ${flowConfigCheck.payload.maxShots * 10} 点` : `${FLOW_AUTO_MIN_SHOTS}–${FLOW_AUTO_MAX_SHOTS} 次`}
              >
                <input
                  type="number"
                  min={FLOW_AUTO_MIN_SHOTS}
                  max={FLOW_AUTO_MAX_SHOTS}
                  step={1}
                  value={flowAutoForm.maxShots}
                  disabled={creating}
                  onChange={(e) => {
                    setFlowAutoTouched(true);
                    setFlowAutoForm((curr) => ({ ...curr, maxShots: e.target.value }));
                  }}
                />
              </Field>
            </div>
            {!flowCreatePlan.canSubmit && flowCreatePlan.blockingReason && (
              <div
                className={`small ${flowAutoTouched || !canAutoVoice || MANAGED ? 'explainer-flow-error-text' : 'muted'}`}
                role="status"
              >
                提交前请先处理：{flowCreatePlan.blockingReason}
              </div>
            )}
          </div>
        )}
        {automatic && (
          <div className="stack tight small">
            {defaultIssue && <span role="status">{defaultIssue}</span>}
            {presenterModel?.provider === 'cloud' && <p>用全局默认人像照与配音生成出镜视频。发送至 fal.ai 前，会根据配音时长请你确认预估费用。</p>}
            {presenterModel?.provider === 'local' && <p>本机 MuseTalk 使用默认底片或人像，首次可能下载模型。</p>}
            <p className="muted">
              使用当前声音模型。选用火山时会上传台词并消耗配音额度。没有录屏时用图卡演示，真实操作可在工作区补充。制作期间请保持此页打开。
            </p>
          </div>
        )}
        {progress && <div className="explainer-busy-banner" role="status">
          {progress}
          {(automatic || (flowStudioActive && flowCreatePlan.runPrepareVoice)) && <button className="btn small" type="button" onClick={() => production.current?.abort()}>此步完成后停止</button>}
        </div>}
      </form>

      <section className="card stack">
        <h2>我的口播项目</h2>
        {error ? (
          <ErrorBox error={error} onRetry={reload} />
        ) : loading || !list ? (
          <Loading />
        ) : !list.length ? (
          <Empty title="还没有口播项目">可以从上方新建，或在「情报中心」热点雷达一键导入。</Empty>
        ) : (
          <div className="explainer-grid">
            {list.map((item) => {
              const recCount = item.segments.filter((s) => Boolean(s.recordingAsset)).length;
              const recording = item.productionMode === 'live' ? liveProgress(item) : null;
              const aspect = item.aspectRatio || (item.formatPreset === 'tutorial_16_9' ? '16:9' : '9:16');
              const accent = item.themeAccent ? THEME_ACCENTS[item.themeAccent] : null;
              return (
                <article className="explainer-project-card" key={item.id}>
                  <div className="row wrap" style={{ justifyContent: 'space-between' }}>
                    <div className="row wrap" style={{ gap: 6 }}>
                      <span className={`badge ${(recording ? item.live?.filmAsset : item.flowStudio ? item.previewAsset === 'flow_studio.mp4' : item.chatcutSyncedAt || item.lastPackExportedAt) ? 'ok' : 'warn'}`}>
                        {recording ? (item.live?.filmAsset ? '已出片' : '待录制或合成')
                          : item.flowStudio ? (item.previewAsset === 'flow_studio.mp4' ? '已出 Flow 成片' : 'Flow 制作中')
                          : item.chatcutSyncedAt ? '已同步 ChatCut' : item.lastPackExportedAt ? '已导出素材包' : '编辑/录制中'}
                      </span>
                      <span className="chip">{aspect}</span>
                      {item.flowStudio && <span className="chip">Flow 数字人</span>}
                      {accent && (
                        <span
                          className="explainer-accent-dot"
                          title={`高亮色：${accent.label} (${accent.hex})`}
                          style={{ background: accent.hex }}
                        />
                      )}
                    </div>
                    <span className="muted small explainer-num">
                      {item.delivery ? filmDuration(item.delivery.durationSec) : `${item.targetDuration}s`} · {recording ? `实录 ${recording.done}/${recording.total}` : `配音 ${recCount}/${item.segments.length} 段`}
                    </span>
                  </div>
                  <a href={href('explainer', item.id)} style={{ fontWeight: 600, fontSize: 15 }}>
                    {item.title}
                  </a>
                  <span className="muted small">
                    {recording ? '真人轻录制' : item.delivery ? '已同步 · 中英双语' : item.mode === 'talking_head' ? '真人露脸' : '声音克隆'} · 更新于{' '}
                    {new Date(item.updatedAt).toLocaleString('zh-CN', { hour12: false })}
                  </span>
                  <div className="row wrap" style={{ marginTop: 'auto', justifyContent: 'space-between' }}>
                    <a className="btn small primary" href={href('explainer', item.id)}>
                      打开工坊
                    </a>
                    <button
                      type="button"
                      className="btn small ghost"
                      onClick={async () => {
                        if (!(await confirmAction(`删除口播项目「${item.title}」及其录制素材？`))) return;
                        try {
                          await explainerApi.remove(item.id);
                          reload();
                          toast('已删除', 'ok');
                        } catch (err) {
                          toast((err as Error).message, 'fail');
                        }
                      }}
                    >
                      删除
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}

function ExplainerWorkspace({ id }: { id: string }) {
  const toast = useToast();
  const { refresh: refreshJobs } = useJobs();
  const confirmAction = useConfirmAction();
  const [project, setDraftProject] = useState<ExplainerProject | null>(null);
  const live = project?.productionMode === 'live';
  const useAvatar = Boolean(project && !live);
  const voices = useAsync(() => useAvatar ? api.voices() : Promise.resolve([]), [useAvatar]);
  const characters = useAsync(() => useAvatar ? api.characters() : Promise.resolve([]), [useAvatar]);
  // 只有工作区发生编辑时才保存，单纯打开发布包不会更新口播项目的来源版本。
  const savedProject = useRef<ExplainerProject | null>(null);
  const setProject = useCallback((next: ExplainerProject) => {
    savedProject.current = next;
    setDraftProject(next);
  }, []);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState('');
  const [flowAutoRunning, setFlowAutoRunning] = useState(false);
  const [personalTakeInput, setPersonalTakeInput] = useState('');
  const scriptDirtyRef = useRef(false);
  const projectIdRef = useRef(id);
  projectIdRef.current = id;
  const [recordingSegId, setRecordingSegId] = useState<string | null>(null);
  const [mediaVersion, setMediaVersion] = useState(0);
  const [dragOverSegId, setDragOverSegId] = useState<string | null>(null);
  const [previewMedia, setPreviewMedia] = useState<{
    title: string;
    url: string;
    kind: 'video' | 'image';
    segId?: string;
    slot?: 'broll' | 'recording' | 'avatar-base';
  } | null>(null);
  const [chatcutStatus, setChatcutStatus] = useState<ChatCutStatus | null>(null);
  const [packSummary, setPackSummary] = useState<ExplainerPackSummary | null>(null);
  const [chatcutSyncResult, setChatcutSyncResult] = useState<ChatCutSendResult | null>(null);

  const [modelView, setModelView] = useState<ModelSettingsView | null>(null);
  const [synthOverwrite, setSynthOverwrite] = useState(false);
  const [synthResults, setSynthResults] = useState<SynthesizeVoiceItemResult[] | null>(null);
  const [synthJobId, setSynthJobId] = useState<string | null>(null);
  const [busyNotice, setBusyNotice] = useState('');
  const [autoDelivery, setAutoDelivery] = useState<Delivery>('pack');
  const [autoPresenter, setAutoPresenter] = useState(false);
  const [refreshGenerated, setRefreshGenerated] = useState(false);
  const [autoError, setAutoError] = useState('');
  const production = useProductionRun();

  const [avatarStatus, setAvatarStatus] = useState<ExplainerAvatarStatus | null>(null);
  const [avatarScope, setAvatarScope] = useState<ExplainerAvatarScope>('key_presenter');
  const [avatarModel, setAvatarModel] = useState<ExplainerAvatarModel>('local_musetalk');
  const [localAvatarOptions, setLocalAvatarOptions] = useState<LocalAvatarOptions>(DEFAULT_LOCAL_AVATAR);
  const isColabAvatarSelected = avatarModel === 'colab_latentsync';
  const isLocalLatentSyncSelected = avatarModel === 'local_latentsync';
  const isLocalAvatarSelected = avatarModel === 'local_musetalk' || isLocalLatentSyncSelected;
  const usesLatentSync = isLocalLatentSyncSelected || isColabAvatarSelected;
  const [checkingAvatarStatus, setCheckingAvatarStatus] = useState(false);
  const [colabCheckFailed, setColabCheckFailed] = useState(false);
  const [avatarRefresh, setAvatarRefresh] = useState(0);
  const refreshAvatarStatus = () => setAvatarRefresh((v) => v + 1);
  const [avatarPrompt, setAvatarPrompt] = useState('');
  const [avatarOverwrite, setAvatarOverwrite] = useState(false);
  const [avatarCameraOpen, setAvatarCameraOpen] = useState(false);
  const [avatarUploadError, setAvatarUploadError] = useState('');
  const [voiceReview, setVoiceReview] = useState<VoiceReview | null>(null);
  const [avatarCharId, setAvatarCharId] = useState('');
  const [avatarResults, setAvatarResults] = useState<GenerateAvatarItemResult[] | null>(null);
  const [avatarJobId, setAvatarJobId] = useState<string | null>(null);

  const loadChatCutStatus = useCallback(async () => {
    try {
      const st = await explainerApi.chatcutStatus();
      setChatcutStatus(st);
    } catch {
      setChatcutStatus(null);
    }
  }, []);

  const loadVoiceModel = useCallback(async () => {
    try {
      setModelView(await modelApi.get());
    } catch {
      setModelView(null);
    }
  }, []);

  const loadDetail = useCallback(async () => {
    try {
      const res = await explainerApi.detail(id);
      setProject(res.project);
      setPersonalTakeInput(res.project.personalTake || '');
      if (res.project.avatarModel) setAvatarModel(res.project.avatarModel);
      else setAvatarModel('local_musetalk');
      setLocalAvatarOptions(avatarTiming(res.project.localAvatarOptions ?? DEFAULT_LOCAL_AVATAR, res.project.presentationStyle === 'guided'));
      setAvatarPrompt(res.project.avatarPrompt || '');
      if (res.project.avatarCharacterId) setAvatarCharId(res.project.avatarCharacterId);
      setLoadError('');
    } catch (err) {
      setLoadError((err as Error).message);
    }
  }, [id, setProject]);

  useEffect(() => {
    setFlowAutoRunning(false);
    void loadDetail();
  }, [id, loadDetail]);

  const refreshFlowAutoProject = useCallback(async () => {
    const targetId = projectIdRef.current;
    if (scriptDirtyRef.current) return;
    try {
      const res = await explainerApi.detail(targetId);
      if (projectIdRef.current !== targetId || scriptDirtyRef.current) return;
      setProject(res.project);
      setPersonalTakeInput(res.project.personalTake || '');
      setMediaVersion((v) => v + 1);
      refreshJobs();
    } catch {
      // 后台轮询静默刷新失败时不替换整个页面，避免打断状态面板展示
    }
  }, [setProject, refreshJobs]);

  useEffect(() => {
    if (!project?.id || live) return;
    void loadChatCutStatus();
    void loadVoiceModel();
  }, [project?.id, live, loadChatCutStatus, loadVoiceModel]);

  const actionDisabled = Boolean(busy || flowAutoRunning);
  const actionDisabledReason = flowAutoRunning
    ? 'Google Flow 全自动制作进行中，请先停止或等待完成后再操作'
    : busy
      ? '当前有正在执行的任务，请稍候'
      : undefined;

  useEffect(() => {
    if (!previewMedia) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPreviewMedia(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [previewMedia]);
  const colab = avatarStatus?.colab;
  const colabReady = isColabReady(colab);
  const pauseColabChecks = isColabAvatarSelected && !colabReady && Boolean(busy);

  useEffect(() => {
    if (live || project?.id !== id || pauseColabChecks) return;
    const controller = new AbortController();
    let timer: number | undefined;

    async function check() {
      if (isColabAvatarSelected && document.hidden) {
        document.addEventListener('visibilitychange', check, { once: true });
        return;
      }
      setCheckingAvatarStatus(true);
      const status = await explainerApi.avatarStatus(isColabAvatarSelected, controller.signal).catch(() => null);
      if (controller.signal.aborted) return;
      setCheckingAvatarStatus(false);
      setAvatarStatus(status);
      setColabCheckFailed(isColabAvatarSelected && !status?.colab);
      if (!isColabAvatarSelected || isColabReady(status?.colab)) return;

      // 等本次检查完成后再计时，避免 CLI 连接慢时多个请求同时探测同一会话。
      const phase = status?.colab?.phase;
      const delay = phase === 'starting' ? 10_000 : phase === 'offline' ? 20_000 : 45_000;
      timer = window.setTimeout(check, delay);
    }

    void check();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', check);
    };
  }, [project?.id, id, live, isColabAvatarSelected, isLocalLatentSyncSelected, pauseColabChecks, avatarRefresh]);

  const chapterMap = useMemo(() => {
    return new Map((project?.chapters || []).map((c) => [c.id, c]));
  }, [project?.chapters]);

  const charactersWithPortrait = useMemo(
    () => (characters.data || []).filter((c) => Boolean(c.portrait)),
    [characters.data],
  );

  const avatarCandidates = useMemo(() => {
    return (project?.segments || []).filter((seg) => {
      if (seg.visualType === 'chapter_bumper') return false;
      if (avatarScope === 'key_presenter' && !isKeyPresenterVisual(seg)) return false;
      if (!seg.recordingAsset) return false;
      if (seg.recordingHasVideo && !avatarOverwrite) return false;
      return true;
    });
  }, [project?.segments, avatarScope, avatarOverwrite]);

  const flowSummary = useMemo(() => {
    if (!project || project.productionMode === 'live') return null;
    const wide = project.aspectRatio === '16:9' || (!project.aspectRatio && project.formatPreset === 'tutorial_16_9');
    if (!wide || !project.flowStudio) return null;
    return summarizeFlowStudio(project);
  }, [project]);

  const localFlowVoice = Boolean(!MANAGED && (project?.flowNativeVoice || (project?.flowStudio && project.voiceId)));
  const activeVoiceProfile = !localFlowVoice && modelView?.active.voice
    ? modelView.profiles.find((p) => p.id === modelView.active.voice && p.kind === 'voice')
    : undefined;

  if (loadError) return <ErrorBox error={loadError} onRetry={() => void loadDetail()} />;
  if (!project) return <Loading />;

  const activeProject = project;
  const scriptDirty = activeProject !== savedProject.current || personalTakeInput.trim() !== (activeProject.personalTake ?? '');
  scriptDirtyRef.current = scriptDirty;
  const isWide = activeProject.aspectRatio === '16:9' || (!activeProject.aspectRatio && activeProject.formatPreset === 'tutorial_16_9');
  const flowStudio = Boolean(!live && isWide && activeProject.flowStudio);
  const guided = isWide && (flowStudio || activeProject.presentationStyle === 'guided');
  const baseVoiceSpeed = voiceSpeed(activeVoiceProfile?.speedRatio, guided);
  const accent = activeProject.themeAccent ?? 'lime';
  const accentMeta = THEME_ACCENTS[accent];
  const screenWalkthroughSegs = activeProject.segments.filter((s) => s.visualType === 'screen_walkthrough');
  const walkthroughDoneCount = screenWalkthroughSegs.filter((s) => Boolean(s.brollAsset)).length;
  const selectedLocalVoice = activeProject.voiceId
    ? voices.data?.find((v) => v.id === activeProject.voiceId)
    : undefined;
  const lockedMix = flowMixLocked(activeProject);
  const voiceIssue = cloneVoiceIssue(selectedLocalVoice);
  const flowVoiceReady = Boolean(activeVoiceProfile || !voiceIssue);
  const unrecordedCount = activeProject.segments.filter((s) => !s.recordingAsset).length;
  const staleVoiceSegs = activeProject.segments.filter(s => isSegmentVoiceSpeedStale(s, activeVoiceProfile, guided));
  const outdatedAudio = activeProject.segments.filter(s => s.voiceProvider && s.recordingAsset &&
    (s.recordingOutdated || (guided && !s.speechCues?.length)));
  const outdatedManual = activeProject.segments.filter(s => !s.voiceProvider && s.recordingAsset && s.recordingOutdated);
  const previewAsset = activeProject.previewAsset;

  async function saveChanges(next: ExplainerProject, silent = false, manageBusy = true, expectedUpdatedAt = next.updatedAt) {
    if (next.productionMode === 'live') {
      const issue = liveDraftIssue(next.segments);
      if (issue) {
        toast(issue, 'fail');
        return null;
      }
    }
    if (manageBusy) setBusy('save');
    try {
      const nextIsWide = next.aspectRatio === '16:9' || (!next.aspectRatio && next.formatPreset === 'tutorial_16_9');
      const nextFlowStudio = Boolean(
        next.flowStudio
        && (next.productionMode ?? 'avatar') !== 'live'
        && nextIsWide
        && (next.presentationStyle ?? 'classic') === 'guided',
      );
      const saved = await explainerApi.update(activeProject.id, {
        expectedUpdatedAt,
        productionMode: next.productionMode ?? 'avatar',
        title: next.title,
        topic: next.topic,
        mode: next.mode,
        formatPreset: next.formatPreset,
        presentationStyle: nextFlowStudio ? 'guided' : (next.presentationStyle ?? 'classic'),
        flowStudio: nextFlowStudio,
        aspectRatio: next.aspectRatio,
        targetDuration: next.targetDuration,
        voiceId: next.voiceId || '',
        builtinVoice: next.builtinVoice,
        avatarModel,
        avatarPrompt: avatarPrompt.trim(),
        ...(isLocalAvatarSelected && { localAvatarOptions }),
        trimSilence: nextFlowStudio ? false : next.trimSilence,
        themeAccent: next.themeAccent,
        personalTake: personalTakeInput.trim(),
        chapters: next.chapters,
        segments: next.segments,
      });
      setProject(saved);
      if (!silent) toast(next.delivery ? '已保存项目草稿' : '已保存设置与脚本', 'ok');
      return saved;
    } catch (err) {
      toast((err as Error).message, 'fail');
      return null;
    } finally {
      if (manageBusy) setBusy('');
    }
  }

  async function openPublishCenter() {
    setBusy('publish');
    try {
      const local = activeProject.localAvatarOptions ?? DEFAULT_LOCAL_AVATAR;
      const changed = activeProject !== savedProject.current
        || personalTakeInput.trim() !== (activeProject.personalTake ?? '')
        || avatarModel !== (activeProject.avatarModel ?? 'local_musetalk')
        || avatarPrompt.trim() !== (activeProject.avatarPrompt ?? '')
        || (isLocalAvatarSelected && (local.enhance !== localAvatarOptions.enhance
          || local.shortenPauses !== localAvatarOptions.shortenPauses || local.tempo !== localAvatarOptions.tempo));
      if (changed && !await saveChanges(activeProject, true, false, activeProject.updatedAt)) return;
      const pack = await publishApi.createPack({ sourceKind: 'explainer', projectId: activeProject.id });
      go('publish', 'pack', pack.id);
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy('');
    }
  }

  async function saveMediaDraft() {
    if (!scriptDirty) return activeProject;
    const saved = await saveChanges(activeProject, true, false);
    if (saved) scriptDirtyRef.current = false;
    return saved;
  }

  async function changeProductionMode(next: ProductionMode) {
    if (busy || flowAutoRunning || recordingSegId || avatarCameraOpen) return;
    setBusy('mode');
    try {
      const saved = await saveChanges({ ...activeProject, productionMode: next }, true, false);
      if (saved && (saved.productionMode ?? 'avatar') !== next) toast('切换失败，请更新服务端后重试。', 'fail');
    } finally {
      setBusy('');
    }
  }

  function updateSegment(segId: string, patch: Partial<ExplainerSegment>) {
    const saved = savedProject.current?.segments.find(seg => seg.id === segId);
    if (patch.narration !== undefined && saved?.recordingAsset) {
      patch = { ...patch, recordingOutdated: saved.recordingOutdated || saved.narration !== patch.narration.trim() };
    }
    setDraftProject((curr) =>
      curr
        ? {
            ...curr,
            ...(curr.flowStudio && { previewAsset: undefined }),
            segments: curr.segments.map((s) => (s.id === segId ? { ...s, ...patch } : s)),
          }
        : curr,
    );
  }

  function changeStyle(style: PresentationStyle) {
    const nextGuided = style === 'guided';
    setDraftProject({
      ...activeProject,
      presentationStyle: style,
      flowStudio: nextGuided ? activeProject.flowStudio : false,
      trimSilence: nextGuided ? false : activeProject.trimSilence,
    });
    setLocalAvatarOptions(avatarTiming(localAvatarOptions, nextGuided));
  }

  async function toggleFlowStudio(next: boolean) {
    if (busy || flowAutoRunning || recordingSegId || avatarCameraOpen || live || !isWide) return;
    setBusy('flow-mode');
    try {
      const patched: ExplainerProject = {
        ...activeProject,
        flowStudio: next,
        ...(next ? { presentationStyle: 'guided', trimSilence: false } : {}),
      };
      if (next) setLocalAvatarOptions(avatarTiming(localAvatarOptions, true));
      const saved = await saveChanges(patched, true, false);
      if (!saved) return;
      if (Boolean(saved.flowStudio) !== next) {
        toast('切换 Flow 数字人模式失败，请更新服务端后重试。', 'fail');
        return;
      }
      toast(
        next
          ? '已开启 Flow 数字人模式（已切换为边操作边讲解）'
          : '已关闭 Flow 数字人模式，已恢复原有数字分身与原声导入',
        'ok',
      );
    } finally {
      setBusy('');
    }
  }

  async function handleUploadFlowShot(
    segId: string,
    shotId: string,
    file: File,
  ): Promise<{ ok: boolean; shot?: FlowShotClip; error?: string }> {
    const issue = flowShotFileIssue(file);
    if (issue) {
      toast(issue, 'fail');
      return { ok: false, error: issue };
    }
    setBusy(`flow-shot:${segId}:${shotId}`);
    setBusyNotice(`正在上传并对时短镜头 ${segId} · ${shotId}…`);
    try {
      if (scriptDirty) {
        const saved = await saveChanges(activeProject, true, false, activeProject.updatedAt);
        if (!saved) return { ok: false, error: '保存当前设置失败' };
      }
      const res = await explainerApi.uploadFlowShot(activeProject.id, segId, shotId, file);
      setProject(res.project);
      setMediaVersion((v) => v + 1);
      const warn = res.shot.alignment?.status === 'warning';
      toast(
        warn
          ? `已导入 ${shotId}（对时提醒：${res.shot.alignment?.message || `比例 ${res.shot.alignment?.ratio.toFixed(2)}×`}）`
          : `已导入并对时短镜头 ${shotId}`,
        warn ? 'info' : 'ok',
      );
      return { ok: true, shot: res.shot };
    } catch (err) {
      const message = (err as Error).message || '导入短镜头失败';
      toast(message, 'fail');
      return { ok: false, error: message };
    } finally {
      setBusy('');
      setBusyNotice('');
    }
  }

  async function handleBatchUploadFlowShots(
    items: Array<{ file: File; shot: FlowStudioPlannedShot; voiceStatus: 'ready' | 'missing' | 'outdated'; voiceIssue?: string }>,
    onProgress: (key: string, state: 'pending' | 'uploading' | 'aligned' | 'warning' | 'skipped' | 'error', detail?: string) => void,
  ) {
    setBusy('flow-batch');
    let okCount = 0;
    let warnCount = 0;
    let failCount = 0;
    try {
      if (scriptDirty) {
        setBusyNotice('正在保存当前设置…');
        const saved = await saveChanges(activeProject, true, false, activeProject.updatedAt);
        if (!saved) return;
      }
      const runnable = items.filter((item) => !flowShotFileIssue(item.file) && item.voiceStatus === 'ready');
      for (let i = 0; i < runnable.length; i += 1) {
        const { file, shot } = runnable[i];
        const key = `${shot.segId}:${shot.shotId}`;
        setBusyNotice(`正在批量回填并对时 ${i + 1}/${runnable.length}：${shot.fileName}…`);
        onProgress(key, 'uploading', '上传并对时校验中…');
        try {
          const res = await explainerApi.uploadFlowShot(activeProject.id, shot.segId, shot.shotId, file);
          setProject(res.project);
          setMediaVersion((v) => v + 1);
          const align = res.shot.alignment;
          if (align?.status === 'warning') {
            warnCount += 1;
            onProgress(key, 'warning', `比例 ${align.ratio.toFixed(2)}× · ${align.message || '请核对停顿节奏'}`);
          } else {
            okCount += 1;
            onProgress(
              key,
              'aligned',
              align ? `比例 ${align.ratio.toFixed(2)}× · 匹配 ${align.matchedCues}/${align.totalCues} 句` : '已对时',
            );
          }
        } catch (err) {
          failCount += 1;
          onProgress(key, 'error', (err as Error).message || '上传或对时失败');
        }
      }
      toast(
        `批量回填完成：已对时 ${okCount}${warnCount ? `，对时提醒 ${warnCount}` : ''}${failCount ? `，失败 ${failCount}` : ''}`,
        failCount > 0 && okCount + warnCount === 0 ? 'fail' : warnCount > 0 || failCount > 0 ? 'info' : 'ok',
      );
    } finally {
      setBusy('');
      setBusyNotice('');
    }
  }

  async function handleDeleteFlowShot(segId: string, shotId: string) {
    setBusy(`flow-del:${segId}:${shotId}`);
    try {
      if (!await saveMediaDraft()) return;
      const res = await explainerApi.deleteFlowShot(activeProject.id, segId, shotId);
      setProject(res.project);
      setMediaVersion((v) => v + 1);
      setPreviewMedia((curr) =>
        curr && curr.url.includes(`seg_${segId}_flow_${shotId}.mp4`) ? null : curr,
      );
      toast(`已删除短镜头 ${shotId}`, 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy('');
    }
  }

  async function importFlow(seg: ExplainerSegment, file: File) {
    if (!file.type.startsWith('video/')) return toast('请上传整段带声视频', 'fail');
    if (file.size > 40 * 1024 * 1024) return toast('视频不能超过 40 MB', 'fail');
    if (seg.recordingAsset && !await confirmAction(`替换「${seg.label}」的配音和视频？将使用导入视频的原声与全屏画面。`)) return;
    setBusy('flow');
    try {
      if (await saveChanges(activeProject, true, false, activeProject.updatedAt)) {
        const res = await explainerApi.uploadRecording(activeProject.id, seg.id, file, { fullScreen: true });
        setProject(res.project);
        setMediaVersion(v => v + 1);
        if (!res.uploaded.hasVideo) throw new Error('仅检测到音频，请检查视频轨道');
        toast('已导入视频，使用原声和全屏画面', 'ok');
      }
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy('');
    }
  }

  async function handleRegenerateScript() {
    const uploads = activeProject.segments.filter(seg => seg.brollAsset || (seg.recordingAsset && !seg.voiceProvider));
    const mediaNote = uploads.length
      ? `当前有 ${uploads.length} 段包含实录、Flow 视频或演示素材。只有编号相同的段落会沿用素材。段落被删除或重新编号后，原素材将不再出现在新稿中。台词变化后需核对并替换对应实录或 Flow 视频。`
      : '段落结构可能变化，台词改变后需要重新配音。';
    const liveNote = live ? '脚本与要点会重排，已录视频不会跟着改词。请核对新分镜和原声，必要时重录并重新合成。' : '';
    if (!(await confirmAction(`重新用 AI 生成口播稿？${liveNote}${live && !uploads.length ? '' : mediaNote}`))) return;
    setBusy('script');
    setBusyNotice('正在保存并调用文字模型重写全部段落口播稿与知识图谱，请稍候…');
    toast('已开始 AI 重写口播稿，请稍候…', 'info');
    try {
      if (!(await saveChanges(activeProject, true, false))) return;
      const updated = await explainerApi.generateScript(activeProject.id, {
        mode: activeProject.mode,
        targetDuration: activeProject.targetDuration,
        formatPreset: activeProject.formatPreset,
      }, activeProject.longForm);
      setProject(updated);
      if (updated.longFormIssue) toast(updated.longFormIssue, 'info');
      else toast(updated.scriptSource === 'ai' ? 'AI 已更新口播稿' : '文字模型未启用或调用失败，已按结构化模板更新', updated.scriptSource === 'ai' ? 'ok' : 'fail');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy('');
      setBusyNotice('');
    }
  }

  async function handlePolishTake(e: FormEvent) {
    e.preventDefault();
    if (!personalTakeInput.trim()) return;
    setBusy('polish');
    setBusyNotice('正在将你的真实实测融入脚本…');
    toast('正在融合你的真实体验…', 'info');
    try {
      if (!(await saveChanges(activeProject, true, false))) return;
      const updated = await explainerApi.polish(activeProject.id, personalTakeInput.trim());
      setProject(updated);
      toast('已将你的真实实测融入脚本', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy('');
      setBusyNotice('');
    }
  }

  async function handleSynthesizeVoice(singleSegIds?: string[]) {
    if (lockedMix) {
      toast('已锁定回填音轨，保留原有混音。', 'info');
      return;
    }
    if ((flowStudio || localFlowVoice) && !flowVoiceReady) {
      toast(localFlowVoice ? voiceIssue : '请先选择本地克隆音色，或在模型管理中启用自己的火山音色。', 'info');
      return;
    }
    const single = Boolean(singleSegIds?.length);
    const overwritten = activeProject.segments.filter(s => s.recordingAsset &&
      (single ? singleSegIds!.includes(s.id) : synthOverwrite));
    if (overwritten.some(s => !s.voiceProvider || s.recordingHasVideo) &&
        !await confirmAction(`重配并替换 ${overwritten.length} 段录音或视频？对应的旧实录和出镜视频将被移除，演示素材保留。`)) return;
    setBusy('synth');
    setBusyNotice('正在保存当前音色与台词配置…');
    toast(
      activeVoiceProfile
        ? `已开始使用「${activeVoiceProfile.name}」合成配音，请勿刷新页面`
        : '已开始逐段合成配音（首次加载本地模型约需 20~60 秒），请勿刷新页面',
      'info',
    );
    try {
      const saved = await saveChanges(activeProject, true, false);
      if (!saved) return;

      const targets = single
        ? saved.segments.filter((s) => singleSegIds!.includes(s.id))
        : synthOverwrite
          ? saved.segments
          : saved.segments.filter((s) => !s.recordingAsset);
      if (!targets.length) {
        toast(single ? '未找到对应段落' : '全部段落已有录制或配音；如需重配请勾选“重新合成已配音段落”', 'info');
        return;
      }

      const acc: SynthesizeVoiceItemResult[] = [];
      let latestProj = saved;
      let currentJobId: string | undefined;
      setSynthResults([]);
      setSynthJobId(null);

      for (let i = 0; i < targets.length; i += 1) {
        const seg = targets[i];
        setBusyNotice(`正在合成第 ${i + 1}/${targets.length} 段（${seg.label}）…`);
        try {
          const res = await explainerApi.synthesizeVoice(activeProject.id, {
            segIds: [seg.id],
            overwrite: single || synthOverwrite,
            ...(localFlowVoice && { strategy: 'local_only' }),
            expectedUpdatedAt: latestProj.updatedAt,
            ...(currentJobId && { jobId: currentJobId }),
            jobIndex: i + 1,
            jobTotal: targets.length,
            finalizeJob: i === targets.length - 1,
            priorFailed: acc.some((r) => r.status === 'failed'),
          });
          if (res.jobId) {
            currentJobId = res.jobId;
            setSynthJobId(res.jobId);
          }
          latestProj = res.project;
          setProject(res.project);
          setMediaVersion((v) => v + 1);
          const item = res.results[0] ?? { segId: seg.id, status: 'failed' as const, message: '未返回合成状态' };
          acc.push(item);
          setSynthResults([...acc]);
        } catch (segErr) {
          const msg = (segErr as Error).message || '合成请求失败';
          acc.push({ segId: seg.id, status: 'failed', message: msg });
          setSynthResults([...acc]);
          if (msg.includes('HTTP 404') || msg.includes('引擎未加载')) {
            toast(msg, 'fail', currentJobId ? href('jobs', currentJobId) : undefined);
            break;
          }
        }
      }

      setProject(latestProj);
      refreshJobs();
      const okCount = acc.filter((r) => r.status === 'ok').length;
      const failCount = acc.filter((r) => r.status === 'failed').length;
      const skipCount = acc.filter((r) => r.status === 'skipped').length;
      const jobLink = currentJobId ? href('jobs', currentJobId) : undefined;
      if (failCount > 0 && okCount === 0) {
        toast(
          `声音合成失败 ${failCount} 段：${acc.find((r) => r.status === 'failed')?.message || '请检查本地 TTS 或火山引擎配置'}`,
          'fail',
          jobLink,
        );
      } else {
        toast(
          `配音合成完成：成功 ${okCount} 段，跳过 ${skipCount} 段${failCount ? `，失败 ${failCount} 段` : ''}`,
          okCount > 0 ? 'ok' : 'info',
          jobLink,
        );
      }
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy('');
      setBusyNotice('');
    }
  }

  async function handleUploadRecording(segId: string, blob: Blob, goNext = false) {
    setBusy(`rec:${segId}`);
    try {
      const res = await explainerApi.uploadRecording(activeProject.id, segId, blob);
      setProject(res.project);
      setMediaVersion((v) => v + 1);
      toast('分段录制已保存', 'ok');
      if (goNext) {
        const idx = res.project.segments.findIndex((s) => s.id === segId);
        const nextSeg = res.project.segments[idx + 1];
        setRecordingSegId(nextSeg ? nextSeg.id : null);
      } else {
        setRecordingSegId(null);
      }
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy('');
    }
  }

  async function handleUploadBroll(segId: string, file: File) {
    setBusy(`broll:${segId}`);
    try {
      if ((live || flowStudio) && !await saveMediaDraft()) return;
      const res = await explainerApi.uploadBroll(activeProject.id, segId, file);
      setProject(res.project);
      const nextUrl = `${explainerApi.mediaUrl(activeProject.id, res.uploaded.asset)}?v=${mediaVersion + 1}&t=${Date.now()}`;
      setMediaVersion((v) => v + 1);
      setPreviewMedia((curr) =>
        curr && curr.segId === segId && curr.slot === 'broll'
          ? { ...curr, kind: res.uploaded.kind, url: nextUrl }
          : curr,
      );
      toast('演示 / 录屏素材已上传', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy('');
    }
  }

  async function handleDeleteMedia(segId: string, slot: 'recording' | 'broll') {
    setBusy(`del:${segId}`);
    try {
      if ((live || flowStudio) && !await saveMediaDraft()) return;
      const res = await explainerApi.deleteMedia(activeProject.id, segId, slot);
      setProject(res.project);
      setMediaVersion((v) => v + 1);
      setPreviewMedia((curr) => (curr && curr.segId === segId && curr.slot === slot ? null : curr));
      toast(slot === 'recording' ? '已清除本段录制/配音' : '已清除演示/录屏素材', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy('');
    }
  }

  const models = avatarStatus?.models?.length ? avatarStatus.models : AVATAR_FALLBACK_MODELS;
  // 旧服务也显示此选项和未就绪原因，避免选中它时下拉框错误显示 MuseTalk。
  const avatarModelsList = models.some((model) => model.id === 'local_latentsync') ? models : [...models, LOCAL_LATENTSYNC_MODEL];
  const localModelsList = avatarModelsList.filter((m) => m.provider === 'local');
  const colabModelsList = avatarModelsList.filter((m) => m.provider === 'colab');
  const cloudModelsList = avatarModelsList.filter((m) => m.provider === 'cloud');
  const activeAvatarModelSpec = avatarModelsList.find((m) => m.id === avatarModel) ?? avatarModelsList[0];
  const isFalAvatarSelected = !isLocalAvatarSelected && !isColabAvatarSelected;
  const hasAnyAvatarSource = Boolean(activeProject.avatarBaseVideoAsset || activeProject.avatarImageAsset);
  const colabStatusText = colab?.reason || (
    colabReady ? 'Colab 已连接，LatentSync 1.6 可以生成。'
      : colab?.phase === 'starting' ? 'Colab 已连接，LatentSync 1.6 正在初始化。'
      : colab?.phase === 'offline' ? '未找到 Colab 会话。'
      : colabCheckFailed || colab ? '暂时无法确认 LatentSync 状态，请检查服务连接。'
      : '正在检查 Colab 连接…'
  );
  const latentSyncIssue = isLocalLatentSyncSelected ? localLatentSyncIssue(avatarStatus, checkingAvatarStatus) : '';
  const avatarEngineReady = isLocalLatentSyncSelected
    ? !latentSyncIssue
    : isLocalAvatarSelected
      ? Boolean(avatarStatus?.local?.available)
      : isColabAvatarSelected ? colabReady && !checkingAvatarStatus : Boolean(avatarStatus?.configured);
  const avatarEngineIssue = avatarEngineReady ? '' : latentSyncIssue || (isLocalAvatarSelected
    ? avatarStatus?.local?.reason || '本机未检测到可用 MLX 环境，可改选其他引擎'
    : isColabAvatarSelected
      ? colabStatusText
      : '尚未配置 fal.ai 视频密钥，可使用本地 MuseTalk，或去「模型管理」添加 fal 密钥');
  const avatarSourceReady = usesLatentSync
    ? Boolean(activeProject.avatarBaseVideoAsset)
    : isLocalAvatarSelected ? hasAnyAvatarSource : Boolean(activeProject.avatarImageAsset);
  const missingAvatarSource = usesLatentSync
    ? 'LatentSync 需要动态底片，请录制或上传底片视频。'
    : isLocalAvatarSelected
      ? '请先在「数字分身出镜栏」录制动态底片或上传人像照'
      : '云端数字人需要静态人像照，请先上传人像照或拍照';
  const hasGlobalDefaultAvatar = avatarStatus?.local?.hasDefaultBaseVideo ||
    (!usesLatentSync && avatarStatus?.local?.hasDefaultPortrait);
  const avatarEstimateSec = estimateSourceSeconds(avatarCandidates);
  const avatarEstimateUsd = avatarEstimateSec * (activeAvatarModelSpec?.pricePerSecUsd ?? 0);
  const avatarImageUrl = activeProject.avatarImageAsset
    ? `${explainerApi.mediaUrl(activeProject.id, activeProject.avatarImageAsset)}?v=${mediaVersion}`
    : '';
  const avatarBaseVideoUrl = activeProject.avatarBaseVideoAsset
    ? `${explainerApi.mediaUrl(activeProject.id, activeProject.avatarBaseVideoAsset)}?v=${mediaVersion}`
    : '';

  async function handleProduce() {
    if (live || production.current || busy || recordingSegId) return;
    const controller = new AbortController();
    production.current = controller;
    setBusy('produce');
    setBusyNotice('保存当前设置与口播稿…');
    setAutoError('');
    try {
      const saved = await saveChanges(activeProject, true, false, activeProject.updatedAt);
      if (!saved) return;
      const result = await produceExplainer(explainerApi, saved, {
        destination: autoDelivery, refreshGenerated, signal: controller.signal, confirm: confirmAction,
        presenter: autoPresenter ? {
          model: activeAvatarModelSpec, scope: avatarScope, localAvatarOptions, prompt: avatarPrompt.trim(),
        } : undefined,
        progress: (message, current) => {
          setProject(current);
          setBusyNotice(message);
        },
      });
      if (!result) return;
      setProject(result.project);
      setPackSummary(result.pack);
      setChatcutSyncResult(result.chatcut ?? null);
      toast(result.notice, result.hasWarnings ? 'info' : 'ok');
    } catch (err) {
      setAutoError(productionError(err));
      await loadDetail();
    } finally {
      production.current = null;
      setRefreshGenerated(false);
      setBusy('');
      setBusyNotice('');
      setMediaVersion(v => v + 1);
      refreshJobs();
    }
  }

  async function handleUploadAvatarPortrait(blob: Blob) {
    setBusy('avatar-img');
    setBusyNotice('正在上传并标准化数字分身人像照…');
    try {
      const res = await explainerApi.uploadAvatarPortrait(activeProject.id, blob);
      setProject(res.project);
      setMediaVersion((v) => v + 1);
      setAvatarCameraOpen(false);
      toast(`分身形象已更新（${res.uploaded.width}×${res.uploaded.height}）`, 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy('');
      setBusyNotice('');
    }
  }

  async function handleUploadAvatarBaseVideo(blob: Blob, saveDefault = true) {
    function showError(message: string) {
      setAvatarUploadError(message);
      if (avatarCameraOpen) toast(message, 'fail');
    }
    if (blob.size > AVATAR_BASE_MAX_MB * 1024 * 1024) {
      showError(`文件大小为 ${(blob.size / 1024 / 1024).toFixed(1)} MB，超过 ${AVATAR_BASE_MAX_MB} MB 上限。请压缩后重新上传。`);
      return;
    }
    setAvatarUploadError('');
    setBusy('avatar-vid');
    setBusyNotice('正在上传底片、转换为 25 fps 并检测人脸…');
    try {
      const res = await explainerApi.uploadAvatarBaseVideo(activeProject.id, blob, saveDefault);
      setProject(res.project);
      const nextUrl = `${explainerApi.mediaUrl(activeProject.id, res.uploaded.asset)}?v=${mediaVersion + 1}&t=${Date.now()}`;
      setMediaVersion((v) => v + 1);
      setPreviewMedia((curr) => (curr && curr.slot === 'avatar-base' ? { ...curr, url: nextUrl } : curr));
      setAvatarCameraOpen(false);
      refreshAvatarStatus();
      toast(
        `动态底片已保存（${res.uploaded.durationSec}s · ${res.uploaded.width}×${res.uploaded.height}）${saveDefault ? '，并设为全局默认' : ''}`,
        'ok',
      );
    } catch (err) {
      showError((err as Error).message);
    } finally {
      setBusy('');
      setBusyNotice('');
    }
  }

  async function handleDeleteAvatarBaseVideo() {
    setBusy('avatar-vid-del');
    try {
      const res = await explainerApi.deleteAvatarBaseVideo(activeProject.id);
      setAvatarUploadError('');
      setProject(res.project);
      setMediaVersion((v) => v + 1);
      setPreviewMedia((curr) => (curr && curr.slot === 'avatar-base' ? null : curr));
      toast('已移除当前动态底片视频', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy('');
    }
  }

  async function handleSaveDefaultAvatar() {
    setBusy('avatar-def-save');
    try {
      await explainerApi.saveDefaultAvatar(activeProject.id);
      refreshAvatarStatus();
      toast('已设为我的全局默认分身，以后每期新建项目可一键套用', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy('');
    }
  }

  async function handleApplyDefaultAvatar() {
    setBusy('avatar-def-apply');
    setBusyNotice('正在套用你的全局默认分身…');
    try {
      const res = await explainerApi.applyDefaultAvatar(activeProject.id);
      setAvatarUploadError('');
      setProject(res.project);
      setMediaVersion((v) => v + 1);
      toast(
        res.applied.baseVideoAsset
          ? `已套用默认动态底片（${res.applied.baseVideoDurationSec ?? ''}s）`
          : '已套用默认分身人像照',
        'ok',
      );
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy('');
      setBusyNotice('');
    }
  }

  async function handleApplyCharacterAvatar() {
    if (!avatarCharId) {
      toast('请先选择一个带定妆照的角色', 'info');
      return;
    }
    setBusy('avatar-char');
    setBusyNotice('正在从资产库套用角色定妆照…');
    try {
      const res = await explainerApi.setAvatarFromCharacter(activeProject.id, avatarCharId);
      setProject(res.project);
      setMediaVersion((v) => v + 1);
      toast('已套用角色定妆照为分身形象', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy('');
      setBusyNotice('');
    }
  }

  async function handleDeleteAvatarPortrait() {
    setBusy('avatar-del');
    try {
      const res = await explainerApi.deleteAvatarPortrait(activeProject.id);
      setProject(res.project);
      toast('已移除当前分身人像照', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy('');
    }
  }

  async function handleGenerateAvatar(singleSegIds?: string[]) {
    if (!avatarSourceReady) {
      toast(missingAvatarSource, 'fail');
      return;
    }
    if (!avatarEngineReady) {
      toast(avatarEngineIssue, 'fail');
      return;
    }

    const initialTargetSegs = singleSegIds?.length
      ? activeProject.segments.filter((s) => singleSegIds.includes(s.id))
      : avatarCandidates;
    if (!initialTargetSegs.length) {
      toast('当前筛选范围内没有需要生成的段落（请先合成音频，或勾选「重新生成已有出镜视频的段落」）', 'info');
      return;
    }
    const noAudioSeg = initialTargetSegs.find((s) => !s.recordingAsset);
    if (noAudioSeg) {
      toast(`段落「${noAudioSeg.label}」还没有音频，请先合成声音后再生成数字分身`, 'fail');
      return;
    }

    const batchLocalOptions = isLocalAvatarSelected ? { ...localAvatarOptions } : undefined;
    setBusy('avatar-gen');
    setBusyNotice('正在逐段检查配音模型和语速…');
    try {
      // 先检查整个选择范围，再按用户的决定确定实际要生成的视频。
      const saved = await saveChanges(activeProject, true, false);
      if (!saved) return;
      const selection = initialTargetSegs.map(seg => seg.id);
      const outdated = saved.segments.find(seg => selection.includes(seg.id) && seg.recordingOutdated && !seg.voiceProvider);
      if (outdated) throw new Error(`「${outdated.label}」台词已改动，请先核对并替换实录`);
      const check = await explainerApi.checkVoice(saved, selection);
      void loadVoiceModel();
      const original = planAvatarBatch(initialTargetSegs);
      const refresh = planAvatarBatch(initialTargetSegs, check.mismatches);
      const describeBatch = (batch: ReturnType<typeof planAvatarBatch>) => {
        const duration = estimateSourceSeconds(batch.videos);
        const replaced = batch.videos.filter(seg => seg.recordingHasVideo).length;
        const added = batch.videos.length - replaced;
        const actions = [
          replaced && `重做 ${replaced} 段`,
          added && `新生成 ${added} 段`,
          batch.preservedCount && `保留 ${batch.preservedCount} 段已有视频`,
        ].filter(Boolean).join('，');
        const fee = isFalAvatarSelected
          ? `，视频费用约 $${(duration * (activeAvatarModelSpec?.pricePerSecUsd ?? 0.056)).toFixed(2)}` : '';
        return `${actions}。待生成视频的当前配音共约 ${duration.toFixed(1)} 秒${fee}。`;
      };
      let engineNotice = '';
      if (isColabAvatarSelected) {
        engineNotice = '将动态底片和待生成视频的配音上传至你本人的 Google Colab，使用 LatentSync 1.6，运行时消耗计算单元。' +
          '仅限合规且已获授权的素材，禁止制作深度伪造（deepfake）或冒充他人。';
      } else if (batchLocalOptions) {
        const needsDownload = !isLocalLatentSyncSelected && !avatarStatus?.local?.cached;
        if (needsDownload || initialTargetSegs.some(seg => seg.recordingHasVideo) || check.mismatches.length ||
            (isLocalLatentSyncSelected && initialTargetSegs.length > 1)) {
          engineNotice = `${AVATAR_MODEL_SHORT_LABELS[avatarModel]} · ${describeLocalAvatar(batchLocalOptions, isLocalLatentSyncSelected)}。` +
            (isLocalLatentSyncSelected ? '本地渲染较慢，建议先生成一段查看效果。' : '') +
            (needsDownload ? '首次使用将从 Hugging Face 下载约 1.8 GB 模型权重。' : '');
        }
      } else {
        engineNotice = `使用「${activeAvatarModelSpec.label}」生成视频，实际费用按生成时长计算。`;
      }

      setBusyNotice('');
      let plan = original;
      if (check.mismatches.length) {
        const decision = await new Promise<VoiceDecision>((resolve) => {
          setVoiceReview({
            check, segments: saved.segments.filter(seg => selection.includes(seg.id)), engineNotice,
            refreshSummary: describeBatch(refresh), keepSummary: describeBatch(original),
            refreshVideoCount: refresh.videos.length,
            choose: (choice) => { setVoiceReview(null); resolve(choice); },
          });
        });
        if (decision === 'cancel') return;
        if (decision === 'resynthesize') plan = refresh;
      } else if (engineNotice && !(await confirmAction(`确认生成数字分身视频？${describeBatch(original)}${engineNotice}`))) return;

      const targetIds = plan.videos.map(seg => seg.id);
      const toRefresh = plan.revoiceIds;
      const totalSec = estimateSourceSeconds(plan.videos);
      const ensureLength = (segments: ExplainerSegment[]) => {
        if (!usesLatentSync) return;
        const tooLong = segments.find(s => sourceAudioSeconds(s) > activeAvatarModelSpec.maxDurationSec);
        if (tooLong) throw new Error(`「${tooLong.label}」的原始配音超过 LatentSync 单段 ${activeAvatarModelSpec.maxDurationSec} 秒上限，请先拆分。`);
      };
      ensureLength(plan.videos.filter(seg => !toRefresh.includes(seg.id)));
      setBusyNotice(`正在准备生成 ${targetIds.length} 段数字分身…`);

      let latestProj = saved;
      for (const [index, segId] of toRefresh.entries()) {
        const seg = latestProj.segments.find(s => s.id === segId);
        if (!seg?.narration.trim()) throw new Error('待重配段落或台词缺失，已停止生成');
        setBusyNotice(`正在重配第 ${index + 1}/${toRefresh.length} 段（${seg.label}）…`);
        // 每个请求独立完成，某段失败即停止，避免未结束的任务和部分旧配音混入成片。
        const res = await explainerApi.synthesizeVoice(activeProject.id, {
          segIds: [segId], overwrite: true, expectedVoiceKey: check.key, expectedUpdatedAt: latestProj.updatedAt,
        });
        latestProj = res.project;
        setProject(latestProj);
        setMediaVersion(v => v + 1);
        refreshJobs();
        const item = res.results.find(r => r.segId === segId);
        if (item?.status !== 'ok') {
          throw new Error(`「${seg.label}」重配未完成，已停止生成。${item?.message || ''}`);
        }
      }
      if (toRefresh.length) {
        const verified = await explainerApi.checkVoice(latestProj, targetIds);
        if (verified.key !== check.key || verified.mismatches.length) {
          throw new Error('配音设置已变化或仍有不一致的段落，已停止生成，请重新检查');
        }
      }
      const targetSegs = targetIds.map(id => {
        const seg = latestProj.segments.find(s => s.id === id);
        if (!seg?.recordingAsset) throw new Error('段落或配音已变化，已停止生成，请刷新后重试');
        return seg;
      });
      ensureLength(targetSegs);
      if (toRefresh.length && isFalAvatarSelected && estimateSourceSeconds(targetSegs) > totalSec) {
        const cost = estimateSourceSeconds(targetSegs) * (activeAvatarModelSpec?.pricePerSecUsd ?? 0.056);
        if (!(await confirmAction(`重配后预计视频费用增加至 $${cost.toFixed(2)}，继续生成吗？已完成的配音会保留。`))) return;
      }

      const acc: GenerateAvatarItemResult[] = [];
      let currentJobId: string | undefined;
      setAvatarResults([]);
      setAvatarJobId(null);

      for (let i = 0; i < targetSegs.length; i += 1) {
        const seg = targetSegs[i];
        setBusyNotice(`正在使用 ${AVATAR_MODEL_SHORT_LABELS[avatarModel]} 生成第 ${i + 1}/${targetSegs.length} 段数字分身（${seg.label}）…`);
        try {
          const res = await explainerApi.generateAvatar(activeProject.id, {
            segIds: [seg.id],
            expectedUpdatedAt: latestProj.updatedAt,
            model: avatarModel,
            ...(batchLocalOptions && { localAvatarOptions: batchLocalOptions }),
            ...(isColabAvatarSelected && { colabConfirmed: true }),
            ...(isFalAvatarSelected && { prompt: avatarPrompt.trim() || undefined }),
            // 重配后只需补齐没有视频的段落，不沿用原来的整批覆盖开关。
            overwrite: !toRefresh.length && (Boolean(singleSegIds?.length) || avatarOverwrite),
            ...(currentJobId && { jobId: currentJobId }),
            jobIndex: i + 1,
            jobTotal: targetSegs.length,
            finalizeJob: i === targetSegs.length - 1,
            priorFailed: acc.some((r) => r.status === 'failed'),
          });
          if (res.jobId) {
            currentJobId = res.jobId;
            setAvatarJobId(res.jobId);
          }
          latestProj = res.project;
          setProject(res.project);
          setMediaVersion((v) => v + 1);
          const item = res.results[0] ?? { segId: seg.id, status: 'failed' as const, message: '未返回生成结果' };
          acc.push(item);
          setAvatarResults([...acc]);
          if (isColabAvatarSelected && item.status === 'failed') break;
        } catch (segErr) {
          const msg = usesLatentSync && (segErr as Error).name === 'TimeoutError'
            ? `等待${AVATAR_MODEL_SHORT_LABELS[avatarModel]} 返回超时。请先刷新项目，确认生成结果后再试。`
            : (segErr as Error).message || '数字分身生成失败';
          acc.push({ segId: seg.id, status: 'failed', message: msg });
          setAvatarResults([...acc]);
          if (isColabAvatarSelected || (isLocalLatentSyncSelected && (segErr as Error).name === 'TimeoutError')) break;
          if (msg.includes('模型管理') || msg.includes('预算') || msg.includes('HTTP 404')) {
            toast(msg, 'fail', currentJobId ? href('jobs', currentJobId) : undefined);
            break;
          }
        }
      }

      setProject(latestProj);
      refreshJobs();
      if (isLocalAvatarSelected || isColabAvatarSelected) {
        refreshAvatarStatus();
      }
      const okCount = acc.filter((r) => r.status === 'ok').length;
      const failCount = acc.filter((r) => r.status === 'failed').length;
      const jobLink = currentJobId ? href('jobs', currentJobId) : undefined;
      if (failCount > 0 && okCount === 0) {
        toast(`数字分身生成失败：${acc.find((r) => r.status === 'failed')?.message || '请稍后重试'}`, 'fail', jobLink);
      } else {
        toast(`数字分身生成完成：成功 ${okCount} 段${failCount ? `，失败 ${failCount} 段` : ''}`, okCount > 0 ? 'ok' : 'info', jobLink);
      }
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy('');
      setBusyNotice('');
    }
  }

  async function handleExportPack() {
    setBusy('pack');
    setBusyNotice(
      flowStudio
        ? '正在按分段配音对时并合成 16:9 Flow 数字人成片（flow_studio.mp4）…'
        : isWide
          ? '正在本地渲染 16:9 知识图谱、章节条与卡点音效素材包…'
          : '正在导出标准化 ChatCut / 剪映素材包…',
    );
    toast(flowStudio ? '正在合成 Flow 数字人成片，请稍候…' : '正在打包全部动效与音视频素材，请稍候…', 'info');
    try {
      const saved = await saveChanges(activeProject, true, false);
      if (!saved) return;
      if (saved.segments.some(s => s.recordingOutdated)) throw new Error('部分录音与当前台词或节奏不符，请先更新配音或实录。');
      const res = await explainerApi.exportPack(activeProject.id);
      setProject(res.project);
      setPackSummary(res.pack);
      setMediaVersion((v) => v + 1);
      toast(
        flowStudio
          ? 'Flow 数字人成片（flow_studio.mp4）与素材包已生成'
          : `素材包已生成（含 ${res.pack.recordedCount} 段干净口播与精剪提示词）`,
        'ok',
      );
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy('');
      setBusyNotice('');
    }
  }

  async function handleSendToChatCut() {
    setBusy('chatcut');
    setBusyNotice('正在渲染素材并向 ChatCut Desktop 自动装配 6 轨时间轴，请稍候…');
    toast('正在创建 ChatCut 工程并铺设轨道，请勿刷新页面…', 'info');
    try {
      const saved = await saveChanges(activeProject, true, false);
      if (!saved) return;
      if (saved.segments.some(s => s.recordingOutdated)) throw new Error('部分录音与当前台词或节奏不符，请先更新配音或实录。');
      const res = await explainerApi.sendToChatCut(activeProject.id);
      setProject(res.project);
      setPackSummary(res.pack);
      setChatcutSyncResult(res.chatcut);
      setMediaVersion((v) => v + 1);
      toast('已推送到 ChatCut Desktop 并自动装配 6 轨时间轴', 'ok');
      void loadChatCutStatus();
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy('');
      setBusyNotice('');
    }
  }

  async function handleOpenChatCutProject() {
    setBusy('chatcut-open');
    try {
      await explainerApi.openInChatCut(activeProject.id);
      toast('已在 ChatCut Desktop 打开对应工程', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy('');
    }
  }

  async function copyText(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast(`已复制${label}`, 'ok');
    } catch {
      toast(`复制${label}失败，请手动选中复制`, 'fail');
    }
  }

  const accentPicker = (
    <div className="row wrap">
      <span className="small muted">全片高亮色</span>
      {(Object.keys(THEME_ACCENTS) as ExplainerThemeAccent[]).map((key) => {
        const meta = THEME_ACCENTS[key];
        const active = accent === key;
        return (
          <button
            key={key}
            type="button"
            className={`explainer-accent-pill compact ${active ? 'active' : ''}`}
            style={{ '--pill-accent': meta.hex } as CSSProperties}
            aria-pressed={active}
            disabled={actionDisabled}
            onClick={() => setDraftProject({ ...activeProject, themeAccent: key })}
          >
            <span className="explainer-accent-dot" style={{ background: meta.hex }} />
            <span>{meta.label}</span>
          </button>
        );
      })}
    </div>
  );

  return (
    <div
      className="explainer stack"
      style={{ '--explainer-theme-accent': accentMeta.hex, '--explainer-theme-fg': accentMeta.fg } as CSSProperties}
    >
      <div className="page-head">
        <div>
          <a href={href('explainer')} className="small muted">
            ← 口播工坊
          </a>
          <h1>{activeProject.title}</h1>
          <div className="row wrap small muted" style={{ gap: 8 }}>
            <span className={`badge ${activeProject.delivery || activeProject.scriptSource === 'ai' ? 'ok' : 'warn'}`}>
              {activeProject.delivery ? '已同步' : activeProject.scriptSource === 'ai' ? 'AI 口播稿' : '结构化模板'}
            </span>
            <span className="chip">{isWide ? '16:9 横屏教程' : '9:16 竖屏口播'}</span>
            {flowStudio && <span className="badge ok">Flow 数字人</span>}
            <span className="row" style={{ gap: 5 }}>
              <span className="explainer-accent-dot" style={{ background: accentMeta.hex }} />
              {accentMeta.label}
            </span>
            {!activeProject.delivery && <>
              <span>· {live ? '真人轻录制' : activeProject.mode === 'talking_head' ? '真人露脸模式' : '声音克隆/纯配音模式'}</span>
              <span>· 目标 {activeProject.targetDuration}s</span>
            </>}
          </div>
        </div>
        <div className="row wrap">
          <button
            type="button"
            className="btn small"
            disabled={actionDisabled}
            title={actionDisabledReason}
            onClick={() => void saveChanges(activeProject)}
          >
            {busy === 'save' ? '保存中…' : '保存草稿'}
          </button>
          <button
            type="button"
            className="btn small"
            disabled={actionDisabled}
            title={actionDisabledReason}
            onClick={() => void handleRegenerateScript()}
          >
            {busy === 'script' ? '生成中…' : 'AI 重写口播稿'}
          </button>
          {!live && <>
          <button
            type="button"
            className="btn small"
            disabled={actionDisabled}
            title={actionDisabledReason}
            onClick={() => void handleExportPack()}
          >
            {busy === 'pack' ? '打包中…' : '导出 ChatCut/剪映素材包'}
          </button>
          <button
            type="button"
            className="btn small"
            disabled={actionDisabled}
            title={actionDisabledReason}
            onClick={() => void handleSendToChatCut()}
          >
            {busy === 'chatcut' ? '同步到 ChatCut…' : '发送到 ChatCut'}
          </button>
          </>}
          <button
            type="button"
            className="btn primary"
            disabled={Boolean(busy || flowAutoRunning || recordingSegId)}
            title={flowAutoRunning ? actionDisabledReason : recordingSegId ? '请先结束录制' : '保存当前编辑，前往发布中心设计封面和生成发布文案'}
            onClick={() => void openPublishCenter()}
          >
            {busy === 'publish' ? '正在打开发布包…' : '前往发布中心 →'}
          </button>
        </div>
      </div>

      {flowStudio && activeProject.delivery && (
        <ExplainerDelivery project={activeProject} dirty={scriptDirty} mediaVersion={mediaVersion} />
      )}

      {!live && (
        <ExplainerOpening
          key={activeProject.id + activeProject.segments.map(s => s.id).join(':')}
          project={activeProject}
          saved={savedProject.current}
          disabled={Boolean(actionDisabled || recordingSegId || avatarCameraOpen)}
          onDraft={next => { setDraftProject(next); setPackSummary(null); }}
        />
      )}

      {/* 全局设置 */}
      <ProductionModePicker value={activeProject.productionMode ?? 'avatar'}
        disabled={Boolean(busy || flowAutoRunning || recordingSegId || avatarCameraOpen)}
        onChange={next => void changeProductionMode(next)} />
      {!live && isWide && (
        <div className="card explainer-flow-mode-bar row wrap">
          <label className="check-opt">
            <input
              type="checkbox"
              checked={flowStudio}
              disabled={Boolean(busy || flowAutoRunning || recordingSegId || avatarCameraOpen)}
              onChange={(e) => void toggleFlowStudio(e.target.checked)}
            />
            <strong>Flow 数字人（16:9 边操作边讲解）</strong>
          </label>
          <span className={`badge ${flowStudio ? 'ok' : ''}`}>
            {flowStudio ? activeProject.delivery ? '已开启 · 本地音轨 + Flow 出镜' : activeProject.flowNativeVoice ? '已开启 · Flow 原声 + 演示配音' : '已开启 · 克隆配音 + Flow 出镜' : '未开启 · 默认数字分身 / 原声导入'}
          </span>
          <span className="muted small">
            {flowStudio
              ? '关闭后恢复原有自动数字人与整段原声导入，已有音轨与演示素材均保留。'
              : '开启后自动切换为「边操作边讲解」，支持短镜头提示词批量复制、确定文件名回填对时与合成 flow_studio.mp4。'}
          </span>
        </div>
      )}
      {flowAutoRunning && (
        <div className="explainer-busy-banner" role="status" aria-live="polite">
          <span className="badge job-running">Flow 全自动运行中</span>
          <span>自动制作中。如需编辑脚本、配音或手动导入镜头，请先点击下方「停止 / 暂停」。</span>
        </div>
      )}
      {busyNotice && (
        <div className="explainer-busy-banner" role="status" aria-live="polite">
          <span className="badge job-running">处理中</span>
          <span>{busyNotice}</span>
          {busy === 'produce' && (
            <button type="button" className="btn small" onClick={() => production.current?.abort()}>
              此步完成后停止
            </button>
          )}
        </div>
      )}
      {live && (
        <LiveRecordingRoom project={activeProject} dirty={scriptDirty}
          disabled={Boolean(busy && busy !== 'live')}
          onLock={locked => setBusy(locked ? 'live' : '')}
          beforeStart={saveMediaDraft}
          onProject={next => {
            setProject(next);
            setMediaVersion(v => v + 1);
            refreshJobs();
          }} />
      )}
      {flowStudio && <section className="card row wrap">
        {lockedMix ? <>
          <span className="badge ok">已锁定原音轨</span>
          {activeProject.voiceId && <strong>演示音色 · {selectedLocalVoice?.name || (voices.loading ? '读取中…' : '音色资产不可用')}</strong>}
          <span className="muted small">使用回填的分段混音。调整顺序、字幕和版式会保留原音轨。</span>
        </> : activeProject.flowNativeVoice ? <>
          <strong>演示音色 · {selectedLocalVoice?.name || (voices.loading ? '读取中…' : '音色资产不可用')}</strong>
          <span className="muted small">出镜使用 Flow 原声，演示使用本地克隆配音。出镜段的合成音仅用于对时。</span>
          {!voices.loading && voiceIssue && <span role="alert" className="small explainer-flow-warn-text">
            {voiceIssue}，请在<a href={href('assets', 'voices')}>资产库</a>检查原音色后刷新。
          </span>}
        </> : activeProject.delivery && !unrecordedCount ?
          <span>使用已回填的分段音轨。仅调整顺序和版式时，无需重新配音或生成出镜镜头。</span> :
          activeVoiceProfile ? <span>讲解声音 · {activeVoiceProfile.name}（火山配音，合成会消耗额度）</span> :
          <Field label="讲解声音" size="md" hint="选择本地克隆音色，或在模型管理中启用火山配音">
            <select disabled={actionDisabled} value={selectedLocalVoice?.mode === 'clone' ? selectedLocalVoice.id : ''}
              onChange={e => setDraftProject({ ...activeProject, voiceId: e.target.value || undefined, previewAsset: undefined })}>
              <option value="" disabled={localFlowVoice}>{localFlowVoice && !selectedLocalVoice ? '音色不可用，请重新选择' : '选择克隆音色'}</option>
              {voices.data?.filter(v => v.mode === 'clone').map(v => {
                const issue = cloneVoiceIssue(v);
                return <option key={v.id} value={v.id} disabled={Boolean(issue)}>{v.name}{issue && ` · ${issue}`}</option>;
              })}
            </select>
          </Field>}
      </section>}
      {flowStudio && flowSummary && (
        <ExplainerFlowStudio
          project={activeProject}
          summary={flowSummary}
          mediaVersion={mediaVersion}
          busy={busy}
          disabled={Boolean(busy || flowAutoRunning || recordingSegId)}
          disabledReason={flowAutoRunning ? actionDisabledReason : recordingSegId ? '请先结束录制' : actionDisabledReason}
          otherBusy={Boolean(busy || recordingSegId)}
          scriptDirty={scriptDirty}
          voiceReady={flowVoiceReady}
          beforeAutoStart={saveMediaDraft}
          onAutoRunningChange={setFlowAutoRunning}
          onRefreshProject={refreshFlowAutoProject}
          onCopy={(text, label) => void copyText(text, label)}
          onSynthesizeVoice={(segIds) => void handleSynthesizeVoice(segIds)}
          onUpdateSegment={updateSegment}
          onBroll={handleUploadBroll}
          onUploadShot={handleUploadFlowShot}
          onDeleteShot={handleDeleteFlowShot}
          onBatchUpload={handleBatchUploadFlowShots}
          onExportPack={() => void handleExportPack()}
          onPreview={(media) => setPreviewMedia(media)}
        />
      )}
      {!live && isWide && !flowStudio && (
        <section className="card stack tight explainer-auto">
          <div className="row wrap">
            <h2>自动制作</h2>
            <span className="muted small">当前稿件 → 配音 → {autoPresenter && '分身 → '}画面与字幕 → {autoDelivery === 'chatcut' ? 'ChatCut 工程' : '素材包'}</span>
          </div>
          <div className="form-row">
            <PresentationField value={activeProject.presentationStyle} disabled={actionDisabled} onChange={changeStyle} />
            <Field label="交付到" size="sm">
              <select value={autoDelivery} disabled={actionDisabled} onChange={e => setAutoDelivery(e.target.value as Delivery)}>
                <option value="pack">{guided ? '预览 MP4 和素材包' : '本地素材包'}</option>
                <option value="chatcut">ChatCut 新工程</option>
              </select>
            </Field>
            <label className="check-opt small">
              <input type="checkbox" disabled={actionDisabled} checked={autoPresenter} onChange={e => setAutoPresenter(e.target.checked)} />
              补齐分身 · {AVATAR_MODEL_SHORT_LABELS[avatarModel]}
            </label>
            <label className="check-opt small">
              <input type="checkbox" disabled={actionDisabled} checked={refreshGenerated} onChange={e => setRefreshGenerated(e.target.checked)} />
              更新失效配音并移除对应旧分身
            </label>
            <button type="button" className="btn primary"
              disabled={Boolean(busy || recordingSegId || outdatedManual.length || (autoPresenter && (!avatarSourceReady || !avatarEngineReady)))}
              onClick={() => void handleProduce()}>
              {busy === 'produce' ? '制作中…' : '按当前稿一键制作'}
            </button>
          </div>
          {guided && (
            <p className="small">
              按提问、操作和回应分句，给观众留出看结果的时间。火山配音基准最高 1.05×，自动保留停顿。切换风格后可用“AI 重写口播稿”重排内容。
            </p>
          )}
          <p className="muted small">
            只补齐缺失素材，保留实录和已上传的画面。无录屏时用图卡说明。选用火山时会上传台词，可能消耗额度。请保持页面打开，中断后可继续。
          </p>
          {outdatedManual.length > 0 && (
            <div className="error-box" role="alert">
              {outdatedManual.map(seg => `「${seg.label}」`).join('、')}的台词已变更。请先替换对应实录或 Flow 视频，自动制作会保留手动上传的声音。
            </div>
          )}
          {autoPresenter && (
            <p className="small">
              {!avatarSourceReady ? missingAvatarSource : !avatarEngineReady ? avatarEngineIssue :
                `按下方分身设置生成${avatarScope === 'key_presenter' ? '主出镜段' : '全部非章节卡段'}。${
                  isFalAvatarSelected ? '会上传人像和配音，按秒计费，生成前确认费用。' :
                  isColabAvatarSelected ? '会上传底片和配音，运行前确认使用 Colab 计算单元。' : '使用本机算力，首次可能下载模型。'}`}
            </p>
          )}
          {autoError && <div className="error-box" role="alert">{autoError}</div>}
          {(activeProject.lastPackExportedAt || previewAsset) && (
            <div className="row wrap">
              {previewAsset && <>
                <button className="btn small" type="button" disabled={actionDisabled} onClick={() => setPreviewMedia({
                  title: '上次导出的预览', kind: 'video', url: `${explainerApi.mediaUrl(id, previewAsset)}?v=${mediaVersion}`,
                })}>播放上次预览</button>
                <a className="btn small" href={explainerApi.mediaUrl(id, previewAsset, true)}>下载预览 MP4</a>
              </>}
              <a className="btn small" href={explainerApi.mediaUrl(id, 'chatcut_pack.zip', true)}>下载上次素材包</a>
              {activeProject.chatcutProjectId && <button type="button" className="btn small" disabled={actionDisabled}
                onClick={() => void handleOpenChatCutProject()}>打开 ChatCut 工程</button>}
            </div>
          )}
        </section>
      )}
      <div className="stack" inert={busy === 'produce' || busy === 'mode' || (live && Boolean(busy)) || flowAutoRunning}>
      <section className="card stack">
        {live && <h2>脚本与分镜</h2>}
        <div className="form-grid cols-3">
          <Field size="full" label="作品标题">
            <input
              maxLength={80}
              value={activeProject.title}
              onChange={(e) => setDraftProject({ ...activeProject, title: e.target.value })}
            />
          </Field>
          {live && isWide && <PresentationField value={activeProject.presentationStyle} disabled={actionDisabled} onChange={changeStyle} />}
          {!live && !flowStudio && <>
          <Field size="full" label="出镜模式">
            <select
              value={activeProject.mode}
              onChange={(e) => setDraftProject({ ...activeProject, mode: e.target.value as ExplainerMode })}
            >
              <option value="talking_head">真人露脸 + 演示/图谱</option>
              <option value="voice_clone">声音克隆 + 数字分身 / 纯配音</option>
            </select>
          </Field>
          <Field size="full" label="本地声音克隆 / 兜底音色" hint="未实录段落合成时优先使用">
            <select
              value={activeProject.voiceId ? `asset:${activeProject.voiceId}` : `builtin:${activeProject.builtinVoice || 'Vivian'}`}
              onChange={(e) => {
                const v = e.target.value;
                if (v.startsWith('asset:')) {
                  setDraftProject({ ...activeProject, voiceId: v.slice(6) });
                } else {
                  setDraftProject({ ...activeProject, voiceId: undefined, builtinVoice: v.slice(8) });
                }
              }}
            >
              {voices.data?.map((v) => (
                <option key={v.id} value={`asset:${v.id}`}>
                  资产库：{v.name}（{v.mode === 'clone' ? '克隆声线' : v.voice}）
                </option>
              ))}
              {BUILTIN_VOICE_OPTIONS.map((name) => (
                <option key={name} value={`builtin:${name}`}>
                  内置音色：{name}
                </option>
              ))}
            </select>
          </Field>
          </>}
        </div>

        <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          {accentPicker}
          {!live && <div className="row wrap">
            <label className="check-opt">
              <input
                type="checkbox"
                checked={!guided && activeProject.trimSilence}
                disabled={guided || actionDisabled}
                onChange={(e) => setDraftProject({ ...activeProject, trimSilence: e.target.checked })}
              />
              导出素材包时自动裁切长停顿
            </label>
          </div>}
        </div>
      </section>

      {/* 声音克隆配音栏（跟随模型管理选定声音模型） */}
      {!live && <>
      {!lockedMix && <section className="card stack explainer-voice-card">
        <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <div className="stack tight">
            <div className="row wrap" style={{ gap: 8 }}>
              <h2>{flowStudio && activeProject.flowNativeVoice ? '演示配音与出镜对时' : '声音克隆配音栏'}</h2>
              <span className="badge ok">
                {activeVoiceProfile
                  ? `当前声音模型：${activeVoiceProfile.name}${activeVoiceProfile.speakerId ? `（${activeVoiceProfile.speakerId}）` : ''} · ${guided ? '基准 ' : ''}${baseVoiceSpeed}×`
                  : '当前声音模型：本地 Qwen3-TTS（免费离线）'}
              </span>
            </div>
            <div className="row wrap small muted" style={{ gap: 10 }}>
              {activeVoiceProfile ? (
                <span>
                  模型标识：<code>{activeVoiceProfile.model}</code>
                  {activeVoiceProfile.appIdMasked ? ` · AppID ${activeVoiceProfile.appIdMasked}` : ''}
                </span>
              ) : (
                <span>
                  当前本地音色：
                  <strong style={{ color: 'var(--text-primary)' }}>
                    {selectedLocalVoice
                      ? `${selectedLocalVoice.name}（${selectedLocalVoice.mode === 'clone' ? 'Qwen3-TTS 克隆声线' : selectedLocalVoice.voice}）`
                      : flowStudio ? voices.loading ? '读取中…' : activeProject.voiceId ? '音色不可用' : '尚未选择'
                        : `内置音色 ${activeProject.builtinVoice || 'Vivian'}`}
                  </strong>
                </span>
              )}
              <a href={href('assets', 'voices')}>去资产库管理音色 →</a>
              {!localFlowVoice && <a href={href('models')}>去模型管理切换声音模型 →</a>}
            </div>
          </div>

          <div className="row wrap">
            <label className="check-opt small">
              <input
                type="checkbox"
                checked={synthOverwrite}
                disabled={Boolean(busy)}
                onChange={(e) => setSynthOverwrite(e.target.checked)}
              />
              重新合成已配音段落
            </label>
            <span className="muted small explainer-num">
              待配音 {unrecordedCount}/{activeProject.segments.length} 段
            </span>
            {staleVoiceSegs.length > 0 && activeVoiceProfile && (
              <>
                <span className="badge warn">有 {staleVoiceSegs.length} 段旧语速配音</span>
                <button
                  type="button"
                  className="btn small"
                  disabled={Boolean(busy)}
                  onClick={() => void handleSynthesizeVoice(staleVoiceSegs.map((s) => s.id))}
                >
                  按 {baseVoiceSpeed}× 重合成旧语速段
                </button>
              </>
            )}
            {outdatedAudio.length > 0 && (
              <button type="button" className="btn small" disabled={actionDisabled}
                onClick={() => void handleSynthesizeVoice(outdatedAudio.map(seg => seg.id))}>
                重配旧稿或旧节奏段（{outdatedAudio.length}）
              </button>
            )}
            <button
              type="button"
              className="btn primary"
              disabled={Boolean(busy) || (flowStudio && !flowVoiceReady)}
              onClick={() => void handleSynthesizeVoice()}
            >
              {busy === 'synth' ? '正在合成配音…' : synthOverwrite ? '重合成全部配音' : '为未录段合成声音'}
            </button>
          </div>
        </div>

        {synthResults && synthResults.length > 0 && (
          <div className="explainer-synth-results">
            {synthResults.map((item) => {
              const seg = activeProject.segments.find((s) => s.id === item.segId);
              const label = seg?.label || item.segId;
              const badgeCls = item.status === 'ok' ? 'ok' : item.status === 'failed' ? 'fail' : 'warn';
              const providerText =
                item.provider === 'local' ? '本地克隆' : item.provider === 'volcengine' ? '火山引擎' : '';
              return (
                <div key={item.segId} className="explainer-synth-row small">
                  <span className={`badge ${badgeCls}`}>
                    {item.status === 'ok' ? '已合成' : item.status === 'failed' ? '失败' : '跳过'}
                  </span>
                  <span>{label}</span>
                  {providerText && <span className="chip">{providerText}</span>}
                  {typeof item.durationSec === 'number' && (
                    <span className="muted explainer-num">{item.durationSec.toFixed(1)}s</span>
                  )}
                  {item.message && <span className="muted">{item.message}</span>}
                </div>
              );
            })}
            {synthJobId && (
              <div className="explainer-synth-row small">
                <a className="small" href={href('jobs', synthJobId)}>查看任务日志 →</a>
              </div>
            )}
          </div>
        )}
      </section>}

      {/* 数字分身出镜栏 */}
      {flowStudio ? (
        <section className="card explainer-flow-avatar-disabled stack tight">
          <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <div className="row wrap" style={{ gap: 8 }}>
              <h2>数字分身出镜栏</h2>
              <span className="badge warn">已禁用自动数字人覆盖</span>
            </div>
            <button
              type="button"
              className="btn small"
              disabled={Boolean(busy || recordingSegId || avatarCameraOpen)}
              onClick={() => void toggleFlowStudio(false)}
            >
              关闭 Flow 数字人以恢复旧模式
            </button>
          </div>
          <p className="muted small">
            {activeProject.delivery
              ? '当前项目沿用分段混音。在「开场与互动」中调整顺序后，可在「Flow 数字人工作区」重新合成。'
              : activeProject.flowNativeVoice
                ? '请在「Flow 数字人工作区」导入带原声的出镜镜头。演示段使用本地克隆配音。'
                : '成片使用上方的克隆配音。请在「Flow 数字人工作区」自动生成或手动导入出镜镜头。'}
          </p>
        </section>
      ) : (
      <section className="card stack explainer-avatar-card">
        <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <div className="stack tight">
            <div className="row wrap" style={{ gap: 8 }}>
              <h2>数字分身出镜栏</h2>
              {isLocalLatentSyncSelected && (
                <span className={`badge ${avatarEngineReady ? 'ok' : 'warn'}`}>
                  本地 LatentSync · {checkingAvatarStatus ? '检查中' : avatarEngineReady ? '权重已就绪' : '未就绪'}
                </span>
              )}
              {avatarModel === 'local_musetalk' && (
                <span className={`badge ${avatarStatus?.local?.available ? 'ok' : 'warn'}`}>
                  {avatarStatus?.local?.available
                    ? `本地 MuseTalk MLX 已就绪 · 免费 ($0) · ${avatarStatus.local.cached ? '权重已缓存' : '首次自动下载 ~1.8GB'}`
                    : avatarStatus?.local?.reason || '本地 MLX 未就绪'}
                </span>
              )}
              {isFalAvatarSelected && (
                <span className={`badge ${avatarStatus?.configured ? 'ok' : ''}`}>
                  {avatarStatus?.configured
                    ? `云端备选：${avatarStatus.providerLabel || 'fal.ai'} 已就绪`
                    : '云端备选：未配置 fal.ai'}
                </span>
              )}
            </div>
            <div className="row wrap small muted" style={{ gap: 10 }}>
              <span>可录制最长 {AVATAR_BASE_MAX_SECONDS} 秒的底片。上传文件限 {AVATAR_BASE_MAX_MB} MB，较长视频只保留前 {AVATAR_BASE_MAX_SECONDS} 秒。设为全局默认后可跨项目复用。</span>
              {isFalAvatarSelected && !avatarStatus?.configured && <a href={href('models')}>去模型管理配置 fal 视频模型 →</a>}
            </div>
          </div>
          <div className="row wrap">
            {hasGlobalDefaultAvatar && !activeProject.avatarBaseVideoAsset && (
              <button
                type="button"
                className="btn small primary"
                disabled={Boolean(busy)}
                onClick={() => void handleApplyDefaultAvatar()}
              >
                {busy === 'avatar-def-apply' ? '套用中…' : '✨ 套用我的默认分身（免重录）'}
              </button>
            )}
            {hasAnyAvatarSource && (!usesLatentSync || activeProject.avatarBaseVideoAsset) && (
              <button
                type="button"
                className="btn small"
                disabled={Boolean(busy)}
                onClick={() => void handleSaveDefaultAvatar()}
              >
                {busy === 'avatar-def-save' ? '保存中…' : '设为全局默认'}
              </button>
            )}
            {activeProject.avatarBaseVideoAsset && (
              <button
                type="button"
                className="btn small danger ghost"
                disabled={Boolean(busy)}
                onClick={() => void handleDeleteAvatarBaseVideo()}
              >
                移除底片视频
              </button>
            )}
            {!usesLatentSync && activeProject.avatarImageAsset && (
              <button
                type="button"
                className="btn small danger ghost"
                disabled={Boolean(busy)}
                onClick={() => void handleDeleteAvatarPortrait()}
              >
                移除人像照
              </button>
            )}
          </div>
        </div>

        <div className="explainer-avatar-grid">
          <div className="explainer-avatar-preview-col stack tight">
            {avatarBaseVideoUrl ? (
              <div className="explainer-avatar-thumb-wrap">
                <video
                  key={avatarBaseVideoUrl}
                  className="explainer-avatar-thumb"
                  src={avatarBaseVideoUrl}
                  autoPlay
                  loop
                  muted
                  playsInline
                  style={{ cursor: 'pointer' }}
                  title="点击放大预览动态底片"
                  onClick={() =>
                    setPreviewMedia({
                      title: '数字分身动态底片预览',
                      url: avatarBaseVideoUrl,
                      kind: 'video',
                      slot: 'avatar-base',
                    })
                  }
                />
                <span className="explainer-avatar-kind-tag video">
                  动态底片 · {activeProject.avatarBaseVideoDurationSec ?? ''}s（推荐）
                </span>
              </div>
            ) : !usesLatentSync && avatarImageUrl ? (
              <div className="explainer-avatar-thumb-wrap">
                <img
                  key={avatarImageUrl}
                  className="explainer-avatar-thumb"
                  src={avatarImageUrl}
                  alt="当前数字分身人像照"
                />
                <span className="explainer-avatar-kind-tag">静态人像照</span>
              </div>
            ) : (
              <div className="explainer-avatar-placeholder muted small">
                {usesLatentSync ? '尚未设置底片视频' : '尚未设置底片或人像照'}
                <br />
                （可录制最长 {AVATAR_BASE_MAX_SECONDS} 秒的底片）
              </div>
            )}
            <div className="row wrap">
              <button
                type="button"
                className="btn small primary"
                disabled={actionDisabled}
                title={actionDisabled ? actionDisabledReason : undefined}
                onClick={() => setAvatarCameraOpen((v) => !v)}
              >
                {avatarCameraOpen ? '关闭录制' : usesLatentSync ? '录制底片' : '🎥 录制底片 / 拍照'}
              </button>
              <FilePickerButton
                accept="video/mp4,video/quicktime,video/webm"
                disabled={actionDisabled}
                disabledReason={actionDisabledReason}
                onFile={(file) => void handleUploadAvatarBaseVideo(file, true)}
              >
                  {busy === 'avatar-vid' ? '处理中…' : activeProject.avatarBaseVideoAsset ? '更换底片视频' : '上传底片视频'}
              </FilePickerButton>
              {!usesLatentSync && (
                <FilePickerButton
                  accept="image/png,image/jpeg,image/webp"
                  disabled={actionDisabled}
                  disabledReason={actionDisabledReason}
                  onFile={(file) => void handleUploadAvatarPortrait(file)}
                >
                  {busy === 'avatar-img' ? '上传中…' : '上传人像照'}
                </FilePickerButton>
              )}
            </div>
            <p className="muted small">可将 Google Flow 生成的人像照设为全局默认。选择可灵或 OmniHuman 后，照片配合配音就能生成动作，无需循环底片。Flow 视频可当底片，也可在段落中手动导入并保留原声。</p>
            {avatarUploadError && (
              <div className="error-box" role="alert">
                底片上传失败。{avatarUploadError}
                {activeProject.avatarBaseVideoAsset && <div>预览仍显示原底片。</div>}
              </div>
            )}
            {!usesLatentSync && charactersWithPortrait.length > 0 && (
              <div className="row wrap" style={{ alignItems: 'center' }}>
                <select
                  value={avatarCharId}
                  disabled={Boolean(busy)}
                  onChange={(e) => setAvatarCharId(e.target.value)}
                  style={{ flex: 1, minWidth: 130 }}
                >
                  <option value="">从角色库选定妆照…</option>
                  {charactersWithPortrait.map((ch) => (
                    <option key={ch.id} value={ch.id}>
                      角色：{ch.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="btn small"
                  disabled={!avatarCharId || Boolean(busy)}
                  onClick={() => void handleApplyCharacterAvatar()}
                >
                  套用角色
                </button>
              </div>
            )}
            {!avatarSourceReady && <span className="small">{missingAvatarSource}</span>}
          </div>

          <div className="stack grow" style={{ justifyContent: 'space-between' }}>
            <div className="form-grid cols-2">
              <Field size="full" label="分身生成方式" hint={activeAvatarModelSpec?.description}>
                <select
                  value={avatarModel}
                  disabled={Boolean(busy)}
                  onChange={(e) => setAvatarModel(e.target.value as ExplainerAvatarModel)}
                >
                  <optgroup label="本地免费（Apple Silicon MLX · $0）">
                    {localModelsList.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label}
                      </option>
                    ))}
                  </optgroup>
                  <optgroup label="Google Colab（消耗计算单元）">
                    {colabModelsList.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label}
                      </option>
                    ))}
                  </optgroup>
                  <optgroup label="照片和配音驱动（fal.ai · 按秒计费）">
                    {cloudModelsList.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label} · ${m.pricePerSecUsd}/s
                      </option>
                    ))}
                  </optgroup>
                </select>
              </Field>
              <Field size="full" label="生成出镜段落范围" hint="图谱与录屏段可留画中画，只生成主出镜段最快出片">
                <select
                  value={avatarScope}
                  disabled={Boolean(busy)}
                  onChange={(e) => setAvatarScope(e.target.value as ExplainerAvatarScope)}
                >
                  <option value="key_presenter">仅主出镜段（开场 / 分屏大纲 / 结尾）</option>
                  <option value="all_on_camera">全部非黑卡段（含图谱与录屏左下角圆形画中画）</option>
                </select>
              </Field>
            </div>

            {latentSyncIssue && (
              <div className="row wrap small">
                <span role="status">{latentSyncIssue}</span>
                <button type="button" className="btn small" disabled={actionDisabled || checkingAvatarStatus} onClick={refreshAvatarStatus}>
                  重新检查本机环境
                </button>
              </div>
            )}

            {isLocalAvatarSelected && (
              <LocalAvatarControls
                latentSync={isLocalLatentSyncSelected}
                guided={guided}
                options={localAvatarOptions}
                onChange={setLocalAvatarOptions}
                disabled={actionDisabled}
              />
            )}

            {isColabAvatarSelected && (
              <div className="stack tight small">
                <div className="row wrap">
                  <span role="status" className={colabReady ? 'badge ok' : 'small'}>{colabStatusText}</span>
                  <button
                    type="button"
                    className="btn small"
                    disabled={Boolean(busy) || checkingAvatarStatus}
                    onClick={refreshAvatarStatus}
                  >
                    刷新连接状态
                  </button>
                </div>
                <span className="muted">
                  {colab?.phase === 'offline' && <>若尚未启动，请在 <code>server/</code> 目录运行 <code>npm run colab:start</code>。</>}
                  {!colabReady && !pauseColabChecks && '页面会自动检查进度。'}
                  {(colabReady || colab?.phase === 'starting') && <>用完请在 <code>server/</code> 目录运行 <code>npm run colab:stop</code> 释放 GPU。</>}
                </span>
              </div>
            )}

            {isFalAvatarSelected && (
              <Field size="full" label="云端表情神态提示词（可选，英文/短句效果更佳）">
                <input
                  maxLength={300}
                  placeholder="例如：Natural tech host speaking warmly, subtle hand gestures, steady eye contact"
                  value={avatarPrompt}
                  disabled={Boolean(busy)}
                  onChange={(e) => setAvatarPrompt(e.target.value)}
                />
              </Field>
            )}

            <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <label className="check-opt small">
                <input
                  type="checkbox"
                  checked={avatarOverwrite}
                  disabled={Boolean(busy)}
                  onChange={(e) => setAvatarOverwrite(e.target.checked)}
                />
                重新生成已有出镜视频的段落
              </label>

              <div className="row wrap" style={{ alignItems: 'center' }}>
                <span className="muted small explainer-num">
                  待生成 {avatarCandidates.length} 段 · 原配音约 {avatarEstimateSec.toFixed(1)}s ·{' '}
                  {isLocalAvatarSelected ? '本机 MLX 免费' : isColabAvatarSelected ? '消耗 Colab 计算单元' : `预估约 $${avatarEstimateUsd.toFixed(2)}`}
                </span>
                <button
                  type="button"
                  className="btn primary"
                  disabled={Boolean(busy) || !avatarEngineReady || !avatarSourceReady}
                  onClick={() => void handleGenerateAvatar()}
                >
                  {busy === 'avatar-gen'
                    ? '正在生成数字分身…'
                    : isLocalLatentSyncSelected
                      ? '用本地 LatentSync 生成'
                      : isLocalAvatarSelected ? '免费生成数字分身视频'
                      : isColabAvatarSelected ? '用 Colab 生成' : '生成数字分身视频（云端）'}
                </button>
              </div>
            </div>
          </div>
        </div>

        {voiceReview && <VoiceReviewModal {...voiceReview} />}
        {avatarCameraOpen && (
          <AvatarCameraModal
            videoOnly={usesLatentSync}
            uploading={busy === 'avatar-img' || busy === 'avatar-vid'}
            onCapturePhoto={handleUploadAvatarPortrait}
            onCaptureVideo={handleUploadAvatarBaseVideo}
            onClose={() => setAvatarCameraOpen(false)}
          />
        )}

        {avatarResults && avatarResults.length > 0 && (
          <div className="explainer-synth-results">
            {avatarResults.map((item) => {
              const seg = activeProject.segments.find((s) => s.id === item.segId);
              return (
                <div className="explainer-synth-row" key={item.segId}>
                  <span className={`badge ${item.status === 'ok' ? 'ok' : item.status === 'skipped' ? '' : 'fail'}`}>
                    {item.status === 'ok' ? '已生成分身' : item.status === 'skipped' ? '已跳过' : '失败'}
                  </span>
                  <strong>{seg?.label || item.segId}</strong>
                  <span className="muted small">
                    {item.status === 'ok'
                      ? `${AVATAR_MODEL_SHORT_LABELS[item.model || avatarModel]} · ${item.durationSec ?? 0}s`
                      : item.message}
                  </span>
                </div>
              );
            })}
            {avatarJobId && (
              <div className="explainer-synth-row small">
                <a className="small" href={href('jobs', avatarJobId)}>查看任务日志 →</a>
              </div>
            )}
          </div>
        )}
      </section>
      )}

      </>}
      {/* 静音录屏任务清单（当存在 screen_walkthrough 段落时展示） */}
      {screenWalkthroughSegs.length > 0 && (
        <section className="card stack explainer-walkthrough-card">
          <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <div className="stack tight">
              <h2>静音录屏任务清单</h2>
              <span className="muted small">
                {live ? '录屏可选。工坊会按实际口述匹配已上传的录屏或截图。' : '录屏可选。拖入或上传静音演示文件，未提供录屏的段落会使用图卡。'}
              </span>
            </div>
            <span className={`badge ${walkthroughDoneCount === screenWalkthroughSegs.length ? 'ok' : 'warn'} explainer-num`}>
              已完成 {walkthroughDoneCount} / {screenWalkthroughSegs.length}
            </span>
          </div>

          <div className="explainer-walkthrough-list">
            {screenWalkthroughSegs.map((seg) => {
              const segIndex = activeProject.segments.findIndex((s) => s.id === seg.id);
              const chapter = seg.chapterId ? chapterMap.get(seg.chapterId) : undefined;
              const uploaded = Boolean(seg.brollAsset);
              const brollUrl = seg.brollAsset
                ? `${explainerApi.mediaUrl(activeProject.id, seg.brollAsset)}?v=${mediaVersion}`
                : '';
              const isDragOver = dragOverSegId === seg.id;
              return (
                <div
                  className={`explainer-walkthrough-row ${uploaded ? 'done' : ''} ${isDragOver ? 'drag-over' : ''}`}
                  key={seg.id}
                  onDragOver={(e) => {
                    e.preventDefault();
                    if (!actionDisabled) setDragOverSegId(seg.id);
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                      setDragOverSegId((curr) => (curr === seg.id ? null : curr));
                    }
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragOverSegId(null);
                    if (actionDisabled) {
                      toast(actionDisabledReason || '当前忙碌中，请稍后再试', 'fail');
                      return;
                    }
                    const file = e.dataTransfer.files?.[0];
                    if (file) void handleUploadBroll(seg.id, file);
                  }}
                >
                  {uploaded && brollUrl && (
                    <div className="explainer-walkthrough-media">
                      {seg.brollKind === 'image' ? (
                        <img
                          key={brollUrl}
                          className="explainer-walkthrough-thumb"
                          alt={`${seg.label} 预览`}
                          src={brollUrl}
                        />
                      ) : (
                        <video
                          key={brollUrl}
                          className="explainer-walkthrough-thumb"
                          controls
                          muted
                          playsInline
                          preload="metadata"
                          src={brollUrl}
                        />
                      )}
                    </div>
                  )}
                  <div className="stack tight grow" style={{ minWidth: 220 }}>
                    <div className="row wrap" style={{ gap: 8 }}>
                      <span className="chip">#{segIndex + 1}</span>
                      {chapter && (
                        <span className="explainer-chapter-pill">
                          {chapter.badge} {chapter.title}
                        </span>
                      )}
                      <strong>{seg.label}</strong>
                      <span className={`badge ${uploaded ? 'ok' : 'warn'}`}>
                        {uploaded ? `已上传${seg.brollKind === 'image' ? '截图' : '静音录屏'}` : '待录屏'}
                      </span>
                    </div>
                    <p className="small muted">
                      录屏指引：{seg.screenTask || seg.callout || '按该段台词节奏操作软件或网页界面（无需说话）'}
                    </p>
                  </div>
                  <div className="row wrap">
                    {uploaded && brollUrl && (
                      <button
                        type="button"
                        className="btn small"
                        onClick={() =>
                          setPreviewMedia({
                            title: `#${segIndex + 1} ${seg.label} · ${seg.brollKind === 'image' ? '截图预览' : '静音录屏预览'}`,
                            url: brollUrl,
                            kind: seg.brollKind === 'image' ? 'image' : 'video',
                            segId: seg.id,
                            slot: 'broll',
                          })
                        }
                      >
                        预览
                      </button>
                    )}
                    <FilePickerButton
                      accept="video/mp4,video/quicktime,video/webm,image/png,image/jpeg,image/webp"
                      className={`btn small ${uploaded ? '' : 'primary'}`}
                      disabled={actionDisabled}
                      disabledReason={actionDisabledReason}
                      onFile={(file) => void handleUploadBroll(seg.id, file)}
                    >
                      {busy === `broll:${seg.id}`
                        ? '上传中…'
                        : uploaded
                          ? '替换录屏'
                          : '上传静音录屏（无需说话）'}
                    </FilePickerButton>
                    {uploaded && (
                      <button
                        type="button"
                        className="btn small ghost"
                        disabled={actionDisabled}
                        title={actionDisabled ? actionDisabledReason : undefined}
                        onClick={() => void handleDeleteMedia(seg.id, 'broll')}
                      >
                        清除
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* 注入真人灵魂 */}
      <form className="card row wrap" style={{ alignItems: 'flex-end' }} onSubmit={handlePolishTake}>
        <Field
          size="lg"
          className="grow"
          label="注入你的真实实测 / 踩坑体验（一句话立刻拉开与纯 AI 号的差距）"
        >
          <input
            maxLength={500}
            placeholder="例如：我拿自己 Mac 实测了 20 分钟，速度确实快，但 16G 内存跑不动大模型"
            value={personalTakeInput}
            onChange={(e) => setPersonalTakeInput(e.target.value)}
          />
        </Field>
        <button className="btn" disabled={Boolean(busy) || !personalTakeInput.trim()}>
          {busy === 'polish' ? '融合中…' : '一键融合进脚本'}
        </button>
      </form>

      {/* 分段提词录制与画面编排 */}
      <div className="stack">
        {activeProject.segments.map((seg, idx) => {
          const isRecordingHere = recordingSegId === seg.id;
          const hasNext = idx < activeProject.segments.length - 1;
          const chapter = seg.chapterId ? chapterMap.get(seg.chapterId) : undefined;
          const recUrl = seg.recordingAsset
            ? `${explainerApi.mediaUrl(activeProject.id, seg.recordingAsset)}?v=${mediaVersion}`
            : '';
          const brollUrl = seg.brollAsset
            ? `${explainerApi.mediaUrl(activeProject.id, seg.brollAsset)}?v=${mediaVersion}`
            : '';
          const presetId = matchCalloutPresetId(seg.calloutBox);
          const renderedLocalLatentSync = seg.avatarModel === 'local_latentsync';
          const renderedLocalOptions = seg.recordingAsset && (seg.avatarModel === 'local_musetalk' || renderedLocalLatentSync)
            ? seg.localAvatarOptions ?? CLASSIC_LOCAL_AVATAR
            : undefined;

          return (
            <section className={`card explainer-seg ${(live ? activeProject.live?.takes[seg.id]?.asset : seg.recordingAsset) ? 'has-rec' : ''}`} key={seg.id}>
              <div className="explainer-seg-head">
                <div className="row wrap">
                  <span className="chip">#{idx + 1}</span>
                  {chapter && (
                    <span className="explainer-chapter-pill">
                      {chapter.badge} {chapter.title}
                    </span>
                  )}
                  <strong>{seg.label}</strong>
                  {!live && <>
                  {!seg.recordingAsset ? (
                    <span className="badge warn">待配音</span>
                  ) : seg.avatarModel ? (
                    <span className="badge ok explainer-num">
                      数字分身 · {AVATAR_MODEL_SHORT_LABELS[seg.avatarModel]}
                      {` · ${seg.recordingDurationSec ?? 0}s`}
                    </span>
                  ) : activeProject.delivery && seg.subtitles?.length ? (
                    <span className="badge ok explainer-num">原始混音 · {Number((seg.recordingDurationSec ?? 0).toFixed(3))}s</span>
                  ) : seg.voiceProvider === 'local' ? (
                    <span className="badge ok explainer-num">本地配音 · {Number((seg.recordingDurationSec ?? 0).toFixed(3))}s</span>
                  ) : seg.voiceProvider === 'volcengine' ? (
                    <span className="badge ok explainer-num">
                      火山引擎
                      {seg.voiceSpeedRatio && seg.voiceSpeedRatio !== 1 ? ` · ${seg.voiceSpeedRatio}x` : ''}
                      {` · ${seg.recordingDurationSec ?? 0}s`}
                    </span>
                  ) : seg.recordingHasVideo ? (
                    <span className="badge ok explainer-num">
                      {seg.fullScreenRecording ? '导入视频 · 原声' : '实录视频'} · {seg.recordingDurationSec ?? 0}s
                    </span>
                  ) : (
                    <span className="badge ok explainer-num">实录音频 · {seg.recordingDurationSec ?? 0}s</span>
                  )}
                  {seg.avatarModel && seg.voiceProvider && (
                    <span className="small muted explainer-num">
                      {seg.voiceProvider === 'volcengine'
                        ? `火山配音${seg.voiceSpeedRatio ? ` ${seg.voiceSpeedRatio}×` : ''}`
                        : '本地配音'}
                    </span>
                  )}
                  {renderedLocalOptions && (
                    <span className="small muted explainer-num">{describeLocalAvatar(renderedLocalOptions, renderedLocalLatentSync)}</span>
                  )}
                  {isLocalAvatarSelected && renderedLocalOptions && (
                    seg.avatarModel !== avatarModel
                      ? <span className="badge warn">切换引擎后需重新生成</span>
                      : !sameLocalAvatarOptions(renderedLocalOptions, localAvatarOptions, renderedLocalLatentSync) &&
                        <span className="badge warn">口型或节奏设置已变更，重新生成后生效</span>
                  )}
                  {isSegmentVoiceSpeedStale(seg, activeVoiceProfile, guided) && (
                    <span className="badge warn explainer-num">
                      火山配音 {seg.voiceSpeedRatio ?? 1}× · 当前基准 {baseVoiceSpeed}×
                    </span>
                  )}
                  {seg.recordingOutdated ? <span className="badge warn">台词或节奏已变更，请{seg.voiceProvider ? '重新配音' : '核对并替换实录'}</span>
                    : outdatedAudio.includes(seg) && <span className="badge warn">旧节奏，请重新配音</span>}
                  </>}
                </div>
                {!live && <div className="row wrap">
                  <button
                    type="button"
                    className={`btn small ${flowStudio && !seg.recordingAsset ? 'primary' : ''}`}
                    disabled={Boolean(busy) || !seg.narration.trim() || lockedMix || (flowStudio && !flowVoiceReady)}
                    title={lockedMix ? '回填项目保留原音轨' : `使用${activeVoiceProfile ? `「${activeVoiceProfile.name}」` : '本地 Qwen3-TTS '}合成或重合成这一段配音`}
                    onClick={() => void handleSynthesizeVoice([seg.id])}
                  >
                    {seg.recordingAsset ? '重合成声音' : '合成声音'}
                  </button>
                  {!flowStudio && seg.visualType !== 'chapter_bumper' && (
                    <button
                      type="button"
                      className="btn small"
                      disabled={
                        Boolean(busy) ||
                        !seg.recordingAsset ||
                        !avatarSourceReady ||
                        !avatarEngineReady
                      }
                      title={
                        !avatarSourceReady
                          ? missingAvatarSource
                          : !seg.recordingAsset
                            ? '请先合成克隆音频或录制音频'
                            : avatarEngineIssue || `使用 ${AVATAR_MODEL_SHORT_LABELS[avatarModel]} 生成本段对口型出镜视频`
                      }
                      onClick={() => void handleGenerateAvatar([seg.id])}
                    >
                      {seg.avatarModel ? '重生成数字分身' : isLocalAvatarSelected ? '免费生成分身' : '生成数字分身'}
                    </button>
                  )}
                  {flowStudio && seg.visualType !== 'chapter_bumper' && (
                    <button
                      type="button"
                      className="btn small ghost"
                      disabled
                      title="Flow 数字人模式已禁用自动数字人覆盖"
                    >
                      自动数字人已禁用
                    </button>
                  )}
                  {!flowStudio && (
                    <>
                      <button
                        type="button"
                        className={`btn small ${isRecordingHere ? '' : 'primary'}`}
                        disabled={Boolean(busy)}
                        onClick={() => setRecordingSegId(isRecordingHere ? null : seg.id)}
                      >
                        {isRecordingHere ? '收起录制台' : seg.recordingAsset ? '重新提词录制' : '网页提词录制'}
                      </button>
                      <FilePickerButton
                        accept="video/*,audio/*"
                        disabled={actionDisabled}
                        disabledReason={actionDisabledReason}
                        onFile={(file) => void handleUploadRecording(seg.id, file)}
                      >
                        {seg.recordingAsset ? '替换视频/音频' : '上传视频/音频'}
                      </FilePickerButton>
                    </>
                  )}
                  {seg.recordingAsset && !lockedMix && (
                    <button
                      type="button"
                      className="btn small ghost"
                      disabled={Boolean(busy)}
                      onClick={() => void handleDeleteMedia(seg.id, 'recording')}
                    >
                      清除录制
                    </button>
                  )}
                </div>}
              </div>

              {!live && isRecordingHere && (
                <TeleprompterRecorder
                  segment={seg}
                  aspectRatio={activeProject.aspectRatio}
                  defaultWithVideo={activeProject.mode === 'talking_head'}
                  hasNext={hasNext}
                  uploading={busy === `rec:${seg.id}`}
                  onSave={(blob, goNext) => handleUploadRecording(seg.id, blob, goNext)}
                  onClose={() => setRecordingSegId(null)}
                />
              )}

              <div className="explainer-seg-body">
                <div className="stack tight">
                  <Field size="full" label={live ? '参考台词（可自由发挥）' : guided ? '口播台词' : '口播台词（短句更顺口，自动按字数切双行字幕）'}
                    hint={live && !seg.narration.trim() ? '空台词的段落跳过分段录制，整条录制时保留提示卡。' : undefined}>
                    <textarea
                      rows={3}
                      maxLength={400}
                      value={seg.narration}
                      onChange={(e) => updateSegment(seg.id, { narration: e.target.value })}
                    />
                  </Field>
                  {live && !['split_agenda', 'chapter_bumper', 'info_card'].includes(seg.visualType) &&
                    <Field size="full" label="讲解要点（每行一条，最多 6 条）">
                      <textarea rows={3} value={(seg.cardItems ?? []).join('\n')}
                        onChange={e => updateSegment(seg.id, { cardItems: e.target.value.split('\n').slice(0, 6) })} />
                    </Field>}
                  {live && !['screen_walkthrough', 'screen_demo', 'concept_visual'].includes(seg.visualType) &&
                    <div className="row wrap">
                      <FilePickerButton accept="image/png,image/jpeg,image/webp,video/mp4,video/quicktime,video/webm"
                        disabled={actionDisabled} onFile={file => void handleUploadBroll(seg.id, file)}>
                        {seg.brollAsset ? '替换画面' : '添加录屏或截图'}
                      </FilePickerButton>
                      {seg.brollAsset && <>
                        <button className="btn small" type="button" onClick={() => setPreviewMedia({
                          title: seg.label, url: brollUrl, kind: seg.brollKind === 'video' ? 'video' : 'image',
                          segId: seg.id, slot: 'broll',
                        })}>预览</button>
                        <button className="btn small ghost" type="button" onClick={() => void handleDeleteMedia(seg.id, 'broll')}>移除素材</button>
                      </>}
                    </div>}
                  {flowStudio && !!seg.subtitles?.length && (
                    <SubtitleEditor
                      cues={seg.subtitles}
                      dirty={scriptDirty}
                      disabled={actionDisabled || Boolean(recordingSegId)}
                      onChange={subtitles => updateSegment(seg.id, { subtitles })}
                      onSave={() => void saveChanges(activeProject)}
                    />
                  )}
                  {!live && guided && <BeatSheet seg={seg} />}
                  {flowStudio && flowSummary && (() => {
                    const segFlowSummary = flowSummary.segments.find((item) => item.segId === seg.id);
                    return segFlowSummary ? (
                      <SegmentFlowShots
                        projectId={activeProject.id}
                        nativeVoice={activeProject.flowNativeVoice}
                        segSummary={segFlowSummary}
                        mediaVersion={mediaVersion}
                        busy={busy}
                        disabled={Boolean(busy || flowAutoRunning || recordingSegId)}
                        disabledReason={flowAutoRunning ? actionDisabledReason : recordingSegId ? '请先结束录制' : actionDisabledReason}
                        onCopy={(text, label) => void copyText(text, label)}
                        onUploadShot={handleUploadFlowShot}
                        onDeleteShot={handleDeleteFlowShot}
                        onPreview={(media) => setPreviewMedia(media)}
                      />
                    ) : null;
                  })()}
                  {!live && !flowStudio && seg.visualType !== 'chapter_bumper' && (
                    <FlowSection seg={seg} aspectRatio={activeProject.aspectRatio}
                      disabled={Boolean(busy || recordingSegId)} onCopy={text => void copyText(text, 'Flow 表演提示词')}
                      onImport={file => void importFlow(seg, file)} />
                  )}
                  {!live && recUrl && !isRecordingHere && (
                    <div className="stack tight">
                      <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                        <span className="muted small">{lockedMix ? '回填音轨' : activeProject.flowNativeVoice && flowStudio
                          ? '本地合成音频 · 出镜部分仅作对时参考' : '已保存本段配音/实录回放'}</span>
                        {seg.recordingHasVideo && (
                          <button
                            type="button"
                            className="btn small ghost"
                            onClick={() =>
                              setPreviewMedia({
                                title: `#${idx + 1} ${seg.label} · 实录/数字分身预览`,
                                url: recUrl,
                                kind: 'video',
                                segId: seg.id,
                                slot: 'recording',
                              })
                            }
                          >
                            放大预览
                          </button>
                        )}
                      </div>
                      {seg.recordingHasVideo ? (
                        <video key={recUrl} controls playsInline preload="metadata" src={recUrl} style={{ maxHeight: 180, borderRadius: 8, background: '#000' }} />
                      ) : (
                        <audio key={recUrl} controls preload={activeProject.delivery ? 'none' : 'metadata'} src={recUrl} />
                      )}
                    </div>
                  )}
                </div>

                <div className="explainer-visual-box">
                  <div className="form-row">
                    {flowStudio && (
                      <FlowLayoutField
                        value={seg.flowLayout}
                        hint={flowLayoutHint(seg)}
                        disabled={actionDisabled}
                        onChange={(flowLayout: FlowLayout) => updateSegment(seg.id, { flowLayout })}
                      />
                    )}
                    <Field size="sm" label="本段画面类型">
                      <select
                        value={seg.visualType}
                        onChange={(e) => updateSegment(seg.id, { visualType: e.target.value as ExplainerVisualType })}
                      >
                        <optgroup label="秋芝视觉原语（推荐）">
                          {VISUAL_PRIMITIVES.map((item) => (
                            <option key={item.value} value={item.value}>
                              {item.label}
                            </option>
                          ))}
                        </optgroup>
                        <optgroup label="兼容旧版画面">
                          {LEGACY_VISUAL_TYPES.map((item) => (
                            <option key={item.value} value={item.value}>
                              {item.label}
                            </option>
                          ))}
                        </optgroup>
                      </select>
                    </Field>
                    <Field size="sm" label="顶部角标重点词">
                      <input
                        maxLength={32}
                        placeholder="如：实测结论 / 核心用法"
                        value={seg.callout || ''}
                        onChange={(e) => updateSegment(seg.id, { callout: e.target.value })}
                      />
                    </Field>
                  </div>

                  {seg.visualType === 'knowledge_graph' && (
                    <div className="stack tight">
                      <Field size="sm" label="知识图谱排版方式">
                        <select
                          value={seg.graphLayout || 'compare'}
                          onChange={(e) => updateSegment(seg.id, { graphLayout: e.target.value as ExplainerGraphLayout })}
                        >
                          {(Object.keys(GRAPH_LAYOUT_LABELS) as ExplainerGraphLayout[]).map((layout) => (
                            <option key={layout} value={layout}>
                              {GRAPH_LAYOUT_LABELS[layout]}
                            </option>
                          ))}
                        </select>
                      </Field>
                      <GraphNodesEditor
                        nodes={seg.graphNodes}
                        onChange={(nextNodes) => updateSegment(seg.id, { graphNodes: nextNodes })}
                      />
                    </div>
                  )}

                  {seg.visualType === 'screen_walkthrough' && (
                    <div className="stack tight">
                      <Field size="full" label="静音录屏动作指引 (screenTask)">
                        <input
                          maxLength={160}
                          placeholder="例如：打开设置页，开启本地 Qwen3-TTS 开关并试听一条配音"
                          value={seg.screenTask || ''}
                          onChange={(e) => updateSegment(seg.id, { screenTask: e.target.value })}
                        />
                      </Field>

                      <div className="stack tight">
                        <div className="form-row">
                          <Field size="sm" label="高光框坐标预设">
                            <select
                              value={presetId}
                              onChange={(e) => {
                                const picked = CALLOUT_PRESETS.find((p) => p.id === e.target.value);
                                if (!picked) return;
                                if (!picked.box) {
                                  updateSegment(seg.id, { calloutBox: undefined });
                                } else {
                                  updateSegment(seg.id, {
                                    calloutBox: {
                                      ...picked.box,
                                      label: seg.calloutBox?.label || seg.callout || '',
                                    },
                                  });
                                }
                              }}
                            >
                              {CALLOUT_PRESETS.map((p) => (
                                <option key={p.id} value={p.id}>
                                  {p.label}
                                </option>
                              ))}
                              {presetId === 'custom' && <option value="custom">自定义坐标</option>}
                            </select>
                          </Field>
                          <Field size="sm" label="高光框说明文字">
                            <input
                              maxLength={28}
                              placeholder="如：点击此处启动"
                              value={seg.calloutBox?.label || ''}
                              onChange={(e) => {
                                const base = seg.calloutBox || { x: 0.12, y: 0.18, w: 0.76, h: 0.58 };
                                updateSegment(seg.id, { calloutBox: { ...base, label: e.target.value } });
                              }}
                            />
                          </Field>
                        </div>

                        {seg.calloutBox && (
                          <div className="explainer-callout-editor">
                            <div className="explainer-callout-coords">
                              {(['x', 'y', 'w', 'h'] as const).map((axis) => (
                                <label key={axis} className="small muted">
                                  {axis.toUpperCase()}
                                  <input
                                    type="number"
                                    min={0}
                                    max={1}
                                    step={0.02}
                                    value={Number((seg.calloutBox?.[axis] ?? 0).toFixed(2))}
                                    onChange={(e) => {
                                      const val = Math.max(0, Math.min(1, Number(e.target.value) || 0));
                                      const curr = seg.calloutBox || { x: 0.12, y: 0.18, w: 0.76, h: 0.58 };
                                      updateSegment(seg.id, { calloutBox: { ...curr, [axis]: val } });
                                    }}
                                  />
                                </label>
                              ))}
                            </div>
                            <div className={`explainer-callout-preview ${isWide ? 'wide' : ''}`}>
                              <div
                                className="explainer-callout-rect"
                                style={{
                                  left: `${seg.calloutBox.x * 100}%`,
                                  top: `${seg.calloutBox.y * 100}%`,
                                  width: `${seg.calloutBox.w * 100}%`,
                                  height: `${seg.calloutBox.h * 100}%`,
                                }}
                              >
                                {seg.calloutBox.label && <span>{seg.calloutBox.label}</span>}
                              </div>
                            </div>
                          </div>
                        )}
                      </div>

                      <div className="row wrap">
                        <FilePickerButton
                          accept="video/mp4,video/quicktime,video/webm,image/png,image/jpeg,image/webp"
                          disabled={actionDisabled}
                          disabledReason={actionDisabledReason}
                          onFile={(file) => void handleUploadBroll(seg.id, file)}
                        >
                          {busy === `broll:${seg.id}` ? '上传中…' : seg.brollAsset ? '替换静音录屏' : '上传静音录屏（无需说话）'}
                        </FilePickerButton>
                        {brollUrl && (
                          <button
                            type="button"
                            className="btn small"
                            onClick={() =>
                              setPreviewMedia({
                                title: `#${idx + 1} ${seg.label} · ${seg.brollKind === 'image' ? '截图预览' : '静音录屏预览'}`,
                                url: brollUrl,
                                kind: seg.brollKind === 'image' ? 'image' : 'video',
                                segId: seg.id,
                                slot: 'broll',
                              })
                            }
                          >
                            放大预览
                          </button>
                        )}
                        {seg.brollAsset && (
                          <button
                            type="button"
                            className="btn small ghost"
                            disabled={actionDisabled}
                            title={actionDisabled ? actionDisabledReason : undefined}
                            onClick={() => void handleDeleteMedia(seg.id, 'broll')}
                          >
                            移除素材
                          </button>
                        )}
                      </div>
                      {!live && !flowStudio && <label className="check-opt small">
                        <input
                          type="checkbox"
                          checked={Boolean(seg.pipCamera)}
                          onChange={(e) => updateSegment(seg.id, { pipCamera: e.target.checked })}
                        />
                        角落叠加真人画中画（需本段有录像）
                      </label>}
                      {brollUrl &&
                        (seg.brollKind === 'video' ? (
                          <video key={brollUrl} className="explainer-broll-thumb" controls playsInline preload="metadata" src={brollUrl} />
                        ) : (
                          <img key={brollUrl} className="explainer-broll-thumb" alt="静音录屏/截图预览" src={brollUrl} />
                        ))}
                    </div>
                  )}

                  {(seg.visualType === 'screen_demo' || seg.visualType === 'concept_visual') && (
                    <div className="stack tight">
                      {seg.visualType === 'concept_visual' && (
                        <Field size="full" label="概念卡片标题（可选）">
                          <input
                            maxLength={40}
                            placeholder="如：本地工作流架构示意图"
                            value={seg.cardTitle || ''}
                            onChange={(e) => updateSegment(seg.id, { cardTitle: e.target.value })}
                          />
                        </Field>
                      )}
                      <div className="row wrap">
                        <FilePickerButton
                          accept="image/png,image/jpeg,image/webp,video/mp4,video/quicktime,video/webm"
                          disabled={actionDisabled}
                          disabledReason={actionDisabledReason}
                          onFile={(file) => void handleUploadBroll(seg.id, file)}
                        >
                          {busy === `broll:${seg.id}` ? '上传中…' : seg.brollAsset ? '替换概念图/录屏' : '上传概念图、截图或录屏'}
                        </FilePickerButton>
                        {brollUrl && (
                          <button
                            type="button"
                            className="btn small"
                            onClick={() =>
                              setPreviewMedia({
                                title: `#${idx + 1} ${seg.label} · 素材预览`,
                                url: brollUrl,
                                kind: seg.brollKind === 'image' ? 'image' : 'video',
                                segId: seg.id,
                                slot: 'broll',
                              })
                            }
                          >
                            放大预览
                          </button>
                        )}
                        {seg.brollAsset && (
                          <button
                            type="button"
                            className="btn small ghost"
                            disabled={actionDisabled}
                            title={actionDisabled ? actionDisabledReason : undefined}
                            onClick={() => void handleDeleteMedia(seg.id, 'broll')}
                          >
                            移除素材
                          </button>
                        )}
                      </div>
                      {!live && !flowStudio && seg.visualType === 'screen_demo' && (
                        <label className="check-opt small">
                          <input
                            type="checkbox"
                            checked={Boolean(seg.pipCamera)}
                            onChange={(e) => updateSegment(seg.id, { pipCamera: e.target.checked })}
                          />
                          右下角叠加真人画中画（需本段有录像）
                        </label>
                      )}
                      {brollUrl &&
                        (seg.brollKind === 'video' ? (
                          <video key={brollUrl} className="explainer-broll-thumb" controls playsInline preload="metadata" src={brollUrl} />
                        ) : (
                          <img key={brollUrl} className="explainer-broll-thumb" alt="演示截图预览" src={brollUrl} />
                        ))}
                    </div>
                  )}

                  {(seg.visualType === 'split_agenda' || seg.visualType === 'chapter_bumper') && (
                    <div className="stack tight">
                      <Field size="full" label={seg.visualType === 'split_agenda' ? '大纲主标题' : '章节过渡标题'}>
                        <input
                          maxLength={40}
                          value={seg.cardTitle || ''}
                          onChange={(e) => updateSegment(seg.id, { cardTitle: e.target.value })}
                        />
                      </Field>
                      <Field size="full" label={seg.visualType === 'split_agenda' ? '目录条目（每行一条）' : '章节要点（每行一条，选填）'}>
                        <textarea
                          rows={3}
                          value={(seg.cardItems || []).join('\n')}
                          onChange={(e) =>
                            updateSegment(seg.id, {
                              cardItems: e.target.value.split('\n').slice(0, 6),
                            })
                          }
                        />
                      </Field>
                    </div>
                  )}

                  {seg.visualType === 'info_card' && (
                    <div className="stack tight">
                      <div className="form-row">
                        <Field size="sm" label="信息卡模板">
                          <select
                            value={seg.cardKind || 'bullets'}
                            onChange={(e) => updateSegment(seg.id, { cardKind: e.target.value as ExplainerCardKind })}
                          >
                            {(Object.keys(CARD_KIND_LABELS) as ExplainerCardKind[]).map((ck) => (
                              <option key={ck} value={ck}>
                                {CARD_KIND_LABELS[ck]}
                              </option>
                            ))}
                          </select>
                        </Field>
                        {seg.cardKind === 'metric' && (
                          <Field size="xs" label="指标大字">
                            <input
                              maxLength={24}
                              placeholder="+5,200 ⭐"
                              value={seg.cardMetric || ''}
                              onChange={(e) => updateSegment(seg.id, { cardMetric: e.target.value })}
                            />
                          </Field>
                        )}
                      </div>
                      <Field size="full" label="卡片主标题">
                        <input
                          maxLength={40}
                          value={seg.cardTitle || ''}
                          onChange={(e) => updateSegment(seg.id, { cardTitle: e.target.value })}
                        />
                      </Field>
                      <Field size="full" label="卡片要点（每行一条，最多 4 条）">
                        <textarea
                          rows={3}
                          value={(seg.cardItems || []).join('\n')}
                          onChange={(e) =>
                            updateSegment(seg.id, {
                              cardItems: e.target.value.split('\n').slice(0, 4),
                            })
                          }
                        />
                      </Field>
                    </div>
                  )}

                  {flowStudio && !['screen_walkthrough', 'screen_demo', 'concept_visual'].includes(seg.visualType) && (
                    <div className="stack tight">
                      <div className="row wrap">
                        <FilePickerButton
                          accept="image/png,image/jpeg,image/webp,video/mp4,video/quicktime,video/webm"
                          disabled={actionDisabled}
                          disabledReason={actionDisabledReason}
                          onFile={(file) => void handleUploadBroll(seg.id, file)}
                        >
                          {busy === `broll:${seg.id}` ? '上传中…' : seg.brollAsset ? '替换演示素材' : '上传演示截图/录屏（用于演示卡或全屏）'}
                        </FilePickerButton>
                        {brollUrl && (
                          <button
                            type="button"
                            className="btn small"
                            onClick={() =>
                              setPreviewMedia({
                                title: `#${idx + 1} ${seg.label} · 演示素材预览`,
                                url: brollUrl,
                                kind: seg.brollKind === 'image' ? 'image' : 'video',
                                segId: seg.id,
                                slot: 'broll',
                              })
                            }
                          >
                            放大预览
                          </button>
                        )}
                        {seg.brollAsset && (
                          <button
                            type="button"
                            className="btn small ghost"
                            disabled={actionDisabled}
                            title={actionDisabled ? actionDisabledReason : undefined}
                            onClick={() => void handleDeleteMedia(seg.id, 'broll')}
                          >
                            移除素材
                          </button>
                        )}
                      </div>
                      {brollUrl &&
                        (seg.brollKind === 'video' ? (
                          <video key={brollUrl} className="explainer-broll-thumb" controls playsInline preload="metadata" src={brollUrl} />
                        ) : (
                          <img key={brollUrl} className="explainer-broll-thumb" alt="演示截图预览" src={brollUrl} />
                        ))}
                    </div>
                  )}

                  {!live && !flowStudio && (seg.visualType === 'talking_head' || seg.visualType === 'talking_full') && !seg.recordingHasVideo && (
                    <p className="muted small">
                      提示：当前段未上传露脸录像，导出素材包时将使用配音搭配主题视觉背景（或可点击左上「网页提词录制」）。
                    </p>
                  )}
                </div>
              </div>
            </section>
          );
        })}
      </div>

      {/* 路线 A：ChatCut Desktop 精剪交付（推荐） */}
      {!live && (
      <section className="card stack explainer-chatcut-card">
        <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <div className="stack tight">
            <div className="row wrap" style={{ gap: 8 }}>
              <h2>路线 A · ChatCut Desktop 精剪交付（推荐）</h2>
              <span
                className={`badge ${
                  chatcutStatus?.state === 'ready'
                    ? 'ok'
                    : chatcutStatus?.state === 'not_installed'
                      ? 'fail'
                      : 'warn'
                }`}
              >
                {chatcutStatus?.state === 'ready'
                  ? `ChatCut Desktop 已就绪 · ${chatcutStatus.toolCount ?? 0} 工具${chatcutStatus.appVersion ? ` (v${chatcutStatus.appVersion})` : ''}`
                  : chatcutStatus?.state === 'not_running'
                    ? 'ChatCut 未运行（请先打开应用）'
                    : chatcutStatus?.state === 'signed_out'
                      ? 'ChatCut 未登录'
                      : chatcutStatus?.state === 'not_initialized'
                        ? 'ChatCut 尚未初始化 MCP'
                        : chatcutStatus
                          ? '未检测到 ChatCut Desktop'
                          : '正在检测 ChatCut Desktop…'}
              </span>
            </div>
            <p className="muted small">
              素材包包含原始口播素材、静音录屏 / B-roll、SRT 字幕和精剪提示词。发布中心已选的封面会随下次导出同步。发送到 ChatCut 后会通过本机 MCP 建立 {isWide ? '16:9' : '9:16'} ChatCut 工程完成 6 轨自动装配。
            </p>
          </div>
          <div className="row wrap">
            <button
              type="button"
              className="btn small ghost"
              disabled={Boolean(busy)}
              onClick={() => void loadChatCutStatus()}
            >
              刷新检测
            </button>
            <button
              type="button"
              className="btn small"
              disabled={Boolean(busy)}
              onClick={() => void handleExportPack()}
            >
              {busy === 'pack' ? '打包中…' : '导出 ChatCut / 剪映素材包（ZIP）'}
            </button>
            {activeProject.chatcutProjectId && (
              <button
                type="button"
                className="btn small"
                disabled={Boolean(busy)}
                onClick={() => void handleOpenChatCutProject()}
              >
                {busy === 'chatcut-open' ? '打开中…' : '打开 ChatCut 对应工程'}
              </button>
            )}
            <button
              type="button"
              className="btn primary explainer-route-a-btn"
              disabled={Boolean(busy)}
              onClick={() => void handleSendToChatCut()}
            >
              {busy === 'chatcut' ? '正在创建工程并装配 6 轨…' : '一键发送到 ChatCut Desktop（自动装配 6 轨）'}
            </button>
          </div>
        </div>

        {chatcutStatus && chatcutStatus.state !== 'ready' && (
          <p className="small muted">{chatcutStatus.message}</p>
        )}

        {chatcutSyncResult && (
          <div className="explainer-sync-banner stack tight small">
            <div className="row wrap" style={{ gap: 8 }}>
              <span className="badge ok">已同步至 ChatCut</span>
              <span>
                工程 ID：<code>{chatcutSyncResult.chatcutProjectId}</code> · 已导入 {chatcutSyncResult.importedCount} 项资产 · 已铺 {chatcutSyncResult.placedClips} 个轨道片段 · {chatcutSyncResult.markersAdded} 个分段标记 · 字幕{chatcutSyncResult.captionsImported ? '已导入' : '待在 ChatCut 内识别'}
              </span>
            </div>
            {chatcutSyncResult.warnings.length > 0 && (
              <ul className="explainer-warn-list">
                {chatcutSyncResult.warnings.map((w, idx) => (
                  <li key={idx}>{w}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        {(packSummary || activeProject.lastPackExportedAt) && (
          <div className="stack tight">
            <p className="muted small">这里下载的是上次导出的素材包。修改脚本或替换素材后，请重新导出或发送到 ChatCut。</p>
            <div className="row wrap">
              <a className="btn small primary" href={explainerApi.mediaUrl(activeProject.id, 'chatcut_pack.zip', true)}>
                下载素材包 ZIP
              </a>
              {(packSummary ? packSummary.arollAsset : activeProject.segments.some(s => s.recordingHasVideo)) && (
                <a className="btn small" href={explainerApi.mediaUrl(activeProject.id, 'aroll_merged.mp4', true)}>
                  下载干净合并 A-roll MP4
                </a>
              )}
              {packSummary?.packDir && (
                <button
                  type="button"
                  className="btn small"
                  onClick={() => void copyText(packSummary.packDir, '本机素材目录路径')}
                >
                  复制本机素材目录路径
                </button>
              )}
              {packSummary?.prompt && (
                <button
                  type="button"
                  className="btn small"
                  onClick={() => void copyText(packSummary.prompt, 'ChatCut 精剪指令')}
                >
                  一键复制 ChatCut 精剪指令
                </button>
              )}
            </div>
            {packSummary && (
              <>
                <div className="muted small">
                  本机素材目录：<code>{packSummary.packDir}</code>（共 {packSummary.recordedCount}/{packSummary.segmentCount} 段已录素材，总长 {packSummary.totalDurationSec}s）
                </div>
                <Field size="full" label="ChatCut 精剪指令（复制到 ChatCut AI 对话框直接生成 MG 动画、动态字幕与配乐）">
                  <textarea className="explainer-prompt-box" readOnly rows={6} value={packSummary.prompt} />
                </Field>
              </>
            )}
          </div>
        )}
        {activeProject.sourceUrls && activeProject.sourceUrls.length > 0 && (
          <div className="stack tight small">
            <span className="muted">参考信源（发视频时可核对置顶评论）：</span>
            {activeProject.sourceUrls.map((src, i) => (
              <a key={i} href={src.url} target="_blank" rel="noreferrer">
                [{src.platform}] {src.title}
              </a>
            ))}
          </div>
        )}
      </section>
      )}
      </div>
      {previewMedia && (
        <div
          className="explainer-media-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={previewMedia.title}
          onClick={(e) => {
            if (e.target === e.currentTarget) setPreviewMedia(null);
          }}
        >
          <div className="explainer-media-modal">
            <div className="explainer-media-modal-head">
              <strong>{previewMedia.title}</strong>
              <button type="button" className="btn small ghost" onClick={() => setPreviewMedia(null)}>
                关闭
              </button>
            </div>
            {previewMedia.kind === 'video' ? (
              <video
                key={previewMedia.url}
                className="explainer-media-modal-video"
                controls
                autoPlay
                playsInline
                src={previewMedia.url}
              />
            ) : (
              <img
                key={previewMedia.url}
                className="explainer-media-modal-image"
                alt={previewMedia.title}
                src={previewMedia.url}
              />
            )}
            <div className="explainer-media-modal-foot">
              <span className="muted small">按 Esc 或点击空白处关闭</span>
              {previewMedia.segId && previewMedia.slot === 'broll' && (
                <div className="row wrap">
                  <FilePickerButton
                    accept="video/mp4,video/quicktime,video/webm,image/png,image/jpeg,image/webp"
                    disabled={actionDisabled}
                    disabledReason={actionDisabledReason}
                    onFile={(file) => void handleUploadBroll(previewMedia.segId!, file)}
                  >
                    {busy === `broll:${previewMedia.segId}` ? '上传中…' : '替换录屏'}
                  </FilePickerButton>
                  <button
                    type="button"
                    className="btn small ghost"
                    disabled={actionDisabled}
                    title={actionDisabled ? actionDisabledReason : undefined}
                    onClick={() => void handleDeleteMedia(previewMedia.segId!, 'broll')}
                  >
                    清除素材
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function Explainer({ route = [] }: { route?: string[] }) {
  if (!route.length) return <ExplainerList />;
  if (route[0] === 'new') {
    const draftId = route[1] === 'draft' ? route[2] : undefined;
    return <ExplainerList draftId={draftId} />;
  }
  return <ExplainerWorkspace key={route[0]} id={route[0]} />;
}
