import type { ExplainerSegment, VoiceCheck } from './explainer-api';

/** 重配前确定范围。重配成功后对应的旧视频已被移除，不能再用更新后的状态判断是否需要保留。 */
export function planAvatarBatch(segments: ExplainerSegment[], mismatches: VoiceCheck['mismatches'] = []) {
  const mismatchIds = new Set(mismatches.map(item => item.segId));
  const revoiceIds = segments.filter(seg => mismatchIds.has(seg.id)).map(seg => seg.id);
  const videos = revoiceIds.length
    ? segments.filter(seg => mismatchIds.has(seg.id) || !seg.recordingHasVideo)
    : segments;
  return { revoiceIds, videos, preservedCount: segments.length - videos.length };
}
