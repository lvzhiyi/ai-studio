import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { api } from '../api';
import { useConfirmAction } from '../components/WorkspaceTheme';
import { Empty, ErrorBox, Field, Loading } from '../components/ui';
import {
  explainerApi,
  type ChatCutSendResult,
  type ChatCutStatus,
  type ExplainerAspectRatio,
  type ExplainerAvatarModel,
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
  type GenerateAvatarItemResult,
  type SynthesizeVoiceItemResult,
  type SynthesizeVoiceStrategy,
  type VolcengineVoiceStatus,
} from '../explainer-api';
import { go, href, useAsync, useToast } from '../hooks';
import { readIntelDraft } from '../intelligence-handoff';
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

const THEME_ACCENTS: Record<
  ExplainerThemeAccent,
  { label: string; desc: string; hex: string; fg: string }
> = {
  lime: { label: '荧光黄绿', desc: '#D9FF3F · 经典高反差', hex: '#D9FF3F', fg: '#11120b' },
  cyan: { label: '科技青蓝', desc: '#38BDF8 · AI 工程风', hex: '#38BDF8', fg: '#061a28' },
  amber: { label: '琥珀橙', desc: '#FF9F1C · 案例拆解风', hex: '#FF9F1C', fg: '#1e1200' },
};

const CALLOUT_PRESETS: Array<{ id: string; label: string; box?: Omit<ExplainerCalloutBox, 'label'> }> = [
  { id: 'none', label: '无高光框' },
  { id: 'center', label: '居中主视窗', box: { x: 0.12, y: 0.18, w: 0.76, h: 0.58 } },
  { id: 'top_left', label: '左上操作区', box: { x: 0.06, y: 0.12, w: 0.45, h: 0.42 } },
  { id: 'right_panel', label: '右侧面板区', box: { x: 0.52, y: 0.14, w: 0.42, h: 0.68 } },
  { id: 'bottom_bar', label: '底部命令行/轨区', box: { x: 0.08, y: 0.58, w: 0.84, h: 0.32 } },
];

const SYNTH_STRATEGY_LABELS: Record<SynthesizeVoiceStrategy, string> = {
  local_first: '本地 Qwen3-TTS 优先 · 火山引擎兜底（推荐）',
  local_only: '仅用本地 Qwen3-TTS / 资产音色',
  volcengine_only: '仅用火山引擎声音复刻',
};

const CARD_KIND_LABELS: Record<ExplainerCardKind, string> = {
  metric: '数据飙升卡',
  bullets: '三要点总结卡',
  compare: '新旧对比卡',
  pitfalls: '避坑清单卡',
};

const BGM_LABELS = {
  none: '无 BGM（纯干声）',
  tech: '科技感轻节奏',
  warm: '轻松叙事氛围',
  tense: '紧凑悬疑节奏',
} as const;

const BUILTIN_VOICE_OPTIONS = ['Vivian', 'Serena', 'Dylan', 'Eric', 'Ryan', 'Aiden'];

const AVATAR_MODEL_SHORT_LABELS: Record<ExplainerAvatarModel, string> = {
  local_musetalk: '本地 MuseTalk',
  kling_avatar_v2_std: 'Kling v2',
  kling_avatar_v2_pro: 'Kling v2 Pro',
  omnihuman_v1_5: 'OmniHuman 1.5',
};

const AVATAR_FALLBACK_MODELS: ExplainerAvatarStatus['models'] = [
  {
    id: 'local_musetalk',
    provider: 'local',
    label: '本地 MuseTalk 1.5 MLX（免费 · 离线真对口型）',
    endpoint: 'local/mlx-community/MuseTalk-1.5-fp16',
    pricePerSecUsd: 0,
    maxDurationSec: 600,
    description: '完全离线运行在 Apple Silicon，永久 $0 费用；支持静态人像照或 5~15 秒可复用真人底片视频。',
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

function isKeyPresenterVisual(seg: Pick<ExplainerSegment, 'id' | 'visualType'>): boolean {
  return (
    seg.visualType === 'talking_full' ||
    seg.visualType === 'talking_head' ||
    seg.visualType === 'split_agenda' ||
    seg.id === 'hook' ||
    seg.id === 'cta'
  );
}

function AvatarCameraModal({
  uploading,
  onCapturePhoto,
  onCaptureVideo,
  onClose,
}: {
  uploading: boolean;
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

  const [camMode, setCamMode] = useState<'video' | 'photo'>('video');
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
      setCamError('当前浏览器不支持摄像头访问，请改用「上传底片视频」或「上传人像照」。');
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
      setElapsed(sec);
      if (sec >= 15) {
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
          <strong>{camMode === 'video' ? '录制 5~15 秒可复用真人底片（无需说话）' : '拍摄 16:9 数字分身人像照'}</strong>
          <div className="seg">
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
          </div>
        </div>
        <button type="button" className="btn small ghost" disabled={uploading} onClick={onClose}>
          关闭
        </button>
      </div>
      <span className="muted small">
        {camMode === 'video'
          ? '保持半身入镜（脸占画面约 1/3、下巴与屏幕底边留足空间），自然闭口微笑/眨眼/轻点头，不要张嘴说话或大笑，录 8~12 秒效果最接近真人实拍。'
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
              <span>底片录制中 {String(elapsed).padStart(2, '0')}s / 15s</span>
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

function pickRecorderMime(withVideo: boolean): string {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = withVideo
    ? [
        'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
        'video/mp4',
        'video/webm;codecs=vp8,opus',
        'video/webm;codecs=h264,opus',
        'video/webm',
        'video/webm;codecs=vp9,opus',
      ]
    : ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm'];
  return candidates.find((m) => MediaRecorder.isTypeSupported(m)) ?? '';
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
  const [targetDuration, setTargetDuration] = useState<ExplainerDuration>(180);
  const [creating, setCreating] = useState(false);

  function selectFormatPreset(next: ExplainerFormatPreset) {
    setFormatPreset(next);
    if (next === 'tutorial_16_9') {
      if (targetDuration === 60 || targetDuration === 90) setTargetDuration(180);
    } else {
      if (targetDuration === 180 || targetDuration === 300) setTargetDuration(60);
    }
  }

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    if (!topic.trim() || creating) return;
    setCreating(true);
    try {
      const aspectRatio: ExplainerAspectRatio = formatPreset === 'tutorial_16_9' ? '16:9' : '9:16';
      const created = await explainerApi.create({
        topic: topic.trim(),
        context: context.trim() || undefined,
        personalTake: personalTake.trim() || undefined,
        sourceUrls: draft?.sourceUrls,
        mode,
        formatPreset,
        aspectRatio,
        themeAccent,
        targetDuration,
        autoGenerate: true,
      });
      toast('口播脚本已生成', 'ok');
      go('explainer', created.id);
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="explainer stack">
      <div className="page-head">
        <div>
          <h1>口播工坊</h1>
          <div className="muted">
            热点直达 16:9 秋芝风深度教程 / 9:16 竖屏快讯 → 声音克隆（Qwen3-TTS 优先 · 火山引擎兜底）+ 静音录屏任务 → 一键装配 ChatCut 6 轨成片
          </div>
        </div>
        <a className="btn small" href={href('intelligence')}>
          ← 去热点雷达选话题
        </a>
      </div>

      <form className="card stack" onSubmit={handleCreate}>
        <h2>新建一期口播</h2>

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
                <strong>16:9 秋芝风深度教程（2–5 分钟 · 推荐）</strong>
                <span className="badge ok">16:9 横屏</span>
              </div>
              <span className="muted small">
                多章节结构 + 知识图谱 + 高光框静音录屏 + 16:9 封面，适合 B 站 / YouTube / 视频号深度教程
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

        <div className="form-row">
          <Field size="sm" label="出镜模式">
            <select value={mode} disabled={creating} onChange={(e) => setMode(e.target.value as ExplainerMode)}>
              <option value="talking_head">真人露脸 + 演示/图谱</option>
              <option value="voice_clone">声音克隆 + 数字分身 / 纯配音</option>
            </select>
          </Field>
          <Field size="sm" label="目标时长">
            <select
              value={targetDuration}
              disabled={creating}
              onChange={(e) => setTargetDuration(Number(e.target.value) as ExplainerDuration)}
            >
              {formatPreset === 'tutorial_16_9' ? (
                <>
                  <option value={180}>180 秒（3 分钟深度教程）</option>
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
          <button className="btn primary" disabled={creating || !topic.trim()}>
            {creating ? '正在生成脚本与章节…' : '创建并生成口播脚本'}
          </button>
        </div>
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
              const aspect = item.aspectRatio || (item.formatPreset === 'tutorial_16_9' ? '16:9' : '9:16');
              const accent = item.themeAccent ? THEME_ACCENTS[item.themeAccent] : null;
              return (
                <article className="explainer-project-card" key={item.id}>
                  <div className="row wrap" style={{ justifyContent: 'space-between' }}>
                    <div className="row wrap" style={{ gap: 6 }}>
                      <span className={`badge ${item.finalReady ? 'ok' : 'warn'}`}>
                        {item.finalReady ? '已合成成片' : '编辑/录制中'}
                      </span>
                      <span className="chip">{aspect}</span>
                      {accent && (
                        <span
                          className="explainer-accent-dot"
                          title={`高亮色：${accent.label} (${accent.hex})`}
                          style={{ background: accent.hex }}
                        />
                      )}
                    </div>
                    <span className="muted small explainer-num">
                      {item.targetDuration}s · 配音 {recCount}/{item.segments.length} 段
                    </span>
                  </div>
                  <a href={href('explainer', item.id)} style={{ fontWeight: 600, fontSize: 15 }}>
                    {item.title}
                  </a>
                  <span className="muted small">
                    {item.mode === 'talking_head' ? '真人露脸' : '声音克隆'} · 更新于{' '}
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
  const confirmAction = useConfirmAction();
  const voices = useAsync(api.voices, []);
  const characters = useAsync(api.characters, []);

  const [project, setProject] = useState<ExplainerProject | null>(null);
  const [renderTask, setRenderTask] = useState<{ id?: string; status: string; stage?: string; progress?: [number, number] | null } | null>(null);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState('');
  const [personalTakeInput, setPersonalTakeInput] = useState('');
  const [recordingSegId, setRecordingSegId] = useState<string | null>(null);
  const [mediaVersion, setMediaVersion] = useState(0);
  const [chatcutStatus, setChatcutStatus] = useState<ChatCutStatus | null>(null);
  const [packSummary, setPackSummary] = useState<ExplainerPackSummary | null>(null);
  const [chatcutSyncResult, setChatcutSyncResult] = useState<ChatCutSendResult | null>(null);

  const [volcStatus, setVolcStatus] = useState<VolcengineVoiceStatus | null>(null);
  const [volcOpen, setVolcOpen] = useState(false);
  const [volcAppId, setVolcAppId] = useState('');
  const [volcAccessToken, setVolcAccessToken] = useState('');
  const [volcCluster, setVolcCluster] = useState('volcano_icl');
  const [volcSpeakerId, setVolcSpeakerId] = useState('');
  const [synthStrategy, setSynthStrategy] = useState<SynthesizeVoiceStrategy>('local_first');
  const [synthOverwrite, setSynthOverwrite] = useState(false);
  const [synthResults, setSynthResults] = useState<SynthesizeVoiceItemResult[] | null>(null);
  const [busyNotice, setBusyNotice] = useState('');

  const [avatarStatus, setAvatarStatus] = useState<ExplainerAvatarStatus | null>(null);
  const [avatarScope, setAvatarScope] = useState<ExplainerAvatarScope>('key_presenter');
  const [avatarModel, setAvatarModel] = useState<ExplainerAvatarModel>('local_musetalk');
  const [avatarPrompt, setAvatarPrompt] = useState('');
  const [avatarOverwrite, setAvatarOverwrite] = useState(false);
  const [avatarCameraOpen, setAvatarCameraOpen] = useState(false);
  const [avatarCharId, setAvatarCharId] = useState('');
  const [avatarResults, setAvatarResults] = useState<GenerateAvatarItemResult[] | null>(null);

  const loadChatCutStatus = useCallback(async () => {
    try {
      const st = await explainerApi.chatcutStatus();
      setChatcutStatus(st);
    } catch {
      setChatcutStatus(null);
    }
  }, []);

  const loadVolcStatus = useCallback(async () => {
    try {
      const st = await explainerApi.volcengineVoiceStatus();
      setVolcStatus(st);
      if (st.cluster) setVolcCluster(st.cluster);
      if (st.speakerId) setVolcSpeakerId(st.speakerId);
    } catch {
      setVolcStatus(null);
    }
  }, []);

  const loadAvatarStatus = useCallback(async () => {
    try {
      const st = await explainerApi.avatarStatus();
      setAvatarStatus(st);
    } catch {
      setAvatarStatus(null);
    }
  }, []);

  const loadDetail = useCallback(async () => {
    try {
      const res = await explainerApi.detail(id);
      setProject(res.project);
      setRenderTask(res.renderTask);
      setPersonalTakeInput(res.project.personalTake || '');
      if (res.project.avatarModel) setAvatarModel(res.project.avatarModel);
      else setAvatarModel('local_musetalk');
      if (res.project.avatarPrompt !== undefined) setAvatarPrompt(res.project.avatarPrompt || '');
      if (res.project.avatarCharacterId) setAvatarCharId(res.project.avatarCharacterId);
      setLoadError('');
    } catch (err) {
      setLoadError((err as Error).message);
    }
  }, [id]);

  useEffect(() => {
    void loadDetail();
    void loadChatCutStatus();
    void loadVolcStatus();
    void loadAvatarStatus();
  }, [loadDetail, loadChatCutStatus, loadVolcStatus, loadAvatarStatus]);

  const isComposing = Boolean(renderTask && (renderTask.status === 'queued' || renderTask.status === 'running'));
  useEffect(() => {
    if (!isComposing) return;
    const timer = window.setInterval(() => {
      void explainerApi.detail(id).then((res) => {
        setProject(res.project);
        setRenderTask(res.renderTask);
        if (res.renderTask?.status === 'succeeded') {
          setMediaVersion((v) => v + 1);
          toast('成片与封面已合成 ✅', 'ok');
        } else if (res.renderTask?.status === 'failed') {
          toast('合片失败，请查看任务日志', 'fail');
        }
      }).catch(() => {});
    }, 2000);
    return () => window.clearInterval(timer);
  }, [id, isComposing, toast]);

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

  if (loadError) return <ErrorBox error={loadError} onRetry={() => void loadDetail()} />;
  if (!project) return <Loading />;

  const activeProject = project;
  const isWide = activeProject.aspectRatio === '16:9';
  const accentMeta = THEME_ACCENTS[activeProject.themeAccent || 'lime'];
  const screenWalkthroughSegs = activeProject.segments.filter((s) => s.visualType === 'screen_walkthrough');
  const walkthroughDoneCount = screenWalkthroughSegs.filter((s) => Boolean(s.brollAsset)).length;
  const selectedLocalVoice = activeProject.voiceId
    ? voices.data?.find((v) => v.id === activeProject.voiceId)
    : undefined;
  const unrecordedCount = activeProject.segments.filter((s) => !s.recordingAsset).length;

  async function saveChanges(next: ExplainerProject, silent = false, manageBusy = true) {
    if (manageBusy) setBusy('save');
    try {
      const saved = await explainerApi.update(activeProject.id, {
        title: next.title,
        topic: next.topic,
        mode: next.mode,
        formatPreset: next.formatPreset,
        aspectRatio: next.aspectRatio,
        themeAccent: next.themeAccent,
        targetDuration: next.targetDuration,
        voiceId: next.voiceId || '',
        builtinVoice: next.builtinVoice,
        avatarModel: next.avatarModel,
        avatarPrompt: next.avatarPrompt,
        trimSilence: next.trimSilence,
        coverTitle: next.coverTitle,
        coverSubtitle: next.coverSubtitle,
        packaging: next.packaging,
        chapters: next.chapters,
        segments: next.segments,
      });
      setProject(saved);
      if (!silent) toast('已保存设置与脚本', 'ok');
      return saved;
    } catch (err) {
      toast((err as Error).message, 'fail');
      return null;
    } finally {
      if (manageBusy) setBusy('');
    }
  }

  function updateSegment(segId: string, patch: Partial<ExplainerSegment>) {
    setProject((curr) =>
      curr
        ? {
            ...curr,
            segments: curr.segments.map((s) => (s.id === segId ? { ...s, ...patch } : s)),
          }
        : curr,
    );
  }

  async function handleRegenerateScript() {
    if (!(await confirmAction('重新用 AI 生成口播稿？（已录制的视频/音频与演示素材会保留）'))) return;
    setBusy('script');
    setBusyNotice('正在保存并调用文字模型重写全部段落口播稿与知识图谱，请稍候…');
    toast('已开始 AI 重写口播稿，请稍候…', 'info');
    try {
      await saveChanges(activeProject, true, false);
      const updated = await explainerApi.generateScript(activeProject.id, {
        mode: activeProject.mode,
        targetDuration: activeProject.targetDuration,
        formatPreset: activeProject.formatPreset,
      });
      setProject(updated);
      toast(updated.scriptSource === 'ai' ? 'AI 已更新口播稿' : '文字模型未启用或调用失败，已按结构化模板更新', updated.scriptSource === 'ai' ? 'ok' : 'fail');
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
      await saveChanges(activeProject, true, false);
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

  async function handleSaveVolcengine(e: FormEvent) {
    e.preventDefault();
    if (!volcAppId.trim() || !volcAccessToken.trim() || !volcSpeakerId.trim()) {
      toast('请填写完整的 AppID、Access Token 和 Speaker ID', 'fail');
      return;
    }
    setBusy('volc-save');
    try {
      const st = await explainerApi.saveVolcengineVoice({
        appId: volcAppId.trim(),
        accessToken: volcAccessToken.trim(),
        cluster: volcCluster.trim() || 'volcano_icl',
        speakerId: volcSpeakerId.trim(),
      });
      setVolcStatus(st);
      setVolcAppId('');
      setVolcAccessToken('');
      setVolcOpen(false);
      toast('火山引擎声音复刻配置已加密保存至本机 Server', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy('');
    }
  }

  async function handleDeleteVolcengine() {
    if (!(await confirmAction('清除本机 Server 中保存的火山引擎声音复刻配置？'))) return;
    setBusy('volc-del');
    try {
      const st = await explainerApi.deleteVolcengineVoice();
      setVolcStatus(st);
      setVolcAppId('');
      setVolcAccessToken('');
      toast('已清除火山引擎配置', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy('');
    }
  }

  async function handleSynthesizeVoice() {
    setBusy('synth');
    setBusyNotice('正在保存当前音色与台词配置…');
    toast('已开始逐段合成配音（首次加载本地模型约需 20~60 秒），请勿刷新页面', 'info');
    try {
      const saved = await saveChanges(activeProject, true, false);
      if (!saved) return;

      const targets = synthOverwrite
        ? saved.segments
        : saved.segments.filter((s) => !s.recordingAsset);
      if (!targets.length) {
        toast('全部段落已有录制或配音；如需重配请勾选“重新合成已配音段落”', 'info');
        return;
      }

      const acc: SynthesizeVoiceItemResult[] = [];
      let latestProj = saved;
      setSynthResults([]);

      for (let i = 0; i < targets.length; i += 1) {
        const seg = targets[i];
        setBusyNotice(`正在合成第 ${i + 1}/${targets.length} 段（${seg.label}）…`);
        try {
          const res = await explainerApi.synthesizeVoice(activeProject.id, {
            segIds: [seg.id],
            strategy: synthStrategy,
            overwrite: synthOverwrite,
          });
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
            toast(msg, 'fail');
            break;
          }
        }
      }

      setProject(latestProj);
      const okCount = acc.filter((r) => r.status === 'ok').length;
      const failCount = acc.filter((r) => r.status === 'failed').length;
      const skipCount = acc.filter((r) => r.status === 'skipped').length;
      if (failCount > 0 && okCount === 0) {
        toast(`声音合成失败 ${failCount} 段：${acc.find((r) => r.status === 'failed')?.message || '请检查本地 TTS 或火山引擎配置'}`, 'fail');
      } else {
        toast(`配音合成完成：成功 ${okCount} 段，跳过 ${skipCount} 段${failCount ? `，失败 ${failCount} 段` : ''}`, okCount > 0 ? 'ok' : 'info');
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
      const res = await explainerApi.uploadBroll(activeProject.id, segId, file);
      setProject(res.project);
      setMediaVersion((v) => v + 1);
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
      const res = await explainerApi.deleteMedia(activeProject.id, segId, slot);
      setProject(res.project);
      toast(slot === 'recording' ? '已清除本段录制/配音' : '已清除演示/录屏素材', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy('');
    }
  }

  const avatarModelsList = avatarStatus?.models?.length ? avatarStatus.models : AVATAR_FALLBACK_MODELS;
  const localModelsList = avatarModelsList.filter((m) => m.provider === 'local');
  const cloudModelsList = avatarModelsList.filter((m) => m.provider === 'cloud');
  const activeAvatarModelSpec = avatarModelsList.find((m) => m.id === avatarModel) ?? avatarModelsList[0];
  const isLocalAvatarSelected = avatarModel === 'local_musetalk';
  const hasAnyAvatarSource = Boolean(activeProject.avatarBaseVideoAsset || activeProject.avatarImageAsset);
  const avatarEngineReady = isLocalAvatarSelected
    ? Boolean(avatarStatus?.local?.available)
    : Boolean(avatarStatus?.configured);
  const avatarSourceReady = isLocalAvatarSelected
    ? hasAnyAvatarSource
    : Boolean(activeProject.avatarImageAsset);
  const hasGlobalDefaultAvatar = Boolean(
    avatarStatus?.local?.hasDefaultBaseVideo || avatarStatus?.local?.hasDefaultPortrait,
  );
  const avatarEstimateSec = avatarCandidates.reduce((sum, s) => sum + Math.max(1, s.recordingDurationSec || 5), 0);
  const avatarEstimateUsd = avatarEstimateSec * (activeAvatarModelSpec?.pricePerSecUsd ?? 0);
  const avatarImageUrl = activeProject.avatarImageAsset
    ? `${explainerApi.mediaUrl(activeProject.id, activeProject.avatarImageAsset)}?v=${mediaVersion}`
    : '';
  const avatarBaseVideoUrl = activeProject.avatarBaseVideoAsset
    ? `${explainerApi.mediaUrl(activeProject.id, activeProject.avatarBaseVideoAsset)}?v=${mediaVersion}`
    : '';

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
    setBusy('avatar-vid');
    setBusyNotice('正在检测人脸、标准化 25fps 底片并保存（约 3~10 秒）…');
    try {
      const res = await explainerApi.uploadAvatarBaseVideo(activeProject.id, blob, saveDefault);
      setProject(res.project);
      setMediaVersion((v) => v + 1);
      setAvatarCameraOpen(false);
      await loadAvatarStatus();
      toast(
        `动态底片已保存（${res.uploaded.durationSec}s · ${res.uploaded.width}×${res.uploaded.height}）${saveDefault ? '，并设为全局默认' : ''}`,
        'ok',
      );
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy('');
      setBusyNotice('');
    }
  }

  async function handleDeleteAvatarBaseVideo() {
    setBusy('avatar-vid-del');
    try {
      const res = await explainerApi.deleteAvatarBaseVideo(activeProject.id);
      setProject(res.project);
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
      await loadAvatarStatus();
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
      toast(
        isLocalAvatarSelected
          ? '请先在「数字分身出镜栏」录制动态底片或上传人像照'
          : '云端数字人需要静态人像照，请先上传人像照或拍照',
        'fail',
      );
      return;
    }
    if (isLocalAvatarSelected) {
      if (avatarStatus && !avatarStatus.local.available) {
        toast(avatarStatus.local.reason || '本机未检测到可用 MLX 环境，可改选右侧云端备选模型', 'fail');
        return;
      }
    } else if (!avatarStatus?.configured) {
      toast('尚未配置 fal.ai 视频密钥，可默认使用免费「本地 MuseTalk」，或去「模型管理」添加 fal 密钥', 'fail');
      return;
    }

    const targetSegs = singleSegIds?.length
      ? activeProject.segments.filter((s) => singleSegIds.includes(s.id))
      : avatarCandidates;
    if (!targetSegs.length) {
      toast('当前筛选范围内没有需要生成的段落（请先合成音频，或勾选「重新生成已有出镜视频的段落」）', 'info');
      return;
    }
    const noAudioSeg = targetSegs.find((s) => !s.recordingAsset);
    if (noAudioSeg) {
      toast(`段落「${noAudioSeg.label}」还没有音频，请先合成声音后再生成数字分身`, 'fail');
      return;
    }
    const totalSec = targetSegs.reduce((sum, s) => sum + Math.max(1, s.recordingDurationSec || 5), 0);
    if (isLocalAvatarSelected) {
      if (
        avatarStatus?.local &&
        !avatarStatus.local.cached &&
        !(await confirmAction(
          `首次使用免费「本地 MuseTalk 1.5」将自动从 HuggingFace 下载约 1.8GB 模型权重（之后永久离线 $0 免费，共处理 ${targetSegs.length} 段 / ${totalSec.toFixed(1)}s），确认开始？`,
        ))
      ) {
        return;
      }
    } else {
      const estUsd = totalSec * (activeAvatarModelSpec?.pricePerSecUsd ?? 0.056);
      if (
        !(await confirmAction(
          `将调用云端「${activeAvatarModelSpec.label}」生成 ${targetSegs.length} 段数字分身口播视频（约 ${totalSec.toFixed(1)} 秒音频，预估费用约 $${estUsd.toFixed(2)}），确认开始？`,
        ))
      ) {
        return;
      }
    }

    setBusy('avatar-gen');
    setBusyNotice(`正在保存设置并准备生成 ${targetSegs.length} 段数字分身…`);
    try {
      const saved = await saveChanges(
        {
          ...activeProject,
          avatarModel,
          avatarPrompt: avatarPrompt.trim() || undefined,
        },
        true,
        false,
      );
      if (!saved) return;

      const acc: GenerateAvatarItemResult[] = [];
      let latestProj = saved;
      setAvatarResults([]);

      for (let i = 0; i < targetSegs.length; i += 1) {
        const seg = targetSegs[i];
        setBusyNotice(
          isLocalAvatarSelected
            ? `正在本机免费生成第 ${i + 1}/${targetSegs.length} 段数字分身（${seg.label} · Apple MLX 离线推理）…`
            : `正在云端生成第 ${i + 1}/${targetSegs.length} 段数字分身（${seg.label} · 约需 30~90 秒）…`,
        );
        try {
          const res = await explainerApi.generateAvatar(activeProject.id, {
            segIds: [seg.id],
            model: avatarModel,
            prompt: avatarPrompt.trim() || undefined,
            overwrite: Boolean(singleSegIds?.length) || avatarOverwrite,
          });
          latestProj = res.project;
          setProject(res.project);
          setMediaVersion((v) => v + 1);
          const item = res.results[0] ?? { segId: seg.id, status: 'failed' as const, message: '未返回生成结果' };
          acc.push(item);
          setAvatarResults([...acc]);
        } catch (segErr) {
          const msg = (segErr as Error).message || '数字分身生成失败';
          acc.push({ segId: seg.id, status: 'failed', message: msg });
          setAvatarResults([...acc]);
          if (msg.includes('模型管理') || msg.includes('预算') || msg.includes('HTTP 404')) {
            toast(msg, 'fail');
            break;
          }
        }
      }

      setProject(latestProj);
      if (isLocalAvatarSelected) {
        void loadAvatarStatus();
      }
      const okCount = acc.filter((r) => r.status === 'ok').length;
      const failCount = acc.filter((r) => r.status === 'failed').length;
      if (failCount > 0 && okCount === 0) {
        toast(`数字分身生成失败：${acc.find((r) => r.status === 'failed')?.message || '请稍后重试'}`, 'fail');
      } else {
        toast(`数字分身生成完成：成功 ${okCount} 段${failCount ? `，失败 ${failCount} 段` : ''}`, okCount > 0 ? 'ok' : 'info');
      }
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy('');
      setBusyNotice('');
    }
  }

  async function handleCompose() {
    setBusy('compose');
    setBusyNotice(isWide ? '正在提交 16:9 程序化动效与本地粗剪任务…' : '正在提交本地快速粗剪预览任务…');
    toast(isWide ? '正在提交 16:9 本地粗剪预览任务…' : '已提交本地快速粗剪预览任务', 'info');
    try {
      const saved = await saveChanges(activeProject, true, false);
      if (!saved) return;
      const res = await explainerApi.compose(activeProject.id);
      setProject(res.project);
      setRenderTask(res.job);
      toast('本地粗剪任务已开始渲染', 'info');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy('');
      setBusyNotice('');
    }
  }

  async function handleExportPack() {
    setBusy('pack');
    setBusyNotice(isWide ? '正在本地渲染 16:9 知识图谱、章节条与卡点音效素材包…' : '正在导出标准化 ChatCut / 剪映素材包…');
    toast('正在打包全部动效与音视频素材，请稍候…', 'info');
    try {
      const saved = await saveChanges(activeProject, true, false);
      if (!saved) return;
      const res = await explainerApi.exportPack(activeProject.id);
      setProject(res.project);
      setPackSummary(res.pack);
      setMediaVersion((v) => v + 1);
      toast(`素材包已生成（含 ${res.pack.recordedCount} 段干净口播与精剪提示词）`, 'ok');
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
            <span className={`badge ${activeProject.scriptSource === 'ai' ? 'ok' : 'warn'}`}>
              {activeProject.scriptSource === 'ai' ? 'AI 口播稿' : '结构化模板'}
            </span>
            <span className="chip">{isWide ? '16:9 秋芝风深度教程' : '9:16 竖屏口播'}</span>
            <span className="row" style={{ gap: 5 }}>
              <span className="explainer-accent-dot" style={{ background: accentMeta.hex }} />
              {accentMeta.label}
            </span>
            <span>· {activeProject.mode === 'talking_head' ? '真人露脸模式' : '声音克隆/纯配音模式'}</span>
            <span>· 目标 {activeProject.targetDuration}s</span>
          </div>
        </div>
        <div className="row wrap">
          <button
            type="button"
            className="btn small"
            disabled={Boolean(busy)}
            onClick={() => void saveChanges(activeProject)}
          >
            {busy === 'save' ? '保存中…' : '保存草稿'}
          </button>
          <button
            type="button"
            className="btn small"
            disabled={Boolean(busy) || isComposing}
            onClick={() => void handleRegenerateScript()}
          >
            {busy === 'script' ? '生成中…' : 'AI 重写口播稿'}
          </button>
          <button
            type="button"
            className="btn small"
            disabled={Boolean(busy) || isComposing}
            onClick={() => void handleExportPack()}
          >
            {busy === 'pack' ? '打包中…' : '导出 ChatCut/剪映素材包'}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={Boolean(busy) || isComposing}
            onClick={() => void handleSendToChatCut()}
          >
            {busy === 'chatcut' ? '同步到 ChatCut…' : '一键发送到 ChatCut Desktop（自动装配 6 轨）'}
          </button>
        </div>
      </div>

      {/* 全局设置与封面 */}
      {busyNotice && (
        <div className="explainer-busy-banner" role="status" aria-live="polite">
          <span className="badge job-running">处理中</span>
          <span>{busyNotice}</span>
        </div>
      )}
      <section className="card stack">
        <div className="form-grid cols-3">
          <Field size="full" label="作品标题">
            <input
              maxLength={80}
              value={activeProject.title}
              onChange={(e) => setProject({ ...activeProject, title: e.target.value })}
            />
          </Field>
          <Field size="full" label="出镜模式">
            <select
              value={activeProject.mode}
              onChange={(e) => setProject({ ...activeProject, mode: e.target.value as ExplainerMode })}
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
                  setProject({ ...activeProject, voiceId: v.slice(6) });
                } else {
                  setProject({ ...activeProject, voiceId: undefined, builtinVoice: v.slice(8) });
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
          <Field size="full" label={isWide ? '16:9 封面大字' : '视频号 6:7 封面大字'}>
            <input
              maxLength={24}
              value={activeProject.coverTitle}
              onChange={(e) => setProject({ ...activeProject, coverTitle: e.target.value })}
            />
          </Field>
          <Field size="full" label="封面副标题">
            <input
              maxLength={32}
              value={activeProject.coverSubtitle}
              onChange={(e) => setProject({ ...activeProject, coverSubtitle: e.target.value })}
            />
          </Field>
          <Field size="full" label="背景音乐（人声自动闪避）">
            <select
              value={activeProject.packaging.bgmPreset}
              onChange={(e) =>
                setProject({
                  ...activeProject,
                  packaging: {
                    ...activeProject.packaging,
                    bgmPreset: e.target.value as ExplainerProject['packaging']['bgmPreset'],
                  },
                })
              }
            >
              {(Object.keys(BGM_LABELS) as Array<keyof typeof BGM_LABELS>).map((k) => (
                <option key={k} value={k}>
                  {BGM_LABELS[k]}
                </option>
              ))}
            </select>
          </Field>
        </div>

        <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <div className="row wrap">
            <span className="small muted">品牌高亮色：</span>
            {(Object.keys(THEME_ACCENTS) as ExplainerThemeAccent[]).map((key) => {
              const meta = THEME_ACCENTS[key];
              const active = (activeProject.themeAccent || 'lime') === key;
              return (
                <button
                  key={key}
                  type="button"
                  className={`explainer-accent-pill compact ${active ? 'active' : ''}`}
                  style={{ '--pill-accent': meta.hex } as CSSProperties}
                  onClick={() => setProject({ ...activeProject, themeAccent: key })}
                >
                  <span className="explainer-accent-dot" style={{ background: meta.hex }} />
                  <span>{meta.label}</span>
                </button>
              );
            })}
          </div>
          <div className="row wrap">
            <label className="check-opt">
              <input
                type="checkbox"
                checked={activeProject.trimSilence}
                onChange={(e) => setProject({ ...activeProject, trimSilence: e.target.checked })}
              />
              自动裁切口播长气口/停顿（silencedetect）
            </label>
            <label className="check-opt">
              <input
                type="checkbox"
                checked={activeProject.packaging.hardSubtitles}
                onChange={(e) =>
                  setProject({
                    ...activeProject,
                    packaging: { ...activeProject.packaging, hardSubtitles: e.target.checked },
                  })
                }
              />
              烧录安全区双行字幕
            </label>
          </div>
        </div>
      </section>

      {/* 声音克隆配音栏（本地 Qwen3-TTS 优先 · 火山引擎兜底） */}
      <section className="card stack explainer-voice-card">
        <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <div className="stack tight">
            <div className="row wrap" style={{ gap: 8 }}>
              <h2>声音克隆配音栏（本地 Qwen3-TTS 优先 · 火山引擎兜底）</h2>
              <span className={`badge ${volcStatus?.configured ? 'ok' : 'warn'}`}>
                {volcStatus?.configured
                  ? `火山引擎已配置（${volcStatus.source === 'env' ? '环境变量' : '加密保存'} · AppID ${volcStatus.appIdMasked || '****'}）`
                  : '火山引擎未配置（可选兜底）'}
              </span>
            </div>
            <div className="row wrap small muted" style={{ gap: 10 }}>
              <span>
                当前本地音色：
                <strong style={{ color: 'var(--text-primary)' }}>
                  {selectedLocalVoice
                    ? `${selectedLocalVoice.name}（${selectedLocalVoice.mode === 'clone' ? 'Qwen3-TTS 克隆声线' : selectedLocalVoice.voice}）`
                    : `内置音色 ${activeProject.builtinVoice || 'Vivian'}`}
                </strong>
              </span>
              {volcStatus?.configured && volcStatus.speakerId && (
                <span>
                  · 火山兜底音色：<code>{volcStatus.speakerId}</code> ({volcStatus.cluster})
                </span>
              )}
              <a href={href('assets', 'voices')}>去资产库管理/克隆声音 →</a>
            </div>
          </div>

          <button
            type="button"
            className="btn small ghost"
            onClick={() => setVolcOpen((v) => !v)}
          >
            {volcOpen ? '收起火山引擎配置 ▲' : '火山引擎声音复刻兜底配置 ▼'}
          </button>
        </div>

        <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'flex-end' }}>
          <div className="row wrap" style={{ alignItems: 'flex-end' }}>
            <Field size="md" label="合成策略">
              <select
                value={synthStrategy}
                disabled={Boolean(busy) || isComposing}
                onChange={(e) => setSynthStrategy(e.target.value as SynthesizeVoiceStrategy)}
              >
                {(Object.keys(SYNTH_STRATEGY_LABELS) as SynthesizeVoiceStrategy[]).map((key) => (
                  <option key={key} value={key}>
                    {SYNTH_STRATEGY_LABELS[key]}
                  </option>
                ))}
              </select>
            </Field>
            <label className="check-opt small" style={{ paddingBottom: 6 }}>
              <input
                type="checkbox"
                checked={synthOverwrite}
                disabled={Boolean(busy) || isComposing}
                onChange={(e) => setSynthOverwrite(e.target.checked)}
              />
              重新合成已配音段落
            </label>
          </div>

          <div className="row wrap">
            <span className="muted small explainer-num">
              待配音 {unrecordedCount}/{activeProject.segments.length} 段
            </span>
            <button
              type="button"
              className="btn primary"
              disabled={Boolean(busy) || isComposing}
              onClick={() => void handleSynthesizeVoice()}
            >
              {busy === 'synth' ? '正在合成配音…' : '为未录段合成声音'}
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
          </div>
        )}

        {volcOpen && (
          <form className="explainer-volc-panel stack tight" onSubmit={handleSaveVolcengine}>
            <div className="row wrap" style={{ justifyContent: 'space-between' }}>
              <strong className="small">火山引擎声音复刻兜底（AppID / Access Token / Cluster / Speaker ID）</strong>
              <span className="muted small">密钥仅加密保存于本机 Server 私有目录，绝不缓存在浏览器中</span>
            </div>
            {volcStatus?.configured && (
              <div className="muted small">
                当前生效来源：{volcStatus.source === 'env' ? '环境变量' : '本机加密配置'} · AppID：
                <code>{volcStatus.appIdMasked || '****'}</code> · Cluster：<code>{volcStatus.cluster}</code>
                {volcStatus.speakerId ? (
                  <>
                    {' '}
                    · Speaker ID：<code>{volcStatus.speakerId}</code>
                  </>
                ) : null}
              </div>
            )}
            <div className="form-grid cols-2">
              <Field size="full" label="AppID">
                <input
                  required
                  autoComplete="off"
                  placeholder={volcStatus?.appIdMasked ? `已配置（${volcStatus.appIdMasked}），重填可覆盖` : '输入火山引擎 AppID'}
                  value={volcAppId}
                  disabled={Boolean(busy)}
                  onChange={(e) => setVolcAppId(e.target.value)}
                />
              </Field>
              <Field size="full" label="Access Token">
                <input
                  required
                  type="password"
                  autoComplete="off"
                  placeholder="输入 Access Token（保存后自动清空输入框）"
                  value={volcAccessToken}
                  disabled={Boolean(busy)}
                  onChange={(e) => setVolcAccessToken(e.target.value)}
                />
              </Field>
              <Field size="full" label="Cluster" hint="声音复刻默认 volcano_icl">
                <input
                  autoComplete="off"
                  placeholder="volcano_icl"
                  value={volcCluster}
                  disabled={Boolean(busy)}
                  onChange={(e) => setVolcCluster(e.target.value)}
                />
              </Field>
              <Field size="full" label="Speaker ID（声音复刻音色 ID）">
                <input
                  required
                  autoComplete="off"
                  placeholder="例如 S_xxxxxxxx"
                  value={volcSpeakerId}
                  disabled={Boolean(busy)}
                  onChange={(e) => setVolcSpeakerId(e.target.value)}
                />
              </Field>
            </div>
            <div className="row wrap" style={{ justifyContent: 'space-between' }}>
              <div className="row wrap">
                <button type="submit" className="btn small primary" disabled={Boolean(busy)}>
                  {busy === 'volc-save' ? '保存中…' : '保存火山引擎配置'}
                </button>
                {volcStatus?.configured && volcStatus.source === 'user' && (
                  <button
                    type="button"
                    className="btn small danger ghost"
                    disabled={Boolean(busy)}
                    onClick={() => void handleDeleteVolcengine()}
                  >
                    {busy === 'volc-del' ? '清除中…' : '清除用户配置'}
                  </button>
                )}
              </div>
            </div>
          </form>
        )}
      </section>

      {/* 数字分身出镜栏（默认本机 MuseTalk 1.5 MLX 免费 · fal.ai 云端备选） */}
      <section className="card stack explainer-avatar-card">
        <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <div className="stack tight">
            <div className="row wrap" style={{ gap: 8 }}>
              <h2>数字分身出镜栏（本地免费默认 · 云端备选）</h2>
              <span className={`badge ${avatarStatus?.local?.available ? 'ok' : 'warn'}`}>
                {avatarStatus?.local?.available
                  ? `本地 MuseTalk MLX 已就绪 · 免费 ($0) · ${avatarStatus.local.cached ? '权重已缓存' : '首次自动下载 ~1.8GB'}`
                  : avatarStatus?.local?.reason || '本地 MLX 未就绪'}
              </span>
              <span className={`badge ${avatarStatus?.configured ? 'ok' : ''}`}>
                {avatarStatus?.configured
                  ? `云端备选：${avatarStatus.providerLabel || 'fal.ai'} 已就绪`
                  : '云端备选：未配置 fal.ai'}
              </span>
            </div>
            <div className="row wrap small muted" style={{ gap: 10 }}>
              <span>
                推荐一次性录制或上传 5~15 秒自然底片视频存为默认，以后每期用本地 MLX 永久 $0 免费对齐「克隆音色」嘴型；照片也同样支持。
              </span>
              {!isLocalAvatarSelected && !avatarStatus?.configured && <a href={href('models')}>去模型管理配置 fal 视频模型 →</a>}
            </div>
          </div>
          <div className="row wrap">
            {hasGlobalDefaultAvatar && !activeProject.avatarBaseVideoAsset && (
              <button
                type="button"
                className="btn small primary"
                disabled={Boolean(busy) || isComposing}
                onClick={() => void handleApplyDefaultAvatar()}
              >
                {busy === 'avatar-def-apply' ? '套用中…' : '✨ 套用我的默认分身（免重录）'}
              </button>
            )}
            {hasAnyAvatarSource && (
              <button
                type="button"
                className="btn small"
                disabled={Boolean(busy) || isComposing}
                onClick={() => void handleSaveDefaultAvatar()}
              >
                {busy === 'avatar-def-save' ? '保存中…' : '设为全局默认'}
              </button>
            )}
            {activeProject.avatarBaseVideoAsset && (
              <button
                type="button"
                className="btn small danger ghost"
                disabled={Boolean(busy) || isComposing}
                onClick={() => void handleDeleteAvatarBaseVideo()}
              >
                移除底片视频
              </button>
            )}
            {activeProject.avatarImageAsset && (
              <button
                type="button"
                className="btn small danger ghost"
                disabled={Boolean(busy) || isComposing}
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
                  className="explainer-avatar-thumb"
                  src={avatarBaseVideoUrl}
                  autoPlay
                  loop
                  muted
                  playsInline
                />
                <span className="explainer-avatar-kind-tag video">
                  动态底片 · {activeProject.avatarBaseVideoDurationSec ?? ''}s（推荐）
                </span>
              </div>
            ) : avatarImageUrl ? (
              <div className="explainer-avatar-thumb-wrap">
                <img
                  className="explainer-avatar-thumb"
                  src={avatarImageUrl}
                  alt="当前数字分身人像照"
                />
                <span className="explainer-avatar-kind-tag">静态人像照</span>
              </div>
            ) : (
              <div className="explainer-avatar-placeholder muted small">
                尚未设置底片或人像照
                <br />
                （录制 10 秒底片视频效果最自然）
              </div>
            )}
            <div className="row wrap">
              <button
                type="button"
                className="btn small primary"
                disabled={Boolean(busy) || isComposing}
                onClick={() => setAvatarCameraOpen((v) => !v)}
              >
                {avatarCameraOpen ? '关闭录制/拍照' : '🎥 录 10 秒底片 / 拍照'}
              </button>
              <label className="btn small" style={{ cursor: 'pointer' }}>
                {busy === 'avatar-vid' ? '处理中…' : '上传底片视频'}
                <input
                  type="file"
                  accept="video/mp4,video/quicktime,video/webm"
                  hidden
                  disabled={Boolean(busy) || isComposing}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.currentTarget.value = '';
                    if (file) void handleUploadAvatarBaseVideo(file, true);
                  }}
                />
              </label>
              <label className="btn small" style={{ cursor: 'pointer' }}>
                {busy === 'avatar-img' ? '上传中…' : '上传人像照'}
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  hidden
                  disabled={Boolean(busy) || isComposing}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.currentTarget.value = '';
                    if (file) void handleUploadAvatarPortrait(file);
                  }}
                />
              </label>
            </div>
            {charactersWithPortrait.length > 0 && (
              <div className="row wrap" style={{ alignItems: 'center' }}>
                <select
                  value={avatarCharId}
                  disabled={Boolean(busy) || isComposing}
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
                  disabled={!avatarCharId || Boolean(busy) || isComposing}
                  onClick={() => void handleApplyCharacterAvatar()}
                >
                  套用角色
                </button>
              </div>
            )}
            <span className="muted small">动态底片可复用在所有期视频；无底片时自动使用静态人像照。</span>
          </div>

          <div className="stack grow" style={{ justifyContent: 'space-between' }}>
            <div className="form-grid cols-2">
              <Field size="full" label="口型同步引擎" hint={activeAvatarModelSpec?.description}>
                <select
                  value={avatarModel}
                  disabled={Boolean(busy) || isComposing}
                  onChange={(e) => setAvatarModel(e.target.value as ExplainerAvatarModel)}
                >
                  <optgroup label="本地免费（Apple Silicon MLX · $0）">
                    {localModelsList.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label}
                      </option>
                    ))}
                  </optgroup>
                  <optgroup label="云端备选（fal.ai · 按秒计费）">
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
                  disabled={Boolean(busy) || isComposing}
                  onChange={(e) => setAvatarScope(e.target.value as ExplainerAvatarScope)}
                >
                  <option value="key_presenter">仅主出镜段（开场 / 分屏大纲 / 结尾）</option>
                  <option value="all_on_camera">全部非黑卡段（含图谱与录屏左下角圆形画中画）</option>
                </select>
              </Field>
            </div>

            {!isLocalAvatarSelected && (
              <Field size="full" label="云端表情神态提示词（可选，英文/短句效果更佳）">
                <input
                  maxLength={300}
                  placeholder="例如：Natural tech host speaking warmly, subtle hand gestures, steady eye contact"
                  value={avatarPrompt}
                  disabled={Boolean(busy) || isComposing}
                  onChange={(e) => setAvatarPrompt(e.target.value)}
                />
              </Field>
            )}

            <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <label className="check-opt small">
                <input
                  type="checkbox"
                  checked={avatarOverwrite}
                  disabled={Boolean(busy) || isComposing}
                  onChange={(e) => setAvatarOverwrite(e.target.checked)}
                />
                重新生成已有出镜视频的段落
              </label>

              <div className="row wrap" style={{ alignItems: 'center' }}>
                <span className="muted small explainer-num">
                  {isLocalAvatarSelected
                    ? `待生成 ${avatarCandidates.length} 段 · 共 ${avatarEstimateSec.toFixed(1)}s · 免费（本机 MLX · $0）`
                    : `待生成 ${avatarCandidates.length} 段 · 共 ${avatarEstimateSec.toFixed(1)}s · 预估约 $${avatarEstimateUsd.toFixed(2)}`}
                </span>
                <button
                  type="button"
                  className="btn primary"
                  disabled={Boolean(busy) || isComposing || !avatarEngineReady || !avatarSourceReady}
                  onClick={() => void handleGenerateAvatar()}
                >
                  {busy === 'avatar-gen'
                    ? '正在生成数字分身…'
                    : isLocalAvatarSelected
                      ? '免费生成数字分身视频'
                      : '生成数字分身视频（云端）'}
                </button>
              </div>
            </div>
          </div>
        </div>

        {avatarCameraOpen && (
          <AvatarCameraModal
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
          </div>
        )}
      </section>

      {/* 静音录屏任务清单（当存在 screen_walkthrough 段落时展示） */}
      {screenWalkthroughSegs.length > 0 && (
        <section className="card stack explainer-walkthrough-card">
          <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <div className="stack tight">
              <h2>静音录屏任务清单</h2>
              <span className="muted small">
                声音已由克隆配音/口播覆盖，只需按下列章节动作录屏（无需说话，拖入或点击上传即可）。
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
              return (
                <div className={`explainer-walkthrough-row ${uploaded ? 'done' : ''}`} key={seg.id}>
                  <div className="stack tight grow">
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
                    <label className={`btn small ${uploaded ? '' : 'primary'}`} style={{ cursor: 'pointer' }}>
                      {busy === `broll:${seg.id}`
                        ? '上传中…'
                        : uploaded
                          ? '更换静音录屏（无需说话）'
                          : '上传静音录屏（无需说话）'}
                      <input
                        type="file"
                        accept="video/mp4,video/quicktime,video/webm,image/png,image/jpeg,image/webp"
                        hidden
                        disabled={Boolean(busy) || isComposing}
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          e.currentTarget.value = '';
                          if (file) void handleUploadBroll(seg.id, file);
                        }}
                      />
                    </label>
                    {uploaded && (
                      <button
                        type="button"
                        className="btn small ghost"
                        disabled={Boolean(busy) || isComposing}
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

          return (
            <section className={`card explainer-seg ${seg.recordingAsset ? 'has-rec' : ''}`} key={seg.id}>
              <div className="explainer-seg-head">
                <div className="row wrap">
                  <span className="chip">#{idx + 1}</span>
                  {chapter && (
                    <span className="explainer-chapter-pill">
                      {chapter.badge} {chapter.title}
                    </span>
                  )}
                  <strong>{seg.label}</strong>
                  {!seg.recordingAsset ? (
                    <span className="badge warn">待配音</span>
                  ) : seg.avatarModel ? (
                    <span className="badge ok explainer-num">
                      数字分身 · {AVATAR_MODEL_SHORT_LABELS[seg.avatarModel]} · {seg.recordingDurationSec ?? 0}s
                    </span>
                  ) : seg.voiceProvider === 'local' ? (
                    <span className="badge ok explainer-num">本地克隆 · {seg.recordingDurationSec ?? 0}s</span>
                  ) : seg.voiceProvider === 'volcengine' ? (
                    <span className="badge ok explainer-num">火山引擎 · {seg.recordingDurationSec ?? 0}s</span>
                  ) : seg.recordingHasVideo ? (
                    <span className="badge ok explainer-num">实录视频 · {seg.recordingDurationSec ?? 0}s</span>
                  ) : (
                    <span className="badge ok explainer-num">实录音频 · {seg.recordingDurationSec ?? 0}s</span>
                  )}
                </div>
                <div className="row wrap">
                  {seg.visualType !== 'chapter_bumper' && (
                    <button
                      type="button"
                      className="btn small"
                      disabled={
                        Boolean(busy) ||
                        isComposing ||
                        !seg.recordingAsset ||
                        !avatarSourceReady ||
                        !avatarEngineReady
                      }
                      title={
                        !avatarSourceReady
                          ? isLocalAvatarSelected
                            ? '请先在上方「数字分身出镜栏」录制底片或上传人像照'
                            : '云端模型需要静态人像照，请先上传人像照'
                          : !seg.recordingAsset
                            ? '请先合成克隆音频或录制音频'
                            : isLocalAvatarSelected
                              ? '用本机 MuseTalk MLX 免费生成本段对口型出镜视频'
                              : '用上方数字分身人像照与本段配音生成云端数字人视频'
                      }
                      onClick={() => void handleGenerateAvatar([seg.id])}
                    >
                      {seg.avatarModel ? '重生成数字分身' : isLocalAvatarSelected ? '免费生成分身' : '生成数字分身'}
                    </button>
                  )}
                  <button
                    type="button"
                    className={`btn small ${isRecordingHere ? '' : 'primary'}`}
                    disabled={Boolean(busy) || isComposing}
                    onClick={() => setRecordingSegId(isRecordingHere ? null : seg.id)}
                  >
                    {isRecordingHere ? '收起录制台' : seg.recordingAsset ? '重新提词录制' : '网页提词录制'}
                  </button>
                  <label className="btn small" style={{ cursor: 'pointer' }}>
                    上传视频/音频
                    <input
                      type="file"
                      accept="video/*,audio/*"
                      hidden
                      disabled={Boolean(busy) || isComposing}
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        e.currentTarget.value = '';
                        if (file) void handleUploadRecording(seg.id, file);
                      }}
                    />
                  </label>
                  {seg.recordingAsset && (
                    <button
                      type="button"
                      className="btn small ghost"
                      disabled={Boolean(busy) || isComposing}
                      onClick={() => void handleDeleteMedia(seg.id, 'recording')}
                    >
                      清除录制
                    </button>
                  )}
                </div>
              </div>

              {isRecordingHere && (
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
                  <Field size="full" label="口播台词（短句更顺口，自动按字数切双行字幕）">
                    <textarea
                      rows={3}
                      maxLength={400}
                      value={seg.narration}
                      onChange={(e) => updateSegment(seg.id, { narration: e.target.value })}
                    />
                  </Field>
                  {recUrl && !isRecordingHere && (
                    <div className="stack tight">
                      <span className="muted small">已保存本段配音/实录回放：</span>
                      {seg.recordingHasVideo ? (
                        <video controls playsInline src={recUrl} style={{ maxHeight: 180, borderRadius: 8, background: '#000' }} />
                      ) : (
                        <audio controls src={recUrl} />
                      )}
                    </div>
                  )}
                </div>

                <div className="explainer-visual-box">
                  <div className="form-row">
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
                        <div className="row wrap" style={{ justifyContent: 'space-between' }}>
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
                        <label className="btn small" style={{ cursor: 'pointer' }}>
                          {seg.brollAsset ? '更换静音录屏（无需说话）' : '上传静音录屏（无需说话）'}
                          <input
                            type="file"
                            accept="video/mp4,video/quicktime,video/webm,image/png,image/jpeg,image/webp"
                            hidden
                            disabled={Boolean(busy) || isComposing}
                            onChange={(e) => {
                              const file = e.target.files?.[0];
                              e.currentTarget.value = '';
                              if (file) void handleUploadBroll(seg.id, file);
                            }}
                          />
                        </label>
                        {seg.brollAsset && (
                          <button
                            type="button"
                            className="btn small ghost"
                            disabled={Boolean(busy) || isComposing}
                            onClick={() => void handleDeleteMedia(seg.id, 'broll')}
                          >
                            移除素材
                          </button>
                        )}
                      </div>
                      <label className="check-opt small">
                        <input
                          type="checkbox"
                          checked={Boolean(seg.pipCamera)}
                          onChange={(e) => updateSegment(seg.id, { pipCamera: e.target.checked })}
                        />
                        角落叠加真人画中画（需本段有录像）
                      </label>
                      {brollUrl &&
                        (seg.brollKind === 'video' ? (
                          <video className="explainer-broll-thumb" controls src={brollUrl} />
                        ) : (
                          <img className="explainer-broll-thumb" alt="静音录屏/截图预览" src={brollUrl} />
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
                        <label className="btn small" style={{ cursor: 'pointer' }}>
                          {seg.brollAsset ? '更换概念图/录屏' : '上传概念图、截图或录屏'}
                          <input
                            type="file"
                            accept="image/png,image/jpeg,image/webp,video/mp4,video/quicktime,video/webm"
                            hidden
                            disabled={Boolean(busy) || isComposing}
                            onChange={(e) => {
                              const file = e.target.files?.[0];
                              e.currentTarget.value = '';
                              if (file) void handleUploadBroll(seg.id, file);
                            }}
                          />
                        </label>
                        {seg.brollAsset && (
                          <button
                            type="button"
                            className="btn small ghost"
                            disabled={Boolean(busy) || isComposing}
                            onClick={() => void handleDeleteMedia(seg.id, 'broll')}
                          >
                            移除素材
                          </button>
                        )}
                      </div>
                      {seg.visualType === 'screen_demo' && (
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
                          <video className="explainer-broll-thumb" controls src={brollUrl} />
                        ) : (
                          <img className="explainer-broll-thumb" alt="演示截图预览" src={brollUrl} />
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

                  {(seg.visualType === 'talking_head' || seg.visualType === 'talking_full') && !seg.recordingHasVideo && (
                    <p className="muted small">
                      提示：当前段未上传露脸录像，合片时将使用配音搭配主题视觉背景（或可点击左上「网页提词录制」）。
                    </p>
                  )}
                </div>
              </div>
            </section>
          );
        })}
      </div>

      {/* 路线 A：ChatCut Desktop 精剪交付（推荐） */}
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
              自动输出干净无贴片 A-roll（已裁短气口并归一化 -16 LUFS）、静音录屏 / B-roll、SRT 字幕、{isWide ? '16:9 横屏封面' : '6:7 封面'}与精剪提示词；并通过本机 MCP 一键建立 {isWide ? '16:9' : '9:16'} ChatCut 工程完成 6 轨自动装配。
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
              disabled={Boolean(busy) || isComposing}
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
              disabled={Boolean(busy) || isComposing}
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
            <div className="row wrap">
              <a className="btn small primary" href={explainerApi.mediaUrl(activeProject.id, 'chatcut_pack.zip', true)}>
                下载素材包 ZIP
              </a>
              {(packSummary?.arollAsset || activeProject.lastPackExportedAt) && (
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
      </section>

      {/* 本地快速粗剪预览（FFmpeg 一键合片） */}
      <section className="card stack">
        <div className="row wrap" style={{ justifyContent: 'space-between' }}>
          <div className="stack tight">
            <h2>本地快速粗剪预览（FFmpeg 合片）</h2>
            <p className="muted small">适合直接快速预览或无需精剪时直接发布，已支持真人口播、静音录屏与未录段声音克隆兜底。</p>
          </div>
          <div className="row wrap">
            {renderTask && (
              <span className={`badge ${renderTask.status === 'succeeded' ? 'ok' : renderTask.status === 'failed' ? 'fail' : 'job-running'}`}>
                {renderTask.stage || renderTask.status}
                {renderTask.progress ? ` (${renderTask.progress[0]}/${renderTask.progress[1]})` : ''}
              </span>
            )}
            <button
              type="button"
              className="btn"
              disabled={Boolean(busy) || isComposing}
              onClick={() => void handleCompose()}
            >
              {isComposing ? '合片中…' : activeProject.finalReady ? '重新本地快速合片' : '生成本地粗剪预览'}
            </button>
          </div>
        </div>

        {activeProject.finalReady ? (
          <div className={`explainer-output-grid${isWide ? ' wide' : ''}`}>
            <div className="stack tight">
              <span className="small muted">{isWide ? '16:9 宽屏成片预览' : '9:16 竖屏成片预览'}</span>
              <video
                className={`explainer-preview-video${isWide ? ' wide' : ''}`}
                controls
                playsInline
                src={`${explainerApi.mediaUrl(activeProject.id, 'final.mp4')}?v=${mediaVersion}`}
              />
            </div>
            <div className="stack tight">
              <span className="small muted">{isWide ? '16:9 宽屏封面预览' : '视频号 6:7 封面预览'}</span>
              <img
                className={`explainer-preview-cover${isWide ? ' wide' : ''}`}
                alt={isWide ? '16:9 宽屏封面' : '视频号 6:7 封面'}
                src={`${explainerApi.mediaUrl(activeProject.id, isWide ? 'cover_16_9.png' : 'cover_6_7.png')}?v=${mediaVersion}`}
              />
            </div>
            <div className="stack">
              <p className="small muted">
                已完成气口裁切、人声响度统一（-16 LUFS）、安全区硬字幕、BGM 闪避与{isWide ? ' 16:9 宽屏封面' : '视频号 6:7 封面'}生成。
              </p>
              <div className="row wrap">
                <a className="btn primary small" href={explainerApi.mediaUrl(activeProject.id, 'final.mp4', true)}>
                  下载成片 MP4
                </a>
                {isWide ? (
                  <>
                    <a className="btn small" href={explainerApi.mediaUrl(activeProject.id, 'cover_16_9.png', true)}>
                      下载 16:9 封面
                    </a>
                    <a className="btn small" href={explainerApi.mediaUrl(activeProject.id, 'cover.png', true)}>
                      下载 9:16 封面
                    </a>
                  </>
                ) : (
                  <>
                    <a className="btn small" href={explainerApi.mediaUrl(activeProject.id, 'cover_6_7.png', true)}>
                      下载 6:7 封面
                    </a>
                    <a className="btn small" href={explainerApi.mediaUrl(activeProject.id, 'cover.png', true)}>
                      下载 9:16 封面
                    </a>
                  </>
                )}
                <a className="btn small" href={explainerApi.mediaUrl(activeProject.id, 'subtitles.srt', true)}>
                  下载 SRT 字幕
                </a>
              </div>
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
            </div>
          </div>
        ) : (
          <p className="muted small">
            录制任意段落或点击上方「为未录段合成声音」，再点击「生成本地粗剪预览」或「一键发送到 ChatCut Desktop（自动装配 6 轨）」。
          </p>
        )}
      </section>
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
