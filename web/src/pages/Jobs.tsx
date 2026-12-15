import { api, fmtTime, type Job } from "../api";
import { vlogApi } from "../vlog-api";
import { href, useAsync, useJobs, useToast } from "../hooks";
import { useEffect } from "react";
import { Empty, ErrorBox, JobBadge, Loading, jobElapsed } from "../components/ui";
import { JobPanel } from "./Project";

export function Jobs() {
  const { jobs } = useJobs();
  return (
    <div className="stack">
      <div className="page-head"><h1>任务</h1>
        <span className="muted small">网页上的每个操作都是一条 studio 命令，在后台排队执行；一次只跑一个。</span></div>
      {!jobs.length ? <Empty title="还没有任务">在「短剧」或「Vlog」页面发起生成，任务会出现在这里。</Empty> : (
        <section className="card jobs-list">
          <table className="table jobs-table">
            <thead><tr><th>状态</th><th>任务</th><th>提交时间</th><th>用时</th></tr></thead>
            <tbody>
              {jobs.map((j) => (
                <tr key={j.id} className="clickable" onClick={() => (window.location.hash = href("jobs", j.id).slice(1))}>
                  <td><JobBadge status={j.status} /></td>
                   <td><a className="job-list-title" href={href("jobs", j.id)} onClick={event => event.stopPropagation()}>{j.title}</a>{j.status === "running" && j.progress ? <span className="muted small"> · {j.progress[0]}/{j.progress[1]}</span> : null}
                     <code className="small muted job-list-command" title={j.command}>{j.command}</code></td>
                  <td className="muted small">{fmtTime(j.created)}</td>
                  <td className="muted small">{jobElapsed(j)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </div>
  );
}

function OpenJobProject({ job }: { job: Job }) {
  const explainerMatch = job.project?.match(/^explainer:[^:]+:([0-9a-f-]{36}):/i);
  const episode = job.project?.match(/^agent-run-([\da-f-]+)\.json$/i)?.[1];
  const { data: projects, error, reload } = useAsync(() => episode ? vlogApi.list() : Promise.resolve([]), [episode]);
  if (!job.project) return null;
  if (explainerMatch) return <a className="btn" href={href("explainer", explainerMatch[1])}>打开口播项目</a>;
  if (episode && error) return <button className="btn" onClick={reload}>重试定位项目</button>;
  if (episode && !projects) return <button className="btn" disabled>正在定位项目…</button>;
  const owner = episode && projects?.find(project => project.episodeIds.includes(episode));
  if (job.kind.startsWith('vlog-') && !owner) return <span className="muted small">未找到关联故事</span>;
  const target = owner && episode ? href("vlog", owner.id, "story", episode) : href("p", job.project);
  return <a className="btn" href={target}>打开项目</a>;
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
