import { Input, Modal } from "antd";
import { useConfirmAction } from "../components/WorkspaceTheme";
import { useEffect, useState, type ReactNode } from "react";
import { api, VOICE_OPTIONS, VOICES, type CharacterProfile, type Shot, type Storyboard } from "../api";
import { href, useAsync, useToast } from "../hooks";
import { ErrorBox, Field, Loading } from "../components/ui";

/** 分镜表编辑：表单和原始 JSON 两种方式。保存时后端用和命令行同一套规则校验。 */
export function StoryboardEditor({ file, onSaved, reviewAction }: {
  file: string; onSaved: () => void; reviewAction?: ReactNode;
}) {
  const confirmAction = useConfirmAction();
  const [sb, setSb] = useState<Storyboard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [raw, setRaw] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const toast = useToast();
  const [newId, setNewId] = useState<string | null>(null);
  const library = useAsync(api.characters, [file]);
  const scenes = useAsync(api.scenes, [file]);
  const voices = useAsync(api.voices, [file]);

  useEffect(() => {
    api.storyboard(file).then((r) => { setSb(r.data); setDirty(false); }, (e) => setError(e.message));
  }, [file]);
  // 有未保存的修改时，关闭页面要确认
  useEffect(() => {
    if (!dirty) return;
    const fn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", fn);
    return () => window.removeEventListener("beforeunload", fn);
  }, [dirty]);

  if (error) return <ErrorBox error={error} />;
  if (!sb) return <Loading />;

  const update = (next: Storyboard) => { setSb(next); setDirty(true); };
  const setShot = (i: number, patch: Partial<Shot>) => update({ ...sb, shots: sb.shots.map((s, k) => (k === i ? clean({ ...s, ...patch }) : s)) });
  const move = (i: number, d: number) => {
    const shots = sb.shots.slice();
    const [x] = shots.splice(i, 1);
    shots.splice(i + d, 0, x);
    update({ ...sb, shots });
  };
  const nextId = () => Math.max(0, ...sb.shots.map((s) => (typeof s.id === "number" ? s.id : 0))) + 1;
  const chars = sb.characters || {};

  const bind = (index: number, role: CharacterProfile, kind: "cast" | "speaker", checked = true) => {
    const cid = `role_${role.id}`;
    const shots = sb.shots.map((shot, i) => {
      if (index !== i) return shot;
      if (kind === "speaker") return { ...shot, speaker: cid, voice_id: undefined, voice: undefined, emotion: undefined };
      const marker = `{${cid}}`;
      const image = shot.image.replaceAll(marker, '').trim();
      const cast = (shot.characters ?? []).filter((key) => key !== cid);
      return { ...shot, image: checked ? `${image} ${marker}`.trim() : image,
        characters: checked ? [...cast, cid] : cast };
    });
    update({ ...sb, characters: { ...chars, [cid]: { name: role.name, look: role.look, library_id: role.id } }, shots });
  };

  const save = async () => {
    let data = sb;
    if (raw !== null) {
      try { data = JSON.parse(raw); } catch (e) { toast(`JSON 格式不对：${(e as Error).message}`, "fail"); return; }
    }
    setSaving(true);
    try {
      const r = await api.saveStoryboard(file, data);
      setSb(r.data);
      if (raw !== null) setRaw(JSON.stringify(r.data, null, 2));
      setDirty(false);
      toast("分镜已保存，修改会在下次生成时生效", "ok");
      onSaved();
    } catch (e) {
      toast(`没保存：${(e as Error).message}`, "fail");
    } finally { setSaving(false); }
  };

  return (
    <div className="stack">
      <div className="sticky-bar">
        <button className="btn primary" disabled={!dirty || saving} onClick={save}>{saving ? "保存中…" : dirty ? "保存修改" : "已保存"}</button>
        {(Object.values(chars).some((character) => character.library_id) || sb.shots.some((shot) => shot.scene_id || shot.voice_id)) &&
          <button className="btn ghost" disabled={dirty || saving} onClick={save}>同步资产资料</button>}
        <button className="btn ghost" onClick={() => setRaw(raw === null ? JSON.stringify(sb, null, 2) : null)}>
          {raw === null ? "改原始 JSON" : "回到表单"}
        </button>
        <span className="muted small">画面描述里用 {"{角色id}"} 引用角色，会自动替换成角色的外貌描述，保证每个镜头长得一样。</span>
        {reviewAction && <fieldset className="review-action" disabled={dirty || saving}>{reviewAction}</fieldset>}
      </div>

      {raw !== null ? (
        <textarea className="json-editor" value={raw} spellCheck={false} onChange={(e) => { setRaw(e.target.value); setDirty(true); }} />
      ) : (
        <>
          {scenes.error && <ErrorBox error={`场景库：${scenes.error}`} onRetry={scenes.reload} />}
          {voices.error && <ErrorBox error={`音色库：${voices.error}`} onRetry={voices.reload} />}
          <section className="card">
            <div className="form-row">
              <Field size="md" label="标题" hint={reviewAction ? "改标题不影响本次运行的素材目录" : "旧项目的输出目录按标题命名；Agent 运行按文件名保存"}>
                <input value={sb.title} onChange={(e) => update({ ...sb, title: e.target.value })} />
              </Field>
              <Field size="md" label="默认音色">
                <select value={sb.defaults?.voice ?? ""} onChange={(e) => update({ ...sb, defaults: { ...sb.defaults, voice: e.target.value } })}>
                  <option value="">（配置里的默认）</option>
                  {sb.defaults?.voice && !VOICES.includes(sb.defaults.voice) && <option value={sb.defaults.voice}>{sb.defaults.voice}</option>}
                  {VOICE_OPTIONS.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
                </select>
              </Field>
            </div>
          </section>

          <section className="card">
            <div className="card-head">
              <h2>角色</h2>
              <button className="btn small" onClick={() => setNewId('')}>+ 角色</button>
              <Modal title="新增角色" open={newId !== null} centered onCancel={() => setNewId(null)} okText="添加" cancelText="取消"
                okButtonProps={{ disabled: !newId || !/^[A-Za-z_][\w-]*$/.test(newId) || Object.prototype.hasOwnProperty.call(chars, newId) }}
                onOk={() => { if (newId) { update({ ...sb, characters: { ...chars, [newId]: { name: newId, look: '' } } }); setNewId(null); } }}>
                <Field size="md" label="角色 ID"><Input value={newId ?? ''} onChange={e => setNewId(e.target.value)} placeholder="例如 linxia" /></Field>
                <p className="muted">以字母或下划线开头，可用数字和连字符。在镜头描述中用 {'{id}'} 引用。</p>
                {newId && Object.prototype.hasOwnProperty.call(chars, newId) && <p role="alert">这个 ID 已被使用</p>}
              </Modal>
            </div>
            {Object.keys(chars).length ? Object.entries(chars).map(([cid, c]) => c.library_id ? (
              <div key={cid} className="row wrap small"><b>{c.name}</b><span className="muted">来自<a href={href('assets', 'characters')}>资产库 · 角色</a></span></div>
            ) : (
              <div key={cid} className="char-row">
                <div className="char-id"><code>{`{${cid}}`}</code></div>
                <Field size="full" label="名字"><input value={c.name ?? ""} onChange={(e) => update({ ...sb, characters: { ...chars, [cid]: { ...c, name: e.target.value } } })} /></Field>
                <Field size="full" label="外貌（英文）" hint="年龄、脸型、发型、服装">
                  <textarea rows={2} value={c.look} onChange={(e) => update({ ...sb, characters: { ...chars, [cid]: { ...c, look: e.target.value } } })} />
                </Field>
                <button className="btn small ghost danger" title="删除角色" onClick={async () => {
                  if (!await confirmAction(`删除角色 ${cid}？镜头里用到 {${cid}} 的地方要一起改掉，否则保存不了。`)) return;
                  const next = { ...chars };
                  delete next[cid];
                  update({ ...sb, characters: next });
                }}>删除</button>
              </div>
            )) : <div className="muted small">没有角色。有固定人物的剧最好加上：定妆照、人脸质检、参考图生成都靠它。</div>}
          </section>

          {sb.shots.map((s, i) => (
            <section key={i} className="card shot-edit">
              <div className="card-head">
                <h2>镜头 {String(s.id).padStart(2, "0")}</h2>
                <div className="row">
                  <button className="btn small ghost" disabled={i === 0} onClick={() => move(i, -1)} title="上移">↑</button>
                  <button className="btn small ghost" disabled={i === sb.shots.length - 1} onClick={() => move(i, 1)} title="下移">↓</button>
                  <button className="btn small ghost danger" onClick={async () => await confirmAction(`删除镜头 ${s.id}？`) && update({ ...sb, shots: sb.shots.filter((_, k) => k !== i) })}>删除</button>
                </div>
              </div>
              <Field size="full" label="画面描述（英文，给出图模型）">
                <textarea rows={3} value={s.image} onChange={(e) => setShot(i, { image: e.target.value })} />
              </Field>
              <div className="form-row">
                <Field size="md" label="场景" hint="场景描述会随镜头画面描述一起送给出图模型">
                  <select value={s.scene_id ?? ""} disabled={!scenes.data} onChange={(e) => setShot(i, { scene_id: e.target.value || undefined })}>
                    <option value="">不使用场景资产</option>
                    {s.scene_id && !scenes.data?.some((scene) => scene.id === s.scene_id) && <option value={s.scene_id}>当前绑定的场景</option>}
                    {scenes.data?.map((scene) => <option key={scene.id} value={scene.id}>{scene.name}</option>)}
                  </select>
                </Field>
                <a className="btn small ghost" href={href('assets', 'scenes')}>管理场景</a>
              </div>
              {Object.keys(chars).length ? (
                <div className="row wrap small">
                  插入项目角色：{Object.keys(chars).filter((cid) => !chars[cid].library_id).map((cid) => (
                    <button key={cid} className="btn small ghost" onClick={() => setShot(i, { image: `${s.image} {${cid}}` })}>{`{${cid}}`}</button>
                  ))}
                </div>
              ) : null}
              <div className="stack tight">
                <div className="row wrap small"><b>出镜角色</b><a href={href('assets', 'characters')}>管理角色</a></div>
                {library.error ? <ErrorBox error={library.error} onRetry={library.reload} /> : !library.data ? <Loading /> :
                  <div className="row wrap">{library.data.map((role) => {
                    const key = `role_${role.id}`;
                    return <label key={role.id} className="check-opt"><input type="checkbox" checked={s.image.includes(`{${key}}`) || !!s.characters?.includes(key)}
                      onChange={(e) => bind(i, role, 'cast', e.target.checked)} /> {role.name}</label>;
                  })}{!library.data.length && <span className="muted small">角色库还没有角色。</span>}</div>}
              </div>
              <Field size="full" label="动作描述（英文，给图生视频）" hint="写画面里能看到的变化：动作、表情、镜头运动">
                <textarea rows={2} value={s.motion ?? ""} onChange={(e) => setShot(i, { motion: e.target.value })}
                  placeholder="{linxia} slowly turns her head and glances back, camera pushes in slightly" />
              </Field>
              <div className="form-row">
                <Field size="lg" label="台词 / 旁白"><input value={s.line ?? ""} onChange={(e) => setShot(i, { line: e.target.value })} /></Field>
                <Field size="sm" label="配音角色"><select value={s.speaker ?? ""} disabled={!library.data} onChange={(e) => {
                  const role = library.data?.find((item) => `role_${item.id}` === e.target.value);
                  if (role) bind(i, role, 'speaker');
                  else setShot(i, { speaker: undefined, voice: undefined, emotion: undefined });
                }}><option value="">不使用角色音色</option>
                  {s.speaker && !library.data?.some((role) => `role_${role.id}` === s.speaker) && <option value={s.speaker}>当前绑定的角色</option>}
                  {library.data?.map((role) => <option key={role.id} value={`role_${role.id}`}>{role.name}</option>)}
                </select></Field>
                <Field size="md" label="资产库音色" hint="选择后使用预设的音色和语气">
                  <select value={s.voice_id ?? ""} disabled={!voices.data} onChange={(e) => setShot(i, {
                    voice_id: e.target.value || undefined, speaker: undefined, voice: undefined, emotion: undefined,
                  })}>
                    <option value="">不使用音色预设</option>
                    {s.voice_id && !voices.data?.some((voice) => voice.id === s.voice_id) && <option value={s.voice_id}>当前绑定的音色</option>}
                    {voices.data?.map((voice) => <option key={voice.id} value={voice.id}>{voice.name}{voice.mode === 'clone' ? '（克隆）' : ''}</option>)}
                  </select>
                </Field>
                <a className="btn small ghost" href={href('assets', 'voices')}>管理音色</a>
                <Field size="sm" label="音色">
                  <select value={s.voice ?? ""} disabled={!!s.speaker || !!s.voice_id} onChange={(e) => setShot(i, { voice: e.target.value || undefined })}>
                    <option value="">（默认）</option>
                    {s.voice && !VOICES.includes(s.voice) && <option value={s.voice}>{s.voice}</option>}
                    {VOICE_OPTIONS.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
                  </select>
                </Field>
                <Field size="md" label="语气"><input value={s.emotion ?? ""} disabled={!!s.speaker || !!s.voice_id} onChange={(e) => setShot(i, { emotion: e.target.value })} placeholder="紧张，压低声音" /></Field>
                <Field size="xs" label="时长（秒）" hint="空 = 按配音"><input type="number" step="0.1" min="0.5" value={s.duration ?? ""} onChange={(e) => setShot(i, { duration: e.target.value ? +e.target.value : undefined })} /></Field>
                <Field size="sm" label="seed" hint="空 = 随机"><input type="number" value={s.seed ?? ""} onChange={(e) => setShot(i, { seed: e.target.value ? +e.target.value : undefined })} /></Field>
              </div>
            </section>
          ))}
          <button className="btn" onClick={() => update({ ...sb, shots: [...sb.shots, { id: nextId(), image: "Cinematic vertical film still of ...", motion: "", line: "" }] })}>+ 加一个镜头</button>
        </>
      )}
    </div>
  );
}

/** 去掉空字段，保存出来的 JSON 和手写的一样干净。 */
function clean(s: Shot): Shot {
  const out = { ...s } as Record<string, unknown>;
  for (const k of ["voice", "emotion", "duration", "seed"]) if (out[k] === "" || out[k] === undefined) delete out[k];
  return out as unknown as Shot;
}
