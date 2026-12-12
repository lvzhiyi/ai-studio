import { useEffect, useState } from "react";
import { API_BASE, api } from "../api";
import { useAsync, useJobs } from "../hooks";
import { Field } from "../components/ui";
import { JobPanel } from "./Project";

/** 只出一张图，调提示词用（studio image），结果在 output/_quick/。 */
export function Quick() {
  const { submit, jobs } = useJobs();
  const latestResult = jobs.find(j => j.kind === 'image' && j.status === 'succeeded')?.id;
  const gallery = useAsync(api.quickImages, [latestResult]);
  const [prompt, setPrompt] = useState("");
  const [seed, setSeed] = useState("");
  const [reference, setReference] = useState<File>();
  const [preview, setPreview] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  useEffect(() => {
    if (!reference) { setPreview(""); return; }
    const url = URL.createObjectURL(reference);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [reference]);
  const [job, setJob] = useState<string | null>(null);
  async function generate() {
    setSubmitting(true);
    setError("");
    try {
      const image = reference && await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error('无法读取参考图，请重新选择'));
        reader.readAsDataURL(reference);
      });
      const result = await submit('image', null, { prompt, seed: seed ? +seed : undefined, reference: image });
      if (result) setJob(result.id);
    } catch (e) { setError((e as Error).message); }
    finally { setSubmitting(false); }
  }
  return (
    <div className="stack">
      <div className="page-head"><h1>试一张图</h1><span className="muted small">调提示词用：不质检、不进项目，图存在 output/_quick/。</span></div>
      <section className="card stack">
        <Field size="md" label="参考图（可选）" hint="支持 PNG、JPEG、WebP，最大 5 MB，最长边 4096 像素。">
          <input type="file" accept="image/png,image/jpeg,image/webp" disabled={submitting} onChange={e => {
            const file = e.target.files?.[0]; e.target.value = '';
            if (!file) return;
            if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 5 * 1024 * 1024 || !file.size) {
              setError('请选择不超过 5 MB 的 PNG、JPEG 或 WebP 图片'); return;
            }
            setError(''); setReference(file);
          }} />
        </Field>
        {reference && <div className="row wrap">{preview && <img src={preview} alt="参考图预览" style={{maxWidth: 180, maxHeight: 180}} />}<span>{reference.name}</span><button className="btn small" disabled={submitting} onClick={() => {setReference(undefined); setError('');}}>移除参考图</button></div>}
        <Field size="full" label="画面描述" hint={reference ? '描述哪些细节要保留、哪些要改，例如：保留人物面容，把背景换成窗边客厅。' : undefined}><textarea rows={4} placeholder="描述想生成的画面" value={prompt} onChange={(e) => setPrompt(e.target.value)} /></Field>
        {error && <p role="alert" className="error-inline">{error}</p>}
        <div className="form-row">
          <Field size="sm" label="seed" hint="空 = 随机"><input type="number" value={seed} onChange={(e) => setSeed(e.target.value)} /></Field>
          <button className="btn primary" disabled={!prompt.trim() || submitting} onClick={() => void generate()}>{submitting ? '正在提交…' : reference ? '按参考图生成' : '出图'}</button>
        </div>
      </section>
      {job ? <section className="card"><JobPanel id={job} height={200} /><QuickResult id={job} /></section> : null}
      <section className="card stack">
        <h2>已生成的图片</h2>
        {gallery.data && <p className="muted small">原图自动保存在：<code>{gallery.data.directory}</code>。点「保存原图」可再下载一份。</p>}
        {gallery.error && <div role="alert">{gallery.error} <button className="btn small" onClick={gallery.reload}>重试</button></div>}
        {gallery.data?.filenames.length === 0 && <p className="muted">还没有生成图片。</p>}
        <div className="portrait-grid">{gallery.data?.filenames.map(name => <div className="stack tight" key={name}>
          <a className="portrait-frame" href={`${API_BASE}/files/_quick/${name}`} target="_blank" rel="noreferrer"><img loading="lazy" src={`${API_BASE}/files/_quick/${name}`} alt={name} /></a>
          <span className="small">{name}</span><SaveOriginal name={name} />
        </div>)}</div>
      </section>
    </div>
  );
}

function SaveOriginal({ name }: { name: string }) {
  return <a className="btn small" download={name} href={`${API_BASE}/api/quick-images/${name}/download`}>保存原图</a>;
}

function QuickResult({ id }: { id: string }) {
  const { jobs } = useJobs();
  const j = jobs.find((x) => x.id === id);
  if (!j || j.status !== "succeeded") return null;
  return <QuickImage id={id} />;
}

function QuickImage({ id }: { id: string }) {
  // 日志里有一行形如「✅ /…/output/_quick/20261101-120000.png（用时 40s）」
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    api.job(id).then((d) => {
      const line = (d.lines ?? []).slice().reverse().find((l) => l.includes("_quick/"));
      const m = line?.match(/output\/_quick\/(\d{8}-\d{6}\.png)/);
      setName(m?.[1] ?? null);
    }).catch(() => setName(null));
  }, [id]);
  return name ? <div className="stack tight"><img className="quick-img" src={`${API_BASE}/files/_quick/${name}`} alt="出图结果" /><div><SaveOriginal name={name} /></div></div> : null;
}
