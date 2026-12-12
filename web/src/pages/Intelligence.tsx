import { useEffect, useState } from 'react';
import { AGENT_BASE } from '../agent-api';
import { sessionResponse } from '../session';
import { href, useAsync } from '../hooks';
import { vlogApi } from '../vlog-api';
import './intelligence.css';

const platforms = ['Google 新闻', 'Hacker News', 'YouTube', 'Bluesky', '抖音', 'TikTok', 'Instagram', 'X'];
type Query = { topic: string; account: string; days: number; deep: boolean; platforms: string[] };
type Hit = {
  title: string;
  date: string;
  platform: string;
  url: string;
  author: string;
  metric?: string;
  fresh?: boolean;
  change?: number;
};
type Report = Query & {
  id: string;
  at: string;
  previous?: string;
  hits: Hit[];
  sources: { platform: string; count: number; error: string }[];
};
type State = {
  history: Report[];
  tasks: (Query & { paused: boolean; id: string })[];
  ideas: (Hit & { topic: string })[];
  results: { url: string; date: string; topic: string; views: number; likes: number; platform: string }[];
  review: { topic: string; count: number; views: number; likes: number; rate: number | null }[];
};
const blank: Query = { topic: '', account: '', days: 7, deep: false, platforms: platforms.slice(0, 2) };
const stamp = (s: string) => new Date(s).toLocaleString('zh-CN', { hour12: false });
const pct = (n: number | null) => (n === null ? '暂无播放' : (n * 100).toFixed(2) + '%');
const tabs = ['研究报告', '监控任务', '历史', '选题库', '作品复盘'];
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
          'the',
          'from',
          'how',
          'and',
          'for',
          'with',
          'this',
          'why',
          'you',
          'are',
          'that',
          'can',
          'new',
          'show',
          'ask',
          'what',
          'your',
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
function Source({ h }: { h: Hit }) {
  return (
    <div className="intelSource">
      <div className="muted small">
        {h.platform} · {h.author || '未署名'} · {stamp(h.date)} {h.metric && ' · ' + h.metric}{' '}
        {h.change !== undefined && '（变化 ' + (h.change > 0 ? '+' : '') + h.change + '）'}{' '}
        {h.fresh && <b>本次新发现</b>}
      </div>
      <a href={h.url} target="_blank" rel="noreferrer">
        {h.title}
      </a>
    </div>
  );
}
function Library({ s, remove }: { s: State; remove: (url: string) => void }) {
  const { data, error } = useAsync(vlogApi.list, []);
  const [project, setProject] = useState('');
  const rate = (topic: string) => s.review.find((r) => r.topic === topic)?.rate ?? -1;
  return (
    <>
      <p className="muted">
        按同主题已录入作品的合并点赞率排序，无反馈的排在后面。转入只填草稿，提交前请核对原文。
      </p>
      <select aria-label="目标连载" value={project} onChange={(e) => setProject(e.target.value)}>
        <option value="">选择目标 Vlog 连载</option>
        {data?.map((v) => (
          <option key={v.id} value={v.id}>
            {v.title}
          </option>
        ))}
      </select>
      {error && <p>连载加载失败，可先使用批量生产。</p>}
      {!s.ideas.length && <p>在研究报告中收藏来源，形成待选题。</p>}
      {[...s.ideas]
        .sort((a, b) => rate(b.topic) - rate(a.topic))
        .map((h) => {
          const draft = (h.topic + ' · ' + h.title).slice(0, 300);
          return (
            <article className="card stack" key={h.url}>
              <strong>
                {h.topic} · {rate(h.topic) < 0 ? '尚无反馈' : pct(rate(h.topic)) + ' 点赞率'}
              </strong>
              <Source h={h} />
              <div className="row wrap">
                <a className="btn" href={href('batches', 'new', 'vlog_topics', 'idea', draft)}>
                  批量生产
                </a>
                {project ? (
                  <a className="btn" href={href('vlog', project, 'idea', draft)}>
                    转入 Vlog
                  </a>
                ) : (
                  <a className="btn" href={href('vlog', 'new', 'idea', draft)}>
                    新建 Vlog
                  </a>
                )}
                <button className="btn small" onClick={() => remove(h.url)}>
                  取消收藏
                </button>
              </div>
            </article>
          );
        })}
    </>
  );
}
export function Intelligence() {
  const [s, set] = useState<State>();
  const [q, edit] = useState(blank),
    [tab, show] = useState(0),
    [id, select] = useState('');
  const [error, fail] = useState(''),
    [busy, wait] = useState(false),
    [raw, write] = useState(''),
    [filter, focus] = useState('');
  const [fields, fill] = useState(['', '', '', '', '', '']);
  async function act(body?: Record<string, unknown>, next?: number) {
    wait(true);
    fail('');
    try {
      const value = await request(body);
      set(value);
      if (next !== undefined) show(next);
      if (body?.action === 'run') {
        select('');
        focus('');
      }
      if (body?.action === 'feedback') {
        write('');
        fill(['', '', '', '', '', '']);
      }
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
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
  return (
    <div className="intel stack">
      <div className="page-head">
        <div>
          <h1>情报中心</h1>
          <div className="muted">公开来源研究 · 追踪变化 · 选题与复盘</div>
        </div>
        <button className="btn" disabled={busy} onClick={() => void act()}>
          刷新
        </button>
      </div>
      <div className="intelTabs">
        {tabs.map((t, i) => (
          <button
            key={t}
            className={'btn ' + (tab === i ? 'primary' : '')}
            onClick={() => {
              show(i);
              fail('');
            }}
          >
            {t} {s && [undefined, s.tasks.length, s.history.length, s.ideas.length, s.results.length][i]}
          </button>
        ))}
      </div>
      {error && <div role="alert">{error}</div>}
      {busy && <p role="status">正在处理，请稍候…</p>}
      {s && (
        <fieldset disabled={busy} className="stack">
          {tab === 0 && (
            <>
              <form
                className="card stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  void act({ action: 'run', query: q }, 0);
                }}
              >
                <div className="intelFields">
                  <label>
                    研究主题
                    <input
                      required
                      maxLength={80}
                      placeholder="例如 AI 视频、机器人"
                      value={q.topic}
                      onChange={(e) => edit({ ...q, topic: e.target.value })}
                    />
                  </label>
                  <label>
                    对标账号或媒体（可选）
                    <input
                      maxLength={100}
                      placeholder="用户名或 YouTube 频道 ID"
                      value={q.account}
                      onChange={(e) => edit({ ...q, account: e.target.value })}
                    />
                  </label>
                  <label>
                    时间范围
                    <select value={q.days} onChange={(e) => edit({ ...q, days: Number(e.target.value) })}>
                      {[1, 7, 30, 90].map((n) => (
                        <option key={n} value={n}>
                          近 {n} 天
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    研究深度
                    <select
                      value={Number(q.deep)}
                      onChange={(e) => edit({ ...q, deep: !!Number(e.target.value) })}
                    >
                      <option value="0">速览 · 每源最多 8 条</option>
                      <option value="1">深入 · 每源最多 40 条</option>
                    </select>
                  </label>
                </div>
                <div className="row wrap">
                  {platforms.map((p) => (
                    <button
                      type="button"
                      key={p}
                      aria-pressed={q.platforms.includes(p)}
                      className="btn small"
                      onClick={() =>
                        edit({
                          ...q,
                          platforms: q.platforms.includes(p)
                            ? q.platforms.filter((x) => x !== p)
                            : [...q.platforms, p],
                        })
                      }
                    >
                      {p}
                    </button>
                  ))}
                </div>
                <small className="muted">
                  仅将主题和账号发往所选公开来源。抖音、TikTok、Instagram、X 仅查 Google
                  新闻收录的站内链接，账号按关键词匹配，不代表全站热榜。YouTube 需 UC 开头的频道 ID，仅查近期标题。
                </small>
                <div className="row wrap">
                  <button className="btn primary" disabled={!q.topic.trim() || !q.platforms.length}>
                    开始研究
                  </button>
                  <button
                    className="btn"
                    type="button"
                    disabled={!q.topic.trim() || !q.platforms.length}
                    onClick={() => void act({ action: 'watch', query: q }, 1)}
                  >
                    保存为监控
                  </button>
                </div>
              </form>
              {!r ? (
                <section className="card">
                  <h2>从一个关键词开始</h2>
                  <p>检索后可查看行业报告、跨平台共现词、对标账号与原文。重复研究同一条件可比较变化。</p>
                </section>
              ) : (
                <>
                  <section className="card stack">
                    <h2>
                      行业报告 · {r.topic} {r.account}
                    </h2>
                    <small className="muted">
                      {stamp(r.at)} · 近 {r.days} 天 · {r.deep ? '深入' : '速览'} · 仅统计当前公开样本
                    </small>
                    <div className="row wrap">
                      {r.sources.map((x) => (
                        <span className="intelTag" key={x.platform}>
                          {x.platform} · {x.error || x.count + ' 条'}
                        </span>
                      ))}
                    </div>
                    <p>
                      去重后 {r.hits.length} 条，近 24 小时发布{' '}
                      {r.hits.filter((h) => Date.parse(r.at) - Date.parse(h.date) <= 86400000).length} 条。
                      {r.previous
                        ? '与 ' +
                          stamp(r.previous) +
                          ' 同条件样本相比，成功对照的来源中新发现 ' +
                          r.hits.filter((h) => h.fresh).length +
                          ' 条。'
                        : '尚无同条件对照。'}
                    </p>
                    {topSource && (
                      <div className="intelBrief">
                        <strong>选题观察</strong>
                        <p>
                          样本中 {topSource.platform} 收录 {topSource.count} 条，占{' '}
                          {Math.round((topSource.count * 100) / current.length)}
                          %。各源采样上限不同，不能据此判断市场份额。
                        </p>
                        <p>
                          {hot.length
                            ? '建议比较「' + hot[0][0] + '」在不同平台的叙述角度，先核对以下报道是否指向同一事件。'
                            : leads.length
                              ? '本轮有新线索，建议先核实相较上次发生了什么变化。'
                              : '可从以下最新样本入手，核对原始事实及受众，暂不推断增长趋势。'}
                        </p>
                        {(leads.length ? leads : current).slice(0, 2).map((h) => (
                          <a key={h.url} href={h.url} target="_blank" rel="noreferrer">
                            {h.platform} · {h.title}
                          </a>
                        ))}
                      </div>
                    )}
                    <h3>跨平台热点线索</h3>
                    {hot.length ? (
                      hot.map(([token, rows]) => (
                        <details key={token}>
                          <summary>
                            {token} · {rows.length} 条 · {[...new Set(rows.map((h) => h.platform))].join(' / ')}
                          </summary>
                          {rows.map((h) => (
                            <Source key={h.url} h={h} />
                          ))}
                        </details>
                      ))
                    ) : (
                      <span className="muted">未发现跨平台共现词。单一来源无法判断跨平台热度。</span>
                    )}
                    <h3>对标账号与媒体</h3>
                    <div className="row wrap">
                      {[...accounts]
                        .sort((a, b) => b[1].length - a[1].length)
                        .slice(0, 8)
                        .map(([k, list]) => (
                          <button className="btn small" key={k} onClick={() => focus(filter === k ? '' : k)}>
                            {k} · {list.length}
                          </button>
                        ))}
                      {!accounts.size && '暂无署名来源'}
                    </div>
                    {filter && (
                      <div>
                        {filter}{' '}
                        <button className="btn small" onClick={() => focus('')}>
                          查看全部
                        </button>{' '}
                        <button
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
                                    platforms: [h.platform],
                                    account: h.platform === 'YouTube' ? r.account : h.author,
                                  },
                                },
                                1,
                              );
                          }}
                        >
                          跟踪该来源
                        </button>
                      </div>
                    )}
                  </section>
                  {(accounts.get(filter) || r.hits).map((h) => (
                    <div className="card intelRow" key={h.url}>
                      <Source h={h} />
                      <button
                        className="btn small"
                        disabled={s.ideas.some((x) => x.url === h.url)}
                        onClick={() => void act({ action: 'save', id: r.id, url: h.url })}
                      >
                        {s.ideas.some((x) => x.url === h.url) ? '已收藏' : '收藏选题'}
                      </button>
                    </div>
                  ))}
                </>
              )}
            </>
          )}
          {tab === 1 && (
            <>
              <p>监控按需运行。暂停后不可运行，移除不影响历史报告。未开启后台定时或生产。</p>
              {!s.tasks.length && '在研究报告页设置条件，再点「保存为监控」。'}
              {s.tasks.map((t) => (
                <article key={t.id} className="card stack">
                  <strong>
                    {t.topic} · {t.account || '全部账号'} · {t.paused ? '已暂停' : '可运行'}
                  </strong>
                  <span>
                    {t.platforms.join(' / ')} · 近 {t.days} 天 · {t.deep ? '深入' : '速览'}
                  </span>
                  <div className="row wrap">
                    <button
                      className="btn primary"
                      disabled={t.paused}
                      onClick={() => void act({ action: 'run', id: t.id }, 0)}
                    >
                      立即运行
                    </button>
                    <button
                      className="btn"
                      onClick={() => {
                        edit({
                          topic: t.topic,
                          account: t.account,
                          days: t.days,
                          deep: t.deep,
                          platforms: t.platforms,
                        });
                        show(0);
                      }}
                    >
                      复用条件
                    </button>
                    <button className="btn" onClick={() => void act({ action: 'toggle', id: t.id })}>
                      {t.paused ? '恢复' : '暂停'}
                    </button>
                    <button
                      className="btn"
                      onClick={() => {
                        if (window.confirm('移除该监控？')) void act({ action: 'remove', id: t.id });
                      }}
                    >
                      移除
                    </button>
                  </div>
                </article>
              ))}
            </>
          )}
          {tab === 2 && (
            <>
              <p>保留最近 30 份报告。打开时还原研究条件。</p>
              {s.history.map((x) => (
                <div key={x.id} className="card intelRow">
                  <div>
                    <strong>
                      {x.topic} {x.account} · {x.hits.length} 条
                    </strong>
                    <p>
                      {stamp(x.at)} · {x.platforms.join(' / ')} · 近 {x.days} 天
                    </p>
                  </div>
                  <button
                    className="btn"
                    onClick={() => {
                      select(x.id);
                      edit({
                        topic: x.topic,
                        account: x.account,
                        days: x.days,
                        deep: x.deep,
                        platforms: x.platforms,
                      });
                      focus('');
                      show(0);
                    }}
                  >
                    打开报告
                  </button>
                </div>
              ))}
            </>
          )}
          {tab === 3 && <Library s={s} remove={(url) => void act({ action: 'unsave', url })} />}
          {tab === 4 && (
            <>
              <form
                className="card stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  feedback([fields]);
                }}
              >
                <h2>已发布作品表现</h2>
                <div className="intelFields">
                  {['主题', '平台', '发布日期', '作品网址', '播放量', '点赞数'].map((label, i) => (
                    <label key={label}>
                      {label}
                      <input
                        required
                        type={['text', 'text', 'date', 'url', 'number', 'number'][i]}
                        min={i > 3 ? 0 : undefined}
                        value={fields[i]}
                        onChange={(e) => fill(fields.map((x, j) => (i === j ? e.target.value : x)))}
                      />
                    </label>
                  ))}
                </div>
                <div>
                  <button className="btn primary">记录表现</button>
                </div>
                <small className="muted">
                  同一作品网址更新数据。主题与选题库一致时参与排序。请勿填写私密链接。
                </small>
              </form>
              <details className="card">
                <summary>从表格批量导入</summary>
                <p>按上方六列顺序粘贴，制表符分隔，无表头。日期 YYYY-MM-DD，每次最多 200 行。</p>
                <textarea value={raw} onChange={(e) => write(e.target.value)} />
                <button
                  className="btn"
                  disabled={!raw.trim()}
                  onClick={() =>
                    feedback(
                      raw
                        .trim()
                        .split(/\r?\n/)
                        .map((x) => x.split('\t')),
                    )
                  }
                >
                  导入
                </button>
              </details>
              <h2>主题复盘</h2>
              <p className="muted">
                点赞率为总点赞除以总播放，跨平台合并，仅作为下一轮研究参考。零播放不参与排名。
              </p>
              {!s.review.length && '尚未录入作品。'}
              {s.review.map((x) => (
                <div className="card intelRow" key={x.topic}>
                  <span>
                    {x.topic} · {x.count} 篇 · {x.views} 播放 · {x.likes} 赞 · {pct(x.rate)}
                  </span>
                  <button
                    className="btn"
                    onClick={() => {
                      edit({ ...blank, topic: x.topic });
                      show(0);
                    }}
                  >
                    研究同主题
                  </button>
                </div>
              ))}
              {s.results.map((x) => (
                <a key={x.url} target="_blank" rel="noreferrer" href={x.url}>
                  {x.date} · {x.platform} · {x.topic} · {x.views} 播放 / {x.likes} 赞
                </a>
              ))}
            </>
          )}
        </fieldset>
      )}
    </div>
  );
}
