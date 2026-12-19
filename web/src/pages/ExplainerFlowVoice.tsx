import { useState } from 'react';
import { api, API_BASE } from '../api';
import { Field } from '../components/ui';
import { explainerApi } from '../explainer-api';
import { cloneVoiceIssue, resolveFlowVoice } from '../explainer-flow-voice';
import { href, useAsync, useToast } from '../hooks';
import { modelApi } from '../model-api';
import { MANAGED } from '../session';

export function useFlowVoice(active: boolean) {
  const toast = useToast();
  const [selectedId, select] = useState<string>();
  const [saving, setSaving] = useState(false);
  const defaults = useAsync(
    () => active && !MANAGED ? explainerApi.getFlowVoiceDefault() : Promise.resolve(null),
    [active],
  );
  const model = useAsync(async () => {
    if (!active) return null;
    const view = await modelApi.get();
    return view.profiles.find(p => p.id === view.active.voice && p.kind === 'voice') ?? null;
  }, [active]);
  const needClones = active && (!MANAGED || (!model.loading && !model.data));
  const assets = useAsync(async () => needClones
    ? (await api.voices()).filter(v => v.mode === 'clone') : [], [needClones]);
  const clones = assets.data ?? [];
  const defaultId = defaults.data?.voiceId;
  const voice = resolveFlowVoice({
    clones, defaultId, selectedId: MANAGED && model.data ? undefined : selectedId,
    hasCloud: Boolean(model.data && !model.error),
  });
  const loading = saving || assets.loading || defaults.loading || (!voice.voiceId && model.loading);
  const error = defaults.error || assets.error || (!voice.voiceId ? model.error : null);
  const blockingReason = !active || MANAGED ? '' : loading ? '正在同步本机音色…'
    : defaults.error || (voice.voiceId && assets.error) || voice.issue || '';

  async function save(voiceId: string | null) {
    if (MANAGED || loading || !active) return;
    setSaving(true);
    try {
      const result = await explainerApi.setFlowVoiceDefault(voiceId);
      defaults.setData(result);
      if (defaults.error) defaults.reload();
      if (!voiceId && voice.isDefault) select(undefined);
      toast(voiceId ? '已设为本机 Flow 默认音色，仅用于新建项目' : '已取消本机 Flow 默认音色，已有项目不受影响', 'ok');
    } catch (error) {
      toast((error as Error).message || '保存默认音色失败', 'fail');
    } finally {
      setSaving(false);
    }
  }

  return {
    ...voice, clones, defaultId, loading, error, blockingReason,
    cloudName: model.data?.name, defaultError: defaults.error,
    select, save, reload() { model.reload(); assets.reload(); defaults.reload(); },
  };
}

export function FlowVoiceSettings({ voice, disabled }: {
  voice: ReturnType<typeof useFlowVoice>;
  disabled: boolean;
}) {
  const { asset, isDefault, defaultId, voiceId, clones, loading, issue, error } = voice;
  const busy = disabled || loading;
  const canClear = Boolean(defaultId || voice.defaultError);
  const defaultName = clones.find(v => v.id === defaultId)?.name;
  return (
    <div className="stack tight explainer-flow-voice">
      <div className="form-row">
        <Field size="md" label="讲解音色">
          <select value={voiceId} disabled={busy} onChange={e => voice.select(e.target.value || undefined)}>
            {!defaultId && <option value="">{loading ? '正在读取音色…'
              : voice.cloudName && !voice.defaultError ? `${voice.cloudName} · 火山配音` : '选择本地克隆音色'}</option>}
            {voiceId && !asset && <option value={voiceId} disabled>{loading ? '正在读取音色…' : '已选音色不可用'}</option>}
            {clones.map(v => {
              const missing = cloneVoiceIssue(v);
              return <option key={v.id} value={v.id} disabled={Boolean(missing)}>
                {v.name}{v.id === defaultId ? ' · 本机默认' : ''}{missing && ` · ${missing}`}
              </option>;
            })}
          </select>
        </Field>
        {asset?.ref_audio && <Field size="md" label="试听参考音频">
          <audio key={asset.id} controls preload="none" src={API_BASE + asset.ref_audio}
            aria-label={`试听「${asset.name}」参考音频`} />
        </Field>}
        <div className="row wrap">
          {isDefault && !issue && !error ? <span className="badge ok">本机 Flow 默认音色</span> :
            <button type="button" className="btn small" disabled={busy || !asset || Boolean(issue)}
              onClick={() => void voice.save(voiceId)}>设为本机默认</button>}
          {canClear && <button type="button" className="btn small" disabled={busy}
            onClick={() => void voice.save(null)}>取消默认</button>}
          <a className="small" href={href('assets', 'voices')} target="_blank" rel="noopener noreferrer">管理音色 ↗</a>
          <button type="button" className="btn small ghost" disabled={busy} onClick={voice.reload}>刷新</button>
        </div>
      </div>
      {!loading && (error || issue ? <div className="small explainer-flow-warn-text" role="alert">
        {error || issue}。请检查音色资产后刷新，或重新设置默认音色。
      </div> : <div className="muted small" role="status">
        {isDefault ? '出镜保留 Flow 原声，演示使用本地克隆配音。更改默认音色只影响新建的 Flow 项目。'
          : asset ? `本期全片使用「${asset.name}」本地克隆配音。${defaultName ? `下期仍默认使用「${defaultName}」。` : '设为默认后，出镜将保留 Flow 原声。'}`
          : voice.cloud ? '当前使用火山配音，将上传台词并消耗配音额度。选择本地克隆音色可改用本机配音。'
          : clones.some(v => !cloneVoiceIssue(v)) ? '选好克隆音色并设为默认，后续新建的 Flow 项目会自动选用。'
          : '暂无可用的克隆音色。可先审稿，或在资产库补充参考音频和对应文本后刷新。'}
      </div>)}
    </div>
  );
}
