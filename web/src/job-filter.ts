import type { Job } from "./api";

export type JobModuleKey =
  | ""
  | "drama"
  | "vlog"
  | "explainer"
  | "dance"
  | "publish"
  | "assets"
  | "lab";

export type JobStatusFilter =
  | ""
  | "active"
  | "succeeded"
  | "failed"
  | "cancelled";

type JobModule = Exclude<JobModuleKey, "">;

const JOB_MODULE_LABELS: Record<JobModule, string> = {
  drama: "短剧",
  vlog: "Vlog",
  explainer: "口播工坊",
  dance: "动作复刻",
  publish: "发布中心",
  assets: "资产库",
  lab: "实验室",
};

export const JOB_MODULE_OPTIONS: ReadonlyArray<{ value: JobModule; label: string }> =
  (Object.keys(JOB_MODULE_LABELS) as JobModule[]).map((value) => ({
    value,
    label: JOB_MODULE_LABELS[value],
  }));

/** 根据任务 kind 与关联 project 标识归类到对应业务模块。 */
export function classifyJobModule(job: Pick<Job, "kind" | "project">): JobModule {
  const kind = job.kind ?? "";
  const project = job.project ?? "";
  if (kind.startsWith("explainer-") || project.startsWith("explainer:")) return "explainer";
  if (kind.startsWith("vlog-")) return "vlog";
  if (kind.startsWith("dance-") || project.startsWith("dance:") || project.startsWith("dance-pool:")) {
    return "dance";
  }
  if (kind === "media-transcode" || project.startsWith("media:")) return "publish";
  if (kind === "character" || kind === "scene-image" || kind === "voice-sample" || kind === "voice-design") {
    return "assets";
  }
  if (kind === "image" || kind === "video" || kind === "tts" || kind === "qa-check") {
    return "lab";
  }
  return "drama";
}

export function jobModuleLabel(job: Pick<Job, "kind" | "project">): string {
  return JOB_MODULE_LABELS[classifyJobModule(job)];
}

export interface JobFilter {
  status?: JobStatusFilter;
  module?: JobModuleKey;
  query?: string;
}

export function filterJobs<T extends Pick<Job, "kind" | "project" | "status" | "title" | "command">>(
  jobs: readonly T[],
  filter: JobFilter,
): T[] {
  const status = filter.status ?? "";
  const module = filter.module ?? "";
  const query = (filter.query ?? "").trim().toLowerCase();
  return jobs.filter((job) => {
    if (status === "active") {
      if (job.status !== "queued" && job.status !== "running") return false;
    } else if (status && job.status !== status) {
      return false;
    }
    if (module && classifyJobModule(job) !== module) return false;
    if (query) {
      const title = (job.title ?? "").toLowerCase();
      const command = (job.command ?? "").toLowerCase();
      if (!title.includes(query) && !command.includes(query)) return false;
    }
    return true;
  });
}

/** 将实时轮询（最近 50 条）合并进历史列表（最多 200 条），新任务前置并原地刷新状态，保持顺序且不重复。 */
export function mergeJobs<T extends { id: string }>(
  historyJobs: readonly T[],
  liveJobs: readonly T[],
): T[] {
  const seen = new Set<string>();
  const liveById = new Map<string, T>();
  for (const job of liveJobs) {
    if (!liveById.has(job.id)) liveById.set(job.id, job);
  }
  const historyIds = new Set(historyJobs.map((job) => job.id));
  const out: T[] = [];
  for (const job of liveJobs) {
    if (!historyIds.has(job.id) && !seen.has(job.id)) {
      seen.add(job.id);
      out.push(job);
    }
  }
  for (const job of historyJobs) {
    if (!seen.has(job.id)) {
      seen.add(job.id);
      out.push(liveById.get(job.id) ?? job);
    }
  }
  return out;
}
