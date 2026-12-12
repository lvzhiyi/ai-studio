import { useEffect, useRef, useState, type FormEvent } from "react";
import { agentApi, AgentRequestError, type AgentRun } from "../agent-api";
import { api, API_BASE, downloadUrl, type Project } from "../api";
import { ErrorBox, Field } from "../components/ui";
import { go, href, useJobs } from "../hooks";
import { StoryboardEditor } from "./StoryboardEditor";

const LAST_RUN = "studio-agent-last-run";
export const agentLastRunKey = (user?: string) => (user ? `${LAST_RUN}:${user}` : LAST_RUN);
const FAILURES: Record<string, string> = {
  upstream_error: "分镜模型请求失败，请检查模型服务后重试。",
  invalid_storyboard: "模型没有生成可用的分镜，重试或新建一轮修改故事。",
  engine_unavailable: "暂时无法连接执行引擎；已确认的提交会自动重新核对。",
  engine_rejected: "执行引擎未接受请求，请检查引擎和分镜后重试。",
  engine_job_missing: "引擎找不到这条任务记录，请检查引擎数据目录。",
};
const PREVIEW_STATUS = {
  submitting: "正在确认提交", queued: "已提交 · 排队中", running: "生成中",
  succeeded: "生成完成", failed: "生成失败", cancelled: "生成已取消",
};

export function Agent({ id, user }: { id?: string; user?: string }) {
  return <div className="stack">
    <header className="page-head">
      <div>
        <a href={href("drama")} className="small muted">← 短剧</a>
        <h1>{id ? "短剧生成任务" : "新建短剧"}</h1>
        <div className="muted">提交故事 → 审阅分镜 → 生成带配音的预览</div>
      </div>
    </header>
    {id ? <Run key={id} id={id} /> : <Create storageKey={agentLastRunKey(user)} />}
  </div>;
}

function useAction() {
  const current = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => () => current.current?.abort(), []);
  async function act(action: (signal: AbortSignal) => Promise<unknown>) {
    if (current.current) return;
    const controller = new AbortController();
    current.current = controller;
    setBusy(true);
    setError("");
    try { await action(controller.signal); }
    catch (e) {
      if (!controller.signal.aborted) setError(e instanceof AgentRequestError ? e.message : "未收到确认，请检查连接后再试。");
    } finally {
      current.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return { act, busy, error, setError };
}

function Create({ storageKey }: { storageKey: string }) {
  const [title, setTitle] = useState("");
  const [story, setStory] = useState("");
  const [last, setLast] = useState(() => localStorage.getItem(storageKey));
  const requestId = useRef<string | null>(null);
  const { act, busy, error } = useAction();

  function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (story.trim().length < 10) return;
    void act(async (signal) => {
      const id = requestId.current ??= crypto.randomUUID();
      localStorage.setItem(storageKey, id);
      setLast(id);
      await agentApi.create({ requestId: id, title: title.trim() || "未命名", story: story.trim() }, signal);
      if (!signal.aborted) go("agent", id);
    });
  }

  return <form className="card stack" onSubmit={start}>
    {last && <a href={href("agent", last)}>回到最近一次运行</a>}
    <Field size="md" label="项目标题"><input maxLength={40} value={title} onChange={(e) => { requestId.current = null; setTitle(e.target.value); }} disabled={busy} /></Field>
    <Field size="full" label="故事" hint={`${story.length}/3000 字；建议先试一个 3–5 镜头的小故事`}>
      <textarea required minLength={10} maxLength={3000} rows={8} value={story} onChange={(e) => { requestId.current = null; setStory(e.target.value); }} disabled={busy} />
    </Field>
    <div className="row"><button className="btn primary" disabled={busy || story.trim().length < 10}>生成分镜</button>
      {busy && <span role="status">正在提交…</span>}</div>
    {error && <ErrorBox error={error} />}
  </form>;
}

function Run({ id }: { id: string }) {
  const [run, setRun] = useState<AgentRun | null>(null);
  const [project, setProject] = useState<Project | null>(null);
  const [readError, setReadError] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);
  const { act, busy, error } = useAction();
  const { refresh } = useJobs();
  const preview = run?.preview;
  const refreshRun = () => setRefreshKey((n) => n + 1);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function track() {
      try {
        const next = await agentApi.get(id, controller.signal);
        if (controller.signal.aborted) return;
        setRun(next);
        setReadError("");
        if (next.preview?.status !== "succeeded") setProject(null);
        if (next.preview?.status === "succeeded") {
          const result = await api.project(next.file);
          if (controller.signal.aborted) return;
          setProject(result);
          if (!result.preview) setReadError("任务已结束，但未找到预览视频，请查看任务详情。");
        } else if (["created", "running"].includes(next.status) ||
          (next.preview && ["submitting", "queued", "running"].includes(next.preview.status))) {
          timer = setTimeout(() => void track(), 2000);
        }
      } catch (e) {
        if (controller.signal.aborted) return;
        if (e instanceof AgentRequestError && e.status === 404) setReadError("没有找到这次运行。");
        else {
          setReadError("暂时无法读取运行，正在重新连接…");
          timer = setTimeout(() => void track(), 4000);
        }
      }
    }
    void track();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [id, refreshKey]);

  function update(action: (signal: AbortSignal) => Promise<AgentRun>) {
    void act(async (signal) => {
      try {
        const next = await action(signal);
        if (!signal.aborted) setRun(next);
      } finally {
        if (!signal.aborted) { refreshRun(); refresh(); }
      }
    });
  }

  const draftStatus = run?.status === "failed" ? "拆分镜失败"
    : run?.status === "created" ? "等待拆分镜…"
    : run?.status === "running" ? `${run.tools.at(-1)?.summary ?? "正在拆分镜"}…`
    : run ? `已保存 ${run.shotCount} 个镜头。检查并保存修改后，再确认生成。` : "正在读取运行…";
  const runError = preview?.errorCode ?? run?.errorCode;
  const canRetryPreview = preview && ["failed", "cancelled"].includes(preview.status);
  return <>
    <section className="card stack tight">
      <div className="row wrap"><h2>{preview ? "预览任务" : "分镜任务"}</h2>
        {!busy && <a className="btn ghost small" href={href("agent")}>新建短剧</a>}
      </div>
      <div role="status">{preview ? (preview.status === "succeeded" && !project?.preview ? "任务已结束 · 检查预览" : PREVIEW_STATUS[preview.status]) : draftStatus}
        {preview?.status === "running" && preview.stage ? ` · ${preview.stage}` : ""}
        {preview?.status === "running" && preview.progress ? ` · ${preview.progress.join("/")}` : ""}
      </div>
      {preview?.jobId && <a href={href("jobs", preview.jobId)}>查看任务详情</a>}
      {run?.status === "succeeded" && <a href={href("p", run.file, "shots")}>打开短剧项目</a>}
      {runError && <ErrorBox error={FAILURES[runError] ?? "任务失败，请检查服务后重试。"} />}
      {(readError || error) && <ErrorBox error={readError || error} onRetry={refreshRun} />}
      {run?.status === "failed" && <button className="btn" disabled={busy} onClick={() => update((signal) => agentApi.retry(id, run.updatedAt, signal))}>重试拆分镜</button>}
      {canRetryPreview && <button className="btn" disabled={busy || !!readError} onClick={() => update((signal) => agentApi.preview(id, signal, preview.requestId))}>重试预览（复用已完成素材）</button>}
    </section>
    {project?.preview && <div className="phone">
      <video src={API_BASE + project.preview} controls playsInline preload="metadata">
        {project.subtitles && <track src={API_BASE + project.subtitles} kind="subtitles" srcLang="zh" label="中文" default />}
      </video>
      <a className="btn" href={downloadUrl(API_BASE + project.preview)} download>下载预览视频</a>
    </div>}
    {run?.status === "succeeded" && !preview && <StoryboardEditor file={run.file} onSaved={() => {}} reviewAction={
      <button className="btn primary" disabled={busy || !!readError}
        onClick={() => update((signal) => agentApi.preview(id, signal))}>{busy ? "正在提交…" : "确认分镜并生成预览"}</button>
    } />}
  </>;
}
