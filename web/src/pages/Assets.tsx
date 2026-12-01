import { useEffect, useState } from "react";
import { API_BASE, api, VOICES, type SceneAsset, type VoiceAsset } from "../api";
import { ErrorBox, Field, Loading, Tabs } from "../components/ui";
import { go, useAsync } from "../hooks";
import { Characters } from "./Characters";

const tabs: [string, string][] = [["characters", "角色"], ["scenes", "场景"], ["voices", "音色"]];

export function Assets({ tab }: { tab?: string }) {
  const active = tab === "scenes" || tab === "voices" ? tab : "characters";
  return <div className="stack">
    <div className="page-head"><div><h1>资产库</h1><p className="muted">角色、场景和音色可跨项目复用，在「编辑分镜」中为每个镜头选择。</p></div></div>
    <Tabs tabs={tabs} active={active} onChange={(key) => go("assets", key)} />
    {active === "characters" ? <Characters /> : <PresetList key={active} kind={active} />}
  </div>;
}

function PresetList({ kind }: { kind: "scenes" | "voices" }) {
  const { data, error, reload, setData } = useAsync<SceneAsset[] | VoiceAsset[]>(kind === "scenes" ? api.scenes : api.voices, [kind]);
  const [selected, select] = useState<string>();
  const item = data?.find((entry) => entry.id === selected);
  const label = kind === "scenes" ? "场景" : "音色";
  if (error) return <ErrorBox error={error} onRetry={reload} />;
  if (!data) return <Loading />;
  return <div className="split">
    <aside className="card stack side-list">
      <button className="btn" onClick={() => select(undefined)}>＋ 新建{label}</button>
      {data.map((entry) => <button key={entry.id} className={`list-row ${entry.id === selected ? "on" : ""}`}
        onClick={() => select(entry.id)}>{entry.name}</button>)}
    </aside>
    <PresetForm key={item?.id ?? "new"} label={label} item={item} onSaved={(saved) => {
      // A new record is known immediately; the refreshed list also includes updates made elsewhere.
      if ("description" in saved) setData([...data.filter((entry): entry is SceneAsset => "description" in entry && entry.id !== saved.id), saved]);
      else setData([...data.filter((entry): entry is VoiceAsset => "voice" in entry && entry.id !== saved.id), saved]);
      select(saved.id);
      reload();
    }} reload={reload} />
  </div>;
}

function PresetForm({ item, label, onSaved, reload }: {
  item?: SceneAsset | VoiceAsset; label: string; onSaved: (saved: SceneAsset | VoiceAsset) => void; reload: () => void;
}) {
  const voice = item && "voice" in item ? item : undefined;
  const scene = item && "description" in item ? item : undefined;
  const [name, setName] = useState(item?.name ?? "");
  const [description, setDescription] = useState(scene?.description ?? "");
  const [tone, setTone] = useState(voice?.voice ?? "");
  const [emotion, setEmotion] = useState(voice?.emotion ?? "");
  const [line, setLine] = useState("");
  const [busy, setBusy] = useState(false);
  const [job, setJob] = useState<string>();
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [sampleVersion, setSampleVersion] = useState(0);
  const dirty = name !== (item?.name ?? "") || description !== (scene?.description ?? "")
    || tone !== (voice?.voice ?? "") || emotion !== (voice?.emotion ?? "");
  const voiceId = voice?.id;
  const sceneId = scene?.id;

  useEffect(() => {
    if ((!voiceId && !sceneId) || !job) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const result = sceneId ? await api.sceneJob(sceneId, job) : await api.voiceJob(voiceId!, job);
        if (!active) return;
        setError("");
        if (result.status === "queued" || result.status === "running") {
          setStatus(result.status === "queued" ? "已排队" : "生成中…");
          timer = setTimeout(poll, 2000);
          return;
        }
        setStatus(sceneId
          ? (result.status === "succeeded" ? "场景图已生成" : "场景图未生成，请检查出图服务后重试。")
          : (result.status === "succeeded" ? "试听已生成" : "试听未生成，请检查配音模型后重试。"));
        if (result.status === "succeeded") setSampleVersion(Date.now());
        setJob(undefined);
        reload();
      } catch (cause) {
        if (!active) return;
        setError((cause as Error).message);
        timer = setTimeout(poll, 4000);
      }
    };
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [sceneId, voiceId, job, reload]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await action(); }
    catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }

  return <section className="card stack grow">
    <h2>{item?.name ?? `新建${label}`}</h2>
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      void run(async () => {
        const saved = label === "场景" ? await api.saveScene({ name, description }, item?.id)
          : await api.saveVoice({ name, voice: tone, emotion }, item?.id);
        setName(saved.name);
        if ("description" in saved) setDescription(saved.description);
        else { setTone(saved.voice); setEmotion(saved.emotion); }
        onSaved(saved);
      });
    }}>
      <Field label={`${label}名称`}><input required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} /></Field>
      {label === "场景" ? <Field label="场景描述" hint="描述地点、布景与光线。用于生成场景图，也会添加到镜头的出图描述。">
        <textarea required maxLength={2000} rows={4} value={description} onChange={(e) => setDescription(e.target.value)} />
      </Field> : <div className="row wrap">
        <Field label="基础音色"><select required value={tone} onChange={(e) => setTone(e.target.value)}>
          <option value="">请选择</option>
          {tone && !VOICES.includes(tone) && <option>{tone}</option>}
          {VOICES.map((option) => <option key={option}>{option}</option>)}
        </select></Field>
        <Field label="语气"><input maxLength={300} value={emotion} onChange={(e) => setEmotion(e.target.value)} placeholder="例如：平静、放慢语速" /></Field>
      </div>}
      <div><button className="btn primary" disabled={!dirty || busy || !!job}>保存{label}</button></div>
    </form>
    {label === "场景" && <div className="stack tight">
      <h3>场景图</h3>
      <p className="muted small">{scene ? "按描述生成或直接上传，任选一种。" : "先保存场景，再选择生成或上传。"}</p>
      {scene?.image && <a href={API_BASE + scene.image} target="_blank" rel="noreferrer">
        <img src={API_BASE + scene.image} alt={`${scene.name} · 场景图`} style={{ maxWidth: "100%", maxHeight: 320 }} />
      </a>}
      <div><button className="btn" disabled={!scene || dirty || busy || !!job} onClick={() => void run(async () => {
        if (!scene) return;
        const result = await api.generateSceneImage(scene.id);
        setJob(result.id);
        setStatus("已提交");
      })}>{scene?.image ? "按描述重新生成" : "按描述生成场景图"}</button></div>
      <Field label={scene?.image ? "上传图片替换" : "直接上传场景图"} hint="选图后直接保存。支持 PNG、JPEG、WebP，最大 5 MB。">
        <input type="file" accept="image/png,image/jpeg,image/webp" disabled={!scene || busy || !!job} onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (scene && file) void run(async () => {
            onSaved(await api.uploadScene(scene.id, file));
            setStatus("场景图已上传");
          });
        }} />
      </Field>
    </div>}
    {label === "音色" && <div className="stack tight">
      <h3>旁白试听</h3>
      <Field label="试听文本"><textarea maxLength={500} rows={2} value={line} onChange={(e) => setLine(e.target.value)} /></Field>
      <div><button className="btn" disabled={!voice || dirty || busy || !!job || !line.trim()} onClick={() => void run(async () => {
        if (!voice) return;
        const result = await api.generateVoiceSample(voice.id, line);
        setJob(result.id);
        setStatus("已提交");
      })}>生成试听</button></div>
      {voice?.sample && <div className="stack tight"><span className="muted small">上一次生成的试听</span>
        <audio controls src={`${API_BASE}${voice.sample}&refresh=${sampleVersion}`} /></div>}
    </div>}
    {status && <div role="status">{status}</div>}
    {error && <ErrorBox error={error} />}
  </section>;
}
