import { BadGatewayException, BadRequestException, ConflictException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { StudioEngineAdapter } from '../agent/studio-engine.adapter';
import { parseCoverDesign } from '../explainer/explainer-cover';
import type { ExplainerCovers, ExplainerProject } from '../explainer/explainer.types';
import { COVER_DIMENSIONS, PLATFORM_SPECS, normalizeHashtags } from './platform-spec.validator';
import type { CoverDraft, PublishPack, PublishPlatform, PublishPlatformVariant } from './publish.types';

const RATIOS = ['16:9', '4:3', '9:16', '6:7', '3:4'] as const;
const TEMPLATES = ['portrait', 'product', 'metric'] as const;

export function defaultExplainerPlatforms(aspectRatio?: ExplainerProject['aspectRatio']): PublishPlatform[] {
  if (aspectRatio === '16:9') {
    return ['channels_video', 'douyin', 'xiaohongshu', 'bilibili', 'youtube'];
  }
  return ['channels_video', 'douyin', 'xiaohongshu', 'bilibili', 'youtube_shorts', 'tiktok'];
}

export const DEFAULT_BRAND_NAME = '纸鸢实验室';
export const DEFAULT_BRAND_NAME_EN = 'Kitemind Lab';

function inferEnglishTitle(pack: PublishPack): string | undefined {
  for (const platform of ['youtube', 'youtube_shorts', 'tiktok'] as const) {
    const v = pack.variants.find((item) => item.platform === platform);
    const title = v?.title?.trim();
    if (title && !/[\u3400-\u9fff]/.test(title)) {
      return title.slice(0, 100);
    }
  }
  return undefined;
}

export function initialCover(project: ExplainerProject): CoverDraft {
  return {
    coverTitle: (project.coverTitle || project.title).slice(0, 80),
    coverSubtitle: (project.coverSubtitle || '').slice(0, 40),
    brandName: DEFAULT_BRAND_NAME,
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

export function selectedCover(
  pack: PublishPack,
  ratio: PublishPlatformVariant['expectedCoverRatio'],
  platform?: PublishPlatform,
) {
  const design = pack.explainer;
  if (!design) return undefined;
  const candidate = design.covers?.candidates.find(c => c.template === design.cover.coverDesign.template);
  if (!candidate) return undefined;
  if (platform && PLATFORM_SPECS[platform]?.defaultLanguage === 'en' && candidate.assetsEn?.[ratio]) {
    return candidate.assetsEn[ratio];
  }
  return candidate.assets[ratio];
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

const PRESET_ID = /^[a-z0-9_]{1,32}$/;
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const FONT_STYLES = new Set(['default', 'impact', 'serif', 'mono', 'rounded']);

function parseTextStyle(raw: unknown): CoverDraft['textStyle'] {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequestException('文字样式格式不正确');
  }
  const obj = raw as Record<string, unknown>;
  const out: NonNullable<CoverDraft['textStyle']> = {};
  if (obj.font !== undefined) {
    if (typeof obj.font !== 'string' || !FONT_STYLES.has(obj.font)) {
      throw new BadRequestException('不支持的字体样式');
    }
    out.font = obj.font as NonNullable<CoverDraft['textStyle']>['font'];
  }
  if (obj.fontScale !== undefined) {
    if (typeof obj.fontScale !== 'number' || !Number.isFinite(obj.fontScale) || obj.fontScale < 0.5 || obj.fontScale > 1.8) {
      throw new BadRequestException('字体大小倍率须在 0.5 到 1.8 之间');
    }
    out.fontScale = Number(obj.fontScale.toFixed(2));
  }
  if (obj.textColor !== undefined && obj.textColor !== '') {
    if (typeof obj.textColor !== 'string' || !HEX_COLOR.test(obj.textColor)) {
      throw new BadRequestException('文字颜色须为 #RRGGBB 格式');
    }
    out.textColor = obj.textColor;
  }
  if (obj.accentColor !== undefined && obj.accentColor !== '') {
    if (typeof obj.accentColor !== 'string' || !HEX_COLOR.test(obj.accentColor)) {
      throw new BadRequestException('高亮颜色须为 #RRGGBB 格式');
    }
    out.accentColor = obj.accentColor;
  }
  return Object.keys(out).length ? out : undefined;
}

function readDesign(input: Record<string, unknown>, project: ExplainerProject): CoverDraft {
  const { coverTitle, coverSubtitle, coverTitleEn, coverSubtitleEn, highlightEn, themeAccent, brandName, brandNameEn, avatarPreset, textStyle } = input;
  const coverDesign = parseCoverDesign(input.coverDesign, project.segments);
  const parsedStyle = parseTextStyle(textStyle);
  const rawBrand = brandName === undefined ? DEFAULT_BRAND_NAME : brandName;
  const rawBrandEn = brandNameEn === undefined ? DEFAULT_BRAND_NAME_EN : brandNameEn;
  if (avatarPreset !== undefined && (typeof avatarPreset !== 'string' || (avatarPreset.trim() && !PRESET_ID.test(avatarPreset.trim())))) {
    throw new BadRequestException('无效的虚拟人头像预设');
  }
  const preset = typeof avatarPreset === 'string' && avatarPreset.trim() ? avatarPreset.trim() : undefined;
  const titleEn = typeof coverTitleEn === 'string' ? coverTitleEn.trim() : '';
  const subtitleEn = typeof coverSubtitleEn === 'string' ? coverSubtitleEn.trim() : '';
  const hlEn = typeof highlightEn === 'string' ? highlightEn.trim() : '';
  if (titleEn.length > 100 || subtitleEn.length > 60 || hlEn.length > 32) {
    throw new BadRequestException('英文封面文字过长（主标题 ≤ 100、副标题 ≤ 60、强调词 ≤ 32）');
  }
  if (typeof coverTitle !== 'string' || !coverTitle.trim() || coverTitle.trim().length > 80 ||
      typeof coverSubtitle !== 'string' || coverSubtitle.trim().length > 40 ||
      typeof rawBrand !== 'string' || rawBrand.trim().length > 20 ||
      typeof rawBrandEn !== 'string' || rawBrandEn.trim().length > 30 ||
      !['lime', 'cyan', 'amber'].includes(String(themeAccent)) || typeof themeAccent !== 'string' ||
      !coverTitle.trim().includes(coverDesign.highlight)) {
    throw new BadRequestException('请检查封面标题、强调词、副标题、品牌名与主题色');
  }
  return {
    coverTitle: coverTitle.trim(), coverSubtitle: coverSubtitle.trim(),
    ...(titleEn && { coverTitleEn: titleEn }),
    ...(subtitleEn && { coverSubtitleEn: subtitleEn }),
    ...(hlEn && { highlightEn: hlEn }),
    brandName: rawBrand.trim(),
    brandNameEn: rawBrandEn.trim(),
    ...(preset && { avatarPreset: preset }),
    ...(parsedStyle && { textStyle: parsedStyle }),
    coverDesign,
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
    let assetsEn: typeof candidate.assetsEn;
    for (const ratio of RATIOS) {
      const filename = `cover_${covers.version}_${template}_${ratio.replace(':', '_')}.png`;
      if (ratio === '4:3' && !candidate.assets?.['4:3']) continue;
      if (candidate.assets?.[ratio] !== filename) throw invalid();
      const id = randomUUID();
      pack.masterAssets.push({
        id, role: 'cover', relPath: `_publish/${pack.id}/covers/${filename}`, ratio,
        ...COVER_DIMENSIONS[ratio], mimeType: 'image/png', sourceAssetName: filename,
      });
      assets[ratio] = id;
      const filenameEn = `cover_${covers.version}_${template}_${ratio.replace(':', '_')}_en.png`;
      if (candidate.assetsEn?.[ratio]) {
        if (candidate.assetsEn[ratio] !== filenameEn) throw invalid();
        const idEn = randomUUID();
        pack.masterAssets.push({
          id: idEn, role: 'cover', relPath: `_publish/${pack.id}/covers/${filenameEn}`, ratio,
          ...COVER_DIMENSIONS[ratio], mimeType: 'image/png', sourceAssetName: filenameEn,
        });
        assetsEn = assetsEn ?? ({} as NonNullable<typeof candidate.assetsEn>);
        assetsEn[ratio] = idEn;
      }
    }
    return { template, source: candidate.source, assets, ...(assetsEn && { assetsEn }) };
  });
  pack.explainer = { ...pack.explainer, covers: { version: covers.version, candidates }, cover };
  pack.rawMeta.coverTitle = cover.coverTitle;
  pack.rawMeta.coverSubtitle = cover.coverSubtitle;
  for (const v of pack.variants) {
    v.coverAssetId = selectedCover(pack, v.expectedCoverRatio, v.platform);
    v.coverTitle = PLATFORM_SPECS[v.platform]?.defaultLanguage === 'en' && cover.coverTitleEn
      ? cover.coverTitleEn : cover.coverTitle;
    v.coverSubtitle = PLATFORM_SPECS[v.platform]?.defaultLanguage === 'en' && cover.coverSubtitleEn
      ? cover.coverSubtitleEn : cover.coverSubtitle;
  }
}

export async function renderPublishCover(
  engine: StudioEngineAdapter, pack: PublishPack, project: ExplainerProject, input: Record<string, unknown>,
) {
  const state = assertEditable(pack, input.updatedAt ?? null);
  // 仅换模板或锁定时使用发布包内的原始候选。来源素材变动或被删除也不影响已选图。
  const prev = state.cover;
  const request = input.coverDesign as Partial<CoverDraft['coverDesign']> | undefined;
  if (state.covers && !input.image && !input.avatarImage && request && typeof request.locked === 'boolean' &&
      request.template && TEMPLATES.includes(request.template) &&
      (request.template !== prev.coverDesign.template || request.locked !== prev.coverDesign.locked) &&
      input.coverTitle === prev.coverTitle && input.coverSubtitle === prev.coverSubtitle &&
      (input.brandName === undefined || input.brandName === (prev.brandName ?? DEFAULT_BRAND_NAME)) &&
      (input.brandNameEn === undefined || input.brandNameEn === (prev.brandNameEn ?? DEFAULT_BRAND_NAME_EN)) &&
      (input.coverTitleEn === undefined || input.coverTitleEn === prev.coverTitleEn) &&
      (input.coverSubtitleEn === undefined || input.coverSubtitleEn === prev.coverSubtitleEn) &&
      (input.highlightEn === undefined || input.highlightEn === prev.highlightEn) &&
      (input.avatarPreset === undefined || input.avatarPreset === prev.avatarPreset) &&
      (input.textStyle === undefined || isDeepStrictEqual(input.textStyle, prev.textStyle)) &&
      input.themeAccent === prev.themeAccent && isDeepStrictEqual(request, {
        ...prev.coverDesign, template: request.template, locked: request.locked,
      })) {
    prev.coverDesign = { ...prev.coverDesign, template: request.template, locked: request.locked };
    for (const v of pack.variants) v.coverAssetId = selectedCover(pack, v.expectedCoverRatio, v.platform);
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
  if (input.avatarImage !== undefined) {
    const match = typeof input.avatarImage === 'string' && /^data:(image\/(?:jpeg|webp|png));base64,/.exec(input.avatarImage);
    if (!match) throw new BadRequestException('请上传 PNG、JPEG 或 WebP 虚拟人头像');
    const bytes = Buffer.from((input.avatarImage as string).slice(match[0].length), 'base64');
    if (!bytes.length || bytes.length > 10 * 1024 * 1024) throw new BadRequestException('封面头像限 10 MB');
    state.avatarUploadId = randomUUID();
    await engine.uploadExplainerCoverAvatar(pack.owner, state.avatarUploadId, bytes, match[1]);
    state.hasAvatarSource = true;
    delete cover.avatarPreset;
  } else if (cover.avatarPreset) {
    delete state.avatarUploadId;
    state.hasAvatarSource = false;
  }
  const autoTitleEn = cover.coverTitleEn || inferEnglishTitle(pack);
  const payload = {
    ...cover,
    ...(autoTitleEn && { coverTitleEn: autoTitleEn }),
    brandNameEn: cover.brandNameEn ?? DEFAULT_BRAND_NAME_EN,
    publishId: pack.id, retainedVersion: state.covers?.version,
    publishUploadId: cover.coverDesign.source === 'upload' ? state.uploadId : undefined,
    publishAvatarUploadId: state.avatarUploadId,
    title: project.title, topic: project.topic, trimSilence: false,
    segments: project.segments.map(({ id, role, label, visualType }) => ({ id, role, label, visualType, narration: '' })),
  };
  const covers = await engine.generateExplainerCovers(pack.owner, project.id, payload);
  attachCovers(pack, covers, autoTitleEn && !cover.coverTitleEn ? { ...cover, coverTitleEn: autoTitleEn } : cover);
}
