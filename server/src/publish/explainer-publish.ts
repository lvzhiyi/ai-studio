import { BadGatewayException, BadRequestException, ConflictException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { StudioEngineAdapter } from '../agent/studio-engine.adapter';
import { parseCoverDesign } from '../explainer/explainer-cover';
import type { ExplainerCovers, ExplainerProject } from '../explainer/explainer.types';
import { COVER_DIMENSIONS, normalizeHashtags } from './platform-spec.validator';
import type { CoverDraft, PublishPack, PublishPlatformVariant } from './publish.types';

const RATIOS = ['16:9', '9:16', '6:7', '3:4'] as const;
const TEMPLATES = ['portrait', 'product', 'metric'] as const;

export function initialCover(project: ExplainerProject): CoverDraft {
  return {
    coverTitle: (project.coverTitle || project.title).slice(0, 80),
    coverSubtitle: (project.coverSubtitle || '').slice(0, 40),
    themeAccent: project.themeAccent ?? 'lime',
    coverDesign: project.coverDesign ?? { template: 'portrait', source: 'auto', highlight: '', locked: false },
  };
}

export function sourceText(project: ExplainerProject) {
  const script = project.segments.map(s => s.narration.trim()).filter(Boolean).join('\n');
  const keywords = (project.topic + ' ' + project.title).match(/#[^\s#，。！？]+|[a-zA-Z][a-zA-Z0-9.+-]{1,28}/g) ?? [];
  return {
    caption: script || project.topic || project.title,
    hashtags: normalizeHashtags(keywords, 5),
  };
}

export function selectedCover(pack: PublishPack, ratio: PublishPlatformVariant['expectedCoverRatio']) {
  const design = pack.explainer;
  if (!design || ratio === '4:3') return undefined;
  return design.covers?.candidates.find(c => c.template === design.cover.coverDesign.template)?.assets[ratio];
}

export function assertEditable(pack: PublishPack, updatedAt?: unknown) {
  if (!pack.explainer || pack.source.kind !== 'explainer') throw new BadRequestException('需要口播发布包');
  if (updatedAt !== undefined && updatedAt !== pack.updatedAt) {
    throw new ConflictException('发布包已更新，请刷新后重试');
  }
  if (pack.variants.some(v => v.status === 'published_manual' || v.status === 'published_api')) {
    throw new ConflictException('已有平台发布，不能更换共用素材。请新建发布包');
  }
  return pack.explainer;
}

function readDesign(input: Record<string, unknown>, project: ExplainerProject): CoverDraft {
  const { coverTitle, coverSubtitle, themeAccent } = input;
  const coverDesign = parseCoverDesign(input.coverDesign, project.segments);
  if (typeof coverTitle !== 'string' || !coverTitle.trim() || coverTitle.trim().length > 80 ||
      typeof coverSubtitle !== 'string' || coverSubtitle.trim().length > 40 ||
      !['lime', 'cyan', 'amber'].includes(String(themeAccent)) || typeof themeAccent !== 'string' ||
      !coverTitle.trim().includes(coverDesign.highlight)) {
    throw new BadRequestException('请检查封面标题、强调词、副标题与主题色');
  }
  return {
    coverTitle: coverTitle.trim(), coverSubtitle: coverSubtitle.trim(), coverDesign,
    themeAccent: themeAccent as CoverDraft['themeAccent'],
  };
}

/** 引擎文件名不直接交给客户端。仅允许当前版本的三套模板和四个比例。 */
function attachCovers(pack: PublishPack, covers: ExplainerCovers, cover: CoverDraft) {
  const invalid = () => new BadGatewayException('封面生成结果不完整，请重新生成');
  if (!/^[0-9a-f]{32}$/.test(covers?.version) || !Array.isArray(covers.candidates)) throw invalid();
  pack.masterAssets = pack.masterAssets.filter(a => a.role !== 'cover');
  const candidates = TEMPLATES.map(template => {
    const candidate = covers.candidates.find(c => c?.template === template);
    if (!candidate) throw invalid();
    const assets = {} as typeof candidate.assets;
    for (const ratio of RATIOS) {
      const filename = `cover_${covers.version}_${template}_${ratio.replace(':', '_')}.png`;
      if (candidate.assets?.[ratio] !== filename) throw invalid();
      const id = randomUUID();
      pack.masterAssets.push({
        id, role: 'cover', relPath: `_publish/${pack.id}/covers/${filename}`, ratio,
        ...COVER_DIMENSIONS[ratio], mimeType: 'image/png', sourceAssetName: filename,
      });
      assets[ratio] = id;
    }
    return { template, source: candidate.source, assets };
  });
  pack.explainer = { ...pack.explainer, covers: { version: covers.version, candidates }, cover };
  pack.rawMeta.coverTitle = cover.coverTitle;
  pack.rawMeta.coverSubtitle = cover.coverSubtitle;
  for (const v of pack.variants) {
    v.coverAssetId = selectedCover(pack, v.expectedCoverRatio);
    v.coverTitle = cover.coverTitle;
    v.coverSubtitle = cover.coverSubtitle;
  }
}

export async function renderPublishCover(
  engine: StudioEngineAdapter, pack: PublishPack, project: ExplainerProject, input: Record<string, unknown>,
) {
  const state = assertEditable(pack, input.updatedAt ?? null);
  // 仅换模板或锁定时使用发布包内的原始候选。来源素材变动或被删除也不影响已选图。
  const prev = state.cover;
  const request = input.coverDesign as Partial<CoverDraft['coverDesign']> | undefined;
  if (state.covers && !input.image && request && typeof request.locked === 'boolean' &&
      request.template && TEMPLATES.includes(request.template) &&
      (request.template !== prev.coverDesign.template || request.locked !== prev.coverDesign.locked) &&
      input.coverTitle === prev.coverTitle && input.coverSubtitle === prev.coverSubtitle &&
      input.themeAccent === prev.themeAccent && isDeepStrictEqual(request, {
        ...prev.coverDesign, template: request.template, locked: request.locked,
      })) {
    prev.coverDesign = { ...prev.coverDesign, template: request.template, locked: request.locked };
    for (const v of pack.variants) v.coverAssetId = selectedCover(pack, v.expectedCoverRatio);
    return;
  }
  const cover = readDesign(input, project);
  if (input.image !== undefined) {
    const match = typeof input.image === 'string' && /^data:(image\/(?:jpeg|webp|png));base64,/.exec(input.image);
    if (!match || cover.coverDesign.source !== 'upload') throw new BadRequestException('请上传 PNG、JPEG 或 WebP 底图');
    const bytes = Buffer.from((input.image as string).slice(match[0].length), 'base64');
    if (!bytes.length || bytes.length > 10 * 1024 * 1024) throw new BadRequestException('封面底图限 10 MB');
    // 每次上传使用独立素材目录。渲染失败或并发冲突均不覆盖原项目、上一版上传底图。
    state.uploadId = randomUUID();
    await engine.uploadExplainerCoverSource(pack.owner, state.uploadId, bytes, match[1]);
    state.hasCoverSource = true;
  }
  const payload = {
    ...cover, publishId: pack.id, retainedVersion: state.covers?.version,
    publishUploadId: cover.coverDesign.source === 'upload' ? state.uploadId : undefined,
    title: project.title, topic: project.topic, trimSilence: false,
    segments: project.segments.map(({ id, role, label, visualType }) => ({ id, role, label, visualType, narration: '' })),
  };
  const covers = await engine.generateExplainerCovers(pack.owner, project.id, payload);
  attachCovers(pack, covers, cover);
}
