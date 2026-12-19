import type {
  explainerApi,
  ExplainerAvatarModelInfo,
  ExplainerAvatarScope,
  ExplainerProject,
  ExplainerSegment,
  LocalAvatarOptions,
  SpeechTone,
} from './explainer-api';

export const TONE_LABELS: Record<SpeechTone, string> = {
  question: '提问', explain: '讲解', action: '操作', reaction: '回应', emphasis: '强调', closing: '收尾',
};

export function isKeyPresenterVisual(seg: Pick<ExplainerSegment, 'id' | 'visualType'>): boolean {
  return seg.visualType === 'talking_full' || seg.visualType === 'talking_head'
    || seg.visualType === 'split_agenda' || seg.id === 'hook' || seg.id === 'cta';
}

export function avatarTiming(options: LocalAvatarOptions, guided: boolean) {
  return guided ? { ...options, shortenPauses: false, tempo: 1 } : options;
}

export function voiceSpeed(speed: number | undefined, guided: boolean) {
  return guided ? Math.min(speed ?? 1, 1.05) : speed ?? 1;
}

export type Delivery = 'pack' | 'chatcut';
interface Presenter {
  model: ExplainerAvatarModelInfo;
  scope: ExplainerAvatarScope;
  localAvatarOptions?: LocalAvatarOptions;
  prompt?: string;
  /** 只有创建新项目时才允许套用默认素材。 */
  useDefault?: boolean;
}
interface Production {
  destination: Delivery;
  presenter?: Presenter;
  refreshGenerated?: boolean;
  progress: (message: string, project: ExplainerProject) => void;
  confirm: (message: string) => Promise<boolean>;
  signal: AbortSignal;
}

type ProductionApi = Pick<typeof explainerApi,
  'checkVoice' | 'synthesizeVoice' | 'applyDefaultAvatar' | 'generateAvatar' | 'exportPack' | 'sendToChatCut'>;

function verifyStep(id: string, label: string, results: { segId: string; status: string; message?: string }[]) {
  const item = results.find(result => result.segId === id);
  if (item?.status !== 'ok') throw new Error(`「${label}」未完成。${item?.message || '请检查任务日志'}`);
}

/** 用每次请求返回的最新项目继续。各段独立落盘，失败或中止后可从缺失素材继续。 */
export async function prepareExplainerVoice(api: ProductionApi, project: ExplainerProject,
  options: Pick<Production, 'presenter' | 'progress' | 'signal' | 'refreshGenerated'>) {
  if (project.productionMode === 'live') throw new Error('真人轻录制使用现场原声，请在录制间继续。');
  if (project.flowStudio && options.presenter) throw new Error('Flow 数字人使用导入的短镜头，请关闭旧分身生成。');
  const { presenter, progress, signal } = options;
  const { id, segments } = project;
  const ids = segments.map(seg => seg.id);
  if (!segments.length || segments.some(seg => !seg.narration.trim())) throw new Error('请先补全各段台词');
  const outdated = segments.find(seg => seg.recordingOutdated && !seg.voiceProvider);
  if (outdated) throw new Error(`「${outdated.label}」台词已改动。请先核对并替换这一段实录，再继续。`);
  signal.throwIfAborted();
  progress('核对台词、配音与演示素材…', project);
  const check = await api.checkVoice(project, ids);
  if (project.flowNativeVoice && (!project.voiceId || check.provider !== 'local')) {
    throw new Error('本项目已绑定本地克隆音色。请先检查该音色，已停止自动配音。');
  }
  if (project.flowStudio && check.provider === 'local' && !project.voiceId) {
    throw new Error('口播稿已保存，请选择自己的克隆音色再生成配音。');
  }
  const stale = new Set(check.mismatches.map(item => item.segId));
  if (segments.some(seg => seg.recordingAsset && stale.has(seg.id) && !seg.voiceProvider)) {
    throw new Error('已有实录与当前稿件不符，请核对后再继续');
  }
  if (stale.size && !options.refreshGenerated) {
    throw new Error(`有 ${stale.size} 段合成配音与当前设置或台词不符。请重配这些段落，或勾选“更新失效配音”再继续。`);
  }
  const voices = segments.filter(seg => !seg.recordingAsset || stale.has(seg.id));
  let latest = project;
  if (presenter?.useDefault) {
    signal.throwIfAborted();
    if (project.avatarImageAsset || project.avatarBaseVideoAsset) throw new Error('当前项目已有分身素材，未套用默认素材');
    progress('套用默认分身素材…', latest);
    latest = (await api.applyDefaultAvatar(id)).project;
  }
  for (const [index, seg] of voices.entries()) {
    signal.throwIfAborted();
    progress(`配音 ${index + 1}/${voices.length} · ${seg.label}`, latest);
    const res = await api.synthesizeVoice(id, {
      segIds: [seg.id], overwrite: stale.has(seg.id), expectedVoiceKey: check.key, expectedUpdatedAt: latest.updatedAt,
      ...(project.flowNativeVoice && { strategy: 'local_only' }),
    });
    latest = res.project;
    verifyStep(seg.id, seg.label, res.results);
  }
  signal.throwIfAborted();
  progress('检查配音结果…', latest);
  const verified = await api.checkVoice(latest, ids);
  if (verified.key !== check.key || verified.mismatches.length || latest.segments.some(seg => !seg.recordingAsset || seg.recordingOutdated)) {
    throw new Error('配音设置已变化或仍有未完成的配音，请核对后再继续');
  }

  if (latest.longFormIssue) throw new Error('配音已保存，请先修订再生成出镜镜头。' + latest.longFormIssue);
  return latest;
}

export async function produceExplainer(api: ProductionApi, project: ExplainerProject, options: Production) {
  const { presenter, progress, signal } = options;
  const { id } = project;
  let latest = await prepareExplainerVoice(api, project, options);
  if (presenter) {
    const { model } = presenter;
    const targets = latest.segments.filter(seg => seg.voiceProvider && !seg.recordingHasVideo
      && seg.visualType !== 'chapter_bumper' && (presenter.scope === 'all_on_camera' || isKeyPresenterVisual(seg)));
    const duration = (seg: ExplainerSegment) => seg.sourceAudioDurationSec ?? seg.recordingDurationSec ?? 0;
    const invalid = targets.find(seg => duration(seg) <= 0 || duration(seg) > model.maxDurationSec);
    if (invalid) throw new Error(`「${invalid.label}」配音时长异常或超过 ${model.maxDurationSec} 秒，请调整后再生成分身`);
    if (targets.length && model.provider !== 'local') {
      signal.throwIfAborted();
      const seconds = targets.reduce((sum, seg) => sum + duration(seg), 0);
      const notice = model.provider === 'cloud'
        ? `会上传人像与配音至 fal.ai。按 $${model.pricePerSecUsd}/秒预估 $${(seconds * model.pricePerSecUsd).toFixed(2)}，实际按生成时长计费。`
        : '会上传底片和配音至本人的 Google Colab，消耗计算单元。仅限已获授权的素材。';
      if (!await options.confirm(`用 ${model.label} 生成 ${targets.length} 段分身，约 ${seconds.toFixed(1)} 秒？${notice}`)) return null;
    }
    for (const [index, seg] of targets.entries()) {
      signal.throwIfAborted();
      progress(`数字分身 ${index + 1}/${targets.length} · ${seg.label}`, latest);
      const res = await api.generateAvatar(id, {
        segIds: [seg.id], model: model.id, overwrite: false, expectedUpdatedAt: latest.updatedAt,
        ...(model.provider === 'local' && { localAvatarOptions: presenter.localAvatarOptions }),
        ...(model.provider === 'colab' && { colabConfirmed: true }),
        ...(model.provider === 'cloud' && { prompt: presenter.prompt }),
      });
      latest = res.project;
      verifyStep(seg.id, seg.label, res.results);
    }
  }
  signal.throwIfAborted();
  const send = options.destination === 'chatcut';
  progress(send ? '渲染画面与字幕，创建 ChatCut 工程…' : '渲染画面、字幕与素材包…', latest);
  const result = send ? await api.sendToChatCut(id) : { ...await api.exportPack(id), chatcut: undefined };
  const { pack, chatcut } = result;
  const count = latest.segments.length;
  const existing = chatcut ? 'ChatCut 工程已创建，请先检查时间线，避免重复创建。' : '';
  if (pack?.segmentCount !== count || pack.recordedCount !== count || result.project.segments.length !== count) {
    throw new Error(`素材包不完整，预期 ${count} 段，导出 ${pack?.segmentCount ?? 0} 段，含录音 ${pack?.recordedCount ?? 0} 段。请检查并补齐缺失段落的配音或实录，再重新导出。${existing}`);
  }
  if (latest.presentationStyle === 'guided' && !result.project.previewAsset?.trim() && !pack.previewAsset?.trim()) {
    throw new Error(`缺少讲解预览 MP4，请重启新版引擎后重新导出素材包。${existing}`);
  }
  const warnings = (chatcut?.warnings || []).filter(Boolean);
  if (chatcut?.captionsImported === false && !warnings.some(w => w.includes('字幕'))) {
    warnings.push('字幕未导入，请在 ChatCut 中检查字幕轨。');
  }
  const notice = warnings.length ? `ChatCut 工程已创建，请检查以下问题。\n${warnings.join('\n')}`
    : chatcut ? '已创建 ChatCut 工程' : '已生成素材包';
  return { ...result, notice, hasWarnings: warnings.length > 0 };
}
