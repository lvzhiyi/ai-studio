import { useEffect, useMemo, useRef, useState } from "react";
import { api, fmtTime, type Job, type JobStatus } from "../api";
import {
  JOB_MODULE_OPTIONS,
  filterJobs,
  jobModuleLabel,
  mergeJobs,
  type JobModuleKey,
  type JobStatusFilter,
} from "../job-filter";
import { vlogApi } from "../vlog-api";
import { href, useAsync, useJobs, useToast } from "../hooks";
import { Empty, ErrorBox, Field, JobBadge, Loading, jobElapsed } from "../components/ui";
import { JobPanel } from "./Project";

export function Jobs() {
  const { jobs: liveJobs } = useJobs();
  const history = useAsync(() => api.jobs(200), []);
  const [status, setStatus] = useState<JobStatusFilter>("");
  const [module, setModule] = useState<JobModuleKey>("");
  const [query, setQuery] = useState("");

  const prevLiveRef = useRef<Map<string, JobStatus> | null>(null);
  const historyDataRef = useRef<Job[] | null>(null);
  historyDataRef.current = history.data;
  const reloadHistory = history.reload;

  useEffect(() => {
    if (!liveJobs.length) {
      if (prevLiveRef.current?.size) {
        prevLiveRef.current = new Map();
        reloadHistory();
      }
      return;
    }
    const next = new Map(liveJobs.map((j) => [j.id, j.status]));
    const prev = prevLiveRef.current;
    prevLiveRef.current = next;
    if (!prev) {
      if (historyDataRef.current) {
        const histMap = new Map(historyDataRef.current.map((j) => [j.id, j.status]));
        if (liveJobs.some((j) => histMap.get(j.id) !== j.status)) reloadHistory();
      }
      return;
    }
    if (liveJobs.some((j) => prev.get(j.id) !== j.status)) {
      reloadHistory();
    }
  }, [liveJobs, reloadHistory]);

  const jobs = useMemo(
    () => mergeJobs(history.data ?? [], liveJobs),
    [history.data, liveJobs],
  );
  const filtered = useMemo(
    () => filterJobs(jobs, { status, module, query }),
    [jobs, status, module, query],
  );
  const hasFilter = Boolean(status || module || query.trim());
  const resetFilters = () => {
    setStatus("");
    setModule("");
    setQuery("");
  };

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>任务</h1>
          <div className="muted">记录短剧、Vlog、口播、动作复刻与资产等长耗时任务的状态、进度与日志；默认保留最近 14 天 / 200 条。</div>
        </div>
      </div>

      {history.error && !jobs.length ? (
        <ErrorBox error={history.error} onRetry={history.reload} />
      ) : history.loading && !history.data && !jobs.length ? (
        <Loading />
      ) : !jobs.length && !hasFilter ? (
        <Empty title="还没有任务">在「短剧」、「Vlog」、「口播工坊」、「动作复刻」或「实验室」等页面发起生成，任务会出现在这里。</Empty>
      ) : (
        <>
          {history.error && <ErrorBox error={history.error} onRetry={history.reload} />}
          <section className="card jobs-list stack">
            <div className="filter-bar">
              <Field size="sm" label="状态">
                <select value={status} onChange={(e) => setStatus(e.target.value as JobStatusFilter)}>
                  <option value="">全部状态</option>
                  <option value="active">进行中</option>
                  <option value="succeeded">已完成</option>
                  <option value="failed">失败</option>
                  <option value="cancelled">已取消</option>
                </select>
              </Field>
              <Field size="sm" label="模块">
                <select value={module} onChange={(e) => setModule(e.target.value as JobModuleKey)}>
                  <option value="">全部模块</option>
                  {JOB_MODULE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              </Field>
              <Field size="md" label="搜索">
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="按标题或命令筛选"
                />
              </Field>
              {hasFilter && (
                <button type="button" className="btn" onClick={resetFilters}>
                  重置筛选
                </button>
              )}
              <span className="muted small" style={{ marginLeft: "auto", lineHeight: "var(--ctrl-h)" }}>
                显示 {filtered.length} / 共 {jobs.length} 条
              </span>
            </div>

            {!filtered.length ? (
              <Empty title={jobs.length ? "没有符合筛选条件的任务" : "还没有任务"}>
                {jobs.length ? (
                  <>
                    <span>请调整状态、模块或搜索关键词。</span>
                    <button type="button" className="btn small" onClick={resetFilters}>重置筛选</button>
                  </>
                ) : (
                  "在「短剧」、「Vlog」、「口播工坊」、「动作复刻」或「实验室」等页面发起生成，任务会出现在这里。"
                )}
              </Empty>
            ) : (
              <table className="table jobs-table">
                <thead><tr><th>状态</th><th>任务</th><th>提交时间</th><th>用时</th></tr></thead>
                <tbody>
                  {filtered.map((j) => {
                    const queueLabel = j.queue === "local" ? "本地" : j.queue === "remote" ? "云端" : "";
                    return (
                      <tr key={j.id} className="clickable" onClick={() => (window.location.hash = href("jobs", j.id).slice(1))}>
                        <td><JobBadge status={j.status} /></td>
                        <td>
                          <a className="job-list-title" href={href("jobs", j.id)} onClick={event => event.stopPropagation()}>{j.title}</a>
                          {j.status === "running" && j.progress ? <span className="muted small"> · {j.progress[0]}/{j.progress[1]}</span> : null}
                          <span className="muted small"> · {jobModuleLabel(j)}{queueLabel ? ` · ${queueLabel}` : ""}</span>
                          <code className="small muted job-list-command" title={j.command}>{j.command}</code>
                        </td>
                        <td className="muted small">{fmtTime(j.created)}</td>
                        <td className="muted small">{jobElapsed(j)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </section>
        </>
      )}
    </div>
  );
}

function OpenJobProject({ job }: { job: Job }) {
  const project = job.project;
  const explainerMatch = project?.match(/^explainer:[^:]+:([^:]+)(?::|$)/i);
  const episode = project?.match(/^agent-run-([\da-f-]+)\.json$/i)?.[1];
  const { data: projects, error, reload } = useAsync(() => episode ? vlogApi.list() : Promise.resolve([]), [episode]);
  if (!project) return null;
  if (explainerMatch) return <a className="btn" href={href("explainer", explainerMatch[1])}>打开口播项目</a>;
  if (project.startsWith("dance:") || project.startsWith("dance-pool:")) {
    return <a className="btn" href={href("dance")}>打开动作复刻</a>;
  }
  if (project.startsWith("media:")) {
    return <a className="btn" href={href("publish")}>打开发布中心</a>;
  }
  if (episode && error) return <button className="btn" onClick={reload}>重试定位项目</button>;
  if (episode && !projects) return <button className="btn" disabled>正在定位项目…</button>;
  const owner = episode && projects?.find(p => p.episodeIds.includes(episode));
  if (job.kind.startsWith('vlog-') && !owner) return <span className="muted small">未找到关联故事</span>;
  if (owner && episode) return <a className="btn" href={href("vlog", owner.id, "story", episode)}>打开项目</a>;
  if (project.includes(":")) return null;
  return <a className="btn" href={href("p", project)}>打开项目</a>;
}

export function JobDetail({ id }: { id: string }) {
  const { data, error, reload } = useAsync(() => api.job(id), [id]);
  const toast = useToast();
  useEffect(() => {
    if (data?.status !== 'running' && data?.status !== 'queued') return;
    const timer = window.setTimeout(reload, 2500);
    return () => window.clearTimeout(timer);
  }, [data, reload]);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Loading />;
  // 拆分镜任务：成功后直接给出新分镜表的入口
  const commandArgs = data.argv[0] === "--llm-mode" ? data.argv.slice(2) : data.argv;
  const planned = data.kind === "plan" ? commandArgs[1]?.replace(/^screenplays\//, "").replace(/\.txt$/, ".json") : null;
  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <a href={href("jobs")} className="small muted">← 任务</a>
          <h1>{data.title}</h1>
          <div className="muted small">提交于 {fmtTime(data.created)} · 任务 {data.id}</div>
        </div>
        <div className="row">
          <OpenJobProject key={data.id} job={data} />
          {planned ? <a className="btn primary" href={href("p", planned, "edit")}>打开拆好的分镜表</a> : null}
        </div>
      </div>
      <section className="card stack tight"><h2>完整提示词</h2>
        {data.prompts?.length ? data.prompts.map((entry, i) => <details key={`${id}-${i}`} open={data.prompts?.length === 1}>
          <summary>{i + 1}. {entry.stage}{entry.model && <span className="small muted"> · {entry.model}</span>}</summary>
          <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{entry.text}</pre>
          <button type="button" className="btn small" onClick={async () => {
            try { await navigator.clipboard.writeText(entry.text); toast('已复制完整提示词', 'ok'); }
            catch { toast('复制失败，可直接选取原文复制', 'fail'); }
          }}>复制原文</button>
        </details>) : <span className="muted small">{['running', 'queued'].includes(data.status) ? '等待模型调用，提示词会自动出现。' : '这次任务没有可核对的提示词记录。'}</span>}
      </section>
      <section className="card"><JobPanel id={id} height={520} /></section>
    </div>
  );
}
