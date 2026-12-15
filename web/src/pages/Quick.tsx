import { Image, Modal } from "antd";
import { useEffect, useMemo, useState } from "react";
import {
  API_BASE,
  PORTRAIT_VIEWS,
  VOICE_OPTIONS,
  api,
  fmtTime,
  type CharacterProfile,
  type LabAudioItem,
  type LabItemKind,
  type LabItemsResponse,
  type LabQaReport,
  type LabVideoItem,
  type PortraitView,
  type VoiceAsset,
} from "../api";
import { FaceScore, Field, Tabs } from "../components/ui";
import { useConfirmAction } from "../components/WorkspaceTheme";
import { go, href, useAsync, useJobs, useToast } from "../hooks";
import { modelApi, type ModelSettingsView } from "../model-api";
import { JobPanel } from "./Project";

type LabTab = "image" | "video" | "tts" | "qa";

const LAB_TABS: [LabTab, string][] = [
  ["image", "试一张图"],
  ["video", "试一段视频"],
  ["tts", "试一段配音"],
  ["qa", "质检诊断"],
];

const MODE_LABELS: Record<string, string> = {
  t2v: "文生视频",
  i2v: "图生视频",
  ref: "角色参考",
};

const LANG_OPTIONS = [
  { value: "chinese", label: "中文" },
  { value: "english", label: "英文" },
  { value: "japanese", label: "日文" },
  { value: "korean", label: "韩文" },
] as const;

function readImageFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("无法读取图片，请重新选择"));
    reader.readAsDataURL(file);
  });
}

function validateUploadImage(file: File | undefined): string | null {
  if (!file) return null;
  if (!["image/png", "image/jpeg", "image/webp"].includes(file.type) || !file.size || file.size > 5 * 1024 * 1024) {
    return "请选择不超过 5 MB 的 PNG、JPEG 或 WebP 图片";
  }
  return null;
}

function useObjectPreview(file?: File): string {
  const [url, setUrl] = useState("");
  useEffect(() => {
    if (!file) { setUrl(""); return; }
    const obj = URL.createObjectURL(file);
    setUrl(obj);
    return () => URL.revokeObjectURL(obj);
  }, [file]);
  return url;
}

function yawLabel(yaw: number): string {
  const abs = Math.abs(yaw);
  if (abs <= 0.15) return "正脸";
  if (abs <= 0.3) return yaw < 0 ? "微向左侧" : "微向右侧";
  return yaw < 0 ? "大角度左侧" : "大角度右侧";
}

function activeProfileFor(settings: ModelSettingsView | null | undefined, kind: "text" | "image" | "video") {
  const id = settings?.active?.[kind];
  return id ? settings?.profiles.find((p) => p.id === id) ?? null : null;
}

type DeleteLabFn = (kind: LabItemKind, name: string, label: string, detail: string) => Promise<boolean>;

const LAB_IMAGE_STYLES = {
  root: { width: "100%", height: "100%" },
  image: { width: "100%", height: "100%", objectFit: "contain" as const },
};

const LAB_THUMB_STYLES = {
  root: { width: "100%", height: "100%" },
  image: { width: "100%", height: "100%", objectFit: "contain" as const },
};

/** 实验室：免建项目的单次效果调试台（图 / 视频 / 配音 / 质检），产物统一存在 output/_quick/。 */
export function Quick({ tab }: { tab?: string }) {
  const activeTab: LabTab = LAB_TABS.some(([k]) => k === tab) ? (tab as LabTab) : "image";
  const { jobs } = useJobs();
  const confirmAction = useConfirmAction();
  const toast = useToast();
  const finishedSig = useMemo(
    () =>
      jobs
        .filter((j) => ["image", "video", "tts", "qa-check"].includes(j.kind) && j.status === "succeeded")
        .slice(0, 8)
        .map((j) => j.id)
        .join(","),
    [jobs],
  );
  const items = useAsync(api.labItems, [finishedSig]);
  const characters = useAsync(() => api.characters().catch(() => [] as CharacterProfile[]), []);
  const voices = useAsync(() => api.voices().catch(() => [] as VoiceAsset[]), []);
  const modelView = useAsync(() => modelApi.get().catch(() => null as ModelSettingsView | null), [activeTab]);
  const configView = useAsync(() => api.config().catch(() => null as Record<string, unknown> | null), []);

  const [handoffVideo, setHandoffVideo] = useState<{ name: string; seq: number } | null>(null);
  const [handoffQa, setHandoffQa] = useState<{ name: string; seq: number } | null>(null);
  const [deletingKey, setDeletingKey] = useState<string | null>(null);

  const labData: LabItemsResponse = items.data ?? {
    directory: "output/_quick",
    images: [],
    videos: [],
    audios: [],
    qa_reports: [],
  };
  const faceThreshold = Number((configView.data?.qa as { face_threshold?: number } | undefined)?.face_threshold ?? 0.4);
  const textProfile = activeProfileFor(modelView.data, "text");
  const imageProfile = activeProfileFor(modelView.data, "image");
  const videoProfile = activeProfileFor(modelView.data, "video");
  const serverConnected = modelView.data !== null;

  function sendToVideo(name: string) {
    setHandoffVideo((prev) => ({ name, seq: (prev?.seq ?? 0) + 1 }));
    go("lab", "video");
  }

  function sendToQa(name: string) {
    setHandoffQa((prev) => ({ name, seq: (prev?.seq ?? 0) + 1 }));
    go("lab", "qa");
  }

  const deleteItem: DeleteLabFn = async (kind, name, label, detail) => {
    if (!await confirmAction(`删除「${label}」？\n${detail}`)) return false;
    const key = `${kind}:${name}`;
    setDeletingKey(key);
    try {
      await api.deleteLabItem(kind, name);
      items.setData((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          images: kind === "image" ? prev.images.filter((x) => x !== name) : prev.images,
          videos: kind === "video" ? prev.videos.filter((x) => x.name !== name) : prev.videos,
          audios: kind === "audio" ? prev.audios.filter((x) => x.name !== name) : prev.audios,
          qa_reports: kind === "qa" ? prev.qa_reports.filter((x) => x.id !== name) : prev.qa_reports,
        };
      });
      items.reload();
      toast("已删除", "ok");
      return true;
    } catch (e) {
      toast((e as Error).message, "fail");
      return false;
    } finally {
      setDeletingKey((cur) => (cur === key ? null : cur));
    }
  };

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>实验室</h1>
          <p className="muted small">免建项目的单次效果快测台，生成产物与诊断报告保存在 <code>{labData.directory}</code>。</p>
        </div>
      </div>

      <div className="lab-model-strip" aria-label="当前生效模型">
        <span className="lab-model-item">
          <span className="muted">文字/看图</span>
          <strong>{textProfile ? textProfile.name : serverConnected ? "本机 LM Studio" : "本机引擎默认"}</strong>
        </span>
        <span className="muted">·</span>
        <span className="lab-model-item">
          <span className="muted">图片</span>
          <strong>{imageProfile ? imageProfile.name : serverConnected ? "本机 ComfyUI" : "本机引擎默认"}</strong>
        </span>
        <span className="muted">·</span>
        <span className="lab-model-item">
          <span className="muted">视频</span>
          <strong>{videoProfile ? videoProfile.name : serverConnected ? "本机 LTX" : "本机引擎默认"}</strong>
        </span>
        <span className="lab-model-item">
          <span className="muted">配音</span>
          <strong>Qwen3-TTS（本地）</strong>
        </span>
        <a className="btn small" style={{ marginLeft: "auto" }} href={href("models")}>切换模型 ↗</a>
      </div>

      <Tabs tabs={LAB_TABS} active={activeTab} onChange={(next) => go("lab", next)} />

      {items.error && (
        <div role="alert" className="error-box">
          <span className="grow">{items.error}</span>
          <button className="btn small" onClick={items.reload}>重试</button>
        </div>
      )}

      <div style={{ display: activeTab === "image" ? undefined : "none" }}>
        <ImageTab items={labData} onSendToVideo={sendToVideo} onSendToQa={sendToQa} onDelete={deleteItem} deletingKey={deletingKey} />
      </div>
      <div style={{ display: activeTab === "video" ? undefined : "none" }}>
        <VideoTab
          items={labData}
          characters={characters.data ?? []}
          videoProfile={videoProfile}
          handoff={handoffVideo}
          onDelete={deleteItem}
          deletingKey={deletingKey}
        />
      </div>
      <div style={{ display: activeTab === "tts" ? undefined : "none" }}>
        <TtsTab items={labData} voices={voices.data ?? []} onDelete={deleteItem} deletingKey={deletingKey} />
      </div>
      <div style={{ display: activeTab === "qa" ? undefined : "none" }}>
        <QaTab
          items={labData}
          characters={characters.data ?? []}
          faceThreshold={faceThreshold}
          handoff={handoffQa}
          onDelete={deleteItem}
          deletingKey={deletingKey}
        />
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- Tab 1：试一张图 */
function ImageTab({
  items,
  onSendToVideo,
  onSendToQa,
  onDelete,
  deletingKey,
}: {
  items: LabItemsResponse;
  onSendToVideo: (name: string) => void;
  onSendToQa: (name: string) => void;
  onDelete: DeleteLabFn;
  deletingKey: string | null;
}) {
  const { submit, jobs } = useJobs();
  const [prompt, setPrompt] = useState("");
  const [seed, setSeed] = useState("");
  const [reference, setReference] = useState<File>();
  const preview = useObjectPreview(reference);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);

  async function generate() {
    setSubmitting(true);
    setError("");
    try {
      const image = reference ? await readImageFile(reference) : undefined;
      const result = await submit("image", null, { prompt, seed: seed ? +seed : undefined, reference: image });
      if (result) setJobId(result.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  const currentJob = jobId ? jobs.find((x) => x.id === jobId) : undefined;
  const freshImageName = useJobLogFile(currentJob?.status === "succeeded" ? jobId ?? "" : "", IMAGE_LOG_RE);
  const freshExists = Boolean(freshImageName && items.images.includes(freshImageName));

  async function handleDeleteImage(name: string) {
    const ok = await onDelete("image", name, name, "将永久删除该实验室图片，已有质检快照不受影响。");
    if (ok && freshImageName === name) setJobId(null);
  }

  return (
    <div className="stack">
      <section className="card stack">
        <Field size="md" label="参考图（可选）" hint="支持 PNG、JPEG、WebP，最大 5 MB，最长边 4096 像素。">
          <input
            type="file"
            accept="image/png,image/jpeg,image/webp"
            disabled={submitting}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (!file) return;
              const msg = validateUploadImage(file);
              if (msg) { setError(msg); return; }
              setError("");
              setReference(file);
            }}
          />
        </Field>
        {reference && (
          <div className="lab-source-preview">
            {preview && <Image src={preview} alt="参考图预览" styles={LAB_THUMB_STYLES} />}
            <div className="grow stack tight">
              <strong>{reference.name}</strong>
              <span className="muted small">已加载本地参考图，将走参考图改图工作流</span>
            </div>
            <button className="btn small" disabled={submitting} onClick={() => { setReference(undefined); setError(""); }}>
              移除参考图
            </button>
          </div>
        )}
        <Field
          size="full"
          label="画面描述"
          hint={reference ? "描述哪些细节要保留、哪些要改，例如：保留人物面容，把背景换成窗边客厅。" : undefined}
        >
          <textarea rows={4} placeholder="描述想生成的画面" value={prompt} onChange={(e) => setPrompt(e.target.value)} />
        </Field>
        {error && <p role="alert" className="error-inline">{error}</p>}
        <div className="form-row">
          <Field size="sm" label="seed" hint="空 = 随机">
            <input type="number" value={seed} onChange={(e) => setSeed(e.target.value)} />
          </Field>
          <button className="btn primary" disabled={!prompt.trim() || submitting} onClick={() => void generate()}>
            {submitting ? "正在提交…" : reference ? "按参考图生成" : "出图"}
          </button>
        </div>
      </section>

      {jobId ? (
        <section className="card stack">
          <JobPanel id={jobId} height={200} />
          {currentJob?.status === "succeeded" && freshImageName && freshExists ? (
            <div className="sub-panel stack tight lab-fresh-image">
              <div className="lab-image-frame">
                <Image
                  src={`${API_BASE}/files/_quick/${freshImageName}`}
                  alt="出图结果"
                  styles={LAB_IMAGE_STYLES}
                />
              </div>
              <div className="lab-card-meta">
                <span className="lab-card-name" title={freshImageName}>{freshImageName}</span>
                <button
                  type="button"
                  className="btn xs danger"
                  aria-label={`删除 ${freshImageName}`}
                  disabled={deletingKey === `image:${freshImageName}`}
                  onClick={() => void handleDeleteImage(freshImageName)}
                >
                  删除
                </button>
              </div>
              <div className="lab-card-actions">
                <button type="button" className="btn xs" onClick={() => onSendToVideo(freshImageName)}>生视频</button>
                <button type="button" className="btn xs" onClick={() => onSendToQa(freshImageName)}>质检</button>
                <a className="btn xs" download={freshImageName} href={api.labDownloadUrl(freshImageName)}>保存</a>
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      <section className="card stack">
        <div className="card-head">
          <h2>已生成的图片</h2>
          <span className="muted small">{items.images.length} 张 · 点击图片可放大，可直接送去生视频或质检</span>
        </div>
        {items.images.length === 0 && <p className="muted">还没有生成图片。</p>}
        <Image.PreviewGroup>
          <div className="lab-image-grid">
            {items.images.map((name) => (
              <article className="sub-panel lab-image-card" key={name}>
                <div className="lab-image-frame">
                  <Image
                    loading="lazy"
                    src={`${API_BASE}/files/_quick/${name}`}
                    alt={name}
                    styles={LAB_IMAGE_STYLES}
                  />
                </div>
                <div className="lab-card-meta">
                  <span className="lab-card-name" title={name}>{name}</span>
                  <button
                    type="button"
                    className="btn xs danger"
                    aria-label={`删除 ${name}`}
                    disabled={deletingKey === `image:${name}`}
                    onClick={() => void handleDeleteImage(name)}
                  >
                    删除
                  </button>
                </div>
                <div className="lab-card-actions">
                  <button type="button" className="btn xs" onClick={() => onSendToVideo(name)}>生视频</button>
                  <button type="button" className="btn xs" onClick={() => onSendToQa(name)}>质检</button>
                  <a className="btn xs" download={name} href={api.labDownloadUrl(name)}>保存</a>
                </div>
              </article>
            ))}
          </div>
        </Image.PreviewGroup>
      </section>
    </div>
  );
}

function useJobLogFile(id: string, pattern: RegExp): string | null {
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    if (!id) { setName(null); return; }
    let alive = true;
    api.job(id).then((d) => {
      if (!alive) return;
      const line = (d.lines ?? []).slice().reverse().find((l) => pattern.test(l));
      const m = line?.match(pattern);
      setName(m?.[1] ?? null);
    }).catch(() => { if (alive) setName(null); });
    return () => { alive = false; };
  }, [id, pattern]);
  return name;
}

const IMAGE_LOG_RE = /output\/_quick\/(\d{8}-\d{6}(?:-\d+)?\.png)/;
const VIDEO_LOG_RE = /output\/_quick\/(\d{8}-\d{6}(?:-\d+)?\.mp4)/;
const AUDIO_LOG_RE = /output\/_quick\/(\d{8}-\d{6}(?:-\d+)?\.wav)/;

/* ---------------------------------------------------------------- Tab 2：试一段视频 */
type VideoSourceMode = "none" | "quick" | "character" | "upload";

function VideoTab({
  items,
  characters,
  videoProfile,
  handoff,
  onDelete,
  deletingKey,
}: {
  items: LabItemsResponse;
  characters: CharacterProfile[];
  videoProfile: ModelSettingsView["profiles"][number] | null;
  handoff: { name: string; seq: number } | null;
  onDelete: DeleteLabFn;
  deletingKey: string | null;
}) {
  const { submit, jobs } = useJobs();
  const charactersWithPortraits = useMemo(
    () => characters.filter((c) => Object.values(c.portraits ?? {}).some(Boolean)),
    [characters],
  );
  const [sourceMode, setSourceMode] = useState<VideoSourceMode>("none");
  const [quickImage, setQuickImage] = useState("");
  const [charId, setCharId] = useState("");
  const [portraitView, setPortraitView] = useState<PortraitView>("half");
  const [uploadFile, setUploadFile] = useState<File>();
  const uploadPreview = useObjectPreview(uploadFile);
  const [refMode, setRefMode] = useState<"i2v" | "ref">("i2v");
  const [prompt, setPrompt] = useState("");
  const [duration, setDuration] = useState("5");
  const [seed, setSeed] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const [previewVideo, setPreviewVideo] = useState<LabVideoItem | null>(null);

  useEffect(() => {
    if (!handoff) return;
    setSourceMode("quick");
    setQuickImage(handoff.name);
    setError("");
  }, [handoff]);

  useEffect(() => {
    if (sourceMode === "quick" && (!quickImage || !items.images.includes(quickImage))) {
      setQuickImage(items.images[0] ?? "");
    }
  }, [sourceMode, quickImage, items.images]);

  useEffect(() => {
    if (sourceMode === "character" && charactersWithPortraits.length) {
      const selected = charactersWithPortraits.find((c) => c.id === charId) ?? charactersWithPortraits[0];
      if (selected.id !== charId) setCharId(selected.id);
      if (!selected.portraits?.[portraitView]) {
        const firstView = PORTRAIT_VIEWS.find(([v]) => Boolean(selected.portraits?.[v]))?.[0] ?? "half";
        setPortraitView(firstView);
      }
    }
  }, [sourceMode, charId, portraitView, charactersWithPortraits]);

  const selectedChar = charactersWithPortraits.find((c) => c.id === charId);
  const availableViews = useMemo(
    () => PORTRAIT_VIEWS.filter(([v]) => Boolean(selectedChar?.portraits?.[v])),
    [selectedChar],
  );

  const previewUrl =
    sourceMode === "quick" && quickImage
      ? `${API_BASE}/files/_quick/${quickImage}`
      : sourceMode === "character" && selectedChar?.portraits?.[portraitView]
        ? `${API_BASE}${selectedChar.portraits[portraitView]}`
        : sourceMode === "upload"
          ? uploadPreview
          : "";

  const supportsCharacterRef = Boolean(videoProfile?.model?.startsWith("minimax/h3-"));
  const durationHint = videoProfile?.provider === "kling"
    ? "Kling 支持 5 或 10 秒"
    : videoProfile?.provider === "h3Turbo"
      ? "H3 Turbo 支持 2–15 秒"
      : videoProfile?.provider === "h3"
        ? "MiniMax H3 支持 2–5 秒"
        : "本地 LTX 建议 2–5 秒";

  const hasSelectedImage =
    sourceMode === "none"
      ? true
      : sourceMode === "quick"
        ? Boolean(quickImage)
        : sourceMode === "character"
          ? Boolean(selectedChar?.portraits?.[portraitView])
          : Boolean(uploadFile);

  async function generate() {
    setSubmitting(true);
    setError("");
    try {
      const durNum = Number(duration);
      if (!Number.isFinite(durNum) || durNum < 2 || durNum > 15) {
        throw new Error("视频时长须在 2–15 秒之间");
      }
      const options: Record<string, unknown> = {
        prompt,
        duration: durNum,
        character_reference: sourceMode !== "none" && refMode === "ref",
      };
      if (seed.trim()) options.seed = Number(seed);
      if (sourceMode === "quick") options.quick_image = quickImage;
      else if (sourceMode === "character") {
        options.character_id = charId;
        options.portrait_view = portraitView;
      } else if (sourceMode === "upload" && uploadFile) {
        options.reference = await readImageFile(uploadFile);
      }
      const res = await submit("video", null, options);
      if (res) setJobId(res.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  const currentJob = jobId ? jobs.find((x) => x.id === jobId) : undefined;
  const freshVideoName = useJobLogFile(currentJob?.status === "succeeded" ? jobId ?? "" : "", VIDEO_LOG_RE);
  const freshVideoItem = freshVideoName ? items.videos.find((v) => v.name === freshVideoName) : undefined;

  async function handleDeleteVideo(name: string) {
    const ok = await onDelete("video", name, name, "将永久删除该实验室视频及其元数据。");
    if (!ok) return;
    if (freshVideoName === name) setJobId(null);
    if (previewVideo?.name === name) setPreviewVideo(null);
  }

  return (
    <div className="stack">
      <section className="card stack">
        <div className="form-row">
          <Field size="md" label="画面来源">
            <select value={sourceMode} disabled={submitting} onChange={(e) => { setSourceMode(e.target.value as VideoSourceMode); setError(""); }}>
              <option value="none">不传图（纯文生视频）</option>
              <option value="quick">选用实验室图片（{items.images.length}）</option>
              <option value="character">选用角色库定妆照（{charactersWithPortraits.length}）</option>
              <option value="upload">本地上传图片</option>
            </select>
          </Field>

          {sourceMode === "quick" && (
            <Field size="md" label="实验室图片">
              <select value={quickImage} disabled={submitting || !items.images.length} onChange={(e) => setQuickImage(e.target.value)}>
                {!items.images.length && <option value="">暂无图片，请先试一张图</option>}
                {items.images.map((name) => <option key={name} value={name}>{name}</option>)}
              </select>
            </Field>
          )}

          {sourceMode === "character" && (
            <>
              <Field size="md" label="角色">
                <select value={charId} disabled={submitting || !charactersWithPortraits.length} onChange={(e) => setCharId(e.target.value)}>
                  {!charactersWithPortraits.length && <option value="">角色库暂无带定妆照的角色</option>}
                  {charactersWithPortraits.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </Field>
              <Field size="sm" label="定妆照角度">
                <select value={portraitView} disabled={submitting || !availableViews.length} onChange={(e) => setPortraitView(e.target.value as PortraitView)}>
                  {availableViews.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
                </select>
              </Field>
            </>
          )}

          {sourceMode === "upload" && (
            <Field size="md" label="上传参考图" hint="PNG / JPEG / WebP，≤ 5 MB">
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                disabled={submitting}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (!file) return;
                  const msg = validateUploadImage(file);
                  if (msg) { setError(msg); return; }
                  setError("");
                  setUploadFile(file);
                }}
              />
            </Field>
          )}
        </div>

        {sourceMode !== "none" && (
          <>
            {previewUrl && (
              <div className="lab-source-preview">
                <Image src={previewUrl} alt="输入参考图" styles={LAB_THUMB_STYLES} />
                <div className="grow stack tight">
                  <strong>
                    {sourceMode === "quick" ? `实验室图片 · ${quickImage}` : sourceMode === "character" ? `角色 · ${selectedChar?.name ?? ""}` : uploadFile?.name}
                  </strong>
                  <span className="muted small">将随本次视频生成任务一并提交</span>
                </div>
                {sourceMode === "upload" && uploadFile && (
                  <button className="btn small" disabled={submitting} onClick={() => setUploadFile(undefined)}>移除</button>
                )}
              </div>
            )}
            <Field
              size="lg"
              label="参考方式"
              hint={refMode === "ref" && !supportsCharacterRef
                ? "当前激活的视频模型不支持人物参考模式，请先在「模型管理」切换至 MiniMax H3 系列，或改用首帧图生视频。"
                : "角色参考模式仅把图像作为人物长相参考，不锁死第一帧构图。"}
            >
              <select value={refMode} disabled={submitting} onChange={(e) => setRefMode(e.target.value as "i2v" | "ref")}>
                <option value="i2v">作为首帧图（图生视频）</option>
                <option value="ref">作为人物参考图，不锁死首帧（仅 MiniMax H3）</option>
              </select>
            </Field>
          </>
        )}

        <Field
          size="full"
          label="视频描述（画面与动作）"
          hint={refMode === "ref" && sourceMode !== "none" ? "可用 @Image1 指代参考角色，例如：@Image1 在咖啡馆窗边抬头微笑，镜头缓慢推近。" : "写清主体动作、表情变化和镜头运动（推/拉/摇/跟）。"}
        >
          <textarea
            rows={4}
            placeholder="描述动作节奏与镜头运动"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
          />
        </Field>

        {error && <p role="alert" className="error-inline">{error}</p>}

        <div className="form-row">
          <Field size="xs" label="时长（秒）" hint={durationHint}>
            <input type="number" min={2} max={15} step={1} value={duration} onChange={(e) => setDuration(e.target.value)} />
          </Field>
          <Field size="sm" label="seed" hint="空 = 随机">
            <input type="number" min={0} max={2147483647} value={seed} onChange={(e) => setSeed(e.target.value)} />
          </Field>
          <button
            className="btn primary"
            disabled={!prompt.trim() || !hasSelectedImage || submitting}
            onClick={() => void generate()}
          >
            {submitting ? "正在提交…" : sourceMode === "none" ? "生成文生视频" : refMode === "ref" ? "按角色参考生视频" : "生成图生视频"}
          </button>
        </div>
      </section>

      {jobId ? (
        <section className="card stack">
          <JobPanel id={jobId} height={200} />
          {freshVideoName && freshVideoItem ? (
            <div className="stack tight">
              <video className="lab-video-player" controls playsInline src={`${API_BASE}/files/_quick/${freshVideoName}`} />
              <div className="row wrap">
                <button type="button" className="btn small" onClick={() => setPreviewVideo(freshVideoItem)}>放大预览</button>
                <a className="btn small" download={freshVideoName} href={api.labDownloadUrl(freshVideoName)}>下载 MP4</a>
                <button
                  type="button"
                  className="btn small danger"
                  aria-label={`删除 ${freshVideoName}`}
                  disabled={deletingKey === `video:${freshVideoName}`}
                  onClick={() => void handleDeleteVideo(freshVideoName)}
                >
                  删除
                </button>
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      <section className="card stack">
        <div className="card-head">
          <h2>已生成的视频</h2>
          <span className="muted small">{items.videos.length} 段 · output/_quick/</span>
        </div>
        {items.videos.length === 0 && <p className="muted">还没有生成快测视频。</p>}
        <div className="lab-video-grid">
          {items.videos.map((v: LabVideoItem) => (
            <article className="sub-panel stack tight lab-video-card" key={v.name}>
              <video controls preload="metadata" playsInline src={`${API_BASE}${v.url}`} />
              <div className="row wrap">
                <span className="badge">{MODE_LABELS[v.mode] ?? (v.mode || "视频")}</span>
                {v.duration !== null && <span className="badge">{v.duration}s</span>}
                {v.seed !== null && <span className="badge">seed {v.seed}</span>}
                {v.elapsed_sec !== null && <span className="muted small">耗时 {v.elapsed_sec}s</span>}
              </div>
              {v.source_label && <div className="muted small">{v.source_label}</div>}
              {v.prompt && <p className="lab-prompt-preview" title={v.prompt}>{v.prompt}</p>}
              <div className="lab-card-meta">
                <span className="lab-card-name" title={v.name}>{v.name}</span>
              </div>
              <div className="lab-card-actions">
                <button type="button" className="btn xs" onClick={() => setPreviewVideo(v)}>放大</button>
                <a className="btn xs" download={v.name} href={api.labDownloadUrl(v.name)}>下载</a>
                <button
                  type="button"
                  className="btn xs danger"
                  aria-label={`删除 ${v.name}`}
                  disabled={deletingKey === `video:${v.name}`}
                  onClick={() => void handleDeleteVideo(v.name)}
                >
                  删除
                </button>
              </div>
            </article>
          ))}
        </div>
      </section>

      <Modal
        open={Boolean(previewVideo)}
        title={previewVideo?.name}
        centered
        footer={null}
        destroyOnHidden
        width="min(92vw, 900px)"
        onCancel={() => setPreviewVideo(null)}
      >
        {previewVideo && (
          <div className="stack" style={{ marginTop: 8 }}>
            <video className="lab-video-modal-player" controls autoPlay playsInline src={`${API_BASE}${previewVideo.url}`} />
            <div className="row wrap">
              <span className="badge">{MODE_LABELS[previewVideo.mode] ?? (previewVideo.mode || "视频")}</span>
              {previewVideo.duration !== null && <span className="badge">{previewVideo.duration}s</span>}
              {previewVideo.seed !== null && <span className="badge">seed {previewVideo.seed}</span>}
              {previewVideo.elapsed_sec !== null && <span className="muted small">耗时 {previewVideo.elapsed_sec}s</span>}
            </div>
            {previewVideo.source_label && <div className="muted small">{previewVideo.source_label}</div>}
            {previewVideo.prompt && <p style={{ margin: 0 }}>{previewVideo.prompt}</p>}
            <div className="row wrap">
              <a className="btn small" download={previewVideo.name} href={api.labDownloadUrl(previewVideo.name)}>下载 MP4</a>
              <button
                type="button"
                className="btn small danger"
                disabled={deletingKey === `video:${previewVideo.name}`}
                onClick={() => void handleDeleteVideo(previewVideo.name)}
              >
                删除
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}

/* ---------------------------------------------------------------- Tab 3：试一段配音 */
type TtsMode = "builtin" | "asset" | "design";

function TtsTab({
  items,
  voices,
  onDelete,
  deletingKey,
}: {
  items: LabItemsResponse;
  voices: VoiceAsset[];
  onDelete: DeleteLabFn;
  deletingKey: string | null;
}) {
  const { submit, jobs } = useJobs();
  const [mode, setMode] = useState<TtsMode>("builtin");
  const [voice, setVoice] = useState<string>(VOICE_OPTIONS[0].id);
  const [voiceAssetId, setVoiceAssetId] = useState("");
  const [langCode, setLangCode] = useState<string>("chinese");
  const [instruct, setInstruct] = useState("");
  const [designPrompt, setDesignPrompt] = useState("");
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);

  useEffect(() => {
    if (mode === "asset" && !voiceAssetId && voices.length) {
      setVoiceAssetId(voices[0].id);
    }
  }, [mode, voiceAssetId, voices]);

  const selectedAsset = voices.find((v) => v.id === voiceAssetId);
  const isCloneAsset = mode === "asset" && selectedAsset?.mode === "clone";
  const cloneMissingRef = isCloneAsset && (!selectedAsset?.ref_audio || !selectedAsset?.ref_text?.trim());

  async function generate() {
    setSubmitting(true);
    setError("");
    try {
      const options: Record<string, unknown> = {
        text,
        mode,
        lang_code: langCode,
      };
      if (mode === "builtin") {
        options.voice = voice;
        if (instruct.trim()) options.instruct = instruct.trim();
      } else if (mode === "asset") {
        options.voice_asset_id = voiceAssetId;
        if (instruct.trim() && !isCloneAsset) options.instruct = instruct.trim();
      } else {
        options.design_prompt = designPrompt;
      }
      const res = await submit("tts", null, options);
      if (res) setJobId(res.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  const currentJob = jobId ? jobs.find((x) => x.id === jobId) : undefined;
  const freshAudioName = useJobLogFile(currentJob?.status === "succeeded" ? jobId ?? "" : "", AUDIO_LOG_RE);
  const freshAudioItem = freshAudioName ? items.audios.find((a) => a.name === freshAudioName) : undefined;

  async function handleDeleteAudio(name: string) {
    const ok = await onDelete("audio", name, name, "将永久删除该实验室配音文件及其元数据。");
    if (ok && freshAudioName === name) setJobId(null);
  }

  return (
    <div className="stack">
      <section className="card stack">
        <div className="form-row">
          <Field size="md" label="音色来源">
            <select value={mode} disabled={submitting} onChange={(e) => { setMode(e.target.value as TtsMode); setError(""); }}>
              <option value="builtin">内置音色（{VOICE_OPTIONS.length} 款）</option>
              <option value="asset">资产库音色（{voices.length}）</option>
              <option value="design">文本捏音色（VoiceDesign）</option>
            </select>
          </Field>

          {mode === "builtin" && (
            <Field size="md" label="内置音色">
              <select
                value={voice}
                disabled={submitting}
                onChange={(e) => {
                  const id = e.target.value;
                  setVoice(id);
                  const found = VOICE_OPTIONS.find((v) => v.id === id);
                  if (found) {
                    const map: Record<string, string> = { zh: "chinese", en: "english", ja: "japanese", ko: "korean" };
                    if (map[found.lang]) setLangCode(map[found.lang]);
                  }
                }}
              >
                {VOICE_OPTIONS.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
              </select>
            </Field>
          )}

          {mode === "asset" && (
            <Field size="md" label="资产库音色">
              <select value={voiceAssetId} disabled={submitting || !voices.length} onChange={(e) => setVoiceAssetId(e.target.value)}>
                {!voices.length && <option value="">资产库还没有保存音色</option>}
                {voices.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}（{v.mode === "clone" ? "克隆声线" : v.voice}）
                  </option>
                ))}
              </select>
            </Field>
          )}

          <Field size="sm" label="语种">
            <select value={langCode} disabled={submitting} onChange={(e) => setLangCode(e.target.value)}>
              {LANG_OPTIONS.map((l) => <option key={l.value} value={l.value}>{l.label}</option>)}
            </select>
          </Field>
        </div>

        {mode === "asset" && isCloneAsset && (
          <div className="muted small">
            {cloneMissingRef ? (
              <span className="error-inline">
                克隆声线缺少参考音频或参考文本，请先前往 <a href={href("assets", "voices")}>资产库 · 音色管理</a> 补充。
              </span>
            ) : (
              <>克隆声线固定复刻参考音频音色与节奏（参考文本：{selectedAsset?.ref_text}）。</>
            )}
          </div>
        )}

        {mode !== "design" && !isCloneAsset && (
          <Field size="full" label="语气 / 情绪指令（可选）" hint="例如：压低声音慢速低语、带着轻笑和无奈，留空按默认语气。">
            <input type="text" placeholder="输入情绪或语气提示词" value={instruct} onChange={(e) => setInstruct(e.target.value)} />
          </Field>
        )}

        {mode === "design" && (
          <Field size="full" label="音色描述（VoiceDesign）" hint="描述性别、年龄感、音色特质和语速风格（1–600 字）。">
            <textarea
              rows={2}
              placeholder="例如：温柔但有力的青年女声，语速中等偏慢，吐字清晰"
              value={designPrompt}
              onChange={(e) => setDesignPrompt(e.target.value)}
            />
          </Field>
        )}

        <Field size="full" label="试听台词" hint="合成后会自动测出精确音频秒数，方便对照分镜时长。">
          <textarea rows={3} placeholder="输入想试听的一句台词或旁白" value={text} onChange={(e) => setText(e.target.value)} />
        </Field>

        {error && <p role="alert" className="error-inline">{error}</p>}

        <div className="row wrap">
          <button
            className="btn primary"
            disabled={
              !text.trim()
              || submitting
              || (mode === "asset" && (!voiceAssetId || cloneMissingRef))
              || (mode === "design" && !designPrompt.trim())
            }
            onClick={() => void generate()}
          >
            {submitting ? "正在提交…" : "合成配音"}
          </button>
          <button
            className="btn small"
            type="button"
            disabled={submitting}
            onClick={() => { setLangCode("chinese"); setText("雨一直没停，可我总觉得，今晚有人会推开那扇门。"); }}
          >
            填入中文示例
          </button>
          <button
            className="btn small"
            type="button"
            disabled={submitting}
            onClick={() => { setLangCode("english"); setText("The rain hasn't stopped all night, yet I feel someone is about to knock."); }}
          >
            填入英文示例
          </button>
        </div>
      </section>

      {jobId ? (
        <section className="card stack">
          <JobPanel id={jobId} height={180} />
          {freshAudioName && freshAudioItem ? (
            <div className="sub-panel lab-audio-card">
              <div className="stack tight">
                <div className="row wrap">
                  <span className="badge ok">刚合成</span>
                  {freshAudioItem.duration !== null && freshAudioItem.duration !== undefined && (
                    <span className="lab-duration-badge">{freshAudioItem.duration.toFixed(2)} 秒</span>
                  )}
                </div>
                <span className="small muted">{freshAudioName}</span>
              </div>
              <audio controls src={`${API_BASE}/files/_quick/${freshAudioName}`} />
              <div className="row">
                <a className="btn small" download={freshAudioName} href={api.labDownloadUrl(freshAudioName)}>下载 WAV</a>
                <button
                  type="button"
                  className="btn small danger"
                  aria-label={`删除 ${freshAudioName}`}
                  disabled={deletingKey === `audio:${freshAudioName}`}
                  onClick={() => void handleDeleteAudio(freshAudioName)}
                >
                  删除
                </button>
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      <section className="card stack">
        <div className="card-head">
          <h2>配音试听记录</h2>
          <span className="muted small">{items.audios.length} 条 · 本地 Qwen3-TTS</span>
        </div>
        {items.audios.length === 0 && <p className="muted">还没有合成过配音。</p>}
        <div className="lab-audio-list">
          {items.audios.map((a: LabAudioItem) => (
            <article className="sub-panel lab-audio-card" key={a.name}>
              <div className="stack tight" style={{ minWidth: 0 }}>
                <div className="row wrap">
                  {a.duration !== null && <span className="lab-duration-badge">{a.duration.toFixed(2)} 秒</span>}
                  <span className="badge">{a.voice_label || a.mode || "TTS"}</span>
                  {a.elapsed_sec !== null && <span className="muted small">耗时 {a.elapsed_sec}s</span>}
                </div>
                {a.text && <p className="lab-prompt-preview" title={a.text}>{a.text}</p>}
                {a.instruct && <span className="muted small">指令：{a.instruct}</span>}
              </div>
              <audio controls preload="metadata" src={`${API_BASE}${a.url}`} />
              <div className="row">
                <a className="btn small" download={a.name} href={api.labDownloadUrl(a.name)}>下载 WAV</a>
                <button
                  type="button"
                  className="btn small danger"
                  aria-label={`删除 ${a.name}`}
                  disabled={deletingKey === `audio:${a.name}`}
                  onClick={() => void handleDeleteAudio(a.name)}
                >
                  删除
                </button>
              </div>
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}

/* ---------------------------------------------------------------- Tab 4：质检诊断 */
type QaCandidateSource = "quick" | "upload";
type QaRefSource = "none" | "character" | "quick" | "upload";

function QaTab({
  items,
  characters,
  faceThreshold,
  handoff,
  onDelete,
  deletingKey,
}: {
  items: LabItemsResponse;
  characters: CharacterProfile[];
  faceThreshold: number;
  handoff: { name: string; seq: number } | null;
  onDelete: DeleteLabFn;
  deletingKey: string | null;
}) {
  const { submit } = useJobs();
  const charactersWithPortraits = useMemo(
    () => characters.filter((c) => Object.values(c.portraits ?? {}).some(Boolean)),
    [characters],
  );
  const [candMode, setCandMode] = useState<QaCandidateSource>("quick");
  const [candQuick, setCandQuick] = useState("");
  const [candFile, setCandFile] = useState<File>();
  const candPreview = useObjectPreview(candFile);

  const [refMode, setRefMode] = useState<QaRefSource>("character");
  const [charId, setCharId] = useState("");
  const [refQuick, setRefQuick] = useState("");
  const [refFile, setRefFile] = useState<File>();
  const refPreview = useObjectPreview(refFile);

  const [withVision, setWithVision] = useState(false);
  const [description, setDescription] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);

  useEffect(() => {
    if (!handoff) return;
    setCandMode("quick");
    setCandQuick(handoff.name);
    setError("");
  }, [handoff]);

  useEffect(() => {
    if (candMode === "quick" && (!candQuick || !items.images.includes(candQuick))) {
      setCandQuick(items.images[0] ?? "");
    }
  }, [candMode, candQuick, items.images]);

  useEffect(() => {
    if (refMode === "quick" && (!refQuick || !items.images.includes(refQuick))) {
      setRefQuick(items.images[0] ?? "");
    }
  }, [refMode, refQuick, items.images]);

  useEffect(() => {
    if (refMode === "character" && !charId && charactersWithPortraits.length) {
      setCharId(charactersWithPortraits[0].id);
    }
  }, [refMode, charId, charactersWithPortraits]);

  const selectedChar = charactersWithPortraits.find((c) => c.id === charId);
  const portraitCount = selectedChar ? Object.values(selectedChar.portraits ?? {}).filter(Boolean).length : 0;

  const candUrl = candMode === "quick" && candQuick ? `${API_BASE}/files/_quick/${candQuick}` : candPreview;
  const refUrl =
    refMode === "character" && selectedChar?.portrait
      ? `${API_BASE}${selectedChar.portrait}`
      : refMode === "quick" && refQuick
        ? `${API_BASE}/files/_quick/${refQuick}`
        : refMode === "upload"
          ? refPreview
          : "";

  const canSubmit =
    (candMode === "quick" ? Boolean(candQuick) : Boolean(candFile))
    && (refMode !== "character" || Boolean(selectedChar))
    && (refMode !== "quick" || Boolean(refQuick))
    && (refMode !== "upload" || Boolean(refFile));

  async function runCheck() {
    setSubmitting(true);
    setError("");
    try {
      const options: Record<string, unknown> = {
        with_vision: withVision,
        description,
      };
      if (candMode === "quick") options.candidate_quick = candQuick;
      else if (candFile) options.candidate_upload = await readImageFile(candFile);

      if (refMode === "character") options.character_id = charId;
      else if (refMode === "quick") options.reference_quick = refQuick;
      else if (refMode === "upload" && refFile) options.reference_upload = await readImageFile(refFile);

      const res = await submit("qa-check", null, options);
      if (res) setJobId(res.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="stack">
      <section className="card stack">
        <div className="grid2">
          <div className="sub-panel stack">
            <h3>待测画面</h3>
            <Field size="full" label="图片来源">
              <select value={candMode} disabled={submitting} onChange={(e) => { setCandMode(e.target.value as QaCandidateSource); setError(""); }}>
                <option value="quick">选用实验室图片（{items.images.length}）</option>
                <option value="upload">本地上传图片</option>
              </select>
            </Field>
            {candMode === "quick" ? (
              <Field size="full" label="选择图片">
                <select value={candQuick} disabled={submitting || !items.images.length} onChange={(e) => setCandQuick(e.target.value)}>
                  {!items.images.length && <option value="">暂无图片，请先试一张图或本地上传</option>}
                  {items.images.map((name) => <option key={name} value={name}>{name}</option>)}
                </select>
              </Field>
            ) : (
              <Field size="full" label="上传待测图" hint="PNG / JPEG / WebP，≤ 5 MB">
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  disabled={submitting}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (!file) return;
                    const msg = validateUploadImage(file);
                    if (msg) { setError(msg); return; }
                    setError("");
                    setCandFile(file);
                  }}
                />
              </Field>
            )}
            {candUrl && (
              <div className="lab-source-preview">
                <Image src={candUrl} alt="待测画面预览" styles={LAB_THUMB_STYLES} />
                <span className="small muted">{candMode === "quick" ? candQuick : candFile?.name}</span>
              </div>
            )}
          </div>

          <div className="sub-panel stack">
            <h3>人脸基准（可选）</h3>
            <Field size="full" label="比对基准">
              <select value={refMode} disabled={submitting} onChange={(e) => { setRefMode(e.target.value as QaRefSource); setError(""); }}>
                <option value="character">选用角色库定妆照（{charactersWithPortraits.length}）</option>
                <option value="quick">选用实验室图片（{items.images.length}）</option>
                <option value="upload">本地上传基准图</option>
                <option value="none">不比对基准（仅测人脸数、占比与偏航角）</option>
              </select>
            </Field>
            {refMode === "character" && (
              <Field size="full" label="目标角色" hint="会遍历该角色所有已生成角度的定妆照并取最高相似度">
                <select value={charId} disabled={submitting || !charactersWithPortraits.length} onChange={(e) => setCharId(e.target.value)}>
                  {!charactersWithPortraits.length && <option value="">角色库暂无带定妆照的角色</option>}
                  {charactersWithPortraits.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </Field>
            )}
            {refMode === "quick" && (
              <Field size="full" label="实验室图片">
                <select value={refQuick} disabled={submitting || !items.images.length} onChange={(e) => setRefQuick(e.target.value)}>
                  {!items.images.length && <option value="">暂无图片</option>}
                  {items.images.map((name) => <option key={name} value={name}>{name}</option>)}
                </select>
              </Field>
            )}
            {refMode === "upload" && (
              <Field size="full" label="上传基准图" hint="PNG / JPEG / WebP，≤ 5 MB">
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  disabled={submitting}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (!file) return;
                    const msg = validateUploadImage(file);
                    if (msg) { setError(msg); return; }
                    setError("");
                    setRefFile(file);
                  }}
                />
              </Field>
            )}
            {refUrl && (
              <div className="lab-source-preview">
                <Image src={refUrl} alt="基准图预览" styles={LAB_THUMB_STYLES} />
                <div className="stack tight">
                  <strong className="small">
                    {refMode === "character" ? selectedChar?.name : refMode === "quick" ? refQuick : refFile?.name}
                  </strong>
                  {refMode === "character" && <span className="muted small">共 {portraitCount} 张定妆照参与比对</span>}
                </div>
              </div>
            )}
          </div>
        </div>

        <label className="check-opt">
          <input type="checkbox" checked={withVision} disabled={submitting} onChange={(e) => setWithVision(e.target.checked)} />
          <span>同时运行看图模型质检（输出 1–5 画面匹配分、夸张表情提醒与瑕疵列表）</span>
        </label>

        {withVision && (
          <Field size="full" label="期望画面描述（可选）" hint="留空则做通用画面崩坏与人体瑕疵扫描；填写描述则核对元素是否一致。">
            <textarea rows={2} placeholder="可选：输入期望生成的画面描述" value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
        )}

        {error && <p role="alert" className="error-inline">{error}</p>}

        <div className="row wrap">
          <button className="btn primary" disabled={!canSubmit || submitting} onClick={() => void runCheck()}>
            {submitting ? "正在提交…" : "开始质检诊断"}
          </button>
          <span className="muted small">当前 config.toml 人脸通过阈值：<b>{faceThreshold.toFixed(2)}</b></span>
        </div>
      </section>

      {jobId ? <section className="card"><JobPanel id={jobId} height={180} /></section> : null}

      <section className="stack">
        <div className="card-head" style={{ marginBottom: 0 }}>
          <h2>诊断报告</h2>
          <span className="muted small">{items.qa_reports.length} 份 · output/_quick/qa/</span>
        </div>
        {items.qa_reports.length === 0 && (
          <div className="card"><p className="muted" style={{ margin: 0 }}>还没有诊断记录，选图后点「开始质检诊断」即可查看 SFace 相似度与 yaw 偏航角。</p></div>
        )}
        {items.qa_reports.map((report) => (
          <QaReportCard
            key={report.id}
            report={report}
            deleting={deletingKey === `qa:${report.id}`}
            onDelete={() => void onDelete("qa", report.id, `${report.candidate_label} 诊断报告`, "将删除此诊断报告及其快照图片，原始实验室图片保留。")}
          />
        ))}
      </section>
    </div>
  );
}

function QaThumb({ url, label }: { url: string; label: string }) {
  const [broken, setBroken] = useState(false);
  return (
    <div className="lab-qa-thumb">
      {broken ? (
        <div className="lab-qa-thumb-missing">原图已移除</div>
      ) : (
        <Image
          loading="lazy"
          src={`${API_BASE}${url}`}
          alt={label}
          styles={LAB_IMAGE_STYLES}
          onError={() => setBroken(true)}
        />
      )}
      <span className="small muted">{label}</span>
    </div>
  );
}

function QaReportCard({
  report,
  deleting,
  onDelete,
}: {
  report: LabQaReport;
  deleting: boolean;
  onDelete: () => void;
}) {
  return (
    <article className="card stack">
      <div className="card-head" style={{ marginBottom: 0 }}>
        <div className="row wrap">
          <strong>{report.candidate_label}</strong>
          {report.ref_label && <span className="muted small">vs {report.ref_label}</span>}
          <span className="badge">检出 {report.faces_found} 张脸</span>
          {report.best_similarity !== null && (
            <span className="badge">
              <FaceScore value={report.best_similarity} threshold={report.threshold} label="最高" />
            </span>
          )}
          {report.vision && (
            <span className={`badge ${report.vision.match_score >= 3 ? "ok" : "fail"}`}>
              看图 {report.vision.match_score} / 5
            </span>
          )}
        </div>
        <div className="row">
          <span className="muted small">{fmtTime(report.created)}</span>
          <button
            type="button"
            className="btn xs danger"
            aria-label={`删除报告 ${report.id}`}
            disabled={deleting}
            onClick={onDelete}
          >
            删除
          </button>
        </div>
      </div>

      <Image.PreviewGroup>
        <div className="lab-qa-thumbs">
          {report.candidate_url && <QaThumb url={report.candidate_url} label="待测画面" />}
          {report.ref_url && <QaThumb url={report.ref_url} label={report.ref_label || "基准图"} />}
        </div>
      </Image.PreviewGroup>

      {report.reference_error && <p className="muted small" style={{ margin: 0 }}>ℹ️ {report.reference_error}</p>}
      {report.vision_error && <p className="error-inline" style={{ margin: 0 }}>⚠️ {report.vision_error}</p>}

      {report.faces.length > 0 && (
        <table className="table compact">
          <thead>
            <tr>
              <th>人脸</th>
              <th>检测置信度</th>
              <th>脸高占比 (face_h)</th>
              <th>左右偏航 (yaw)</th>
              <th>SFace 相似度（阈值 {report.threshold.toFixed(2)}）</th>
              <th>最佳匹配参考</th>
            </tr>
          </thead>
          <tbody>
            {report.faces.map((f) => (
              <tr key={f.index}>
                <td>#{f.index}</td>
                <td>{f.det_score.toFixed(2)}</td>
                <td>{Math.round(f.face_h * 100)}%（{f.face_h.toFixed(3)}）</td>
                <td>{f.yaw.toFixed(3)} · {yawLabel(f.yaw)}</td>
                <td>{f.similarity !== null ? <FaceScore value={f.similarity} threshold={report.threshold} /> : <span className="muted">-</span>}</td>
                <td>{f.best_ref_label ?? <span className="muted">-</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {report.vision && (
        <div className="sub-panel stack tight">
          <div className="row wrap">
            <strong>看图模型评价</strong>
            <span className="badge">{report.vision.match_score} / 5</span>
            {report.vision.extreme_expression && <span className="badge warn">👀 表情夸张（人脸分参考价值降低）</span>}
          </div>
          {report.vision.summary && <p style={{ margin: 0 }}>{report.vision.summary}</p>}
          {report.vision.defects.length > 0 ? (
            <div className="row wrap">
              {report.vision.defects.map((d, i) => <span key={i} className="lab-defect-tag">{d}</span>)}
            </div>
          ) : (
            <span className="muted small">未发现明显画面瑕疵</span>
          )}
        </div>
      )}
    </article>
  );
}
