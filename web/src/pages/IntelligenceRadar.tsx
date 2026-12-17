import { useEffect, useMemo, useState } from 'react';
import { AGENT_BASE } from '../agent-api';
import { ErrorBox, Field } from '../components/ui';
import { go, href } from '../hooks';
import { stashIntelDraft } from '../intelligence-handoff';
import {
  RADAR_SOURCE_OPTIONS,
  parseOptionalCount,
  parseRadarBulkLines,
  radarSourceLabel,
  resolveActiveTextModel,
  validateCustomTrackDraft,
  type BuiltinRadarTrack,
  type CustomRadarTrack,
  type RadarIngestItemInput,
  type RadarScheduleConfig,
  type RadarSourceKind,
  type RadarTrack,
} from '../intelligence-utils';
import { modelApi, type ModelSettingsView } from '../model-api';
import { sessionResponse } from '../session';

export type {
  BuiltinRadarTrack,
  CustomRadarTrack,
  RadarScheduleConfig,
  RadarSourceKind,
  RadarTrack,
};

export type RadarWindowStage = 'early_window' | 'breaking_out' | 'mainstream';

export interface RadarItem {
  id: string;
  track: RadarTrack;
  source: string;
  title: string;
  url: string;
  author?: string;
  date: string;
  scoreLabel: string;
  scoreValue: number;
  delta?: number;
  deltaLabel?: string;
  isNew?: boolean;
  outlierScore?: number;
  summary?: string;
  external?: boolean;
}

export interface RadarCluster {
  id: string;
  title: string;
  whyHot: string;
  videoAngle: string;
  stage: RadarWindowStage;
  signals: string[];
  researchPrompt: string;
  itemIds: string[];
}

export interface RadarSourceStatus {
  source: string;
  count: number;
  error: string;
}

export interface RadarSnapshot {
  track: RadarTrack;
  updatedAt: string;
  previousAt?: string;
  analysisStatus: 'ai' | 'fallback';
  fallbackReason?: string;
  clusters: RadarCluster[];
  items: RadarItem[];
  sources: RadarSourceStatus[];
}

export interface RadarState {
  snapshots: Partial<Record<RadarTrack, RadarSnapshot>>;
  externalItems: RadarItem[];
  customTracks?: CustomRadarTrack[];
  schedule?: RadarScheduleConfig;
}

export interface IntelligenceRadarProps {
  onDeepResearch: (prompt: string, mode: 'video_topics' | 'industry_brief') => void;
  vlogs?: Array<{ id: string; title: string }>;
  reloadKey?: number;
}

interface TrackMeta {
  id: RadarTrack;
  label: string;
  shortDesc: string;
  monitorDesc: string;
  custom?: CustomRadarTrack;
}

const BUILTIN_TRACKS: TrackMeta[] = [
  {
    id: 'ai_opensource',
    label: 'AI 与开源科技',
    shortDesc: '开源飙升项目 · 前沿模型论文 · 科技热门信号',
    monitorDesc:
      '自动聚合 GitHub 飙升、Hacker News、Hugging Face 与 B站热门（科技/知识）公开飙升信号，并融合你导入的抖音/视频号/小红书/YouTube 爆款样本，识别信息差最大的早期选题窗口。',
  },
  {
    id: 'business_global',
    label: '商业与出海',
    shortDesc: '创业与产品发布 · 商业工具 · 出海财经信号',
    monitorDesc:
      '自动聚合 HN Show HN（创业与产品）、GitHub 商业工具、Google 新闻商业出海与 B站商业财经飙升信号，并融合你导入的社媒爆款样本，提炼高传播商业案例与可拍视频切入角度。',
  },
];

const STAGE_META: Record<RadarWindowStage, { label: string; cls: string }> = {
  early_window: { label: '早期窗口（信息差大）', cls: 'radarStageEarly' },
  breaking_out: { label: '正在出圈', cls: 'radarStageBreaking' },
  mainstream: { label: '全网热议', cls: 'radarStageMainstream' },
};

const EXTERNAL_PLATFORMS = ['抖音', '视频号', '小红书', 'YouTube', 'TikTok', 'B站', 'X'];
const DEFAULT_CUSTOM_SOURCES: RadarSourceKind[] = ['bing_news', 'google_news', 'github'];

const stamp = (s?: string) => {
  if (!s) return '';
  const ts = Date.parse(s);
  if (Number.isNaN(ts)) return s;
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
};

const formatOutlier = (n: number) => `${n.toFixed(1)}× 爆款倍率`;

function buildItemResearchPrompt(item: RadarItem): string {
  const base = `深挖「${item.title}」（来源：${item.source}），分析近期走红原因、关键事实与适合短视频切入的角度`;
  return base.slice(0, 240);
}

async function radarRequest(
  path = '',
  body?: object,
  timeoutMs = 30000,
  method: 'GET' | 'POST' | 'DELETE' = body ? 'POST' : 'GET',
): Promise<RadarState> {
  const res = await fetch(`${AGENT_BASE}/api/intelligence/radar${path}`, {
    method,
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
    ...(body && {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  sessionResponse(res.status);
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    // 忽略非 JSON 错误体
  }
  if (!res.ok) {
    const rawMsg =
      data && typeof data === 'object' && 'message' in data
        ? (data as { message?: unknown }).message
        : undefined;
    const msg =
      typeof rawMsg === 'string'
        ? rawMsg
        : Array.isArray(rawMsg)
          ? rawMsg.filter((x): x is string => typeof x === 'string').join('；')
          : '热点雷达服务暂不可用';
    throw new Error(msg || '热点雷达服务暂不可用');
  }
  return data as RadarState;
}

export function IntelligenceRadar({ onDeepResearch, vlogs, reloadKey = 0 }: IntelligenceRadarProps) {
  const [state, setState] = useState<RadarState | null>(null);
  const [track, setTrack] = useState<RadarTrack>('ai_opensource');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [ingestOpen, setIngestOpen] = useState(false);
  const [ingestError, setIngestError] = useState('');
  const [sourceFilter, setSourceFilter] = useState('');
  const [targetVlog, setTargetVlog] = useState('');

  // 文字模型状态
  const [modelView, setModelView] = useState<ModelSettingsView | null>(null);
  const [modelLoading, setModelLoading] = useState(true);
  const [modelError, setModelError] = useState(false);

  // 自定义赛道表单
  const [trackFormOpen, setTrackFormOpen] = useState(false);
  const [editingTrackId, setEditingTrackId] = useState<string | null>(null);
  const [trackLabel, setTrackLabel] = useState('');
  const [trackShortDesc, setTrackShortDesc] = useState('');
  const [trackKeywordsRaw, setTrackKeywordsRaw] = useState('');
  const [trackSources, setTrackSources] = useState<RadarSourceKind[]>(DEFAULT_CUSTOM_SOURCES);
  const [trackError, setTrackError] = useState('');
  const [trackBusy, setTrackBusy] = useState(false);

  // 定时巡检面板
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [schedEnabled, setSchedEnabled] = useState(false);
  const [schedInterval, setSchedInterval] = useState<6 | 12 | 24>(12);
  const [schedTracks, setSchedTracks] = useState<string[]>([]);
  const [schedBusy, setSchedBusy] = useState(false);
  const [schedError, setSchedError] = useState('');
  const [schedNotice, setSchedNotice] = useState('');

  // 单条外部爆款导入表单
  const [extTitle, setExtTitle] = useState('');
  const [extPlatform, setExtPlatform] = useState(EXTERNAL_PLATFORMS[0]);
  const [extUrl, setExtUrl] = useState('');
  const [extViews, setExtViews] = useState('');
  const [extLikes, setExtLikes] = useState('');
  const [extFollowers, setExtFollowers] = useState('');
  const [bulkRaw, setBulkRaw] = useState('');

  function syncScheduleDraft(schedule?: RadarScheduleConfig) {
    setSchedEnabled(schedule?.enabled ?? false);
    setSchedInterval(schedule?.intervalHours ?? 12);
    setSchedTracks(schedule?.tracks ?? []);
  }

  function loadAll() {
    let active = true;
    setLoading(true);
    setError('');
    radarRequest()
      .then((next) => {
        if (!active) return;
        setState(next);
        syncScheduleDraft(next.schedule);
      })
      .catch((e: Error) => {
        if (active) setError(e.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });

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
  }

  useEffect(() => {
    return loadAll();
  }, [reloadKey]);

  const trackOptions = useMemo<TrackMeta[]>(() => {
    const custom = (state?.customTracks ?? []).map((ct) => ({
      id: ct.id,
      label: ct.label,
      shortDesc: ct.shortDesc || `关键词：${ct.keywords.join(' · ')}`,
      monitorDesc:
        ct.shortDesc ||
        `围绕「${ct.keywords.join('、')}」定向扫描 ${ct.sources.map(radarSourceLabel).join('、')} 公开飙升信号，并融合手动导入的外部爆款。`,
      custom: ct,
    }));
    return [...BUILTIN_TRACKS, ...custom];
  }, [state?.customTracks]);

  const currentTrackMeta = trackOptions.find((t) => t.id === track) ?? trackOptions[0];
  const activeTrackId = currentTrackMeta.id;
  const activeCustomTrack = currentTrackMeta.custom;
  const snapshot = state?.snapshots?.[activeTrackId];
  const modelSummary = resolveActiveTextModel(modelView, {
    loading: modelLoading,
    error: modelError,
  });

  useEffect(() => {
    if (track !== activeTrackId) {
      setTrack(activeTrackId);
    }
  }, [track, activeTrackId]);

  const trackExternalItems = useMemo(
    () => (state?.externalItems ?? []).filter((item) => item.track === activeTrackId),
    [state, activeTrackId],
  );

  const itemById = useMemo(() => {
    const map = new Map<string, RadarItem>();
    for (const item of state?.externalItems ?? []) map.set(item.id, item);
    for (const item of snapshot?.items ?? []) map.set(item.id, item);
    return map;
  }, [snapshot, state]);

  const sourceCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of snapshot?.items ?? []) {
      counts.set(item.source, (counts.get(item.source) ?? 0) + 1);
    }
    return [...counts.entries()];
  }, [snapshot]);

  const activeSourceFilter =
    sourceFilter && sourceCounts.some(([src]) => src === sourceFilter) ? sourceFilter : '';

  const filteredItems = useMemo(() => {
    const list = snapshot?.items ?? [];
    if (!activeSourceFilter) return list;
    return list.filter((item) => item.source === activeSourceFilter);
  }, [snapshot, activeSourceFilter]);

  const newCount = useMemo(
    () => (snapshot?.items ?? []).filter((item) => item.isNew).length,
    [snapshot],
  );

  const busy = refreshing || submitting || trackBusy || schedBusy;

  async function handleRefresh() {
    setRefreshing(true);
    setError('');
    try {
      const next = await radarRequest('/refresh', { track: activeTrackId }, 120000);
      setState(next);
      setSourceFilter('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRefreshing(false);
    }
  }

  function openNewTrackForm() {
    setEditingTrackId(null);
    setTrackLabel('');
    setTrackShortDesc('');
    setTrackKeywordsRaw('');
    setTrackSources(DEFAULT_CUSTOM_SOURCES);
    setTrackError('');
    setTrackFormOpen(true);
  }

  function openEditTrackForm(ct: CustomRadarTrack) {
    setEditingTrackId(ct.id);
    setTrackLabel(ct.label);
    setTrackShortDesc(ct.shortDesc);
    setTrackKeywordsRaw(ct.keywords.join('，'));
    setTrackSources(ct.sources);
    setTrackError('');
    setTrackFormOpen(true);
  }

  async function handleSaveCustomTrack(e: React.FormEvent) {
    e.preventDefault();
    const check = validateCustomTrackDraft({
      ...(editingTrackId ? { id: editingTrackId } : {}),
      label: trackLabel,
      shortDesc: trackShortDesc,
      keywordsRaw: trackKeywordsRaw,
      sources: trackSources,
    });
    if (!check.ok) {
      setTrackError(check.error);
      return;
    }

    setTrackBusy(true);
    setTrackError('');
    setError('');
    try {
      const prevIds = new Set((state?.customTracks ?? []).map((t) => t.id));
      const next = await radarRequest('/tracks', check.payload);
      setState(next);
      syncScheduleDraft(next.schedule);
      if (editingTrackId) {
        setTrack(editingTrackId);
      } else {
        const created = (next.customTracks ?? []).find((t) => !prevIds.has(t.id));
        if (created) setTrack(created.id);
      }
      setSourceFilter('');
      setTrackFormOpen(false);
      setEditingTrackId(null);
    } catch (e) {
      setTrackError((e as Error).message);
    } finally {
      setTrackBusy(false);
    }
  }

  async function handleDeleteCustomTrack(ct: CustomRadarTrack) {
    if (!window.confirm(`确认删除自定义赛道「${ct.label}」？相关快照与已导入外部爆款也会一并清理。`)) {
      return;
    }
    setTrackBusy(true);
    setTrackError('');
    setError('');
    try {
      const next = await radarRequest(
        `/tracks/${encodeURIComponent(ct.id)}`,
        undefined,
        30000,
        'DELETE',
      );
      setState(next);
      syncScheduleDraft(next.schedule);
      if (activeTrackId === ct.id) {
        setTrack('ai_opensource');
        setSourceFilter('');
      }
      if (editingTrackId === ct.id) {
        setTrackFormOpen(false);
        setEditingTrackId(null);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setTrackBusy(false);
    }
  }

  async function handleSaveSchedule(e: React.FormEvent) {
    e.preventDefault();
    setSchedError('');
    setSchedNotice('');
    if (schedEnabled && !schedTracks.length) {
      setSchedError('开启自动巡检时请至少勾选 1 条巡检赛道。');
      return;
    }
    setSchedBusy(true);
    try {
      const next = await radarRequest('/schedule', {
        enabled: schedEnabled,
        intervalHours: schedInterval,
        tracks: schedTracks,
      });
      setState(next);
      syncScheduleDraft(next.schedule);
      setSchedNotice('定时巡检设置已保存。');
    } catch (e) {
      setSchedError((e as Error).message);
    } finally {
      setSchedBusy(false);
    }
  }

  async function submitIngest(items: RadarIngestItemInput[], clearMode: 'single' | 'bulk') {
    setSubmitting(true);
    setIngestError('');
    setError('');
    try {
      const next = await radarRequest('/ingest', { items });
      setState(next);
      if (clearMode === 'single') {
        setExtTitle('');
        setExtUrl('');
        setExtViews('');
        setExtLikes('');
        setExtFollowers('');
      } else {
        setBulkRaw('');
      }
    } catch (e) {
      setIngestError((e as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  function handleSingleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const title = extTitle.trim();
    const url = extUrl.trim();
    const platform = extPlatform.trim();
    if (!title || !url || !platform) {
      setIngestError('请填写标题、平台和链接。');
      return;
    }
    const item: RadarIngestItemInput = {
      title,
      url,
      platform,
      track: activeTrackId,
    };
    const views = parseOptionalCount(extViews);
    const likes = parseOptionalCount(extLikes);
    const followers = parseOptionalCount(extFollowers);
    if (views !== undefined) item.views = views;
    if (likes !== undefined) item.likes = likes;
    if (followers !== undefined) item.followers = followers;
    void submitIngest([item], 'single');
  }

  function handleBulkSubmit() {
    const parsed = parseRadarBulkLines(bulkRaw, activeTrackId);
    if (!parsed.ok) {
      setIngestError(parsed.error);
      return;
    }
    void submitIngest(parsed.items, 'bulk');
  }

  async function handleRemoveExternal(id: string) {
    setSubmitting(true);
    setIngestError('');
    setError('');
    try {
      const next = await radarRequest('/remove-external', { id });
      setState(next);
    } catch (e) {
      setIngestError((e as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="stack">
      {/* 顶部控制栏 */}
      <section className="card stack tight">
        <div className="intelModelBar">
          <span className={`intelModelStatus ${modelSummary.configured ? 'ok' : 'warn'}`}>
            <span className="dot" aria-hidden="true" />
            <span>{modelSummary.text}</span>
          </span>
          <a className="btn xs ghost" href={href('models')}>
            切换模型
          </a>
        </div>

        <div className="intelSectionHead">
          <div className="radarTrackBar">
            <div className="intelModeSeg" role="group" aria-label="雷达赛道">
              {trackOptions.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={activeTrackId === opt.id ? 'on' : ''}
                  disabled={refreshing}
                  onClick={() => {
                    setTrack(opt.id);
                    setSourceFilter('');
                    setIngestError('');
                  }}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="btn small"
              disabled={busy}
              onClick={() => {
                if (trackFormOpen && !editingTrackId) setTrackFormOpen(false);
                else openNewTrackForm();
              }}
            >
              {trackFormOpen && !editingTrackId ? '收起赛道表单' : '+ 自定义赛道'}
            </button>
          </div>

          <div className="row wrap">
            <button
              type="button"
              className={`btn small ${scheduleOpen ? '' : 'ghost'}`}
              disabled={refreshing}
              onClick={() => {
                setScheduleOpen((v) => !v);
                setSchedError('');
                setSchedNotice('');
              }}
            >
              {state?.schedule?.enabled
                ? `定时巡检 · 每 ${state.schedule.intervalHours}h`
                : '定时巡检'}
            </button>
            <button
              type="button"
              className={`btn small ${ingestOpen ? '' : 'ghost'}`}
              disabled={refreshing}
              onClick={() => {
                setIngestOpen((v) => !v);
                setIngestError('');
              }}
            >
              {ingestOpen
                ? '收起外部爆款'
                : `导入外部爆款${trackExternalItems.length ? ` (${trackExternalItems.length})` : ''}`}
            </button>
            <button
              type="button"
              className="btn primary small"
              disabled={busy}
              onClick={() => void handleRefresh()}
            >
              {refreshing ? '扫描聚合中…' : '刷新今日雷达'}
            </button>
          </div>
        </div>

        <div className="intelRow small">
          <div className="row wrap" style={{ gap: '6px 10px' }}>
            <span className="muted">
              {snapshot ? `最近扫描：${stamp(snapshot.updatedAt)}` : currentTrackMeta.shortDesc}
            </span>
            {activeCustomTrack && (
              <>
                {activeCustomTrack.keywords.map((kw) => (
                  <span key={kw} className="chip">{kw}</span>
                ))}
                <span className="muted">
                  信号源：{activeCustomTrack.sources.map(radarSourceLabel).join(' / ')}
                </span>
              </>
            )}
          </div>
          {activeCustomTrack && (
            <div className="row wrap" style={{ flexShrink: 0 }}>
              <button
                type="button"
                className="btn xs"
                disabled={busy}
                onClick={() => openEditTrackForm(activeCustomTrack)}
              >
                编辑赛道
              </button>
              <button
                type="button"
                className="btn xs danger ghost"
                disabled={busy}
                onClick={() => void handleDeleteCustomTrack(activeCustomTrack)}
              >
                删除赛道
              </button>
            </div>
          )}
        </div>

        {refreshing && (
          <div className="row small muted" role="status" style={{ gap: 8 }}>
            <span className="pulse" />
            <span>正在抓取「{currentTrackMeta.label}」公开飙升榜并执行 AI 话题聚类，请稍候…</span>
          </div>
        )}
      </section>

      {error && (
        <ErrorBox
          error={error}
          onRetry={loading || !state ? () => void loadAll() : () => void handleRefresh()}
        />
      )}

      {/* 可折叠：新建 / 编辑自定义赛道 */}
      {trackFormOpen && (
        <section className="card stack">
          <div className="intelSectionHead">
            <div>
              <h2 style={{ marginBottom: 2 }}>
                {editingTrackId ? '编辑自定义赛道' : '新建自定义雷达赛道'}
              </h2>
              <span className="muted small">
                配置你的垂直主题关键词与公开信号源（最多支持 10 条自定义赛道）。
              </span>
            </div>
            <button
              type="button"
              className="btn small ghost"
              disabled={trackBusy}
              onClick={() => {
                setTrackFormOpen(false);
                setEditingTrackId(null);
                setTrackError('');
              }}
            >
              取消
            </button>
          </div>

          {trackError && <div className="intelErrorNotice" role="alert">✕ {trackError}</div>}

          <form className="stack" onSubmit={(e) => void handleSaveCustomTrack(e)}>
            <div className="form-row">
              <Field size="md" label="赛道名称" hint="2~24 字">
                <input
                  required
                  minLength={2}
                  maxLength={24}
                  placeholder="例如：具身智能与机器人"
                  value={trackLabel}
                  disabled={trackBusy}
                  onChange={(e) => setTrackLabel(e.target.value)}
                />
              </Field>
              <Field size="md" label="简短描述" hint="选填，不超过 80 字">
                <input
                  maxLength={80}
                  placeholder="例如：跟踪国内外机器人产品发布与开源动态"
                  value={trackShortDesc}
                  disabled={trackBusy}
                  onChange={(e) => setTrackShortDesc(e.target.value)}
                />
              </Field>
              <Field size="lg" label="监控关键词" hint="逗号、顿号或换行分隔，1~8 条">
                <input
                  required
                  placeholder="例如：具身智能, 人形机器人, VLA, Unitree"
                  value={trackKeywordsRaw}
                  disabled={trackBusy}
                  onChange={(e) => setTrackKeywordsRaw(e.target.value)}
                />
              </Field>
            </div>

            <div className="stack tight">
              <span className="field-label">信号源（至少选 1 项）</span>
              <div className="intelPillGroup">
                {RADAR_SOURCE_OPTIONS.map((opt) => {
                  const active = trackSources.includes(opt.id);
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      className="intelPill"
                      aria-pressed={active}
                      disabled={trackBusy}
                      onClick={() =>
                        setTrackSources((prev) =>
                          prev.includes(opt.id)
                            ? prev.filter((item) => item !== opt.id)
                            : [...prev, opt.id],
                        )
                      }
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="row wrap">
              <button type="submit" className="btn primary small" disabled={trackBusy}>
                {trackBusy ? '保存中…' : editingTrackId ? '保存赛道修改' : '创建自定义赛道'}
              </button>
              {editingTrackId && (
                <button
                  type="button"
                  className="btn small danger ghost"
                  disabled={trackBusy}
                  onClick={() => {
                    const target = state?.customTracks?.find((t) => t.id === editingTrackId);
                    if (target) void handleDeleteCustomTrack(target);
                  }}
                >
                  删除该赛道
                </button>
              )}
            </div>
          </form>
        </section>
      )}

      {/* 可折叠：雷达定时巡检配置 */}
      {scheduleOpen && (
        <section className="card stack">
          <div className="intelSectionHead">
            <div>
              <h2 style={{ marginBottom: 2 }}>雷达自动定时巡检</h2>
              <span className="muted small">
                开启后，后台将按所选时间间隔自动扫描勾选的雷达赛道并更新趋势聚类快照。
              </span>
            </div>
            <button
              type="button"
              className="btn small ghost"
              disabled={schedBusy}
              onClick={() => setScheduleOpen(false)}
            >
              收起
            </button>
          </div>

          {schedError && <div className="intelErrorNotice" role="alert">✕ {schedError}</div>}
          {schedNotice && <div className="intelSuccessNotice" role="status">✓ {schedNotice}</div>}

          {state?.schedule?.lastAutoError && (
            <div className="intelWarnNotice" role="alert">
              <span>
                <span className="intelWarnNoticeStrong">⚠ 上次自动巡检异常：</span>
                {state.schedule.lastAutoError}
              </span>
            </div>
          )}

          <form className="stack" onSubmit={(e) => void handleSaveSchedule(e)}>
            <div className="form-row">
              <label className="check-opt">
                <input
                  type="checkbox"
                  checked={schedEnabled}
                  disabled={schedBusy}
                  onChange={(e) => setSchedEnabled(e.target.checked)}
                />
                <span>开启雷达自动定时巡检</span>
              </label>

              <Field size="sm" label="巡检间隔">
                <select
                  aria-label="雷达巡检间隔"
                  value={schedInterval}
                  disabled={schedBusy}
                  onChange={(e) => setSchedInterval(Number(e.target.value) as 6 | 12 | 24)}
                >
                  <option value={6}>每 6 小时</option>
                  <option value={12}>每 12 小时</option>
                  <option value={24}>每 24 小时</option>
                </select>
              </Field>
            </div>

            <div className="stack tight">
              <span className="field-label">勾选需要定时巡检的赛道</span>
              <div className="intelPillGroup">
                {trackOptions.map((opt) => {
                  const selected = schedTracks.includes(opt.id);
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      className="intelPill"
                      aria-pressed={selected}
                      disabled={schedBusy}
                      onClick={() =>
                        setSchedTracks((prev) =>
                          prev.includes(opt.id)
                            ? prev.filter((item) => item !== opt.id)
                            : [...prev, opt.id],
                        )
                      }
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="intelRow">
              <span className="muted small">
                {state?.schedule?.lastAutoRunAt
                  ? `上次自动运行：${stamp(state.schedule.lastAutoRunAt)}`
                  : '尚未触发过自动巡检'}
              </span>
              <button type="submit" className="btn primary small" disabled={schedBusy}>
                {schedBusy ? '保存中…' : '保存巡检设置'}
              </button>
            </div>
          </form>
        </section>
      )}

      {/* 可折叠：导入外部爆款 */}
      {ingestOpen && (
        <section className="card stack">
          <div className="intelSectionHead">
            <div>
              <h2 style={{ marginBottom: 2 }}>导入外部爆款（{currentTrackMeta.label}）</h2>
              <span className="muted small">
                录入抖音、视频号、小红书、YouTube 等平台高热内容；填写播放量与粉丝数可自动计算爆款倍率，参与下次雷达聚类。
              </span>
            </div>
          </div>

          {ingestError && <div className="error-inline" role="alert">✕ {ingestError}</div>}

          <form className="form-row" onSubmit={handleSingleSubmit}>
            <Field size="md" label="标题">
              <input
                required
                maxLength={200}
                placeholder="爆款视频或图文标题"
                value={extTitle}
                disabled={busy}
                onChange={(e) => setExtTitle(e.target.value)}
              />
            </Field>
            <Field size="xs" label="平台">
              <select
                aria-label="外部平台"
                value={extPlatform}
                disabled={busy}
                onChange={(e) => setExtPlatform(e.target.value)}
              >
                {EXTERNAL_PLATFORMS.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </Field>
            <Field size="md" label="链接">
              <input
                required
                type="url"
                placeholder="https://..."
                value={extUrl}
                disabled={busy}
                onChange={(e) => setExtUrl(e.target.value)}
              />
            </Field>
            <Field size="xs" label="播放量">
              <input
                type="number"
                min={0}
                placeholder="选填"
                value={extViews}
                disabled={busy}
                onChange={(e) => setExtViews(e.target.value)}
              />
            </Field>
            <Field size="xs" label="点赞数">
              <input
                type="number"
                min={0}
                placeholder="选填"
                value={extLikes}
                disabled={busy}
                onChange={(e) => setExtLikes(e.target.value)}
              />
            </Field>
            <Field size="xs" label="粉丝数">
              <input
                type="number"
                min={0}
                placeholder="算倍率"
                value={extFollowers}
                disabled={busy}
                onChange={(e) => setExtFollowers(e.target.value)}
              />
            </Field>
            <button type="submit" className="btn primary" disabled={busy}>
              {submitting ? '导入中…' : '添加条目'}
            </button>
          </form>

          <details>
            <summary className="small muted">批量粘贴导入（Tab 分隔）</summary>
            <div className="stack tight" style={{ marginTop: 8 }}>
              <p className="small muted">
                按「标题\t平台\t网址\t播放量\t点赞数\t粉丝数」顺序粘贴（无表头，后三列可留空），自动归入「{currentTrackMeta.label}」。
              </p>
              <Field size="full" label="批量数据">
                <textarea
                  rows={4}
                  placeholder={'示例：\n开源新 Agent 框架实测\t抖音\thttps://example.com/v/1\t250000\t18000\t12000'}
                  value={bulkRaw}
                  disabled={busy}
                  onChange={(e) => setBulkRaw(e.target.value)}
                />
              </Field>
              <div>
                <button
                  type="button"
                  className="btn small"
                  disabled={busy || !bulkRaw.trim()}
                  onClick={handleBulkSubmit}
                >
                  批量导入
                </button>
              </div>
            </div>
          </details>

          <div className="stack tight">
            <div className="intelRow">
              <span className="field-label">
                当前赛道已导入（{trackExternalItems.length} 条）
              </span>
              {trackExternalItems.length > 0 && (
                <span className="muted small">点击上方「刷新今日雷达」即可纳入 AI 话题聚类</span>
              )}
            </div>
            {trackExternalItems.length === 0 ? (
              <p className="muted small">当前赛道尚无手动导入的外部爆款。</p>
            ) : (
              <div className="intelDivideList">
                {trackExternalItems.map((item) => (
                  <div className="intelDivideItem" key={item.id}>
                    <div className="intelSource">
                      <div className="row wrap small muted" style={{ gap: '6px 8px' }}>
                        <span className="chip">{item.source}</span>
                        {item.scoreLabel && <span className="intelNum">{item.scoreLabel}</span>}
                        {item.outlierScore !== undefined && item.outlierScore > 0 && (
                          <span className="radarOutlier">{formatOutlier(item.outlierScore)}</span>
                        )}
                        {item.date && <span>{stamp(item.date)}</span>}
                      </div>
                      <a href={item.url} target="_blank" rel="noreferrer">
                        {item.title}
                      </a>
                    </div>
                    <button
                      type="button"
                      className="btn small ghost"
                      style={{ flexShrink: 0 }}
                      disabled={busy}
                      onClick={() => void handleRemoveExternal(item.id)}
                    >
                      移除
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      )}

      {/* 初次加载中 */}
      {loading && !state ? (
        <section className="card">
          <p className="muted small" role="status">正在加载热点雷达快照…</p>
        </section>
      ) : !state ? null : !snapshot ? (
        /* 空态：当前赛道尚未扫描 */
        <section className="card radarEmpty">
          <div className="stack tight" style={{ maxWidth: 560, alignItems: 'center' }}>
            <h2 style={{ margin: 0 }}>{currentTrackMeta.label} · 0→1 趋势雷达</h2>
            <p className="muted">{currentTrackMeta.monitorDesc}</p>
          </div>
          <button
            type="button"
            className="btn primary"
            disabled={busy}
            onClick={() => void handleRefresh()}
          >
            {refreshing ? '正在扫描今日热点…' : '立即扫描今日热点'}
          </button>
        </section>
      ) : (
        <>
          {/* 概览条：数据源状态、快照对比、降级提示 */}
          <section className="card stack tight">
            <div className="intelSectionHead">
              <div className="row wrap small muted" style={{ gap: '6px 12px' }}>
                <span>
                  共采集 <strong style={{ color: 'var(--text-primary)' }} className="intelNum">{snapshot.items.length}</strong> 条信号
                </span>
                <span>
                  聚出 <strong style={{ color: 'var(--text-primary)' }} className="intelNum">{snapshot.clusters.length}</strong> 个话题簇
                </span>
                {snapshot.previousAt ? (
                  <span>
                    较 {stamp(snapshot.previousAt)} 新上榜 <b className="intelNum">{newCount}</b> 条
                  </span>
                ) : (
                  <span>首次快照（下次刷新后显示增量与新上榜）</span>
                )}
              </div>
              <span className={snapshot.analysisStatus === 'ai' ? 'badge ok' : 'intelBadgeWarn'}>
                {snapshot.analysisStatus === 'ai' ? 'AI 趋势聚类' : '⚠ 降级展示（未完成 AI 聚类）'}
              </span>
            </div>

            {snapshot.sources.length > 0 && (
              <div className="row wrap small" style={{ gap: '6px 8px' }}>
                <span className="muted">信号源：</span>
                {snapshot.sources.map((src) => (
                  <span
                    key={src.source}
                    className={`intelSourcePill ${src.error ? 'is-err' : ''}`}
                    title={src.error || undefined}
                  >
                    {src.source} · {src.error || `${src.count} 条`}
                  </span>
                ))}
              </div>
            )}

            {snapshot.analysisStatus === 'fallback' && (
              <div className="intelFallbackBanner">
                <div className="stack tight">
                  <strong>⚠ 未生成 AI 话题聚类</strong>
                  <span className="small muted">
                    {snapshot.fallbackReason || '当前无法调用文字模型，以下保留已抓取的原始飙升榜与基础分组。'}
                  </span>
                </div>
                <a className="btn small" href={href('models')}>
                  前往模型管理 →
                </a>
              </div>
            )}
          </section>

          {/* 01 爆发话题簇 */}
          <section className="card stack">
            <div className="intelSectionHead">
              <h3 className="intelSectionTitle">
                <span className="intelStepNum">01</span>
                爆发话题簇（{snapshot.clusters.length} 个）
              </h3>
              <label className="intelInlineControl">
                <span>转入目标连载</span>
                <select
                  aria-label="雷达选题转入目标 Vlog 连载"
                  value={targetVlog}
                  onChange={(e) => setTargetVlog(e.target.value)}
                >
                  <option value="">新建角色 Vlog</option>
                  {vlogs?.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.title}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {snapshot.clusters.length === 0 ? (
              <p className="muted small">
                当前快照暂未形成话题簇，可直接浏览下方原始飙升榜，点击「深挖此条」发起 AI 深度研究。
              </p>
            ) : (
              <div className="intelTopicGrid">
                {snapshot.clusters.map((cluster) => {
                  const stageMeta = STAGE_META[cluster.stage] ?? STAGE_META.breaking_out;
                  const evidence = cluster.itemIds
                    .map((id) => itemById.get(id))
                    .filter((item): item is RadarItem => Boolean(item));

                  return (
                    <article className="intelTopicCard" key={cluster.id}>
                      <div className="stack tight">
                        <div className="row wrap" style={{ gap: 6 }}>
                          <span className={`radarStage ${stageMeta.cls}`}>{stageMeta.label}</span>
                          {cluster.signals.map((sig, idx) => (
                            <span className="chip" key={`${cluster.id}-sig-${idx}`}>
                              {sig}
                            </span>
                          ))}
                        </div>
                        <strong style={{ fontSize: 15, lineHeight: 1.4 }}>{cluster.title}</strong>
                      </div>

                      <div className="stack tight small">
                        <p className="radarClusterText">
                          <span className="muted">为什么火：</span>
                          {cluster.whyHot}
                        </p>
                        <div className="intelHookBox">
                          <strong>视频切入：</strong>
                          {cluster.videoAngle}
                        </div>
                      </div>

                      {evidence.length > 0 && (
                        <details>
                          <summary className="small muted">查看关联信号（{evidence.length} 条）</summary>
                          <ul className="radarEvidenceList">
                            {evidence.map((ev) => (
                              <li key={ev.id} className="small">
                                <span className="chip">{ev.source}</span>
                                <a href={ev.url} target="_blank" rel="noreferrer">
                                  {ev.title}
                                </a>
                                {ev.scoreLabel && <span className="muted intelNum">· {ev.scoreLabel}</span>}
                                {ev.deltaLabel && <span className="radarDelta">{ev.deltaLabel}</span>}
                              </li>
                            ))}
                          </ul>
                        </details>
                      )}

                      <div className="intelTopicFoot">
                        <button
                          type="button"
                          className="btn primary small"
                          onClick={() => {
                            const draftId = stashIntelDraft({
                              topic: cluster.title,
                              context: `为什么火：${cluster.whyHot}\n视频切入：${cluster.videoAngle}\n信号：${cluster.signals.join(' · ')}`,
                              sourceUrls: evidence.slice(0, 5).map((ev) => ({
                                title: ev.title,
                                url: ev.url,
                                platform: ev.source,
                              })),
                            });
                            go('explainer', 'new', 'draft', draftId);
                          }}
                        >
                          做口播视频
                        </button>
                        <button
                          type="button"
                          className="btn small"
                          onClick={() =>
                            onDeepResearch(
                              (cluster.researchPrompt || cluster.title).slice(0, 240),
                              'video_topics',
                            )
                          }
                        >
                          深度研究出选题
                        </button>
                        <button
                          type="button"
                          className="btn small"
                          onClick={() => {
                            const draftId = stashIntelDraft({
                              topic: cluster.title,
                              story: `${cluster.whyHot}\n\n切入视角：${cluster.videoAngle}`,
                            });
                            go('vlog', targetVlog || 'new', 'draft', draftId);
                          }}
                        >
                          直接转入 Vlog
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>

          {/* 02 原始飙升榜 */}
          <section className="card stack">
            <div className="intelSectionHead">
              <h3 className="intelSectionTitle">
                <span className="intelStepNum">02</span>
                原始飙升榜（{filteredItems.length} 条）
              </h3>
              {sourceCounts.length > 1 && (
                <div className="intelPillGroup" role="group" aria-label="按来源筛选">
                  <button
                    type="button"
                    className="intelPill"
                    aria-pressed={activeSourceFilter === ''}
                    onClick={() => setSourceFilter('')}
                  >
                    全部 · {snapshot.items.length}
                  </button>
                  {sourceCounts.map(([src, cnt]) => (
                    <button
                      key={src}
                      type="button"
                      className="intelPill"
                      aria-pressed={activeSourceFilter === src}
                      onClick={() => setSourceFilter(activeSourceFilter === src ? '' : src)}
                    >
                      {src} · {cnt}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {filteredItems.length === 0 ? (
              <p className="muted small">当前筛选条件下暂无飙升条目。</p>
            ) : (
              <div className="intelDivideList">
                {filteredItems.map((item, idx) => (
                  <div className="intelDivideItem" key={item.id}>
                    <div className="radarItemLead">
                      <span className={`radarRank ${idx < 3 ? 'is-top' : ''}`}>#{idx + 1}</span>
                      <div className="intelSource">
                        <div className="row wrap small muted" style={{ gap: '6px 8px' }}>
                          <span className="chip">{item.source}</span>
                          {item.external && <span className="chip">外部导入</span>}
                          {item.isNew && <span className="badge ok">新上榜</span>}
                          {item.deltaLabel && <span className="radarDelta">{item.deltaLabel}</span>}
                          {item.outlierScore !== undefined && item.outlierScore > 0 && (
                            <span className="radarOutlier">{formatOutlier(item.outlierScore)}</span>
                          )}
                          <span className="intelNum">
                            {item.scoreLabel}
                            {item.author ? ` · ${item.author}` : ''}
                            {item.date ? ` · ${stamp(item.date)}` : ''}
                          </span>
                        </div>
                        <a href={item.url} target="_blank" rel="noreferrer">
                          {item.title}
                        </a>
                        {item.summary && <p className="intelExcerpt">{item.summary}</p>}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn small"
                      style={{ flexShrink: 0 }}
                      onClick={() => onDeepResearch(buildItemResearchPrompt(item), 'video_topics')}
                    >
                      深挖此条
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
