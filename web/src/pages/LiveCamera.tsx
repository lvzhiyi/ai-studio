import { useEffect, useRef, useState } from 'react';
import { captureClip, LIVE_TRIAL_SECONDS, mmss, pickRecorderMime } from '../explainer-live';

type CameraProps = {
  wide: boolean;
  beforeRecord: () => Promise<boolean>;
  onUpload: (blob: Blob) => void;
  onClose: () => void;
  onRecording: (active: boolean) => void;
};

type Phase = 'opening' | 'ready' | 'preparing' | 'trial' | 'review' | 'recording' | 'stopping' | 'failed';

export function LiveCamera({ wide, beforeRecord, onUpload, onClose, onRecording }: CameraProps) {
  const [phase, setPhase] = useState<Phase>('opening');
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState('');
  const [trialUrl, setTrialUrl] = useState('');
  const preview = useRef<HTMLVideoElement>(null);
  const camera = useRef<MediaStream | null>(null);
  const session = useRef<ReturnType<typeof captureClip> | null>(null);
  const preparing = useRef(false);

  useEffect(() => {
    if (trialUrl) return () => URL.revokeObjectURL(trialUrl);
  }, [trialUrl]);

  useEffect(() => {
    let disposed = false;
    async function open() {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
        throw new Error('请使用本机地址或 HTTPS 打开，或导入视频。');
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true },
        video: { facingMode: 'user', width: { ideal: wide ? 1280 : 720 }, height: { ideal: wide ? 720 : 1280 } },
      });
      if (disposed) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      camera.current = stream;
      if (preview.current) preview.current.srcObject = stream;
      setPhase('ready');
    }
    void open().catch(err => {
      if (disposed) return;
      setPhase('failed');
      setError(`无法启用摄像头和麦克风。请检查权限或改为导入视频。${err.message}`);
    });
    return () => {
      disposed = true;
      session.current?.dispose();
      session.current = null;
      camera.current?.getTracks().forEach(track => track.stop());
      camera.current = null;
    };
  }, [wide]);

  async function start(mode: 'trial' | 'take') {
    const stream = camera.current;
    if (!stream || session.current || preparing.current || (phase !== 'ready' && phase !== 'review')) return;
    setError('');
    setTrialUrl('');
    setElapsed(0);
    const trial = mode === 'trial';
    const connected = () => stream.active && stream.getTracks().every(track => track.readyState === 'live');
    if (!connected()) {
      setError('摄像头或麦克风已断开，请关闭后重新打开。');
      setPhase('failed');
      return;
    }
    if (!trial) {
      preparing.current = true;
      setPhase('preparing');
      try {
        if (!await beforeRecord()) {
          if (camera.current === stream) setPhase('ready');
          return;
        }
      } catch (err) {
        if (camera.current === stream) {
          setError(err instanceof Error ? err.message : '保存失败，请稍后重试。');
          setPhase('ready');
        }
        return;
      } finally {
        preparing.current = false;
      }
      if (camera.current !== stream) return;
    }
    try {
      if (!connected()) throw new Error();
      const mimeType = pickRecorderMime(true);
      const recorder = new MediaRecorder(stream, {
        ...(mimeType && { mimeType }), videoBitsPerSecond: 2_700_000, audioBitsPerSecond: 128_000,
      });
      session.current = captureClip(recorder, mode, {
        onElapsed: setElapsed,
        onStopping: () => setPhase('stopping'),
        onFinish: blob => {
          session.current = null;
          if (!trial) onRecording(false);
          if (!blob) {
            setError('没有录到有效视频，请检查麦克风和摄像头。');
            setPhase('ready');
          } else if (trial) {
            setTrialUrl(URL.createObjectURL(blob));
            setPhase('review');
          } else {
            onUpload(blob);
          }
        },
      });
      if (!trial) onRecording(true);
      setPhase(trial ? 'trial' : 'recording');
    } catch {
      setPhase('failed');
      setError('录制无法启动，请检查设备和浏览器权限，或改用「导入视频」。');
    }
  }

  return (
    <div className="stack tight">
      <video ref={preview} hidden={phase === 'review'} autoPlay muted playsInline className="live-viewfinder" aria-label="摄像头取景" />
      {phase === 'review' && <video src={trialUrl} controls playsInline aria-label="试录回放"
        onError={() => setError('当前浏览器无法回放试录，请更换浏览器或导入视频。')} />}
      <div className="row wrap">
        {phase === 'opening' && <span role="status">正在打开摄像头与麦克风…</span>}
        {phase === 'preparing' && <span role="status">正在准备正式录制…</span>}
        {phase === 'ready' && <>
          <button className="btn primary" type="button" onClick={() => void start('take')}>开始录制</button>
          <button className="btn" type="button" onClick={() => void start('trial')}>试录 {LIVE_TRIAL_SECONDS} 秒</button>
        </>}
        {phase === 'trial' && <span role="status" className="badge warn explainer-num">
          试录中 {Math.max(0, LIVE_TRIAL_SECONDS - elapsed)} 秒后结束
        </span>}
        {phase === 'review' && <>
          <button type="button" className="btn primary" onClick={() => {
            setTrialUrl('');
            setError('');
            setPhase('ready');
          }}>返回取景</button>
          <button className="btn" type="button" onClick={() => void start('trial')}>重新试录</button>
        </>}
        {phase === 'recording' && <>
          <span className="badge warn explainer-num">录制中 {mmss(elapsed)}</span>
          <button type="button" className="btn primary" onClick={() => session.current?.stop()}>结束并自动处理</button>
        </>}
        {phase === 'stopping' && <span role="status">正在结束录制…</span>}
        {phase !== 'recording' && phase !== 'stopping' && phase !== 'preparing' &&
          <button className="btn" type="button" onClick={onClose}>关闭摄像头</button>}
      </div>
      {error ? <span className="error-box" role="alert">{error}</span>
        : <span className="muted small">{phase === 'review'
          ? '播放试录，检查构图和原声。试录仅在本页回放，返回取景或关闭后丢弃。'
          : phase === 'recording' ? '接近 10 分钟或 256 MB 时，录制将自动结束。'
          : '镜头与眼睛齐平，面朝柔光。试录仅供本地回放，不上传。'}</span>}
    </div>
  );
}
