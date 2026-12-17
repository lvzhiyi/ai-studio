import { useEffect, useRef, useState } from 'react';
import { LIVE_MAX_BYTES, LIVE_MAX_SECONDS, mmss, pickRecorderMime } from '../explainer-live';

type CameraProps = {
  wide: boolean;
  onUpload: (blob: Blob) => void;
  onClose: () => void;
  onRecording: (active: boolean) => void;
};

export function LiveCamera({ wide, onUpload, onClose, onRecording }: CameraProps) {
  const [phase, setPhase] = useState<'opening' | 'ready' | 'recording' | 'stopping' | 'failed'>('opening');
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState('');
  const preview = useRef<HTMLVideoElement>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const camera = useRef<MediaStream | null>(null);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => {
    let disposed = false;
    async function open() {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
        throw new Error('当前浏览器无法直录。请使用本机地址或 HTTPS 打开，或选择视频文件导入。');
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
      setError(`无法启用摄像头和麦克风。请检查权限或改为导入文件。${err.message}`);
    });
    return () => {
      disposed = true;
      window.clearInterval(timer.current);
      const active = recorder.current;
      if (active) {
        active.onstop = active.ondataavailable = active.onerror = null;
        if (active.state !== 'inactive') active.stop();
      }
      camera.current?.getTracks().forEach(track => track.stop());
      camera.current = null;
    };
  }, [wide]);

  function stop() {
    const active = recorder.current;
    if (active?.state !== 'recording') return;
    setPhase('stopping');
    window.clearInterval(timer.current);
    active.stop();
  }

  function start() {
    if (!camera.current || phase !== 'ready') return;
    const chunks: Blob[] = [];
    let bytes = 0;
    try {
      const mimeType = pickRecorderMime(true);
      const active = new MediaRecorder(camera.current, {
        ...(mimeType && { mimeType }), videoBitsPerSecond: 2_700_000, audioBitsPerSecond: 128_000,
      });
      recorder.current = active;
      active.ondataavailable = event => {
        if (!event.data.size) return;
        chunks.push(event.data);
        bytes += event.data.size;
        if (bytes >= LIVE_MAX_BYTES - 4 * 1024 * 1024) stop();
      };
      active.onerror = () => {
        window.clearInterval(timer.current);
        active.onstop = null;
        onRecording(false);
        setPhase('failed');
        setError('录制中断，请检查设备后重新录制。');
      };
      active.onstop = () => {
        window.clearInterval(timer.current);
        onRecording(false);
        const blob = new Blob(chunks, { type: active.mimeType || chunks[0]?.type || 'video/webm' });
        if (blob.size) onUpload(blob);
        else {
          setPhase('failed');
          setError('没有录到有效视频，请检查麦克风和摄像头。');
        }
      };
      active.start(500);
      onRecording(true);
      setPhase('recording');
      const startTime = Date.now();
      timer.current = window.setInterval(() => {
        const seconds = Math.floor((Date.now() - startTime) / 1000);
        setElapsed(seconds);
        if (seconds >= LIVE_MAX_SECONDS - 1) stop();
      }, 300);
    } catch {
      setPhase('failed');
      setError('此浏览器无法对视频编码，请改为手机扫码或文件导入。');
    }
  }

  return (
    <div className="stack tight">
      <video ref={preview} autoPlay muted playsInline className="live-viewfinder" aria-label="摄像头取景" />
      <div className="row wrap">
        {phase === 'opening' && <span role="status">正在打开摄像头与麦克风…</span>}
        {phase === 'ready' && <button className="btn primary" type="button" onClick={start}>开始录制</button>}
        {phase === 'recording' && <>
          <span className="badge warn explainer-num">录制中 {mmss(elapsed)}</span>
          <button type="button" className="btn primary" onClick={stop}>结束并自动处理</button>
        </>}
        {phase === 'stopping' && <span role="status">正在保存录像…</span>}
        {phase !== 'recording' && phase !== 'stopping' &&
          <button className="btn" type="button" onClick={onClose}>关闭摄像头</button>}
      </div>
      {error ? <span className="error-box" role="alert">{error}</span>
        : <span className="muted small">接近 10 分钟或 256 MB 时，录制将自动结束。</span>}
    </div>
  );
}
