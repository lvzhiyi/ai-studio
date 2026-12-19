import { Alert, Input } from 'antd';
import { useConfirmAction } from '../components/WorkspaceTheme';
import { ErrorBox, Field, Loading } from '../components/ui';
import {
  costApi,
  fmtTokens,
  fmtUsd,
  PRICING_SOURCE_LABELS,
  USAGE_KIND_LABELS,
  type CostPricingResponse,
  type CostSummaryResponse,
  type ModelPricingEntry,
  type PricingOverrideInput,
} from '../cost-api';
import './models.css';
import { go, href, useToast } from '../hooks';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { modelApi, VOICE_SPEED_OPTIONS, type ModelKind, type ModelSettingsView } from '../model-api';

const categories = [
  { id: 'text', label: '文字', local: 'LM Studio', usage: '故事、分镜与看图质检' },
  { id: 'image', label: '图片', local: 'ComfyUI', usage: '生成图片与编辑参考图' },
  { id: 'video', label: '视频', local: 'LTX', usage: '图片生成视频' },
  { id: 'voice', label: '声音', local: '本地 Qwen3-TTS', usage: '口播配音与声音复刻' },
] as const;

const tabs = [
  ['current', '当前模型'],
  ['connections', '已存连接'],
  ['add', '添加模型'],
  ['budget', '费用与预算'],
] as const;
const geminiKey = (
  <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener noreferrer">
    获取 Gemini API Key ↗
  </a>
);
export function Models({ section = 'current', defaultKind }: { section?: string; defaultKind?: string }) {
  const page = tabs.some(([id]) => id === section) ? section : 'current';
  const [pendingLogin, setPendingLogin] = useState(false);
  const confirmAction = useConfirmAction();
  const [view, setView] = useState<ModelSettingsView>();
  const [kind, setKind] = useState<ModelKind>(
    defaultKind === 'text' || defaultKind === 'image' || defaultKind === 'video' || defaultKind === 'voice'
      ? defaultKind
      : 'text',
  );
  const [providerId, setProviderId] = useState('');
  const [model, setModel] = useState('');
  const [name, setName] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [appId, setAppId] = useState('');
  const [speakerId, setSpeakerId] = useState('');
  const [speedRatio, setSpeedRatio] = useState('1');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const providers = view?.providers.filter((provider) => provider.kind === kind) ?? [];
  const provider = providers.find((item) => item.id === providerId) ?? providers[0];

  useEffect(() => {
    if (page !== 'add') setApiKey('');
    if (page === 'add' && providerId === 'gemini')
      document.getElementById('remote-model-key')?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }, [page]);

  useEffect(() => {
    if (page === 'add' && (defaultKind === 'text' || defaultKind === 'image' || defaultKind === 'video' || defaultKind === 'voice')) {
      setKind(defaultKind);
      setProviderId('');
    }
  }, [page, defaultKind]);

  async function update(action: () => Promise<ModelSettingsView>, message = '') {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      setView(await action());
      setNotice(message);
      return true;
    } catch (error) {
      setError(error instanceof Error ? error.message : '操作失败');
      return false;
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void update(modelApi.get);
  }, []);

  async function login(id?: string) {
    const popup = window.open('about:blank', '_blank');
    if (!popup) {
      setError('请允许弹窗后重试');
      return;
    }
    popup.opener = null;
    setBusy(true);
    setError('');
    try {
      popup.location.replace(await modelApi.login(id));
      setPendingLogin(true);
      setNotice('请在授权页完成登录，返回后点「更新账号状态」。');
    } catch (e) {
      popup.close();
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function configureGemini() {
    setKind('text');
    setProviderId('gemini');
    setModel('');
    setName('');
    setApiKey('');
    setBaseUrl('');
    setAppId('');
    setSpeakerId('');
    setSpeedRatio('1');
    go('models', 'add');
  }

  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      provider &&
      (await update(
        () =>
          modelApi.add({
            provider: provider.id,
            model: model || provider.model,
            name,
            apiKey,
            ...(provider.customBaseUrl && { baseUrl }),
            ...(provider.voiceConfig && {
              appId,
              speakerId,
              speedRatio: Number(speedRatio) || 1,
            }),
          }),
        '已保存。选择该模型后开始使用。',
      ))
    ) {
      setApiKey('');
      setName('');
      setAppId('');
      setSpeakerId('');
      setSpeedRatio('1');
      go('models');
    }
  }

  const refresh = async () => {
    if (await update(modelApi.get, '已更新连接列表。')) setPendingLogin(false);
  };
  const chatAccounts = view?.profiles.filter((p) => p.provider === 'chatgpt' && !p.signedOut).length || 0;
  const antigravityProfile = view?.profiles.find((p) => p.provider === 'antigravity');
  return (
    <div className="model-settings model-hub">
      <div className="mh-head">
        <h1>模型管理</h1>
        {page !== 'budget' && (
          <button className="btn small" disabled={busy} onClick={() => void refresh()}>
            {busy ? '处理中…' : pendingLogin ? '更新账号状态' : '刷新连接'}
          </button>
        )}
      </div>
      <nav className="mh-tabs" aria-label="模型管理分区">
        {tabs.map(([id, label]) => (
          <a
            key={id}
            aria-current={page === id ? 'page' : undefined}
            href={id === 'current' ? href('models') : href('models', id)}
          >
            {label}
          </a>
        ))}
      </nav>
      {page === 'budget' ? (
        <CostBudgetPanel />
      ) : (
        <>
          {error && <Alert type="error" showIcon title={error} />}
          {notice && <Alert type="success" showIcon title={notice} />}
          {!view ? (
            busy ? (
              <Loading text="读取模型配置…" />
            ) : (
              <button className="btn" onClick={() => void refresh()}>
                重新连接
              </button>
            )
          ) : (
            <>
              {page === 'current' && (
                <>
                  <section className="card mh-routing">
                    <div className="mh-head">
                      <h2>任务使用的模型</h2>
                      <a href={href('models', 'connections')}>管理连接 ›</a>
                    </div>
                    {categories.map((category) => {
                      const profiles = view.profiles.filter((p) => p.kind === category.id && !p.signedOut);
                      const active = profiles.find((p) => p.id === view.active[category.id]);
                      const plan = active?.provider === 'chatgpt';
                      const agy = active?.provider === 'antigravity';
                      const hasCatalog = plan || agy;
                      return (
                        <div className="mh-route" key={category.id}>
                          <div>
                            <strong>{category.label}</strong>
                            <div className="muted small">{category.usage}</div>
                          </div>
                          <div className="mh-picker">
                            <select
                              aria-label={category.label + '当前模型'}
                              disabled={busy}
                              value={active?.id ?? 'local'}
                              onChange={(e) =>
                                void update(
                                  () => modelApi.select(category.id, e.target.value),
                                  category.label + '模型已切换，新任务将使用此配置。',
                                )
                              }
                            >
                              <option value="local">{category.local}</option>
                              {profiles.map((p) => (
                                <option key={p.id} value={p.id}>
                                  {p.kind === 'voice'
                                    ? `${p.name}${p.speakerId ? ' · ' + p.speakerId : ''}${p.speedRatio && p.speedRatio !== 1 ? ' · ' + p.speedRatio + 'x' : ''}`
                                    : `${p.name}${p.provider !== 'chatgpt' && p.provider !== 'antigravity' && p.name !== p.model ? ' · ' + p.model : ''}`}
                                </option>
                              ))}
                            </select>
                            {hasCatalog && active.catalog && (
                              <select
                                aria-label={agy ? '当前 Antigravity 模型' : '当前 ChatGPT 套餐模型'}
                                disabled={busy}
                                value={active.model}
                                onChange={(e) =>
                                  void update(
                                    () => modelApi.action(active.id, 'model', e.target.value),
                                    agy ? 'Antigravity 模型已切换。' : '套餐模型已切换。',
                                  )
                                }
                              >
                                {active.catalog.map((m) => (
                                  <option key={m.slug} value={m.slug}>
                                    {m.display_name}
                                  </option>
                                ))}
                              </select>
                            )}
                          </div>
                          <span className={'mh-badge ' + (!active ? 'is-local' : plan ? 'is-plan' : agy ? 'is-local' : '')}>
                            {!active ? '本地' : plan ? '订阅' : agy ? '本机 CLI' : '远端 API'}
                          </span>
                        </div>
                      );
                    })}
                    <div className="mh-note muted small">
                      切换后对新任务生效。远端模型会接收相关提示词或参考图，可能产生费用。看图质检需要支持图片输入的文字模型。
                    </div>
                  </section>
                  <h2>快捷连接</h2>
                  <div className="mh-quick">
                    <section className="card">
                      <h2>
                        ChatGPT{' '}
                        <span className="muted small">
                          {chatAccounts ? '已登录 ' + chatAccounts + ' 个账号' : '订阅'}
                        </span>
                      </h2>
                      <p>使用 ChatGPT 套餐额度。额度用完后不会自动转用付费 API。</p>
                      {view.allowChatGPT ? (
                        <div className="mh-actions">
                          <button className="btn" disabled={busy} onClick={() => void login()}>
                            Continue with ChatGPT
                          </button>
                          {chatAccounts > 0 && <a href={href('models', 'connections')}>管理账号</a>}
                        </div>
                      ) : (
                        <p>仅支持在本机登录。</p>
                      )}
                    </section>
                    <section className="card">
                      <h2>
                        Antigravity{' '}
                        <span className="muted small">
                          {antigravityProfile ? '已连接本机 CLI' : '本机 CLI'}
                        </span>
                      </h2>
                      <p>调用本机官方 agy CLI（未修改运行时），直接使用已登录的 Google 账号额度。仅支持纯文字任务。</p>
                      {view.allowAntigravity ? (
                        <div className="mh-actions">
                          <button
                            className="btn"
                            disabled={busy}
                            onClick={() =>
                              void update(
                                () => modelApi.connectAntigravity(antigravityProfile?.id),
                                antigravityProfile
                                  ? '已刷新 Antigravity 可用模型。'
                                  : '已连接本机 Antigravity CLI，可在上方切换使用。',
                              )
                            }
                          >
                            {antigravityProfile ? '刷新 Antigravity' : '连接 Antigravity CLI'}
                          </button>
                          {antigravityProfile && <a href={href('models', 'connections')}>管理连接</a>}
                        </div>
                      ) : view.allowAntigravity === undefined ? (
                        <p>当前运行的 Server 版本较旧，请重启 Server 后刷新页面。</p>
                      ) : (
                        <p>仅支持在本机单用户模式使用。</p>
                      )}
                    </section>
                    <section className="card">
                      <h2>
                        Gemini <span className="muted small">API</span>
                      </h2>
                      <p>使用 Google API Key 独立计费。订阅额度请使用左侧 Antigravity CLI 连接。</p>
                      <div className="mh-actions">
                        <button
                          className="btn"
                          disabled={busy || !view.providers.some((p) => p.id === 'gemini')}
                          onClick={configureGemini}
                        >
                          连接 Gemini API
                        </button>
                        {geminiKey}
                      </div>
                    </section>
                  </div>
                </>
              )}
              {page === 'connections' && (
                <>
                  <div className="mh-head">
                    <h2>已存连接 · {view.profiles.length}</h2>
                    <a className="btn primary" href={href('models', 'add')}>
                      ＋ 添加模型
                    </a>
                  </div>
                  {!view.profiles.length && (
                    <p className="muted">还没有远端连接。本地模型可直接在「当前模型」使用。</p>
                  )}
                  {categories.map((category) => {
                    const profiles = view.profiles.filter((p) => p.kind === category.id);
                    if (!profiles.length) return null;
                    return (
                      <section className="card mh-list" key={category.id}>
                        <h2>{category.label}</h2>
                        {profiles.map((profile) => (
                          <article key={profile.id}>
                            <div className="mh-name">
                              <strong>{profile.name}</strong>
                              {view.active[profile.kind] === profile.id && (
                                <span className="mh-badge is-local">使用中</span>
                              )}
                              {profile.signedOut && <span className="muted">已退出</span>}
                            </div>
                            <div className="muted small">
                              {profile.model}
                              {profile.baseUrl && profile.provider !== 'chatgpt' && profile.provider !== 'antigravity' && ' · ' + profile.baseUrl}
                              {profile.speakerId && ' · Speaker ' + profile.speakerId}
                              {profile.appIdMasked && ' · AppID ' + profile.appIdMasked}
                              {profile.speedRatio && profile.speedRatio !== 1 ? ` · ${profile.speedRatio}x 语速` : ''}
                            </div>
                            <div className="mh-actions">
                              {view.active[profile.kind] !== profile.id && !profile.signedOut && (
                                <button
                                  className="btn small"
                                  disabled={busy}
                                  onClick={() =>
                                    void update(
                                      () => modelApi.select(profile.kind, profile.id),
                                      '已设为当前' + category.label + '模型。',
                                    )
                                  }
                                >
                                  设为当前
                                </button>
                              )}
                              {profile.kind === 'voice' && (
                                <>
                                  <select
                                    aria-label="默认语速"
                                    disabled={busy}
                                    value={String(profile.speedRatio ?? 1)}
                                    onChange={(e) =>
                                      void update(
                                        () => modelApi.update(profile.id, { speedRatio: Number(e.target.value) }),
                                        '默认语速已更新。',
                                      )
                                    }
                                  >
                                    {!VOICE_SPEED_OPTIONS.some((o) => Number(o.value) === (profile.speedRatio ?? 1)) && (
                                      <option value={String(profile.speedRatio ?? 1)}>{profile.speedRatio}x（自定义）</option>
                                    )}
                                    {VOICE_SPEED_OPTIONS.map((opt) => (
                                      <option key={opt.value} value={opt.value}>
                                        {opt.label}
                                      </option>
                                    ))}
                                  </select>
                                  <a className="btn small" href={href('assets', 'voices')}>
                                    去音色库管理/试听
                                  </a>
                                </>
                              )}
                              {profile.provider === 'antigravity' && (
                                <>
                                  {profile.catalog && profile.catalog.length > 0 && (
                                    <select
                                      aria-label="Antigravity 模型"
                                      value={profile.model}
                                      disabled={busy}
                                      onChange={(e) =>
                                        void update(() => modelApi.action(profile.id, 'model', e.target.value))
                                      }
                                    >
                                      {profile.catalog.map((m) => (
                                        <option key={m.slug} value={m.slug}>
                                          {m.display_name}
                                        </option>
                                      ))}
                                    </select>
                                  )}
                                  <button
                                    className="btn small"
                                    disabled={busy}
                                    onClick={() =>
                                      void update(
                                        () => modelApi.action(profile.id, 'refresh'),
                                        '已刷新 Antigravity 模型列表',
                                      )
                                    }
                                  >
                                    刷新模型
                                  </button>
                                </>
                              )}
                              {profile.provider === 'chatgpt' &&
                                (profile.signedOut ? (
                                  <button
                                    className="btn small"
                                    disabled={busy}
                                    onClick={() => void login(profile.id)}
                                  >
                                    重新登录
                                  </button>
                                ) : (
                                  <>
                                    <select
                                      aria-label="套餐模型"
                                      value={profile.model}
                                      disabled={busy}
                                      onChange={(e) =>
                                        void update(() => modelApi.action(profile.id, 'model', e.target.value))
                                      }
                                    >
                                      {profile.catalog?.map((m) => (
                                        <option key={m.slug} value={m.slug}>
                                          {m.display_name}
                                        </option>
                                      ))}
                                    </select>
                                    <button
                                      className="btn small"
                                      disabled={busy}
                                      onClick={() =>
                                        void update(
                                          () => modelApi.action(profile.id, 'refresh'),
                                          '已刷新授权和模型列表',
                                        )
                                      }
                                    >
                                      刷新授权
                                    </button>
                                    <button
                                      className="btn small"
                                      disabled={busy}
                                      onClick={async () => {
                                        if (
                                          await confirmAction('退出此 ChatGPT 账号？正在使用该账号的请求会中止。')
                                        ) {
                                          if (
                                            !(await update(() => modelApi.action(profile.id, 'logout'), '已退出'))
                                          )
                                            await modelApi
                                              .get()
                                              .then(setView)
                                              .catch(() => {});
                                        }
                                      }}
                                    >
                                      退出
                                    </button>
                                  </>
                                ))}
                              {profile.kind === 'text' && !profile.signedOut && (
                                <button
                                  className="btn small"
                                  disabled={busy}
                                  onClick={async () => {
                                    if (
                                      await confirmAction(
                                        '发送一条简短测试消息，将消耗套餐额度或产生 API 费用，继续吗？',
                                      )
                                    )
                                      await update(
                                        () => modelApi.action(profile.id, 'test'),
                                        '测试成功，模型已返回文字。',
                                      );
                                  }}
                                >
                                  测试连接
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn small ghost danger"
                                hidden={profile.provider === 'chatgpt' && !profile.signedOut}
                                disabled={busy}
                                onClick={async () => {
                                  if (await confirmAction(`删除模型配置「${profile.name}」？`))
                                    await update(() => modelApi.remove(profile.id), '已移除模型。');
                                }}
                              >
                                移除
                              </button>
                            </div>
                          </article>
                        ))}
                      </section>
                    );
                  })}
                </>
              )}
              {page === 'add' && (
                <section className="card mh-form">
                  <h2>添加 API 模型</h2>
                  <p className="muted">密钥由后端加密保存。保存后，请在「当前模型」选择启用。</p>
                  <form id="remote-model-form" onSubmit={add} autoComplete="off">
                    <fieldset disabled={busy}>
                      <Field size="full" label="类别">
                        <select
                          value={kind}
                          onChange={(event) => {
                            setKind(event.target.value as ModelKind);
                            setName('');
                            setProviderId('');
                            setModel('');
                            setApiKey('');
                            setBaseUrl('');
                            setAppId('');
                            setSpeakerId('');
                            setSpeedRatio('1');
                          }}
                        >
                          {categories.map((category) => (
                            <option key={category.id} value={category.id}>
                              {category.label}
                            </option>
                          ))}
                        </select>
                      </Field>
                      <Field size="full" label="服务商">
                        <select
                          value={provider?.id ?? ''}
                          onChange={(event) => {
                            setProviderId(event.target.value);
                            setName('');
                            setModel('');
                            setApiKey('');
                            setBaseUrl('');
                            setAppId('');
                            setSpeakerId('');
                            setSpeedRatio('1');
                          }}
                        >
                          {providers.map((item) => (
                            <option key={item.id} value={item.id}>
                              {item.label}
                            </option>
                          ))}
                        </select>
                      </Field>
                      {provider?.customBaseUrl && (
                        <>
                          <Field size="full" label="基础地址">
                            <Input
                              type="url"
                              value={provider.customBaseUrl ? baseUrl : (provider.baseUrl ?? '')}
                              readOnly={!provider.customBaseUrl}
                              required={provider.customBaseUrl}
                              maxLength={500}
                              spellCheck={false}
                              placeholder="https://api.example.com/v1"
                              onChange={(event) => setBaseUrl(event.target.value)}
                            />
                          </Field>
                          {provider.customBaseUrl && (
                            <p className="muted">
                              填写服务商提供的 HTTPS 基础地址（例如以 /v1 结尾），系统会拼接
                              /chat/completions。请使用该服务商的 API Key。
                            </p>
                          )}
                        </>
                      )}
                      {provider?.voiceConfig ? (
                        <>
                          <Field size="full" label={provider.apiVersion === 'v3' ? 'AppID（选填）' : 'AppID'}>
                            <Input
                              required={provider.apiVersion !== 'v3'}
                              autoComplete="off"
                              spellCheck={false}
                              maxLength={128}
                              placeholder={
                                provider.apiVersion === 'v3'
                                  ? '新版统一 API Key 可留空；旧版 Access Token 需填写'
                                  : '输入火山引擎豆包语音 AppID'
                              }
                              value={appId}
                              onChange={(event) => setAppId(event.target.value)}
                            />
                          </Field>
                          <Field size="full" label="Speaker ID（声音复刻音色 ID）">
                            <Input
                              required
                              autoComplete="off"
                              spellCheck={false}
                              maxLength={128}
                              placeholder="例如 S_5YSOBVvj2"
                              value={speakerId}
                              onChange={(event) => setSpeakerId(event.target.value)}
                            />
                          </Field>
                          <Field
                            size="full"
                            label={provider.apiVersion === 'v3' ? 'Resource ID' : 'Cluster'}
                          >
                            <Input
                              value={model || provider.model || ''}
                              required
                              maxLength={160}
                              spellCheck={false}
                              onChange={(event) => setModel(event.target.value)}
                            />
                          </Field>
                          <Field size="full" label="默认语速">
                            <select value={speedRatio} onChange={(event) => setSpeedRatio(event.target.value)}>
                              {VOICE_SPEED_OPTIONS.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          </Field>
                          <p className="muted">
                            {provider.apiVersion === 'v3'
                              ? '声音复刻 2.0 走 v3 流式接口（seed-icl-2.0），按合成台词字数扣减「声音复刻 2.0」额度。'
                              : '声音复刻 1.0 走 v1 接口（volcano_icl），按合成台词字数扣减旧版声音复刻额度。'}
                          </p>
                        </>
                      ) : (
                        <Field size="full" label="模型">
                          <Input
                            value={model || provider?.model || ''}
                            readOnly={provider?.fixed}
                            required
                            maxLength={160}
                            onChange={(event) => setModel(event.target.value)}
                          />
                        </Field>
                      )}
                      {provider?.id === 'gptImage' && (
                        <p className="muted">使用 OpenAI 官方 API Key。已有参考图会随任务发送给 OpenAI。</p>
                      )}
                      {(provider?.id === 'seedream' ||
                        provider?.id === 'klingImage' ||
                        provider?.id === 'nanoBanana') && (
                        <p className="muted">
                          使用 fal.ai API Key（可与 fal 视频模型共用同一密钥）。已有参考图会上传至 fal
                          存储用于本次生成。
                        </p>
                      )}
                      <Field size="full" label="名称（选填）">
                        <Input value={name} maxLength={60} onChange={(event) => setName(event.target.value)} />
                      </Field>
                      {provider?.id === 'gemini' && (
                        <p className="muted">
                          Gemini 使用独立 API 计费，Google AI 订阅不适用于本工作台。云抵扣用完后可能扣费。{' '}
                          {geminiKey} ·{' '}
                          <a
                            href="https://ai.google.dev/gemini-api/docs/google-ai-plans"
                            target="_blank"
                            rel="noreferrer"
                          >
                            计费说明 ↗
                          </a>
                        </p>
                      )}
                      {provider?.kind === 'text' && !provider.customBaseUrl && (
                        <p className="muted small">服务地址　{provider.baseUrl}</p>
                      )}
                      <Field
                        size="full"
                        label={
                          provider?.voiceConfig
                            ? provider.apiVersion === 'v3'
                              ? 'API Key / Access Token'
                              : 'Access Token'
                            : 'API Key'
                        }
                      >
                        <Input.Password
                          id="remote-model-key"
                          required
                          autoComplete="new-password"
                          spellCheck={false}
                          value={apiKey}
                          maxLength={512}
                          onChange={(event) => setApiKey(event.target.value)}
                        />
                      </Field>
                      <div className="form-span-full row wrap">
                        <button
                          className="btn primary"
                          disabled={
                            !provider ||
                            !apiKey.trim() ||
                            (Boolean(provider.voiceConfig) &&
                              (!speakerId.trim() || (provider.apiVersion !== 'v3' && !appId.trim())))
                          }
                        >
                          保存模型
                        </button>
                        <a className="btn ghost" href={href('models')}>
                          取消
                        </a>
                      </div>
                    </fieldset>
                  </form>
                </section>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}

function formatPricingRate(entry: ModelPricingEntry): string {
  const parts: string[] = [];
  if (entry.inputPer1MTokens !== undefined || entry.outputPer1MTokens !== undefined) {
    parts.push(`输入 ${fmtUsd(entry.inputPer1MTokens ?? 0)} / 输出 ${fmtUsd(entry.outputPer1MTokens ?? 0)} 每 1M tokens`);
  }
  if (entry.perImage !== undefined) parts.push(`${fmtUsd(entry.perImage)} / 张`);
  if (entry.perVideoSec !== undefined) parts.push(`${fmtUsd(entry.perVideoSec)} / 秒`);
  if (entry.perCall !== undefined) parts.push(`${fmtUsd(entry.perCall)} / 次`);
  return parts.join(' · ') || '-';
}

function CostBudgetPanel() {
  const toast = useToast();
  const [summary, setSummary] = useState<CostSummaryResponse | null>(null);
  const [pricing, setPricing] = useState<CostPricingResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [dailyLimit, setDailyLimit] = useState('');
  const [perBatchLimit, setPerBatchLimit] = useState('');
  const [perTaskLimit, setPerTaskLimit] = useState('');
  const [warningPct, setWarningPct] = useState('80');
  const [savingBudget, setSavingBudget] = useState(false);

  const [editingEntry, setEditingEntry] = useState<ModelPricingEntry | null>(null);
  const [rateA, setRateA] = useState('');
  const [rateB, setRateB] = useState('');
  const [savingPricing, setSavingPricing] = useState(false);

  const loadCost = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [sum, pr] = await Promise.all([costApi.summary(7), costApi.getPricing()]);
      setSummary(sum);
      setPricing(pr);
      setDailyLimit(sum.budget.dailyLimitUsd === null ? '' : String(sum.budget.dailyLimitUsd));
      setPerBatchLimit(sum.budget.perBatchLimitUsd === null ? '' : String(sum.budget.perBatchLimitUsd));
      setPerTaskLimit(sum.budget.perTaskLimitUsd === null ? '' : String(sum.budget.perTaskLimitUsd));
      setWarningPct(String(Math.round(sum.budget.warningRatio * 100)));
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法读取成本统计');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void loadCost(); }, [loadCost]);

  async function saveBudget(event: FormEvent) {
    event.preventDefault();
    const parseLimit = (raw: string): number | null => {
      const trimmed = raw.trim();
      if (!trimmed) return null;
      const num = Number(trimmed);
      return Number.isFinite(num) && num > 0 ? num : null;
    };
    const ratioNum = Number(warningPct) / 100;
    if (!Number.isFinite(ratioNum) || ratioNum < 0.1 || ratioNum > 1) {
      toast('预警比例须在 10% 到 100% 之间', 'fail');
      return;
    }
    setSavingBudget(true);
    try {
      await costApi.updateBudget({
        dailyLimitUsd: parseLimit(dailyLimit),
        perBatchLimitUsd: parseLimit(perBatchLimit),
        perTaskLimitUsd: parseLimit(perTaskLimit),
        warningRatio: Math.round(ratioNum * 100) / 100,
      });
      await loadCost();
      toast('预算阈值已保存', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setSavingBudget(false);
    }
  }

  function startEditPrice(entry: ModelPricingEntry) {
    setEditingEntry(entry);
    if (entry.kind === 'text') {
      setRateA(String(entry.inputPer1MTokens ?? 0));
      setRateB(String(entry.outputPer1MTokens ?? 0));
    } else if (entry.kind === 'image') {
      setRateA(String(entry.perImage ?? 0));
      setRateB('');
    } else if (entry.kind === 'video' || entry.kind === 'motion_control') {
      setRateA(String(entry.perVideoSec ?? 0));
      setRateB('');
    } else {
      setRateA(String(entry.perCall ?? 0));
      setRateB('');
    }
  }

  function toOverrideInput(entry: ModelPricingEntry): PricingOverrideInput {
    return {
      provider: entry.provider,
      model: entry.model,
      kind: entry.kind,
      ...(entry.inputPer1MTokens !== undefined && { inputPer1MTokens: entry.inputPer1MTokens }),
      ...(entry.outputPer1MTokens !== undefined && { outputPer1MTokens: entry.outputPer1MTokens }),
      ...(entry.perImage !== undefined && { perImage: entry.perImage }),
      ...(entry.perVideoSec !== undefined && { perVideoSec: entry.perVideoSec }),
      ...(entry.perCall !== undefined && { perCall: entry.perCall }),
    };
  }

  async function savePriceOverride(event: FormEvent) {
    event.preventDefault();
    if (!editingEntry || !pricing) return;
    const a = Number(rateA);
    const b = Number(rateB);
    if (!Number.isFinite(a) || a < 0 || (editingEntry.kind === 'text' && (!Number.isFinite(b) || b < 0))) {
      toast('请输入有效的非负单价', 'fail');
      return;
    }
    const nextItem: PricingOverrideInput = {
      provider: editingEntry.provider,
      model: editingEntry.model,
      kind: editingEntry.kind,
      ...(editingEntry.kind === 'text'
        ? { inputPer1MTokens: a, outputPer1MTokens: b }
        : editingEntry.kind === 'image'
          ? { perImage: a }
          : (editingEntry.kind === 'video' || editingEntry.kind === 'motion_control')
            ? { perVideoSec: a }
            : { perCall: a }),
    };
    const existingCustom = pricing.items
      .filter((it) => it.source === 'custom' && !(it.provider === editingEntry.provider && it.model === editingEntry.model && it.kind === editingEntry.kind))
      .map(toOverrideInput);
    setSavingPricing(true);
    try {
      const updated = await costApi.updatePricing([...existingCustom, nextItem]);
      setPricing(updated);
      setEditingEntry(null);
      toast('模型单价覆盖已保存', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setSavingPricing(false);
    }
  }

  async function resetCustomOverrides() {
    setSavingPricing(true);
    try {
      const updated = await costApi.updatePricing([]);
      setPricing(updated);
      setEditingEntry(null);
      toast('已恢复默认单价表', 'ok');
    } catch (err) {
      toast((err as Error).message, 'fail');
    } finally {
      setSavingPricing(false);
    }
  }

  const bs = summary?.budgetStatus;
  const pct = bs?.dailyUsageRatio !== null && bs?.dailyUsageRatio !== undefined
    ? Math.min(100, Math.round(bs.dailyUsageRatio * 100))
    : null;

  return (
    <section className="card stack">
      <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <div>
          <h2 style={{ margin: 0 }}>API 用量与预算</h2>
          <span className="muted small">显示按单价估算的 API 费用，超出预算会拦截新请求。ChatGPT 套餐用量请在 ChatGPT 查看。</span>
        </div>
        <button type="button" className="btn small" onClick={() => void loadCost()} disabled={loading}>
          刷新用量
        </button>
      </div>

      {error ? (
        <ErrorBox error={error} onRetry={() => void loadCost()} />
      ) : loading && !summary ? (
        <Loading text="读取用量台账…" />
      ) : summary ? (
        <>
          {bs?.dailyExceeded && (
            <Alert type="error" showIcon title={`今日费用 ${fmtUsd(bs.dailyUsedUsd)} 已达到或超过日预算上限 ${fmtUsd(bs.dailyLimitUsd)}，新远端调用已熔断。`} />
          )}
          {!bs?.dailyExceeded && bs?.dailyWarning && (
            <Alert type="warning" showIcon title={`今日费用 ${fmtUsd(bs.dailyUsedUsd)} 已达到日预算的 ${Math.round((bs.dailyUsageRatio ?? 0) * 100)}%（上限 ${fmtUsd(bs.dailyLimitUsd)}）。`} />
          )}

          <div className="matrix-summary-grid">
            <div className={`matrix-kpi ${bs?.dailyExceeded ? 'alert' : bs?.dailyWarning ? 'warn' : ''}`}>
              <span className="muted small">今日预估费用 ({summary.todayDate})</span>
              <strong>{fmtUsd(summary.today.costUsd)}</strong>
              <span className="muted small">
                {summary.today.calls} 次调用
                {bs?.dailyLimitUsd !== null && bs?.dailyLimitUsd !== undefined ? ` · 上限 ${fmtUsd(bs.dailyLimitUsd)}` : ' · 未设日上限'}
              </span>
            </div>
            <div className="matrix-kpi">
              <span className="muted small">本月累计费用 ({summary.currentMonth})</span>
              <strong>{fmtUsd(summary.month.costUsd)}</strong>
              <span className="muted small">
                {summary.month.calls} 次调用 · Tokens {fmtTokens(summary.month.totalTokens)}
              </span>
            </div>
            <div className="matrix-kpi">
              <span className="muted small">单片平均成本</span>
              <strong>{fmtUsd(summary.avgCostPerFilmUsd)}</strong>
              <span className="muted small">
                成片 {summary.completedFilms.total} 部（Vlog {summary.completedFilms.vlog} / 动作 {summary.completedFilms.dance}）
              </span>
            </div>
            <div className="matrix-kpi">
              <span className="muted small">图片 / 视频用量（本月）</span>
              <strong>{summary.month.imageCount} 张 / {summary.month.videoSec.toFixed(0)}s</strong>
              <span className="muted small">今日：{summary.today.imageCount} 张 / {summary.today.videoSec.toFixed(0)}s</span>
            </div>
          </div>

          {pct !== null && (
            <div className="stack tight">
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <span className="muted small">今日预算占用（{pct}%）</span>
                <span className="muted small">剩余 {fmtUsd(bs?.dailyRemainingUsd)}</span>
              </div>
              <div className="progress">
                <div className="progress-fill" style={{ width: `${pct}%` }} />
              </div>
            </div>
          )}

          <form className="stack tight" onSubmit={(e) => void saveBudget(e)}>
            <strong>费用上限与预警</strong>
            <div className="form-row">
              <Field size="xs" label="日预算上限 ($)" hint="留空=不限">
                <input type="number" min={0} step="0.1" placeholder="不限" value={dailyLimit} onChange={(e) => setDailyLimit(e.target.value)} />
              </Field>
              <Field size="xs" label="单批上限 ($)" hint="留空=不限">
                <input type="number" min={0} step="0.1" placeholder="不限" value={perBatchLimit} onChange={(e) => setPerBatchLimit(e.target.value)} />
              </Field>
              <Field size="xs" label="单任务上限 ($)" hint="留空=不限">
                <input type="number" min={0} step="0.1" placeholder="不限" value={perTaskLimit} onChange={(e) => setPerTaskLimit(e.target.value)} />
              </Field>
              <Field size="xs" label="预警比例 (%)" hint="10–100">
                <input type="number" min={10} max={100} step={5} required value={warningPct} onChange={(e) => setWarningPct(e.target.value)} />
              </Field>
              <button className="btn primary" disabled={savingBudget}>
                {savingBudget ? '保存中…' : '保存预算阈值'}
              </button>
            </div>
          </form>

          {summary.byProvider.length > 0 && (
            <details>
              <summary><b>本月按服务商 / 模型费用明细</b>（{summary.byProvider.length} 项）</summary>
              <div style={{ overflowX: 'auto', marginTop: 8 }}>
                <table className="table compact">
                  <thead>
                    <tr><th>服务商</th><th>模型</th><th>类型</th><th>调用</th><th>Tokens / 量</th><th>费用</th></tr>
                  </thead>
                  <tbody>
                    {summary.byProvider.map((row) => (
                      <tr key={`${row.provider}:${row.model}:${row.kind}`}>
                        <td>{row.provider}</td>
                        <td><code>{row.model}</code></td>
                        <td>{USAGE_KIND_LABELS[row.kind]}</td>
                        <td>{row.calls}</td>
                        <td className="muted small">
                          {row.totalTokens > 0 ? `${fmtTokens(row.totalTokens)} tok` : ''}
                          {row.imageCount > 0 ? ` ${row.imageCount} 张` : ''}
                          {row.videoSec > 0 ? ` ${row.videoSec}s` : ''}
                          {row.totalTokens === 0 && row.imageCount === 0 && row.videoSec === 0 ? '-' : ''}
                        </td>
                        <td>{fmtUsd(row.costUsd)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          )}

          {pricing && (
            <details>
              <summary><b>模型估算单价表</b>（{pricing.items.length} 条 · 可自定义覆盖）</summary>
              <div className="stack tight" style={{ marginTop: 8 }}>
                {editingEntry && (
                  <form className="card stack tight" style={{ background: 'var(--surface-2)' }} onSubmit={(e) => void savePriceOverride(e)}>
                    <div className="small">
                      调整单价：<b>{editingEntry.provider}</b> / <code>{editingEntry.model}</code>（{USAGE_KIND_LABELS[editingEntry.kind]}）
                    </div>
                    <div className="form-row">
                      {editingEntry.kind === 'text' ? (
                        <>
                          <Field size="xs" label="输入 $/1M tok">
                            <input type="number" min={0} step="0.01" required value={rateA} onChange={(e) => setRateA(e.target.value)} />
                          </Field>
                          <Field size="xs" label="输出 $/1M tok">
                            <input type="number" min={0} step="0.01" required value={rateB} onChange={(e) => setRateB(e.target.value)} />
                          </Field>
                        </>
                      ) : (
                        <Field
                          size="xs"
                          label={editingEntry.kind === 'image' ? '每张 ($)' : (editingEntry.kind === 'video' || editingEntry.kind === 'motion_control') ? '每秒 ($)' : '每次 ($)'}
                        >
                          <input type="number" min={0} step="0.001" required value={rateA} onChange={(e) => setRateA(e.target.value)} />
                        </Field>
                      )}
                      <button type="submit" className="btn small primary" disabled={savingPricing}>
                        {savingPricing ? '保存中…' : '保存单价'}
                      </button>
                      <button type="button" className="btn small" onClick={() => setEditingEntry(null)}>取消</button>
                    </div>
                  </form>
                )}
                {pricing.items.some((it) => it.source === 'custom') && (
                  <div>
                    <button type="button" className="btn small" disabled={savingPricing} onClick={() => void resetCustomOverrides()}>
                      清除全部自定义单价
                    </button>
                  </div>
                )}
                <div style={{ overflowX: 'auto' }}>
                  <table className="table compact">
                    <thead>
                      <tr><th>服务商</th><th>模型</th><th>类型</th><th>估算单价</th><th>来源</th><th>操作</th></tr>
                    </thead>
                    <tbody>
                      {pricing.items.map((entry) => (
                        <tr key={`${entry.provider}:${entry.model}:${entry.kind}`}>
                          <td>{entry.provider}</td>
                          <td><code>{entry.model}</code></td>
                          <td>{USAGE_KIND_LABELS[entry.kind]}</td>
                          <td className="small">{formatPricingRate(entry)}</td>
                          <td><span className="badge">{PRICING_SOURCE_LABELS[entry.source]}</span></td>
                          <td>
                            <button type="button" className="btn small" onClick={() => startEditPrice(entry)}>
                              调整
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </details>
          )}
        </>
      ) : null}
    </section>
  );
}
