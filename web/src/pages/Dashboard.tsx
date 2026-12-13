import { useCallback, useEffect, useState } from "react";
import { AGENT_BASE } from "../agent-api";
import { api, fmtSec, fmtTime, SUBJECT_LABELS } from "../api";
import { BATCH_STAGE_LABELS } from "../batch-api";
import { StackedBars } from "../components/StackedBars";
import { CheckBadge, Empty, ErrorBox, Field, JobBadge, Loading, jobElapsed } from "../components/ui";
import { costApi, fmtTokens, fmtUsd, type CostSummaryResponse } from "../cost-api";
import { href, useAsync, useOnProjectJobFinished, useToast } from "../hooks";
import { MANAGED } from "../session";
import {
  CHANNEL_ALERT_LABELS,
  CHANNEL_STATUS_LABELS,
  channelApi,
  PLATFORM_LABELS,
  TARGET_PLATFORMS,
  type ChannelAlertLevel,
  type ChannelMatrixResponse,
  type ChannelStatus,
  type MatrixChannelItem,
  type TargetPlatform,
} from "../vlog-api";

function fmtIsoShort(iso?: string): string {
  if (!iso) return "-";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "-";
  return new Date(ms).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
}

function countdownLabel(item: MatrixChannelItem): string {
  if (item.alertLevel === "paused") return "频道已暂停";
  if (item.daysUntilDue === null) return "暂无成片记录";
  if (item.daysUntilDue < 0) return `已超期 ${Math.abs(item.daysUntilDue)} 天`;
  if (item.daysUntilDue === 0) return "今天到期";
  return `剩余 ${item.daysUntilDue} 天`;
}

export function Dashboard() {
  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>总览</h1>
          <div className="muted">视频号矩阵运营状态、成片库存预警与快捷补拍{!MANAGED ? " · 本机引擎运行状况" : ""}</div>
        </div>
        <div className="row wrap">
          <a className="btn primary" href={href("batches")}>批量生产</a>
          <a className="btn" href={href("intelligence")}>情报中心</a>
          <a className="btn" href={href("vlog")}>打开 Vlog</a>
          <a className="btn" href={href("drama")}>打开短剧</a>
        </div>
      </div>

      <ChannelMatrixSection />
      <CostOverviewSection />
      {!MANAGED && <EngineOverviewSection />}
    </div>
  );
}

function ChannelMatrixSection() {
  const toast = useToast();
  const [platform, setPlatform] = useState<TargetPlatform | "">("");
  const [status, setStatus] = useState<ChannelStatus | "">("");
  const [alertLevel, setAlertLevel] = useState<ChannelAlertLevel | "">("");
  const [retryingTaskId, setRetryingTaskId] = useState<string | null>(null);

  const loadMatrix = useCallback(
    () => channelApi.matrix({ platform, status, alertLevel }),
    [platform, status, alertLevel],
  );
  const matrix = useAsync<ChannelMatrixResponse>(loadMatrix, [loadMatrix]);
  useOnProjectJobFinished(null, matrix.reload);

  const hasActiveAutopilot = Boolean(matrix.data?.channels.some((c) => Boolean(c.activeAutopilot)));
  useEffect(() => {
    if (!hasActiveAutopilot) return;
    const timer = window.setTimeout(() => {
      void loadMatrix().then(matrix.setData).catch(() => {});
    }, 4000);
    return () => window.clearTimeout(timer);
  }, [hasActiveAutopilot, loadMatrix, matrix.setData]);

  async function handleRetryTask(taskId: string) {
    setRetryingTaskId(taskId);
    try {
      await channelApi.retryAutopilot(taskId);
      toast("已重新提交失败片段/任务，后台继续生成中", "ok");
      matrix.reload();
    } catch (err) {
      toast((err as Error).message, "fail");
    } finally {
      setRetryingTaskId(null);
    }
  }

  const s = matrix.data?.summary;
  const hasFilter = Boolean(platform || status || alertLevel);

  return (
    <section className="card stack">
      <div className="row wrap" style={{ justifyContent: "space-between", alignItems: "center" }}>
        <div>
          <h2 style={{ margin: 0 }}>频道矩阵大盘</h2>
          <span className="muted small">
            按断更风险优先排序（超期 → 临期 → 待补库存 → 正常 → 暂停）
            {matrix.data ? ` · 更新于 ${fmtIsoShort(matrix.data.generatedAt)}` : ""}
          </span>
        </div>
        <div className="row wrap">
          <a className="btn small" href={href("vlog", "new")}>＋ 新建角色 Vlog</a>
          <button type="button" className="btn small" onClick={matrix.reload}>刷新大盘</button>
        </div>
      </div>

      {matrix.error ? (
        <ErrorBox error={matrix.error} onRetry={matrix.reload} />
      ) : !matrix.data || !s ? (
        <Loading text="读取矩阵频道数据…" />
      ) : (
        <>
          <div className="matrix-summary-grid">
            <div className="matrix-kpi">
              <span className="muted small">活跃 / 总频道</span>
              <strong>{s.activeChannels} / {s.totalChannels}</strong>
              <span className="muted small">孵化中 {s.incubatingChannels} · 暂停 {s.pausedChannels}</span>
            </div>
            <div className={`matrix-kpi ${s.overdueChannels > 0 ? "alert" : s.dueSoonChannels > 0 ? "warn" : ""}`}>
              <span className="muted small">断更 / 临期预警</span>
              <strong>{s.overdueChannels + s.dueSoonChannels}</strong>
              <span className="muted small">已超期 {s.overdueChannels} · 即将到期 {s.dueSoonChannels}</span>
            </div>
            <div className={`matrix-kpi ${s.lowStockChannels > 0 ? "warn" : ""}`}>
              <span className="muted small">待补库存 / 健康</span>
              <strong>{s.lowStockChannels} / {s.healthyChannels}</strong>
              <span className="muted small">尚无成片 {s.lowStockChannels} · 节奏正常 {s.healthyChannels}</span>
            </div>
            <div className="matrix-kpi">
              <span className="muted small">累计成片 / 在跑任务</span>
              <strong>{s.totalCompletedFilms} / {s.totalInProgressTasks}</strong>
              <span className="muted small">全部频道累计已输出成片与排队生成</span>
            </div>
          </div>

          <div className="matrix-pills" role="group" aria-label="平台分布快捷筛选">
            <button
              type="button"
              className={`btn small ${platform === "" ? "primary" : ""}`}
              onClick={() => setPlatform("")}
            >
              全部平台 ({s.totalChannels})
            </button>
            {TARGET_PLATFORMS.map((p) => {
              const count = s.platformDistribution[p] ?? 0;
              return (
                <button
                  key={p}
                  type="button"
                  className={`btn small ${platform === p ? "primary" : ""}`}
                  onClick={() => setPlatform((cur) => (cur === p ? "" : p))}
                >
                  {PLATFORM_LABELS[p]} {count}
                </button>
              );
            })}
          </div>

          <div className="filter-bar">
            <Field size="sm" label="分发平台">
              <select value={platform} onChange={(e) => setPlatform(e.target.value as TargetPlatform | "")}>
                <option value="">全部平台</option>
                {TARGET_PLATFORMS.map((p) => (
                  <option key={p} value={p}>{PLATFORM_LABELS[p]}</option>
                ))}
              </select>
            </Field>
            <Field size="sm" label="频道状态">
              <select value={status} onChange={(e) => setStatus(e.target.value as ChannelStatus | "")}>
                <option value="">全部状态</option>
                {(Object.keys(CHANNEL_STATUS_LABELS) as ChannelStatus[]).map((st) => (
                  <option key={st} value={st}>{CHANNEL_STATUS_LABELS[st]}</option>
                ))}
              </select>
            </Field>
            <Field size="sm" label="预警等级">
              <select value={alertLevel} onChange={(e) => setAlertLevel(e.target.value as ChannelAlertLevel | "")}>
                <option value="">全部级别</option>
                {(Object.keys(CHANNEL_ALERT_LABELS) as ChannelAlertLevel[]).map((lvl) => (
                  <option key={lvl} value={lvl}>{CHANNEL_ALERT_LABELS[lvl].text}</option>
                ))}
              </select>
            </Field>
            {hasFilter && (
              <button
                type="button"
                className="btn"
                onClick={() => { setPlatform(""); setStatus(""); setAlertLevel(""); }}
              >
                重置筛选
              </button>
            )}
          </div>

          {!matrix.data.channels.length ? (
            <Empty title={hasFilter ? "没有符合筛选条件的频道" : "还没有频道"}>
              {hasFilter
                ? "请调整平台、状态或预警条件。"
                : <>点击 <a href={href("vlog", "new")}>新建角色 Vlog</a>。</>}
            </Empty>
          ) : (
            <div className="matrix-grid">
              {matrix.data.channels.map((item) => {
                const alertMeta = CHANNEL_ALERT_LABELS[item.alertLevel];
                const chStatus = item.channel?.status;
                const platforms = item.channel?.platforms ?? [];
                const failedTaskId = item.quickProduceContext.latestFailedAutopilotTaskId;
                const failedEpId = item.quickProduceContext.latestFailedEpisodeId;

                return (
                  <article key={item.projectId} className={`matrix-card alert-${item.alertLevel}`}>
                    <div className="row wrap" style={{ justifyContent: "space-between", alignItems: "flex-start" }}>
                      <div className="stack" style={{ gap: 2, minWidth: 0 }}>
                        <a href={href("vlog", item.projectId)} style={{ fontWeight: 600, fontSize: 15 }}>
                          {item.title}
                        </a>
                        <div className="muted small">
                          {item.characterName}
                          {item.characterSubjectType ? ` · ${SUBJECT_LABELS[item.characterSubjectType]}` : ""}
                          {item.channel?.niche ? ` · ${item.channel.niche}` : ""}
                        </div>
                      </div>
                      <div className="row wrap" style={{ gap: 6 }}>
                        <span className={`badge ${alertMeta.cls}`}>{alertMeta.text}</span>
                        {chStatus && <span className="badge">{CHANNEL_STATUS_LABELS[chStatus]}</span>}
                      </div>
                    </div>

                    <div className="small">
                      <span>{item.alertReason}</span>
                      <span className="muted"> · 每 {item.cadenceDays} 天 · {countdownLabel(item)}</span>
                    </div>

                    {platforms.length > 0 && (
                      <div className="row wrap" style={{ gap: 6 }}>
                        {platforms.map((p) => (
                          <span key={p} className="step">{PLATFORM_LABELS[p] ?? p}</span>
                        ))}
                        <span className="muted small">{item.channel?.language === "en" ? "EN" : "中文"}</span>
                      </div>
                    )}

                    <div className="matrix-card-stats muted small">
                      <span>成片 {item.stats.completedEpisodes}</span>
                      <span>在跑 {item.stats.inProgressEpisodes}</span>
                      <span>草稿 {item.stats.draftEpisodes}</span>
                      <span>失败 {item.stats.failedEpisodes}</span>
                      <span>总故事 {item.stats.totalEpisodes}</span>
                    </div>

                    {item.activeAutopilot && (
                      <div className="row wrap small">
                        <span className="badge job-running">
                          自动出片中 · {BATCH_STAGE_LABELS[item.activeAutopilot.phase] ?? item.activeAutopilot.phase}
                          {item.activeAutopilot.progress.totalShots > 0
                            ? ` (${item.activeAutopilot.progress.doneShots}/${item.activeAutopilot.progress.totalShots})`
                            : ""}
                        </span>
                      </div>
                    )}

                    {item.latestFilm && (
                      <div className="matrix-film-row">
                        {item.latestFilm.coverDownloadPath && (
                          <img
                            className="matrix-film-thumb"
                            src={`${AGENT_BASE}${item.latestFilm.coverDownloadPath}`}
                            alt={item.latestFilm.topic}
                            onError={(e) => { e.currentTarget.hidden = true; }}
                          />
                        )}
                        <div className="stack" style={{ gap: 2, minWidth: 0, flex: 1 }}>
                          <a
                            href={href("vlog", item.projectId, "story", item.latestFilm.episodeId)}
                            className="small"
                            style={{ fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                            title={item.latestFilm.topic}
                          >
                            最近成片：{item.latestFilm.topic || "未命名"}
                          </a>
                          <span className="muted small">完成于 {fmtIsoShort(item.latestFilm.completedAt)}</span>
                          <div className="row wrap" style={{ gap: 8 }}>
                            <a className="small" href={`${AGENT_BASE}${item.latestFilm.downloadPath}`} download>
                              下载成片
                            </a>
                            {item.latestFilm.coverDownloadPath && (
                              <a className="small" href={`${AGENT_BASE}${item.latestFilm.coverDownloadPath}`} download>
                                下载封面
                              </a>
                            )}
                          </div>
                        </div>
                      </div>
                    )}

                    <div className="actions">
                      <a className="btn small" href={href("vlog", item.projectId)}>进入频道</a>
                      <a className="btn small primary" href={href("batches", "new", "vlog_topics", item.projectId)}>
                        批量补拍
                      </a>
                      {failedEpId && (
                        <a className="btn small" href={href("vlog", item.projectId, "story", failedEpId)}>
                          查看失败故事
                        </a>
                      )}
                      {failedTaskId && (
                        <button
                          type="button"
                          className="btn small"
                          disabled={retryingTaskId === failedTaskId}
                          onClick={() => void handleRetryTask(failedTaskId)}
                        >
                          {retryingTaskId === failedTaskId ? "重跑中…" : "重跑失败任务"}
                        </button>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </>
      )}
    </section>
  );
}

function CostOverviewSection() {
  const cost = useAsync<CostSummaryResponse>(() => costApi.summary(7), []);
  useOnProjectJobFinished(null, cost.reload);

  const data = cost.data;
  const bs = data?.budgetStatus;
  const pct = bs?.dailyUsageRatio !== null && bs?.dailyUsageRatio !== undefined
    ? Math.min(100, Math.round(bs.dailyUsageRatio * 100))
    : null;

  return (
    <section className="card stack">
      <div className="row wrap" style={{ justifyContent: "space-between", alignItems: "center" }}>
        <div>
          <h2 style={{ margin: 0 }}>用量与成本看板</h2>
          <span className="muted small">
            统计今日 / 本月远端模型费用、单片平均成本与预算熔断状态
            {data ? ` · ${data.currentMonth}` : ""}
          </span>
        </div>
        <div className="row wrap">
          <a className="btn small" href={href("models", "budget")}>预算与单价设置</a>
          <button type="button" className="btn small" onClick={cost.reload}>刷新成本</button>
        </div>
      </div>

      {cost.error ? (
        <ErrorBox error={cost.error} onRetry={cost.reload} />
      ) : !data ? (
        <Loading text="读取成本台账…" />
      ) : (
        <>
          {bs?.dailyExceeded && (
            <div className="error-box">
              <span>⚠ 今日累计费用 {fmtUsd(bs.dailyUsedUsd)} 已超日预算上限 {fmtUsd(bs.dailyLimitUsd)}，新任务已熔断。</span>
              <a className="btn small" href={href("models", "budget")}>去调整预算</a>
            </div>
          )}
          {!bs?.dailyExceeded && bs?.dailyWarning && (
            <div className="card" style={{ borderColor: "#6b5520", background: "#262218", padding: "10px 14px" }}>
              <span className="small">⚠ 今日费用已达日预算的 {Math.round((bs.dailyUsageRatio ?? 0) * 100)}%（{fmtUsd(bs.dailyUsedUsd)} / {fmtUsd(bs.dailyLimitUsd)}）。</span>
            </div>
          )}

          <div className="matrix-summary-grid">
            <div className={`matrix-kpi ${bs?.dailyExceeded ? "alert" : bs?.dailyWarning ? "warn" : ""}`}>
              <span className="muted small">今日用量与费用</span>
              <strong>{fmtUsd(data.today.costUsd)}</strong>
              <span className="muted small">
                {data.today.calls} 次调用
                {bs?.dailyLimitUsd !== null && bs?.dailyLimitUsd !== undefined ? ` · 上限 ${fmtUsd(bs.dailyLimitUsd)}` : " · 未设日上限"}
              </span>
            </div>
            <div className="matrix-kpi">
              <span className="muted small">本月累计费用</span>
              <strong>{fmtUsd(data.month.costUsd)}</strong>
              <span className="muted small">
                {data.month.calls} 次 · {fmtTokens(data.month.totalTokens)} tokens
              </span>
            </div>
            <div className="matrix-kpi">
              <span className="muted small">单片平均成本</span>
              <strong>{fmtUsd(data.avgCostPerFilmUsd)}</strong>
              <span className="muted small">
                已出成片 {data.completedFilms.total} 部（Vlog {data.completedFilms.vlog} · 动作 {data.completedFilms.dance}）
              </span>
            </div>
            <div className="matrix-kpi">
              <span className="muted small">预算熔断阈值</span>
              <strong>{data.budget.dailyLimitUsd ? `${fmtUsd(data.budget.dailyLimitUsd)} / 日` : "未限制"}</strong>
              <span className="muted small">
                单批 {data.budget.perBatchLimitUsd ? fmtUsd(data.budget.perBatchLimitUsd) : "不限"} · 单任务 {data.budget.perTaskLimitUsd ? fmtUsd(data.budget.perTaskLimitUsd) : "不限"}
              </span>
            </div>
          </div>

          {pct !== null && (
            <div className="stack tight">
              <div className="row" style={{ justifyContent: "space-between" }}>
                <span className="muted small">今日预算占用：{pct}%</span>
                <span className="muted small">剩余 {fmtUsd(bs?.dailyRemainingUsd)}</span>
              </div>
              <div className="progress">
                <div className="progress-fill" style={{ width: `${pct}%` }} />
              </div>
            </div>
          )}

          {(data.byProject.length > 0 || data.byDay.length > 0) && (
            <div className="grid2">
              {data.byProject.length > 0 && (
                <div className="stack tight">
                  <strong className="small">按项目分摊成本（本月）</strong>
                  <div style={{ overflowX: "auto" }}>
                    <table className="table compact">
                      <thead><tr><th>项目</th><th>成片</th><th>调用</th><th>总费用</th><th>单片均价</th></tr></thead>
                      <tbody>
                        {data.byProject.slice(0, 8).map((p) => (
                          <tr key={p.projectId}>
                            <td>{p.projectTitle || p.projectId}</td>
                            <td>{p.completedFilms}</td>
                            <td>{p.calls}</td>
                            <td>{fmtUsd(p.costUsd)}</td>
                            <td className="muted">{fmtUsd(p.avgCostPerFilmUsd)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
              {data.byDay.length > 0 && (
                <div className="stack tight">
                  <strong className="small">近 7 日费用趋势</strong>
                  <div style={{ overflowX: "auto" }}>
                    <table className="table compact">
                      <thead><tr><th>日期</th><th>调用</th><th>图片 / 视频</th><th>预估费用</th></tr></thead>
                      <tbody>
                        {data.byDay.slice().reverse().map((d) => (
                          <tr key={d.date}>
                            <td>{d.date}</td>
                            <td>{d.calls}</td>
                            <td className="muted small">{d.imageCount} 张 / {d.videoSec.toFixed(0)}s</td>
                            <td>{fmtUsd(d.costUsd)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}

function EngineOverviewSection() {
  const { data, error, reload } = useAsync(() => api.overview(), []);
  const [checking, setChecking] = useState(false);
  useOnProjectJobFinished(null, reload);

  if (error) return <ErrorBox error={error} onRetry={reload} />;
  if (!data) return <Loading text="检查环境中（ComfyUI、LM Studio……）" />;

  const recheck = async () => {
    setChecking(true);
    try { await api.checks(); reload(); } finally { setChecking(false); }
  };
  const fails = data.checks.filter((c) => c.status === "fail").length;
  const bars = data.history.slice().reverse().map((r) => ({
    id: r.time + r.command, label: r.time.slice(5, 16), sub: `${r.project} · ${r.command.replace(/^studio /, "")}`,
    status: r.status,
    values: { images: +r.images_sec || 0, audio: +r.audio_sec || 0, i2v: +r.i2v_sec || 0, subtitle: +r.subtitle_sec || 0, video: +r.video_sec || 0 },
  }));

  return (
    <>
      <section className="card">
        <div className="card-head">
          <h2>本机环境 {fails ? <span className="badge fail">{fails} 项有问题</span> : <span className="badge ok">✓ 必需组件都正常</span>}</h2>
          <button className="btn small" onClick={recheck} disabled={checking}>{checking ? "检测中…" : "重新检测"}</button>
        </div>
        <div className="checks">
          {data.checks.map((c) => (
            <div key={c.name} className={`check ${c.status}`}>
              <div className="check-name">{c.name}<CheckBadge status={c.status} /></div>
              <div className="check-detail">{c.detail}</div>
            </div>
          ))}
        </div>
      </section>

      <div className="grid2">
        <section className="card">
          <div className="card-head"><h2>最近的任务</h2><a href={href("jobs")} className="small">全部 →</a></div>
          {data.recent_jobs.length ? (
            <ul className="list">
              {data.recent_jobs.map((j) => (
                <li key={j.id}><a href={href("jobs", j.id)} className="list-row">
                  <JobBadge status={j.status} /><span className="grow">{j.title}</span>
                  <span className="muted small">{fmtTime(j.created)} · {jobElapsed(j)}</span>
                </a></li>
              ))}
            </ul>
          ) : <div className="muted">还没有从网页提交过任务</div>}
        </section>
        <section className="card">
          <div className="card-head"><h2>最近 10 次运行耗时</h2><a href={href("history")} className="small">运行历史 →</a></div>
          <StackedBars bars={bars} height={200} />
          {data.history[0] ? <div className="muted small">最近一次：{data.history[0].project} · {fmtSec(data.history[0].total_sec)}</div> : null}
        </section>
      </div>
    </>
  );
}
