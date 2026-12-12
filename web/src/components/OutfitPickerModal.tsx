import { Modal } from 'antd';
import { useEffect, useMemo, useState } from 'react';
import { danceApi, type DanceOutfitList } from '../dance-api';
import { Empty, ErrorBox, Loading } from './ui';

const OUTFIT_PAGE_SIZE = 36;

export function OutfitPickerModal({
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
            className="ctrl-sm"
            value={query}
            placeholder="搜索编号，如 SPR-001"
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
