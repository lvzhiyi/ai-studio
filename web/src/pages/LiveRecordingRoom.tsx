import { useEffect, useRef, useState } from 'react';
import { QRCode } from 'antd';
import { FilePickerButton } from '../components/FilePickerButton';
import { useConfirmAction } from '../components/WorkspaceTheme';
import {
  explainerApi, type ExplainerProject, type ExplainerSegment, type LiveLayout, type LiveOptions,
  type LiveResult, type LiveSession, type LiveTake, type ProductionMode,
} from '../explainer-api';
import { LIVE_EFFECTS, WHOLE_SLOT, cueDurations, liveKeywords, liveOptions, liveProgress, liveStudioState, liveVideoIssue, mmss, waitForLivePhone } from '../explainer-live';
import { MANAGED } from '../session';
import { LiveCamera } from './LiveCamera';
import './live-recording.css';

export function ProductionModePicker({ value, disabled, onChange }: {
  value: ProductionMode;
  disabled: boolean;
  onChange: (value: ProductionMode) => void;
}) {
  return (
    <div className="live-mode" role="group" aria-label="制作方式">
      <div className="row">
        {(['avatar', 'live'] as const).map(mode => (
          <button type="button" key={mode} className={`btn ${value === mode ? 'primary' : ''}`}
            disabled={disabled} aria-pressed={mode === value} onClick={() => value !== mode && onChange(mode)}>
            {mode === 'avatar' ? '全自动数字人' : '真人轻录制'}
          </button>
        ))}
      </div>
      <span className="muted small">{value === 'avatar'
        ? '按脚本合成声音，可选数字分身或纯配音。'
        : '看要点自由讲，或看提词录制。保留真人原声，自动转写、剪辑、匹配画面。'}</span>
    </div>
  );
}

type RoomProps = {
  project: ExplainerProject;
  dirty: boolean;
  disabled: boolean;
  onLock: (locked: boolean) => void;
  beforeStart: () => Promise<ExplainerProject | null>;
  onProject: (project: ExplainerProject) => void;
};

const effects = Object.keys(LIVE_EFFECTS) as (keyof LiveOptions)[];
const layoutName = (layout: LiveLayout) => layout === 'whole' ? '整条' : '分段';
const assetUrl = (project: ExplainerProject, asset: string) =>
  `${explainerApi.mediaUrl(project.id, asset)}?v=${encodeURIComponent(project.updatedAt)}`;

function StudioOption({ checked, disabled, unavailable, onChange }: {
  checked: boolean;
  disabled: boolean;
  unavailable: string;
  onChange: (value: boolean) => void;
}) {
  return (
    <div className="live-studio stack tight">
      <div className="row wrap">
        <label className="check-opt">
          <input type="checkbox" checked={checked} disabled={disabled || !!unavailable}
            onChange={event => onChange(event.currentTarget.checked)} />
          <strong>虚拟演播室</strong>
        </label>
        <span className="small muted">{unavailable || '暖木书房 · 深蓝上衣'}</span>
      </div>
      {!unavailable && <p className="small muted">自动换装、换背景和补光，肩颈跟随动作，保留实拍表情与原声。
        {checked && '请单人正面出镜，保持下巴无遮挡。试录和处理片保留原景，合成后可见棚景。'}</p>}
    </div>
  );
}

function CueSheet({ project, segments, recording }: {
  project: ExplainerProject; segments: ExplainerSegment[]; recording: boolean;
}) {
  const [prompt, setPrompt] = useState(false);
  const [rate, setRate] = useState(0);
  const [position, setPosition] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const sheet = useRef<HTMLDivElement>(null);
  const index = Math.min(position, segments.length - 1);
  const seg = segments[index];
  const keywords = liveKeywords(seg);
  const hasPrompt = prompt && !!seg.narration.trim();
  const duration = cueDurations(segments, project.targetDuration)[index];
  const last = index === segments.length - 1;
  function turn(next: number) {
    setPosition(next);
    setElapsed(0);
  }
  useEffect(() => {
    if (!playing) return;
    if (elapsed >= duration) {
      if (last) setPlaying(false);
      else turn(index + 1);
      return;
    }
    const timer = window.setTimeout(() => setElapsed(sec => sec + 1), 1000);
    return () => window.clearTimeout(timer);
  }, [duration, elapsed, index, last, playing]);
  useEffect(() => {
    if (sheet.current) sheet.current.scrollTop = 0;
  }, [seg.id, recording, prompt]);
  useEffect(() => {
    if (!prompt || !rate || !(recording || playing)) return;
    const timer = window.setInterval(() => {
      if (sheet.current) sheet.current.scrollTop += rate;
    }, 100);
    return () => window.clearInterval(timer);
  }, [prompt, rate, recording, playing]);
  return (
    <div className="live-cue stack tight">
      <div className="row wrap">
        <div className="tabs" role="group" aria-label="录制提示">
          <button type="button" aria-pressed={!prompt} className={`tab ${!prompt ? 'on' : ''}`} onClick={() => setPrompt(false)}>看要点自由讲</button>
          <button type="button" aria-pressed={prompt} className={`tab ${prompt ? 'on' : ''}`} onClick={() => setPrompt(true)}>看提词</button>
        </div>
        {prompt && <select aria-label="电脑录制或自动翻卡时提词滚动" value={rate} onChange={e => setRate(Number(e.target.value))}>
          <option value={0}>手动滚动</option>
          <option value={1}>录制时慢滚</option>
          <option value={2}>录制时中速</option>
          <option value={3}>录制时快滚</option>
        </select>}
      </div>
      {segments.length > 1 && <div className="row wrap">
        <button className="btn small" type="button" disabled={!index} onClick={() => turn(index - 1)}>上一张</button>
        <span className="small explainer-num">{index + 1}/{segments.length} · {playing ? `剩 ${duration - elapsed}s` : `约 ${duration}s`}</span>
        <button className="btn small" type="button" disabled={last} onClick={() => turn(index + 1)}>下一张</button>
        <button className="btn small" type="button" onClick={() => {
          if (last && elapsed >= duration) turn(0);
          setPlaying(!playing);
        }}>{playing ? '暂停翻卡' : last && elapsed >= duration ? '从头播放' : '按预计时长翻卡'}</button>
      </div>}
      <div className="live-prompt" tabIndex={0} aria-label="讲解要点和参考画面" ref={sheet}>
        <article key={seg.id} className="stack tight">
          <h3>{seg.label}</h3>
          {hasPrompt ? <p>{seg.narration}</p> : <ul>{keywords.map(keyword => <li key={keyword}>{keyword}</li>)}</ul>}
          {seg.screenTask && (hasPrompt || !keywords.includes(seg.screenTask.trim())) && <span className="small muted">演示画面 · {seg.screenTask}</span>}
          {seg.brollAsset && (seg.brollKind === 'video'
            ? <video controls muted playsInline preload="metadata" src={assetUrl(project, seg.brollAsset)} />
            : <img src={assetUrl(project, seg.brollAsset)} alt={`${seg.label} 参考图`} />)}
          {!seg.brollAsset && !seg.screenTask &&
            <span className="muted small">{seg.cardTitle ? `画面要点 · ${seg.cardTitle}` : '真人出镜'}</span>}
        </article>
      </div>
    </div>
  );
}

function TakeReview({ project, take }: { project: ExplainerProject; take: LiveTake }) {
  const [raw, setRaw] = useState(!take.asset);
  const video = useRef<HTMLVideoElement>(null);
  const asset = raw ? take.sourceAsset : take.asset;
  function seek(time: number) {
    if (!video.current || raw) return;
    video.current.currentTime = time;
    void video.current.play().catch(() => {});
  }
  return (
    <div className="live-review stack tight">
      <div className="row wrap">
        <h3>{raw ? '原片回放' : '处理片回放'}</h3>
        {take.asset && <button type="button" className="btn small" onClick={() => setRaw(!raw)}>
          {raw ? '查看处理片' : '对比原片'}
        </button>}
        <a className="btn small" href={explainerApi.mediaUrl(project.id, take.sourceAsset, true)}>下载原片</a>
        {take.asset && <a className="btn small" href={explainerApi.mediaUrl(project.id, take.asset, true)}>下载处理片</a>}
      </div>
      {take.error && <div className="error-box" role="alert">{take.error} 原片已保留，可从原片重新处理。</div>}
      <div className="live-columns">
        <video key={asset} ref={video} src={assetUrl(project, asset)} preload="metadata" playsInline controls />
        {take.asset && <div className="stack tight">
          <div className="row wrap small">
            <strong>处理后 {mmss(take.durationSec)}</strong>
            <span>剪去 {take.removedCount} 处，共 {take.removedSec.toFixed(1)} 秒</span>
            {effects.filter(key => take[key]).map(key => <span className="chip" key={key}>{LIVE_EFFECTS[key]}</span>)}
          </div>
          <strong>实际口述 · 自动转写</strong>
          <div className="live-transcript">
            {take.cues.length ? take.cues.map((cue, index) => (
              <button key={index} type="button" disabled={raw} onClick={() => seek(cue.startSec)}>
                <span className="explainer-num">{mmss(cue.startSec)}</span> {cue.text}
              </button>
            )) : take.transcript || '没有可用转写'}
          </div>
          {!!take.matches?.length && <div className="row wrap">
            <span className="muted small">匹配画面</span>
            {take.matches.map((match, i) => <button type="button" className="btn small" key={i}
              disabled={raw} onClick={() => seek(match.startSec)}>{mmss(match.startSec)} · {match.label}</button>)}
          </div>}
        </div>}
      </div>
    </div>
  );
}

function PendingVideo({ blob, onRetry, onDiscard }: {
  blob: Blob; onRetry: () => void; onDiscard: () => void;
}) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const objectUrl = URL.createObjectURL(blob);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [blob]);
  return (
    <div className="stack tight">
      <span>这条录像暂存在本页。离开前请先下载或重新上传。</span>
      <div className="row wrap">
        <a className="btn small" download={`口播原片.${blob.type.includes('mp4') ? 'mp4' : 'webm'}`} href={url}>下载本机录像</a>
        <button type="button" className="btn small" onClick={onRetry}>重试上传</button>
        <button type="button" className="btn small ghost" onClick={onDiscard}>舍弃录像</button>
      </div>
    </div>
  );
}

function errorMessage(error: unknown) {
  if (error instanceof Error && error.name === 'TimeoutError') return '等待处理超时。请先查看原片和处理结果，避免重复上传。';
  return error instanceof Error ? error.message : '操作失败，请稍后重试。';
}

export function LiveRecordingRoom({ project, dirty, disabled, onLock, beforeStart, onProject }: RoomProps) {
  const confirm = useConfirmAction();
  const [layout, setLayout] = useState<LiveLayout>(project.live?.layout ?? 'segments');
  const [selected, setSelected] = useState(() => liveProgress(project, 'segments').missing[0] ?? '');
  const progress = liveProgress(project, layout);
  const whole = layout === 'whole';
  const current = progress.segments.find(seg => seg.id === selected) ?? progress.segments[0];
  const slot = whole ? WHOLE_SLOT : current?.id ?? '';
  const take = project.live?.takes[slot];
  const [options, setOptions] = useState<LiveOptions>(() => liveOptions(take));
  const [studioChoice, setStudioChoice] = useState<boolean>();
  const studio = liveStudioState(project, MANAGED, studioChoice);
  const recordingOptions = { ...options, studio: studio.enabled };
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [step, setStep] = useState('');
  const [camera, setCamera] = useState(false);
  const [recording, setRecording] = useState(false);
  const [pending, setPending] = useState<Blob | null>(null);
  const [phone, setPhone] = useState<LiveSession | null>(null);
  const [showQr, setShowQr] = useState(true);
  const [receiving, setReceiving] = useState(false);
  const [connectionIssue, setConnectionIssue] = useState('');
  const busy = useRef(false);
  const mounted = useRef(true);
  const phoneRef = useRef<LiveSession | null>(null);
  const locked = !!(step || camera || phone || pending);
  const blocked = disabled || locked;
  const { id } = project;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const active = phoneRef.current;
      if (active) void explainerApi.closeLivePhone(id, active.sessionId).catch(() => {});
    };
  }, [id]);
  useEffect(() => {
    if (!locked) return;
    const preventLoss = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', preventLoss);
    return () => window.removeEventListener('beforeunload', preventLoss);
  }, [locked]);

  function release() {
    busy.current = false;
    setStep('');
    setCamera(false);
    setPending(null);
    setPhone(null);
    setReceiving(false);
    onLock(false);
  }

  function complete({ project: next, warning }: LiveResult) {
    const updated = next.live?.takes[slot];
    onProject(next);
    if (!warning && next.live?.filmAsset && studio.enabled && !next.live.studio) {
      warning = '本次成片未应用虚拟演播室，请检查服务版本后重新合成。';
    }
    const missing = !updated?.asset && !updated?.error && !warning;
    setError(missing ? '没有收到处理片，请检查原片后重试。' : '');
    setNotice(missing || updated?.error ? '' : warning ||
      (next.live?.filmAsset ? '已合成真人口播成片。' : '这段已处理，可以继续录下一段。'));
    release();
  }

  // 只允许一个轮询请求在途。网络抖动时保留扫码会话，不重复请求新二维码。
  useEffect(() => {
    if (!phone) return;
    const { sessionId, expiresAt } = phone;
    const controller = new AbortController();
    const currentSession = () => !controller.signal.aborted && phoneRef.current?.sessionId === sessionId;
    async function poll() {
      const result = await waitForLivePhone(
        () => explainerApi.livePhoneStatus(id, sessionId, controller.signal),
        controller.signal,
        expiresAt,
        status => {
          if (!currentSession()) return;
          setConnectionIssue(status === 'offline' ? '电脑连接暂时中断，正在重试…' : '');
          if (status !== 'offline') setReceiving(status === 'processing');
        },
      );
      if (!result || !currentSession()) return;
      try {
        const next = result.project ?? (await explainerApi.detail(id)).project;
        if (!currentSession()) return;
        if (result.status === 'done') complete({ project: next, warning: result.message });
        else {
          onProject(next);
          setError(result.message || '手机回传未完成，请重新扫码。');
          release();
        }
      } catch {
        if (!currentSession()) return;
        setError('暂时无法获取回传结果，请刷新项目核对后再继续。');
        release();
      } finally {
        if (currentSession()) {
          phoneRef.current = null;
          void explainerApi.closeLivePhone(id, sessionId).catch(() => {});
        }
      }
    }
    void poll();
    return () => controller.abort();
  }, [id, phone]);

  async function closePhone() {
    if (!phone || receiving) return;
    try {
      await explainerApi.closeLivePhone(id, phone.sessionId);
      if (phoneRef.current?.sessionId !== phone.sessionId) return;
      phoneRef.current = null;
      release();
    } catch (err) {
      setConnectionIssue(errorMessage(err));
    }
  }

  async function reportFailure(err: unknown) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'TypeError')) {
      setStep('正在核对服务器已保存的结果…');
      const refreshed = await explainerApi.detail(id).catch(() => null);
      if (!mounted.current) return;
      if (refreshed) onProject(refreshed.project);
      setError(refreshed
        ? '与服务器的连接中断或等待超时，已刷新项目。请核对下方结果，避免重复提交。'
        : '暂时无法确认处理结果。请恢复连接后刷新项目，避免重复提交。');
    } else setError(errorMessage(err));
  }

  async function submit(blob: Blob, fromCamera: boolean) {
    setCamera(false);
    setPending(null);
    setStep('上传原片，按所选设置处理并转写…');
    setError('');
    try {
      const issue = liveVideoIssue(blob);
      if (issue) throw new Error(issue);
      const result = await explainerApi.uploadLiveTake(id, slot, blob, recordingOptions);
      if (mounted.current) complete(result);
    } catch (err) {
      if (!mounted.current) return;
      await reportFailure(err);
      if (fromCamera) {
        setStep('');
        setPending(blob);
      } else release();
    }
  }

  async function prepare(replace: boolean) {
    if (replace && take?.sourceAsset &&
        !await confirm('重新录制或导入会替换当前原片和处理结果。需要留存时请先下载原片。继续吗？')) return false;
    if (!mounted.current) return false;
    const saved = await beforeStart();
    if (!saved || !mounted.current) return false;
    if (saved.id !== id || saved.productionMode !== 'live' || (!whole && !saved.segments.some(seg => seg.id === slot))) {
      throw new Error('项目或段落已变化，请重新选择录制内容。');
    }
    return true;
  }

  async function start(action: 'camera' | 'phone' | 'file' | 'reprocess' | 'render', file?: File) {
    if (busy.current || disabled) return;
    if (file) {
      const issue = liveVideoIssue(file);
      if (issue) { setError(issue); return; }
    }
    busy.current = true;
    setError('');
    setNotice('');
    onLock(true);
    // 取景和试录只占用本机设备。保存分镜可能清除旧成片关联，留到正式录制前。
    if (action === 'camera') {
      setCamera(true);
      return;
    }
    setStep('准备录制素材…');
    try {
      if (!await prepare(action === 'file' || action === 'phone')) {
        release();
        return;
      }
      setStep('');
      if (action === 'phone') {
        setStep('正在创建本次录制二维码…');
        const session = await explainerApi.startLivePhone(id, slot, recordingOptions);
        if (!mounted.current) {
          void explainerApi.closeLivePhone(id, session.sessionId).catch(() => {});
          return;
        }
        phoneRef.current = session;
        setShowQr(true);
        setConnectionIssue('');
        setPhone(session);
        setStep('');
      } else if (action === 'file' && file) {
        await submit(file, false);
      } else if (action === 'reprocess') {
        setStep('从保留的原片重新处理…');
        const result = await explainerApi.reprocessLiveTake(id, slot, recordingOptions);
        if (mounted.current) complete(result);
      } else {
        setStep(studio.enabled ? '正在匹配分镜并合成演播室出镜画面…' : '正在按最新分镜匹配画面并合成…');
        const result = await explainerApi.renderLiveFilm(id, layout, studio.enabled);
        if (!result.project.live?.filmAsset && !result.warning) result.warning = '合成未返回成片，请检查各段处理结果后重试。';
        if (mounted.current) complete(result);
      }
    } catch (err) {
      await reportFailure(err);
      release();
    }
  }

  function select(nextLayout: LiveLayout, nextId: string) {
    setLayout(nextLayout);
    setSelected(nextId);
    const next = project.live?.takes[nextLayout === 'whole' ? WHOLE_SLOT : nextId];
    if (next) setOptions(liveOptions(next));
    setNotice('');
    setError('');
  }

  const film = project.live?.filmAsset;
  const index = progress.segments.indexOf(current);
  const canRecord = !blocked && Boolean(current);
  return (
    <section className="card live-room stack">
      <div className="row wrap">
        <h2 className="grow">真人录制间</h2>
        <span className={`badge ${progress.ready ? 'ok' : 'warn'}`}>
          已处理 {progress.done}/{progress.total} {whole ? '条' : '段'}
        </span>
        <div className="tabs" role="group" aria-label="录制方式">
          {(['segments', 'whole'] as const).map(key => (
            <button type="button" className={`tab ${key === layout ? 'on' : ''}`} key={key}
              disabled={blocked} aria-pressed={layout === key} onClick={() => select(key, current?.id || '')}>
              {key === 'whole' ? '整条录完' : '按段录制'}
            </button>
          ))}
        </div>
      </div>
      {!whole && progress.segments.length < project.segments.length && (
        <p className="muted small">分段录制仅包含有参考台词的段落。切到「整条录完」可以看全部提示卡，按关键词自由讲。</p>
      )}
      {!whole && current && <div className="row wrap">
        <button type="button" className="btn small" disabled={blocked || index < 1}
          onClick={() => select(layout, progress.segments[index - 1].id)}>上一段</button>
        <select aria-label="正在录制的段落" className="ctrl-md" value={current.id} disabled={blocked}
          onChange={e => select(layout, e.target.value)}>
          {progress.segments.map((seg, i) => {
            const saved = project.live?.takes[seg.id];
            return <option key={seg.id} value={seg.id}>{i + 1}. {seg.label}{saved?.asset ? ' · 已处理' : saved?.sourceAsset ? ' · 待处理' : ''}</option>;
          })}
        </select>
        <button type="button" className="btn small" disabled={blocked || index >= progress.segments.length - 1}
          onClick={() => select(layout, progress.segments[index + 1].id)}>下一段</button>
      </div>}
      {current ? <div className="live-columns">
        <CueSheet key={layout} project={project} recording={recording} segments={whole ? progress.segments : [current]} />
        <div className="live-input stack">
          {!camera && !pending && !phone && <div className="stack tight">
            <h3>{whole ? '一次讲完整条' : `录制第 ${index + 1} 段`}</h3>
            {whole && <p className="small muted">
              {progress.segments.length} 张提示卡帮你串起讲解。连续录一次，整条用你的原声，出镜次数由剪辑决定。
            </p>}
            <div className="row wrap">
              <button type="button" className="btn primary" disabled={!canRecord} onClick={() => void start('camera')}>打开电脑摄像头</button>
              <FilePickerButton className="btn" disabled={!canRecord} accept="video/mp4,video/quicktime,video/webm"
                onFile={file => void start('file', file)}>导入视频</FilePickerButton>
            </div>
            <p className="muted small">可先试录 3 秒，回放检查画面和声音。正式录制或导入前会保存当前编辑。</p>
            <p className="muted small">支持带声 MP4、MOV、WebM。每条最长 10 分钟，最大 256 MB。</p>
            <details className="small">
              <summary className="muted">其他录制方式</summary>
              <button type="button" className="btn small" disabled={!canRecord} onClick={() => void start('phone')}>手机扫码录制</button>
            </details>
          </div>}
          {camera && <LiveCamera wide={project.aspectRatio === '16:9' || project.formatPreset === 'tutorial_16_9'}
            beforeRecord={() => prepare(true)}
            onRecording={setRecording} onUpload={blob => void submit(blob, true)} onClose={release} />}
          {pending && <PendingVideo blob={pending} onRetry={async () => {
            if (!take?.sourceAsset || await confirm('已存在原片。重试会替换这条录像和处理结果，确认重试吗？')) {
              void submit(pending, true);
            }
          }}
            onDiscard={async () => { if (await confirm('舍弃这条尚未上传的录像？')) release(); }} />}
          {phone && <div className="row wrap">
            {showQr && !receiving && <QRCode type="svg" value={phone.url} size={172}
              bgColor="var(--text-primary)" color="var(--bg-chrome)" bordered={false} />}
            <div className="grow stack tight">
              <strong role="status">{receiving ? '正在接收并处理视频…' : '用手机相机扫码，录好后回传'}</strong>
              {!receiving && <>
                <span className="muted small">请在同一可信局域网使用，勿分享二维码。请在 20 分钟内完成录制和回传，有效至 {new Date(phone.expiresAt).toLocaleTimeString('zh-CN', { hour12: false })}。视频送达后可继续等待后期处理。</span>
                <div className="row wrap">
                  <button type="button" className="btn small" onClick={() => setShowQr(!showQr)}>{showQr ? '收起二维码' : '查看二维码'}</button>
                  <button type="button" className="btn small ghost" onClick={() => void closePhone()}>结束扫码</button>
                </div>
              </>}
              {connectionIssue && <span className="small" role="status">{connectionIssue}</span>}
            </div>
          </div>}
          <StudioOption checked={studio.enabled} disabled={blocked} unavailable={studio.unavailable}
            onChange={value => { setStudioChoice(value); setNotice(''); }} />
          <div className="stack tight">
            <strong>自动后期</strong>
            <div className="row wrap">
              {effects.map(key => <label className="check-opt small" key={key}>
                <input type="checkbox" disabled={blocked} checked={options[key]}
                  onChange={e => setOptions({ ...options, [key]: e.target.checked })} />
                {LIVE_EFFECTS[key]}
              </label>)}
            </div>
            {options.cleanup && <span className="small muted">说错时停一下，单独说「重来」，停一下再从同一句开头讲。只剪有把握的重录。</span>}
            <span className="small muted">先在下方分镜里加关键词和录屏或截图。{studio.enabled
              ? '根据口述内容安排演示与演播室出镜。'
              : '工坊按实际讲话生成字幕，匹配不到画面时保留真人镜头。'}{whole ? '整条处理完成后自动出片。' : '全部段落处理完后自动出片。'}</span>
            {take?.sourceAsset && <div><button type="button" className="btn small" disabled={blocked}
              onClick={() => void start('reprocess')}>从原片重新处理</button></div>}
          </div>
          {step && <span className="live-status" role="status">{step}</span>}
          {error && <div className="error-box" role="alert">{error}</div>}
          {notice && <span role="status">{notice}</span>}
        </div>
      </div> : <p className="muted">要按段录制，请先在下方补充参考台词。</p>}
      {take?.sourceAsset && (!locked || !!pending) && <TakeReview key={`${slot}-${take.asset}-${take.sourceAsset}`} take={take} project={project} />}
      <div className="live-review stack tight">
        <div className="row wrap">
          <h3 className="grow">{film ? `最近合成 · ${layoutName(project.live!.layout)} ${mmss(project.live!.filmDurationSec ?? 0)}` : '真人口播成片'}</h3>
          {studio.filmLabel && <span className="chip">{studio.filmLabel}</span>}
          {film && <a className="btn small" href={explainerApi.mediaUrl(id, film, true)}>下载成片</a>}
          <button type="button" className={studio.pending ? 'btn primary' : 'btn'} disabled={blocked || !progress.ready}
            onClick={() => void start('render')}>{film ? '重新合成' : '手动合成'}{layoutName(layout)}成片{studio.enabled && ' · 演播室'}</button>
        </div>
        <p className="muted small">{dirty && '当前有未保存的修改。'}{studio.pending
          ? `下次合成将使用${studio.enabled ? '虚拟演播室' : '实拍原景'}。下方仍为上次成片。`
          : '更改分镜、关键词或录屏后，请重新合成以更新画面。'}</p>
        {film && (!locked || !!pending) && <video className="live-film" key={film} playsInline controls preload="metadata" src={assetUrl(project, film)} />}
      </div>
    </section>
  );
}
