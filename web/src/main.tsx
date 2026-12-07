import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { WorkspaceTheme } from "./components/WorkspaceTheme";
import { Providers, href, useAsync, useJobs, useRoute } from "./hooks";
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
import { ChannelIncubator } from "./pages/ChannelIncubator";
import { DanceClone } from "./pages/DanceClone";
import { Models } from "./pages/Models";
import { MANAGED, SessionGate } from "./session";

const NAV: [string, string, string][] = [
  ["", "总览", "◎"],
  ["incubate", "热点起号", "✧"],
  ["dance", "动作复刻", "♫"],
  ["vlog", "Vlog", "▤"],
  ["drama", "短剧", "✦"],
  ["assets", "资产库", "♙"],
  ["models", "模型管理", "◈"],
  ["quick", "试一张图", "◐"],
  ["jobs", "任务", "≡"],
  ["history", "运行历史", "▥"],
  ["calibrate", "阈值校准", "⌖"],
];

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

const MANAGED_PAGES = new Set(["incubate", "dance", "drama", "agent", "projects", "p", "jobs", "assets", "vlog", "models"]);

function App({ user, logout }: { user?: string; logout?: () => void }) {
  const route = useRoute();
  const [page, ...rest] = route;
  const oldScriptLink = page === "scripts";
  const oldCharacterLink = page === "characters";
  const oldProjectsLink = page === "projects";
  useEffect(() => {
    if (oldScriptLink) window.location.replace(href("agent"));
    if (oldCharacterLink) window.location.replace(href("assets", "characters"));
    if (oldProjectsLink) window.location.replace(href("drama"));
  }, [oldScriptLink, oldCharacterLink, oldProjectsLink]);
  let body;
  const selected = oldScriptLink ? "agent" : oldCharacterLink ? "assets" : oldProjectsLink ? "drama" : MANAGED && !page ? "drama" : page ?? "";
  switch (selected) {
    case "": body = <Dashboard />; break;
    case "incubate": body = <ChannelIncubator />; break;
    case "dance": body = <DanceClone />; break;
    case "drama": body = <Projects user={user} />; break;
    case "agent": body = <Agent id={oldScriptLink ? undefined : rest[0]} user={user} />; break;
    case "vlog": body = !rest[0] ? <VlogList /> : rest[0] === "new" ? <VlogCreate /> : <VlogDetail key={rest.join('/')} id={rest[0]} episodeId={rest[1] === 'story' ? rest[2] : undefined} />; break;
    case "assets": body = <Assets tab={rest[0]} />; break;
    case "models": body = <Models />; break;
    case "p": body = <ProjectPage file={rest[0]} tab={rest[1] || "shots"} />; break;
    case "quick": body = <Quick />; break;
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
          {NAV.filter(([key]) => !MANAGED || MANAGED_PAGES.has(key)).map(([k, label, icon]) => (
            <a key={k} href={href(...(k ? [k] : []))} aria-current={active === k ? "page" : undefined} className={active === k ? "on" : ""}>
              <span className="icon" aria-hidden>{icon}</span>{label}
            </a>
          ))}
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
