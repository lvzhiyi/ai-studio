import type { ExplainerProject, ExplainerSegment, LiveLayout, LiveOptions, LiveStatus, LiveTake } from './explainer-api';

export const WHOLE_SLOT = '__whole';
export const LIVE_MAX_BYTES = 256 * 1024 * 1024;
export const LIVE_MAX_SECONDS = 10 * 60;
// 服务器先接收原片，再顺序完成转写处理和成片合成，两个阶段各可耗时 15 分钟。
export const LIVE_PROCESS_TIMEOUT_MS = 40 * 60_000;
export const LIVE_EFFECTS: Record<keyof LiveOptions, string> = {
  cleanup: '剪长停顿与重复', denoise: '降噪', beauty: '轻美颜',
};

export function pickRecorderMime(withVideo: boolean): string {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = withVideo
    ? [
        'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
        'video/mp4',
        'video/webm;codecs=vp8,opus',
        'video/webm;codecs=h264,opus',
        'video/webm',
        'video/webm;codecs=vp9,opus',
      ]
    : ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm'];
  return candidates.find(m => MediaRecorder.isTypeSupported(m)) ?? '';
}

export function liveProgress(project: ExplainerProject, layout: LiveLayout = project.live?.layout ?? 'segments') {
  const segments = layout === 'whole' ? project.segments : project.segments.filter(seg => seg.narration.trim());
  const slots = layout === 'whole' && segments.length ? [WHOLE_SLOT] : segments.map(seg => seg.id);
  const missing = slots.filter(id => !project.live?.takes[id]?.asset);
  return { segments, total: slots.length, done: slots.length - missing.length, missing, ready: slots.length > 0 && !missing.length };
}

export function liveDraftIssue(segments: ExplainerSegment[]) {
  const blank = segments.find(seg =>
    ![seg.narration, seg.cardMetric, ...(seg.cardItems ?? []), seg.cardTitle, seg.callout, seg.screenTask]
      .some(text => text?.trim()));
  return blank ? `「${blank.label}」缺少讲解内容，请填写参考台词或至少一条讲解要点。` : '';
}

export function liveKeywords(seg: ExplainerSegment) {
  const fields = [seg.cardMetric, ...(seg.cardItems ?? []), seg.cardTitle, seg.callout];
  const words = fields.map(item => item?.trim()).filter((item): item is string => !!item && item !== seg.label);
  return words.length ? [...new Set(words)].slice(0, 5) : [seg.screenTask?.trim() || seg.label];
}

/** 按稿件长度分配预计时长，起止点用同一次累计取整，避免分段误差。 */
export function cueDurations(segments: ExplainerSegment[], targetSeconds: number) {
  const weights = segments.map(seg => Math.max(8, seg.narration.replace(/\s/g, '').length));
  const total = weights.reduce((sum, w) => sum + w, 0);
  let weight = 0;
  let previous = 0;
  return weights.map(w => {
    weight += w;
    const next = Math.round(Math.max(0, targetSeconds - 2 * segments.length) * weight / total);
    const duration = next - previous;
    previous = next;
    return 2 + duration;
  });
}

export function liveOptions(take?: LiveTake): LiveOptions {
  return { cleanup: take?.cleanup ?? true, denoise: take?.denoise ?? true, beauty: take?.beauty ?? true };
}

export function liveVideoIssue(blob: Blob) {
  if (!blob.size) return '视频文件为空，请重新录制。';
  if (blob.size > LIVE_MAX_BYTES) return '单条视频最大 256 MB，请压缩视频或改为分段录制。';
  if (!/^video\/(mp4|quicktime|webm)(;|$)/i.test(blob.type)
    && !(!blob.type && 'name' in blob && /\.(mp4|webm|mov)$/i.test(String(blob.name)))) {
    return '请选择带有声音的 MP4、MOV 或 WebM 视频。';
  }
  return '';
}

export function mmss(value: number) {
  const sec = Math.max(0, Math.floor(value));
  return [Math.floor(sec / 60), sec % 60].map(n => String(n).padStart(2, '0')).join(':');
}

/** 瞬断时重试同一手机会话。服务器已开始处理的录像允许在扫码期限后返回。 */
export async function waitForLivePhone(
  read: () => Promise<LiveStatus>,
  signal: AbortSignal,
  expiresAt: number,
  report: (status: 'waiting' | 'processing' | 'offline') => void,
  delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
  now = Date.now,
): Promise<LiveStatus | undefined> {
  let processingDeadline = 0;
  const expired = (): LiveStatus => ({
    status: 'error',
    message: processingDeadline ? '等待手机录像处理超时，请核对项目结果后再操作。' : '二维码已过期，请重新扫码。',
  });
  while (!signal.aborted) {
    let result: LiveStatus;
    try {
      result = await read();
    } catch {
      if (signal.aborted) return;
      if (now() >= (processingDeadline || expiresAt)) return expired();
      report('offline');
      await delay(4500);
      continue;
    }
    if (signal.aborted) return;
    if (result.status === 'done' || result.status === 'error') return result;
    if (result.status === 'processing') processingDeadline ||= now() + LIVE_PROCESS_TIMEOUT_MS;
    else processingDeadline = 0;
    if (now() >= (processingDeadline || expiresAt)) return expired();
    report(result.status);
    await delay(2000);
  }
}
