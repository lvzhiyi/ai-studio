import { MANAGED, sessionResponse } from "./session";

export const AGENT_BASE = MANAGED ? "" : (import.meta.env.VITE_AGENT_API_BASE ?? (import.meta.env.DEV ? "" : "http://127.0.0.1:3000")).replace(/\/$/, "");
const base = AGENT_BASE;

export interface AgentRun {
  id: string;
  updatedAt: string;
  status: "created" | "running" | "succeeded" | "failed";
  file: string;
  shotCount: number | null;
  tools: { summary: string }[];
  errorCode: string | null;
  preview: {
    requestId: string;
    status: "submitting" | "queued" | "running" | "succeeded" | "failed" | "cancelled";
    jobId: string | null;
    stage: string | null;
    progress: [number, number] | null;
    errorCode: string | null;
  } | null;
}

export class AgentRequestError extends Error {
  constructor(readonly status: number) { super(`Agent 请求未完成（HTTP ${status}）`); }
}

async function request(path: string, signal: AbortSignal, body?: object): Promise<AgentRun> {
  const response = await fetch(`${base}/runs${path}`, {
    signal, cache: "no-store",
    ...(body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  sessionResponse(response.status);
  if (!response.ok) throw new AgentRequestError(response.status);
  return response.json();
}

export const agentApi = {
  create: (body: { requestId: string; title: string; story: string }, signal: AbortSignal) => request("", signal, body),
  get: (id: string, signal: AbortSignal) => request(`/${encodeURIComponent(id)}`, signal),
  retry: (id: string, retryOf: string, signal: AbortSignal) => request(`/${encodeURIComponent(id)}/retry`, signal, { retryOf }),
  preview: (id: string, signal: AbortSignal, retryOf?: string) => request(`/${encodeURIComponent(id)}/preview`, signal, { retryOf }),
};
