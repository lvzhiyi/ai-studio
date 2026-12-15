import { Image } from "antd";
import { useCallback, useEffect, useRef, useState } from "react";
import { API_BASE, api, VOICE_OPTIONS, VOICES, type SceneAsset, type VoiceAsset } from "../api";
import { ErrorBox, Field, Loading, Tabs } from "../components/ui";
import { explainerApi } from "../explainer-api";
import { go, href, useAsync } from "../hooks";
import { modelApi, VOICE_SPEED_OPTIONS, type ModelProfile, type ModelSettingsView } from "../model-api";
import { Characters } from "./Characters";
import { CardDelete } from "../components/CardDelete";

const tabs: [string, string][] = [["characters", "角色"], ["scenes", "场景"], ["voices", "音色"]];
const SAMPLE_DESIGN_TEXT = {
  chinese: "今天天气真不错，阳光照在窗边很舒服，我们慢慢聊聊接下来的故事。",
  english: "The morning light feels warm by the window today, let me tell you what happened next.",
} as const;
const DEFAULT_SAMPLE_LINE = "大家好，这是我刚刚录制克隆好的专属声音，听听看自然不自然。";
const DEFAULT_VOLCENGINE_PREVIEW_LINE = "最近很多人问我这个工具怎么用，今天直接用实测带你一步跑通。";
const MAX_VOICE_REC_SEC = 28;
const MIN_VOICE_REC_SEC = 1.2;

function pickVoiceRecorderMime(): string {
  if (typeof MediaRecorder === "undefined") return "";
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/mp4",
    "audio/webm",
    "audio/ogg;codecs=opus",
  ];
  return candidates.find((m) => MediaRecorder.isTypeSupported(m)) ?? "";
}

function normalizeRecordedAudio(blob: Blob, preferredMime: string): File {
  const base = (blob.type || preferredMime || "audio/webm").split(";", 1)[0].trim().toLowerCase();
  if (base === "audio/mp4" || base === "video/mp4") {
    return new File([blob], "voice-ref.m4a", { type: "audio/mp4" });
  }
  if (base === "audio/ogg") {
    return new File([blob], "voice-ref.ogg", { type: "audio/ogg" });
  }
  if (base === "audio/wav" || base === "audio/x-wav") {
    return new File([blob], "voice-ref.wav", { type: "audio/wav" });
  }
  return new File([blob], "voice-ref.webm", { type: "audio/webm" });
}

function formatRecSec(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const mm = String(Math.floor(total / 60)).padStart(2, "0");
  const ss = String(total % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

function VoiceRefRecorder({
  refText,
  hasRefAudio,
  disabled,
  canRecord,
  saving,
  onRecorded,
}: {
  refText: string;
  hasRefAudio: boolean;
  disabled: boolean;
  canRecord: boolean;
  saving: boolean;
  onRecorded: (file: File) => Promise<void>;
}) {
  const [recording, setRecording] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [level, setLevel] = useState(0);
  const [recError, setRecError] = useState("");

  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const timerRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const startAtRef = useRef(0);
  const discardRef = useRef(false);
  const onRecordedRef = useRef(onRecorded);
  onRecordedRef.current = onRecorded;

  const cleanup = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    recorderRef.current = null;
    setLevel(0);
  }, []);

  useEffect(() => () => {
    discardRef.current = true;
    const rec = recorderRef.current;
    if (rec && rec.state !== "inactive") {
      try { rec.stop(); } catch { /* ignore */ }
    }
    cleanup();
  }, [cleanup]);

  function stopAndSave() {
    discardRef.current = false;
    const rec = recorderRef.current;
    if (rec && rec.state !== "inactive") {
      rec.stop();
    }
  }

  function cancelRecording() {
    discardRef.current = true;
    const rec = recorderRef.current;
    if (rec && rec.state !== "inactive") {
      rec.stop();
    } else {
      cleanup();
      setRecording(false);
      setElapsedSec(0);
    }
  }

  async function startRecording() {
    if (!canRecord) {
      setRecError("请先在上方填写「音色名称」和「参考音频对应文本」，再开始录制。");
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setRecError("当前浏览器不支持麦克风直录，请改用下方「上传参考音频」。");
      return;
    }
    setRecError("");
    discardRef.current = false;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });
      streamRef.current = stream;

      const preferredMime = pickVoiceRecorderMime();
      const recorder = preferredMime
        ? new MediaRecorder(stream, { mimeType: preferredMime })
        : new MediaRecorder(stream);
      recorderRef.current = recorder;
      chunksRef.current = [];
      startAtRef.current = Date.now();
      setElapsedSec(0);
      setRecording(true);

      // 实时音量条（不可用时静默跳过）
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        try {
          const ctx = new AudioCtx();
          const source = ctx.createMediaStreamSource(stream);
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 256;
          source.connect(analyser);
          audioCtxRef.current = ctx;
          const bins = new Uint8Array(analyser.frequencyBinCount);
          const tickLevel = () => {
            if (!audioCtxRef.current) return;
            analyser.getByteTimeDomainData(bins);
            let peak = 0;
            for (let i = 0; i < bins.length; i++) {
              const v = Math.abs(bins[i] - 128) / 128;
              if (v > peak) peak = v;
            }
            setLevel(Math.min(100, Math.round(peak * 180)));
            rafRef.current = window.requestAnimationFrame(tickLevel);
          };
          rafRef.current = window.requestAnimationFrame(tickLevel);
        } catch {
          // ignore meter init failure
        }
      }

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunksRef.current.push(ev.data);
      };
      recorder.onerror = () => {
        cleanup();
        setRecording(false);
        setRecError("录音中断，请检查麦克风后重试。");
      };
      recorder.onstop = () => {
        const durSec = (Date.now() - startAtRef.current) / 1000;
        const rawChunks = chunksRef.current;
        const mime = recorder.mimeType || preferredMime || "audio/webm";
        const wasDiscarded = discardRef.current;
        cleanup();
        setRecording(false);
        setElapsedSec(0);
        if (wasDiscarded) return;
        const blob = new Blob(rawChunks, { type: mime });
        if (durSec < MIN_VOICE_REC_SEC || !blob.size) {
          setRecError(`录音不足 ${MIN_VOICE_REC_SEC} 秒，请完整读完下方参考文本后再点停止。`);
          return;
        }
        const file = normalizeRecordedAudio(blob, mime);
        void onRecordedRef.current(file).catch((err) => {
          setRecError(err instanceof Error ? err.message : "参考干声保存失败，请重试");
        });
      };

      recorder.start(250);
      timerRef.current = window.setInterval(() => {
        const sec = (Date.now() - startAtRef.current) / 1000;
        setElapsedSec(sec);
        if (sec >= MAX_VOICE_REC_SEC) {
          stopAndSave();
        }
      }, 200);
    } catch (err) {
      cleanup();
      setRecording(false);
      const msg = err instanceof Error ? err.message : "无法访问麦克风";
      setRecError(`麦克风不可用或权限被拒绝（${msg}），请在浏览器地址栏允许麦克风后重试。`);
    }
  }

  return <div className="voice-rec-box stack tight">
    <div className="row wrap" style={{ justifyContent: "space-between", alignItems: "center" }}>
      <strong>麦克风直接录制（推荐 · 录完即得克隆音色）</strong>
      <span className="muted small">照下方文字清晰朗读 5–15 秒，最长 {MAX_VOICE_REC_SEC} 秒自动停止</span>
    </div>
    <div className={`voice-rec-prompt ${refText.trim() ? "" : "empty"}`}>
      {refText.trim() ? `“${refText.trim()}”` : "请先在上方「参考音频对应文本」填写你要朗读的话，或点「填入中文样句」。"}
    </div>
    {recording ? <div className="stack tight">
      <div className="row wrap" style={{ justifyContent: "space-between", alignItems: "center" }}>
        <div className="voice-rec-live">
          <span className="voice-rec-dot" />
          <span>正在录音 {formatRecSec(elapsedSec)} / {formatRecSec(MAX_VOICE_REC_SEC)}</span>
        </div>
        <div className="row wrap">
          <button type="button" className="btn primary" onClick={stopAndSave}>⏹ 停止并保存音色</button>
          <button type="button" className="btn ghost" onClick={cancelRecording}>取消</button>
        </div>
      </div>
      <div className="voice-rec-meter" aria-label="麦克风输入音量">
        <div className="voice-rec-meter-fill" style={{ width: `${Math.max(4, level)}%` }} />
      </div>
    </div> : <div className="row wrap" style={{ alignItems: "center" }}>
      <button
        type="button"
        className="btn primary"
        disabled={disabled || saving || !canRecord}
        onClick={() => void startRecording()}
      >
        {saving ? "正在保存并生成克隆音色…" : hasRefAudio ? "🎙 重新录制参考干声" : "🎙 开始录制参考干声"}
      </button>
      {!canRecord && <span className="muted small">需先填写音色名称与参考音频对应文本</span>}
    </div>}
    {recError && <div className="small" style={{ color: "var(--critical)" }}>{recError}</div>}
  </div>;
}

export function Assets({ tab }: { tab?: string }) {
  const active = tab === "scenes" || tab === "voices" ? tab : "characters";
  return <div className="stack">
    <div className="page-head"><div><h1>资产库</h1><p className="muted">角色、场景和音色可跨项目复用；云端火山音色用于口播工坊，本地音色用于分镜与口播。</p></div></div>
    <Tabs tabs={tabs} active={active} onChange={(key) => go("assets", key)} />
    {active === "characters" ? <Characters embedded /> : active === "voices" ? <VoicesWorkspace /> : <PresetList key="scenes" />}
  </div>;
}

function PresetList() {
  const { data, error, reload, setData } = useAsync<SceneAsset[]>(api.scenes, []);
  const [selected, select] = useState<string>();
  const item = data?.find((entry) => entry.id === selected);
  if (error) return <ErrorBox error={error} onRetry={reload} />;
  if (!data) return <Loading />;
  return <div className="split">
    <aside className="card stack side-list">
      <button className="btn" onClick={() => select(undefined)}>＋ 新建场景</button>
      {data.map((entry) => <div key={entry.id} className="deletable role-row">
        <button className={`list-row ${entry.id === selected ? "on" : ""}`} title={`编辑场景：${entry.name}`}
          onClick={() => select(entry.id)}>
          {entry.name}
        </button>
        <CardDelete name={entry.name} detail="将从资产库移除此场景，已有作品中的素材保留。" remove={async () => {
          await api.removeAsset("scenes", entry.id);
          select(current => current === entry.id ? undefined : current);
          reload();
        }} />
      </div>)}
    </aside>
    <PresetForm key={item?.id ?? "new"} label="场景" item={item} onSaved={(saved) => {
      if ("description" in saved) {
        setData([...data.filter((entry) => entry.id !== saved.id), saved]);
      }
      select(saved.id);
      reload();
    }} reload={reload} />
  </div>;
}

type VoiceSelection =
  | { kind: "cloud"; id: string }
  | { kind: "local"; id: string }
  | { kind: "new-local" };

function VoicesWorkspace() {
  const { data: localVoices, error: localError, reload: reloadLocal, setData: setLocalVoices } = useAsync<VoiceAsset[]>(api.voices, []);
  const [modelView, setModelView] = useState<ModelSettingsView>();
  const [cloudLoading, setCloudLoading] = useState(true);
  const [cloudError, setCloudError] = useState("");
  const [cloudBusy, setCloudBusy] = useState(false);
  const [selection, setSelection] = useState<VoiceSelection>({ kind: "new-local" });

  const loadCloud = useCallback(async () => {
    setCloudLoading(true);
    setCloudError("");
    try {
      setModelView(await modelApi.get());
    } catch (err) {
      setCloudError(err instanceof Error ? err.message : "无法读取云端火山音色配置");
    } finally {
      setCloudLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCloud();
  }, [loadCloud]);

  const cloudVoices = modelView?.profiles.filter((p) => p.kind === "voice") ?? [];
  const activeCloudId = modelView?.active.voice;
  const activeCloudVoice = cloudVoices.find((p) => p.id === activeCloudId);
  const selectedCloud = selection.kind === "cloud" ? cloudVoices.find((p) => p.id === selection.id) : undefined;
  const selectedLocal = selection.kind === "local" ? localVoices?.find((v) => v.id === selection.id) : undefined;

  useEffect(() => {
    if (selection.kind === "cloud" && modelView && !cloudVoices.some((p) => p.id === selection.id)) {
      setSelection({ kind: "new-local" });
    } else if (selection.kind === "local" && localVoices && !localVoices.some((v) => v.id === selection.id)) {
      setSelection({ kind: "new-local" });
    }
  }, [selection, modelView, cloudVoices, localVoices]);

  async function switchToLocalDefault() {
    setCloudBusy(true);
    setCloudError("");
    try {
      setModelView(await modelApi.select("voice", "local"));
    } catch (err) {
      setCloudError(err instanceof Error ? err.message : "切换失败");
    } finally {
      setCloudBusy(false);
    }
  }

  return <div className="split">
    <aside className="card stack side-list">
      <div className="stack tight">
        <div className="voice-group-head">
          <strong>云端音色 · 火山声音复刻</strong>
          <a className="small" href={href("models", "add", "voice")}>+ 添加</a>
        </div>
        <p className="muted small" style={{ margin: 0 }}>用于口播工坊（按字数计费）</p>
        {cloudLoading && !modelView ? (
          <p className="muted small" style={{ margin: 0 }}>正在读取云端音色…</p>
        ) : cloudError ? (
          <div className="stack tight">
            <p className="small" style={{ margin: 0, color: "var(--critical)" }}>{cloudError}</p>
            <div><button type="button" className="btn small" onClick={() => void loadCloud()}>重试</button></div>
          </div>
        ) : cloudVoices.length === 0 ? (
          <div className="stack tight">
            <p className="muted small" style={{ margin: 0 }}>暂无火山音色</p>
            <a className="small" href={href("models", "add", "voice")}>去模型管理添加 →</a>
          </div>
        ) : cloudVoices.map((profile) => {
          const isOn = selectedCloud?.id === profile.id;
          const isActive = profile.id === activeCloudId;
          const ver = profile.provider === "volcengineVoice2" ? "火山 2.0" : "火山 1.0";
          const speed = profile.speedRatio ?? 1;
          return <div key={profile.id} className="deletable role-row">
            <button
              type="button"
              className={`list-row ${isOn ? "on" : ""}`}
              title={`编辑云端音色：${profile.name}`}
              onClick={() => setSelection({ kind: "cloud", id: profile.id })}
            >
              <div className="stack tight grow" style={{ minWidth: 0 }}>
                <span style={{ overflowWrap: "anywhere" }}>{profile.name}</span>
                <span className="voice-row-meta">
                  <span className="voice-tag">{ver}</span>
                  <span className="voice-tag">{speed}x</span>
                  {isActive && <span className="voice-ready-badge">口播使用中</span>}
                </span>
              </div>
            </button>
            <CardDelete
              name={profile.name}
              detail="将从模型管理与音色库移除此火山音色连接（含已保存密钥），已有作品中的音频保留。"
              remove={async () => {
                const next = await modelApi.remove(profile.id);
                setModelView(next);
                setSelection((curr) =>
                  curr.kind === "cloud" && curr.id === profile.id ? { kind: "new-local" } : curr,
                );
              }}
            />
          </div>;
        })}
      </div>

      <hr className="voice-group-divider" />

      <div className="stack tight">
        <div className="voice-group-head">
          <strong>本地音色 · Qwen3-TTS</strong>
          {!activeCloudId && !cloudLoading && !cloudError && (
            <span className="voice-ready-badge">口播使用中</span>
          )}
        </div>
        <p className="muted small" style={{ margin: 0 }}>免费离线 · 用于分镜配音与口播</p>
        <button type="button" className="btn" onClick={() => setSelection({ kind: "new-local" })}>＋ 新建本地音色</button>
        {localError ? (
          <ErrorBox error={localError} onRetry={reloadLocal} />
        ) : !localVoices ? (
          <Loading />
        ) : localVoices.map((entry) => {
          const isOn = selectedLocal?.id === entry.id;
          const subLabel = entry.mode === "clone"
            ? (entry.ref_audio && (entry.ref_text || "").trim() ? "克隆 · 已就绪" : "克隆 · 待录干声")
            : `内置 · ${entry.voice || "未选"}`;
          return <div key={entry.id} className="deletable role-row">
            <button
              type="button"
              className={`list-row ${isOn ? "on" : ""}`}
              title={`编辑本地音色：${entry.name}`}
              onClick={() => setSelection({ kind: "local", id: entry.id })}
            >
              <div className="stack tight grow" style={{ minWidth: 0 }}>
                <span style={{ overflowWrap: "anywhere" }}>{entry.name}</span>
                <span className="voice-row-meta">
                  <span className="voice-tag">{subLabel}</span>
                </span>
              </div>
            </button>
            <CardDelete
              name={entry.name}
              detail="将从资产库移除此音色，已有作品中的素材保留。"
              remove={async () => {
                await api.removeAsset("voices", entry.id);
                setSelection((curr) =>
                  curr.kind === "local" && curr.id === entry.id ? { kind: "new-local" } : curr,
                );
                reloadLocal();
              }}
            />
          </div>;
        })}
      </div>
    </aside>

    {selectedCloud ? (
      <VolcengineVoiceEditor
        key={selectedCloud.id}
        profile={selectedCloud}
        isActive={selectedCloud.id === activeCloudId}
        onViewChange={setModelView}
      />
    ) : (
      <PresetForm
        key={selectedLocal?.id ?? "new"}
        label="音色"
        item={selectedLocal}
        activeCloudVoice={activeCloudVoice}
        onSwitchToLocal={switchToLocalDefault}
        switchingVoice={cloudBusy}
        onSaved={(saved) => {
          if ("voice" in saved && localVoices) {
            setLocalVoices([...localVoices.filter((entry) => entry.id !== saved.id), saved]);
            setSelection({ kind: "local", id: saved.id });
          }
          reloadLocal();
        }}
        reload={reloadLocal}
      />
    )}
  </div>;
}

function VolcengineVoiceEditor({
  profile,
  isActive,
  onViewChange,
}: {
  profile: ModelProfile;
  isActive: boolean;
  onViewChange: (view: ModelSettingsView) => void;
}) {
  const [name, setName] = useState(profile.name);
  const [speedRatio, setSpeedRatio] = useState(String(profile.speedRatio ?? 1));
  const [speakerId, setSpeakerId] = useState(profile.speakerId ?? "");
  const [model, setModel] = useState(profile.model);
  const [previewText, setPreviewText] = useState(DEFAULT_VOLCENGINE_PREVIEW_LINE);
  const [previewUrl, setPreviewUrl] = useState("");
  const previewUrlRef = useRef("");
  const [busy, setBusy] = useState<"" | "save" | "select" | "preview">("");
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    return () => {
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
        previewUrlRef.current = "";
      }
    };
  }, []);

  const isV2 = profile.provider === "volcengineVoice2";
  const currentSpeedNum = Number(speedRatio);
  const hasPresetSpeed = VOICE_SPEED_OPTIONS.some((opt) => Number(opt.value) === currentSpeedNum);
  const dirty =
    name.trim() !== profile.name ||
    currentSpeedNum !== (profile.speedRatio ?? 1) ||
    speakerId.trim() !== (profile.speakerId ?? "") ||
    model.trim() !== profile.model;

  async function runSave(e: React.FormEvent) {
    e.preventDefault();
    setBusy("save");
    setError("");
    setStatus("");
    try {
      const next = await modelApi.update(profile.id, {
        name: name.trim(),
        speakerId: speakerId.trim(),
        model: model.trim(),
        speedRatio: currentSpeedNum,
      });
      onViewChange(next);
      setStatus("音色设置已保存，新合成将使用更新后的配置。");
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败");
    } finally {
      setBusy("");
    }
  }

  async function toggleActive(targetId: string, msg: string) {
    setBusy("select");
    setError("");
    setStatus("");
    try {
      const next = await modelApi.select("voice", targetId);
      onViewChange(next);
      setStatus(msg);
    } catch (err) {
      setError(err instanceof Error ? err.message : "切换失败");
    } finally {
      setBusy("");
    }
  }

  async function handlePreview() {
    if (!previewText.trim()) return;
    setBusy("preview");
    setError("");
    setStatus("");
    try {
      const blob = await explainerApi.previewVolcengineVoice({
        text: previewText.trim(),
        profileId: profile.id,
        speedRatio: currentSpeedNum,
      });
      if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
      const url = URL.createObjectURL(blob);
      previewUrlRef.current = url;
      setPreviewUrl(url);
      setStatus(`已按 ${speedRatio}x 语速生成试听。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "试听失败");
    } finally {
      setBusy("");
    }
  }

  return <section className="card stack grow">
    <div className="row wrap" style={{ justifyContent: "space-between", alignItems: "center" }}>
      <div className="row wrap" style={{ alignItems: "center", gap: 8 }}>
        <h2 style={{ margin: 0 }}>云端音色：{profile.name}</h2>
        <span className="voice-tag">{isV2 ? "火山声音复刻 2.0 (v3)" : "火山声音复刻 1.0 (v1)"}</span>
        {isActive ? (
          <span className="voice-ready-badge">当前口播使用中</span>
        ) : (
          <span className="voice-tag">未设为口播默认</span>
        )}
      </div>
      <a className="small" href={href("models", "connections")}>去模型管理更换密钥 / 新增 →</a>
    </div>

    <div className="voice-scope-banner">
      <span>用于「口播工坊」配音；密钥加密保存在服务端，调整名称与语速无需重填密钥。分镜镜头配音目前仍使用下方本地音色。</span>
      <div className="row wrap" style={{ gap: 8 }}>
        {isActive ? (
          <>
            <button
              type="button"
              className="btn small"
              disabled={Boolean(busy)}
              onClick={() => void toggleActive("local", "已将口播默认声音切回本地 Qwen3-TTS。")}
            >
              切回本地 Qwen3-TTS
            </button>
            <a className="btn small primary" href={href("explainer")}>去口播工坊使用 →</a>
          </>
        ) : (
          <button
            type="button"
            className="btn small primary"
            disabled={Boolean(busy)}
            onClick={() => void toggleActive(profile.id, `已将「${profile.name}」设为当前口播声音。`)}
          >
            设为当前口播声音
          </button>
        )}
      </div>
    </div>

    <form className="stack" onSubmit={(e) => void runSave(e)}>
      <div className="form-row">
        <Field size="md" label="音色名称">
          <input required maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field size="md" label="默认语速" hint="支持直接试听对比不同语速，满意后点保存。">
          <select value={speedRatio} onChange={(e) => setSpeedRatio(e.target.value)}>
            {!hasPresetSpeed && speedRatio && <option value={speedRatio}>{speedRatio}x（自定义）</option>}
            {VOICE_SPEED_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
        </Field>
      </div>
      <div className="form-row">
        <Field size="md" label="Speaker ID">
          <input required maxLength={128} spellCheck={false} value={speakerId} onChange={(e) => setSpeakerId(e.target.value)} />
        </Field>
        <Field size="md" label={isV2 ? "Resource ID" : "Cluster"}>
          <input required maxLength={160} spellCheck={false} value={model} onChange={(e) => setModel(e.target.value)} />
        </Field>
      </div>
      {profile.appIdMasked && (
        <p className="muted small" style={{ margin: 0 }}>已绑定 AppID：<code>{profile.appIdMasked}</code>（密钥只保存在服务端，页面不回显）</p>
      )}
      <div>
        <button className="btn primary" disabled={!dirty || Boolean(busy)}>
          {busy === "save" ? "保存中…" : "保存音色设置"}
        </button>
      </div>
    </form>

    <div className="stack tight">
      <h3>在线试听（火山引擎）</h3>
      <Field size="lg" label="试听文本" hint="将直接按上方下拉框选中的语速发起一次合成（无需先保存即可对比），按试听字数计费。">
        <textarea
          maxLength={200}
          rows={2}
          value={previewText}
          onChange={(e) => setPreviewText(e.target.value)}
        />
      </Field>
      <div>
        <button
          type="button"
          className="btn"
          disabled={Boolean(busy) || !previewText.trim()}
          onClick={() => void handlePreview()}
        >
          {busy === "preview" ? "正在合成试听…" : `试听当前语速（${speedRatio}x）`}
        </button>
      </div>
      {previewUrl && <audio controls autoPlay src={previewUrl} />}
    </div>

    {status && <div role="status">{status}</div>}
    {error && <ErrorBox error={error} />}
  </section>;
}

function PresetForm({ item, label, onSaved, reload, activeCloudVoice, onSwitchToLocal, switchingVoice }: {
  item?: SceneAsset | VoiceAsset;
  label: string;
  onSaved: (saved: SceneAsset | VoiceAsset) => void;
  reload: () => void;
  activeCloudVoice?: ModelProfile;
  onSwitchToLocal?: () => Promise<void>;
  switchingVoice?: boolean;
}) {
  const voice = item && "voice" in item ? item : undefined;
  const scene = item && "description" in item ? item : undefined;
  const [name, setName] = useState(item?.name ?? "");
  const [description, setDescription] = useState(scene?.description ?? "");
  const [mode, setMode] = useState<"builtin" | "clone">(voice?.mode === "clone" ? "clone" : "builtin");
  const [tone, setTone] = useState(voice?.voice ?? "");
  const [emotion, setEmotion] = useState(voice?.emotion ?? "");
  const [designPrompt, setDesignPrompt] = useState(voice?.design_prompt ?? "");
  const [refText, setRefText] = useState(voice?.ref_text ?? "");
  const [designLang, setDesignLang] = useState<"chinese" | "english">("chinese");
  const [line, setLine] = useState("");
  const [busy, setBusy] = useState(false);
  const [job, setJob] = useState<{ id: string; kind: "scene" | "sample" | "design" }>();
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [sampleVersion, setSampleVersion] = useState(0);
  const [refVersion, setRefVersion] = useState(0);
  const dirty = name !== (item?.name ?? "") || description !== (scene?.description ?? "")
    || (label === "音色" && (
      mode !== (voice?.mode ?? "builtin")
      || (mode === "builtin" && (tone !== (voice?.voice ?? "") || emotion !== (voice?.emotion ?? "")))
      || designPrompt !== (voice?.design_prompt ?? "")
      || refText !== (voice?.ref_text ?? "")
    ));
  const voiceId = voice?.id;
  const sceneId = scene?.id;

  useEffect(() => {
    if ((!voiceId && !sceneId) || !job) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const result = sceneId ? await api.sceneJob(sceneId, job.id) : await api.voiceJob(voiceId!, job.id);
        if (!active) return;
        setError("");
        if (result.status === "queued" || result.status === "running") {
          setStatus(result.status === "queued" ? "已排队" : "生成中…");
          timer = setTimeout(poll, 2000);
          return;
        }
        if (job.kind === "scene") {
          setStatus(result.status === "succeeded" ? "场景图已生成" : "场景图未生成，请检查出图服务后重试。");
        } else if (job.kind === "design") {
          setStatus(result.status === "succeeded" ? "参考音色已生成，可播放或继续试听" : "参考音色未生成，请检查配音模型后重试。");
          if (result.status === "succeeded") setRefVersion(Date.now());
        } else {
          setStatus(result.status === "succeeded" ? "试听已生成" : "试听未生成，请检查配音模型后重试。");
          if (result.status === "succeeded") setSampleVersion(Date.now());
        }
        setJob(undefined);
        reload();
      } catch (cause) {
        if (!active) return;
        setError((cause as Error).message);
        timer = setTimeout(poll, 4000);
      }
    };
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [sceneId, voiceId, job, reload]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await action(); }
    catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }

  const cloneReady = mode === "builtin" || (!!voice?.ref_audio && !!(voice?.ref_text || "").trim());

  async function handleRecordedVoice(file: File) {
    if (!name.trim() || !refText.trim()) {
      throw new Error("请先填写「音色名称」和「参考音频对应文本」");
    }
    await run(async () => {
      // 新建或有未保存修改时先保存文字档案，等音频上传成功后再触发 onSaved（避免 key 切换提前卸载表单）
      const target = (!voice || dirty)
        ? await api.saveVoice({
          name,
          mode: "clone",
          voice: "",
          emotion: "",
          design_prompt: designPrompt,
          ref_text: refText,
        }, voice?.id)
        : voice;
      const uploaded = await api.uploadVoiceReference(target.id, file);
      setName(uploaded.name);
      setMode(uploaded.mode === "clone" ? "clone" : "builtin");
      setTone(uploaded.voice);
      setEmotion(uploaded.emotion);
      setDesignPrompt(uploaded.design_prompt ?? "");
      setRefText(uploaded.ref_text ?? refText);
      if (!line.trim()) setLine(DEFAULT_SAMPLE_LINE);
      setRefVersion(Date.now());
      onSaved(uploaded);
      setStatus("参考干声已录入并标准化，克隆音色已就绪！可直接生成试听或在口播工坊选用。");
    });
  }

  return <section className="card stack grow">
    <h2>{item ? `编辑${label}：${item.name}` : `新建${label}`}</h2>
    {label === "音色" && (
      <div className="voice-scope-banner">
        <span>本地音色（Qwen3-TTS）· 免费离线，可用于分镜与口播。</span>
        {activeCloudVoice && onSwitchToLocal && (
          <div className="row wrap" style={{ gap: 8 }}>
            <span>当前「口播工坊」默认使用的是云端音色「{activeCloudVoice.name}」</span>
            <button
              type="button"
              className="btn small"
              disabled={switchingVoice}
              onClick={() => void onSwitchToLocal()}
            >
              {switchingVoice ? "切换中…" : "切回本地 Qwen3-TTS"}
            </button>
          </div>
        )}
      </div>
    )}
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      void run(async () => {
        const saved = label === "场景" ? await api.saveScene({ name, description }, item?.id)
          : await api.saveVoice({
            name,
            mode,
            voice: mode === "builtin" ? tone : "",
            emotion: mode === "builtin" ? emotion : "",
            design_prompt: designPrompt,
            ref_text: refText,
          }, item?.id);
        setName(saved.name);
        if ("description" in saved) setDescription(saved.description);
        else {
          setMode(saved.mode === "clone" ? "clone" : "builtin");
          setTone(saved.voice);
          setEmotion(saved.emotion);
          setDesignPrompt(saved.design_prompt ?? "");
          setRefText(saved.ref_text ?? "");
        }
        onSaved(saved);
      });
    }}>
      <Field size="md" label={`${label}名称`}><input required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} /></Field>
      {label === "场景" ? <Field size="full" label="场景描述" hint="描述地点、布景与光线。用于生成场景图，也会添加到镜头的出图描述。">
        <textarea required maxLength={2000} rows={4} value={description} onChange={(e) => setDescription(e.target.value)} />
      </Field> : <div className="stack">
        <Field label="音色类型">
          <div className="row wrap">
            <label className="check-opt"><input type="radio" name="voice-mode" checked={mode === "builtin"} onChange={() => setMode("builtin")} /> 内置音色（9 个）</label>
            <label className="check-opt"><input type="radio" name="voice-mode" checked={mode === "clone"} onChange={() => {
              setMode("clone");
              if (!refText.trim()) setRefText(SAMPLE_DESIGN_TEXT.chinese);
            }} /> 自定义音色（声音克隆 / 捏音色）</label>
          </div>
        </Field>
        {mode === "builtin" ? <div className="form-row">
          <Field size="md" label="基础音色"><select required value={tone} onChange={(e) => setTone(e.target.value)}>
            <option value="">请选择</option>
            {tone && !VOICES.includes(tone) && <option value={tone}>{tone}</option>}
            {VOICE_OPTIONS.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
          </select></Field>
          <Field size="md" label="语气"><input maxLength={300} value={emotion} onChange={(e) => setEmotion(e.target.value)} placeholder="例如：平静、放慢语速" /></Field>
        </div> : <div className="stack">
          <Field size="full" label="音色描述（用于 AI 捏音色，上传录音可留空）" hint="描述性别、年龄、音质、语速或风格，例如：低沉磁性的中年男声，语速沉稳克制">
            <textarea maxLength={600} rows={2} value={designPrompt} onChange={(e) => setDesignPrompt(e.target.value)} placeholder="例如：温柔清亮的年轻女声，带一点叙事感，语速自然" />
          </Field>
          <Field size="full" label="参考音频对应文本" hint="克隆时用于对齐发音；与下方参考音频说的内容保持一致">
            <textarea required maxLength={500} rows={2} value={refText} onChange={(e) => setRefText(e.target.value)} placeholder="请输入参考音频里说话的文字" />
          </Field>
          <div className="row wrap">
            <button type="button" className="btn small ghost" onClick={() => setRefText(SAMPLE_DESIGN_TEXT.chinese)}>填入中文样句</button>
            <button type="button" className="btn small ghost" onClick={() => setRefText(SAMPLE_DESIGN_TEXT.english)}>填入英文样句</button>
          </div>
        </div>}
      </div>}
      <div><button className="btn primary" disabled={!dirty || busy || !!job}>保存{label}</button></div>
    </form>
    {label === "场景" && <div className="stack tight">
      <h3>场景图</h3>
      <p className="muted small">{scene ? "按描述生成或直接上传，任选一种。" : "先保存场景，再选择生成或上传。"}</p>
      {scene?.image && (
        <Image
          src={API_BASE + scene.image}
          alt={`${scene.name} · 场景图`}
          styles={{ root: { maxWidth: 320 }, image: { maxHeight: 240, objectFit: "contain", borderRadius: 8 } }}
        />
      )}
      <div><button className="btn" disabled={!scene || dirty || busy || !!job} onClick={() => void run(async () => {
        if (!scene) return;
        const result = await api.generateSceneImage(scene.id);
        setJob({ id: result.id, kind: "scene" });
        setStatus("已提交");
      })}>{scene?.image ? "按描述重新生成" : "按描述生成场景图"}</button></div>
      <Field size="md" label={scene?.image ? "上传图片替换" : "直接上传场景图"} hint="选图后直接保存。支持 PNG、JPEG、WebP，最大 5 MB。">
        <input type="file" accept="image/png,image/jpeg,image/webp" disabled={!scene || busy || !!job} onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (scene && file) void run(async () => {
            onSaved(await api.uploadScene(scene.id, file));
            setStatus("场景图已上传");
          });
        }} />
      </Field>
    </div>}
    {label === "音色" && mode === "clone" && <div className="stack tight">
      <div className="row wrap" style={{ alignItems: "center" }}>
        <h3>参考干声</h3>
        {cloneReady && <span className="voice-ready-badge">✓ 克隆音色已就绪</span>}
      </div>
      <p className="muted small">
        直接用麦克风照读录制、按描述 AI 捏音色，或上传 1–30 秒清晰人声（自动转码保存为 24kHz 单声道干声）。
      </p>
      <VoiceRefRecorder
        refText={refText}
        hasRefAudio={Boolean(voice?.ref_audio)}
        disabled={Boolean(job)}
        canRecord={Boolean(name.trim() && refText.trim())}
        saving={busy}
        onRecorded={handleRecordedVoice}
      />
      <div className="form-row">
        <Field size="xs" label="生成语种">
          <select value={designLang} disabled={!voice || busy || !!job} onChange={(e) => setDesignLang(e.target.value as "chinese" | "english")}>
            <option value="chinese">中文</option>
            <option value="english">英文</option>
          </select>
        </Field>
        <div>
          <button type="button" className="btn" disabled={!voice || dirty || busy || !!job || !designPrompt.trim()} onClick={() => void run(async () => {
            if (!voice) return;
            const result = await api.designVoiceReference(voice.id, {
              design_prompt: designPrompt,
              ref_text: refText,
              lang_code: designLang,
            });
            setJob({ id: result.id, kind: "design" });
            setStatus("已提交生成参考音色");
          })}>{voice?.ref_audio ? "按描述重新捏音色" : "按描述生成参考音"}</button>
        </div>
      </div>
      <Field size="md" label={voice?.ref_audio ? "上传音频替换参考干声" : "上传参考音频"} hint="选文件后自动转码保存。支持 WAV、MP3、M4A、FLAC、OGG，1–30 秒，最大 10 MB。">
        <input type="file" accept="audio/wav,audio/mpeg,audio/mp4,audio/x-m4a,audio/flac,audio/ogg,audio/webm,.wav,.mp3,.m4a,.flac,.ogg,.webm"
          disabled={!voice || dirty || busy || !!job} onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (voice && file) void run(async () => {
              const saved = await api.uploadVoiceReference(voice.id, file);
              setRefVersion(Date.now());
              onSaved(saved);
              setStatus("参考音频已保存");
            });
          }} />
      </Field>
      {voice?.ref_audio && <div className="stack tight">
        <div className="row wrap" style={{ justifyContent: "space-between", alignItems: "center" }}>
          <span className="muted small">当前参考干声</span>
          <a className="small" href={href("explainer")}>去口播工坊选用此音色 →</a>
        </div>
        <audio controls src={`${API_BASE}${voice.ref_audio}&refresh=${refVersion}`} />
      </div>}
    </div>}
    {label === "音色" && <div className="stack tight">
      <h3>旁白试听</h3>
      <Field size="lg" label="试听文本"><textarea maxLength={500} rows={2} value={line} onChange={(e) => setLine(e.target.value)} /></Field>
      <div><button className="btn" disabled={!voice || dirty || busy || !!job || !line.trim() || !cloneReady} onClick={() => void run(async () => {
        if (!voice) return;
        const result = await api.generateVoiceSample(voice.id, line);
        setJob({ id: result.id, kind: "sample" });
        setStatus("已提交");
      })}>生成试听</button></div>
      {mode === "clone" && !cloneReady && <p className="muted small">请先生成或上传参考干声，并填写参考文本后再生成试听。</p>}
      {voice?.sample && <div className="stack tight"><span className="muted small">上一次生成的试听</span>
        <audio controls src={`${API_BASE}${voice.sample}&refresh=${sampleVersion}`} /></div>}
    </div>}
    {status && <div role="status">{status}</div>}
    {error && <ErrorBox error={error} />}
  </section>;
}
