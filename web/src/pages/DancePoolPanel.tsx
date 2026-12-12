import { Alert } from 'antd';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useConfirmAction } from '../components/WorkspaceTheme';
import { Empty, ErrorBox, Field, Loading } from '../components/ui';
import {
  DANCE_POOL_PLATFORM_LABEL,
  dancePoolApi,
  type DancePoolItem,
  type DancePoolPlatformFilterValue,
  type DancePoolVerdict,
  type DanceProject,
} from '../dance-api';
import { href, useAsync, useToast } from '../hooks';

interface DancePoolPanelProps {
  onPromoted: (project: DanceProject) => void;
  onOpenProject: (projectId: string) => void;
}

const VERDICT_LABEL: Record<DancePoolVerdict, { text: string; cls: string }> = {
  pass: { text: '推荐复刻', cls: 'ok' },
  warn: { text: '需人工确认', cls: 'warn' },
  reject: { text: '不推荐', cls: 'fail' },
};

export function DancePoolTypeFilter({ vlogOnly, onChange }: {
  vlogOnly: boolean;
  onChange: (vlogOnly: boolean) => void;
}) {
  return (
    <div className="seg" role="group" aria-label="素材类型">
      <button type="button" className={!vlogOnly ? 'on' : ''} aria-pressed={!vlogOnly} onClick={() => onChange(false)}>
        全部类型
      </button>
      <button type="button" className={vlogOnly ? 'on' : ''} aria-pressed={vlogOnly} onClick={() => onChange(true)}>
        Vlog
      </button>
    </div>
  );
}

export function DancePoolPlatformFilter({ value, onChange }: {
  value: DancePoolPlatformFilterValue;
  onChange: (platform: DancePoolPlatformFilterValue) => void;
}) {
  return (
    <select
      className="pool-platform-filter"
      aria-label="来源平台"
      value={value}
      onChange={(e) => onChange(e.target.value as DancePoolPlatformFilterValue)}
    >
      <option value="all">全部平台</option>
      {Object.entries(DANCE_POOL_PLATFORM_LABEL).map(([platform, label]) => (
        <option key={platform} value={platform}>{label}</option>
      ))}
    </select>
  );
}

export function DancePoolPanel({ onPromoted, onOpenProject }: DancePoolPanelProps) {
  const toast = useToast();
  const confirmAction = useConfirmAction();
  const pool = useAsync(dancePoolApi.list, []);
  const [urlsText, setUrlsText] = useState('');
  const [importingUrls, setImportingUrls] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<string | null>(null);
  const [uploadSourceUrl, setUploadSourceUrl] = useState('');
  const sourceUrl = uploadSourceUrl.trim();
  const [platform, setPlatform] = useState<DancePoolPlatformFilterValue>('all');
  const [filter, setFilter] = useState<'all' | DancePoolVerdict>('all');
  const [vlogOnly, setVlogOnly] = useState(false);
  const [markingId, setMarkingId] = useState<string | null>(null);
  const [promotingId, setPromotingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [pollWarning, setPollWarning] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const pollFailuresRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const hasActiveImports = Boolean(
    pool.data?.some((item) => item.status === 'pending' || item.status === 'downloading'),
  );

  useEffect(() => {
    if (!hasActiveImports) {
      pollFailuresRef.current = 0;
      setPollWarning(null);
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const scheduleNext = () => {
      if (cancelled) return;
      const delay = pollFailuresRef.current > 0 ? 5000 : 3000;
      timer = setTimeout(async () => {
        if (!inFlightRef.current) {
          inFlightRef.current = true;
          try {
            const items = await dancePoolApi.list();
            if (!cancelled && mountedRef.current) {
              pool.setData(items);
              pollFailuresRef.current = 0;
              setPollWarning(null);
            }
          } catch (err) {
            if (!cancelled && mountedRef.current) {
              pollFailuresRef.current += 1;
              if (pollFailuresRef.current >= 3) {
                const msg = err instanceof Error ? err.message : String(err);
                setPollWarning(`导入状态刷新暂时中断（${msg}），后台仍在处理，将自动重试…`);
              }
            }
          } finally {
            inFlightRef.current = false;
          }
        }
        scheduleNext();
      }, delay);
    };
    scheduleNext();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasActiveImports]);

  async function handleUrlImport(e: FormEvent) {
    e.preventDefault();
    const lines = urlsText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (!lines.length || importingUrls) return;
    if (lines.length > 10) {
      toast('单批最多支持 10 条链接，请分批粘贴', 'fail');
      return;
    }
    setImportingUrls(true);
    try {
      const res = await dancePoolApi.importUrls(lines);
      setUrlsText('');
      await pool.reload();
      if (res.created.length) {
        const skipNote = res.skipped.length ? `（跳过 ${res.skipped.length} 条重复）` : '';
        toast(`已加入 ${res.created.length} 条链接排队拉取${skipNote}`, 'ok');
      } else {
        toast('提交的链接均已在选材池中，已自动跳过', 'info');
      }
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setImportingUrls(false);
    }
  }

  async function handleFilesUpload(fileList: FileList | null) {
    if (!fileList?.length) return;
    const files = Array.from(fileList);
    if (sourceUrl && files.length > 1) {
      toast('填写原帖链接时，请一次上传一条对应的视频', 'fail');
      return;
    }
    let success = 0;
    try {
      for (let i = 0; i < files.length; i += 1) {
        setUploadProgress(`正在分析 ${i + 1}/${files.length}…`);
        try {
          await dancePoolApi.upload(files[i], sourceUrl);
          success += 1;
        } catch (err) {
          toast(`${files[i].name}：${(err as Error).message}`, 'fail');
        }
      }
      await pool.reload();
      if (success) {
        setUploadSourceUrl('');
        toast(`已完成 ${success} 个本地视频的筛选入池`, 'ok');
      }
    } finally {
      setUploadProgress(null);
    }
  }

  async function handlePromote(item: DancePoolItem) {
    setPromotingId(item.id);
    try {
      const res = await dancePoolApi.promote(item.id, {});
      await pool.reload();
      toast('已转入复刻工作台（请在工作台选择角色和场景）', 'ok');
      onPromoted(res.project);
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setPromotingId(null);
    }
  }

  async function handleDelete(item: DancePoolItem) {
    if (!await confirmAction(`删除「${item.title}」？\n将从选材池删除该参考视频及预览文件，不影响已创建的动作复刻项目。`)) {
      return;
    }
    setDeletingId(item.id);
    try {
      await dancePoolApi.remove(item.id);
      if (playingId === item.id) setPlayingId(null);
      await pool.reload();
      toast('已删除', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setDeletingId(null);
    }
  }

  async function handleSetVlog(item: DancePoolItem) {
    setMarkingId(item.id);
    try {
      await dancePoolApi.setVlog(item.id, !item.isVlog);
      await pool.reload();
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setMarkingId(null);
    }
  }

  const items = (pool.data ?? []).filter((item) => {
    if (vlogOnly && !item.isVlog) return false;
    if (platform !== 'all' && item.sourcePlatform !== platform) return false;
    if (filter === 'all') return true;
    return item.status === 'ready' && item.verdict === filter;
  });

  return (
    <div className="stack">
      <div className="grid2">
        <form className="card stack" onSubmit={handleUrlImport}>
          <h3>1. 批量粘贴 Reels / TikTok 公开链接</h3>
          <p className="muted small">
            每行一条，单批最多 10 条。引擎会自动去重、低频串行下载（间隔 3 秒）并剥离原视频音轨。
          </p>
          <textarea
            rows={4}
            value={urlsText}
            placeholder={'https://www.instagram.com/reel/...\nhttps://www.tiktok.com/@user/video/...'}
            onChange={(e) => setUrlsText(e.target.value)}
          />
          <div className="row wrap">
            <button className="btn primary" disabled={importingUrls || !urlsText.trim()}>
              {importingUrls ? '提交中…' : '批量拉取并自动筛选'}
            </button>
          </div>
        </form>

        <div className="card stack">
          <h3>2. 或直接上传本地视频批量筛选</h3>
          <p className="muted small">
            支持多选 MP4 / MOV / WebM（单个 ≤ 30 MB）。自动检测竖屏比例、切镜次数、暗帧闪切和人脸清晰度。
          </p>
          <Field size="full" label="原帖链接（选填）">
            <input
              type="url"
              placeholder="贴入抖音、TikTok 或 Instagram 作品链接，记录来源平台"
              maxLength={512}
              value={uploadSourceUrl}
              disabled={Boolean(uploadProgress)}
              onChange={(e) => setUploadSourceUrl(e.target.value)}
            />
          </Field>
          <div className="row wrap">
            <label className="btn">
              {uploadProgress ?? (sourceUrl ? '选择对应视频' : '选择本地视频（可多选）')}
              <input
                type="file"
                multiple={!sourceUrl}
                accept="video/mp4,video/quicktime,video/webm"
                hidden
                disabled={Boolean(uploadProgress)}
                onChange={(e) => {
                  const files = e.target.files;
                  void handleFilesUpload(files).finally(() => { e.target.value = ''; });
                }}
              />
            </label>
          </div>
          <p className="muted small">
            合规提示：选材池会自动去除原视频音轨；转入复刻生成成片后，建议在抖音发布时挂平台官方曲库音乐并勾选 AI 声明。
          </p>
        </div>
      </div>

      <div className="filter-bar">
        {([
          ['all', '全部'],
          ['pass', '推荐复刻'],
          ['warn', '需确认'],
          ['reject', '不推荐'],
        ] as const).map(([key, label]) => (
          <button
            key={key}
            type="button"
            className={`btn small ${filter === key ? 'primary' : ''}`}
            aria-pressed={filter === key}
            onClick={() => setFilter(key)}
          >
            {label}
          </button>
        ))}
        <DancePoolTypeFilter vlogOnly={vlogOnly} onChange={setVlogOnly} />
        <DancePoolPlatformFilter value={platform} onChange={setPlatform} />
      </div>

      {pool.error && <ErrorBox error={pool.error} onRetry={pool.reload} />}
      {pollWarning && <Alert type="warning" showIcon title={pollWarning} />}

      {!pool.data ? (
        <Loading />
      ) : !items.length ? (
        <Empty title="选材池里还没有匹配的视频">
          <p className="muted">粘贴几条公开 Reels 链接或上传本地视频，系统会自动筛选出最适合动作复刻的一镜素材。</p>
        </Empty>
      ) : (
        <div className="pool-grid">
          {items.map((item) => {
            const verdict = item.verdict ? VERDICT_LABEL[item.verdict] : null;
            const m = item.metrics;
            return (
              <div key={item.id} className="card stack pool-card">
                <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                  <div className="stack" style={{ gap: 2 }}>
                    <div className="row wrap" style={{ alignItems: 'center', gap: 8 }}>
                      <strong>{item.title}</strong>
                      <span className="badge pool-source-badge">{DANCE_POOL_PLATFORM_LABEL[item.sourcePlatform]}</span>
                      {item.isVlog && <span className="badge">Vlog</span>}
                      {item.status === 'ready' && verdict && (
                        <span className={`badge ${verdict.cls}`}>
                          {verdict.text} · {item.score ?? 0}分
                        </span>
                      )}
                      {item.status === 'pending' && <span className="badge job-queued">排队拉取</span>}
                      {item.status === 'downloading' && <span className="badge job-running">下载与筛选中…</span>}
                      {item.status === 'failed' && <span className="badge fail">拉取失败</span>}
                    </div>
                    {item.sourceUrl && (
                      <span className="muted small" style={{ wordBreak: 'break-all' }}>{item.sourceUrl}</span>
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn small danger"
                    disabled={deletingId === item.id}
                    onClick={() => void handleDelete(item)}
                  >
                    {deletingId === item.id ? '删除中…' : '删除'}
                  </button>
                </div>

                {item.status === 'failed' && item.error && (
                  <Alert type="error" showIcon title={item.error} />
                )}

                {item.status === 'ready' && (
                  <>
                    {playingId === item.id ? (
                      <video
                        controls
                        autoPlay
                        muted
                        className="pool-video"
                        src={dancePoolApi.mediaUrl(item.id, 'normalized.mp4')}
                      />
                    ) : (
                      <img
                        className="pool-contact"
                        src={dancePoolApi.mediaUrl(item.id, 'contact.png', item.updatedAt)}
                        alt="动作关键帧预览"
                        onClick={() => setPlayingId(item.id)}
                        title="点击播放静音标准化视频"
                      />
                    )}

                    {m && (
                      <div className="pool-metrics muted small">
                        <span>时长：{m.durationSec}s{m.origDurationSec > 30 ? `（原 ${m.origDurationSec}s）` : ''}</span>
                        <span>原画幅：{m.origWidth}×{m.origHeight}</span>
                        <span>切镜：{m.sceneCuts} 次</span>
                        <span>暗帧：{m.hasDarkFlash ? '有闪烁/暗段' : '正常亮灯'}</span>
                        <span>
                          人脸：{m.faceChecked ? `覆盖 ${Math.round((m.faceCoverage ?? 0) * 100)}% / 最多 ${m.maxFaces ?? 0} 人` : '未本地检测'}
                        </span>
                        <span>原片音轨：{m.sourceHasAudio ? '有' : '无'}</span>
                      </div>
                    )}

                    {Boolean(item.warnings?.length) && (
                      <Alert
                        type={item.verdict === 'reject' ? 'error' : 'warning'}
                        showIcon
                        title="筛选提醒"
                        description={item.warnings!.join('；')}
                      />
                    )}

                    <div className="row wrap" style={{ justifyContent: 'space-between' }}>
                      <div className="row wrap">
                        <button
                          type="button"
                          className="btn small"
                          onClick={() => setPlayingId((cur) => (cur === item.id ? null : item.id))}
                        >
                          {playingId === item.id ? '查看 4 帧条带' : '播放标准化片段'}
                        </button>
                        <button
                          type="button"
                          className="btn small"
                          disabled={markingId !== null}
                          onClick={() => void handleSetVlog(item)}
                        >
                          {item.isVlog ? '取消 Vlog 标记' : '标为 Vlog'}
                        </button>
                        {item.promotedProjectId && (
                          <button
                            type="button"
                            className="btn small"
                            onClick={() => onOpenProject(item.promotedProjectId!)}
                          >
                            打开已建项目
                          </button>
                        )}
                        <a className="btn small" href={href('batches', 'new', 'dance_variants_pool', item.id)}>
                          批量变体
                        </a>
                      </div>
                      <button
                        type="button"
                        className="btn primary small"
                        disabled={promotingId === item.id}
                        onClick={() => void handlePromote(item)}
                      >
                        {promotingId === item.id ? '创建中…' : '一键创建动作复刻'}
                      </button>
                    </div>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
