import { Alert } from 'antd';
import { useCallback, useEffect, useMemo, useState, type DragEvent, type FormEvent } from 'react';
import { useConfirmAction } from '../components/WorkspaceTheme';
import { Empty, ErrorBox, Field, Loading, Tabs } from '../components/ui';
import { explainerApi } from '../explainer-api';
import { FilePickerButton } from '../components/FilePickerButton';
import { PublishCover } from './PublishCover';
import { danceApi } from '../dance-api';
import { go, href, useAsync, useToast } from '../hooks';
import {
  CADENCE_STATUS_LABELS,
  COVER_RATIO_LABELS,
  notifyPublishUpdated,
  PUBLISH_PACK_STATUS_LABELS,
  PUBLISH_PLATFORM_LABELS,
  PUBLISH_PLATFORMS,
  publishApi,
  PublishConflictError,
  REMINDER_STATUS_LABELS,
  SOURCE_KIND_LABELS,
  VARIANT_STATUS_LABELS,
  type PlatformSpecRule,
  type PublishAccountSummary,
  type PublishCalendarItem,
  type PublishCoverRatio,
  type PublishPack,
  type PublishPackStatus,
  type PublishPlatform,
  type PublishPlatformVariant,
  type PublishReminder,
  type PublishReminderStatus,
  type ScheduleConflict,
} from '../publish-api';
import { vlogApi } from '../vlog-api';

function fmtIso(iso?: string): string {
  if (!iso) return '-';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return '-';
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

function toDatetimeLocal(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fromDatetimeLocal(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const d = new Date(trimmed);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function fmtBytes(bytes?: number): string {
  if (!bytes) return '-';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function measureText(value: string, unit: 'chars' | 'utf16'): number {
  return unit === 'utf16' ? value.length : Array.from(value).length;
}

function parseTags(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\s,，、;；]+/)) {
    const clean = part.replace(/^#+/, '').trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

type PublishTab = 'queue' | 'calendar' | 'accounts';

export function PublishCenter({ route = [] }: { route?: string[] }) {
  const specs = useAsync(publishApi.specs, []);
  const reminderSummary = useAsync(publishApi.reminderSummary, []);
  const specMap = useMemo(
    () => new Map((specs.data?.items ?? []).map((item) => [item.platform, item])),
    [specs.data],
  );

  useEffect(() => {
    const onUpdate = () => { reminderSummary.reload(); };
    window.addEventListener('studio-publish-updated', onUpdate);
    return () => window.removeEventListener('studio-publish-updated', onUpdate);
  }, [reminderSummary.reload]);

  if (route[0] === 'pack' && route[1]) {
    return <PublishPackWorkbench key={route[1]} packId={route[1]} specMap={specMap} />;
  }

  const activeTab: PublishTab = route[0] === 'calendar' ? 'calendar' : route[0] === 'accounts' ? 'accounts' : 'queue';
  const badge = reminderSummary.data?.badgeCount ?? 0;
  const tabs: [string, string][] = [
    ['queue', '发布包队列'],
    ['calendar', badge > 0 ? `排期日历与提醒 (${badge})` : '排期日历与提醒'],
    ['accounts', '账号矩阵'],
  ];

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>发布中心</h1>
          <div className="muted">
            集中准备口播、Vlog 和动作复刻的封面与发布文案，按平台校验成片、导出发布包并设置排期提醒。
          </div>
        </div>
      </div>

      <Tabs
        tabs={tabs}
        active={activeTab}
        onChange={(next) => {
          if (next === 'queue') go('publish');
          else go('publish', next);
        }}
      />

      {activeTab === 'queue' && <PublishQueueView specMap={specMap} autoOpenImport={route[0] === 'import'} />}
      {activeTab === 'calendar' && <PublishCalendarView />}
      {activeTab === 'accounts' && <PublishAccountsView />}
    </div>
  );
}

function PublishQueueView({
  specMap,
  autoOpenImport,
}: {
  specMap: Map<PublishPlatform, PlatformSpecRule>;
  autoOpenImport: boolean;
}) {
  const toast = useToast();
  const confirmAction = useConfirmAction();
  const [sourceKind, setSourceKind] = useState('');
  const [platform, setPlatform] = useState<PublishPlatform | ''>('');
  const [status, setStatus] = useState<PublishPackStatus | ''>('');
  const [query, setQuery] = useState('');
  const [showImport, setShowImport] = useState(autoOpenImport);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const loadPacks = useCallback(
    () => publishApi.listPacks({ sourceKind, platform, status, q: query }),
    [sourceKind, platform, status, query],
  );
  const packs = useAsync(loadPacks, [loadPacks]);

  async function handleDelete(pack: PublishPack) {
    if (!await confirmAction(`删除发布包「${pack.title}」？\n${pack.explainer ? '本包上传的成片和编辑内容会被移除，' : ''}原始作品会保留。`)) {
      return;
    }
    setDeletingId(pack.id);
    try {
      await publishApi.deletePack(pack.id);
      packs.reload();
      notifyPublishUpdated();
      toast('发布包已删除', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setDeletingId(null);
    }
  }

  const hasFilter = Boolean(sourceKind || platform || status || query.trim());

  return (
    <div className="stack">
      <div className="row wrap" style={{ justifyContent: 'flex-end' }}>
        <button type="button" className="btn" onClick={packs.reload}>刷新队列</button>
        <button type="button" className={`btn ${showImport ? '' : 'primary'}`} onClick={() => setShowImport((v) => !v)}>
          {showImport ? '收起导入面板' : '＋ 从已有作品导入'}
        </button>
      </div>

      {showImport && (
        <ImportSourceCard
          onCreated={(pack) => {
            setShowImport(false);
            packs.reload();
            notifyPublishUpdated();
            go('publish', 'pack', pack.id);
          }}
        />
      )}

      <div className="card stack">
        <div className="filter-bar">
          <Field size="md" label="搜索作品">
            <input
              value={query}
              placeholder="输入标题关键词…"
              onChange={(e) => setQuery(e.target.value)}
            />
          </Field>
          <Field size="sm" label="来源">
            <select value={sourceKind} onChange={(e) => setSourceKind(e.target.value)}>
              <option value="">全部来源</option>
              <option value="explainer">口播工坊</option>
              <option value="vlog">Vlog</option>
              <option value="dance_clone">动作复刻</option>
            </select>
          </Field>
          <Field size="sm" label="平台">
            <select value={platform} onChange={(e) => setPlatform(e.target.value as PublishPlatform | '')}>
              <option value="">全部平台</option>
              {PUBLISH_PLATFORMS.map((p) => (
                <option key={p} value={p}>{PUBLISH_PLATFORM_LABELS[p]}</option>
              ))}
            </select>
          </Field>
          <Field size="sm" label="状态">
            <select value={status} onChange={(e) => setStatus(e.target.value as PublishPackStatus | '')}>
              <option value="">全部状态</option>
              {(Object.keys(PUBLISH_PACK_STATUS_LABELS) as PublishPackStatus[]).map((st) => (
                <option key={st} value={st}>{PUBLISH_PACK_STATUS_LABELS[st].text}</option>
              ))}
            </select>
          </Field>
          {hasFilter && (
            <button
              type="button"
              className="btn"
              onClick={() => { setSourceKind(''); setPlatform(''); setStatus(''); setQuery(''); }}
            >
              重置筛选
            </button>
          )}
        </div>

        {packs.error ? (
          <ErrorBox error={packs.error} onRetry={packs.reload} />
        ) : !packs.data ? (
          <Loading />
        ) : !packs.data.length ? (
          <Empty title={hasFilter ? '没有匹配的发布包' : '还没有发布包'}>
            {hasFilter
              ? '请调整筛选条件。'
              : '点击右上角「＋ 从已有作品导入」，或在 Vlog / 动作复刻成片页点击「发送到发布中心」。'}
          </Empty>
        ) : (
          <div className="batch-list">
            {packs.data.map((pack) => {
              const packSt = PUBLISH_PACK_STATUS_LABELS[pack.status];
              return (
                <div key={pack.id} className="publish-pack-card">
                  <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                    <div className="row wrap" style={{ gap: 8 }}>
                      <a href={href('publish', 'pack', pack.id)} style={{ fontWeight: 600, fontSize: 15 }}>
                        {pack.title}
                      </a>
                      <span className="badge">{SOURCE_KIND_LABELS[pack.source.kind]}</span>
                      {pack.source.variantLanguage && (
                        <span className="badge">{pack.source.variantLanguage.toUpperCase()}</span>
                      )}
                      <span className={`badge ${packSt.cls}`}>{packSt.text}</span>
                    </div>
                    <span className="muted small">更新于 {fmtIso(pack.updatedAt)}</span>
                  </div>

                  <div className="row wrap" style={{ gap: 6 }}>
                    {pack.variants.map((v) => {
                      const vst = VARIANT_STATUS_LABELS[v.status];
                      const hasErr = !v.validation.passed;
                      const rule = specMap.get(v.platform);
                      return (
                        <span
                          key={v.id}
                          className={`badge ${hasErr ? 'fail' : vst.cls}`}
                          title={hasErr ? v.validation.errors.join('；') : rule?.notes}
                        >
                          {PUBLISH_PLATFORM_LABELS[v.platform]} · {hasErr ? '待修正' : vst.text}
                          {v.scheduledAt && v.status === 'scheduled' ? ` (${fmtIso(v.scheduledAt).slice(5, 16)})` : ''}
                        </span>
                      );
                    })}
                  </div>

                  <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                    <span className="muted small">
                      {pack.explainer ? `${pack.explainer.covers ? '已有封面' : '待设计封面'} · ${pack.masterAssets.some(a => a.role === 'master_video') ? '成片已上传' : '待上传成片'}` : `母版资产 ${pack.masterAssets.length} 个`} · {pack.variants.length} 个平台
                    </span>
                    <div className="row wrap">
                      <a className="btn small primary" href={href('publish', 'pack', pack.id)}>
                        进入发布工作台
                      </a>
                      {canExport(pack) && (
                        <a className="btn small" href={publishApi.exportUrl(pack.id)} download>导出总包 ZIP</a>
                      )}
                      <button
                        type="button"
                        className="btn small danger"
                        disabled={deletingId === pack.id}
                        onClick={() => void handleDelete(pack)}
                      >
                        {deletingId === pack.id ? '删除中…' : '删除'}
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function ImportSourceCard({ onCreated }: { onCreated: (pack: PublishPack) => void }) {
  const toast = useToast();
  const vlogs = useAsync(vlogApi.list, []);
  const danceProjects = useAsync(danceApi.list, []);
  const [sourceKind, setSourceKind] = useState<'vlog' | 'dance_clone' | 'explainer'>('vlog');
  const explainers = useAsync(() => sourceKind === 'explainer' ? explainerApi.list() : Promise.resolve([]), [sourceKind]);
  const [explainerId, setExplainerId] = useState('');
  const chosenExplainer = explainerId || explainers.data?.[0]?.id;
  const [vlogProjectId, setVlogProjectId] = useState('');
  const [episodeId, setEpisodeId] = useState('');
  const [variantLanguage, setVariantLanguage] = useState<'zh' | 'en'>('zh');
  const [danceProjectId, setDanceProjectId] = useState('');
  const [platforms, setPlatforms] = useState<PublishPlatform[]>(['channels_video', 'douyin', 'xiaohongshu']);
  const [title, setTitle] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const vlogDetail = useAsync(
    () => (sourceKind === 'vlog' && vlogProjectId ? vlogApi.detail(vlogProjectId) : Promise.resolve(null)),
    [sourceKind, vlogProjectId],
  );

  useEffect(() => {
    if (!vlogProjectId && vlogs.data?.length) setVlogProjectId(vlogs.data[0].id);
  }, [vlogs.data, vlogProjectId]);

  useEffect(() => {
    const eps = vlogDetail.data?.project.episodes ?? [];
    if (eps.length && !eps.some((e) => e.id === episodeId)) {
      setEpisodeId(eps[0].id);
    } else if (!eps.length) {
      setEpisodeId('');
    }
  }, [vlogDetail.data, episodeId]);

  useEffect(() => {
    if (!danceProjectId && danceProjects.data?.length) setDanceProjectId(danceProjects.data[0].id);
  }, [danceProjects.data, danceProjectId]);

  function togglePlatform(p: PublishPlatform) {
    setPlatforms((prev) => (prev.includes(p) ? (prev.length > 1 ? prev.filter((x) => x !== p) : prev) : [...prev, p]));
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (submitting) return;
    if (sourceKind === 'vlog' && (!vlogProjectId || !episodeId)) {
      toast('请选择 Vlog 频道和具体故事', 'fail');
      return;
    }
    if (sourceKind === 'explainer' && !chosenExplainer) {
      toast('请选择口播项目', 'fail');
      return;
    }
    if (sourceKind === 'dance_clone' && !danceProjectId) {
      toast('请选择动作复刻项目', 'fail');
      return;
    }
    setSubmitting(true);
    try {
      const pack = await publishApi.createPack({
        sourceKind,
        projectId: sourceKind === 'explainer' ? chosenExplainer! : sourceKind === 'vlog' ? vlogProjectId : danceProjectId,
        ...(sourceKind === 'vlog' && { episodeId, variantLanguage }),
        platforms,
        ...(sourceKind !== 'explainer' && title.trim() && { title: title.trim() }),
      });
      toast(`已打开发布包「${pack.title}」`, 'ok');
      onCreated(pack);
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setSubmitting(false);
    }
  }

  const episodes = vlogDetail.data?.project.episodes ?? [];

  return (
    <form className="card stack" onSubmit={(e) => void handleSubmit(e)}>
      <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <h2 style={{ margin: 0 }}>从已有作品导入生成发布包</h2>
        <div className="seg" role="tablist" aria-label="来源作品类型">
          <button type="button" className={sourceKind === 'explainer' ? 'on' : ''} onClick={() => setSourceKind('explainer')}>
            口播工坊
          </button>
          <button type="button" className={sourceKind === 'vlog' ? 'on' : ''} onClick={() => setSourceKind('vlog')}>
            Vlog 故事成片
          </button>
          <button type="button" className={sourceKind === 'dance_clone' ? 'on' : ''} onClick={() => setSourceKind('dance_clone')}>
            动作复刻成片
          </button>
        </div>
      </div>

      {sourceKind === 'explainer' ? (
        <div className="stack tight">
          <Field size="lg" label="口播项目">
            <select value={chosenExplainer ?? ''} onChange={e => setExplainerId(e.target.value)}>
              {explainers.data?.length ? explainers.data.map(p => (
                <option key={p.id} value={p.id}>{p.title}</option>
              )) : <option value="">{explainers.loading ? '正在加载…' : '暂无口播项目'}</option>}
            </select>
          </Field>
          {explainers.error && <ErrorBox error={explainers.error} onRetry={explainers.reload} />}
          <span className="small muted">可先准备封面和文案，稍后上传成片。再次导入会打开原草稿，并补充新勾选的平台。</span>
        </div>
      ) : sourceKind === 'vlog' ? (
        <div className="form-row">
          <Field size="md" label="Vlog 频道">
            <select value={vlogProjectId} onChange={(e) => { setVlogProjectId(e.target.value); setEpisodeId(''); }}>
              {vlogs.data?.length ? vlogs.data.map((v) => (
                <option key={v.id} value={v.id}>{v.title}（{v.characterName}）</option>
              )) : <option value="">暂无 Vlog 频道</option>}
            </select>
          </Field>
          <Field size="md" label="故事">
            <select value={episodeId} onChange={(e) => setEpisodeId(e.target.value)} disabled={!episodes.length}>
              {episodes.length ? episodes.map((ep) => (
                <option key={ep.id} value={ep.id}>{ep.topic || ep.id}</option>
              )) : <option value="">该频道暂无故事</option>}
            </select>
          </Field>
          <Field size="sm" label="语言版本">
            <select value={variantLanguage} onChange={(e) => setVariantLanguage(e.target.value as 'zh' | 'en')}>
              <option value="zh">主版本 / 中文 (ZH)</option>
              <option value="en">英文派生版 (EN)</option>
            </select>
          </Field>
          <Field size="md" label="发布包名称（选填）">
            <input maxLength={80} value={title} placeholder="默认沿用故事标题" onChange={(e) => setTitle(e.target.value)} />
          </Field>
        </div>
      ) : (
        <div className="form-row">
          <Field size="md" label="动作复刻项目">
            <select value={danceProjectId} onChange={(e) => setDanceProjectId(e.target.value)}>
              {danceProjects.data?.length ? danceProjects.data.map((p) => (
                <option key={p.id} value={p.id}>{p.title}（{p.characterName}）</option>
              )) : <option value="">暂无动作复刻项目</option>}
            </select>
          </Field>
          <Field size="md" label="发布包名称（选填）">
            <input maxLength={80} value={title} placeholder="默认沿用项目标题" onChange={(e) => setTitle(e.target.value)} />
          </Field>
        </div>
      )}

      <div className="field">
        <span className="field-label">目标分发平台</span>
        <div className="row wrap">
          {PUBLISH_PLATFORMS.map((p) => (
            <label key={p} className="check-opt">
              <input type="checkbox" checked={platforms.includes(p)} onChange={() => togglePlatform(p)} />
              <span>{PUBLISH_PLATFORM_LABELS[p]}</span>
            </label>
          ))}
        </div>
      </div>

      <div className="row wrap">
        <button type="submit" className="btn primary" disabled={submitting}>
          {submitting ? '正在导入生成…' : '生成发布包并进入工作台'}
        </button>
      </div>
    </form>
  );
}

function PublishCalendarView() {
  const toast = useToast();
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [platform, setPlatform] = useState<PublishPlatform | ''>('');
  const [accountId, setAccountId] = useState('');
  const [reminderFilter, setReminderFilter] = useState<PublishReminderStatus | ''>('');
  const [scanning, setScanning] = useState(false);
  const [busyReminderId, setBusyReminderId] = useState<string | null>(null);
  const [confirmUrlById, setConfirmUrlById] = useState<Record<string, string>>({});

  const loadCal = useCallback(
    () => publishApi.calendar({
      ...(fromDate && { from: new Date(`${fromDate}T00:00:00`).toISOString() }),
      ...(toDate && { to: new Date(`${toDate}T23:59:59`).toISOString() }),
      platform,
      accountId,
    }),
    [fromDate, toDate, platform, accountId],
  );
  const cal = useAsync(loadCal, [loadCal]);
  const reminders = useAsync(() => publishApi.listReminders(reminderFilter), [reminderFilter]);

  async function handleScan() {
    setScanning(true);
    try {
      const res = await publishApi.scanReminders();
      reminders.reload();
      cal.reload();
      notifyPublishUpdated();
      toast(res.triggeredCount ? `扫描完成，触发 ${res.triggeredCount} 条到期发布提醒` : '当前没有新到期的排期', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setScanning(false);
    }
  }

  async function handleAck(id: string) {
    setBusyReminderId(id);
    try {
      await publishApi.ackReminder(id);
      reminders.reload();
      notifyPublishUpdated();
      toast('已标为已阅待发', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusyReminderId(null);
    }
  }

  async function handleDismiss(id: string) {
    setBusyReminderId(id);
    try {
      await publishApi.dismissReminder(id);
      reminders.reload();
      notifyPublishUpdated();
      toast('已忽略该条提醒', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusyReminderId(null);
    }
  }

  async function handleConfirmFromReminder(r: PublishReminder) {
    setBusyReminderId(r.id);
    try {
      const url = (confirmUrlById[r.id] ?? '').trim() || null;
      await publishApi.confirmManual(r.packId, r.variantId, { externalUrl: url });
      reminders.reload();
      cal.reload();
      notifyPublishUpdated();
      toast('已确认人工发布并留档', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusyReminderId(null);
    }
  }

  const groupedDays = useMemo(() => {
    const groups = new Map<string, PublishCalendarItem[]>();
    for (const item of cal.data?.items ?? []) {
      const refIso = item.scheduledAt || item.publishedAt || item.remindedAt;
      const day = refIso ? new Date(refIso).toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' }) : '未设定日期';
      const arr = groups.get(day) ?? [];
      arr.push(item);
      groups.set(day, arr);
    }
    return Array.from(groups.entries());
  }, [cal.data]);

  const rSum = reminders.data?.summary;

  return (
    <div className="stack">
      <section className="card stack">
        <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <h2 style={{ margin: 0 }}>到期人工发布提醒</h2>
            <span className="muted small">
              排期到期自动转为「待发布」并向配置了 Webhook 的账号投递脱敏通知（不含正文/密钥）
            </span>
          </div>
          <div className="row wrap">
            <Field size="sm" label="提醒状态">
              <select value={reminderFilter} onChange={(e) => setReminderFilter(e.target.value as PublishReminderStatus | '')}>
                <option value="">全部状态</option>
                {(Object.keys(REMINDER_STATUS_LABELS) as PublishReminderStatus[]).map((st) => (
                  <option key={st} value={st}>{REMINDER_STATUS_LABELS[st].text}</option>
                ))}
              </select>
            </Field>
            <button type="button" className="btn primary" disabled={scanning} onClick={() => void handleScan()}>
              {scanning ? '扫描中…' : '立即扫描到期排期'}
            </button>
          </div>
        </div>

        {rSum && (
          <div className="matrix-summary-grid">
            <div className={`matrix-kpi ${rSum.pendingCount > 0 ? 'warn' : ''}`}>
              <span className="muted small">待发布提醒</span>
              <strong>{rSum.pendingCount}</strong>
            </div>
            <div className="matrix-kpi">
              <span className="muted small">已阅待回填</span>
              <strong>{rSum.acknowledgedCount}</strong>
            </div>
            <div className={`matrix-kpi ${rSum.overdueAccountCount > 0 ? 'alert' : ''}`}>
              <span className="muted small">超期断更账号</span>
              <strong>{rSum.overdueAccountCount}</strong>
            </div>
            <div className="matrix-kpi">
              <span className="muted small">总待办角标数</span>
              <strong>{rSum.badgeCount}</strong>
            </div>
          </div>
        )}

        {reminders.error ? (
          <ErrorBox error={reminders.error} onRetry={reminders.reload} />
        ) : !reminders.data ? (
          <Loading text="读取提醒清单…" />
        ) : !reminders.data.items.length ? (
          <Empty title="暂无发布提醒">在发布包工作台绑定账号并设置排期时间后，到期提醒会出现在这里。</Empty>
        ) : (
          <div className="batch-list">
            {reminders.data.items.map((r) => {
              const st = REMINDER_STATUS_LABELS[r.status];
              const isActive = r.status === 'pending' || r.status === 'acknowledged';
              return (
                <div key={r.id} className="publish-pack-card">
                  <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                    <div className="row wrap" style={{ gap: 8 }}>
                      <strong>{r.title || r.packTitle}</strong>
                      <span className="badge">{PUBLISH_PLATFORM_LABELS[r.platform]}</span>
                      {r.accountName && <span className="badge">{r.accountName}</span>}
                      <span className={`badge ${st.cls}`}>{st.text}</span>
                      {r.webhookUrl && (
                        <span className={`badge ${r.webhookDelivered ? 'ok' : 'warn'}`} title={r.webhookError}>
                          {r.webhookDelivered ? 'Webhook 已送达' : 'Webhook 待重试'}
                        </span>
                      )}
                    </div>
                    <span className="muted small">计划 {fmtIso(r.scheduledAt)} · 提醒 {fmtIso(r.remindedAt)}</span>
                  </div>

                  <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'flex-end' }}>
                    <div className="row wrap">
                      <a className="btn small" href={r.creatorStudioUrl} target="_blank" rel="noreferrer">
                        打开创作者后台 ↗
                      </a>
                      <a className="btn small" href={href('publish', 'pack', r.packId)}>
                        打开发布包
                      </a>
                      {r.status === 'pending' && (
                        <button
                          type="button"
                          className="btn small"
                          disabled={busyReminderId === r.id}
                          onClick={() => void handleAck(r.id)}
                        >
                          标记已阅
                        </button>
                      )}
                      {isActive && (
                        <button
                          type="button"
                          className="btn small"
                          disabled={busyReminderId === r.id}
                          onClick={() => void handleDismiss(r.id)}
                        >
                          忽略
                        </button>
                      )}
                    </div>
                    {isActive && (
                      <div className="form-row">
                        <Field size="md" label="已发布外链（选填）">
                          <input
                            type="url"
                            placeholder="https://..."
                            value={confirmUrlById[r.id] ?? ''}
                            onChange={(e) => setConfirmUrlById((prev) => ({ ...prev, [r.id]: e.target.value }))}
                          />
                        </Field>
                        <button
                          type="button"
                          className="btn small primary"
                          disabled={busyReminderId === r.id}
                          onClick={() => void handleConfirmFromReminder(r)}
                        >
                          确认已手动发布
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="card stack">
        <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <h2 style={{ margin: 0 }}>排期日历</h2>
          <button type="button" className="btn small" onClick={cal.reload}>刷新日历</button>
        </div>

        <div className="filter-bar">
          <Field size="sm" label="开始日期">
            <input type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} />
          </Field>
          <Field size="sm" label="结束日期">
            <input type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} />
          </Field>
          <Field size="sm" label="平台">
            <select value={platform} onChange={(e) => setPlatform(e.target.value as PublishPlatform | '')}>
              <option value="">全部平台</option>
              {PUBLISH_PLATFORMS.map((p) => (
                <option key={p} value={p}>{PUBLISH_PLATFORM_LABELS[p]}</option>
              ))}
            </select>
          </Field>
          <Field size="md" label="账号">
            <select value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              <option value="">全部账号</option>
              {(cal.data?.accounts ?? []).map((acc) => (
                <option key={acc.id} value={acc.id}>
                  {PUBLISH_PLATFORM_LABELS[acc.platform]} · {acc.displayName}
                </option>
              ))}
            </select>
          </Field>
          {(fromDate || toDate || platform || accountId) && (
            <button
              type="button"
              className="btn"
              onClick={() => { setFromDate(''); setToDate(''); setPlatform(''); setAccountId(''); }}
            >
              重置筛选
            </button>
          )}
        </div>

        {Boolean(cal.data?.conflicts.length) && (
          <Alert
            type="warning"
            showIcon
            title={`当前排期存在 ${cal.data!.conflicts.length} 处同账号时间间隔或日上限冲突`}
            description={cal.data!.conflicts.map((c) => c.message).join('；')}
          />
        )}

        {cal.error ? (
          <ErrorBox error={cal.error} onRetry={cal.reload} />
        ) : !cal.data ? (
          <Loading text="加载排期日历…" />
        ) : !groupedDays.length ? (
          <Empty title="当前筛选范围内没有排期或发布记录" />
        ) : (
          <div className="stack">
            {groupedDays.map(([day, items]) => (
              <div key={day} className="publish-day-group">
                <div className="publish-day-head">{day}（{items.length} 条）</div>
                {items.map((item) => {
                  const vst = VARIANT_STATUS_LABELS[item.status];
                  const timeStr = (item.scheduledAt || item.publishedAt)
                    ? new Date(item.scheduledAt || item.publishedAt!).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
                    : '--:--';
                  return (
                    <div key={`${item.packId}:${item.variantId}`} className={`publish-cal-row ${item.conflicts.length ? 'has-conflict' : ''}`}>
                      <div className="row wrap" style={{ gap: 8 }}>
                        <code>{timeStr}</code>
                        <span className="badge">{PUBLISH_PLATFORM_LABELS[item.platform]}</span>
                        {item.accountName && <span className="badge">{item.accountName}</span>}
                        <a href={href('publish', 'pack', item.packId)} style={{ fontWeight: 500 }}>
                          {item.title || item.packTitle}
                        </a>
                        <span className={`badge ${vst.cls}`}>{vst.text}</span>
                        {!item.validationPassed && <span className="badge fail">校验未过</span>}
                        {item.conflicts.length > 0 && (
                          <span className="badge fail" title={item.conflicts.map((c) => c.message).join('；')}>
                            ⚠ 撞车冲突
                          </span>
                        )}
                      </div>
                      <div className="row wrap" style={{ gap: 6 }}>
                        {item.externalUrl && (
                          <a className="btn small" href={item.externalUrl} target="_blank" rel="noreferrer">
                            查看已发作品 ↗
                          </a>
                        )}
                        <a className="btn small" href={href('publish', 'pack', item.packId)}>
                          调整排期
                        </a>
                      </div>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function PublishAccountsView() {
  const toast = useToast();
  const confirmAction = useConfirmAction();
  const [filterPlatform, setFilterPlatform] = useState<PublishPlatform | ''>('');
  const accounts = useAsync(() => publishApi.listAccounts(filterPlatform), [filterPlatform]);
  const vlogs = useAsync(vlogApi.list, []);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [platform, setPlatform] = useState<PublishPlatform>('channels_video');
  const [displayName, setDisplayName] = useState('');
  const [channelHandle, setChannelHandle] = useState('');
  const [linkedVlogProjectId, setLinkedVlogProjectId] = useState('');
  const [dailyCap, setDailyCap] = useState('3');
  const [minIntervalMinutes, setMinIntervalMinutes] = useState('120');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);

  function resetForm() {
    setEditingId(null);
    setPlatform('channels_video');
    setDisplayName('');
    setChannelHandle('');
    setLinkedVlogProjectId('');
    setDailyCap('3');
    setMinIntervalMinutes('120');
    setWebhookUrl('');
    setNotes('');
  }

  function startEdit(acc: PublishAccountSummary) {
    setEditingId(acc.id);
    setPlatform(acc.platform);
    setDisplayName(acc.displayName);
    setChannelHandle(acc.channelHandle ?? '');
    setLinkedVlogProjectId(acc.linkedVlogProjectId ?? '');
    setDailyCap(acc.dailyCap !== undefined ? String(acc.dailyCap) : '3');
    setMinIntervalMinutes(acc.minIntervalMinutes !== undefined ? String(acc.minIntervalMinutes) : '120');
    setWebhookUrl(acc.webhookUrl ?? '');
    setNotes(acc.notes ?? '');
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!displayName.trim() || submitting) return;
    setSubmitting(true);
    try {
      const capNum = Number(dailyCap);
      const intervalNum = Number(minIntervalMinutes);
      if (editingId) {
        await publishApi.updateAccount(editingId, {
          displayName: displayName.trim(),
          channelHandle: channelHandle.trim() || null,
          linkedVlogProjectId: linkedVlogProjectId || null,
          dailyCap: Number.isFinite(capNum) && capNum >= 1 ? capNum : null,
          minIntervalMinutes: Number.isFinite(intervalNum) && intervalNum >= 0 ? intervalNum : null,
          webhookUrl: webhookUrl.trim() || null,
          notes: notes.trim() || null,
        });
        toast('账号配置已更新', 'ok');
      } else {
        await publishApi.createAccount({
          platform,
          displayName: displayName.trim(),
          ...(channelHandle.trim() && { channelHandle: channelHandle.trim() }),
          ...(linkedVlogProjectId && { linkedVlogProjectId }),
          ...(Number.isFinite(capNum) && capNum >= 1 && { dailyCap: capNum }),
          ...(Number.isFinite(intervalNum) && intervalNum >= 0 && { minIntervalMinutes: intervalNum }),
          ...(webhookUrl.trim() && { webhookUrl: webhookUrl.trim() }),
          ...(notes.trim() && { notes: notes.trim() }),
        });
        toast('矩阵账号已添加', 'ok');
      }
      resetForm();
      accounts.reload();
      notifyPublishUpdated();
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleDelete(acc: PublishAccountSummary) {
    if (!await confirmAction(`删除矩阵账号「${acc.displayName}」？\n已关联此账号的发布包会解除账号绑定。`)) return;
    try {
      await publishApi.deleteAccount(acc.id);
      if (editingId === acc.id) resetForm();
      accounts.reload();
      notifyPublishUpdated();
      toast('账号已删除', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    }
  }

  return (
    <div className="stack">
      <form className="card stack" onSubmit={(e) => void handleSubmit(e)}>
        <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <h2 style={{ margin: 0 }}>{editingId ? '编辑矩阵账号' : '新增矩阵账号'}</h2>
          <span className="muted small">L2 仅管理发布档案与排期节奏，严禁录入任何平台密码、Cookie 或 OAuth Token。</span>
        </div>
        <div className="form-row">
          <Field size="sm" label="平台">
            <select value={platform} disabled={Boolean(editingId)} onChange={(e) => setPlatform(e.target.value as PublishPlatform)}>
              {PUBLISH_PLATFORMS.map((p) => (
                <option key={p} value={p}>{PUBLISH_PLATFORM_LABELS[p]}</option>
              ))}
            </select>
          </Field>
          <Field size="md" label="账号名称">
            <input required maxLength={60} value={displayName} placeholder="例如：橘座日常-视频号主号" onChange={(e) => setDisplayName(e.target.value)} />
          </Field>
          <Field size="md" label="账号 Handle（选填）">
            <input maxLength={80} value={channelHandle} placeholder="例如：@orange_cat_daily" onChange={(e) => setChannelHandle(e.target.value)} />
          </Field>
          <Field size="md" label="关联 Vlog 频道（选填）" hint="自动联动更新周期计算断更">
            <select value={linkedVlogProjectId} onChange={(e) => setLinkedVlogProjectId(e.target.value)}>
              <option value="">不关联频道</option>
              {(vlogs.data ?? []).map((v) => (
                <option key={v.id} value={v.id}>{v.title}（{v.characterName}）</option>
              ))}
            </select>
          </Field>
        </div>
        <div className="form-row">
          <Field size="xs" label="日发布上限">
            <input type="number" min={1} max={100} value={dailyCap} onChange={(e) => setDailyCap(e.target.value)} />
          </Field>
          <Field size="xs" label="最小间隔 (分)">
            <input type="number" min={0} max={10080} value={minIntervalMinutes} onChange={(e) => setMinIntervalMinutes(e.target.value)} />
          </Field>
          <Field size="lg" label="到期提醒 Webhook URL（选填）" hint="仅发送脱敏提醒事件">
            <input type="url" maxLength={500} value={webhookUrl} placeholder="https://example.com/webhook" onChange={(e) => setWebhookUrl(e.target.value)} />
          </Field>
          <Field size="md" label="备注（选填）">
            <input maxLength={200} value={notes} onChange={(e) => setNotes(e.target.value)} />
          </Field>
        </div>
        <div className="row wrap">
          <button type="submit" className="btn primary" disabled={submitting || !displayName.trim()}>
            {submitting ? '保存中…' : editingId ? '保存账号改动' : '添加账号'}
          </button>
          {editingId && (
            <button type="button" className="btn" onClick={resetForm}>取消编辑</button>
          )}
        </div>
      </form>

      <div className="card stack">
        <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <h2 style={{ margin: 0 }}>账号矩阵列表</h2>
          <div className="filter-bar">
            <Field size="sm" label="按平台筛选">
              <select value={filterPlatform} onChange={(e) => setFilterPlatform(e.target.value as PublishPlatform | '')}>
                <option value="">全部平台</option>
                {PUBLISH_PLATFORMS.map((p) => (
                  <option key={p} value={p}>{PUBLISH_PLATFORM_LABELS[p]}</option>
                ))}
              </select>
            </Field>
            <button type="button" className="btn" onClick={accounts.reload}>刷新</button>
          </div>
        </div>

        {accounts.error ? (
          <ErrorBox error={accounts.error} onRetry={accounts.reload} />
        ) : !accounts.data ? (
          <Loading />
        ) : !accounts.data.length ? (
          <Empty title="还没有配置矩阵账号">在上方表单添加各平台运营账号，即可绑定排期与断更提醒。</Empty>
        ) : (
          <div className="matrix-grid">
            {accounts.data.map((acc) => {
              const cadenceMeta = CADENCE_STATUS_LABELS[acc.cadenceStatus];
              return (
                <article key={acc.id} className={`matrix-card ${acc.cadenceStatus === 'overdue' ? 'alert-overdue' : acc.cadenceStatus === 'due_soon' ? 'alert-due_soon' : ''}`}>
                  <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
                    <div>
                      <strong>{acc.displayName}</strong>
                      {acc.channelHandle && <div className="muted small">{acc.channelHandle}</div>}
                    </div>
                    <div className="row wrap" style={{ gap: 6 }}>
                      <span className="badge">{PUBLISH_PLATFORM_LABELS[acc.platform]}</span>
                      <span className={`badge ${cadenceMeta.cls}`}>{cadenceMeta.text}</span>
                    </div>
                  </div>

                  {acc.linkedProjectTitle && (
                    <div className="small">
                      关联频道：<a href={href('vlog', acc.linkedVlogProjectId!)}>{acc.linkedProjectTitle}</a>
                      {acc.cadenceDays ? <span className="muted"> · 每 {acc.cadenceDays} 天更新</span> : null}
                      {acc.daysSinceLastPublish !== null ? <span className="muted"> · 距上次发布 {acc.daysSinceLastPublish} 天</span> : null}
                    </div>
                  )}

                  <div className="matrix-card-stats muted small">
                    <span>待发库存 {acc.pendingStockCount}</span>
                    <span>已排期 {acc.scheduledCount}</span>
                    <span>待确认 {acc.remindedCount}</span>
                    <span>累计已发 {acc.publishedCount}</span>
                    <span>今日占用 {acc.todayScheduledOrPublishedCount}/{acc.dailyCap ?? '∞'}</span>
                  </div>

                  <div className="muted small">
                    防撞车间隔 ≥ {acc.minIntervalMinutes ?? 120} 分钟{acc.webhookUrl ? ' · 已配 Webhook 提醒' : ''}
                  </div>
                  {acc.notes && <div className="muted small">{acc.notes}</div>}

                  <div className="actions">
                    <button type="button" className="btn small" onClick={() => startEdit(acc)}>编辑</button>
                    <button type="button" className="btn small danger" onClick={() => void handleDelete(acc)}>删除</button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

type Stage = 'cover' | 'copy' | 'media' | 'schedule';

function canExport(pack: PublishPack, variants = pack.variants) {
  return !pack.explainer || variants.every(v => v.validation.passed && !v.transcodeJobId);
}

function MasterVideoUpload({ replacing, disabledReason, onFile }: {
  replacing: boolean;
  disabledReason?: string;
  onFile: (file: File) => void;
}) {
  const toast = useToast();
  const [dragging, setDragging] = useState(false);
  const active = dragging && !disabledReason;

  function dragOver(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    const allowed = !disabledReason && e.dataTransfer.types.includes('Files');
    e.dataTransfer.dropEffect = allowed ? 'copy' : 'none';
    setDragging(allowed);
  }

  return (
    <div
      className={`publish-video-drop${active ? ' drag-over' : ''}`}
      onDragEnter={dragOver}
      onDragOver={dragOver}
      onDragLeave={e => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={e => {
        e.preventDefault();
        setDragging(false);
        if (disabledReason) return;
        const files = e.dataTransfer.files;
        if (files.length !== 1) {
          toast('请一次拖入一个 MP4 文件', 'fail');
          return;
        }
        onFile(files[0]);
      }}
    >
      <FilePickerButton accept="video/mp4,.mp4" className="btn" onFile={onFile}
        disabled={Boolean(disabledReason)} disabledReason={disabledReason}>
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 16V3m-5 5 5-5 5 5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4" />
        </svg>
        <span>{active ? (replacing ? '松开后确认替换' : '松开上传成片') : (replacing ? '替换最终成片' : '上传最终成片')}</span>
        <span className="small muted">{disabledReason || '拖入 MP4 或点击选择，最大 1 GB'}</span>
      </FilePickerButton>
    </div>
  );
}

function PublishPackWorkbench({
  packId,
  specMap,
}: {
  packId: string;
  specMap: Map<PublishPlatform, PlatformSpecRule>;
}) {
  const toast = useToast();
  const [pack, setPack] = useState<PublishPack | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [activePlatform, setActivePlatform] = useState<PublishPlatform | null>(null);
  const [addingPlatform, setAddingPlatform] = useState<PublishPlatform | ''>('');
  const [adaptHint, setAdaptHint] = useState('');
  const [adaptingAll, setAdaptingAll] = useState(false);
  const [stage, setStage] = useState<Stage>('cover');
  const [working, setWorking] = useState(false);
  const [editorBusy, setEditorBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [refreshCover, setRefreshCover] = useState(false);
  const confirmAction = useConfirmAction();
  const projectId = pack?.explainer ? pack.source.projectId : undefined;
  const source = useAsync(() => projectId ? explainerApi.detail(projectId) : Promise.resolve(null), [projectId]);
  const project = source.data?.project;
  const busy = working || adaptingAll || editorBusy;
  const frozen = pack?.status === 'partially_done' || pack?.status === 'completed';
  const hasTranscoding = Boolean(pack?.variants.some(v => v.transcodeJobId));
  const uploadDisabledReason = dirty ? '请先保存或撤销修改'
    : hasTranscoding ? '请等待转码完成' : busy ? '正在处理，请稍候…' : undefined;

  function applyPack(next: PublishPack) {
    setPack(next);
    notifyPublishUpdated();
  }

  async function syncSource() {
    if (!pack || busy || dirty) return;
    const replace = refreshCover && !pack.explainer?.cover.coverDesign.locked;
    if (replace && !await confirmAction('使用口播项目的默认设计重新生成封面？这会替换当前发布包选定的封面。')) return;
    setWorking(true);
    try {
      applyPack(await publishApi.syncSource(pack.id, pack.updatedAt, replace));
      source.reload();
      setRefreshCover(false);
      toast('口播稿已同步，各平台文案已保留', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setWorking(false);
    }
  }

  async function uploadVideo(file: File) {
    if (!pack?.explainer || frozen || uploadDisabledReason) return;
    if (!file.size || file.size > 1024 ** 3 || !/\.mp4$/i.test(file.name)) {
      toast('请选择不超过 1 GB 的 MP4 成片', 'fail');
      return;
    }
    setWorking(true);
    try {
      if (pack.masterAssets.some(a => a.role === 'master_video') &&
          !await confirmAction('替换成片会重置各平台的转码结果，保留封面和文案。继续替换？')) return;
      applyPack(await publishApi.uploadVideo(pack.id, file));
      toast('已关联成片并重新检查平台规格', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setWorking(false);
    }
  }

  useEffect(() => {
    if (!dirty && !busy) return;
    function guard(e: BeforeUnloadEvent) { e.preventDefault(); }
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, [dirty, busy]);

  const loadPack = useCallback(async (silent = false) => {
    if (!silent) {
      setLoading(true);
      setError('');
    }
    try {
      const next = await publishApi.getPack(packId);
      setPack(next);
      setActivePlatform((cur) => (cur && next.variants.some((v) => v.platform === cur) ? cur : next.variants[0]?.platform ?? null));
    } catch (err) {
      if (!silent) setError((err as Error).message);
    } finally {
      if (!silent) setLoading(false);
    }
  }, [packId]);

  useEffect(() => { void loadPack(); }, [loadPack]);

  useEffect(() => {
    if (!hasTranscoding || busy || dirty) return;
    let ignore = false;
    async function poll() {
      try {
        const next = await publishApi.getPack(packId);
        if (!ignore) setPack(next);
      } catch {
        if (!ignore) timer = window.setTimeout(poll, 5000);
      }
    }
    let timer = window.setTimeout(poll, 3000);
    return () => { ignore = true; window.clearTimeout(timer); };
  }, [hasTranscoding, pack, packId, busy, dirty]);

  async function handleAdaptAll() {
    if (!pack || busy || dirty) return;
    if (!await confirmAction('重新生成所有未锁定平台的文案？已锁定和已发布的文案会保留。')) return;
    setAdaptingAll(true);
    try {
      const res = await publishApi.adaptCopy(pack.id, {
        ...(adaptHint.trim() && { hint: adaptHint.trim() }),
        overwrite: true,
      });
      setPack(res.pack);
      toast(
        res.source === 'model'
          ? `已更新 ${res.adaptedPlatforms.length} 个平台文案${res.fallbackPlatforms?.length ? `，其中 ${res.fallbackPlatforms.map(p => PUBLISH_PLATFORM_LABELS[p]).join("、")} 使用规则草稿` : ""}`
          : `模型不可用，已按规则生成 ${res.adaptedPlatforms.length} 份草稿，请核对`,
        'ok',
      );
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setAdaptingAll(false);
    }
  }

  async function removePlatform(v: PublishPlatformVariant) {
    if (!pack || busy || dirty) return;
    if (!await confirmAction(`删除${PUBLISH_PLATFORM_LABELS[v.platform]}版本？这会移除该平台的文案和配置，其他平台与源项目会保留。`)) return;
    setWorking(true);
    try {
      const next = await publishApi.removeVariant(pack.id, v.id, pack.updatedAt);
      applyPack(next);
      setActivePlatform(next.variants[0].platform);
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setWorking(false);
    }
  }

  async function handleAddPlatform(p: PublishPlatform) {
    if (!pack || busy || dirty) return;
    setWorking(true);
    try {
      const updated = await publishApi.addVariants(pack.id, [p]);
      setPack(updated);
      setActivePlatform(p);
      setAddingPlatform('');
      toast(`已添加 ${PUBLISH_PLATFORM_LABELS[p]} 适配页签`, 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setWorking(false);
    }
  }

  if (error) return <ErrorBox error={error} onRetry={() => void loadPack()} />;
  if (loading && !pack) return <Loading text="加载发布包工作台…" />;
  if (!pack) return <Empty title="找不到发布包"><a className="btn" href={href('publish')}>返回发布队列</a></Empty>;

  const masterVideo = pack.masterAssets.find((a) => a.role === 'master_video');
  const explainer = pack.explainer;
  const panel = explainer ? stage : undefined;
  const sourceChanged = Boolean(project && project.updatedAt !== pack.source.sourceUpdatedAt);
  const ready = canExport(pack);
  const tabs: [Stage, string][] = [
    ['cover', '封面设计'], ['copy', '发布文案'], ['media', '成片与适配'], ['schedule', '排期与发布'],
  ];
  const masterAudio = pack.masterAssets.find((a) => a.role === 'audio');
  const packSt = PUBLISH_PACK_STATUS_LABELS[pack.status];
  const currentVariant = pack.variants.find((v) => v.platform === activePlatform) ?? pack.variants[0];
  const masterCover = pack.masterAssets.find(a => explainer ? a.id === currentVariant?.coverAssetId : a.role === 'cover');
  const missingPlatforms = PUBLISH_PLATFORMS.filter((p) => !pack.variants.some((v) => v.platform === p));

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <a href={href('publish')} className="small muted">← 返回发布队列</a>
          <div className="row wrap" style={{ gap: 10 }}>
            <h1 style={{ margin: 0 }}>{pack.title}</h1>
            <span className="badge">{SOURCE_KIND_LABELS[pack.source.kind]}</span>
            <span className={`badge ${packSt.cls}`}>{packSt.text}</span>
          </div>
          <div className="muted small">
            {explainer ? <a href={href('explainer', pack.source.projectId)}>返回口播项目</a> : <code>{pack.id}</code>} · 更新于 {fmtIso(pack.updatedAt)}
          </div>
        </div>
        <div className="form-row">
          {(!panel || panel === 'copy') && <>
          <Field size="md" label="AI 文案要求（选填）">
            <input
              maxLength={200}
              value={adaptHint}
              placeholder="例如突出实测结果，语气自然"
              onChange={(e) => setAdaptHint(e.target.value)}
            />
          </Field>
          <button type="button" className="btn" disabled={busy || dirty || pack.variants.every(v => v.copyLocked || v.status.startsWith('published_'))} onClick={() => void handleAdaptAll()}>
            {adaptingAll ? '生成全平台文案中…' : 'AI 一键生成全平台文案'}
          </button>
          </>}
          {ready && !dirty && !busy
            ? <a className="btn primary" href={publishApi.exportUrl(pack.id)} download>导出总包 ZIP</a>
            : <button className="btn primary" type="button" disabled>导出总包 ZIP</button>}
        </div>
      </div>

      {explainer && <>
        <div className="row wrap publish-stages">
          <div className="tabs" role="group" aria-label="发布准备">
            {tabs.map(([key, text]) => (
              <button key={key} type="button" aria-pressed={panel === key} className={`tab${panel === key ? ' on' : ''}`}
                disabled={busy || dirty} onClick={() => setStage(key)}>{text}</button>
            ))}
          </div>
          <span className="small muted" role="status">
            {dirty ? '有未保存的修改，请先保存或撤销' : working ? '正在处理，请勿关闭页面…'
              : `${explainer.covers ? '封面已生成' : '待设计封面'} · ${masterVideo ? '已上传成片' : '待上传成片'} · ${pack.variants.filter(v => canExport(pack, [v])).length}/${pack.variants.length} 个平台可导出`}
          </span>
        </div>
        {sourceChanged && !frozen && (
          <div className="card row wrap publish-stages">
            <span>口播项目有更新。同步后保留各平台文案和成片。</span>
            <div className="row wrap">
              {!explainer.cover.coverDesign.locked && <label className="check-opt">
                <input type="checkbox" checked={refreshCover} disabled={dirty || busy}
                  onChange={e => setRefreshCover(e.target.checked)} />用来源设计重做封面
              </label>}
              <button type="button" className="btn small" disabled={dirty || busy} onClick={() => void syncSource()}>同步口播稿</button>
            </div>
          </div>
        )}
        {panel === 'cover' && (frozen || source.error
          ? <div className="card stack">
              <p>{frozen ? '已有平台发布，共用封面与成片已保留。' : '暂时无法读取口播项目，已保存的封面和文案仍可使用。'}</p>
              {masterCover && <img className="publish-selected" alt="已选发布封面" src={publishApi.assetUrl(pack.id, masterCover.id)} />}
              {source.error && <button type="button" className="btn" onClick={source.reload}>重新读取口播项目</button>}
            </div>
          : project
            ? <PublishCover pack={pack} project={project} onPack={applyPack} busy={busy}
                onDirtyChange={setDirty} onBusyChange={setEditorBusy} />
            : <Loading text="读取口播素材…" />)}
      </>}

      {panel !== 'cover' && <div className="publish-workbench">
        <aside className="card stack publish-master">
          <h2 style={{ margin: 0 }}>{explainer ? '发布素材' : '母版资产'}</h2>
          {explainer && !frozen && (
            <MasterVideoUpload replacing={Boolean(masterVideo)} disabledReason={uploadDisabledReason}
              onFile={file => void uploadVideo(file)} />
          )}
          {masterVideo ? (
            <video
              controls
              playsInline
              preload="metadata"
              src={publishApi.assetUrl(pack.id, masterVideo.id)}
              style={{ width: '100%', borderRadius: 8, background: 'var(--surface-2)', maxHeight: 420 }}
            />
          ) : (
            !explainer && <div className="media-empty">无母版视频</div>
          )}

          {masterVideo && (
            <div className="muted small stack tight">
              <span>
                规格：{masterVideo.width ?? '-'}×{masterVideo.height ?? '-'}
                {masterVideo.durationSec ? ` · ${masterVideo.durationSec.toFixed(1)}s` : ''}
                {masterVideo.fps ? ` · ${masterVideo.fps}fps` : ''}
                {masterVideo.bitrateKbps ? ` · ${masterVideo.bitrateKbps}kbps` : ''}
              </span>
              <span>文件大小：{fmtBytes(masterVideo.sizeBytes)}</span>
              <div>
                <a className="btn small" href={publishApi.assetUrl(pack.id, masterVideo.id, true)} download>
                  下载母版视频
                </a>
              </div>
            </div>
          )}

          {masterAudio && (
            <div className="stack tight">
              <strong className="small">关联独立音频</strong>
              <audio controls src={publishApi.assetUrl(pack.id, masterAudio.id)} />
              <div>
                <a className="btn small" href={publishApi.assetUrl(pack.id, masterAudio.id, true)} download>
                  下载独立音轨
                </a>
              </div>
            </div>
          )}

          {masterCover && (
            <div className="stack tight">
              <strong className="small">{explainer ? `${PUBLISH_PLATFORM_LABELS[currentVariant.platform]}封面 · ${masterCover.ratio}` : '母版封面'}</strong>
              <img
                src={publishApi.assetUrl(pack.id, masterCover.id)}
                alt="母版封面"
                style={{ width: 140, borderRadius: 6 }}
              />
            </div>
          )}

          <details className="stack tight publish-script" open={!explainer}>
            <summary className="small">{explainer ? '查看口播稿快照' : '母版原始文案（只读快照）'}</summary>
            <div className="small" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              {pack.rawMeta.caption || <span className="muted">暂无原始正文</span>}
            </div>
            {pack.rawMeta.hashtags.length > 0 && (
              <div className="muted small">{pack.rawMeta.hashtags.map((t) => `#${t}`).join(' ')}</div>
            )}
          </details>
        </aside>

        <section className="card stack grow" style={{ minWidth: 0 }}>
          <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <div className="tabs" role="tablist" aria-label="平台适配页签">
              {pack.variants.map((v) => {
                const active = v.platform === currentVariant?.platform;
                const ok = v.validation.passed;
                return (
                  <button
                    key={v.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className={`tab ${active ? 'on' : ''}`}
                    disabled={dirty || busy}
                    onClick={() => setActivePlatform(v.platform)}
                  >
                    {PUBLISH_PLATFORM_LABELS[v.platform]}{' '}
                    {ok ? <span className="batch-num-ok">✓</span> : masterVideo && <span className="batch-num-fail">!</span>}
                  </button>
                );
              })}
            </div>
            <div className="row wrap">
            {missingPlatforms.length > 0 && (
              <div className="row" style={{ gap: 6 }}>
                <select
                  className="ctrl-sm ctrl-compact"
                  disabled={dirty || busy}
                  aria-label="添加平台"
                  value={addingPlatform}
                  onChange={(e) => {
                    const val = e.target.value as PublishPlatform | '';
                    setAddingPlatform(val);
                    if (val) void handleAddPlatform(val);
                  }}
                >
                  <option value="">＋ 添加平台…</option>
                  {missingPlatforms.map((p) => (
                    <option key={p} value={p}>{PUBLISH_PLATFORM_LABELS[p]}</option>
                  ))}
                </select>
              </div>
            )}
            {explainer && !frozen && pack.variants.length > 1 && (
              <button type="button" className="btn small ghost" onClick={() => void removePlatform(currentVariant)}
                disabled={busy || dirty || Boolean(currentVariant.scheduledAt || currentVariant.transcodeJobId)}>
                移除当前平台
              </button>
            )}
            </div>
          </div>

          {currentVariant ? (
            <VariantEditor
              stage={panel}
              onBusyChange={setEditorBusy}
              onDirtyChange={setDirty}
              disabled={working || adaptingAll}
              key={currentVariant.id}
              pack={pack}
              variant={currentVariant}
              rule={specMap.get(currentVariant.platform)}
              onPackUpdated={(next) => {
                setPack(next);
                notifyPublishUpdated();
              }}
            />
          ) : (
            <Empty title="暂无平台适配项" />
          )}
        </section>
      </div>}
    </div>
  );
}

function VariantEditor({
  stage,
  onDirtyChange,
  onBusyChange,
  disabled,
  pack,
  variant,
  rule,
  onPackUpdated,
}: {
  pack: PublishPack;
  stage?: Stage;
  onDirtyChange: (dirty: boolean) => void;
  onBusyChange: (busy: boolean) => void;
  disabled: boolean;
  variant: PublishPlatformVariant;
  rule?: PlatformSpecRule;
  onPackUpdated: (next: PublishPack) => void;
}) {
  const toast = useToast();
  const accounts = useAsync(() => publishApi.listAccounts(variant.platform), [variant.platform]);
  const [copyLocked, setCopyLocked] = useState(Boolean(variant.copyLocked));
  const [title, setTitle] = useState(variant.title);
  const [caption, setCaption] = useState(variant.caption);
  const [tagsText, setTagsText] = useState(variant.hashtags.map((t) => `#${t}`).join(' '));
  const [pinnedComment, setPinnedComment] = useState(variant.pinnedComment ?? '');
  const [coverTitle, setCoverTitle] = useState(variant.coverTitle ?? '');
  const [coverSubtitle, setCoverSubtitle] = useState(variant.coverSubtitle ?? '');
  const [ratio, setRatio] = useState<PublishCoverRatio>(variant.expectedCoverRatio);
  const [fit, setFit] = useState<'contain' | 'cover'>('contain');
  const [accountId, setAccountId] = useState(variant.accountId ?? '');
  const [scheduledLocal, setScheduledLocal] = useState(toDatetimeLocal(variant.scheduledAt));
  const [conflicts, setConflicts] = useState<ScheduleConflict[]>([]);
  const [externalUrl, setExternalUrl] = useState(variant.externalUrl ?? '');
  const [aiDeclare, setAiDeclare] = useState(Boolean(variant.platformOptions?.aiGeneratedDeclare ?? true));
  const [bilibiliTid, setBilibiliTid] = useState(String(variant.platformOptions?.bilibiliTid ?? 138));
  const [bilibiliCopyright, setBilibiliCopyright] = useState<1 | 2>(variant.platformOptions?.bilibiliCopyright ?? 1);
  const [privacyLevel, setPrivacyLevel] = useState<'public' | 'friends' | 'private'>(
    variant.platformOptions?.privacyLevel ?? 'public',
  );
  const [busy, setBusy] = useState<string | null>(null);

  function resetForm() {
    setCopyLocked(Boolean(variant.copyLocked));
    setTitle(variant.title);
    setCaption(variant.caption);
    setTagsText(variant.hashtags.map((t) => `#${t}`).join(' '));
    setPinnedComment(variant.pinnedComment ?? '');
    setCoverTitle(variant.coverTitle ?? '');
    setCoverSubtitle(variant.coverSubtitle ?? '');
    setRatio(variant.expectedCoverRatio);
    setAccountId(variant.accountId ?? '');
    setScheduledLocal(toDatetimeLocal(variant.scheduledAt));
    setConflicts([]);
    setExternalUrl(variant.externalUrl ?? '');
    setAiDeclare(Boolean(variant.platformOptions?.aiGeneratedDeclare ?? true));
    setBilibiliTid(String(variant.platformOptions?.bilibiliTid ?? 138));
    setBilibiliCopyright(variant.platformOptions?.bilibiliCopyright ?? 1);
    setPrivacyLevel(variant.platformOptions?.privacyLevel ?? 'public');
  }
  useEffect(resetForm, [variant]);

  const dirty = title !== variant.title || caption !== variant.caption ||
    tagsText !== variant.hashtags.map(t => `#${t}`).join(' ') ||
    pinnedComment !== (variant.pinnedComment ?? '') ||
    copyLocked !== Boolean(variant.copyLocked) ||
    accountId !== (variant.accountId ?? '') || scheduledLocal !== toDatetimeLocal(variant.scheduledAt) ||
    coverTitle !== (variant.coverTitle ?? '') || coverSubtitle !== (variant.coverSubtitle ?? '') ||
    externalUrl !== (variant.externalUrl ?? '') || aiDeclare !== (variant.platformOptions?.aiGeneratedDeclare ?? true) ||
    bilibiliTid !== String(variant.platformOptions?.bilibiliTid ?? 138) ||
    bilibiliCopyright !== (variant.platformOptions?.bilibiliCopyright ?? 1) ||
    privacyLevel !== (variant.platformOptions?.privacyLevel ?? 'public');
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  useEffect(() => onBusyChange(busy !== null), [busy, onBusyChange]);
  const showCopy = !stage || stage === 'copy';
  const showMedia = !stage || stage === 'media';
  const showSchedule = !stage || stage === 'schedule';
  const published = variant.status.startsWith('published_');

  const parsedTags = useMemo(() => parseTags(tagsText), [tagsText]);
  const titleLen = rule ? measureText(title, rule.titleUnit) : Array.from(title).length;
  const captionLen = rule ? measureText(caption, rule.captionUnit) : Array.from(caption).length;
  const vst = VARIANT_STATUS_LABELS[variant.status];
  const coverAsset = pack.masterAssets.find((a) => a.id === variant.coverAssetId);
  const videoAsset = pack.masterAssets.find((a) => a.id === variant.videoAssetId);

  async function saveVariant(options?: {
    nextStatus?: 'draft' | 'ready' | 'scheduled' | 'published_manual';
    ignoreConflicts?: boolean;
    clearSchedule?: boolean;
  }) {
    setBusy('save');
    setConflicts([]);
    try {
      const nextScheduledAt = options?.clearSchedule ? null : fromDatetimeLocal(scheduledLocal);
      const updated = await publishApi.updateVariant(pack.id, variant.id, {
        expectedUpdatedAt: pack.updatedAt,
        accountId: accountId || null,
        scheduledAt: nextScheduledAt,
        ...(options?.ignoreConflicts && { ignoreConflicts: true }),
        title,
        caption,
        hashtags: parsedTags,
        pinnedComment: pinnedComment.trim(),
        copyLocked,
        ...(!pack.explainer && { coverTitle, coverSubtitle }),
        externalUrl: externalUrl.trim() || null,
        platformOptions: {
          aiGeneratedDeclare: aiDeclare,
          ...(variant.platform === 'bilibili' && {
            bilibiliTid: Number(bilibiliTid) || 138,
            bilibiliCopyright,
          }),
          ...((variant.platform === 'tiktok' || variant.platform === 'youtube' || variant.platform === 'youtube_shorts') && {
            privacyLevel,
          }),
        },
        ...(options?.nextStatus && { status: options.nextStatus }),
      });
      if (options?.clearSchedule) setScheduledLocal('');
      onPackUpdated(updated);
      toast(
        options?.clearSchedule
          ? '已取消排期'
          : nextScheduledAt
            ? '排期与配置已保存'
            : '当前平台配置已保存并完成规格校验',
        'ok',
      );
    } catch (err) {
      if (err instanceof PublishConflictError) {
        setConflicts(err.conflicts);
        toast(err.message, 'fail');
      } else {
        toast((err as Error).message, 'fail');
      }
    } finally {
      setBusy(null);
    }
  }

  async function handleConfirmManual() {
    setBusy('confirm');
    try {
      const updated = await publishApi.confirmManual(pack.id, variant.id, {
        externalUrl: externalUrl.trim() || null,
      });
      onPackUpdated(updated);
      toast('已确认人工发布并关闭待办提醒', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy(null);
    }
  }

  async function handleCheckConflicts() {
    const iso = fromDatetimeLocal(scheduledLocal);
    if (!accountId || !iso) {
      toast('请先选择绑定账号并填写排期时间', 'info');
      return;
    }
    setBusy('check');
    try {
      const res = await publishApi.checkSchedule({
        accountId,
        scheduledAt: iso,
        excludePackId: pack.id,
        excludeVariantId: variant.id,
      });
      setConflicts(res.conflicts);
      toast(res.ok ? '无排期撞车冲突' : `检测到 ${res.conflicts.length} 项排期冲突`, res.ok ? 'ok' : 'fail');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy(null);
    }
  }

  async function adaptCopyCurrent() {
    setBusy('copy');
    try {
      const res = await publishApi.adaptCopy(pack.id, { platforms: [variant.platform], overwrite: true });
      onPackUpdated(res.pack);
      toast(res.source === 'model' ? '已用 AI 重写本平台文案' : '已按平台规则重新生成文案', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy(null);
    }
  }

  async function adaptMedia(kind: 'cover' | 'video') {
    setBusy(kind);
    try {
      const res = await publishApi.adaptMedia(pack.id, {
        platform: variant.platform,
        kind,
        ...(kind === 'cover' && !pack.explainer && {
          ratio,
          fit,
          ...(coverTitle.trim() && { coverTitle: coverTitle.trim() }),
          ...(coverSubtitle.trim() && { coverSubtitle: coverSubtitle.trim() }),
        }),
        force: true,
      });
      onPackUpdated(res.pack);
      toast(
        kind === 'cover'
          ? `已生成 ${ratio} 适配封面`
          : res.transcodeJob
            ? '已提交平台规格转码任务，完成后自动同步'
            : '已完成视频规格检查',
        'ok',
      );
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusy(null);
    }
  }

  async function copyText(text: string, label: string) {
    if (!text.trim()) {
      toast(`${label}为空`, 'info');
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      toast(`${label}已复制到剪贴板`, 'ok');
    } catch {
      toast('浏览器未允许访问剪贴板，请手动选择复制', 'info');
    }
  }

  const formattedTags = variant.platform === 'xiaohongshu'
    ? parsedTags.map((t) => `#${t}#`).join(' ')
    : parsedTags.map((t) => `#${t}`).join(' ');
  const fullCopyText = [caption.trim(), formattedTags].filter(Boolean).join('\n');

  return (
    <fieldset className="stack publish-fields" disabled={disabled || busy !== null}>
      <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <div className="row wrap" style={{ gap: 8 }}>
          <span className={`badge ${vst.cls}`}>{vst.text}</span>
          <span className="muted small">手动发布 · 支持排期提醒</span>
          {rule?.creatorStudioUrl && (
            <a className="small" href={rule.creatorStudioUrl} target="_blank" rel="noreferrer">
              打开{PUBLISH_PLATFORM_LABELS[variant.platform]}创作者后台 ↗
            </a>
          )}
        </div>
        <div className="row wrap">
          {showCopy && <button type="button" className="btn small" disabled={dirty || copyLocked || published || busy !== null} onClick={() => void adaptCopyCurrent()}>
            {busy === 'copy' ? '重写中…' : 'AI 按当前平台重写'}
          </button>}
          {!dirty && !busy && !disabled && canExport(pack, [variant]) && (
            <a className="btn small" href={publishApi.exportUrl(pack.id, variant.platform)} download>导出本平台 ZIP</a>
          )}
        </div>
      </div>

      {rule && <p className="muted small" style={{ margin: 0 }}>{rule.notes}</p>}

      {variant.validation.errors.length > 0 && (
        <Alert
          type={stage === 'copy' ? 'info' : 'error'}
          showIcon
          title={stage === 'copy' ? '可先编辑文案，导出前请完成以下事项' : '导出前请完成以下事项'}
          description={variant.validation.errors.join('；')}
        />
      )}
      {variant.validation.warnings.length > 0 && (
        <Alert
          type="warning"
          showIcon
          title="平台优化提醒"
          description={variant.validation.warnings.join('；')}
        />
      )}
      {variant.validation.passed && !variant.validation.warnings.length && (
        <Alert type="success" showIcon title={`已符合 ${PUBLISH_PLATFORM_LABELS[variant.platform]} 文案与基础规格要求`} />
      )}

      {showSchedule && (
      <div className="card stack tight" style={{ background: 'var(--surface-2)' }}>
        <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <strong className="small">账号绑定与排期提醒</strong>
          <a className="small" href={href('publish', 'accounts')}>管理矩阵账号 →</a>
        </div>
        <div className="form-row">
          <Field size="md" label="发布账号">
            <select value={accountId} onChange={(e) => { setAccountId(e.target.value); setConflicts([]); }}>
              <option value="">不绑定特定账号</option>
              {(accounts.data ?? []).map((acc) => (
                <option key={acc.id} value={acc.id}>
                  {acc.displayName}{acc.cadenceOverdue ? ' [断更]' : ''}（今日 {acc.todayScheduledOrPublishedCount}/{acc.dailyCap ?? '∞'}）
                </option>
              ))}
            </select>
          </Field>
          <Field size="md" label="定时提醒时间（本地时间）">
            <input type="datetime-local" value={scheduledLocal} onChange={(e) => { setScheduledLocal(e.target.value); setConflicts([]); }} />
          </Field>
          <button type="button" className="btn small" disabled={busy !== null} onClick={() => void handleCheckConflicts()}>
            {busy === 'check' ? '检查中…' : '检测撞车'}
          </button>
          <button type="button" className="btn small primary" disabled={busy !== null} onClick={() => void saveVariant()}>
            保存排期
          </button>
          {variant.scheduledAt && (
            <button type="button" className="btn small" disabled={busy !== null} onClick={() => void saveVariant({ clearSchedule: true })}>
              取消排期
            </button>
          )}
        </div>
        {conflicts.length > 0 && (
          <Alert
            type="error"
            showIcon
            title="检测到同账号排期冲突"
            description={conflicts.map((c) => c.message).join('；')}
            action={(
              <button
                type="button"
                className="btn small"
                disabled={busy !== null}
                onClick={() => void saveVariant({ ignoreConflicts: true })}
              >
                忽略冲突强制排期
              </button>
            )}
          />
        )}
      </div>
      )}

      {showMedia && (
      <div className="card stack tight" style={{ background: 'var(--surface-2)' }}>
        <strong className="small">媒体与封面适配（推荐封面 {rule?.recommendedCoverRatio ?? variant.expectedCoverRatio}）</strong>
        {!pack.explainer && <div className="form-row">
          <Field size="md" label="封面比例">
            <select value={ratio} onChange={(e) => setRatio(e.target.value as PublishCoverRatio)}>
              {(Object.keys(COVER_RATIO_LABELS) as PublishCoverRatio[]).map((r) => (
                <option key={r} value={r}>{COVER_RATIO_LABELS[r]}</option>
              ))}
            </select>
          </Field>
          <Field size="sm" label="裁剪方式">
            <select value={fit} onChange={(e) => setFit(e.target.value as 'contain' | 'cover')}>
              <option value="contain">留白完整构图</option>
              <option value="cover">居中裁切铺满</option>
            </select>
          </Field>
          <Field size="md" label="封面大字（选填）">
            <input maxLength={60} value={coverTitle} onChange={(e) => setCoverTitle(e.target.value)} placeholder="默认使用标题" />
          </Field>
          <Field size="sm" label="封面角标（选填）">
            <input maxLength={40} value={coverSubtitle} onChange={(e) => setCoverSubtitle(e.target.value)} />
          </Field>
        </div>}
        <div className="row wrap">
          {!pack.explainer && <button type="button" className="btn small" disabled={busy !== null} onClick={() => void adaptMedia('cover')}>
            {busy === 'cover' ? '生成封面中…' : '生成 / 重裁平台封面'}
          </button>}
          <button
            type="button"
            className="btn small"
            disabled={busy !== null || !videoAsset || Boolean(variant.transcodeJobId) || published}
            onClick={() => void adaptMedia('video')}
          >
            {variant.transcodeJobId ? '转码进行中…' : busy === 'video' ? '提交转码中…' : '生成规格转码视频'}
          </button>
          {coverAsset && (
            <a className="btn small" href={publishApi.assetUrl(pack.id, coverAsset.id, true)} download>
              下载平台封面 ({coverAsset.ratio ?? ratio})
            </a>
          )}
          {videoAsset && (
            <a className="btn small" href={publishApi.assetUrl(pack.id, videoAsset.id, true)} download>
              下载平台视频
            </a>
          )}
        </div>
        {coverAsset && (
          <div className="row wrap" style={{ alignItems: 'center', gap: 12 }}>
            <img
              src={publishApi.assetUrl(pack.id, coverAsset.id)}
              alt={`${PUBLISH_PLATFORM_LABELS[variant.platform]} 封面预览`}
              style={{ maxWidth: 160, maxHeight: 160, borderRadius: 6, border: '1px solid var(--border)' }}
            />
            <span className="muted small">
              当前封面：{coverAsset.width ?? '-'}×{coverAsset.height ?? '-'} ({coverAsset.ratio ?? '-'})
            </span>
          </div>
        )}
      </div>
      )}

      {showCopy && (
      <div className="stack tight">
        <label className="check-opt">
          <input type="checkbox" checked={copyLocked} onChange={e => setCopyLocked(e.target.checked)} />
          锁定本平台文案，AI 重写时保留
        </label>
        <Field
          size="lg"
          label="作品标题"
          hint={rule
            ? `${titleLen} / ${rule.titleMaxLength}${rule.titleMinLength ? `（建议 ${rule.titleMinLength}–${rule.titleMaxLength}）` : ''}`
            : `${titleLen} 字`}
        >
          <input maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} />
        </Field>

        <Field
          size="full"
          label="正文 / 简介"
          hint={rule ? `${captionLen} / ${rule.captionMaxLength}` : `${captionLen} 字`}
        >
          <textarea rows={5} value={caption} onChange={(e) => setCaption(e.target.value)} />
        </Field>

        <Field
          size="lg"
          label="话题标签"
          hint={rule
            ? `已填 ${parsedTags.length} / 最多 ${rule.maxHashtags} 个（建议 ${rule.recommendedHashtags[0]}–${rule.recommendedHashtags[1]} 个）`
            : `${parsedTags.length} 个`}
        >
          <input value={tagsText} placeholder="#主题 #关键词" onChange={(e) => setTagsText(e.target.value)} />
        </Field>

        <Field
          size="full"
          label="置顶评论（选填）"
          hint={`${pinnedComment.length} / 500`}
        >
          <textarea
            rows={2}
            maxLength={500}
            value={pinnedComment}
            placeholder="发布后置顶到评论区的内容（如补充链接、引导提问、资料获取方式）"
            onChange={(e) => setPinnedComment(e.target.value)}
          />
        </Field>

        <div className="form-row">
          <label className="check-opt">
            <input type="checkbox" checked={aiDeclare} onChange={(e) => setAiDeclare(e.target.checked)} />
            <span>勾选 AI 生成内容声明</span>
          </label>
          {variant.platform === 'bilibili' && (
            <>
              <Field size="xs" label="B站分区 tid">
                <input type="number" min={1} value={bilibiliTid} onChange={(e) => setBilibiliTid(e.target.value)} />
              </Field>
              <Field size="sm" label="投稿类型">
                <select value={bilibiliCopyright} onChange={(e) => setBilibiliCopyright(Number(e.target.value) as 1 | 2)}>
                  <option value={1}>自制</option>
                  <option value={2}>转载</option>
                </select>
              </Field>
            </>
          )}
          {(variant.platform === 'tiktok' || variant.platform === 'youtube' || variant.platform === 'youtube_shorts') && (
            <Field size="sm" label="可见性">
              <select value={privacyLevel} onChange={(e) => setPrivacyLevel(e.target.value as 'public' | 'friends' | 'private')}>
                <option value="public">公开</option>
                <option value="friends">仅好友</option>
                <option value="private">仅自己可见</option>
              </select>
            </Field>
          )}
        </div>
      </div>
      )}

      {(showCopy || showSchedule || dirty) && (
      <div className="row wrap">
        <button type="button" className="btn primary" disabled={busy !== null} onClick={() => void saveVariant()}>
          {busy === 'save' ? '保存中…' : '保存当前平台改动'}
        </button>
        {dirty && <button className="btn" type="button" onClick={resetForm}>撤销修改</button>}
        {showCopy && <>
        <button type="button" className="btn" onClick={() => void copyText(title, '标题')}>
          复制标题
        </button>
        <button type="button" className="btn" onClick={() => void copyText(fullCopyText, '正文与标签')}>
          复制正文 + 标签
        </button>
        <button type="button" className="btn" onClick={() => void copyText(caption, '正文')}>复制正文</button>
        <button type="button" className="btn" onClick={() => void copyText(formattedTags, '标签')}>复制标签</button>
        {pinnedComment.trim() && (
          <button type="button" className="btn" onClick={() => void copyText(pinnedComment.trim(), '置顶评论')}>
            复制置顶评论
          </button>
        )}
        </>}
      </div>
      )}

      {showSchedule && (
      <div className="card stack tight" style={{ background: 'var(--surface-2)' }}>
        <strong className="small">手动发布回填确认</strong>
        <div className="form-row">
          <Field size="lg" label="已发布作品链接（选填）">
            <input
              type="url"
              value={externalUrl}
              placeholder="粘贴发布后的作品链接留档"
              onChange={(e) => setExternalUrl(e.target.value)}
            />
          </Field>
          {variant.status === 'published_manual' ? (
            <button type="button" className="btn" disabled={busy !== null} onClick={() => void saveVariant({ nextStatus: 'ready' })}>
              取消已发布标记
            </button>
          ) : (
            <button type="button" className="btn primary" disabled={busy !== null || !canExport(pack, [variant])} onClick={() => void handleConfirmManual()}>
              {busy === 'confirm' ? '确认中…' : '确认已手动发布'}
            </button>
          )}
        </div>
      </div>
      )}
    </fieldset>
  );
}
