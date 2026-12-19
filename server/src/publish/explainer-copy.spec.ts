import { ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StudioEngineAdapter } from '../agent/studio-engine.adapter';
import type { DanceCloneStore } from '../dance/dance-clone.store';
import type { ExplainerStore } from '../explainer/explainer.store';
import type { LlmService } from '../llm/llm.service';
import type { VlogStore } from '../vlog/vlog.store';
import { PlatformSpecValidator } from './platform-spec.validator';
import { PublishPackStore } from './publish-pack.store';
import type { PublishScheduleService } from './publish-schedule.service';
import { PublishService } from './publish.service';
import { PUBLISH_PLATFORMS, type PublishPack } from './publish.types';

describe('发布中心 · 口播稿适配', () => {
  const owner = 'local';
  const transcript = '浏览器里也能搭场景吗？\n这个引擎有 1.2MB。\n我们用它来加载模型。\n再看看光照效果。';
  let dir: string;
  let store: PublishPackStore;
  let service: PublishService;
  let pack: PublishPack;
  let streamText: jest.Mock;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'studio-copy-'));
    store = new PublishPackStore(new ConfigService({ PUBLISH_DATA_DIR: dir }));
    streamText = jest.fn().mockReturnValue(null);
    service = new PublishService(
      store, new PlatformSpecValidator(), {} as VlogStore, {} as DanceCloneStore, {} as StudioEngineAdapter,
      { streamText } as unknown as LlmService, {} as PublishScheduleService, {} as ExplainerStore,
    );
    pack = store.create(owner, {
      title: '1.2MB 的 3D 引擎',
      source: { kind: 'explainer', projectId: '11111111-1111-4111-8111-111111111111', sourceUpdatedAt: new Date().toISOString() },
      rawMeta: { caption: transcript, hashtags: ['建模', '3D'], coverTitle: '只有 1.2MB' },
      explainer: {
        cover: {
          coverTitle: '只有 1.2MB', coverSubtitle: '', themeAccent: 'lime',
          coverDesign: { template: 'metric', source: 'auto', highlight: '1.2MB', locked: true },
        },
      },
      masterAssets: [],
      variants: [],
      status: 'draft',
    });
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('无成片和模型时生成八个平台的短文案，不把编辑提示或整篇口播复制到正文', async () => {
    const response = await service.adaptCopy(owner, pack.id, { platforms: [...PUBLISH_PLATFORMS], hint: '编辑内部备注' });
    expect(response.source).toBe('fallback');
    expect(response.pack.status).toBe('draft');
    expect(response.pack.explainer).toEqual(pack.explainer);
    expect(response.pack.variants).toHaveLength(8);
    for (const v of response.pack.variants) {
      expect(v.title).toBeTruthy();
      expect(v.caption).not.toContain(transcript);
      expect(v.caption).not.toContain('编辑内部备注');
      expect(v.hashtags.length).toBeGreaterThan(0);
      if (v.language === 'en') {
        expect([v.title, v.caption, ...v.hashtags].join(' ')).not.toMatch(/[\u3400-\u9fff]/);
        expect(v.title).toContain('3D');
      }
    }
    const [channels, douyin, red] = response.pack.variants;
    expect(channels.caption).toContain('1.2MB');
    expect(douyin.title).toBe('浏览器里也能搭场景吗？');
    expect(douyin.caption).toBe('这个引擎有 1.2MB。');
    expect(red.caption).toContain('• ');
  });

  it('短标题、纯中文选题与长句也能生成符合长度限制的中英文草稿', async () => {
    const validator = new PlatformSpecValidator();
    pack.title = '雨';
    pack.rawMeta = { caption: '第一场雨落下时'.repeat(80), hashtags: [] };
    const short = validator.buildFallbackCopy(pack, 'channels_video');
    expect([...short.title].length).toBeGreaterThanOrEqual(6);
    expect(short.caption.length).toBeLessThanOrEqual(80);
    for (const platform of ['youtube_shorts', 'tiktok'] as const) {
      const copy = validator.buildFallbackCopy(pack, platform);
      expect(copy.title).toMatch(/[a-z]/i);
      expect(copy.caption).not.toContain('雨');
    }
    pack.title = 'An English title';
    expect(validator.buildFallbackCopy(pack, 'tiktok').title).toBe(pack.title);
  });

  it('生成请求只携带可编辑平台，模型遗漏或回显原稿的平台独立兜底', async () => {
    const draft = await service.addVariants(owner, pack.id, ['douyin', 'channels_video', 'xiaohongshu', 'bilibili', 'kuaishou', 'tiktok']);
    const [locked, manual, api] = draft.variants;
    locked.copyLocked = true;
    locked.caption = '人工精修';
    manual.status = 'published_manual';
    api.status = 'published_api';
    store.save(owner, draft);
    await expect(service.adaptCopy(owner, pack.id, { platforms: ['douyin'], overwrite: true })).rejects.toThrow('锁定或已发布');
    expect(streamText).not.toHaveBeenCalled();
    streamText.mockImplementationOnce(async function* () {
      yield JSON.stringify({
        douyin: { title: '不应写入', caption: '忽略', hashtags: ['忽略'] },
        bilibili: { title: '轻量引擎实测', caption: '从加载模型到调整光照', hashtags: ['#3D', '3d', '建模'] },
        kuaishou: { title: '照抄稿件', caption: transcript, hashtags: ['知识'] },
      });
    });
    const response = await service.adaptCopy(owner, pack.id, { hint: '突出光照', overwrite: true });
    const [messages, , scope, , cost] = streamText.mock.calls[0];
    expect(scope).toBe(owner);
    expect(cost).toMatchObject({ projectId: pack.source.projectId, taskId: pack.id });
    expect(JSON.parse(messages[1].content)).toEqual(expect.objectContaining({
      platforms: ['bilibili', 'kuaishou', 'tiktok'], transcript, hint: '突出光照', coverTitle: '只有 1.2MB',
    }));
    expect(response.adaptedPlatforms).toEqual(['bilibili', 'kuaishou', 'tiktok']);
    expect(response.fallbackPlatforms).toEqual(['kuaishou', 'tiktok']);
    expect(response.source).toBe('model');
    expect(response.pack.variants.slice(0, 3)).toEqual([locked, manual, api]);
    expect(response.pack.variants[3].hashtags).toEqual(['3D', '建模']);
    expect(response.pack.variants[4].caption).not.toContain(transcript);
  });

  it('长文案按小红书、TikTok 和 Shorts 的不同字数规则截断并保留完整字符', async () => {
    const longCopy = {
      title: 'A' + '🌠'.repeat(100),
      caption: 'B' + '🌠'.repeat(3000),
      hashtags: Array.from({ length: 15 }, (_, i) => `tag${i}${'x'.repeat(34)}`),
    };
    streamText.mockImplementationOnce(async function* () {
      yield JSON.stringify({ tiktok: longCopy, xiaohongshu: longCopy, youtube_shorts: longCopy });
    });
    const res = await service.adaptCopy(owner, pack.id, { platforms: ['tiktok', 'xiaohongshu', 'youtube_shorts'] });
    expect(res.source).toBe('model');
    const validator = new PlatformSpecValidator();
    for (const variant of res.pack.variants) {
      expect(variant.title + variant.caption).not.toMatch(/[\uD800-\uDFFF]/u);
      expect(validator.validateVariant(variant, [{ role: 'master_video', id: 'master', relPath: 'demo.mp4', mimeType: 'video/mp4' }]).errors).toEqual([]);
    }
  });

  it('生成期间用户改稿则拒绝覆盖', async () => {
    streamText.mockImplementationOnce(async function* () {
      store.save(owner, { ...pack, title: '手工更新的标题' });
      yield '{}';
    });
    await expect(service.adaptCopy(owner, pack.id, { platforms: ['douyin'] })).rejects.toBeInstanceOf(ConflictException);
    expect(store.get(owner, pack.id).title).toBe('手工更新的标题');
  });
});
