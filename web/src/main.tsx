import {Intelligence} from './pages/Intelligence';
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { WorkspaceTheme } from "./components/WorkspaceTheme";
import { Providers, href, useAsync, useJobs, useRoute } from "./hooks";
import { publishApi } from "./publish-api";
import { vlogApi } from "./vlog-api";
import { Progress, jobElapsed } from "./components/ui";
import { Dashboard } from "./pages/Dashboard";
import { Projects } from "./pages/Projects";
import { ProjectPage } from "./pages/Project";
import { JobDetail, Jobs } from "./pages/Jobs";
import { Calibrate } from "./pages/Calibrate";
import { History } from "./pages/History";
import { Quick } from "./pages/Quick";
import { Agent } from "./pages/Agent";
import { Assets } from "./pages/Assets";
import { VlogCreate, VlogDetail, VlogList } from "./pages/Vlog";
import { Batches } from "./pages/Batches";
import { PublishCenter } from "./pages/Publish";
import { DanceClone } from "./pages/DanceClone";
import { Explainer } from "./pages/Explainer";
import { Models } from "./pages/Models";
import { MANAGED, SessionGate } from "./session";

type NavKey =
  | "" | "intelligence" | "explainer" | "batches" | "publish" | "dance"
  | "vlog" | "drama" | "assets" | "models" | "lab" | "jobs" | "history" | "calibrate";

const NAV_GROUPS: Array<{ title: string; items: Array<[NavKey, string]> }> = [
  {
    title: "工作台",
    items: [
      ["", "总览"],
      ["intelligence", "情报中心"],
    ],
  },
  {
    title: "内容生产",
    items: [
      ["explainer", "口播工坊"],
      ["vlog", "Vlog"],
      ["drama", "短剧"],
      ["dance", "动作复刻"],
      ["batches", "批量生产"],
      ["publish", "发布中心"],
    ],
  },
  {
    title: "资产与模型",
    items: [
      ["assets", "资产库"],
      ["models", "模型管理"],
    ],
  },
  {
    title: "系统与调试",
    items: [
      ["jobs", "任务"],
      ["lab", "实验室"],
      ["history", "运行历史"],
      ["calibrate", "阈值校准"],
    ],
  },
];

function NavIcon({ name }: { name: NavKey }) {
  const svgProps = {
    width: 16,
    height: 16,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.65,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
  };
  switch (name) {
    case "":
      return <svg {...svgProps}><rect x="3" y="3" width="7" height="9" rx="1.5" /><rect x="14" y="3" width="7" height="5" rx="1.5" /><rect x="14" y="12" width="7" height="9" rx="1.5" /><rect x="3" y="16" width="7" height="5" rx="1.5" /></svg>;
    case "intelligence":
      return <svg {...svgProps}><circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="4" /><path d="M12 3v3M21 12h-3" /></svg>;
    case "explainer":
      return <svg {...svgProps}><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3M8 21h8" /></svg>;
    case "vlog":
      return <svg {...svgProps}><rect x="3" y="6" width="14" height="12" rx="2" /><path d="m17 10 4-2.5v9L17 14" /></svg>;
    case "drama":
      return <svg {...svgProps}><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 9h18M8 4l2 5M14 4l2 5" /></svg>;
    case "dance":
      return <svg {...svgProps}><circle cx="12" cy="5" r="2" /><path d="M9 11l3-2 4 2M12 9v6l-3 5M12 15l3 5" /></svg>;
    case "batches":
      return <svg {...svgProps}><path d="M12 3 3 8l9 5 9-5-9-5Z" /><path d="m3 12 9 5 9-5M3 16l9 5 9-5" /></svg>;
    case "publish":
      return <svg {...svgProps}><path d="M21 3 10 14M21 3l-7 18-4-7-7-4 18-7Z" /></svg>;
    case "assets":
      return <svg {...svgProps}><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" /></svg>;
    case "models":
      return <svg {...svgProps}><rect x="7" y="7" width="10" height="10" rx="1.5" /><path d="M9 3v4M15 3v4M9 17v4M15 17v4M3 9h4M3 15h4M17 9h4M17 15h4" /></svg>;
    case "lab":
      return <svg {...svgProps}><path d="M10 2v6.3L4.8 18.2A2 2 0 0 0 6.6 21h10.8a2 2 0 0 0 1.8-2.8L14 8.3V2" /><path d="M8.5 2h7M7 15h10" /></svg>;
    case "jobs":
      return <svg {...svgProps}><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" /></svg>;
    case "history":
      return <svg {...svgProps}><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>;
    case "calibrate":
      return <svg {...svgProps}><circle cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="2" /><path d="M12 2v3M12 19v3M2 12h3M19 12h3" /></svg>;
  }
}

function JobBar() {
  const { jobs } = useJobs();
  const running = jobs.find((j) => j.status === "running");
  const queued = jobs.filter((j) => j.status === "queued").length;
  const episode = running?.project?.match(/^agent-run-([\da-f-]+)\.json$/i)?.[1];
  const { data: projects } = useAsync(() => episode ? vlogApi.list() : Promise.resolve([]), [episode]);
  const owner = episode && projects?.find(project => project.episodeIds.includes(episode));
  if (!running && !queued) return <div className="jobbar idle">空闲 · 没有正在运行的任务</div>;
  return (
    <div className="jobbar">
      {running ? (
        <>
          <a className="jobbar-link" href={owner && episode ? href("vlog", owner.id, "story", episode) : href("jobs", running.id)} title={owner ? "查看故事" : "查看任务"}>
            <span className="pulse" /><b>{running.title}</b>
          </a>
          <a className="jobbar-link jobbar-task" href={href("jobs", running.id)} aria-label="查看任务详情" title="查看任务详情">
          <span className="muted">{running.stage ? `· ${running.stage}` : ""}{running.progress ? ` · ${running.progress[0]}/${running.progress[1]}` : ""} · {jobElapsed(running)}</span>
          <div className="jobbar-progress"><Progress job={running} /></div>
          {queued ? <span className="muted">排队 {queued} 个</span> : null}
          </a>
        </>
      ) : null}
      {!running && queued ? <a className="jobbar-link jobbar-task" href={href("jobs")}>排队 {queued} 个</a> : null}
    </div>
  );
}

const MANAGED_PAGES = new Set(["", "intelligence", "explainer", "batches", "publish", "dance", "drama", "agent", "projects", "p", "jobs", "assets", "vlog", "models"]);

function App({ user, logout }: { user?: string; logout?: () => void }) {
  const route = useRoute();
  const [publishBadge, setPublishBadge] = useState(0);
  useEffect(() => {
    let alive = true;
    const readBadge = () => {
      void publishApi.reminderSummary()
        .then((sum) => { if (alive) setPublishBadge(sum.badgeCount ?? 0); })
        .catch(() => {});
    };
    readBadge();
    const timer = window.setInterval(readBadge, 30_000);
    window.addEventListener("studio-publish-updated", readBadge);
    return () => {
      alive = false;
      window.clearInterval(timer);
      window.removeEventListener("studio-publish-updated", readBadge);
    };
  }, []);
  const [page, ...rest] = route;
  const oldIncubatorLink = page === "incubate";
  const oldScriptLink = page === "scripts";
  const oldCharacterLink = page === "characters";
  const oldProjectsLink = page === "projects";
  const oldQuickLink = page === "quick";
  useEffect(() => {
    if (oldIncubatorLink) window.location.replace(href("intelligence"));
    if (oldScriptLink) window.location.replace(href("agent"));
    if (oldCharacterLink) window.location.replace(href("assets", "characters"));
    if (oldProjectsLink) window.location.replace(href("drama"));
    if (oldQuickLink) window.location.replace(href("lab", ...rest));
  }, [oldIncubatorLink, oldScriptLink, oldCharacterLink, oldProjectsLink, oldQuickLink]);
  let body;
  const selected = oldIncubatorLink ? "intelligence" : oldScriptLink ? "agent" : oldCharacterLink ? "assets" : oldProjectsLink ? "drama" : oldQuickLink ? "lab" : page ?? "";
  switch (selected) {
    case "": body = <Dashboard />; break;
    case "intelligence": body = <Intelligence />; break;
    case "explainer": body = <Explainer route={rest} />; break;
    case "batches": body = <Batches route={rest} />; break;
    case "publish": body = <PublishCenter route={rest} />; break;
    case "dance": body = <DanceClone />; break;
    case "drama": body = <Projects user={user} />; break;
    case "agent": body = <Agent id={oldScriptLink ? undefined : rest[0]} user={user} />; break;
    case "vlog": body = !rest[0] ? <VlogList /> : rest[0] === "new" ? <VlogCreate idea={rest[1]==="idea"?rest[2]:undefined} draftId={rest[1]==="draft"?rest[2]:undefined} /> : <VlogDetail idea={rest[1]==="idea"?rest[2]:undefined} draftId={rest[1]==="draft"?rest[2]:undefined} key={rest.join('/')} id={rest[0]} episodeId={rest[1] === 'story' ? rest[2] : undefined} />; break;
    case "assets": body = <Assets tab={rest[0]} />; break;
    case "models": body = <Models section={rest[0]} defaultKind={rest[1]} />; break;
    case "p": body = <ProjectPage file={rest[0]} tab={rest[1] || "shots"} />; break;
    case "lab": body = <Quick tab={rest[0]} />; break;
    case "jobs": body = rest[0] ? <JobDetail id={rest[0]} /> : <Jobs />; break;
    case "history": body = <History />; break;
    case "calibrate": body = <Calibrate />; break;
    default: body = <div className="pad">页面不存在</div>;
  }
  if (MANAGED && !MANAGED_PAGES.has(selected)) body = <div className="pad">此工具仅在本机引擎控制台提供。</div>;
  const active = selected === "p" || selected === "agent" ? "drama" : selected;
  return (
    <div className="shell">
      <aside className="side">
        <div className="brand">ai-studio<span>本地 AI 视频工作台</span></div>
        <nav>
          {NAV_GROUPS.map((group) => {
            const visibleItems = group.items.filter(([key]) => !MANAGED || MANAGED_PAGES.has(key));
            if (!visibleItems.length) return null;
            return (
              <div key={group.title} className="nav-group">
                <div className="nav-group-title">{group.title}</div>
                {visibleItems.map(([k, label]) => (
                  <a key={k} href={href(...(k ? [k] : []))} aria-current={active === k ? "page" : undefined} className={active === k ? "on" : ""}>
                    <span className="icon" aria-hidden><NavIcon name={k} /></span>
                    <span className="grow">{label}</span>
                    {k === "publish" && publishBadge > 0 && <span className="nav-badge" title="待处理发布提醒与断更账号">{publishBadge}</span>}
                  </a>
                ))}
              </div>
            );
          })}
        </nav>
        <div className="side-foot muted small">{user ? <>{user} <button className="btn small" onClick={logout}>退出登录</button></> : "uv run studio web"}</div>
      </aside>
      <main className="main">
        <JobBar />
        <div className="content">{body}</div>
      </main>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<WorkspaceTheme>{MANAGED
  ? <SessionGate>{(user, logout) => <Providers key={user}><App user={user} logout={logout} /></Providers>}</SessionGate>
  : <Providers><App /></Providers>}</WorkspaceTheme>);
