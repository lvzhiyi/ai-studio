import { useState, type FormEvent } from 'react';
import { SUBJECT_LABELS, SUBJECT_TYPES, VOICES, type SubjectType } from '../api';
import { Field } from '../components/ui';
import { go, useToast } from '../hooks';
import {
  channelApi,
  PLATFORM_LABELS,
  TARGET_PLATFORMS,
  type ChannelLanguage,
  type ChannelProposal,
  type TargetPlatform,
} from '../vlog-api';

const PRESET_TRENDS = [
  {
    label: '治愈系橘猫日常',
    trend: '微信视频号/小红书/抖音/TikTok 近期「猫咪视角吐槽两脚兽」「胖橘监工日记」完播率极高，前 2 秒大头特写配死鱼眼内心 OS 极易起号。',
    platforms: ['channels_video', 'douyin', 'xiaohongshu'] as TargetPlatform[],
    language: 'zh' as ChannelLanguage,
    subject: 'animal' as const,
  },
  {
    label: '海外萌宠 POV (EN)',
    trend: 'TikTok / YouTube Shorts / Reels: cozy pet POV morning routines, sunbeams, breakfast inspection, soothing ASMR sound + short captions.',
    platforms: ['tiktok', 'youtube_shorts', 'instagram'] as TargetPlatform[],
    language: 'en' as ChannelLanguage,
    subject: 'animal' as const,
  },
  {
    label: '桌面拟人小物',
    trend: '工位搭子拟人化观察日记：咖啡杯/台灯/键盘用第一人称陪伴打工人，画面稳定无需人脸，适合多号批量日更。',
    platforms: ['channels_video', 'douyin', 'bilibili'] as TargetPlatform[],
    language: 'zh' as ChannelLanguage,
    subject: 'object' as const,
  },
];

export function ChannelIncubator({idea}:{idea?:string}) {
  const toast = useToast();
  const [trendInput, setTrendInput] = useState(idea || '');
  const [platforms, setPlatforms] = useState<TargetPlatform[]>(['douyin', 'tiktok', 'instagram']);
  const [language, setLanguage] = useState<ChannelLanguage>('zh');
  const [preferredSubject, setPreferredSubject] = useState<SubjectType | 'any'>('any');
  const [analyzing, setAnalyzing] = useState(false);
  const [source, setSource] = useState<'model' | 'demo'>();
  const [proposals, setProposals] = useState<ChannelProposal[]>([]);
  const [selectedIndex, setSelectedIndex] = useState<number>(0);
  const [draft, setDraft] = useState<ChannelProposal>();
  const [generatePortrait, setGeneratePortrait] = useState(true);
  const [generateSceneImage, setGenerateSceneImage] = useState(false);
  const [generateFirstEpisode, setGenerateFirstEpisode] = useState(true);
  const [bootstrapping, setBootstrapping] = useState(false);

  function togglePlatform(platform: TargetPlatform) {
    setPlatforms((current) => {
      if (current.includes(platform)) {
        return current.length > 1 ? current.filter((item) => item !== platform) : current;
      }
      return [...current, platform];
    });
  }

  async function analyze(event: FormEvent) {
    event.preventDefault();
    if (analyzing) return;
    setAnalyzing(true);
    try {
      const result = await channelApi.analyzeTrends({
        trendInput,
        platforms,
        language,
        preferredSubject,
      });
      setSource(result.source);
      setProposals(result.proposals);
      setSelectedIndex(0);
      setDraft(result.proposals[0]);
      toast(result.source === 'demo' ? '已生成演示起号提案（未配置文本模型）' : '热门方向分析完成，已生成 3 个起号提案', 'ok');
    } catch (error) {
      toast((error as Error).message, 'fail');
    } finally {
      setAnalyzing(false);
    }
  }

  function pickProposal(index: number) {
    setSelectedIndex(index);
    setDraft(proposals[index]);
  }

  async function bootstrap(event: FormEvent) {
    event.preventDefault();
    if (!draft || bootstrapping) return;
    setBootstrapping(true);
    try {
      const res = await channelApi.bootstrap({
        proposal: draft,
        generatePortrait,
        generateSceneImage,
        generateFirstEpisode,
      });
      if (res.warnings.length) {
        toast(`已起号，但有提示：${res.warnings.join('；')}`, 'fail');
      } else {
        toast('视频号已孵化就绪：角色、定妆照任务与首期草稿已创建', 'ok');
      }
      go('vlog', res.project.id);
    } catch (error) {
      toast((error as Error).message, 'fail');
    } finally {
      setBootstrapping(false);
    }
  }

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>热点分析 · 一键起号</h1>
          <p className="muted">分析近期热门赛道并生成差异化视频号提案，确认后一次性创建主体角色（人 / 动物 / IP）、定妆照任务、常驻场景与首期 Vlog。</p>
        </div>
      </div>

      <form className="card stack" onSubmit={analyze}>
        <div className="form-row">
          <div className="field channel-platforms" role="group" aria-labelledby="channel-platforms-title">
            <span className="field-label" id="channel-platforms-title">目标分发平台</span>
            <div className="row wrap">
              {TARGET_PLATFORMS.map((p) => (
                <label key={p} className="check-opt">
                  <input type="checkbox" checked={platforms.includes(p)} onChange={() => togglePlatform(p)} />
                  <span>{PLATFORM_LABELS[p]}</span>
                </label>
              ))}
            </div>
          </div>
          <Field size="md" label="内容语言">
            <select value={language} onChange={(e) => setLanguage(e.target.value as ChannelLanguage)}>
              <option value="zh">中文（抖音 / 国内矩阵）</option>
              <option value="en">English（TikTok / Instagram）</option>
            </select>
          </Field>
          <Field size="md" label="主体偏好">
            <select value={preferredSubject} onChange={(e) => setPreferredSubject(e.target.value as SubjectType | 'any')}>
              <option value="any">不限（自动包含非人主体对比）</option>
              {SUBJECT_TYPES.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
            </select>
          </Field>
        </div>

        <Field size="full" label="近期热点 / 赛道关键词 / 爆款观察（选填）" hint="可粘贴热榜关键词、爆款标题规律或对标账号特点；留空也可按所选平台直接出提案">
          <textarea
            rows={3}
            maxLength={1000}
            value={trendInput}
            onChange={(e) => setTrendInput(e.target.value)}
            placeholder="例如：最近抖音和 TikTok 上的宠物低视角第一人称吐槽很火，或者打工人桌面小物解压日常..."
          />
        </Field>

        <div className="row wrap">
          <span className="muted small">快捷示例：</span>
          {PRESET_TRENDS.map((preset) => (
            <button
              key={preset.label}
              type="button"
              className="btn small"
              onClick={() => {
                setTrendInput(preset.trend);
                setPlatforms(preset.platforms);
                setLanguage(preset.language);
                setPreferredSubject(preset.subject);
              }}
            >
              {preset.label}
            </button>
          ))}
        </div>

        <div>
          <button className="btn primary" disabled={analyzing || !platforms.length}>
            {analyzing ? '分析热点并生成提案中…' : '分析热门方向并生成 3 个起号提案'}
          </button>
        </div>
      </form>

      {proposals.length > 0 && (
        <section className="stack">
          <div className="row wrap" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <h2>候选起号提案（点击选择后微调）</h2>
            {source === 'demo' && <span className="muted small">当前为内置演示提案（配置文字模型后将结合你的热点实时生成）</span>}
          </div>
          <div className="project-grid">
            {proposals.map((item, idx) => {
              const active = idx === selectedIndex;
              return (
                <button
                  key={`${item.channelTitle}-${idx}`}
                  type="button"
                  className={`card stack ${active ? 'on' : ''}`}
                  style={{ textAlign: 'left', cursor: 'pointer', borderColor: active ? 'var(--accent, #2563eb)' : undefined, borderWidth: active ? 2 : 1 }}
                  onClick={() => pickProposal(idx)}
                >
                  <div className="row wrap" style={{ justifyContent: 'space-between', width: '100%' }}>
                    <strong>{item.channelTitle}</strong>
                    <span className="step">{SUBJECT_LABELS[item.subjectType]}</span>
                  </div>
                  <div className="muted small">{item.niche} · 每 {item.cadenceDays} 天更新</div>
                  <p className="small" style={{ margin: 0 }}>{item.trendSummary}</p>
                  <div className="muted small">主角：{item.character.name} · 首期：《{item.firstEpisode.title}》</div>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {draft && (
        <form className="card stack" onSubmit={bootstrap}>
          <h2>确认频道与首期设定 · {draft.channelTitle}</h2>
          <div className="form-row">
            <Field size="md" label="视频号名称">
              <input required maxLength={80} value={draft.channelTitle} onChange={(e) => setDraft({ ...draft, channelTitle: e.target.value })} />
            </Field>
            <Field size="md" label="赛道定位">
              <input required maxLength={120} value={draft.niche} onChange={(e) => setDraft({ ...draft, niche: e.target.value })} />
            </Field>
            <Field size="xs" label="建议更新周期（天）">
              <input
                type="number"
                min={1}
                max={30}
                required
                value={draft.cadenceDays}
                onChange={(e) => setDraft({ ...draft, cadenceDays: Math.max(1, Math.min(30, Number(e.target.value) || 1)) })}
              />
            </Field>
          </div>

          <div className="form-row">
            <Field size="md" label="主角名称">
              <input
                required
                maxLength={80}
                value={draft.character.name}
                onChange={(e) => setDraft({ ...draft, character: { ...draft.character, name: e.target.value } })}
              />
            </Field>
            <Field size="sm" label="主体类型">
              <select
                value={draft.subjectType}
                onChange={(e) => setDraft({ ...draft, subjectType: e.target.value as SubjectType })}
              >
                {SUBJECT_TYPES.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
              </select>
            </Field>
            <Field size="md" label="音色">
              <select
                value={draft.character.voice}
                onChange={(e) => setDraft({ ...draft, character: { ...draft.character, voice: e.target.value } })}
              >
                <option value="">跟随默认音色</option>
                {VOICES.map((voice) => <option key={voice}>{voice}</option>)}
              </select>
            </Field>
            <Field size="md" label="语气">
              <input
                maxLength={300}
                value={draft.character.emotion}
                onChange={(e) => setDraft({ ...draft, character: { ...draft.character, emotion: e.target.value } })}
              />
            </Field>
          </div>

          <Field size="full" label="主体外貌描述（英文，用于定妆照与生图）">
            <textarea
              required
              rows={2}
              maxLength={2000}
              value={draft.character.look}
              onChange={(e) => setDraft({ ...draft, character: { ...draft.character, look: e.target.value } })}
            />
          </Field>

          <Field size="full" label="主角背景设定">
            <textarea
              rows={2}
              maxLength={1000}
              value={draft.character.background}
              onChange={(e) => setDraft({ ...draft, character: { ...draft.character, background: e.target.value } })}
            />
          </Field>

          <div className="form-row">
            <Field size="md" label="常驻场景名称">
              <input
                maxLength={80}
                value={draft.scene.name}
                onChange={(e) => setDraft({ ...draft, scene: { ...draft.scene, name: e.target.value } })}
              />
            </Field>
            <Field size="lg" label="常驻场景描述（英文）">
              <input
                maxLength={2000}
                value={draft.scene.description}
                onChange={(e) => setDraft({ ...draft, scene: { ...draft.scene, description: e.target.value } })}
              />
            </Field>
          </div>

          <Field size="lg" label="首期视频标题">
            <input
              required
              maxLength={80}
              value={draft.firstEpisode.title}
              onChange={(e) => setDraft({ ...draft, firstEpisode: { ...draft.firstEpisode, title: e.target.value } })}
            />
          </Field>

          <Field size="full" label="首期故事脚本">
            <textarea
              required
              rows={3}
              maxLength={600}
              value={draft.firstEpisode.story}
              onChange={(e) => setDraft({ ...draft, firstEpisode: { ...draft.firstEpisode, story: e.target.value } })}
            />
          </Field>

          <Field size="lg" label="首期发布文案与标签">
            <input
              maxLength={500}
              value={draft.firstEpisode.caption}
              onChange={(e) => setDraft({ ...draft, firstEpisode: { ...draft.firstEpisode, caption: e.target.value } })}
            />
          </Field>

          <div className="row wrap">
            <label className="check-opt">
              <input type="checkbox" checked={generatePortrait} onChange={(e) => setGeneratePortrait(e.target.checked)} />
              <span>同时提交生成主定妆照任务</span>
            </label>
            <label className="check-opt">
              <input type="checkbox" checked={generateSceneImage} onChange={(e) => setGenerateSceneImage(e.target.checked)} />
              <span>同时生成常驻场景参考图</span>
            </label>
            <label className="check-opt">
              <input type="checkbox" checked={generateFirstEpisode} onChange={(e) => setGenerateFirstEpisode(e.target.checked)} />
              <span>自动拆分首期 Vlog 节拍草稿</span>
            </label>
          </div>

          <div>
            <button className="btn primary" disabled={bootstrapping}>
              {bootstrapping ? '正在一键起号…' : '确认并一键起号'}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
