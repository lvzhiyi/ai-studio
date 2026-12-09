import { Alert, Modal, Popover } from 'antd';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { API_BASE, api, type CharacterProfile, type SceneAsset } from '../api';
import { CardDelete } from '../components/CardDelete';
import { Empty, ErrorBox, Field, JobBadge, Loading } from '../components/ui';
import { useAsync, useJobs, useToast } from '../hooks';
import { vlogApi } from '../vlog-api';
import {
  DANCE_MOTION_MODELS,
  DANCE_POOL_PLATFORM_LABEL,
  danceApi,
  dancePoolApi,
  type DanceDetail,
  type DanceOrientation,
  type DanceOutfitList,
  type DancePoolItem,
  type DancePoolPlatformFilterValue,
  type DanceProject,
} from '../dance-api';
import { buildDancePublishPackage } from '../dance-export';
import { DancePoolPanel, DancePoolPlatformFilter, DancePoolTypeFilter } from './DancePoolPanel';

type DanceView =
  | { kind: 'list' }
  | { kind: 'new' }
  | { kind: 'pool' }
  | { kind: 'workspace'; id: string };

const VIEW_DESCRIPTIONS: Record<DanceView['kind'], string> = {
  list: '管理动作复刻项目，可按名称、角色、场景或参考视频状态筛选；点击新增复刻开始制作。',
  new: '填写项目名称、出镜角色与常驻场景，并从素材选材池挑选参考视频或本地上传。',
  pool: '批量导入公开 Reels 或本地视频，自动筛选一镜亮灯竖屏动作并剥离原声，合格后一键转入复刻。',
  workspace: '上传或从素材池选用一段全程亮灯的一镜跳舞视频，用角色首帧 + fal Motion Control 精准复刻动作，生成发布文案并一键导出。',
};

function fmtIsoTime(iso?: string): string {
  if (!iso) return '-';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return '-';
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

function verdictText(verdict?: DancePoolItem['verdict']): { label: string; cls: string } {
  if (verdict === 'pass') return { label: '推荐', cls: 'ok' };
  if (verdict === 'warn') return { label: '慎用', cls: 'warn' };
  if (verdict === 'reject') return { label: '不建议', cls: 'bad' };
  return { label: '已就绪', cls: '' };
}

export function DanceClone() {
  const projects = useAsync(danceApi.list, []);
  const roles = useAsync(vlogApi.roles, []);
  const scenes = useAsync(api.scenes, []);
  const [view, setView] = useState<DanceView>({ kind: 'list' });

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <div className="dance-page-title">
            <h1>动作复刻 · 单轨一镜复现</h1>
            {view.kind === 'workspace' && (
              <span className="muted small dance-project-id">项目 ID <code>{view.id}</code></span>
            )}
          </div>
          <p className="muted">{VIEW_DESCRIPTIONS[view.kind]}</p>
        </div>
        <div className="row wrap">
          {view.kind !== 'list' && (
            <button type="button" className="btn" onClick={() => setView({ kind: 'list' })}>
              ← 返回项目列表
            </button>
          )}
          {view.kind !== 'pool' && (
            <button type="button" className="btn" onClick={() => setView({ kind: 'pool' })}>
              素材选材池
            </button>
          )}
          {view.kind !== 'new' && (
            <button type="button" className="btn primary" onClick={() => setView({ kind: 'new' })}>
              ＋ 新增复刻
            </button>
          )}
        </div>
      </div>

      {view.kind === 'list' && (
        <DanceProjectList
          projects={projects}
          roles={roles.data ?? []}
          scenes={scenes.data ?? []}
          onNew={() => setView({ kind: 'new' })}
          onOpen={(id) => setView({ kind: 'workspace', id })}
        />
      )}

      {view.kind === 'new' && (
        <DanceCreateWorkspace
          roles={roles.data ?? []}
          rolesLoading={roles.loading}
          scenes={scenes.data ?? []}
          onCreated={(id) => {
            void projects.reload();
            setView({ kind: 'workspace', id });
          }}
          onGoPool={() => setView({ kind: 'pool' })}
        />
      )}

      {view.kind === 'pool' && (
        <DancePoolPanel
          onPromoted={(project) => {
            void projects.reload();
            setView({ kind: 'workspace', id: project.id });
          }}
          onOpenProject={(projectId) => {
            setView({ kind: 'workspace', id: projectId });
          }}
        />
      )}

      {view.kind === 'workspace' && (
        <DanceWorkspace
          key={view.id}
          id={view.id}
          roles={roles.data ?? []}
          scenes={scenes.data ?? []}
          onUpdated={projects.reload}
          onGoPool={() => setView({ kind: 'pool' })}
        />
      )}
    </div>
  );
}

function DanceProjectList({
  projects,
  roles,
  scenes,
  onNew,
  onOpen,
}: {
  projects: ReturnType<typeof useAsync<DanceProject[]>>;
  roles: CharacterProfile[];
  scenes: SceneAsset[];
  onNew: () => void;
  onOpen: (id: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [filterCharId, setFilterCharId] = useState('');
  const [filterSceneId, setFilterSceneId] = useState('');
  const [filterRef, setFilterRef] = useState<'' | 'ready' | 'pending'>('');

  const sceneNameMap = useMemo(() => new Map(scenes.map((sc) => [sc.id, sc.name])), [scenes]);
  const roleOptions = useMemo(() => {
    const map = new Map(roles.map((r) => [r.id, r.name]));
    for (const p of projects.data ?? []) {
      if (p.characterId && !map.has(p.characterId)) {
        map.set(p.characterId, p.characterName || p.characterId);
      }
    }
    return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
  }, [roles, projects.data]);

  const allItems = projects.data ?? [];
  const hasFilters = Boolean(query.trim() || filterCharId || filterSceneId || filterRef);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allItems.filter((item) => {
      if (q && !item.title.toLowerCase().includes(q) && !item.characterName.toLowerCase().includes(q)) {
        return false;
      }
      if (filterCharId && item.characterId !== filterCharId) return false;
      if (filterSceneId === '__none__' && item.sceneId) return false;
      if (filterSceneId && filterSceneId !== '__none__' && item.sceneId !== filterSceneId) return false;
      if (filterRef === 'ready' && !item.reference) return false;
      if (filterRef === 'pending' && item.reference) return false;
      return true;
    });
  }, [allItems, query, filterCharId, filterSceneId, filterRef]);

  function resetFilters() {
    setQuery('');
    setFilterCharId('');
    setFilterSceneId('');
    setFilterRef('');
  }

  return (
    <div className="stack">
      {projects.error && <ErrorBox error={projects.error} onRetry={projects.reload} />}

      <div className="card stack">
        <div className="row wrap" style={{ alignItems: 'flex-end', gap: '12px' }}>
          <Field label="搜索项目">
            <input
              value={query}
              placeholder="输入项目名或角色名…"
              style={{ minWidth: 200 }}
              onChange={(e) => setQuery(e.target.value)}
            />
          </Field>
          <Field label="出镜角色">
            <select value={filterCharId} onChange={(e) => setFilterCharId(e.target.value)}>
              <option value="">全部角色</option>
              {roleOptions.map((r) => (
                <option key={r.id} value={r.id}>{r.name}</option>
              ))}
            </select>
          </Field>
          <Field label="常驻场景">
            <select value={filterSceneId} onChange={(e) => setFilterSceneId(e.target.value)}>
              <option value="">全部场景</option>
              <option value="__none__">未绑定场景</option>
              {scenes.map((sc) => (
                <option key={sc.id} value={sc.id}>{sc.name}</option>
              ))}
            </select>
          </Field>
          <Field label="参考视频">
            <select value={filterRef} onChange={(e) => setFilterRef(e.target.value as '' | 'ready' | 'pending')}>
              <option value="">全部状态</option>
              <option value="ready">已配参考视频</option>
              <option value="pending">待上传参考视频</option>
            </select>
          </Field>
          {hasFilters && (
            <button type="button" className="btn" onClick={resetFilters}>
              重置筛选
            </button>
          )}
        </div>
        {projects.data && (
          <div className="muted small">
            共 {allItems.length} 个项目{hasFilters ? `，筛选出 ${filtered.length} 个` : ''}
          </div>
        )}
      </div>

      {!projects.data ? (
        <Loading />
      ) : allItems.length === 0 ? (
        <Empty title="还没有动作复刻项目">
          <p className="muted">点击下方按钮新增复刻，或先进入「素材选材池」筛选合适的一镜参考视频。</p>
          <div style={{ marginTop: 12 }}>
            <button type="button" className="btn primary" onClick={onNew}>
              ＋ 新增复刻
            </button>
          </div>
        </Empty>
      ) : filtered.length === 0 ? (
        <Empty title="没有符合筛选条件的项目">
          <p className="muted">可以调整关键词或筛选条件，或直接新建一个动作复刻项目。</p>
          <div className="row wrap" style={{ justifyContent: 'center', marginTop: 12 }}>
            <button type="button" className="btn" onClick={resetFilters}>
              清空筛选
            </button>
            <button type="button" className="btn primary" onClick={onNew}>
              ＋ 新增复刻
            </button>
          </div>
        </Empty>
      ) : (
        <div className="project-grid">
          {filtered.map((item) => {
            const sceneName = item.sceneId ? sceneNameMap.get(item.sceneId) : undefined;
            return (
              <div key={item.id} className="deletable">
                <div
                  className="project-card dance-project-card"
                  role="button"
                  tabIndex={0}
                  onClick={() => onOpen(item.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onOpen(item.id);
                    }
                  }}
                >
                  <div className="cover">
                    {item.reference ? (
                      <img
                        src={danceApi.mediaUrl(item.id, 'reference_first.png', item.updatedAt)}
                        alt={item.title}
                        loading="lazy"
                      />
                    ) : (
                      <span className="muted">待上传参考视频</span>
                    )}
                  </div>
                  <div className="project-body">
                    <div className="project-title">{item.title}</div>
                    <div className="muted small">
                      出镜：{item.characterName}
                      {sceneName ? ` · 场景：${sceneName}` : ''}
                    </div>
                    <div className="steps">
                      <span className={`step ${item.reference ? 'done' : ''}`}>
                        {item.reference ? `✓ 参考 ${item.reference.durationSec}s` : '○ 待配视频'}
                      </span>
                      <span className={`step ${item.jobs.frameA ? 'done' : ''}`}>
                        {item.jobs.frameA ? '✓ 首帧' : '○ 首帧'}
                      </span>
                      <span className={`step ${item.jobs.motionA ? 'done' : ''}`}>
                        {item.jobs.motionA ? '✓ 动作' : '○ 动作'}
                      </span>
                      <span className={`step ${item.publishCopy?.trim() || item.publishCopyEn?.trim() ? 'done' : ''}`}>
                        {item.publishCopy?.trim() || item.publishCopyEn?.trim() ? '✓ 文案' : '○ 文案'}
                      </span>
                    </div>
                    <div className="muted small">更新于 {fmtIsoTime(item.updatedAt)}</div>
                  </div>
                </div>
                <CardDelete
                  name={item.title}
                  detail="删除后将清理该项目上传的参考视频、首帧和生成视频。"
                  remove={async () => {
                    await danceApi.remove(item.id);
                    projects.reload();
                  }}
                />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function PoolVideoPicker({
  items,
  loading,
  error,
  selectedId,
  onSelect,
  onRetry,
  onGoPool,
}: {
  items: DancePoolItem[];
  loading: boolean;
  error: string | null;
  selectedId: string;
  onSelect: (id: string) => void;
  onRetry: () => void;
  onGoPool: () => void;
}) {
  const [vlogOnly, setVlogOnly] = useState(false);
  const [platform, setPlatform] = useState<DancePoolPlatformFilterValue>('all');
  const [previewId, setPreviewId] = useState<string | null>(null);

  if (loading && items.length === 0) return <Loading text="读取素材选材池…" />;
  if (error) return <ErrorBox error={error} onRetry={onRetry} />;
  if (items.length === 0) {
    return (
      <Empty title="素材选材池暂无可用作品">
        <p className="muted">可前往「素材选材池」导入公开 Reels 或本地视频，分析通过后即可在此直接选用。</p>
        <div style={{ marginTop: 10 }}>
          <button type="button" className="btn" onClick={onGoPool}>
            去素材选材池导入
          </button>
        </div>
      </Empty>
    );
  }

  const visibleItems = items.filter((item) =>
    (!vlogOnly || item.isVlog) && (platform === 'all' || item.sourcePlatform === platform),
  );

  function setPreview(id: string, open: boolean) {
    setPreviewId((current) => {
      if (open) return id;
      return current === id ? null : current;
    });
  }

  return (
    <div className="stack">
      <div className="row wrap">
        <DancePoolTypeFilter vlogOnly={vlogOnly} onChange={(vlog) => {
          setPreviewId(null);
          setVlogOnly(vlog);
        }} />
        <DancePoolPlatformFilter value={platform} onChange={(next) => {
          setPreviewId(null);
          setPlatform(next);
        }} />
        <span className="muted small">悬停预览，点击选择</span>
      </div>
      {visibleItems.length === 0 ? (
        <Empty title="素材池暂无匹配的视频" />
      ) : (
        <div className="dance-picker-grid">
          {visibleItems.map((item) => {
            const badge = verdictText(item.verdict);
            const isSelected = item.id === selectedId;
            const previewOpen = previewId === item.id;
            return (
              <Popover
                key={item.id}
                trigger="hover"
                placement="right"
                mouseEnterDelay={0.18}
                mouseLeaveDelay={0}
                destroyOnHidden
                fresh
                open={previewOpen}
                onOpenChange={(open) => setPreview(item.id, open)}
                styles={{ root: { pointerEvents: 'none' } }}
                content={(
                  <div>
                    {previewOpen && (
                      <video
                        className="dance-picker-preview"
                        src={dancePoolApi.mediaUrl(item.id, 'normalized.mp4')}
                        poster={dancePoolApi.mediaUrl(item.id, 'preview.png')}
                        aria-label={`预览 ${item.title}`}
                        autoPlay
                        muted
                        loop
                        playsInline
                      />
                    )}
                  </div>
                )}
              >
                <button
                  type="button"
                  className={`dance-picker-card ${isSelected ? 'on' : ''}`}
                  aria-pressed={isSelected}
                  onClick={() => onSelect(item.id)}
                  onFocus={(event) => {
                    if (event.currentTarget.matches(':focus-visible')) setPreview(item.id, true);
                  }}
                  onBlur={() => setPreview(item.id, false)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') setPreview(item.id, false);
                  }}
                >
                  <img
                    className="dance-picker-thumb"
                    src={dancePoolApi.mediaUrl(item.id, 'contact.png', item.updatedAt)}
                    alt=""
                    loading="lazy"
                  />
                  <div className="dance-picker-meta">
                    <div className="dance-picker-title" title={item.title}>{item.title}</div>
                    <div className="row wrap muted small" style={{ justifyContent: 'space-between', width: '100%' }}>
                      <span>{item.metrics?.durationSec ?? 0}s · {item.score ?? 0} 分</span>
                      <span className="badge pool-source-badge">{DANCE_POOL_PLATFORM_LABEL[item.sourcePlatform]}</span>
                      {item.isVlog && <span className="badge">Vlog</span>}
                      <span className={`step ${badge.cls === 'ok' ? 'done' : ''}`}>{badge.label}</span>
                    </div>
                  </div>
                </button>
              </Popover>
            );
          })}
        </div>
      )}
    </div>
  );
}

function DanceCreateWorkspace({
  roles,
  rolesLoading,
  scenes,
  onCreated,
  onGoPool,
}: {
  roles: CharacterProfile[];
  rolesLoading: boolean;
  scenes: SceneAsset[];
  onCreated: (id: string) => void;
  onGoPool: () => void;
}) {
  const toast = useToast();
  const pool = useAsync(dancePoolApi.list, []);
  const [title, setTitle] = useState('');
  const [characterId, setCharacterId] = useState('');
  const [sceneId, setSceneId] = useState('');
  const [refMode, setRefMode] = useState<'pool' | 'local' | 'later'>('pool');
  const [selectedPoolId, setSelectedPoolId] = useState('');
  const [localFile, setLocalFile] = useState<File | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const readyPoolItems = useMemo(
    () => (pool.data ?? []).filter((item) => item.status === 'ready'),
    [pool.data],
  );

  useEffect(() => {
    if (!characterId && roles.length) setCharacterId(roles[0].id);
  }, [roles, characterId]);

  useEffect(() => {
    if (!selectedPoolId && readyPoolItems.length) setSelectedPoolId(readyPoolItems[0].id);
  }, [readyPoolItems, selectedPoolId]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!title.trim() || !characterId || submitting) return;
    setSubmitting(true);
    try {
      const created = await danceApi.create({
        title: title.trim(),
        characterId,
        ...(sceneId && { sceneId }),
      });

      if (refMode === 'pool' && selectedPoolId) {
        try {
          await dancePoolApi.promote(selectedPoolId, { projectId: created.id });
          toast('动作复刻项目已创建，并已载入素材池参考视频（已剥离原声）', 'ok');
        } catch (err) {
          toast(`项目已创建，但载入素材失败：${(err as Error).message}`, 'fail');
        }
      } else if (refMode === 'local' && localFile) {
        try {
          const updated = await danceApi.uploadReference(created.id, localFile);
          toast(
            updated.reference?.warnings?.length
              ? '项目已创建并上传参考视频（有暗帧/闪切提醒）'
              : '动作复刻项目已创建，参考视频预处理完成',
            'ok',
          );
        } catch (err) {
          toast(`项目已创建，但参考视频上传失败：${(err as Error).message}`, 'fail');
        }
      } else {
        toast('动作复刻项目已创建', 'ok');
      }

      onCreated(created.id);
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form className="stack" onSubmit={(e) => void handleSubmit(e)}>
      <div className="card stack dance-create-basics">
        <div className="row wrap" style={{ justifyContent: 'space-between' }}>
          <div>
            <h2>1. 填写项目基础信息</h2>
            <p className="muted small">设置项目名称、出镜角色与可选的常驻场景。</p>
          </div>
          <button type="submit" className="btn primary" style={{ marginLeft: 'auto' }} disabled={submitting || !title.trim() || !characterId}>
            {submitting ? '创建并准备参考视频…' : '创建并进入复刻工作台'}
          </button>
        </div>
        <div className="grid2">
          <Field label="项目名称">
            <input
              value={title}
              maxLength={80}
              required
              placeholder="例如：姜玲 · 练舞房律动复刻"
              onChange={(e) => setTitle(e.target.value)}
            />
          </Field>
          <Field label="出镜角色">
            {rolesLoading && roles.length === 0 ? (
              <Loading text="读取角色…" />
            ) : (
              <select value={characterId} onChange={(e) => setCharacterId(e.target.value)} required>
                {roles.map((role) => (
                  <option key={role.id} value={role.id}>{role.name}</option>
                ))}
              </select>
            )}
          </Field>
          <Field label="常驻场景（选填）">
            <select value={sceneId} onChange={(e) => setSceneId(e.target.value)}>
              <option value="">不绑定特定场景</option>
              {scenes.map((sc) => (
                <option key={sc.id} value={sc.id}>{sc.name}</option>
              ))}
            </select>
          </Field>
        </div>
      </div>

      <div className="card stack">
        <div className="row wrap" style={{ justifyContent: 'space-between' }}>
          <div>
            <h2>2. 选择参考跳舞视频（可选）</h2>
            <p className="muted small">可直接从素材选材池选取已筛选好的作品，或上传本地视频，也可以进入工作台后再补充。</p>
          </div>
        </div>
        <div className="row wrap">
          <div className="seg" role="tablist" aria-label="参考视频来源">
            <button type="button" className={refMode === 'pool' ? 'on' : ''} onClick={() => setRefMode('pool')}>
              从素材池选作品
            </button>
            <button type="button" className={refMode === 'local' ? 'on' : ''} onClick={() => setRefMode('local')}>
              本地上传视频
            </button>
            <button type="button" className={refMode === 'later' ? 'on' : ''} onClick={() => setRefMode('later')}>
              进入后再补充
            </button>
          </div>
        </div>

        {refMode === 'pool' && (
          <PoolVideoPicker
            items={readyPoolItems}
            loading={pool.loading}
            error={pool.error}
            selectedId={selectedPoolId}
            onSelect={setSelectedPoolId}
            onRetry={pool.reload}
            onGoPool={onGoPool}
          />
        )}

        {refMode === 'local' && (
          <div className="row wrap">
            <label className="btn">
              {localFile ? '更换本地视频' : '选择本地 MP4 / MOV / WEBM'}
              <input
                type="file"
                accept="video/mp4,video/quicktime,video/webm"
                hidden
                onChange={(e) => {
                  const file = e.target.files?.[0] ?? null;
                  e.currentTarget.value = '';
                  setLocalFile(file);
                }}
              />
            </label>
            {localFile ? (
              <span className="muted small">
                已选择：{localFile.name}（{(localFile.size / (1024 * 1024)).toFixed(1)} MB）
              </span>
            ) : (
              <span className="muted small">自动标准化为 720×1280 @ 30fps（最长 30 秒）</span>
            )}
          </div>
        )}

        {refMode === 'later' && (
          <p className="muted small">创建项目后将直接进入复刻工作台，可随时上传本地视频或从素材池导入。</p>
        )}
      </div>

    </form>
  );
}

function DanceWorkspace({
  id,
  roles,
  scenes,
  onUpdated,
  onGoPool,
}: {
  id: string;
  roles: CharacterProfile[];
  scenes: SceneAsset[];
  onUpdated: () => void;
  onGoPool: () => void;
}) {
  const toast = useToast();
  const { jobs: globalJobs, onFinish: onJobFinish, refresh: refreshGlobalJobs } = useJobs();
  const pool = useAsync(dancePoolApi.list, []);
  const [detail, setDetail] = useState<DanceDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pollWarning, setPollWarning] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const hasDetailRef = useRef(false);
  const inFlightRef = useRef(false);
  const pollFailuresRef = useRef(0);
  const [initTs] = useState<number>(() => Date.now());
  const [mediaVersions, setMediaVersions] = useState({
    ref: 0,
    frame: 0,
    motion: 0,
  });
  const hasInitializedJobs = useRef(false);
  const seenSucceededJobs = useRef<{ frameA?: string; motionA?: string }>({});
  const [outputDuration, setOutputDuration] = useState<number | null>(null);
  const [hasMotionVideo, setHasMotionVideo] = useState(false);

  const [title, setTitle] = useState('');
  const [characterId, setCharacterId] = useState('');
  const [sceneId, setSceneId] = useState('');
  const [showPoolPicker, setShowPoolPicker] = useState(false);
  const [selectedPoolId, setSelectedPoolId] = useState('');
  const [motionModel, setMotionModel] = useState<string>(DANCE_MOTION_MODELS[0].id);
  const [orientation, setOrientation] = useState<DanceOrientation>('video');
  const [framePromptA, setFramePromptA] = useState('');
  const [loadedFrameUrl, setLoadedFrameUrl] = useState<string | null>(null);
  const [framePreviewOpen, setFramePreviewOpen] = useState(false);
  const [useReferenceFirst, setUseReferenceFirst] = useState(false);
  const [usePortrait, setUsePortrait] = useState(true);
  const [useScene, setUseScene] = useState(false);
  const [useOutfit, setUseOutfit] = useState(false);
  const [outfitId, setOutfitId] = useState('');
  const [outfitModalOpen, setOutfitModalOpen] = useState(false);
  const userTouchedRefs = useRef(false);

  const [motionPrompt, setMotionPrompt] = useState('');
  const [publishHint, setPublishHint] = useState('');
  const [publishCopy, setPublishCopy] = useState('');
  const [publishCopyEn, setPublishCopyEn] = useState('');

  const [uploadingRef, setUploadingRef] = useState(false);
  const [busyOp, setBusyOp] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [agentBriefModalText, setAgentBriefModalText] = useState<string | null>(null);

  const readyPoolItems = useMemo(
    () => (pool.data ?? []).filter((item) => item.status === 'ready'),
    [pool.data],
  );

  useEffect(() => {
    if (!selectedPoolId && readyPoolItems.length) {
      setSelectedPoolId(readyPoolItems[0].id);
    }
  }, [readyPoolItems, selectedPoolId]);

  const currentRole = roles.find((r) => r.id === characterId);
  const currentScene = scenes.find((s) => s.id === sceneId);
  const portraitUrl = currentRole?.portraits?.half ?? currentRole?.portrait ?? null;
  const sceneImgUrl = currentScene?.image ?? null;
  const hasRefFirst = Boolean(detail?.project.reference);
  const hasPortrait = Boolean(portraitUrl);
  const hasSceneImg = Boolean(sceneImgUrl);

  useEffect(() => {
    if (!detail || detail.project.frameOptions || userTouchedRefs.current) return;
    setUseReferenceFirst(hasRefFirst);
    setUsePortrait(hasPortrait);
    setUseScene(hasSceneImg);
    if (detail.project.frameOutfitId) {
      setOutfitId(detail.project.frameOutfitId);
      setUseOutfit(true);
    }
  }, [detail, hasRefFirst, hasPortrait, hasSceneImg]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  async function load(syncForm = false, options?: { background?: boolean }) {
    if (options?.background && inFlightRef.current) return;
    inFlightRef.current = true;
    try {
      const res = await danceApi.detail(id);
      if (!mountedRef.current) return;
      setDetail(res);
      hasDetailRef.current = true;
      setError(null);
      setPollWarning(null);
      pollFailuresRef.current = 0;
      const { jobStatuses } = res;
      if (!hasInitializedJobs.current) {
        hasInitializedJobs.current = true;
        seenSucceededJobs.current = {
          ...(jobStatuses.frameA?.status === 'succeeded' && { frameA: jobStatuses.frameA.id }),
          ...(jobStatuses.motionA?.status === 'succeeded' && { motionA: jobStatuses.motionA.id }),
        };
      } else {
        let nextFrame = false;
        let nextMotion = false;
        if (jobStatuses.frameA?.status === 'succeeded' && jobStatuses.frameA.id !== seenSucceededJobs.current.frameA) {
          seenSucceededJobs.current.frameA = jobStatuses.frameA.id;
          nextFrame = true;
        }
        if (jobStatuses.motionA?.status === 'succeeded' && jobStatuses.motionA.id !== seenSucceededJobs.current.motionA) {
          seenSucceededJobs.current.motionA = jobStatuses.motionA.id;
          nextMotion = true;
        }
        if (nextMotion) {
          setOutputDuration(null);
          setHasMotionVideo(false);
        }
        if (nextFrame || nextMotion) {
          setMediaVersions((prev) => ({
            ...prev,
            frame: prev.frame + (nextFrame ? 1 : 0),
            motion: prev.motion + (nextMotion ? 1 : 0),
          }));
        }
      }
      if (syncForm) {
        const p = res.project;
        setTitle(p.title);
        setCharacterId(p.characterId);
        setSceneId(p.sceneId ?? '');
        setMotionModel(p.motionModel);
        setOrientation(p.characterOrientation);
        setFramePromptA(p.framePromptA);
        setMotionPrompt(p.motionPrompt);
        setPublishCopy(p.publishCopy ?? '');
        setPublishCopyEn(p.publishCopyEn ?? '');
        if (p.frameOptions) {
          userTouchedRefs.current = true;
          setUseReferenceFirst(p.frameOptions.useReferenceFirst);
          setUsePortrait(p.frameOptions.usePortrait);
          setUseScene(p.frameOptions.useScene);
          setOutfitId(p.frameOutfitId ?? '');
          setUseOutfit(p.frameOptions.useOutfit && Boolean(p.frameOutfitId));
        } else {
          userTouchedRefs.current = false;
          setOutfitId(p.frameOutfitId ?? '');
          setUseOutfit(Boolean(p.frameOutfitId));
        }
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (options?.background || hasDetailRef.current) {
        pollFailuresRef.current += 1;
        if (pollFailuresRef.current >= 3) {
          setPollWarning(`状态刷新暂时中断（${msg}），后台任务仍在运行，将自动重试…`);
        }
      } else {
        setError(msg);
      }
    } finally {
      inFlightRef.current = false;
    }
  }

  useEffect(() => {
    hasInitializedJobs.current = false;
    seenSucceededJobs.current = {};
    hasDetailRef.current = false;
    pollFailuresRef.current = 0;
    setPollWarning(null);
    setOutputDuration(null);
    setHasMotionVideo(false);
    setPublishHint('');
    void load(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const trackedJobIds = useMemo(
    () => new Set(Object.values(detail?.project.jobs ?? {}).filter((jobId): jobId is string => Boolean(jobId))),
    [detail?.project.jobs.frameA, detail?.project.jobs.motionA, detail?.project.jobs.compose],
  );
  const trackedJobIdsRef = useRef(trackedJobIds);
  trackedJobIdsRef.current = trackedJobIds;

  const hasActiveJob = Boolean(
    detail && (
      Object.values(detail.jobStatuses).some((j) => j && (j.status === 'queued' || j.status === 'running')) ||
      globalJobs.some((j) => trackedJobIds.has(j.id) && (j.status === 'queued' || j.status === 'running'))
    ),
  );

  useEffect(() => {
    if (!hasActiveJob) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const scheduleNext = () => {
      if (cancelled) return;
      const delay = pollFailuresRef.current > 0 ? 5000 : 3000;
      timer = setTimeout(async () => {
        await load(false, { background: true });
        scheduleNext();
      }, delay);
    };
    scheduleNext();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasActiveJob, id]);

  useEffect(() => {
    return onJobFinish((finishedJob) => {
      if (trackedJobIdsRef.current.has(finishedJob.id)) {
        void load(false, { background: true });
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onJobFinish, id]);

  if (!detail) return error ? <ErrorBox error={error} onRetry={() => void load(true)} /> : <Loading />;

  const { project, jobStatuses } = detail;
  const refVersion = `${project.reference?.uploadedAt ?? initTs}-${mediaVersions.ref}`;
  const frameVersion = `${initTs}-${mediaVersions.frame}`;
  const frameUrl = danceApi.mediaUrl(id, 'frame_a.png', frameVersion);
  const motionVersion = `${initTs}-${mediaVersions.motion}`;
  const copyDirty =
    publishCopy.trim() !== (project.publishCopy ?? '').trim() ||
    publishCopyEn.trim() !== (project.publishCopyEn ?? '').trim();
  const hasZhCopy = Boolean(publishCopy.trim());
  const hasEnCopy = Boolean(publishCopyEn.trim());
  const hasPublishCopy = hasZhCopy || hasEnCopy;
  const durationMismatch = Boolean(
    outputDuration !== null &&
    project.reference &&
    Math.abs(outputDuration - project.reference.durationSec) > 0.6,
  );

  const effectiveUseRefFirst = useReferenceFirst && hasRefFirst;
  const effectiveUsePortrait = usePortrait && hasPortrait;
  const effectiveUseScene = useScene && hasSceneImg;
  const effectiveUseOutfit = useOutfit && Boolean(outfitId);

  const selectedRefLabels = [
    effectiveUseRefFirst && '参考视频首帧',
    effectiveUsePortrait && '角色定妆照',
    effectiveUseOutfit && '穿搭服装',
    effectiveUseScene && '常驻场景图',
  ].filter((x): x is string => Boolean(x));

  async function handleReferenceUpload(file?: File) {
    if (!file) return;
    setUploadingRef(true);
    try {
      const updated = await danceApi.uploadReference(id, file);
      await load(false);
      setUseReferenceFirst(true);
      setMediaVersions((prev) => ({ ...prev, ref: prev.ref + 1 }));
      onUpdated();
      toast(
        updated.reference?.warnings?.length
          ? '参考视频已上传，检测到较暗剪影/明暗闪切提醒'
          : '参考视频预处理完成',
        'ok',
      );
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setUploadingRef(false);
    }
  }

  async function persistFrameSelection(
    next: {
      useReferenceFirst: boolean;
      usePortrait: boolean;
      useScene: boolean;
      useOutfit: boolean;
      outfitId: string;
      characterId?: string;
      sceneId?: string;
    },
    successToast?: string,
  ) {
    try {
      const targetRole = next.characterId ? roles.find((r) => r.id === next.characterId) : currentRole;
      const targetScene = next.sceneId !== undefined ? scenes.find((s) => s.id === next.sceneId) : currentScene;
      const roleHasPortrait = Boolean(targetRole?.portraits?.half ?? targetRole?.portrait);
      const sceneHasImage = Boolean(targetScene?.image);
      const updated = await danceApi.update(id, {
        ...(next.characterId && { characterId: next.characterId }),
        ...(next.sceneId !== undefined && { sceneId: next.sceneId }),
        frameOutfitId: next.outfitId,
        frameOptions: {
          useReferenceFirst: next.useReferenceFirst && hasRefFirst,
          usePortrait: next.usePortrait && roleHasPortrait,
          useScene: next.useScene && sceneHasImage,
          useOutfit: next.useOutfit && Boolean(next.outfitId),
        },
      });
      setDetail((cur) => (cur ? { ...cur, project: updated } : cur));
      onUpdated();
      if (successToast) toast(successToast, 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    }
  }

  async function saveSettings() {
    setSaving(true);
    try {
      await danceApi.update(id, {
        ...(title.trim() && { title: title.trim() }),
        ...(characterId && { characterId }),
        sceneId,
        motionModel,
        characterOrientation: orientation,
        framePromptA,
        frameOutfitId: outfitId,
        frameOptions: {
          useReferenceFirst: effectiveUseRefFirst,
          usePortrait: effectiveUsePortrait,
          useScene: effectiveUseScene,
          useOutfit: effectiveUseOutfit,
        },
        motionPrompt,
        publishCopy,
        publishCopyEn,
      });
      await load(true);
      onUpdated();
      toast('配置已保存', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setSaving(false);
    }
  }

  async function handlePickPoolVideo() {
    if (!selectedPoolId) return;
    setUploadingRef(true);
    try {
      await dancePoolApi.promote(selectedPoolId, { projectId: id });
      await load(false);
      setUseReferenceFirst(true);
      setMediaVersions((prev) => ({ ...prev, ref: prev.ref + 1 }));
      setShowPoolPicker(false);
      onUpdated();
      toast('已从选材池载入参考视频（已剥离原音轨）', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setUploadingRef(false);
    }
  }

  async function handleFrameUpload(file?: File) {
    if (!file) return;
    setBusyOp('upload-frame');
    try {
      await danceApi.uploadFrame(id, file);
      setMediaVersions((prev) => ({ ...prev, frame: prev.frame + 1 }));
      toast('角色首帧已上传', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusyOp(null);
    }
  }

  async function handleCopyAgentBrief() {
    if (!selectedRefLabels.length && !framePromptA.trim()) {
      toast('请至少勾选一张参考图或填写补充提示词', 'fail');
      return;
    }
    setBusyOp('copy-brief');
    try {
      await danceApi.update(id, {
        ...(title.trim() && { title: title.trim() }),
        ...(characterId && { characterId }),
        sceneId,
        motionModel,
        characterOrientation: orientation,
        framePromptA,
        frameOutfitId: outfitId,
        frameOptions: {
          useReferenceFirst: effectiveUseRefFirst,
          usePortrait: effectiveUsePortrait,
          useScene: effectiveUseScene,
          useOutfit: effectiveUseOutfit,
        },
        motionPrompt,
        publishCopy,
        publishCopyEn,
      });
      const brief = await danceApi.frameBrief(id);
      await load(false);
      try {
        await navigator.clipboard.writeText(brief.agentPrompt);
        toast('已保存选图并复制 Agent 任务指令，可直接粘贴给 Codex / OpenBot', 'ok');
      } catch {
        setAgentBriefModalText(brief.agentPrompt);
      }
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusyOp(null);
    }
  }

  async function handleRefreshFrame() {
    setMediaVersions((prev) => ({ ...prev, frame: prev.frame + 1 }));
    await load(false);
    toast('已刷新首帧预览', 'ok');
  }

  async function handleGenerateFrame() {
    if (!selectedRefLabels.length && !framePromptA.trim()) {
      toast('请至少勾选一张参考图或填写补充提示词', 'fail');
      return;
    }
    setBusyOp('gen-frame');
    try {
      const res = await danceApi.generateFrame(id, {
        prompt: framePromptA,
        useReferenceFirst: effectiveUseRefFirst,
        usePortrait: effectiveUsePortrait,
        useScene: effectiveUseScene,
        useOutfit: effectiveUseOutfit,
        outfitId,
        characterId,
        sceneId,
      });
      setDetail((cur) => (cur
        ? { ...cur, project: res.project, jobStatuses: { ...cur.jobStatuses, frameA: res.job } }
        : cur));
      refreshGlobalJobs();
      void load(false, { background: true });
      toast('已提交多图合成首帧任务', 'info');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusyOp(null);
    }
  }

  async function handleRenderTrack() {
    setBusyOp('motion');
    try {
      const res = await danceApi.renderTrack(id, { motionModel, characterOrientation: orientation, motionPrompt });
      setDetail((cur) => (cur
        ? { ...cur, project: res.project, jobStatuses: { ...cur.jobStatuses, motionA: res.job } }
        : cur));
      refreshGlobalJobs();
      void load(false, { background: true });
      toast('已提交 fal 动作驱动任务', 'info');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusyOp(null);
    }
  }

  async function handleGeneratePublishCopy() {
    setBusyOp('gen-copy');
    try {
      const res = await danceApi.generatePublishCopy(id, { hint: publishHint.trim() });
      setPublishCopy(res.publishCopy);
      setPublishCopyEn(res.publishCopyEn);
      setDetail((cur) => (cur ? { ...cur, project: res.project } : cur));
      onUpdated();
      toast('中英文发布文案已生成并保存', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusyOp(null);
    }
  }

  async function handleSavePublishCopy() {
    setBusyOp('save-copy');
    try {
      const updated = await danceApi.update(id, { publishCopy, publishCopyEn });
      setPublishCopy(updated.publishCopy ?? '');
      setPublishCopyEn(updated.publishCopyEn ?? '');
      setDetail((cur) => (cur ? { ...cur, project: updated } : cur));
      onUpdated();
      toast(updated.publishCopy || updated.publishCopyEn ? '发布文案已保存' : '发布文案已清空', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusyOp(null);
    }
  }

  async function handleCopyPublishCopy(content: string, label: string) {
    if (!content.trim()) return;
    try {
      await navigator.clipboard.writeText(content.trim());
      toast(`${label}已复制到剪贴板`, 'ok');
    } catch {
      toast('浏览器未允许写入剪贴板，请手动全选复制', 'info');
    }
  }

  async function handleExportBundle() {
    if (!publishCopy.trim() && !publishCopyEn.trim()) {
      toast('请先生成或填写发布文案', 'fail');
      return;
    }
    setBusyOp('export');
    try {
      if (copyDirty) {
        const updated = await danceApi.update(id, { publishCopy, publishCopyEn });
        setDetail((cur) => (cur ? { ...cur, project: updated } : cur));
        onUpdated();
      }
      const { bytes, filename } = await buildDancePublishPackage({
        title: title.trim() || project.title,
        videoUrl: danceApi.downloadUrl(id, 'track_a.mp4'),
        audioUrl: project.reference?.hasAudio ? danceApi.mediaUrl(id, 'reference_audio.m4a') : undefined,
        publishCopy,
        publishCopyEn,
      });
      const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'application/zip' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      toast(project.reference?.hasAudio ? '视频、发布文案与关联音频已打包导出' : '视频与发布文案已打包导出', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setBusyOp(null);
    }
  }

  return (
    <div className="stack">
      {pollWarning && (
        <Alert
          type="warning"
          showIcon
          title={pollWarning}
          action={(
            <button type="button" className="btn small" onClick={() => void load(false)}>
              立即刷新
            </button>
          )}
        />
      )}
      <div className="card stack">
        <div className="row wrap" style={{ justifyContent: 'space-between' }}>
          <div>
            <h2>{project.title}</h2>
            <p className="muted small">出镜角色：{project.characterName}</p>
          </div>
          <button type="button" className="btn" disabled={saving} onClick={() => void saveSettings()}>
            {saving ? '保存中…' : '保存配置'}
          </button>
        </div>
        <div className="grid2">
          <Field label="项目名称">
            <input value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} />
          </Field>
          <Field label="出镜角色">
            <select
              value={characterId}
              onChange={(e) => {
                const nextId = e.target.value;
                setCharacterId(nextId);
                const role = roles.find((r) => r.id === nextId);
                const nextUsePortrait = Boolean(role?.portraits?.half ?? role?.portrait);
                setUsePortrait(nextUsePortrait);
                userTouchedRefs.current = true;
                void persistFrameSelection({
                  useReferenceFirst: effectiveUseRefFirst,
                  usePortrait: nextUsePortrait,
                  useScene: effectiveUseScene,
                  useOutfit: effectiveUseOutfit,
                  outfitId,
                  characterId: nextId,
                });
              }}
            >
              {roles.map((role) => (
                <option key={role.id} value={role.id}>{role.name}</option>
              ))}
            </select>
          </Field>
          <Field label="常驻场景（选填）">
            <select
              value={sceneId}
              onChange={(e) => {
                const nextId = e.target.value;
                setSceneId(nextId);
                const sc = scenes.find((s) => s.id === nextId);
                const nextUseScene = Boolean(sc?.image);
                setUseScene(nextUseScene);
                userTouchedRefs.current = true;
                void persistFrameSelection({
                  useReferenceFirst: effectiveUseRefFirst,
                  usePortrait: effectiveUsePortrait,
                  useScene: nextUseScene,
                  useOutfit: effectiveUseOutfit,
                  outfitId,
                  sceneId: nextId,
                });
              }}
            >
              <option value="">不绑定特定场景</option>
              {scenes.map((sc) => (
                <option key={sc.id} value={sc.id}>{sc.name}</option>
              ))}
            </select>
          </Field>
        </div>
      </div>

      {/* Step 1: 参考跳舞视频 */}
      <div className="card stack">
        <div className="row wrap" style={{ justifyContent: 'space-between' }}>
          <div>
            <h3>1. 上传或从素材池选用参考跳舞视频</h3>
            <p className="muted small">自动标准化为 720×1280 @ 30fps（最长 30 秒）；请优先使用全程亮灯、无硬切的一镜视频。</p>
          </div>
          <div className="row wrap">
            <button
              type="button"
              className={`btn ${showPoolPicker ? 'primary' : ''}`}
              disabled={uploadingRef}
              onClick={() => setShowPoolPicker((v) => !v)}
            >
              {showPoolPicker ? '收起素材池' : '从素材池选作品'}
            </button>
            <label className="btn primary">
              {uploadingRef ? '预处理中…' : (project.reference ? '重新上传本地视频' : '上传本地视频')}
              <input
                type="file"
                accept="video/mp4,video/quicktime,video/webm"
                hidden
                disabled={uploadingRef}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.currentTarget.value = '';
                  void handleReferenceUpload(file);
                }}
              />
            </label>
          </div>
        </div>

        {showPoolPicker && (
          <div className="stack">
            <PoolVideoPicker
              items={readyPoolItems}
              loading={pool.loading}
              error={pool.error}
              selectedId={selectedPoolId}
              onSelect={setSelectedPoolId}
              onRetry={pool.reload}
              onGoPool={onGoPool}
            />
            {readyPoolItems.length > 0 && (
              <div className="row wrap" style={{ justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="btn primary small"
                  disabled={!selectedPoolId || uploadingRef}
                  onClick={() => void handlePickPoolVideo()}
                >
                  {uploadingRef ? '载入中…' : '选用此素材作为参考视频'}
                </button>
              </div>
            )}
          </div>
        )}

        {project.reference?.warnings?.map((msg, idx) => (
          <Alert key={idx} type="warning" showIcon title={msg} />
        ))}

        {project.reference && (
          <div className="row wrap" style={{ alignItems: 'flex-start', gap: '16px' }}>
            <video
              key={`ref-${refVersion}`}
              src={danceApi.mediaUrl(id, 'reference.mp4', refVersion)}
              controls
              playsInline
              style={{ width: 180, borderRadius: 8, background: '#000' }}
            />
            <img
              src={danceApi.mediaUrl(id, 'reference_first.png', refVersion)}
              alt="参考视频首帧"
              style={{ width: 140, borderRadius: 8, objectFit: 'cover' }}
            />
            <div className="muted small">
              时长：{project.reference.durationSec}s · {project.reference.width}×{project.reference.height} · {project.reference.fps}fps ·{' '}
              {project.reference.hasAudio ? '已保存独立音轨' : '无关联音频'}
            </div>
          </div>
        )}
      </div>

      {/* Step 2: 准备角色首帧 */}
      <div className="card stack">
        <div className="row wrap" style={{ justifyContent: 'space-between' }}>
          <div>
            <h3>2. 准备角色首帧（可选参考图组合生成，或本地上传）</h3>
            <p className="muted small">可自由勾选参考视频首帧（构图/起手姿态）、角色定妆照（长相身份）、常驻场景图与穿搭服装图进行多图合成。</p>
          </div>
          {jobStatuses.frameA && <JobBadge status={jobStatuses.frameA.status} />}
        </div>

        <div className="dance-ref-grid">
          {/* 1. 参考视频首帧 */}
          <label className={`dance-ref-card ${effectiveUseRefFirst ? 'on' : ''} ${!hasRefFirst ? 'disabled' : ''}`}>
            <div className="dance-ref-head">
              <input
                type="checkbox"
                checked={effectiveUseRefFirst}
                disabled={!hasRefFirst}
                onChange={(e) => {
                  const checked = e.target.checked;
                  userTouchedRefs.current = true;
                  setUseReferenceFirst(checked);
                  void persistFrameSelection({
                    useReferenceFirst: checked,
                    usePortrait: effectiveUsePortrait,
                    useScene: effectiveUseScene,
                    useOutfit: effectiveUseOutfit,
                    outfitId,
                  });
                }}
              />
              <span>参考视频首帧</span>
            </div>
            {hasRefFirst ? (
              <img className="dance-ref-thumb" src={danceApi.mediaUrl(id, 'reference_first.png', refVersion)} alt="参考视频首帧" />
            ) : (
              <div className="dance-ref-placeholder">请先完成步骤 1</div>
            )}
            <div className="muted small">对齐景别、机位与起始动作姿态</div>
          </label>

          {/* 2. 角色定妆照 */}
          <label className={`dance-ref-card ${effectiveUsePortrait ? 'on' : ''} ${!hasPortrait ? 'disabled' : ''}`}>
            <div className="dance-ref-head">
              <input
                type="checkbox"
                checked={effectiveUsePortrait}
                disabled={!hasPortrait}
                onChange={(e) => {
                  const checked = e.target.checked;
                  userTouchedRefs.current = true;
                  setUsePortrait(checked);
                  void persistFrameSelection({
                    useReferenceFirst: effectiveUseRefFirst,
                    usePortrait: checked,
                    useScene: effectiveUseScene,
                    useOutfit: effectiveUseOutfit,
                    outfitId,
                  });
                }}
              />
              <span>角色定妆照{currentRole ? ` · ${currentRole.name}` : ''}</span>
            </div>
            {portraitUrl ? (
              <img className="dance-ref-thumb" src={API_BASE + portraitUrl} alt="角色定妆照" />
            ) : (
              <div className="dance-ref-placeholder">该角色暂无定妆照</div>
            )}
            <div className="muted small">锁定五官、骨相与发型身份</div>
          </label>

          {/* 3. 常驻场景图 */}
          <label className={`dance-ref-card ${effectiveUseScene ? 'on' : ''} ${!hasSceneImg ? 'disabled' : ''}`}>
            <div className="dance-ref-head">
              <input
                type="checkbox"
                checked={effectiveUseScene}
                disabled={!hasSceneImg}
                onChange={(e) => {
                  const checked = e.target.checked;
                  userTouchedRefs.current = true;
                  setUseScene(checked);
                  void persistFrameSelection({
                    useReferenceFirst: effectiveUseRefFirst,
                    usePortrait: effectiveUsePortrait,
                    useScene: checked,
                    useOutfit: effectiveUseOutfit,
                    outfitId,
                  });
                }}
              />
              <span>常驻场景图{currentScene ? ` · ${currentScene.name}` : ''}</span>
            </div>
            {sceneImgUrl ? (
              <img className="dance-ref-thumb" src={API_BASE + sceneImgUrl} alt="常驻场景图" />
            ) : (
              <div className="dance-ref-placeholder">{sceneId ? '所选场景暂无图片' : '未绑定场景'}</div>
            )}
            <div className="muted small">替换背景环境与自然光线</div>
          </label>

          {/* 4. 穿搭服装图 */}
          <div className={`dance-ref-card ${effectiveUseOutfit ? 'on' : ''}`}>
            <div className="dance-ref-head">
              <label className="row" style={{ gap: 6, cursor: outfitId ? 'pointer' : 'default' }}>
                <input
                  type="checkbox"
                  checked={effectiveUseOutfit}
                  disabled={!outfitId}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    userTouchedRefs.current = true;
                    setUseOutfit(checked);
                    void persistFrameSelection({
                      useReferenceFirst: effectiveUseRefFirst,
                      usePortrait: effectiveUsePortrait,
                      useScene: effectiveUseScene,
                      useOutfit: checked,
                      outfitId,
                    });
                  }}
                />
                <span>穿搭服装图</span>
              </label>
              <button type="button" className="btn small" onClick={() => setOutfitModalOpen(true)}>
                {outfitId ? '更换' : '选衣服'}
              </button>
            </div>
            {outfitId ? (
              <img
                className="dance-ref-thumb"
                src={danceApi.outfitImageUrl(outfitId, true)}
                alt={outfitId}
                style={{ cursor: 'pointer' }}
                onClick={() => setOutfitModalOpen(true)}
              />
            ) : (
              <button type="button" className="dance-ref-placeholder dance-ref-pick-btn" onClick={() => setOutfitModalOpen(true)}>
                ＋ 从服装库选一件衣服
              </button>
            )}
            <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <span className="muted small" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {outfitId || '未选时默认沿用定妆照穿搭'}
              </span>
              {outfitId && (
                <button
                  type="button"
                  className="btn small"
                  onClick={() => {
                    userTouchedRefs.current = true;
                    setUseOutfit(false);
                    setOutfitId('');
                    void persistFrameSelection(
                      {
                        useReferenceFirst: effectiveUseRefFirst,
                        usePortrait: effectiveUsePortrait,
                        useScene: effectiveUseScene,
                        useOutfit: false,
                        outfitId: '',
                      },
                      '已清除服装参考图',
                    );
                  }}
                >
                  清除
                </button>
              )}
            </div>
          </div>
        </div>

        <div className="row wrap" style={{ alignItems: 'flex-start', gap: '16px' }}>
          <button
            type="button"
            hidden={loadedFrameUrl !== frameUrl}
            aria-label="放大查看角色首帧"
            title="点击放大查看"
            onClick={() => setFramePreviewOpen(true)}
            style={{ maxWidth: '100%', padding: 0, border: 0, borderRadius: 8, background: 'none', cursor: 'zoom-in' }}
          >
            <img
              src={frameUrl}
              alt="角色首帧"
              onLoad={() => setLoadedFrameUrl(frameUrl)}
              onError={() => setLoadedFrameUrl(null)}
              style={{ display: 'block', width: 160, maxWidth: '100%', borderRadius: 8 }}
            />
          </button>
          <div className="stack" style={{ flex: 1, minWidth: 240 }}>
            <Field label="补充提示词（选填）" hint="可补充表情、光照或细节微调；留空也会按勾选参考图自动合成">
              <textarea
                rows={3}
                maxLength={1000}
                value={framePromptA}
                placeholder="选填：例如 soft warm dance studio rim light, subtle natural smile..."
                onChange={(e) => setFramePromptA(e.target.value)}
              />
            </Field>
            <div className="muted small">
              {selectedRefLabels.length > 0
                ? `本次将传入 ${selectedRefLabels.length} 张参考图：${selectedRefLabels.join(' + ')}`
                : '未勾选参考图（将仅按补充提示词文生图）'}
            </div>
            <div className="row wrap">
              <button
                type="button"
                className="btn primary small"
                disabled={busyOp === 'upload-frame' || busyOp === 'gen-frame' || (!selectedRefLabels.length && !framePromptA.trim())}
                onClick={() => void handleGenerateFrame()}
              >
                {busyOp === 'gen-frame' ? '提交中…' : '合成生成首帧'}
              </button>
              <label className="btn small">
                本地上传图片
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  hidden
                  disabled={busyOp === 'upload-frame' || busyOp === 'gen-frame'}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.currentTarget.value = '';
                    void handleFrameUpload(file);
                  }}
                />
              </label>
              <button
                type="button"
                className="btn small"
                disabled={busyOp !== null || (!selectedRefLabels.length && !framePromptA.trim())}
                onClick={() => void handleCopyAgentBrief()}
              >
                {busyOp === 'copy-brief' ? '准备中…' : '复制给 Agent'}
              </button>
              <button
                type="button"
                className="btn small"
                disabled={busyOp !== null}
                onClick={() => void handleRefreshFrame()}
              >
                刷新首帧
              </button>
              <button
                type="button"
                className="btn small"
                disabled={saving || busyOp !== null}
                onClick={() => void saveSettings()}
              >
                {saving ? '保存中…' : '保存首帧设置'}
              </button>
            </div>
          </div>
        </div>

        <Modal
          title="角色首帧"
          open={framePreviewOpen}
          onCancel={() => setFramePreviewOpen(false)}
          centered
          footer={null}
          width="min(92vw, 920px)"
        >
          <img src={frameUrl} alt="角色首帧大图" style={{ display: 'block', width: '100%', height: '75vh', objectFit: 'contain' }} />
        </Modal>

        <Modal
          title="复制首帧任务指令给 Agent（Codex / OpenBot）"
          open={agentBriefModalText !== null}
          onCancel={() => setAgentBriefModalText(null)}
          centered
          footer={null}
          width="min(92vw, 720px)"
        >
          <div className="stack">
            <p className="muted small">浏览器未允许直接写入剪贴板，请复制以下内容发送给 Codex 或 OpenBot：</p>
            <textarea
              readOnly
              rows={14}
              value={agentBriefModalText ?? ''}
              onFocus={(e) => e.currentTarget.select()}
              style={{ fontFamily: 'monospace', fontSize: 12 }}
            />
            <div className="row wrap" style={{ justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="btn primary small"
                onClick={() => {
                  if (!agentBriefModalText) return;
                  void navigator.clipboard.writeText(agentBriefModalText).then(
                    () => {
                      toast('已复制到剪贴板', 'ok');
                      setAgentBriefModalText(null);
                    },
                    () => toast('请手动全选文本框内容复制', 'info'),
                  );
                }}
              >
                再次尝试复制
              </button>
              <button type="button" className="btn small" onClick={() => setAgentBriefModalText(null)}>
                关闭
              </button>
            </div>
          </div>
        </Modal>

        <OutfitPickerModal
          open={outfitModalOpen}
          selectedId={outfitId}
          onSelect={(pickedId) => {
            userTouchedRefs.current = true;
            setOutfitId(pickedId);
            setUseOutfit(true);
            setOutfitModalOpen(false);
            void persistFrameSelection(
              {
                useReferenceFirst: effectiveUseRefFirst,
                usePortrait: effectiveUsePortrait,
                useScene: effectiveUseScene,
                useOutfit: true,
                outfitId: pickedId,
              },
              '已选用并保存服装参考图',
            );
          }}
          onClear={() => {
            userTouchedRefs.current = true;
            setOutfitId('');
            setUseOutfit(false);
            setOutfitModalOpen(false);
            void persistFrameSelection(
              {
                useReferenceFirst: effectiveUseRefFirst,
                usePortrait: effectiveUsePortrait,
                useScene: effectiveUseScene,
                useOutfit: false,
                outfitId: '',
              },
              '已清除服装参考图',
            );
          }}
          onClose={() => setOutfitModalOpen(false)}
        />
      </div>

      {/* Step 3: fal Motion Control 动作迁移 */}
      <div className="card stack">
        <div className="row wrap" style={{ justifyContent: 'space-between' }}>
          <h3>3. 动作驱动生成（fal · Kling Motion Control）</h3>
          {jobStatuses.motionA && <JobBadge status={jobStatuses.motionA.status} />}
        </div>
        <div className="row wrap">
          <Field label="动作驱动模型">
            <select value={motionModel} onChange={(e) => setMotionModel(e.target.value)}>
              {DANCE_MOTION_MODELS.map((m) => (
                <option key={m.id} value={m.id}>{m.label}</option>
              ))}
            </select>
          </Field>
          <Field label="角色朝向模式">
            <select value={orientation} onChange={(e) => setOrientation(e.target.value as DanceOrientation)}>
              <option value="video">跟随参考视频动作（最长 30s，适合全身舞）</option>
              <option value="image">保持首帧朝向（最长 10s）</option>
            </select>
          </Field>
        </div>
        <Field label="动作/画质补充提示词（选填）">
          <input
            value={motionPrompt}
            maxLength={1000}
            placeholder="例如：smooth realistic hair motion, stable lighting, no face morphing"
            onChange={(e) => setMotionPrompt(e.target.value)}
          />
        </Field>
        <div>
          <button type="button" className="btn primary" disabled={busyOp === 'motion'} onClick={() => void handleRenderTrack()}>
            {busyOp === 'motion' ? '提交中…' : '生成动作视频'}
          </button>
        </div>
        {durationMismatch && project.reference && outputDuration !== null && (
          <Alert
            type="warning"
            showIcon
            title={`生成视频时长（${outputDuration.toFixed(1)}s）与参考视频（${project.reference.durationSec}s）不一致，模型可能因暗帧或硬切截断了片段。`}
          />
        )}
        <video
          key={`track_a-${motionVersion}`}
          src={danceApi.mediaUrl(id, 'track_a.mp4', motionVersion)}
          controls
          playsInline
          onLoadedMetadata={(e) => {
            setOutputDuration(e.currentTarget.duration);
            setHasMotionVideo(true);
          }}
          onError={() => setHasMotionVideo(false)}
          style={{ width: 200, borderRadius: 8, background: '#000' }}
        />
      </div>

      {/* Step 4: 发布文案与一键导出 */}
      <div className="card stack">
        <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <h3>4. 发布文案与一键导出</h3>
            <p className="muted small">生成中英文发布文案与话题标签。参考视频有音轨时，导出包会附上独立音频文件。</p>
          </div>
          <div className="row wrap">
            <span className={`step ${hasMotionVideo ? 'done' : ''}`}>
              {hasMotionVideo ? '✓ 动作视频已就绪' : '○ 待生成动作视频'}
            </span>
            <span className={`step ${hasPublishCopy ? 'done' : ''}`}>
              {hasPublishCopy ? '✓ 发布文案已就绪' : '○ 待生成发布文案'}
            </span>
          </div>
        </div>

        <Field label="文案补充要求（选填）" hint="可指定口吻、平台风格或想带的话题方向">
          <input
            value={publishHint}
            maxLength={300}
            placeholder="例如：偏日常随拍口吻，带一条互动提问"
            onChange={(e) => setPublishHint(e.target.value)}
          />
        </Field>

        <div className="grid2">
          <Field label="中文发布文案（抖音 / 小红书）" hint="导出时写入「发布文案-中文.txt」">
            <textarea
              rows={5}
              maxLength={2000}
              value={publishCopy}
              placeholder="点击下方「生成中英文文案」，或输入中文正文与 #话题标签…"
              onChange={(e) => setPublishCopy(e.target.value)}
            />
          </Field>
          <Field label="英文发布文案（TikTok / Reels）" hint="导出时写入「发布文案-英文.txt」">
            <textarea
              rows={5}
              maxLength={2000}
              value={publishCopyEn}
              placeholder="Click generate below or enter English caption & #hashtags..."
              onChange={(e) => setPublishCopyEn(e.target.value)}
            />
          </Field>
        </div>

        <div className="row wrap">
          <button
            type="button"
            className="btn"
            disabled={busyOp !== null}
            onClick={() => void handleGeneratePublishCopy()}
          >
            {busyOp === 'gen-copy' ? '生成中…' : (hasPublishCopy ? '重新生成中英文文案' : '生成中英文文案')}
          </button>
          <button
            type="button"
            className="btn"
            disabled={busyOp !== null || !copyDirty}
            onClick={() => void handleSavePublishCopy()}
          >
            {busyOp === 'save-copy' ? '保存中…' : '保存文案'}
          </button>
          <button
            type="button"
            className="btn"
            disabled={!hasZhCopy}
            onClick={() => void handleCopyPublishCopy(publishCopy, '中文发布文案')}
          >
            复制中文
          </button>
          <button
            type="button"
            className="btn"
            disabled={!hasEnCopy}
            onClick={() => void handleCopyPublishCopy(publishCopyEn, '英文发布文案')}
          >
            复制英文
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busyOp !== null || !hasMotionVideo || !hasPublishCopy}
            onClick={() => void handleExportBundle()}
          >
            {busyOp === 'export' ? '打包导出中…' : project.reference?.hasAudio ? '一键导出（视频 + 文案 + 音频）' : '一键导出（视频 + 中英文文案）'}
          </button>
        </div>
      </div>
    </div>
  );
}

const OUTFIT_PAGE_SIZE = 36;

function OutfitPickerModal({
  open,
  selectedId,
  onSelect,
  onClear,
  onClose,
}: {
  open: boolean;
  selectedId: string;
  onSelect: (id: string) => void;
  onClear: () => void;
  onClose: () => void;
}) {
  const [category, setCategory] = useState('');
  const [query, setQuery] = useState('');
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState<DanceOutfitList | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    const timer = setTimeout(() => {
      setLoading(true);
      setError(null);
      void danceApi
        .outfits({ category, q: query.trim(), offset, limit: OUTFIT_PAGE_SIZE })
        .then((res) => {
          if (alive) setData(res);
        })
        .catch((err) => {
          if (alive) setError((err as Error).message);
        })
        .finally(() => {
          if (alive) setLoading(false);
        });
    }, query ? 180 : 0);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [open, category, query, offset]);

  const totalCount = useMemo(
    () => (data?.categories ?? []).reduce((sum, c) => sum + c.count, 0),
    [data?.categories],
  );
  const totalPages = Math.max(1, Math.ceil((data?.total ?? 0) / OUTFIT_PAGE_SIZE));
  const currentPage = Math.floor(offset / OUTFIT_PAGE_SIZE) + 1;

  return (
    <Modal
      title="选择穿搭服装图"
      open={open}
      centered
      footer={null}
      onCancel={onClose}
      width="min(92vw, 960px)"
    >
      <div className="stack" style={{ marginTop: 8 }}>
        <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <div className="dance-outfit-cats">
            <button
              type="button"
              className={`btn small ${category === '' ? 'primary' : ''}`}
              onClick={() => {
                setCategory('');
                setOffset(0);
              }}
            >
              全部{totalCount > 0 ? ` (${totalCount})` : ''}
            </button>
            {(data?.categories ?? []).map((cat) => (
              <button
                key={cat.name}
                type="button"
                className={`btn small ${category === cat.name ? 'primary' : ''}`}
                onClick={() => {
                  setCategory(cat.name);
                  setOffset(0);
                }}
              >
                {cat.name} ({cat.count})
              </button>
            ))}
          </div>
          <input
            value={query}
            placeholder="搜索编号，如 SPR-001"
            style={{ width: 200 }}
            onChange={(e) => {
              setQuery(e.target.value);
              setOffset(0);
            }}
          />
        </div>

        {error && <ErrorBox error={error} />}
        {loading && !data ? (
          <Loading text="加载服装图库…" />
        ) : data && data.items.length === 0 ? (
          <Empty title="没有找到匹配的服装图">
            <p className="muted">可以切换分类或清空搜索关键词。</p>
          </Empty>
        ) : (
          <div className="dance-outfit-grid">
            {(data?.items ?? []).map((item) => (
              <button
                key={item.id}
                type="button"
                className={`dance-outfit-card ${item.id === selectedId ? 'on' : ''}`}
                onClick={() => onSelect(item.id)}
              >
                <img
                  className="dance-outfit-thumb"
                  src={danceApi.outfitImageUrl(item.id, true)}
                  alt={item.name}
                  loading="lazy"
                />
                <div className="dance-outfit-name" title={item.id}>
                  {item.category} · {item.name}
                </div>
              </button>
            ))}
          </div>
        )}

        <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <div className="row wrap" style={{ alignItems: 'center' }}>
            <button
              type="button"
              className="btn small"
              disabled={offset === 0 || loading}
              onClick={() => setOffset((cur) => Math.max(0, cur - OUTFIT_PAGE_SIZE))}
            >
              上一页
            </button>
            <span className="muted small">
              第 {currentPage} / {totalPages} 页（共 {data?.total ?? 0} 件）
            </span>
            <button
              type="button"
              className="btn small"
              disabled={!data || offset + OUTFIT_PAGE_SIZE >= data.total || loading}
              onClick={() => setOffset((cur) => cur + OUTFIT_PAGE_SIZE)}
            >
              下一页
            </button>
          </div>
          <div className="row wrap">
            {selectedId && (
              <button type="button" className="btn small" onClick={onClear}>
                不使用服装参考图
              </button>
            )}
            <button type="button" className="btn small" onClick={onClose}>
              关闭
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
