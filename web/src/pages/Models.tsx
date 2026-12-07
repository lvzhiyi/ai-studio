import { Alert, Input } from "antd";
import { useConfirmAction } from "../components/WorkspaceTheme";
import { useEffect, useState, type FormEvent } from 'react';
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
      {categories.map(category => {
        const profiles = view.profiles.filter(profile => profile.kind === category.id);
        return <section className="card" key={category.id}>
          <h2>{category.label}</h2>
          <label>当前模型 <select disabled={busy} value={view.active[category.id] ?? 'local'}
            onChange={event => void update(() => modelApi.select(category.id, event.target.value), '已切换模型。')}>
            <option value="local">本地 · {category.local}</option>
            {profiles.map(profile => <option key={profile.id} value={profile.id}>{profile.name} · {profile.model}</option>)}
          </select></label>
          {profiles.map(profile => <p key={profile.id}>
            {profile.name} <span className="muted">{profile.model}{profile.baseUrl && ` · ${profile.baseUrl}`}</span>{' '}
            <button type="button" className="btn small" disabled={busy}
              onClick={async () => { if (await confirmAction(`删除模型配置「${profile.name}」？`)) await update(() => modelApi.remove(profile.id), '已移除模型。'); }}>移除</button>
          </p>)}
        </section>;
      })}
      <section className="card">
        <h2>添加远端模型</h2>
        <form onSubmit={add} autoComplete="off">
          <fieldset disabled={busy}>
            <p><label>类别 <select value={kind} onChange={event => {
              setKind(event.target.value as ModelKind); setProviderId(''); setModel(''); setApiKey(''); setBaseUrl('');
            }}>{categories.map(category => <option key={category.id} value={category.id}>{category.label}</option>)}</select></label></p>
            <p><label>服务商 <select value={provider?.id ?? ''} onChange={event => {
              setProviderId(event.target.value); setModel(''); setApiKey(''); setBaseUrl('');
            }}>{providers.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label></p>
            {provider?.kind === 'text' && <>
              <p><label>基础地址 <Input type="url" value={provider.customBaseUrl ? baseUrl : provider.baseUrl ?? ''}
                readOnly={!provider.customBaseUrl} required={provider.customBaseUrl} maxLength={500} spellCheck={false}
                placeholder="https://api.example.com/v1" onChange={event => setBaseUrl(event.target.value)} /></label></p>
              {provider.customBaseUrl && <p className="muted">填写服务商提供的 HTTPS 基础地址（例如以 /v1 结尾），系统会拼接 /chat/completions。请使用该服务商的 API Key。</p>}
            </>}
            <p><label>模型 <Input value={model || provider?.model || ''} readOnly={provider?.fixed} required maxLength={160}
              onChange={event => setModel(event.target.value)} /></label></p>
            {provider?.id === 'gptImage' && <p className="muted">使用 OpenAI 官方 API Key。已有参考图会随任务发送给 OpenAI。</p>}
            {(provider?.id === 'seedream' || provider?.id === 'klingImage' || provider?.id === 'nanoBanana') && (
              <p className="muted">使用 fal.ai API Key（可与 fal 视频模型共用同一密钥）。已有参考图会上传至 fal 存储用于本次生成。</p>
            )}
            <p><label>名称（选填） <Input value={name} maxLength={60} onChange={event => setName(event.target.value)} /></label></p>
            <p><label>API Key <Input.Password required autoComplete="new-password" spellCheck={false} value={apiKey} maxLength={512}
              onChange={event => setApiKey(event.target.value)} /></label></p>
            <button className="btn primary" disabled={!provider || !apiKey.trim()}>保存模型</button>
          </fieldset>
        </form>
      </section>
    </>}
  </div>;
}
