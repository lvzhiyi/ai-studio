import { BadRequestException, Injectable } from '@nestjs/common';
import {
  PUBLISH_PLATFORMS,
  type PlatformSpecRule,
  type PublishCoverRatio,
  type PublishMediaAsset,
  type PublishPack,
  type PublishPlatform,
  type PublishPlatformVariant,
  type PublishValidationResult,
} from './publish.types';

export const COVER_DIMENSIONS: Record<PublishCoverRatio, { width: number; height: number }> = {
  '6:7': { width: 1080, height: 1260 },
  '3:4': { width: 1080, height: 1440 },
  '16:9': { width: 1920, height: 1080 },
  '4:3': { width: 1200, height: 900 },
  '9:16': { width: 1080, height: 1920 },
};

export const PLATFORM_SPECS: Record<PublishPlatform, PlatformSpecRule> = {
  channels_video: {
    platform: 'channels_video',
    label: '微信视频号',
    dirName: '01-微信视频号',
    defaultLanguage: 'zh',
    accessMode: 'manual_pack',
    titleMinLength: 6,
    titleMaxLength: 16,
    titleUnit: 'chars',
    captionMaxLength: 1000,
    captionUnit: 'chars',
    maxHashtags: 5,
    recommendedHashtags: [3, 5],
    recommendedCoverRatio: '6:7',
    coverDimensions: COVER_DIMENSIONS['6:7'],
    acceptedCoverRatios: ['6:7', '3:4', '16:9'],
    recommendedVideoRatio: '9:16',
    videoDimensions: { width: 1080, height: 1920 },
    minDurationSec: 3,
    maxDurationSec: 3600,
    maxBitrateKbps: 15000,
    creatorStudioUrl: 'https://channels.weixin.qq.com',
    notes: '短标题 6–16 字，正文 ≤ 1000 字，推荐 6:7（1080×1260）竖屏封面',
  },
  douyin: {
    platform: 'douyin',
    label: '抖音',
    dirName: '02-抖音',
    defaultLanguage: 'zh',
    accessMode: 'manual_pack',
    titleMaxLength: 30,
    titleUnit: 'chars',
    captionMaxLength: 1000,
    captionUnit: 'chars',
    maxHashtags: 5,
    recommendedHashtags: [1, 3],
    recommendedCoverRatio: '9:16',
    coverDimensions: COVER_DIMENSIONS['9:16'],
    acceptedCoverRatios: ['9:16', '3:4', '4:3'],
    recommendedVideoRatio: '9:16',
    videoDimensions: { width: 1080, height: 1920 },
    minDurationSec: 1,
    maxDurationSec: 900,
    maxBitrateKbps: 15000,
    creatorStudioUrl: 'https://creator.douyin.com',
    notes: '标题 ≤ 30 字，描述 ≤ 1000 字，话题建议 1–3 个；导出自动附带横封面 4:3 + 竖封面 3:4',
  },
  xiaohongshu: {
    platform: 'xiaohongshu',
    label: '小红书',
    dirName: '03-小红书',
    defaultLanguage: 'zh',
    accessMode: 'manual_pack',
    titleMaxLength: 20,
    titleUnit: 'chars',
    captionMaxLength: 1000,
    captionUnit: 'chars',
    maxHashtags: 8,
    recommendedHashtags: [3, 5],
    recommendedCoverRatio: '3:4',
    coverDimensions: COVER_DIMENSIONS['3:4'],
    acceptedCoverRatios: ['3:4', '4:3'],
    recommendedVideoRatio: '9:16',
    videoDimensions: { width: 1080, height: 1920 },
    minDurationSec: 1,
    recommendedMinDurationSec: 15,
    maxDurationSec: 900,
    maxBitrateKbps: 15000,
    creatorStudioUrl: 'https://creator.xiaohongshu.com',
    notes: '标题 ≤ 20 字，正文（含话题）≤ 1000 字，推荐 3:4（1080×1440）封面与 ≥ 15s 视频',
  },
  kuaishou: {
    platform: 'kuaishou',
    label: '快手',
    dirName: '04-快手',
    defaultLanguage: 'zh',
    accessMode: 'manual_pack',
    titleMaxLength: 30,
    titleUnit: 'chars',
    captionMaxLength: 500,
    captionUnit: 'chars',
    maxHashtags: 5,
    recommendedHashtags: [1, 5],
    recommendedCoverRatio: '9:16',
    coverDimensions: COVER_DIMENSIONS['9:16'],
    acceptedCoverRatios: ['9:16', '3:4'],
    recommendedVideoRatio: '9:16',
    videoDimensions: { width: 1080, height: 1920 },
    minDurationSec: 1,
    maxDurationSec: 900,
    maxBitrateKbps: 15000,
    creatorStudioUrl: 'https://cp.kuaishou.com',
    notes: '标题 ≤ 30 字，文案建议简短精炼（百字内最佳），话题 1–5 个',
  },
  bilibili: {
    platform: 'bilibili',
    label: 'B站',
    dirName: '05-B站',
    defaultLanguage: 'zh',
    accessMode: 'manual_pack',
    titleMaxLength: 80,
    titleUnit: 'chars',
    captionMaxLength: 2000,
    captionUnit: 'chars',
    maxHashtags: 10,
    recommendedHashtags: [5, 8],
    recommendedCoverRatio: '16:9',
    coverDimensions: COVER_DIMENSIONS['16:9'],
    acceptedCoverRatios: ['16:9', '4:3'],
    recommendedVideoRatio: '16:9',
    videoDimensions: { width: 1920, height: 1080 },
    minDurationSec: 1,
    maxDurationSec: 14400,
    maxBitrateKbps: 20000,
    creatorStudioUrl: 'https://member.bilibili.com/platform/upload/video/frame',
    notes: '标题 ≤ 80 字符（建议 ≤ 25 字），简介 ≤ 2000 字，标签最多 10 个，封面 16:9 或 4:3',
  },
  youtube: {
    platform: 'youtube',
    label: 'YouTube（横屏）',
    dirName: '06-YouTube',
    defaultLanguage: 'en',
    accessMode: 'manual_pack',
    titleMaxLength: 100,
    titleUnit: 'chars',
    captionMaxLength: 5000,
    captionUnit: 'chars',
    maxHashtags: 15,
    recommendedHashtags: [3, 6],
    recommendedCoverRatio: '16:9',
    coverDimensions: COVER_DIMENSIONS['16:9'],
    acceptedCoverRatios: ['16:9'],
    recommendedVideoRatio: '16:9',
    videoDimensions: { width: 1920, height: 1080 },
    minDurationSec: 1,
    maxDurationSec: 43200,
    maxBitrateKbps: 20000,
    creatorStudioUrl: 'https://studio.youtube.com',
    notes: 'PC 横屏长视频：Title ≤ 100 chars (no < or >), Description ≤ 5000 chars, 16:9 video & thumbnail',
  },
  youtube_shorts: {
    platform: 'youtube_shorts',
    label: 'YouTube Shorts',
    dirName: '07-YouTube_Shorts',
    defaultLanguage: 'en',
    accessMode: 'manual_pack',
    titleMaxLength: 100,
    titleUnit: 'chars',
    captionMaxLength: 5000,
    captionUnit: 'chars',
    maxHashtags: 15,
    recommendedHashtags: [3, 5],
    recommendedCoverRatio: '9:16',
    coverDimensions: COVER_DIMENSIONS['9:16'],
    acceptedCoverRatios: ['9:16', '16:9'],
    recommendedVideoRatio: '9:16',
    videoDimensions: { width: 1080, height: 1920 },
    minDurationSec: 1,
    maxDurationSec: 180,
    maxBitrateKbps: 12000,
    creatorStudioUrl: 'https://studio.youtube.com',
    notes: 'Title ≤ 100 chars (no < or >), Description ≤ 5000 chars, Shorts duration ≤ 180s & vertical 9:16',
  },
  tiktok: {
    platform: 'tiktok',
    label: 'TikTok',
    dirName: '08-TikTok',
    defaultLanguage: 'en',
    accessMode: 'manual_pack',
    titleMaxLength: 150,
    titleUnit: 'utf16',
    captionMaxLength: 2200,
    captionUnit: 'utf16',
    maxHashtags: 5,
    recommendedHashtags: [3, 5],
    recommendedCoverRatio: '9:16',
    coverDimensions: COVER_DIMENSIONS['9:16'],
    acceptedCoverRatios: ['9:16'],
    recommendedVideoRatio: '9:16',
    videoDimensions: { width: 1080, height: 1920 },
    minDurationSec: 1,
    maxDurationSec: 600,
    maxBitrateKbps: 12000,
    creatorStudioUrl: 'https://www.tiktok.com/tiktokstudio/upload',
    notes: 'Title + caption + hashtags total UTF-16 length ≤ 2200, duration ≤ 10 min, 9:16 vertical',
  },
};

export function normalizePlatform(raw: unknown): PublishPlatform {
  if (raw === 'wechat_channels') return 'channels_video';
  if (typeof raw === 'string' && (PUBLISH_PLATFORMS as readonly string[]).includes(raw)) {
    return raw as PublishPlatform;
  }
  throw new BadRequestException(`不支持的发布平台：${String(raw)}`);
}

export function normalizeHashtags(raw: unknown, max = 15): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.trim().replace(/^#+/, '').replace(/#+$/g, '').replace(/\s+/g, '').slice(0, 40);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= max) break;
  }
  return out;
}

export function extractHashtagsFromCopy(text: string): { caption: string; hashtags: string[] } {
  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (!normalized) return { caption: '', hashtags: [] };
  const tags: string[] = [];
  const stripped = normalized.replace(/#([^\s#]{1,40})#?/g, (_, tag: string) => {
    tags.push(tag);
    return '';
  });
  const caption = stripped
    .split('\n')
    .map((line) => line.replace(/[ \t]{2,}/g, ' ').trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return {
    caption: caption || normalized,
    hashtags: normalizeHashtags(tags),
  };
}

export function formatPlatformHashtags(platform: PublishPlatform, hashtags: string[]): string {
  if (!hashtags.length) return '';
  if (platform === 'xiaohongshu') {
    return hashtags.map((t) => `#${t}#`).join(' ');
  }
  return hashtags.map((t) => `#${t}`).join(' ');
}

export function formatVariantCopyText(variant: PublishPlatformVariant): string {
  const spec = PLATFORM_SPECS[variant.platform];
  const tagLine = formatPlatformHashtags(variant.platform, variant.hashtags);
  const fullBody = tagLine ? `${variant.caption}\n\n${tagLine}`.trim() : variant.caption.trim();
  return [
    `平台：${spec.label} (${variant.platform})`,
    `后台入口：${spec.creatorStudioUrl}`,
    '',
    '【标题】',
    variant.title || '（未填写）',
    '',
    '【正文】',
    variant.caption || '（未填写）',
    '',
    '【话题标签】',
    tagLine || '（无）',
    '',
    '【完整发布文案（可直接复制）】',
    fullBody || '（未填写）',
    ...(variant.pinnedComment?.trim() ? ['', '【置顶评论】', variant.pinnedComment.trim()] : []),
    '',
  ].join('\n');
}

function charCount(value: string): number {
  return [...value].length;
}

function utf16Length(value: string): number {
  return value.length;
}

@Injectable()
export class PlatformSpecValidator {
  listSpecs(): PlatformSpecRule[] {
    return PUBLISH_PLATFORMS.map((p) => PLATFORM_SPECS[p]);
  }

  getSpec(platform: PublishPlatform): PlatformSpecRule {
    return PLATFORM_SPECS[platform];
  }

  validateVariant(
    variant: PublishPlatformVariant,
    assets: PublishMediaAsset[],
  ): PublishValidationResult {
    const spec = PLATFORM_SPECS[variant.platform];
    const errors: string[] = [];
    const warnings: string[] = [];

    const title = variant.title.trim();
    const caption = variant.caption.trim();
    const hashtags = variant.hashtags;
    const titleLen = spec.titleUnit === 'utf16' ? utf16Length(title) : charCount(title);
    const captionLen = spec.captionUnit === 'utf16' ? utf16Length(caption) : charCount(caption);
    const tagStr = formatPlatformHashtags(variant.platform, hashtags);

    if (spec.titleMinLength !== undefined) {
      if (!title) {
        errors.push(`${spec.label}需要填写 ${spec.titleMinLength}–${spec.titleMaxLength} 字短标题`);
      } else if (titleLen < spec.titleMinLength || titleLen > spec.titleMaxLength) {
        errors.push(`${spec.label}短标题需为 ${spec.titleMinLength}–${spec.titleMaxLength} 字（当前 ${titleLen} 字）`);
      }
    } else if (variant.platform === 'kuaishou' || variant.platform === 'tiktok') {
      if (!title && !caption) {
        errors.push(`${spec.label}标题与正文不能同时为空`);
      } else if (titleLen > spec.titleMaxLength) {
        errors.push(`${spec.label}标题超过 ${spec.titleMaxLength} 字符限制（当前 ${titleLen}）`);
      }
    } else {
      if (!title) {
        errors.push(`${spec.label}标题不能为空`);
      } else if (titleLen > spec.titleMaxLength) {
        errors.push(`${spec.label}标题超过 ${spec.titleMaxLength} 字上限（当前 ${titleLen}）`);
      }
    }

    if ((variant.platform === 'youtube' || variant.platform === 'youtube_shorts') && /[<>]/.test(title)) {
      errors.push(`${spec.label} 标题禁止包含 < 或 > 字符`);
    }

    if (variant.platform === 'bilibili' && titleLen > 25 && titleLen <= 80) {
      warnings.push(`B站标题当前 ${titleLen} 字，建议控制在 25 字以内以完整展示`);
    }

    if (variant.platform === 'xiaohongshu') {
      const totalBody = tagStr ? `${caption}\n\n${tagStr}` : caption;
      const totalLen = charCount(totalBody);
      if (totalLen > spec.captionMaxLength) {
        errors.push(`小红书正文含话题总长超过 ${spec.captionMaxLength} 字上限（当前 ${totalLen}）`);
      }
    } else if (variant.platform === 'tiktok') {
      const combined = [title, caption, tagStr].filter(Boolean).join('\n');
      const combinedLen = utf16Length(combined);
      if (combinedLen > spec.captionMaxLength) {
        errors.push(`TikTok 文案总长（UTF-16）超过 ${spec.captionMaxLength} 字符上限（当前 ${combinedLen}）`);
      }
    } else if (captionLen > spec.captionMaxLength) {
      errors.push(`${spec.label}正文超过 ${spec.captionMaxLength} 字上限（当前 ${captionLen}）`);
    }

    if (variant.platform === 'kuaishou' && captionLen > 100 && captionLen <= spec.captionMaxLength) {
      warnings.push(`快手文案当前 ${captionLen} 字，建议控制在 100 字以内更精炼`);
    }

    // 话题标签校验
    if (variant.platform === 'douyin' || variant.platform === 'bilibili') {
      if (hashtags.length > spec.maxHashtags) {
        errors.push(`${spec.label}话题标签超过最多 ${spec.maxHashtags} 个上限（当前 ${hashtags.length} 个）`);
      } else if (variant.platform === 'douyin' && hashtags.length > 3) {
        warnings.push(`抖音建议保留 1–3 个精准话题标签（当前 ${hashtags.length} 个）`);
      }
    } else if (variant.platform === 'youtube' || variant.platform === 'youtube_shorts') {
      const tagsJoinLen = hashtags.map((t) => `#${t}`).join(' ').length;
      if (tagsJoinLen > 500) {
        errors.push(`${spec.label} 话题标签总长度超过 500 字符上限（当前 ${tagsJoinLen}）`);
      }
    } else if (hashtags.length > spec.maxHashtags) {
      warnings.push(`${spec.label}话题标签建议不超过 ${spec.maxHashtags} 个（当前 ${hashtags.length} 个）`);
    }

    if (hashtags.length === 0) {
      warnings.push(`建议补充 ${spec.recommendedHashtags[0]}–${spec.recommendedHashtags[1]} 个话题标签`);
    }

    // 媒体资产校验
    const videoAsset = assets.find((a) => a.id === variant.videoAssetId)
      ?? assets.find((a) => a.role === 'master_video');
    const coverAsset = assets.find((a) => a.id === variant.coverAssetId);

    if (!videoAsset) {
      errors.push('缺少可用视频文件');
    } else {
      const dur = videoAsset.durationSec;
      if (typeof dur === 'number') {
        if (spec.minDurationSec !== undefined && dur < spec.minDurationSec) {
          errors.push(`${spec.label}要求视频时长至少 ${spec.minDurationSec}s（当前 ${dur}s）`);
        } else if (spec.recommendedMinDurationSec !== undefined && dur < spec.recommendedMinDurationSec) {
          warnings.push(`视频时长不足 ${spec.recommendedMinDurationSec}s（当前 ${dur}s），${spec.label}推荐可能受限`);
        }
        if (dur > spec.maxDurationSec) {
          errors.push(`${spec.label}视频时长不能超过 ${spec.maxDurationSec}s（当前 ${dur}s）`);
        }
      }
      if (videoAsset.width && videoAsset.height) {
        if (variant.platform === 'channels_video' && Math.min(videoAsset.width, videoAsset.height) < 720) {
          warnings.push(`视频号建议最低 720p 分辨率（当前 ${videoAsset.width}×${videoAsset.height}）`);
        }
        if (variant.platform === 'youtube_shorts' && videoAsset.width > videoAsset.height) {
          errors.push(`YouTube Shorts 要求竖屏（9:16）或方形（1:1），当前为横屏 ${videoAsset.width}×${videoAsset.height}`);
        }
        if (variant.platform === 'youtube' && videoAsset.height > videoAsset.width) {
          warnings.push(`YouTube（横屏）推荐 16:9 横屏成片，当前为竖屏 ${videoAsset.width}×${videoAsset.height}（建议改发 YouTube Shorts）`);
        }
      }
    }

    if (!coverAsset) {
      warnings.push(`尚未生成${spec.label}专属 ${spec.recommendedCoverRatio} 封面`);
    } else if (coverAsset.ratio && !spec.acceptedCoverRatios.includes(coverAsset.ratio)) {
      warnings.push(`当前封面比例 ${coverAsset.ratio}，建议重裁为 ${spec.recommendedCoverRatio}`);
    }

    return {
      passed: errors.length === 0,
      errors,
      warnings,
    };
  }

  recomputePackStatuses(pack: PublishPack): PublishPack {
    for (const variant of pack.variants) {
      variant.validation = this.validateVariant(variant, pack.masterAssets);
      if (pack.explainer) {
        const { errors } = variant.validation;
        if (!pack.masterAssets.some(a => a.role === 'cover' && a.id === variant.coverAssetId)) {
          errors.push('请先生成口播封面');
        }
        if (!variant.caption.trim()) errors.push('请填写发布正文');
        variant.validation.passed = errors.length === 0;
      }
      if (variant.status === 'draft' || variant.status === 'ready') {
        variant.status = variant.validation.passed ? 'ready' : 'draft';
      }
    }
    const variants = pack.variants;
    const isPublished = (v: PublishPlatformVariant) =>
      v.status === 'published_manual' || v.status === 'published_api';

    if (variants.length > 0 && variants.every(isPublished)) {
      pack.status = 'completed';
    } else if (variants.some(isPublished)) {
      pack.status = 'partially_done';
    } else if (variants.some((v) => v.status === 'scheduled' || v.status === 'reminded')) {
      pack.status = 'scheduled';
    } else if (variants.length > 0 && variants.every((v) => v.validation.passed)) {
      pack.status = 'ready';
    } else {
      pack.status = 'draft';
    }
    return pack;
  }

  buildFallbackCopy(
    pack: PublishPack,
    platform: PublishPlatform,
    hint?: string,
  ): { title: string; caption: string; hashtags: string[] } {
    const spec = PLATFORM_SPECS[platform];
    if (pack.source.kind === 'explainer') {
      // 未配置模型时只摘取少量原句。编辑提示和整段口播稿都不应直接变成待发布的正文。
      const clip = (text: string, limit: number) => {
        const chars = [...text];
        return chars.length <= limit ? text : chars.slice(0, limit - 1).join('').trimEnd() + '…';
      };
      const topic = (pack.title || pack.rawMeta.coverTitle || '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim() || '本期解读';
      const keywords = topic.match(/[a-z0-9][a-z0-9.+-]*[a-z0-9]/gi) ?? [];
      const topicTags = keywords.filter(word => /^[a-z0-9]+$/i.test(word) && /[a-z]/i.test(word));
      if (spec.defaultLanguage === 'en') {
        const english = /[\u3400-\u9fff]/.test(topic) ? keywords.join(' ') : topic;
        const subject = clip(english, 65);
        const tags = pack.rawMeta.hashtags.filter((tag) => /^[a-z0-9_]+$/i.test(tag));
        const shorts = platform === 'youtube_shorts';
        const ytLong = platform === 'youtube';
        return {
          title: shorts
            ? (subject ? `A closer look at ${subject}` : 'The idea in brief')
            : ytLong
              ? (subject ? `${subject}: Full Breakdown` : 'Full Breakdown')
              : (subject || 'What stands out?'),
          caption: shorts
            ? `The key points${subject ? ` about ${subject}` : ''}, explained in one short video.`
            : ytLong
              ? `A complete walkthrough${subject ? ` of ${subject}` : ''}, with key takeaways and examples.`
              : `What caught your attention${subject ? ` about ${subject}` : ''}?`,
          hashtags: normalizeHashtags([...(shorts ? ['Shorts'] : []), ...tags, ...topicTags, 'Explained', 'LearnSomethingNew', ...(ytLong ? ['DeepDive'] : ['QuickTake'])], 5),
        };
      }
      const sentences = [...new Set(pack.rawMeta.caption.split(/(?<=[。！？!?])|\n/).map(s => s.trim()).filter(Boolean))];
      const lead = clip(sentences[0] || topic, 80);
      const details = sentences.slice(1, 3).map(s => clip(s, 100));
      const tags = normalizeHashtags([
        ...pack.rawMeta.hashtags, ...topicTags, '知识分享', '涨知识', '科普', '知识解读', '学习笔记',
      ], spec.recommendedHashtags[1]);
      const title = platform === 'douyin' && /[？?]$/.test(lead) && charCount(lead) <= spec.titleMaxLength
        ? lead
        : clip(topic, Math.min(spec.titleMaxLength, 25));
      const shortTitle = spec.titleMinLength && charCount(title) < spec.titleMinLength ? `${title}·本期看点` : title;
      const captions: Partial<Record<PublishPlatform, string>> = {
        channels_video: [lead, details[0]].filter(Boolean).join('\n\n'),
        douyin: title === lead ? details[0] ?? `一起看看「${topic}」。` : lead,
        xiaohongshu: [lead, ...details.map(s => `• ${s}`)].join('\n\n'),
        kuaishou: `${lead}\n你怎么看？`,
        bilibili: [lead, ...details.map((s, index) => `${index + 1}. ${s}`)].join('\n'),
      };
      const body = captions[platform] ?? lead;
      const caption = body === pack.rawMeta.caption.trim() ? `本期聊聊「${topic}」。\n${body}` : body;
      return { title: shortTitle, caption, hashtags: tags };
    }
    const baseTitle = (pack.rawMeta.coverTitle || pack.title || '今日精选视频').replace(/[<>]/g, '').trim();
    const baseCaption = (pack.rawMeta.caption || pack.title || '').trim();
    const baseTags = pack.rawMeta.hashtags.length ? pack.rawMeta.hashtags : (spec.defaultLanguage === 'en'
      ? ['vlog', 'shorts', 'dailyvibe']
      : ['日常记录', '短视频', '推荐']);

    const hintNote = hint?.trim() ? `（${hint.trim()}）` : '';

    if (platform === 'channels_video') {
      let shortTitle = baseTitle.slice(0, 16);
      if (charCount(shortTitle) < 6) {
        shortTitle = `${shortTitle}·日常记录`.slice(0, 16);
      }
      if (charCount(shortTitle) < 6) {
        shortTitle = '今日高光日常时刻分享'.slice(0, 12);
      }
      const caption = `${baseCaption}${hintNote}\n如果觉得这期内容不错，欢迎点赞转发给身边的朋友。`.trim().slice(0, 1000);
      return {
        title: shortTitle,
        caption,
        hashtags: normalizeHashtags(baseTags, 5).slice(0, 5),
      };
    }

    if (platform === 'xiaohongshu') {
      const title = `${baseTitle}`.slice(0, 20);
      const body = `✨ ${baseCaption}${hintNote}\n\n💬 你们觉得这一段怎么样？评论区聊聊～`.slice(0, 880);
      return {
        title,
        caption: body,
        hashtags: normalizeHashtags(baseTags, 5),
      };
    }

    if (platform === 'douyin') {
      return {
        title: baseTitle.slice(0, 30),
        caption: `${baseCaption}${hintNote}`.slice(0, 1000),
        hashtags: normalizeHashtags(baseTags, 3),
      };
    }

    if (platform === 'kuaishou') {
      return {
        title: baseTitle.slice(0, 30),
        caption: `${baseCaption}${hintNote}`.slice(0, 95),
        hashtags: normalizeHashtags(baseTags, 4),
      };
    }

    if (platform === 'bilibili') {
      return {
        title: baseTitle.slice(0, 25),
        caption: `${baseCaption}${hintNote}\n\n喜欢这期视频的话别忘了三连支持一下！`.slice(0, 2000),
        hashtags: normalizeHashtags([...baseTags, '日常vlog', 'AI创作'], 8),
      };
    }

    if (platform === 'youtube') {
      const cleanTitle = (baseTitle || 'Full Breakdown').replace(/[<>]/g, '').slice(0, 100);
      const enCaption = `${baseCaption || cleanTitle}${hintNote}\n\nSubscribe for more deep dives!`.slice(0, 5000);
      return {
        title: cleanTitle,
        caption: enCaption,
        hashtags: normalizeHashtags(baseTags.filter((t) => t.toLowerCase() !== 'shorts'), 6),
      };
    }

    if (platform === 'youtube_shorts') {
      const cleanTitle = (baseTitle || 'Daily Moment').replace(/[<>]/g, '').slice(0, 90);
      const enTitle = `${cleanTitle} #Shorts`.slice(0, 100);
      const enCaption = `${baseCaption || cleanTitle}${hintNote}\n\nSubscribe for more daily clips! #Shorts`.slice(0, 5000);
      return {
        title: enTitle,
        caption: enCaption,
        hashtags: normalizeHashtags(['Shorts', ...baseTags], 5),
      };
    }

    // tiktok
    const ttTitle = baseTitle.slice(0, 80);
    const ttCaption = `${baseCaption || ttTitle}${hintNote}`.slice(0, 1800);
    return {
      title: ttTitle,
      caption: ttCaption,
      hashtags: normalizeHashtags(['fyp', 'foryou', ...baseTags], 5),
    };
  }
}
