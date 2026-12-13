import { Alert } from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { api, type CharacterProfile, type SceneAsset } from '../api';
import {
  BATCH_ITEM_STATUS_LABELS,
  BATCH_KIND_LABELS,
  BATCH_STAGE_LABELS,
  BATCH_STATUS_LABELS,
  batchApi,
  type BatchItemView,
  type BatchKind,
  type BatchListItemView,
  type BatchStatus,
  type BatchView,
  type CreateBatchRequest,
  type DanceVariantBatchInputItem,
  type VlogTopicBatchInputItem,
} from '../batch-api';
import { OutfitPickerModal } from '../components/OutfitPickerModal';
import { useConfirmAction } from '../components/WorkspaceTheme';
import { Empty, ErrorBox, Field, Loading } from '../components/ui';
import {
  DANCE_MOTION_MODELS,
  danceApi,
  dancePoolApi,
  type DanceAudioMode,
  type DanceOrientation,
} from '../dance-api';
import { go, href, useAsync, useToast } from '../hooks';
import { readIntelDraft } from '../intelligence-handoff';
import { SEGMENT_MODE_LABELS, vlogApi, type SegmentMode } from '../vlog-api';

const MAX_BATCH_ITEMS = 50;

function fmtTime(iso?: string): string {
  if (!iso) return '-';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return '-';
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

interface PresetTarget {
  idea?: string;
  story?: string;
  kind: BatchKind;
  vlogProjectId?: string;
  dancePoolItemId?: string;
  danceProjectId?: string;
}

function parsePreset(route: string[]): PresetTarget | null {
  if (route[0] !== 'new') return null;
  const mode = route[1];
  if (mode === 'vlog_topics' && route[2] === 'idea') return { kind: 'vlog_topics', idea: route[3] };
  if (mode === 'vlog_topics' && route[2] === 'draft') {
    const draft = readIntelDraft(route[3]);
    return { kind: 'vlog_topics', idea: draft?.topic, story: draft?.story };
  }
  const targetId = route[2];
  if (mode === 'vlog_topics') return { kind: 'vlog_topics', vlogProjectId: targetId };
  if (mode === 'vlog_template') return { kind: 'vlog_template', vlogProjectId: targetId };
  if (mode === 'dance_variants') return { kind: 'dance_variants', danceProjectId: targetId };
  if (mode === 'dance_variants_pool') return { kind: 'dance_variants', dancePoolItemId: targetId };
  return { kind: 'vlog_topics' };
}

export function Batches({ route = [] }: { route?: string[] }) {
  const toast = useToast();
  const confirmAction = useConfirmAction();
  const preset = useMemo(() => parsePreset(route), [route]);
  const routeBatchId = route[0] && route[0] !== 'new' ? route[0] : undefined;

  const [filterKind, setFilterKind] = useState<BatchKind | ''>('');
  const [filterStatus, setFilterStatus] = useState<BatchStatus | ''>('');
  const [showCreate, setShowCreate] = useState(() => Boolean(preset));
  const [selectedId, setSelectedId] = useState<string | undefined>(routeBatchId);

  const listLoader = useCallback(
    () => batchApi.list({ kind: filterKind, status: filterStatus }),
    [filterKind, filterStatus],
  );
  const batches = useAsync(listLoader, [listLoader]);
  const vlogs = useAsync(vlogApi.list, []);
  const roles = useAsync(vlogApi.roles, []);
  const scenes = useAsync(api.scenes, []);
  const pool = useAsync(dancePoolApi.list, []);
  const danceProjects = useAsync(danceApi.list, []);

  const [detail, setDetail] = useState<BatchView | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [retrying, setRetrying] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  useEffect(() => {
    if (preset) {
      setShowCreate(true);
    } else if (routeBatchId) {
      setSelectedId(routeBatchId);
    }
  }, [preset, routeBatchId]);

  useEffect(() => {
    if (!routeBatchId && !selectedId && batches.data?.length) {
      setSelectedId(batches.data[0].id);
    }
  }, [batches.data, routeBatchId, selectedId]);

  useEffect(() => {
    if (!batches.data?.some((b) => b.status === 'queued' || b.status === 'running')) return;
    const timer = window.setTimeout(() => {
      void batchApi.list({ kind: filterKind, status: filterStatus }).then(batches.setData).catch(() => {});
    }, 4000);
    return () => window.clearTimeout(timer);
  }, [batches.data, batches.setData, filterKind, filterStatus]);

  const loadDetail = useCallback(async (id: string, silent = false) => {
    if (!silent) {
      setDetailLoading(true);
      setDetailError('');
    }
    try {
      const next = await batchApi.get(id);
      setDetail(next);
      setDetailError('');
    } catch (err) {
      if (!silent) setDetailError((err as Error).message);
    } finally {
      if (!silent) setDetailLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      setDetailError('');
      return;
    }
    void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  const detailActive = detail && (detail.status === 'queued' || detail.status === 'running');
  useEffect(() => {
    if (!selectedId || !detailActive) return;
    let alive = true;
    const timer = window.setTimeout(async () => {
      try {
        const next = await batchApi.get(selectedId);
        if (!alive) return;
        setDetail(next);
        if (next.status !== 'queued' && next.status !== 'running') {
          batches.reload();
        }
      } catch {
        // 后台轮询失败不打断界面，等待下一轮重试
      }
    }, 3000);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [selectedId, detailActive, detail?.updatedAt, batches]);

  async function handleRetry(batchId: string, itemIds?: string[]) {
    const key = itemIds?.length ? itemIds[0] : 'all';
    setRetrying(key);
    try {
      const res = await batchApi.retryFailed(batchId, itemIds);
      setDetail(res.batch);
      batches.reload();
      toast(
        res.retriedItemIds.length
          ? `已重新提交 ${res.retriedItemIds.length} 个失败子任务`
          : '没有需要重试的失败项',
        res.retriedItemIds.length ? 'ok' : 'info',
      );
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setRetrying(null);
    }
  }

  async function handleDelete(item: Pick<BatchListItemView, 'id' | 'title'>) {
    if (!await confirmAction(`删除批量任务「${item.title}」？\n仅删除批次聚合记录，已生成的频道剧集与作品文件保留。`)) {
      return;
    }
    setDeletingId(item.id);
    try {
      await batchApi.remove(item.id);
      if (selectedId === item.id) {
        setSelectedId(undefined);
        setDetail(null);
        if (routeBatchId === item.id) go('batches');
      }
      batches.reload();
      toast('批量任务记录已删除', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setDeletingId(null);
    }
  }

  const activeBatch = detail && detail.id === selectedId ? detail : null;

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>批量生产</h1>
          <div className="muted">
            一键发起单频道多选题、一模板分发多频道或动作 × 多角色/服装批量变体，实时跟踪进度并支持失败项一键重试
          </div>
        </div>
        <div className="row wrap">
          <button type="button" className="btn" onClick={() => {
            batches.reload();
            if (selectedId) void loadDetail(selectedId);
          }}>
            刷新进度
          </button>
          <button type="button" className={`btn ${showCreate ? '' : 'primary'}`} onClick={() => setShowCreate((v) => !v)}>
            {showCreate ? '收起发起面板' : '＋ 新建批量任务'}
          </button>
        </div>
      </div>

      {showCreate && (
        <BatchCreateCard
          preset={preset}
          vlogs={vlogs.data ?? []}
          roles={roles.data ?? []}
          scenes={scenes.data ?? []}
          poolItems={(pool.data ?? []).filter((item) => item.status === 'ready')}
          danceProjects={(danceProjects.data ?? []).filter((item) => Boolean(item.reference))}
          onCreated={(created) => {
            setShowCreate(false);
            setSelectedId(created.id);
            setDetail(created);
            batches.reload();
            go('batches', created.id);
          }}
        />
      )}

      <div className="card stack">
        <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <h2>批次列表</h2>
          <div className="filter-bar">
            <Field size="sm" label="任务类型">
              <select value={filterKind} onChange={(e) => setFilterKind(e.target.value as BatchKind | '')}>
                <option value="">全部类型</option>
                {(Object.keys(BATCH_KIND_LABELS) as BatchKind[]).map((k) => (
                  <option key={k} value={k}>{BATCH_KIND_LABELS[k]}</option>
                ))}
              </select>
            </Field>
            <Field size="sm" label="批次状态">
              <select value={filterStatus} onChange={(e) => setFilterStatus(e.target.value as BatchStatus | '')}>
                <option value="">全部状态</option>
                {(Object.keys(BATCH_STATUS_LABELS) as BatchStatus[]).map((s) => (
                  <option key={s} value={s}>{BATCH_STATUS_LABELS[s].text}</option>
                ))}
              </select>
            </Field>
            {(filterKind || filterStatus) && (
              <button type="button" className="btn" onClick={() => { setFilterKind(''); setFilterStatus(''); }}>
                重置筛选
              </button>
            )}
          </div>
        </div>

        {batches.error ? (
          <ErrorBox error={batches.error} onRetry={batches.reload} />
        ) : !batches.data ? (
          <Loading />
        ) : !batches.data.length ? (
          <Empty title="还没有批量任务">
            点击右上角「＋ 新建批量任务」发起第一批自动生产，或从 Vlog / 动作复刻页一键带入。
          </Empty>
        ) : (
          <div className="batch-list">
            {batches.data.map((item) => {
              const st = BATCH_STATUS_LABELS[item.status];
              const isSelected = item.id === selectedId;
              const isBusy = item.status === 'queued' || item.status === 'running';
              return (
                <div
                  key={item.id}
                  className={`batch-row-card ${isSelected ? 'on' : ''}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => {
                    setSelectedId(item.id);
                    go('batches', item.id);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setSelectedId(item.id);
                      go('batches', item.id);
                    }
                  }}
                >
                  <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                    <div className="row wrap" style={{ gap: 8 }}>
                      <strong>{item.title}</strong>
                      <span className="badge">{BATCH_KIND_LABELS[item.kind]}</span>
                      <span className={`badge ${st.cls}`}>{st.text}</span>
                    </div>
                    <div className="row wrap" style={{ gap: 8 }}>
                      <span className="muted small">{fmtTime(item.createdAt)}</span>
                      <button
                        type="button"
                        className="btn small danger"
                        disabled={isBusy || deletingId === item.id}
                        title={isBusy ? '运行中批次不可删除' : '删除批次记录'}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDelete(item);
                        }}
                      >
                        {deletingId === item.id ? '删除中…' : '删除'}
                      </button>
                    </div>
                  </div>
                  <div className="row wrap batch-row-meta">
                    <div className="progress grow" style={{ minWidth: 140 }}>
                      <div className="progress-fill" style={{ width: `${item.summary.progressRate}%` }} />
                    </div>
                    <span className="small">
                      完成 {item.summary.succeeded}/{item.summary.total}
                      {item.summary.running > 0 ? ` · 运行 ${item.summary.running}` : ''}
                      {item.summary.queued > 0 ? ` · 排队 ${item.summary.queued}` : ''}
                      {item.summary.failed > 0 ? ` · 失败 ${item.summary.failed}` : ''}
                      {` · 总进度 ${item.summary.progressRate}%`}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {selectedId && (
        <section className="card stack">
          {detailError ? (
            <ErrorBox error={detailError} onRetry={() => void loadDetail(selectedId)} />
          ) : detailLoading && !activeBatch ? (
            <Loading text="读取批次进度…" />
          ) : activeBatch ? (
            <BatchDetailPanel
              batch={activeBatch}
              retrying={retrying}
              deleting={deletingId === activeBatch.id}
              onRefresh={() => void loadDetail(activeBatch.id)}
              onRetry={(itemIds) => void handleRetry(activeBatch.id, itemIds)}
              onDelete={() => void handleDelete(activeBatch)}
            />
          ) : null}
        </section>
      )}
    </div>
  );
}

function BatchDetailPanel({
  batch,
  retrying,
  deleting,
  onRefresh,
  onRetry,
  onDelete,
}: {
  batch: BatchView;
  retrying: string | null;
  deleting: boolean;
  onRefresh: () => void;
  onRetry: (itemIds?: string[]) => void;
  onDelete: () => void;
}) {
  const st = BATCH_STATUS_LABELS[batch.status];
  const isBusy = batch.status === 'queued' || batch.status === 'running';
  const { summary } = batch;

  return (
    <div className="stack">
      <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <div className="stack" style={{ gap: 4 }}>
          <div className="row wrap" style={{ gap: 8 }}>
            <h2 style={{ margin: 0 }}>{batch.title}</h2>
            <span className="badge">{BATCH_KIND_LABELS[batch.kind]}</span>
            <span className={`badge ${st.cls}`}>{st.text}</span>
          </div>
          <div className="muted small">
            批次 ID <code>{batch.id}</code> · 创建于 {fmtTime(batch.createdAt)} · 更新于 {fmtTime(batch.updatedAt)}
          </div>
        </div>
        <div className="row wrap">
          {summary.failed > 0 && (
            <button
              type="button"
              className="btn primary"
              disabled={retrying !== null}
              onClick={() => onRetry()}
            >
              {retrying === 'all' ? '正在重试…' : `一键重试全部失败项 (${summary.failed})`}
            </button>
          )}
          <button type="button" className="btn" onClick={onRefresh}>
            刷新
          </button>
          <button
            type="button"
            className="btn danger"
            disabled={isBusy || deleting}
            onClick={onDelete}
          >
            {deleting ? '删除中…' : '删除批次'}
          </button>
        </div>
      </div>

      <div className="batch-summary-grid">
        <div className="batch-stat">
          <span className="muted small">总子任务</span>
          <strong>{summary.total}</strong>
        </div>
        <div className="batch-stat">
          <span className="muted small">已完成</span>
          <strong className="batch-num-ok">{summary.succeeded}</strong>
        </div>
        <div className="batch-stat">
          <span className="muted small">执行中 / 排队</span>
          <strong>{summary.running} / {summary.queued}</strong>
        </div>
        <div className="batch-stat">
          <span className="muted small">失败</span>
          <strong className={summary.failed > 0 ? 'batch-num-fail' : ''}>{summary.failed}</strong>
        </div>
        <div className="batch-stat batch-stat-wide">
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <span className="muted small">完成率 {summary.completionRate}% · 加权总进度 {summary.progressRate}%</span>
          </div>
          <div className="progress">
            <div className="progress-fill" style={{ width: `${summary.progressRate}%` }} />
          </div>
        </div>
      </div>

      {summary.failed > 0 && (
        <Alert
          type="warning"
          showIcon
          title={`当前有 ${summary.failed} 个子任务失败，已成功子任务会保留；点击「一键重试全部失败项」或单行「重试」即可断点续跑。`}
        />
      )}

      <div style={{ overflowX: 'auto' }}>
        <table className="table compact">
          <thead>
            <tr>
              <th>#</th>
              <th>子任务</th>
              <th>状态 / 阶段</th>
              <th>进度</th>
              <th>重试</th>
              <th>错误信息</th>
              <th>结果与操作</th>
            </tr>
          </thead>
          <tbody>
            {batch.items.map((item: BatchItemView) => {
              const itemSt = BATCH_ITEM_STATUS_LABELS[item.status];
              const stageLabel = item.stage ? (BATCH_STAGE_LABELS[item.stage] ?? item.stage) : '-';
              return (
                <tr key={item.id} className={item.status === 'failed' ? 'failed-row' : ''}>
                  <td className="muted small">{item.index + 1}</td>
                  <td>
                    <div>{item.label}</div>
                    {(item.characterName || item.outfitId) && (
                      <div className="muted small">
                        {item.characterName ? `角色：${item.characterName}` : ''}
                        {item.characterName && item.outfitId ? ' · ' : ''}
                        {item.outfitId ? `服装：${item.outfitId}` : ''}
                      </div>
                    )}
                  </td>
                  <td>
                    <div className="row wrap" style={{ gap: 6 }}>
                      <span className={`badge ${itemSt.cls}`}>{itemSt.text}</span>
                      <span className="muted small">{stageLabel}</span>
                    </div>
                  </td>
                  <td className="batch-progress-cell">
                    <div className="row" style={{ gap: 8 }}>
                      <div className="progress grow">
                        <div className="progress-fill" style={{ width: `${item.progress}%` }} />
                      </div>
                      <span className="muted small">{item.progress}%</span>
                    </div>
                  </td>
                  <td className="muted small">{item.retryCount}</td>
                  <td className="small" style={{ maxWidth: 260, overflowWrap: 'anywhere' }}>
                    {item.error ? <span className="error-inline">{item.error}</span> : <span className="muted">—</span>}
                  </td>
                  <td>
                    <div className="row wrap" style={{ gap: 6 }}>
                      {item.downloadPath && (
                        <a className="btn small" href={batchApi.mediaUrl(item.downloadPath)} download>
                          下载视频
                        </a>
                      )}
                      {item.coverDownloadPath && (
                        <a className="btn small" href={batchApi.mediaUrl(item.coverDownloadPath)} download>
                          下载封面
                        </a>
                      )}
                      {item.projectId && item.episodeId && (
                        <a className="btn small" href={href('vlog', item.projectId, 'story', item.episodeId)}>
                          查看故事
                        </a>
                      )}
                      {item.status === 'failed' && (
                        <button
                          type="button"
                          className="btn small primary"
                          disabled={retrying !== null}
                          onClick={() => onRetry([item.id])}
                        >
                          {retrying === item.id ? '重试中…' : '重试'}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

interface TopicDraftRow extends VlogTopicBatchInputItem {
  _key: number;
}

interface DanceVariantDraftRow extends DanceVariantBatchInputItem {
  _key: number;
}

function BatchCreateCard({
  preset,
  vlogs,
  roles,
  scenes,
  poolItems,
  danceProjects,
  onCreated,
}: {
  preset: PresetTarget | null;
  vlogs: Awaited<ReturnType<typeof vlogApi.list>>;
  roles: CharacterProfile[];
  scenes: SceneAsset[];
  poolItems: Awaited<ReturnType<typeof dancePoolApi.list>>;
  danceProjects: Awaited<ReturnType<typeof danceApi.list>>;
  onCreated: (batch: BatchView) => void;
}) {
  const toast = useToast();
  const nextRowKey = useRef(1);
  const requestIdRef = useRef<string | null>(null);
  const [kind, setKind] = useState<BatchKind>(preset?.kind ?? 'vlog_topics');
  const [title, setTitle] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // 1) vlog_topics state
  const [topicsProjectId, setTopicsProjectId] = useState(preset?.vlogProjectId ?? '');
  const [topicsSegmentMode, setTopicsSegmentMode] = useState<SegmentMode>('auto');
  const [topicsSceneId, setTopicsSceneId] = useState('');
  const [bulkText, setBulkText] = useState('');
  const [topics, setTopics] = useState<TopicDraftRow[]>([{ _key: 0, topic: preset?.idea || '', story: preset?.story || '' }]);

  // 2) vlog_template state
  const [templateProjectIds, setTemplateProjectIds] = useState<string[]>(
    preset?.vlogProjectId ? [preset.vlogProjectId] : [],
  );
  const [templateTopic, setTemplateTopic] = useState('');
  const [templateStory, setTemplateStory] = useState('');
  const [templateSegmentMode, setTemplateSegmentMode] = useState<SegmentMode>('auto');
  const [templateSceneId, setTemplateSceneId] = useState('');

  // 3) dance_variants state
  const [danceSourceMode, setDanceSourceMode] = useState<'pool' | 'project'>(
    preset?.danceProjectId ? 'project' : 'pool',
  );
  const [sourcePoolItemId, setSourcePoolItemId] = useState(preset?.dancePoolItemId ?? '');
  const [sourceDanceProjectId, setSourceDanceProjectId] = useState(preset?.danceProjectId ?? '');
  const [motionModel, setMotionModel] = useState<string>(DANCE_MOTION_MODELS[0].id);
  const [orientation, setOrientation] = useState<DanceOrientation>('video');
  const [keepAudio, setKeepAudio] = useState<DanceAudioMode>('reference');
  const [useReferenceFirst, setUseReferenceFirst] = useState(true);
  const [usePortrait, setUsePortrait] = useState(true);
  const [useScene, setUseScene] = useState(true);
  const [framePromptA, setFramePromptA] = useState('');
  const [motionPrompt, setMotionPrompt] = useState('');
  const [variants, setVariants] = useState<DanceVariantDraftRow[]>([]);
  const [outfitTargetKey, setOutfitTargetKey] = useState<number | null>(null);

  useEffect(() => {
    if (!preset) return;
    setKind(preset.kind);
    if (preset.idea || preset.story) {
      setTopics([{ _key: nextRowKey.current++, topic: preset.idea || '', story: preset.story || '' }]);
    }
    if (preset.vlogProjectId) {
      setTopicsProjectId(preset.vlogProjectId);
      setTemplateProjectIds([preset.vlogProjectId]);
    }
    if (preset.danceProjectId) {
      setDanceSourceMode('project');
      setSourceDanceProjectId(preset.danceProjectId);
    }
    if (preset.dancePoolItemId) {
      setDanceSourceMode('pool');
      setSourcePoolItemId(preset.dancePoolItemId);
    }
  }, [preset]);

  useEffect(() => {
    if (!topicsProjectId && vlogs.length) setTopicsProjectId(vlogs[0].id);
  }, [vlogs, topicsProjectId]);

  useEffect(() => {
    if (!sourcePoolItemId && poolItems.length) setSourcePoolItemId(poolItems[0].id);
  }, [poolItems, sourcePoolItemId]);

  useEffect(() => {
    if (!sourceDanceProjectId && danceProjects.length) setSourceDanceProjectId(danceProjects[0].id);
  }, [danceProjects, sourceDanceProjectId]);

  useEffect(() => {
    if (!variants.length && roles.length) {
      setVariants([{ _key: nextRowKey.current++, characterId: roles[0].id }]);
    }
  }, [roles, variants.length]);

  const resetIdempotency = () => {
    requestIdRef.current = null;
  };

  function importBulkTopics() {
    const lines = bulkText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (!lines.length) {
      toast('请先粘贴至少一行选题', 'info');
      return;
    }
    const existing = topics.filter((item) => item.topic.trim() || item.story?.trim());
    const parsed: TopicDraftRow[] = lines.map((line) => {
      const sep = line.includes('|') ? '|' : line.includes('｜') ? '｜' : null;
      if (sep) {
        const [head, ...rest] = line.split(sep);
        return { _key: nextRowKey.current++, topic: head.trim().slice(0, 300), story: rest.join(sep).trim().slice(0, 600) };
      }
      return { _key: nextRowKey.current++, topic: line.slice(0, 300), story: '' };
    });
    const combined = [...existing, ...parsed].slice(0, MAX_BATCH_ITEMS);
    setTopics(combined);
    setBulkText('');
    resetIdempotency();
    if (existing.length + parsed.length > MAX_BATCH_ITEMS) {
      toast(`单批上限 ${MAX_BATCH_ITEMS} 条，已截取前 ${MAX_BATCH_ITEMS} 条`, 'info');
    } else {
      toast(`已导入 ${parsed.length} 条选题`, 'ok');
    }
  }

  function addRolePresets() {
    if (!roles.length) return;
    const existingIds = new Set(variants.map((v) => v.characterId));
    const missing = roles.filter((r) => !existingIds.has(r.id));
    const toAdd = (missing.length ? missing : roles).slice(0, Math.max(0, MAX_BATCH_ITEMS - variants.length));
    if (!toAdd.length) {
      toast(`单批最多 ${MAX_BATCH_ITEMS} 组变体`, 'info');
      return;
    }
    setVariants((prev) => [
      ...prev,
      ...toAdd.map((r) => ({ _key: nextRowKey.current++, characterId: r.id })),
    ]);
    resetIdempotency();
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (submitting) return;
    let payload: CreateBatchRequest;
    const trimmedTitle = title.trim() || undefined;

    if (kind === 'vlog_topics') {
      if (!topicsProjectId) {
        toast('请选择目标 Vlog 频道', 'fail');
        return;
      }
      const validTopics = topics
        .map(({ topic, story, sceneId, segmentMode }) => ({
          topic: topic.trim(),
          ...(story?.trim() && { story: story.trim() }),
          ...(sceneId && { sceneId }),
          ...(segmentMode && { segmentMode }),
        }))
        .filter((item) => item.topic);
      if (!validTopics.length || validTopics.length > MAX_BATCH_ITEMS) {
        toast(`请填写 1–${MAX_BATCH_ITEMS} 条选题`, 'fail');
        return;
      }
      payload = {
        kind: 'vlog_topics',
        ...(trimmedTitle && { title: trimmedTitle }),
        projectId: topicsProjectId,
        segmentMode: topicsSegmentMode,
        ...(topicsSceneId && { sceneId: topicsSceneId }),
        topics: validTopics,
      };
    } else if (kind === 'vlog_template') {
      if (!templateProjectIds.length || templateProjectIds.length > MAX_BATCH_ITEMS) {
        toast(`请选择 1–${MAX_BATCH_ITEMS} 个目标 Vlog 频道`, 'fail');
        return;
      }
      if (!templateTopic.trim()) {
        toast('请填写模板主题', 'fail');
        return;
      }
      payload = {
        kind: 'vlog_template',
        ...(trimmedTitle && { title: trimmedTitle }),
        projectIds: templateProjectIds,
        topic: templateTopic.trim(),
        ...(templateStory.trim() && { story: templateStory.trim() }),
        segmentMode: templateSegmentMode,
        ...(templateSceneId && { sceneId: templateSceneId }),
      };
    } else {
      const refId = danceSourceMode === 'pool' ? sourcePoolItemId : sourceDanceProjectId;
      if (!refId) {
        toast('请选择参考视频来源', 'fail');
        return;
      }
      const validVariants = variants
        .filter((v) => v.characterId)
        .map(({ _key: _omit, ...rest }) => ({
          characterId: rest.characterId,
          ...(rest.sceneId && { sceneId: rest.sceneId }),
          ...(rest.outfitId && { outfitId: rest.outfitId }),
          ...(rest.title?.trim() && { title: rest.title.trim() }),
          ...(rest.coverTitle?.trim() && { coverTitle: rest.coverTitle.trim() }),
          ...(rest.coverSubtitle?.trim() && { coverSubtitle: rest.coverSubtitle.trim() }),
        }));
      if (!validVariants.length || validVariants.length > MAX_BATCH_ITEMS) {
        toast(`请配置 1–${MAX_BATCH_ITEMS} 组角色/服装变体`, 'fail');
        return;
      }
      payload = {
        kind: 'dance_variants',
        ...(trimmedTitle && { title: trimmedTitle }),
        ...(danceSourceMode === 'pool' ? { sourcePoolItemId } : { sourceDanceProjectId }),
        motionModel,
        characterOrientation: orientation,
        keepAudio: keepAudio,
        ...(framePromptA.trim() && { framePromptA: framePromptA.trim() }),
        ...(motionPrompt.trim() && { motionPrompt: motionPrompt.trim() }),
        useReferenceFirst,
        usePortrait,
        useScene,
        variants: validVariants,
      };
    }

    setSubmitting(true);
    try {
      const key = (requestIdRef.current ??= crypto.randomUUID());
      const created = await batchApi.create(payload, key);
      requestIdRef.current = null;
      toast(`批量任务「${created.title}」已创建（${created.summary.total} 项）`, 'ok');
      onCreated(created);
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setSubmitting(false);
    }
  }

  const editingOutfitRow = variants.find((v) => v._key === outfitTargetKey);

  return (
    <form className="card stack" onSubmit={(e) => void handleSubmit(e)}>
      <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <h2 style={{ margin: 0 }}>新建批量任务</h2>
        <div className="seg" role="tablist" aria-label="批量生产模式">
          {(Object.keys(BATCH_KIND_LABELS) as BatchKind[]).map((k) => (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={kind === k}
              className={kind === k ? 'on' : ''}
              onClick={() => {
                setKind(k);
                resetIdempotency();
              }}
            >
              {BATCH_KIND_LABELS[k]}
            </button>
          ))}
        </div>
      </div>

      <Field size="md" label="批次名称（选填）" hint="留空时自动按频道/主题命名">
        <input
          maxLength={80}
          value={title}
          placeholder="例如：12月第2周萌宠日更批产"
          onChange={(e) => {
            setTitle(e.target.value);
            resetIdempotency();
          }}
        />
      </Field>

      {kind === 'vlog_topics' && (
        <div className="stack">
          {!vlogs.length ? (
            <Alert
              type="info"
              showIcon
              title="还没有 Vlog 频道"
              description={<>请先到 <a href={href('vlog', 'new')}>新建角色 Vlog</a> 创建一个频道后再批量投喂选题。</>}
            />
          ) : (
            <>
              <div className="form-row">
                <Field size="md" label="目标 Vlog 频道">
                  <select
                    required
                    value={topicsProjectId}
                    onChange={(e) => {
                      setTopicsProjectId(e.target.value);
                      resetIdempotency();
                    }}
                  >
                    {vlogs.map((v) => (
                      <option key={v.id} value={v.id}>{v.title}（{v.characterName}）</option>
                    ))}
                  </select>
                </Field>
                <Field size="md" label="默认片段模式">
                  <select
                    value={topicsSegmentMode}
                    onChange={(e) => {
                      setTopicsSegmentMode(e.target.value as SegmentMode);
                      resetIdempotency();
                    }}
                  >
                    {(Object.keys(SEGMENT_MODE_LABELS) as SegmentMode[]).map((m) => (
                      <option key={m} value={m}>{SEGMENT_MODE_LABELS[m]}</option>
                    ))}
                  </select>
                </Field>
                <Field size="md" label="默认常驻场景（选填）">
                  <select
                    value={topicsSceneId}
                    onChange={(e) => {
                      setTopicsSceneId(e.target.value);
                      resetIdempotency();
                    }}
                  >
                    <option value="">不预设场景</option>
                    {scenes.map((sc) => (
                      <option key={sc.id} value={sc.id}>{sc.name}</option>
                    ))}
                  </select>
                </Field>
              </div>

              <div className="card stack tight" style={{ background: 'var(--surface-2)' }}>
                <Field
                  size="full"
                  label="快速批量粘贴选题（可选）"
                  hint="每行一条；可用「主题 | 故事简述」同时填入故事补充"
                >
                  <textarea
                    rows={3}
                    value={bulkText}
                    placeholder={'早起巡逻客厅阳光区 | 猫咪检查窗台和猫粮碗\n深夜拆快递箱 | 发现纸箱比玩具更好玩'}
                    onChange={(e) => setBulkText(e.target.value)}
                  />
                </Field>
                <div>
                  <button type="button" className="btn small" onClick={importBulkTopics}>
                    解析导入到选题列表
                  </button>
                </div>
              </div>

              <div className="stack tight">
                <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong>选题列表（{topics.length} / {MAX_BATCH_ITEMS}）</strong>
                  <button
                    type="button"
                    className="btn small"
                    disabled={topics.length >= MAX_BATCH_ITEMS}
                    onClick={() => {
                      setTopics((prev) => [...prev, { _key: nextRowKey.current++, topic: '', story: '' }]);
                      resetIdempotency();
                    }}
                  >
                    ＋ 添加一条选题
                  </button>
                </div>
                {topics.map((item, idx) => (
                  <div key={item._key} className="batch-item-row">
                    <span className="muted small">#{idx + 1}</span>
                    <div className="form-row grow">
                      <Field size="md" label="选题标题">
                        <input
                          required
                          maxLength={300}
                          value={item.topic}
                          placeholder="本期视频主题"
                          onChange={(e) => {
                            const val = e.target.value;
                            setTopics((prev) => prev.map((row) => row._key === item._key ? { ...row, topic: val } : row));
                            resetIdempotency();
                          }}
                        />
                      </Field>
                      <Field size="lg" label="故事补充（选填）">
                        <input
                          maxLength={600}
                          value={item.story ?? ''}
                          placeholder="留空则由 AI 结合角色记忆自动编排"
                          onChange={(e) => {
                            const val = e.target.value;
                            setTopics((prev) => prev.map((row) => row._key === item._key ? { ...row, story: val } : row));
                            resetIdempotency();
                          }}
                        />
                      </Field>
                      <Field size="sm" label="覆盖场景">
                        <select
                          value={item.sceneId ?? ''}
                          onChange={(e) => {
                            const val = e.target.value || undefined;
                            setTopics((prev) => prev.map((row) => row._key === item._key ? { ...row, sceneId: val } : row));
                            resetIdempotency();
                          }}
                        >
                          <option value="">沿用默认</option>
                          {scenes.map((sc) => (
                            <option key={sc.id} value={sc.id}>{sc.name}</option>
                          ))}
                        </select>
                      </Field>
                      <Field size="sm" label="覆盖分段">
                        <select
                          value={item.segmentMode ?? ''}
                          onChange={(e) => {
                            const val = (e.target.value || undefined) as SegmentMode | undefined;
                            setTopics((prev) => prev.map((row) => row._key === item._key ? { ...row, segmentMode: val } : row));
                            resetIdempotency();
                          }}
                        >
                          <option value="">沿用默认</option>
                          {(Object.keys(SEGMENT_MODE_LABELS) as SegmentMode[]).map((m) => (
                            <option key={m} value={m}>{SEGMENT_MODE_LABELS[m]}</option>
                          ))}
                        </select>
                      </Field>
                      {topics.length > 1 && (
                        <button
                          type="button"
                          className="btn small danger"
                          onClick={() => {
                            setTopics((prev) => prev.filter((row) => row._key !== item._key));
                            resetIdempotency();
                          }}
                        >
                          移除
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      )}

      {kind === 'vlog_template' && (
        <div className="stack">
          {!vlogs.length ? (
            <Alert
              type="info"
              showIcon
              title="还没有 Vlog 频道"
              description={<>请先创建至少一个 Vlog 频道，再进行多频道模板分发。</>}
            />
          ) : (
            <>
              <div className="stack tight">
                <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong>选择目标频道（已选 {templateProjectIds.length} / {vlogs.length}）</strong>
                  <div className="row wrap">
                    <button
                      type="button"
                      className="btn small"
                      onClick={() => {
                        setTemplateProjectIds(vlogs.slice(0, MAX_BATCH_ITEMS).map((v) => v.id));
                        resetIdempotency();
                      }}
                    >
                      全选
                    </button>
                    <button
                      type="button"
                      className="btn small"
                      onClick={() => {
                        setTemplateProjectIds([]);
                        resetIdempotency();
                      }}
                    >
                      清空
                    </button>
                  </div>
                </div>
                <div className="row wrap">
                  {vlogs.map((v) => {
                    const checked = templateProjectIds.includes(v.id);
                    return (
                      <label key={v.id} className="check-opt">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            const on = e.target.checked;
                            setTemplateProjectIds((prev) =>
                              on ? [...new Set([...prev, v.id])].slice(0, MAX_BATCH_ITEMS) : prev.filter((id) => id !== v.id),
                            );
                            resetIdempotency();
                          }}
                        />
                        <span>{v.title}（{v.characterName}）</span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <Field size="lg" label="统一模板主题">
                <input
                  required
                  maxLength={300}
                  value={templateTopic}
                  placeholder="例如：周末午后治愈系独处日常"
                  onChange={(e) => {
                    setTemplateTopic(e.target.value);
                    resetIdempotency();
                  }}
                />
              </Field>
              <Field size="full" label="故事框架（选填）" hint="各频道会自动代入自身角色身份与语言风格改编">
                <textarea
                  rows={3}
                  maxLength={600}
                  value={templateStory}
                  placeholder="可写通用的故事结构或三段式起承转合…"
                  onChange={(e) => {
                    setTemplateStory(e.target.value);
                    resetIdempotency();
                  }}
                />
              </Field>
              <div className="form-row">
                <Field size="md" label="片段模式">
                  <select
                    value={templateSegmentMode}
                    onChange={(e) => {
                      setTemplateSegmentMode(e.target.value as SegmentMode);
                      resetIdempotency();
                    }}
                  >
                    {(Object.keys(SEGMENT_MODE_LABELS) as SegmentMode[]).map((m) => (
                      <option key={m} value={m}>{SEGMENT_MODE_LABELS[m]}</option>
                    ))}
                  </select>
                </Field>
                <Field size="md" label="默认场景（选填）">
                  <select
                    value={templateSceneId}
                    onChange={(e) => {
                      setTemplateSceneId(e.target.value);
                      resetIdempotency();
                    }}
                  >
                    <option value="">不预设场景</option>
                    {scenes.map((sc) => (
                      <option key={sc.id} value={sc.id}>{sc.name}</option>
                    ))}
                  </select>
                </Field>
              </div>
            </>
          )}
        </div>
      )}

      {kind === 'dance_variants' && (
        <div className="stack">
          <div className="form-row">
            <div className="field">
              <span className="field-label">参考动作视频来源</span>
              <div className="seg" role="tablist" aria-label="参考动作视频来源">
                <button
                  type="button"
                  className={danceSourceMode === 'pool' ? 'on' : ''}
                  onClick={() => {
                    setDanceSourceMode('pool');
                    resetIdempotency();
                  }}
                >
                  从素材选材池选择
                </button>
                <button
                  type="button"
                  className={danceSourceMode === 'project' ? 'on' : ''}
                  onClick={() => {
                    setDanceSourceMode('project');
                    resetIdempotency();
                  }}
                >
                  复用已有复刻项目
                </button>
              </div>
            </div>

            {danceSourceMode === 'pool' ? (
              <Field size="lg" label="选材池参考视频">
                <select
                  value={sourcePoolItemId}
                  onChange={(e) => {
                    setSourcePoolItemId(e.target.value);
                    resetIdempotency();
                  }}
                >
                  {poolItems.length ? poolItems.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.title}（{item.metrics?.durationSec ?? 0}s · {item.score ?? 0}分）
                    </option>
                  )) : <option value="">暂无已就绪选材池视频</option>}
                </select>
              </Field>
            ) : (
              <Field size="lg" label="已有动作复刻项目">
                <select
                  value={sourceDanceProjectId}
                  onChange={(e) => {
                    setSourceDanceProjectId(e.target.value);
                    resetIdempotency();
                  }}
                >
                  {danceProjects.length ? danceProjects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.title}（{p.characterName} · {p.reference?.durationSec ?? 0}s）
                    </option>
                  )) : <option value="">暂无已上传参考视频的项目</option>}
                </select>
              </Field>
            )}
          </div>

          <div className="form-row">
            <Field size="md" label="动作驱动模型">
              <select value={motionModel} onChange={(e) => setMotionModel(e.target.value)}>
                {DANCE_MOTION_MODELS.map((m) => (
                  <option key={m.id} value={m.id}>{m.label}</option>
                ))}
              </select>
            </Field>
            <Field size="md" label="角色朝向模式">
              <select value={orientation} onChange={(e) => setOrientation(e.target.value as DanceOrientation)}>
                <option value="video">跟随参考视频动作（最长 30s）</option>
                <option value="image">保持首帧朝向（最长 10s）</option>
              </select>
            </Field>
            <Field size="sm" label="参考音轨">
              <select value={keepAudio} onChange={(e) => setKeepAudio(e.target.value as DanceAudioMode)}>
                <option value="reference">保留参考音频</option>
                <option value="none">输出静音视频</option>
              </select>
            </Field>
          </div>

          <div className="row wrap">
            <label className="check-opt">
              <input type="checkbox" checked={useReferenceFirst} onChange={(e) => setUseReferenceFirst(e.target.checked)} />
              <span>使用参考视频首帧</span>
            </label>
            <label className="check-opt">
              <input type="checkbox" checked={usePortrait} onChange={(e) => setUsePortrait(e.target.checked)} />
              <span>使用角色定妆照</span>
            </label>
            <label className="check-opt">
              <input type="checkbox" checked={useScene} onChange={(e) => setUseScene(e.target.checked)} />
              <span>使用常驻场景图</span>
            </label>
          </div>

          <div className="form-row">
            <Field size="lg" label="首帧补充提示词（选填）">
              <input
                maxLength={1000}
                value={framePromptA}
                placeholder="例如：soft warm studio rim light..."
                onChange={(e) => setFramePromptA(e.target.value)}
              />
            </Field>
            <Field size="lg" label="动作补充提示词（选填）">
              <input
                maxLength={1000}
                value={motionPrompt}
                placeholder="例如：smooth realistic hair motion, no face morphing"
                onChange={(e) => setMotionPrompt(e.target.value)}
              />
            </Field>
          </div>

          <div className="stack tight">
            <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <strong>角色 / 服装变体组合（{variants.length} / {MAX_BATCH_ITEMS}）</strong>
              <div className="row wrap">
                <button type="button" className="btn small" disabled={!roles.length || variants.length >= MAX_BATCH_ITEMS} onClick={addRolePresets}>
                  按角色库一键补齐变体
                </button>
                <button
                  type="button"
                  className="btn small"
                  disabled={!roles.length || variants.length >= MAX_BATCH_ITEMS}
                  onClick={() => {
                    setVariants((prev) => [...prev, { _key: nextRowKey.current++, characterId: roles[0].id }]);
                    resetIdempotency();
                  }}
                >
                  ＋ 添加一组变体
                </button>
              </div>
            </div>

            {!roles.length ? (
              <Alert type="info" showIcon title="角色库为空，请先到「资产库 -> 角色」创建角色。" />
            ) : variants.map((variant, idx) => (
              <div key={variant._key} className="batch-item-row">
                <span className="muted small">#{idx + 1}</span>
                <div className="form-row grow">
                  <Field size="md" label="出镜角色">
                    <select
                      value={variant.characterId}
                      onChange={(e) => {
                        const val = e.target.value;
                        setVariants((prev) => prev.map((row) => row._key === variant._key ? { ...row, characterId: val } : row));
                        resetIdempotency();
                      }}
                    >
                      {roles.map((r) => (
                        <option key={r.id} value={r.id}>{r.name}</option>
                      ))}
                    </select>
                  </Field>
                  <Field size="sm" label="常驻场景">
                    <select
                      value={variant.sceneId ?? ''}
                      onChange={(e) => {
                        const val = e.target.value || undefined;
                        setVariants((prev) => prev.map((row) => row._key === variant._key ? { ...row, sceneId: val } : row));
                        resetIdempotency();
                      }}
                    >
                      <option value="">不绑定场景</option>
                      {scenes.map((sc) => (
                        <option key={sc.id} value={sc.id}>{sc.name}</option>
                      ))}
                    </select>
                  </Field>
                  <div className="field">
                    <span className="field-label">穿搭服装</span>
                    <div className="row" style={{ gap: 6 }}>
                      <button
                        type="button"
                        className="btn small"
                        onClick={() => setOutfitTargetKey(variant._key)}
                      >
                        {variant.outfitId ? variant.outfitId : '选服装'}
                      </button>
                      {variant.outfitId && (
                        <button
                          type="button"
                          className="btn small ghost"
                          onClick={() => {
                            setVariants((prev) => prev.map((row) => row._key === variant._key ? { ...row, outfitId: undefined } : row));
                            resetIdempotency();
                          }}
                        >
                          清除
                        </button>
                      )}
                    </div>
                  </div>
                  <Field size="sm" label="自定义名称（选填）">
                    <input
                      maxLength={80}
                      value={variant.title ?? ''}
                      placeholder="自动按角色命名"
                      onChange={(e) => {
                        const val = e.target.value;
                        setVariants((prev) => prev.map((row) => row._key === variant._key ? { ...row, title: val } : row));
                        resetIdempotency();
                      }}
                    />
                  </Field>
                  <Field size="sm" label="封面大字（选填）">
                    <input
                      maxLength={60}
                      value={variant.coverTitle ?? ''}
                      onChange={(e) => {
                        const val = e.target.value;
                        setVariants((prev) => prev.map((row) => row._key === variant._key ? { ...row, coverTitle: val } : row));
                      }}
                    />
                  </Field>
                  <Field size="xs" label="封面角标">
                    <input
                      maxLength={40}
                      value={variant.coverSubtitle ?? ''}
                      onChange={(e) => {
                        const val = e.target.value;
                        setVariants((prev) => prev.map((row) => row._key === variant._key ? { ...row, coverSubtitle: val } : row));
                      }}
                    />
                  </Field>
                  {variants.length > 1 && (
                    <button
                      type="button"
                      className="btn small danger"
                      onClick={() => {
                        setVariants((prev) => prev.filter((row) => row._key !== variant._key));
                        resetIdempotency();
                      }}
                    >
                      移除
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>

          <OutfitPickerModal
            open={outfitTargetKey !== null}
            selectedId={editingOutfitRow?.outfitId ?? ''}
            onSelect={(pickedId) => {
              if (outfitTargetKey !== null) {
                setVariants((prev) => prev.map((row) => row._key === outfitTargetKey ? { ...row, outfitId: pickedId } : row));
                resetIdempotency();
              }
              setOutfitTargetKey(null);
            }}
            onClear={() => {
              if (outfitTargetKey !== null) {
                setVariants((prev) => prev.map((row) => row._key === outfitTargetKey ? { ...row, outfitId: undefined } : row));
                resetIdempotency();
              }
              setOutfitTargetKey(null);
            }}
            onClose={() => setOutfitTargetKey(null)}
          />
        </div>
      )}

      <div className="row wrap">
        <button type="submit" className="btn primary" disabled={submitting}>
          {submitting ? '正在提交批量任务…' : '立即提交批量生产'}
        </button>
      </div>
    </form>
  );
}
