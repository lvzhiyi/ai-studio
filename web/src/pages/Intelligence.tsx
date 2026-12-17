import { useEffect, useRef, useState } from 'react';
import { AGENT_BASE } from '../agent-api';
import { ErrorBox, Field } from '../components/ui';
import { go, href, useAsync } from '../hooks';
import { stashIntelDraft } from '../intelligence-handoff';
import {
  ALL_INTEL_PLATFORMS,
  DEFAULT_INTEL_PLATFORMS,
  INTEL_TABS,
  NATIVE_PLATFORMS,
  SITE_INDEXED_PLATFORMS,
  formatReadProgressText,
  formatScheduleLabel,
  formatSynthesizeProgressText,
  needsYoutubeChannelIdHint,
  parseFeedbackBulkLines,
  platformDisplayLabel,
  resolveActiveTextModel,
  type ProgressDetail,
  type WatchSchedule,
} from '../intelligence-utils';
import { modelApi, type ModelSettingsView } from '../model-api';
import { sessionResponse } from '../session';
import { vlogApi } from '../vlog-api';
import { IntelligenceRadar } from './IntelligenceRadar';
import './intelligence.css';

const platforms = ALL_INTEL_PLATFORMS;
type ResearchMode = 'video_topics' | 'industry_brief' | 'competitor_watch';
const MODE_OPTIONS: Array<{ id: ResearchMode; label: string; hint: string }> = [
  { id: 'video_topics', label: '视频选题', hint: '提炼高传播切入点，产出带钩子与脚本草稿的选题卡' },
  { id: 'industry_brief', label: '行业速研', hint: '梳理关键变化、争议焦点与可拍延伸角度' },
  { id: 'competitor_watch', label: '对标拆解', hint: '结合对标账号/媒体分析高讨论主题与差异化机会' },
];
const EXAMPLE_QUESTIONS = [
  'AI 医疗最近有哪些真实落地进展，适合做成什么科普视频选题？',
  '近期开源本地大模型和端侧 AI 有哪些突破，创作者怎么切入？',
  '具身智能与人形机器人最近一周行业讨论焦点与争议点',
];
const STAGE_ORDER = [
  { id: 'plan', label: '拆解检索' },
  { id: 'search', label: '多源检索' },
  { id: 'filter', label: '相关性筛选' },
  { id: 'read', label: '正文精读' },
  { id: 'synthesize', label: '综合选题' },
] as const;

type Query = {
  topic: string;
  account: string;
  days: number;
  deep: boolean;
  platforms: string[];
  mode: ResearchMode;
};
type Hit = {
  title: string;
  date: string;
  platform: string;
  url: string;
  author: string;
  metric?: string;
  fresh?: boolean;
  change?: number;
  excerpt?: string;
  contentStatus?: 'full' | 'title_only';
};
type AiFinding = {
  point: string;
  detail: string;
  sourceIds: number[];
};
type AiTopicCard = {
  id: string;
  title: string;
  angle: string;
  audience: string;
  hook: string;
  outline: string[];
  storyDraft: string;
  riskNote: string;
  sourceIds: number[];
};
type AiAnalysis = {
  status: 'ai' | 'fallback';
  fallbackReason?: string;
  mode: ResearchMode;
  searchQueries: string[];
  summary: string;
  findings: AiFinding[];
  topics: AiTopicCard[];
  filteredOutCount: number;
  articlesReadCount: number;
  generatedAt: string;
};
type Report = Omit<Query, 'mode'> & {
  mode?: ResearchMode;
  id: string;
  at: string;
  previous?: string;
  hits: Hit[];
  sources: { platform: string; count: number; error: string }[];
  analysis?: AiAnalysis;
};
type Idea = Hit & {
  topic: string;
  id?: string;
  kind?: 'source' | 'ai_topic';
  angle?: string;
  audience?: string;
  hook?: string;
  outline?: string[];
  storyDraft?: string;
  riskNote?: string;
  sourceUrls?: { title: string; url: string; platform: string }[];
};
type WatchTask = Omit<Query, 'mode'> & {
  mode?: ResearchMode;
  paused: boolean;
  id: string;
  schedule?: WatchSchedule;
};
type State = {
  history: Report[];
  tasks: WatchTask[];
  ideas: Idea[];
  results: { url: string; date: string; topic: string; views: number; likes: number; platform: string }[];
  review: { topic: string; count: number; views: number; likes: number; rate: number | null }[];
};
type ProgressEvent = {
  stage: string;
  message: string;
  detail?: ProgressDetail;
};

const blank: Query = {
  topic: '',
  account: '',
  days: 30,
  deep: false,
  platforms: [...DEFAULT_INTEL_PLATFORMS],
  mode: 'video_topics',
};
const stamp = (s: string) => new Date(s).toLocaleString('zh-CN', { hour12: false });
const pct = (n: number | null) => (n === null ? '暂无播放' : (n * 100).toFixed(2) + '%');
const modeLabel = (mode?: ResearchMode) => MODE_OPTIONS.find((m) => m.id === mode)?.label ?? '视频选题';
const tabs = INTEL_TABS;

async function request(body?: object): Promise<State> {
  const res = await fetch(AGENT_BASE + '/api/intelligence', {
    cache: 'no-store',
    signal: AbortSignal.timeout(30000),
    ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  sessionResponse(res.status);
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || '情报服务暂不可用');
  return data;
}

async function runResearchStream(
  body: object,
  signal: AbortSignal,
  onProgress: (ev: ProgressEvent) => void,
): Promise<{ state: State; reportId: string }> {
  const res = await fetch(AGENT_BASE + '/api/intelligence/stream', {
    method: 'POST',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  sessionResponse(res.status);
  if (!res.ok) {
    let msg = '情报研究服务暂不可用';
    try {
      const data = (await res.json()) as { message?: string };
      if (data?.message) msg = data.message;
    } catch {
      // ignore non-json
    }
    throw new Error(msg);
  }
  if (!res.body) throw new Error('情报流式连接未返回响应体');

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let doneResult: { state: State; reportId: string } | null = null;

  const processFrame = (frame: string) => {
    const lines = frame.split('\n');
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of lines) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (!dataLines.length) return;
    const rawData = dataLines.join('\n');
    if (eventName === 'progress') {
      onProgress(JSON.parse(rawData) as ProgressEvent);
    } else if (eventName === 'done') {
      doneResult = JSON.parse(rawData) as { state: State; reportId: string };
    } else if (eventName === 'error') {
      const err = JSON.parse(rawData) as { message?: string };
      throw new Error(err.message || '研究任务未能完成');
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      let sep = buffer.indexOf('\n\n');
      while (sep !== -1) {
        const frame = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        processFrame(frame);
        sep = buffer.indexOf('\n\n');
      }
    }
    const tail = (buffer + decoder.decode()).replace(/\r\n/g, '\n').trim();
    if (tail) processFrame(tail);
  } finally {
    reader.releaseLock();
  }

  if (!doneResult) throw new Error('研究流提前结束，未收到完整报告');
  return doneResult;
}

function clusters(hits: Hit[], topic: string) {
  const groups = new Map<string, Hit[]>();
  for (const h of hits) {
    const tokens =
      h.title
        .toLowerCase()
        .replaceAll(topic.toLowerCase(), ' ')
        .match(/[a-z0-9][a-z0-9.+-]{2,}|[\u4e00-\u9fa5]{2,}/g) || [];
    for (const token of new Set(
      tokens.flatMap((t) =>
        /^[\u4e00-\u9fa5]{4,}$/.test(t) ? Array.from({ length: t.length - 2 }, (_, i) => t.slice(i, i + 3)) : [t],
      ),
    )) {
      if (
        [
          'the', 'from', 'how', 'and', 'for', 'with', 'this', 'why', 'you',
          'are', 'that', 'can', 'new', 'show', 'ask', 'what', 'your',
        ].includes(token)
      )
        continue;
      const list = groups.get(token) || [];
      list.push(h);
      groups.set(token, list);
    }
  }
  return [...groups]
    .filter(([, rows]) => new Set(rows.map((r) => r.platform)).size > 1)
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, 6);
}

function CitedText({
  text,
  maxId,
  onCite,
}: {
  text: string;
  maxId: number;
  onCite: (n: number) => void;
}) {
  const parts = text.split(/(\[\d+\])/g);
  return (
    <>
      {parts.map((part, i) => {
        const match = /^\[(\d+)\]$/.exec(part);
        if (match) {
          const n = Number(match[1]);
          if (n >= 1 && n <= maxId) {
            return (
              <button key={i} type="button" className="intelCite" onClick={() => onCite(n)}>
                [{n}]
              </button>
            );
          }
        }
        return <span key={i}>{part}</span>;
      })}
    </>
  );
}

function Source({ h, index }: { h: Hit; index?: number }) {
  return (
    <div className="intelSource">
      <div className="row wrap small muted" style={{ gap: '6px 8px' }}>
        {index !== undefined && <span className="chip">[{index}]</span>}
        <span>
          {h.platform} · {h.author || '未署名'} · {stamp(h.date)}
          {h.metric ? ` · ${h.metric}` : ''}
          {h.change !== undefined ? `（变化 ${h.change > 0 ? '+' : ''}${h.change}）` : ''}
        </span>
        {h.contentStatus === 'full' && <span className="badge ok">已读正文</span>}
        {h.fresh && <b>本次新发现</b>}
      </div>
      <a href={h.url} target="_blank" rel="noreferrer">
        {h.title}
      </a>
      {h.excerpt && <p className="intelExcerpt">{h.excerpt}</p>}
    </div>
  );
}

function Library({
  s,
  remove,
}: {
  s: State;
  remove: (target: { id?: string; url?: string }) => void;
}) {
  const { data, error } = useAsync(vlogApi.list, []);
  const [project, setProject] = useState('');
  const rate = (topic: string) => s.review.find((r) => r.topic === topic)?.rate ?? -1;

  return (
    <>
      <div className="card intelSectionHead">
        <span className="muted small">
          按同主题已录入作品的合并点赞率排序；AI 选题卡将携带标题与脚本草稿进入 Vlog 或批量生产。
        </span>
        <label className="intelInlineControl">
          <span>目标连载</span>
          <select aria-label="目标连载" value={project} onChange={(e) => setProject(e.target.value)}>
            <option value="">新建角色 Vlog</option>
            {data?.map((v) => (
              <option key={v.id} value={v.id}>
                {v.title}
              </option>
            ))}
          </select>
        </label>
      </div>
      {error && <p className="muted small">连载加载失败，可先使用批量生产或新建 Vlog。</p>}
      {!s.ideas.length && (
        <div className="card muted">暂无收藏选题。在研究报告中点击「加入选题库」或「收藏来源」。</div>
      )}
      {[...s.ideas]
        .sort((a, b) => rate(b.topic) - rate(a.topic))
        .map((h) => {
          const isAi = h.kind === 'ai_topic';
          const key = h.id || h.url;
          const handoff = () =>
            stashIntelDraft({
              topic: isAi ? h.title : (h.topic + ' · ' + h.title).slice(0, 300),
              story: h.storyDraft,
            });
          const legacyDraft = (h.topic + ' · ' + h.title).slice(0, 300);

          return (
            <article className="card stack tight" key={key}>
              <div className="intelRow">
                <div className="row wrap" style={{ gap: 8 }}>
                  {isAi ? <span className="badge ok">AI 选题</span> : <span className="chip">来源收藏</span>}
                  <span className="muted small">
                    {h.topic} · {rate(h.topic) < 0 ? '尚无反馈' : pct(rate(h.topic)) + ' 点赞率'}
                  </span>
                </div>
                <span className="muted small">{stamp(h.date)}</span>
              </div>

              {isAi ? (
                <div className="stack tight">
                  <strong style={{ fontSize: 15 }}>{h.title}</strong>
                  <div className="muted small">
                    {h.audience && `受众：${h.audience}`}
                    {h.audience && h.angle && ' · '}
                    {h.angle && `切入视角：${h.angle}`}
                  </div>
                  {h.hook && <div className="intelHookBox"><strong>开头钩子：</strong>{h.hook}</div>}
                  {h.outline && h.outline.length > 0 && (
                    <ol className="small" style={{ margin: '4px 0', paddingLeft: 20 }}>
                      {h.outline.map((step, idx) => <li key={idx}>{step}</li>)}
                    </ol>
                  )}
                  {h.storyDraft && (
                    <details>
                      <summary className="small muted">查看脚本草稿（{h.storyDraft.length} 字）</summary>
                      <div className="intelDraftText">{h.storyDraft}</div>
                    </details>
                  )}
                  {h.sourceUrls && h.sourceUrls.length > 0 && (
                    <div className="row wrap small">
                      <span className="muted">参考来源：</span>
                      {h.sourceUrls.map((src, idx) => (
                        <a key={idx} href={src.url} target="_blank" rel="noreferrer">
                          [{src.platform}] {src.title.slice(0, 40)}
                        </a>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <Source h={h} />
              )}

              <div className="intelTopicFoot">
                <button
                  type="button"
                  className="btn primary small"
                  onClick={() => {
                    const draftId = stashIntelDraft({
                      topic: isAi ? h.title : (h.topic + ' · ' + h.title).slice(0, 300),
                      context: isAi
                        ? [h.angle && `视角：${h.angle}`, h.hook && `钩子：${h.hook}`, h.storyDraft]
                            .filter(Boolean)
                            .join('\n')
                        : `${h.platform}：${h.title}${h.excerpt ? '\n' + h.excerpt : ''}`,
                      sourceUrls: isAi ? h.sourceUrls : [{ title: h.title, url: h.url, platform: h.platform }],
                    });
                    go('explainer', 'new', 'draft', draftId);
                  }}
                >
                  做口播视频
                </button>
                <button
                  type="button"
                  className="btn small"
                  onClick={() => {
                    if (isAi) {
                      const draftId = handoff();
                      go('vlog', project || 'new', 'draft', draftId);
                    } else {
                      go('vlog', project || 'new', 'idea', legacyDraft);
                    }
                  }}
                >
                  {project ? '转入 Vlog' : '新建 Vlog'}
                </button>
                <button
                  type="button"
                  className="btn small"
                  onClick={() => {
                    if (isAi) {
                      const draftId = handoff();
                      go('batches', 'new', 'vlog_topics', 'draft', draftId);
                    } else {
                      go('batches', 'new', 'vlog_topics', 'idea', legacyDraft);
                    }
                  }}
                >
                  批量生产
                </button>
                <button
                  className="btn small ghost"
                  style={{ marginLeft: 'auto' }}
                  onClick={() => remove(h.id ? { id: h.id } : { url: h.url })}
                >
                  取消收藏
                </button>
              </div>
            </article>
          );
        })}
    </>
  );
}

function PlatformSourceGroups({
  selected,
  account,
  onTogglePlatform,
  onClearYoutube,
}: {
  selected: string[];
  account: string;
  onTogglePlatform: (platform: string) => void;
  onClearYoutube: () => void;
}) {
  const showYoutubeHint = needsYoutubeChannelIdHint(selected, account);
  const renderPill = (p: string) => (
    <button
      type="button"
      key={p}
      aria-pressed={selected.includes(p)}
      className="intelPill"
      onClick={() => onTogglePlatform(p)}
    >
      {platformDisplayLabel(p)}
    </button>
  );

  return (
    <div className="stack tight">
      <span className="field-label">公开来源（至少选 1 项，已选 {selected.length} / {platforms.length}）</span>
      <div className="intelSourceGroups">
        <div className="intelSourceGroup">
          <span className="intelSourceGroupTitle">原生公开源</span>
          <div className="intelPillGroup">{NATIVE_PLATFORMS.map(renderPill)}</div>
        </div>
        <div className="intelSourceGroup">
          <span className="intelSourceGroupTitle">站内新闻收录（经 Google 新闻 site:）</span>
          <div className="intelPillGroup">{SITE_INDEXED_PLATFORMS.map(renderPill)}</div>
        </div>
      </div>
      {showYoutubeHint && (
        <div className="intelWarnNotice" role="alert">
          <span>
            <span className="intelWarnNoticeStrong">⚠ 已勾选 YouTube：</span>
            请在下方「对标账号或频道」填写以 <code>UC</code> 开头的 24 位频道 ID（例如 <code>UC_x5XG1OV2P6uZZ5FSM9Ttw</code>），或先取消勾选 YouTube。
          </span>
          <button type="button" className="btn xs" onClick={onClearYoutube}>
            取消勾选 YouTube
          </button>
        </div>
      )}
    </div>
  );
}

export function Intelligence() {
  const [s, set] = useState<State>();
  const [q, edit] = useState(blank);
  const [tab, show] = useState(0);
  const [id, select] = useState('');
  const [error, fail] = useState('');
  const [busy, wait] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [progress, setProgress] = useState<ProgressEvent | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [composerOpen, setComposerOpen] = useState(true);
  const [raw, write] = useState('');
  const [filter, focus] = useState('');
  const [highlightSrc, setHighlightSrc] = useState<number | null>(null);
  const [targetVlog, setTargetVlog] = useState('');
  const [fields, fill] = useState(['', '', '', '', '', '']);
  const [radarReloadKey, setRadarReloadKey] = useState(0);
  const [modelReloadKey, setModelReloadKey] = useState(0);

  // 当前文字模型
  const [modelView, setModelView] = useState<ModelSettingsView | null>(null);
  const [modelLoading, setModelLoading] = useState(true);
  const [modelError, setModelError] = useState(false);

  // 监控任务：新建 / 编辑 + 定时巡检表单状态
  const [watchFormOpen, setWatchFormOpen] = useState(false);
  const [editingWatchId, setEditingWatchId] = useState<string | null>(null);
  const [watchDraft, setWatchDraft] = useState<Query>(blank);
  const [watchAutoEnabled, setWatchAutoEnabled] = useState(false);
  const [watchIntervalHours, setWatchIntervalHours] = useState<6 | 12 | 24>(12);

  const abortRef = useRef<AbortController | null>(null);
  const vlogs = useAsync(vlogApi.list, []);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    let active = true;
    setModelLoading(true);
    setModelError(false);
    modelApi
      .get()
      .then((res) => {
        if (active) setModelView(res);
      })
      .catch(() => {
        if (active) setModelError(true);
      })
      .finally(() => {
        if (active) setModelLoading(false);
      });
    return () => {
      active = false;
    };
  }, [modelReloadKey]);

  async function act(body?: Record<string, unknown>, next?: number): Promise<boolean> {
    wait(true);
    fail('');
    try {
      const value = await request(body);
      set(value);
      if (next !== undefined) show(next);
      if (body?.action === 'feedback') {
        write('');
        fill(['', '', '', '', '', '']);
      }
      return true;
    } catch (e) {
      fail((e as Error).message);
      return false;
    } finally {
      wait(false);
    }
  }

  async function startStream(body: Record<string, unknown>) {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    wait(true);
    setStreaming(true);
    fail('');
    setProgress({ stage: 'plan', message: '正在连接 AI 研究引擎…' });
    show(1);
    try {
      const res = await runResearchStream(body, controller.signal, (ev) => {
        setProgress(ev);
      });
      set(res.state);
      select(res.reportId);
      focus('');
      setProgress(null);
      setAdvancedOpen(false);
    } catch (e) {
      if (!controller.signal.aborted) {
        fail((e as Error).message);
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setStreaming(false);
      wait(false);
    }
  }

  function cancelStream() {
    abortRef.current?.abort();
    abortRef.current = null;
    setStreaming(false);
    wait(false);
    setProgress(null);
  }

  function handleDeepResearch(prompt: string, mode: 'video_topics' | 'industry_brief') {
    const nextQuery: Query = {
      ...q,
      topic: prompt.slice(0, 240),
      account: '',
      mode,
      platforms: q.platforms.length ? q.platforms : blank.platforms,
    };
    edit(nextQuery);
    setComposerOpen(true);
    show(1);
    void startStream({ action: 'run', query: nextQuery });
  }

  function jumpToSource(n: number) {
    focus('');
    setHighlightSrc(n);
    requestAnimationFrame(() => {
      const el = document.getElementById(`intel-src-${n}`);
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    window.setTimeout(() => {
      setHighlightSrc((curr) => (curr === n ? null : curr));
    }, 2200);
  }

  useEffect(() => {
    void act();
  }, []);

  const r = s?.history.find((x) => x.id === id) || s?.history[0];
  const hot = r ? clusters(r.hits, r.topic) : [];
  const current = r?.hits || [];
  const topSource = r?.sources.filter((x) => !x.error && x.count).sort((a, b) => b.count - a.count)[0];
  const leads = hot[0]?.[1] || current.filter((h) => h.fresh);
  const accounts = new Map<string, Hit[]>();
  for (const h of r?.hits || [])
    if (h.author) {
      const k = h.platform + ' · ' + h.author;
      accounts.set(k, [...(accounts.get(k) || []), h]);
    }
  const hitIndexByUrl = new Map(current.map((h, idx) => [h.url, idx + 1]));

  function feedback(lines: string[][]) {
    const rows = lines.map(([topic, platform, date, url, v, l]) => ({
      topic,
      platform,
      date,
      url,
      views: /^\d+$/.test(v) ? Number(v) : null,
      likes: /^\d+$/.test(l) ? Number(l) : null,
    }));
    void act({ action: 'feedback', rows });
  }

  const totalBeforeFilter = r?.analysis ? r.hits.length + r.analysis.filteredOutCount : current.length;
  const activeStageIdx = progress ? STAGE_ORDER.findIndex((st) => st.id === progress.stage) : -1;
  const modelSummary = resolveActiveTextModel(modelView, {
    loading: modelLoading,
    error: modelError,
  });
  const readProgressText = progress ? formatReadProgressText(progress.detail) : null;
  const synthesizeProgressText = progress
    ? formatSynthesizeProgressText(progress.stage, progress.detail)
    : null;
  const composerYtHint = needsYoutubeChannelIdHint(q.platforms, q.account);
  const watchYtHint = needsYoutubeChannelIdHint(watchDraft.platforms, watchDraft.account);

  function openNewWatchForm() {
    setEditingWatchId(null);
    setWatchDraft({ ...blank });
    setWatchAutoEnabled(false);
    setWatchIntervalHours(12);
    setWatchFormOpen(true);
    fail('');
  }

  function openEditWatchForm(t: WatchTask) {
    setEditingWatchId(t.id);
    setWatchDraft({
      topic: t.topic,
      account: t.account,
      days: t.days,
      deep: t.deep,
      platforms: t.platforms,
      mode: t.mode ?? 'video_topics',
    });
    setWatchAutoEnabled(t.schedule?.enabled ?? false);
    setWatchIntervalHours(t.schedule?.intervalHours ?? 12);
    setWatchFormOpen(true);
    fail('');
  }

  async function submitWatchForm(e: React.FormEvent) {
    e.preventDefault();
    if (!watchDraft.topic.trim() || !watchDraft.platforms.length) return;
    const ok = editingWatchId
      ? await act({
          action: 'update_watch',
          id: editingWatchId,
          query: watchDraft,
          schedule: {
            enabled: watchAutoEnabled,
            intervalHours: watchIntervalHours,
          },
        })
      : await act({
          action: 'watch',
          query: watchDraft,
          ...(watchAutoEnabled
            ? { schedule: { enabled: true, intervalHours: watchIntervalHours } }
            : {}),
        });
    if (ok) {
      setWatchFormOpen(false);
      setEditingWatchId(null);
    }
  }

  return (
    <div className="intel stack">
      <div className="page-head">
        <div>
          <h1>情报中心</h1>
          <div className="muted">热点雷达 · AI 选题研究 · 相关性过滤 · 正文精读 · 选题直达生产</div>
        </div>
        <div className="row wrap">
          {r && tab === 1 && (
            <button
              type="button"
              className="btn small"
              onClick={() => setComposerOpen((v) => !v)}
            >
              {composerOpen ? '收起研究条件' : '新建 / 修改研究'}
            </button>
          )}
          <button
            className="btn small"
            disabled={busy}
            onClick={() => {
              void act();
              setModelReloadKey((n) => n + 1);
              if (tab === 0) setRadarReloadKey((n) => n + 1);
            }}
          >
            刷新
          </button>
        </div>
      </div>

      <div className="tabs" role="tablist">
        {tabs.map((t, i) => {
          const count = s ? [undefined, undefined, s.tasks.length, s.history.length, s.ideas.length, s.results.length][i] : undefined;
          return (
            <button
              key={t}
              role="tab"
              aria-selected={tab === i}
              className={'tab ' + (tab === i ? 'on' : '')}
              onClick={() => {
                show(i);
                fail('');
              }}
            >
              {t}
              {count !== undefined && <span className="intelTabCount">{count}</span>}
            </button>
          );
        })}
      </div>

      {error && (s || tab === 0) && <div className="error-box" role="alert">{error}</div>}
      {busy && !streaming && s && <p className="muted small" role="status">正在处理，请稍候…</p>}

      {streaming && progress && (
        <section className="card stack tight intelProgress" role="status">
          <div className="intelRow">
            <div className="row wrap" style={{ gap: 8 }}>
              <span className="pulse" />
              <strong>{progress.message}</strong>
              {synthesizeProgressText && (
                <span className="badge ok intelNum">{synthesizeProgressText}</span>
              )}
            </div>
            <button type="button" className="btn small" onClick={cancelStream}>
              取消研究
            </button>
          </div>
          <div className="intelStageSteps">
            {STAGE_ORDER.map((st, idx) => {
              const stateCls = idx < activeStageIdx ? 'done' : idx === activeStageIdx ? 'active' : '';
              const mark = idx < activeStageIdx ? '✓' : idx === activeStageIdx ? '●' : '○';
              return (
                <span key={st.id} className={`intelStageStep ${stateCls}`}>
                  {mark} {st.label}
                </span>
              );
            })}
          </div>
          {(progress.detail?.queries?.length ||
            progress.detail?.totalHits !== undefined ||
            progress.detail?.keptHits !== undefined ||
            progress.detail?.filteredOut !== undefined ||
            readProgressText ||
            synthesizeProgressText) && (
            <div className="row wrap small muted" style={{ gap: '6px 12px' }}>
              {progress.detail?.queries?.map((term) => (
                <span key={term} className="chip">{term}</span>
              ))}
              {progress.detail?.totalHits !== undefined && <span>召回 {progress.detail.totalHits} 条</span>}
              {progress.detail?.keptHits !== undefined && <span>保留 {progress.detail.keptHits} 条</span>}
              {progress.detail?.filteredOut !== undefined && <span>过滤 {progress.detail.filteredOut} 条</span>}
              {readProgressText && <span className="intelNum">{readProgressText}</span>}
              {synthesizeProgressText && <span className="intelNum">{synthesizeProgressText}</span>}
            </div>
          )}
        </section>
      )}

      {tab === 0 && (
        <IntelligenceRadar
          onDeepResearch={handleDeepResearch}
          vlogs={vlogs.data ?? undefined}
          reloadKey={radarReloadKey}
        />
      )}

      {tab !== 0 && !s && (
        busy ? (
          <section className="card stack tight" role="status">
            <strong>正在加载情报工作台数据…</strong>
            <p className="muted small">正在读取研究历史、监控任务、选题库与作品复盘，请稍候。</p>
          </section>
        ) : (
          <ErrorBox
            error={error || '情报数据加载失败，请确认后台服务已启动后重试。'}
            onRetry={() => {
              void act();
              setModelReloadKey((n) => n + 1);
            }}
          />
        )
      )}

      {s && tab !== 0 && (
        <fieldset disabled={busy} className="stack">
          {tab === 1 && (
            <>
              {(composerOpen || !r) && (
                <form
                  className="card stack intelComposer"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void startStream({ action: 'run', query: q });
                  }}
                >
                  <div className="intelModelBar">
                    <span className={`intelModelStatus ${modelSummary.configured ? 'ok' : 'warn'}`}>
                      <span className="dot" aria-hidden="true" />
                      <span>{modelSummary.text}</span>
                    </span>
                    <a className="btn xs ghost" href={href('models')}>
                      切换模型
                    </a>
                  </div>

                  <div className="intelModeRow">
                    <div className="intelModeSeg" role="group" aria-label="研究模式">
                      {MODE_OPTIONS.map((m) => (
                        <button
                          type="button"
                          key={m.id}
                          className={q.mode === m.id ? 'on' : ''}
                          onClick={() => {
                            edit({ ...q, mode: m.id });
                            if (m.id === 'competitor_watch') setAdvancedOpen(true);
                          }}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>
                    <span className="muted small">
                      {MODE_OPTIONS.find((m) => m.id === q.mode)?.hint}
                    </span>
                  </div>

                  <Field size="full" label="研究需求" hint="最多 240 字">
                    <textarea
                      rows={2}
                      required
                      maxLength={240}
                      aria-label="研究需求"
                      placeholder="输入你想研究的问题或选题方向（最多 240 字），例如：AI 医疗最近有哪些真实落地进展，适合做成什么科普视频？"
                      value={q.topic}
                      onChange={(e) => edit({ ...q, topic: e.target.value })}
                    />
                  </Field>

                  {!q.topic.trim() && (
                    <div className="intelExampleRow">
                      <span className="muted small">试试：</span>
                      {EXAMPLE_QUESTIONS.map((ex) => (
                        <button
                          type="button"
                          key={ex}
                          className="intelExampleChip"
                          onClick={() => edit({ ...q, topic: ex })}
                        >
                          {ex.slice(0, 24)}…
                        </button>
                      ))}
                    </div>
                  )}

                  <div className="intelComposerFoot">
                    <div className="intelComposerControls">
                      <Field size="xs" label="范围">
                        <select
                          aria-label="时间范围"
                          value={q.days}
                          onChange={(e) => edit({ ...q, days: Number(e.target.value) })}
                        >
                          {[1, 7, 30, 90].map((n) => (
                            <option key={n} value={n}>
                              近 {n} 天
                            </option>
                          ))}
                        </select>
                      </Field>
                      <Field size="sm" label="深度">
                        <select
                          aria-label="研究深度"
                          value={Number(q.deep)}
                          onChange={(e) => edit({ ...q, deep: !!Number(e.target.value) })}
                        >
                          <option value="0">速览（精读 4 篇）</option>
                          <option value="1">标准（精读 10 篇）</option>
                        </select>
                      </Field>
                      <button
                        type="button"
                        className="btn small ghost"
                        onClick={() => setAdvancedOpen((v) => !v)}
                      >
                        {advancedOpen
                          ? '收起来源与对标 ▴'
                          : `来源 ${q.platforms.length} 项${q.account ? ' · 已设对标' : ''}${composerYtHint ? ' · 需填 YouTube ID' : ''} ▾`}
                      </button>
                    </div>

                    <div className="row wrap">
                      <button
                        className="btn small"
                        type="button"
                        disabled={!q.topic.trim() || !q.platforms.length}
                        onClick={() => void act({ action: 'watch', query: q }, 2)}
                      >
                        保存为监控
                      </button>
                      <button className="btn primary" disabled={!q.topic.trim() || !q.platforms.length}>
                        开始深度研究
                      </button>
                    </div>
                  </div>

                  {advancedOpen && (
                    <div className="intelAdvanced">
                      <PlatformSourceGroups
                        selected={q.platforms}
                        account={q.account}
                        onTogglePlatform={(p) =>
                          edit({
                            ...q,
                            platforms: q.platforms.includes(p)
                              ? q.platforms.filter((x) => x !== p)
                              : [...q.platforms, p],
                          })
                        }
                        onClearYoutube={() =>
                          edit({
                            ...q,
                            platforms: q.platforms.filter((x) => x !== 'YouTube'),
                          })
                        }
                      />
                      <div className="form-row">
                        <Field
                          size="md"
                          label={q.mode === 'competitor_watch' ? '对标账号或频道（建议填写）' : '对标账号或媒体（可选）'}
                          className={composerYtHint ? 'intelFieldWarn' : undefined}
                        >
                          <input
                            maxLength={100}
                            placeholder="用户名或 YouTube 频道 ID（UC 开头 24 位）"
                            value={q.account}
                            onChange={(e) => edit({ ...q, account: e.target.value })}
                          />
                        </Field>
                        <span className="muted small" style={{ flex: '1 1 260px' }}>
                          原生公开源支持直连检索；抖音 / TikTok / Instagram / X 通过 Google 新闻 site: 检索站内新闻收录。
                        </span>
                      </div>
                    </div>
                  )}
                </form>
              )}

              {!r ? (
                <section className="card stack tight">
                  <h2>从一个研究问题开始</h2>
                  <p className="muted">
                    AI 将自动拆解检索词、剔除跑题结果、安全读取高相关原文正文，并生成带引用溯源的研究报告与可直接转入 Vlog / 批量生产的视频选题卡。
                  </p>
                </section>
              ) : r.analysis ? (
                <>
                  {/* 报告概览 */}
                  <section className="card stack">
                    <div className="intelSectionHead">
                      <div>
                        <h2 style={{ marginBottom: 4 }}>
                          {r.topic} {r.account}
                        </h2>
                        <div className="muted small">
                          {modeLabel(r.analysis.mode)} · {stamp(r.at)} · 近 {r.days} 天 · {r.deep ? '标准精读' : '速览'}
                          {r.previous
                            ? ` · 较 ${stamp(r.previous)} 新发现 ${r.hits.filter((h) => h.fresh).length} 条`
                            : ''}
                        </div>
                      </div>
                      <span className={r.analysis.status === 'ai' ? 'badge ok' : 'intelBadgeWarn'}>
                        {r.analysis.status === 'ai' ? 'AI 深度分析' : '降级展示（未完成 AI 综合）'}
                      </span>
                    </div>

                    <div className="intelKpiGrid">
                      <div className="intelKpi">
                        <span className="muted small">召回总数</span>
                        <strong>{totalBeforeFilter}</strong>
                      </div>
                      <div className="intelKpi">
                        <span className="muted small">过滤无关</span>
                        <strong>{r.analysis.filteredOutCount}</strong>
                      </div>
                      <div className="intelKpi">
                        <span className="muted small">有效保留</span>
                        <strong>{r.hits.length}</strong>
                      </div>
                      <div className="intelKpi">
                        <span className="muted small">精读正文</span>
                        <strong>{r.analysis.articlesReadCount}</strong>
                      </div>
                    </div>

                    <div className="row wrap small" style={{ gap: '6px 10px' }}>
                      {r.analysis.searchQueries.length > 0 && (
                        <>
                          <span className="muted">检索词：</span>
                          {r.analysis.searchQueries.map((term) => (
                            <span className="chip" key={term}>{term}</span>
                          ))}
                        </>
                      )}
                      <span className="muted" style={{ marginLeft: r.analysis.searchQueries.length ? 8 : 0 }}>来源：</span>
                      {r.sources.map((x) => (
                        <span className={`intelSourcePill ${x.error ? 'is-err' : ''}`} key={x.platform}>
                          {x.platform} · {x.error || `${x.count} 条`}
                        </span>
                      ))}
                    </div>

                    {r.analysis.status === 'fallback' && (
                      <div className="intelFallbackBanner">
                        <div className="stack tight">
                          <strong>未生成 AI 分析结论</strong>
                          <span className="small muted">
                            {r.analysis.fallbackReason || '当前无法调用文字模型，以下保留已检索到的原始公开来源。'}
                          </span>
                        </div>
                        <a className="btn small" href={href('models')}>前往模型管理 →</a>
                      </div>
                    )}
                  </section>

                  {/* 01 核心结论 */}
                  {r.analysis.summary && (
                    <section className="card stack tight intelSummaryCard">
                      <h3 className="intelSectionTitle">
                        <span className="intelStepNum">01</span>核心结论
                      </h3>
                      <p className="intelSummaryText">
                        <CitedText text={r.analysis.summary} maxId={current.length} onCite={jumpToSource} />
                      </p>
                    </section>
                  )}

                  {/* 02 关键变化与争议点 */}
                  {r.analysis.findings.length > 0 && (
                    <section className="card stack">
                      <h3 className="intelSectionTitle">
                        <span className="intelStepNum">02</span>关键变化与争议点
                      </h3>
                      <div className="intelDivideList">
                        {r.analysis.findings.map((f, idx) => (
                          <div className="intelDivideItem" key={idx}>
                            <div className="intelFindingBody">
                              <strong>{idx + 1}. {f.point}</strong>
                              <p className="small muted" style={{ color: 'var(--text-secondary)' }}>
                                <CitedText text={f.detail} maxId={current.length} onCite={jumpToSource} />
                              </p>
                            </div>
                            {f.sourceIds.length > 0 && (
                              <div className="row wrap" style={{ gap: 4, flexShrink: 0 }}>
                                {f.sourceIds.map((sid) => (
                                  <button
                                    key={sid}
                                    type="button"
                                    className="intelCite"
                                    onClick={() => jumpToSource(sid)}
                                  >
                                    [{sid}]
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </section>
                  )}

                  {/* 03 可执行视频选题 */}
                  {r.analysis.topics.length > 0 && (
                    <section className="card stack">
                      <div className="intelSectionHead">
                        <h3 className="intelSectionTitle">
                          <span className="intelStepNum">03</span>可执行视频选题
                        </h3>
                        <label className="intelInlineControl">
                          <span>转入目标连载</span>
                          <select
                            aria-label="转入目标 Vlog 连载"
                            value={targetVlog}
                            onChange={(e) => setTargetVlog(e.target.value)}
                          >
                            <option value="">新建角色 Vlog</option>
                            {vlogs.data?.map((v) => (
                              <option key={v.id} value={v.id}>
                                {v.title}
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>

                      <div className="intelTopicGrid">
                        {r.analysis.topics.map((card) => {
                          const ideaId = `topic:${r.id}:${card.id}`;
                          const saved = s.ideas.some((x) => x.id === ideaId);
                          const handoff = () => stashIntelDraft({ topic: card.title, story: card.storyDraft });
                          return (
                            <article className="intelTopicCard" key={card.id}>
                              <div className="stack tight">
                                <strong style={{ fontSize: 15 }}>{card.title}</strong>
                                <div className="muted small">
                                  受众：{card.audience} · 视角：{card.angle}
                                </div>
                              </div>
                              {card.hook && (
                                <div className="intelHookBox">
                                  <strong>3 秒钩子：</strong>{card.hook}
                                </div>
                              )}
                              {card.outline.length > 0 && (
                                <div className="small">
                                  <span className="muted">三段式大纲：</span>
                                  <ol>
                                    {card.outline.map((step, i) => (
                                      <li key={i}>{step}</li>
                                    ))}
                                  </ol>
                                </div>
                              )}
                              <details>
                                <summary className="small muted">脚本草稿（{card.storyDraft.length} 字）</summary>
                                <div className="intelDraftText">{card.storyDraft}</div>
                              </details>
                              <div className="row wrap small muted" style={{ justifyContent: 'space-between' }}>
                                <span>风险提示：{card.riskNote}</span>
                                {card.sourceIds.length > 0 && (
                                  <span className="row" style={{ gap: 4 }}>
                                    {card.sourceIds.map((sid) => (
                                      <button
                                        key={sid}
                                        type="button"
                                        className="intelCite"
                                        onClick={() => jumpToSource(sid)}
                                      >
                                        [{sid}]
                                      </button>
                                    ))}
                                  </span>
                                )}
                              </div>
                              <div className="intelTopicFoot">
                                <button
                                  type="button"
                                  className="btn primary small"
                                  onClick={() => {
                                    const sourceUrls = card.sourceIds
                                      .map((sid) => current[sid - 1])
                                      .filter((item): item is Hit => Boolean(item))
                                      .map((item) => ({
                                        title: item.title,
                                        url: item.url,
                                        platform: item.platform,
                                      }));
                                    const draftId = stashIntelDraft({
                                      topic: card.title,
                                      context: `切入视角：${card.angle}\n开头钩子：${card.hook}\n${card.storyDraft}`,
                                      sourceUrls,
                                    });
                                    go('explainer', 'new', 'draft', draftId);
                                  }}
                                >
                                  做口播视频
                                </button>
                                <button
                                  type="button"
                                  className="btn small"
                                  onClick={() => {
                                    const draftId = handoff();
                                    go('vlog', targetVlog || 'new', 'draft', draftId);
                                  }}
                                >
                                  转入 Vlog
                                </button>
                                <button
                                  type="button"
                                  className="btn small"
                                  onClick={() => {
                                    const draftId = handoff();
                                    go('batches', 'new', 'vlog_topics', 'draft', draftId);
                                  }}
                                >
                                  批量生产
                                </button>
                                <button
                                  type="button"
                                  className="btn small ghost"
                                  style={{ marginLeft: 'auto' }}
                                  disabled={saved}
                                  onClick={() => void act({ action: 'save_topic', id: r.id, topicId: card.id })}
                                >
                                  {saved ? '已入库' : '加入选题库'}
                                </button>
                              </div>
                            </article>
                          );
                        })}
                      </div>
                    </section>
                  )}

                  {/* 04 研究依据（收口在单张卡片内） */}
                  <section className="card stack">
                    <div className="intelSectionHead">
                      <h3 className="intelSectionTitle">
                        <span className="intelStepNum">04</span>研究依据（{current.length} 条）
                      </h3>
                      {accounts.size > 0 && (
                        <div className="intelPillGroup">
                          {filter && (
                            <button type="button" className="intelPill" onClick={() => focus('')}>
                              全部来源
                            </button>
                          )}
                          {[...accounts]
                            .sort((a, b) => b[1].length - a[1].length)
                            .slice(0, 6)
                            .map(([k, list]) => (
                              <button
                                type="button"
                                className="intelPill"
                                aria-pressed={filter === k}
                                key={k}
                                onClick={() => focus(filter === k ? '' : k)}
                              >
                                {k} · {list.length}
                              </button>
                            ))}
                        </div>
                      )}
                    </div>

                    {filter && (
                      <div className="intelRow small">
                        <span className="muted">当前仅看：{filter}</span>
                        <button
                          type="button"
                          className="btn small"
                          onClick={() => {
                            const h = accounts.get(filter)?.[0];
                            if (h)
                              void act(
                                {
                                  action: 'watch',
                                  query: {
                                    topic: r.topic,
                                    days: r.days,
                                    deep: r.deep,
                                    mode: r.mode ?? 'competitor_watch',
                                    platforms: [h.platform],
                                    account: h.platform === 'YouTube' ? r.account : h.author,
                                  },
                                },
                                2,
                              );
                          }}
                        >
                          跟踪该来源
                        </button>
                      </div>
                    )}

                    {hot.length > 0 && (
                      <details>
                        <summary className="small muted">跨平台共现线索（{hot.length} 组）</summary>
                        <div className="stack tight" style={{ marginTop: 8 }}>
                          {hot.map(([token, rows]) => (
                            <details key={token}>
                              <summary className="small">
                                {token} · {rows.length} 条 · {[...new Set(rows.map((h) => h.platform))].join(' / ')}
                              </summary>
                              <div className="intelDivideList" style={{ paddingLeft: 12 }}>
                                {rows.map((h) => (
                                  <div className="intelDivideItem" key={h.url}>
                                    <Source h={h} index={hitIndexByUrl.get(h.url)} />
                                  </div>
                                ))}
                              </div>
                            </details>
                          ))}
                        </div>
                      </details>
                    )}

                    <div className="intelDivideList">
                      {(accounts.get(filter) || current).map((h) => {
                        const srcNum = hitIndexByUrl.get(h.url);
                        const savedSource = s.ideas.some((x) => x.kind !== 'ai_topic' && x.url === h.url);
                        return (
                          <div
                            id={srcNum ? `intel-src-${srcNum}` : undefined}
                            className={`intelDivideItem intelSourceRow ${highlightSrc === srcNum ? 'intelSourceHighlight' : ''}`}
                            key={h.url}
                          >
                            <Source h={h} index={srcNum} />
                            <button
                              type="button"
                              className="btn small"
                              style={{ flexShrink: 0 }}
                              disabled={savedSource}
                              onClick={() => void act({ action: 'save', id: r.id, url: h.url })}
                            >
                              {savedSource ? '已收藏' : '收藏来源'}
                            </button>
                          </div>
                        );
                      })}
                      {!current.length && <p className="muted small">当前无有效保留条目。</p>}
                    </div>
                  </section>
                </>
              ) : (
                /* 兼容无 analysis 字段的旧历史报告 */
                <>
                  <section className="card stack">
                    <div className="intelSectionHead">
                      <div>
                        <h2>{r.topic} {r.account}</h2>
                        <small className="muted">
                          {stamp(r.at)} · 近 {r.days} 天 · {r.deep ? '深入' : '速览'} · 历史纯检索样本
                        </small>
                      </div>
                    </div>
                    <div className="row wrap" style={{ gap: 6 }}>
                      {r.sources.map((x) => (
                        <span className={`intelSourcePill ${x.error ? 'is-err' : ''}`} key={x.platform}>
                          {x.platform} · {x.error || x.count + ' 条'}
                        </span>
                      ))}
                    </div>
                    <p className="small">
                      去重后 {r.hits.length} 条，近 24 小时发布{' '}
                      {r.hits.filter((h) => Date.parse(r.at) - Date.parse(h.date) <= 86400000).length} 条。
                      {r.previous
                        ? '与 ' +
                          stamp(r.previous) +
                          ' 同条件样本相比，新发现 ' +
                          r.hits.filter((h) => h.fresh).length +
                          ' 条。'
                        : '尚无同条件对照。'}
                    </p>
                    {topSource && (
                      <div className="intelBrief">
                        <strong>选题观察</strong>
                        <p className="small">
                          样本中 {topSource.platform} 收录 {topSource.count} 条，占{' '}
                          {Math.round((topSource.count * 100) / current.length)}%。
                        </p>
                        {(leads.length ? leads : current).slice(0, 2).map((h) => (
                          <a className="small" key={h.url} href={h.url} target="_blank" rel="noreferrer">
                            {h.platform} · {h.title}
                          </a>
                        ))}
                      </div>
                    )}
                    <div className="intelDivideList">
                      {(accounts.get(filter) || r.hits).map((h) => (
                        <div className="intelDivideItem" key={h.url}>
                          <Source h={h} />
                          <button
                            className="btn small"
                            style={{ flexShrink: 0 }}
                            disabled={s.ideas.some((x) => x.kind !== 'ai_topic' && x.url === h.url)}
                            onClick={() => void act({ action: 'save', id: r.id, url: h.url })}
                          >
                            {s.ideas.some((x) => x.kind !== 'ai_topic' && x.url === h.url) ? '已收藏' : '收藏来源'}
                          </button>
                        </div>
                      ))}
                    </div>
                  </section>
                </>
              )}
            </>
          )}

          {tab === 2 && (
            <section className="card stack">
              <div className="intelSectionHead">
                <div>
                  <h2 style={{ marginBottom: 2 }}>监控任务</h2>
                  <span className="muted small">
                    支持按需运行或开启自动定时巡检；暂停后不运行，移除不影响历史报告。
                  </span>
                </div>
                <button
                  type="button"
                  className="btn primary small"
                  onClick={() => {
                    if (watchFormOpen && !editingWatchId) {
                      setWatchFormOpen(false);
                    } else {
                      openNewWatchForm();
                    }
                  }}
                >
                  {watchFormOpen && !editingWatchId ? '收起新建表单' : '+ 新建监控'}
                </button>
              </div>

              {watchFormOpen && (
                <form className="sub-panel stack" onSubmit={(e) => void submitWatchForm(e)}>
                  <div className="intelSectionHead">
                    <h3>{editingWatchId ? '编辑监控任务' : '新建监控任务'}</h3>
                    <button
                      type="button"
                      className="btn small ghost"
                      onClick={() => {
                        setWatchFormOpen(false);
                        setEditingWatchId(null);
                      }}
                    >
                      取消
                    </button>
                  </div>

                  <Field size="full" label="监控主题 / 问题" hint="最多 240 字">
                    <textarea
                      rows={2}
                      required
                      maxLength={240}
                      placeholder="例如：具身智能商业化进展、某行业政策变化或对标账号近期选题"
                      value={watchDraft.topic}
                      onChange={(e) => setWatchDraft({ ...watchDraft, topic: e.target.value })}
                    />
                  </Field>

                  <div className="form-row">
                    <Field size="sm" label="研究模式">
                      <select
                        aria-label="监控研究模式"
                        value={watchDraft.mode}
                        onChange={(e) =>
                          setWatchDraft({ ...watchDraft, mode: e.target.value as ResearchMode })
                        }
                      >
                        {MODE_OPTIONS.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.label}
                          </option>
                        ))}
                      </select>
                    </Field>
                    <Field size="xs" label="时间范围">
                      <select
                        aria-label="监控时间范围"
                        value={watchDraft.days}
                        onChange={(e) =>
                          setWatchDraft({ ...watchDraft, days: Number(e.target.value) })
                        }
                      >
                        {[1, 7, 30, 90].map((n) => (
                          <option key={n} value={n}>
                            近 {n} 天
                          </option>
                        ))}
                      </select>
                    </Field>
                    <Field size="sm" label="研究深度">
                      <select
                        aria-label="监控研究深度"
                        value={Number(watchDraft.deep)}
                        onChange={(e) =>
                          setWatchDraft({ ...watchDraft, deep: !!Number(e.target.value) })
                        }
                      >
                        <option value="0">速览（精读 4 篇）</option>
                        <option value="1">标准（精读 10 篇）</option>
                      </select>
                    </Field>
                    <Field
                      size="md"
                      label="对标账号或频道（可选）"
                      className={watchYtHint ? 'intelFieldWarn' : undefined}
                    >
                      <input
                        maxLength={100}
                        placeholder="用户名或 YouTube 频道 ID（UC 开头 24 位）"
                        value={watchDraft.account}
                        onChange={(e) => setWatchDraft({ ...watchDraft, account: e.target.value })}
                      />
                    </Field>
                  </div>

                  <PlatformSourceGroups
                    selected={watchDraft.platforms}
                    account={watchDraft.account}
                    onTogglePlatform={(p) =>
                      setWatchDraft({
                        ...watchDraft,
                        platforms: watchDraft.platforms.includes(p)
                          ? watchDraft.platforms.filter((x) => x !== p)
                          : [...watchDraft.platforms, p],
                      })
                    }
                    onClearYoutube={() =>
                      setWatchDraft({
                        ...watchDraft,
                        platforms: watchDraft.platforms.filter((x) => x !== 'YouTube'),
                      })
                    }
                  />

                  <div className="form-row">
                    <label className="check-opt">
                      <input
                        type="checkbox"
                        checked={watchAutoEnabled}
                        onChange={(e) => setWatchAutoEnabled(e.target.checked)}
                      />
                      <span>开启自动定时巡检</span>
                    </label>
                    <Field size="sm" label="巡检频率">
                      <select
                        aria-label="监控定时巡检频率"
                        disabled={!watchAutoEnabled}
                        value={watchIntervalHours}
                        onChange={(e) =>
                          setWatchIntervalHours(Number(e.target.value) as 6 | 12 | 24)
                        }
                      >
                        <option value={6}>每 6 小时</option>
                        <option value={12}>每 12 小时</option>
                        <option value={24}>每 24 小时</option>
                      </select>
                    </Field>
                  </div>

                  <div className="row wrap">
                    <button
                      type="submit"
                      className="btn primary small"
                      disabled={!watchDraft.topic.trim() || !watchDraft.platforms.length}
                    >
                      {editingWatchId ? '保存修改' : '创建监控'}
                    </button>
                  </div>
                </form>
              )}

              {!s.tasks.length ? (
                <p className="muted">
                  暂无监控任务。点击上方「+ 新建监控」直接创建，或在「AI 深度研究」页设置条件后点「保存为监控」。
                </p>
              ) : (
                <div className="intelDivideList">
                  {s.tasks.map((t) => {
                    const schedLabel = formatScheduleLabel(t.schedule);
                    return (
                      <div key={t.id} className="intelDivideItem">
                        <div className="intelFindingBody">
                          <div className="row wrap" style={{ gap: 8 }}>
                            <strong>{t.topic}</strong>
                            <span className={`badge ${t.paused ? 'warn' : 'ok'}`}>
                              {t.paused ? '– 已暂停' : '✓ 可运行'}
                            </span>
                            {schedLabel && (
                              <span className="badge ok">⏱ {schedLabel}</span>
                            )}
                            {t.schedule?.lastAutoError && (
                              <span className="badge fail">⚠ 定时巡检异常</span>
                            )}
                          </div>
                          <span className="muted small">
                            {modeLabel(t.mode)} · {t.account || '全部账号'} · {t.platforms.join(' / ')} · 近 {t.days} 天 ·{' '}
                            {t.deep ? '标准精读' : '速览'}
                          </span>
                          {(t.schedule?.lastAutoRunAt || t.schedule?.lastAutoError) && (
                            <div className="stack tight small">
                              {t.schedule.lastAutoRunAt && (
                                <span className="muted">
                                  上次自动运行：{stamp(t.schedule.lastAutoRunAt)}
                                </span>
                              )}
                              {t.schedule.lastAutoError && (
                                <span className="error-inline" role="alert">
                                  ⚠ 自动巡检失败：{t.schedule.lastAutoError}
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                        <div className="row wrap" style={{ flexShrink: 0 }}>
                          <button
                            type="button"
                            className="btn primary small"
                            disabled={t.paused}
                            onClick={() => void startStream({ action: 'run', id: t.id })}
                          >
                            立即运行
                          </button>
                          <button
                            type="button"
                            className="btn small"
                            onClick={() => openEditWatchForm(t)}
                          >
                            编辑
                          </button>
                          <button
                            type="button"
                            className="btn small"
                            onClick={() => {
                              const nextQuery: Query = {
                                topic: t.topic,
                                account: t.account,
                                days: t.days,
                                deep: t.deep,
                                platforms: t.platforms,
                                mode: t.mode ?? 'video_topics',
                              };
                              edit(nextQuery);
                              setComposerOpen(true);
                              if (needsYoutubeChannelIdHint(nextQuery.platforms, nextQuery.account)) {
                                setAdvancedOpen(true);
                              }
                              show(1);
                            }}
                          >
                            复用条件
                          </button>
                          <button
                            type="button"
                            className="btn small"
                            onClick={() => void act({ action: 'toggle', id: t.id })}
                          >
                            {t.paused ? '恢复' : '暂停'}
                          </button>
                          <button
                            type="button"
                            className="btn small ghost"
                            onClick={() => {
                              if (window.confirm('移除该监控？')) {
                                if (editingWatchId === t.id) {
                                  setWatchFormOpen(false);
                                  setEditingWatchId(null);
                                }
                                void act({ action: 'remove', id: t.id });
                              }
                            }}
                          >
                            移除
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {tab === 3 && (
            <section className="card stack">
              <p className="muted small">保留最近 30 份报告，打开时还原对应研究条件。</p>
              {!s.history.length ? (
                <p className="muted">暂无研究历史。</p>
              ) : (
                <div className="intelDivideList">
                  {s.history.map((x) => (
                    <div key={x.id} className="intelDivideItem">
                      <div className="intelFindingBody">
                        <div className="row wrap" style={{ gap: 8 }}>
                          <strong>{x.topic} {x.account}</strong>
                          {x.analysis?.status === 'ai' && (
                            <span className="badge ok">{x.analysis.topics.length} 个 AI 选题</span>
                          )}
                        </div>
                        <span className="muted small">
                          {modeLabel(x.analysis?.mode ?? x.mode)} · {stamp(x.at)} · {x.hits.length} 条资料 ·{' '}
                          {x.platforms.join(' / ')} · 近 {x.days} 天
                        </span>
                      </div>
                      <button
                        className="btn small"
                        style={{ flexShrink: 0 }}
                        onClick={() => {
                          const nextQuery: Query = {
                            topic: x.topic,
                            account: x.account,
                            days: x.days,
                            deep: x.deep,
                            platforms: x.platforms,
                            mode: x.mode ?? 'video_topics',
                          };
                          select(x.id);
                          edit(nextQuery);
                          if (needsYoutubeChannelIdHint(nextQuery.platforms, nextQuery.account)) {
                            setAdvancedOpen(true);
                          }
                          focus('');
                          show(1);
                        }}
                      >
                        打开报告
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          {tab === 4 && <Library s={s} remove={(target) => void act({ action: 'unsave', ...target })} />}

          {tab === 5 && (
            <>
              <form
                className="card stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  feedback([fields]);
                }}
              >
                <div className="intelSectionHead">
                  <h2>已发布作品表现</h2>
                  <span className="muted small">同一网址覆盖更新，主题与选题库一致时参与排序</span>
                </div>
                <div className="form-grid cols-3">
                  {['主题', '平台', '发布日期', '作品网址', '播放量', '点赞数'].map((label, i) => (
                    <Field key={label} size="full" label={label}>
                      <input
                        required
                        type={['text', 'text', 'date', 'url', 'number', 'number'][i]}
                        min={i > 3 ? 0 : undefined}
                        value={fields[i]}
                        onChange={(e) => fill(fields.map((x, j) => (i === j ? e.target.value : x)))}
                      />
                    </Field>
                  ))}
                </div>
                <div className="row wrap" style={{ justifyContent: 'space-between' }}>
                  <small className="muted">请勿填写私密链接。</small>
                  <button className="btn primary">记录表现</button>
                </div>
              </form>

              <details className="card stack tight">
                <summary>从表格批量导入</summary>
                <p className="small muted">
                  按「主题、平台、发布日期、作品网址、播放量、点赞数」六列粘贴，制表符分隔，无表头，日期 YYYY-MM-DD（每次最多 200 行）。
                </p>
                <Field size="full" label="批量数据">
                  <textarea rows={4} value={raw} onChange={(e) => write(e.target.value)} />
                </Field>
                <div>
                  <button
                    type="button"
                    className="btn small"
                    disabled={!raw.trim()}
                    onClick={() => {
                      const parsed = parseFeedbackBulkLines(raw);
                      if (!parsed.ok) {
                        fail(parsed.error);
                        return;
                      }
                      void act({ action: 'feedback', rows: parsed.rows });
                    }}
                  >
                    导入
                  </button>
                </div>
              </details>

              <section className="card stack">
                <div className="intelSectionHead">
                  <h2>主题复盘</h2>
                  <span className="muted small">点赞率 = 总点赞 / 总播放（跨平台合并）</span>
                </div>
                {!s.review.length ? (
                  <p className="muted small">尚未录入作品。</p>
                ) : (
                  <div style={{ overflowX: 'auto' }}>
                    <table className="table compact">
                      <thead>
                        <tr>
                          <th>主题</th>
                          <th>作品数</th>
                          <th>总播放</th>
                          <th>总点赞</th>
                          <th>合并点赞率</th>
                          <th />
                        </tr>
                      </thead>
                      <tbody>
                        {s.review.map((x) => (
                          <tr key={x.topic}>
                            <td><strong>{x.topic}</strong></td>
                            <td className="intelNum">{x.count}</td>
                            <td className="intelNum">{x.views}</td>
                            <td className="intelNum">{x.likes}</td>
                            <td className="intelNum">{pct(x.rate)}</td>
                            <td style={{ textAlign: 'right' }}>
                              <button
                                className="btn small"
                                onClick={() => {
                                  edit({ ...blank, topic: x.topic });
                                  setComposerOpen(true);
                                  show(1);
                                }}
                              >
                                研究同主题
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              {s.results.length > 0 && (
                <section className="card stack">
                  <h2>已录入作品明细（{s.results.length}）</h2>
                  <div style={{ overflowX: 'auto' }}>
                    <table className="table compact">
                      <thead>
                        <tr>
                          <th>日期</th>
                          <th>平台</th>
                          <th>主题</th>
                          <th>播放</th>
                          <th>点赞</th>
                          <th>链接</th>
                        </tr>
                      </thead>
                      <tbody>
                        {s.results.map((x) => (
                          <tr key={x.url}>
                            <td className="intelNum">{x.date}</td>
                            <td>{x.platform}</td>
                            <td>{x.topic}</td>
                            <td className="intelNum">{x.views}</td>
                            <td className="intelNum">{x.likes}</td>
                            <td>
                              <a target="_blank" rel="noreferrer" href={x.url}>
                                查看原文
                              </a>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              )}
            </>
          )}
        </fieldset>
      )}
    </div>
  );
}
