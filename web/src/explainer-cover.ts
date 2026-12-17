import type { ExplainerCoverDesign, ExplainerProject, ExplainerThemeAccent } from './explainer-api';

export const THEME_ACCENTS: Record<
  ExplainerThemeAccent,
  { label: string; desc: string; hex: string; fg: string }
> = {
  lime: { label: '荧光黄绿', desc: '#D9FF3F · 经典高反差', hex: '#D9FF3F', fg: '#11120b' },
  cyan: { label: '科技青蓝', desc: '#38BDF8 · AI 工程风', hex: '#38BDF8', fg: '#061a28' },
  amber: { label: '琥珀橙', desc: '#FF9F1C · 案例拆解风', hex: '#FF9F1C', fg: '#1e1200' },
};

export interface CoverDraft {
  coverTitle: string;
  coverSubtitle: string;
  coverDesign: ExplainerCoverDesign;
  themeAccent: ExplainerThemeAccent;
}

export function coverSources(project: ExplainerProject) {
  const sources = [{ value: 'auto', label: '自动选图' }];
  if (project.hasCoverSource) sources.push({ value: 'upload', label: '上传的封面底图' });
  if (project.avatarImageAsset) sources.push({ value: 'portrait', label: '数字分身定妆照' });
  project.segments.forEach((seg, index) => {
    const label = `${index + 1} · ${seg.label}`;
    if (seg.brollAsset) {
      sources.push({ value: `broll:${seg.id}`, label: `${label} · ${seg.brollKind === 'image' ? '截图' : '录屏'}` });
    }
    if (seg.recordingAsset && seg.recordingHasVideo) {
      sources.push({ value: `recording:${seg.id}`, label: `${label} · 出镜` });
    }
  });
  return sources;
}

export function coverSettings(project: ExplainerProject): CoverDraft {
  return {
    coverTitle: project.coverTitle || project.title,
    coverSubtitle: project.coverSubtitle,
    themeAccent: project.themeAccent ?? 'lime',
    coverDesign: project.coverDesign ?? { template: 'portrait', source: 'auto', highlight: '', locked: false },
  };
}

// 底图变更后，原图的焦点不再适用。
export function switchCoverSource(draft: CoverDraft, source: string): CoverDraft {
  const { focalPoint: _previous, ...design } = draft.coverDesign;
  return { ...draft, coverDesign: { ...design, source } };
}

export function prepareCover(project: ExplainerProject, draft: CoverDraft, replacingImage = false): CoverDraft {
  // 发布包上传图片的请求同时保存底图和设计。提交前原口播项目不会有这张图。
  if (replacingImage) draft = switchCoverSource(draft, 'upload');
  const valid = replacingImage || coverSources(project).some(item => item.value === draft.coverDesign.source);
  if (!valid && draft.coverDesign.locked) {
    throw new Error('已锁定的封面底图不可用，请先在封面设计里更换底图。');
  }
  const design = valid ? draft.coverDesign : switchCoverSource(draft, 'auto').coverDesign;
  const highlight = design.highlight.trim();
  const coverTitle = draft.coverTitle.trim() || project.title.trim();
  return {
    ...draft,
    coverTitle,
    coverSubtitle: draft.coverSubtitle.trim(),
    coverDesign: { ...design, highlight: coverTitle.includes(highlight) ? highlight : '' },
  };
}
