import { Alert, Input } from "antd";
import { useConfirmAction } from "../components/WorkspaceTheme";
import { ErrorBox, Field, Loading } from "../components/ui";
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
} from "../cost-api";
import { useToast } from "../hooks";
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { modelApi, type ModelKind, type ModelSettingsView } from '../model-api';

const categories = [
  { id: 'text', label: '文字', local: 'LM Studio · 故事、分镜与看图质检' },
  { id: 'image', label: '图片', local: 'ComfyUI · 出图与参考图编辑' },
  { id: 'video', label: '视频', local: 'LTX · 图生视频' },
] as const;

export function Models() {
  const confirmAction = useConfirmAction();
  const [view, setView] = useState<ModelSettingsView>();
  const [kind, setKind] = useState<ModelKind>('text');
  const [providerId, setProviderId] = useState('');
  const [model, setModel] = useState('');
  const [name, setName] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const providers = view?.providers.filter(provider => provider.kind === kind) ?? [];
  const provider = providers.find(item => item.id === providerId) ?? providers[0];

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

  useEffect(() => { void update(modelApi.get); }, []);

  async function login(id?:string){
    const popup=window.open('about:blank','_blank');
    if(!popup){ setError('请允许弹窗后重试');return; }
    popup.opener=null;
    setBusy(true);
    setError('');
    try{
      popup.location.replace(await modelApi.login(id));
      setNotice('请在授权页完成登录，返回后点「更新账号状态」。');
    }catch(e){popup.close();setError((e as Error).message)}
    finally{setBusy(false)}
  }
  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (provider && await update(() => modelApi.add({ provider: provider.id, model: model || provider.model, name, apiKey,
      ...(provider.customBaseUrl && { baseUrl }),
    }), '已保存。选择该模型后开始使用。')) {
      setApiKey('');
      setName('');
    }
  }

  return <div className="model-settings">
    <div className="page-head"><h1>模型管理</h1></div>
    <p className="muted">文字、图片和视频默认在本地生成。主动切换到远端模型后，新任务将把相关提示词或参考图发送给所选服务商，费用由该服务商结算。</p>
    <p className="muted">看图质检跟随「文字」模型，需要所选模型支持图片输入。</p>
    {error && <Alert type="error" showIcon title={error} />}
    {notice && <Alert type="success" showIcon title={notice} />}
    {!view ? <button className="btn" disabled={busy} onClick={() => void update(modelApi.get)}>{busy ? '读取中…' : '重新连接'}</button> : <>
      <section className="card stack">
        <h2>订阅与 API 计费</h2>
        <p>ChatGPT 仅在本机授权后可选。切换到对应账号后使用套餐额度，可在 ChatGPT 设置中管理用量。超限不会切换到付费 API。</p>
        {view.allowChatGPT ? <div><button className="btn" disabled={busy} onClick={()=>void login()}>Continue with ChatGPT</button>{' '}
        <button className="btn small" disabled={busy} onClick={()=>void update(modelApi.get,'已更新，请在文字模型中选择账号。')}>更新账号状态</button></div>:<p>当前服务未开放本机订阅登录。</p>}
        <p className="muted">Google AI 订阅的第三方试点仅限指定编程代理，本工作台不在范围内。请在下方添加 Google Gemini API。API 独立计费，已领取且适用的 Google Cloud 抵扣用完后可能扣费。Google One AI 点数不可抵扣。<a href="https://ai.google.dev/gemini-api/docs/google-ai-plans" target="_blank" rel="noreferrer">查看说明</a></p>
      </section>
      {categories.map(category => {
        const profiles = view.profiles.filter(profile => profile.kind === category.id);
        return <section className="card" key={category.id}>
          <h2>{category.label}</h2>
          <Field size="lg" label="当前模型"><select disabled={busy} value={view.active[category.id] ?? 'local'}
            onChange={event => void update(() => modelApi.select(category.id, event.target.value), '已切换模型。')}>
            <option value="local">本地 · {category.local}</option>
            {profiles.filter(p=>!p.signedOut).map(profile => <option key={profile.id} value={profile.id}>{profile.name} · {profile.model}</option>)}
          </select></Field>
          {profiles.map(profile => <p key={profile.id}>
            {profile.name} <span className="muted">{profile.model}{profile.baseUrl && ` · ${profile.baseUrl}`}</span>{' '}
            {profile.provider==='chatgpt' && (profile.signedOut?<button className="btn small" disabled={busy} onClick={()=>void login(profile.id)}>重新登录</button>:<>
              <select aria-label="套餐模型" value={profile.model} disabled={busy} onChange={e=>void update(()=>modelApi.action(profile.id,'model',e.target.value))}>{profile.catalog?.map(m=><option key={m.slug} value={m.slug}>{m.display_name}</option>)}</select>
              <button className="btn small" disabled={busy} onClick={()=>void update(()=>modelApi.action(profile.id,'refresh'),'已刷新授权和模型列表')}>刷新授权</button>
              <button className="btn small" disabled={busy} onClick={async()=>{if(!await update(()=>modelApi.action(profile.id,'logout'),'已退出'))setView(await modelApi.get())}}>退出</button>
            </>)}
            {profile.kind==='text'&&!profile.signedOut&&<button className="btn small" disabled={busy} onClick={async()=>{if(await confirmAction('发送一条简短测试消息，将消耗套餐额度或产生 API 费用，继续吗？'))await update(()=>modelApi.action(profile.id,'test'),'测试成功，模型已返回文字。')}}>测试连接</button>}
            <button type="button" className="btn small" disabled={busy || (profile.provider==='chatgpt'&&!profile.signedOut)}
              onClick={async () => { if (await confirmAction(`删除模型配置「${profile.name}」？`)) await update(() => modelApi.remove(profile.id), '已移除模型。'); }}>移除</button>
          </p>)}
        </section>;
      })}
      <section className="card">
        <h2>添加远端模型</h2>
        <form onSubmit={add} autoComplete="off">
          <fieldset disabled={busy}>
            <Field size="sm" label="类别"><select value={kind} onChange={event => {
              setKind(event.target.value as ModelKind); setProviderId(''); setModel(''); setApiKey(''); setBaseUrl('');
            }}>{categories.map(category => <option key={category.id} value={category.id}>{category.label}</option>)}</select></Field>
            <Field size="md" label="服务商"><select value={provider?.id ?? ''} onChange={event => {
              setProviderId(event.target.value); setModel(''); setApiKey(''); setBaseUrl('');
            }}>{providers.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</select></Field>
            {provider?.kind === 'text' && <>
              <Field size="full" label="基础地址"><Input type="url" value={provider.customBaseUrl ? baseUrl : provider.baseUrl ?? ''}
                readOnly={!provider.customBaseUrl} required={provider.customBaseUrl} maxLength={500} spellCheck={false}
                placeholder="https://api.example.com/v1" onChange={event => setBaseUrl(event.target.value)} /></Field>
              {provider.customBaseUrl && <p className="muted">填写服务商提供的 HTTPS 基础地址（例如以 /v1 结尾），系统会拼接 /chat/completions。请使用该服务商的 API Key。</p>}
            </>}
            <Field size="full" label="模型"><Input value={model || provider?.model || ''} readOnly={provider?.fixed} required maxLength={160}
              onChange={event => setModel(event.target.value)} /></Field>
            {provider?.id === 'gptImage' && <p className="muted">使用 OpenAI 官方 API Key。已有参考图会随任务发送给 OpenAI。</p>}
            {(provider?.id === 'seedream' || provider?.id === 'klingImage' || provider?.id === 'nanoBanana') && (
              <p className="muted">使用 fal.ai API Key（可与 fal 视频模型共用同一密钥）。已有参考图会上传至 fal 存储用于本次生成。</p>
            )}
            <Field size="md" label="名称（选填）"><Input value={name} maxLength={60} onChange={event => setName(event.target.value)} /></Field>
            <Field size="full" label="API Key"><Input.Password required autoComplete="new-password" spellCheck={false} value={apiKey} maxLength={512}
              onChange={event => setApiKey(event.target.value)} /></Field>
            <button className="btn primary" disabled={!provider || !apiKey.trim()}>保存模型</button>
          </fieldset>
        </form>
      </section>
    </>}
    <CostBudgetPanel />
  </div>;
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
          <h2 style={{ margin: 0 }}>用量统计与预算熔断</h2>
          <span className="muted small">记录每次远端文字/图片/视频/动作/音色调用的预估费用；超限时自动拦截新任务。</span>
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
            <strong>预算与熔断阈值设置</strong>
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
