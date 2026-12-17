import { BadRequestException, ConflictException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { StudioEngineAdapter } from '../agent/studio-engine.adapter';
import { ExplainerStore } from './explainer.store';
import type { ExplainerProject, LiveLayout, LiveOptions, LiveTake } from './explainer.types';
import { keywords, matchLiveVisuals, WHOLE } from './live-edit';
import { LivePhoneService } from './live-phone';

function options(input: Record<string, unknown>): LiveOptions {
  const on = (key: string) => ![false, '0', 'false'].includes(input?.[key] as string | boolean);
  return { beauty: on('beauty'), cleanup: on('cleanup'), denoise: on('denoise') };
}

function warning(err: unknown) {
  return err instanceof HttpException ? err.message : '后期处理未完成，请稍后重试';
}

function jobTimestamp(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `[${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}]`;
}

function slots(p: ExplainerProject, layout: LiveLayout): string[] {
  if (layout === 'whole') return [WHOLE];
  if (layout !== 'segments') throw new BadRequestException('请选择整条或分段录制');
  return p.segments.filter(s => s.narration.trim()).map(s => s.id);
}

@Injectable()
export class LiveProductionService {
  private readonly active = new Set<string>();

  constructor(
    private readonly store: ExplainerStore,
    private readonly engine: StudioEngineAdapter,
    private readonly phone: LivePhoneService,
  ) {}

  private project(owner: string, id: string, slot?: string) {
    const p = this.store.get(owner, id);
    if (p.productionMode !== 'live') throw new BadRequestException('请先切换到真人轻录制并保存');
    if (slot !== undefined && slot !== WHOLE && !p.segments.some(s => s.id === slot)) {
      throw new NotFoundException('找不到录制段落');
    }
    return p;
  }

  private async exclusive<T>(id: string, run: () => Promise<T>): Promise<T> {
    if (this.active.has(id)) throw new ConflictException('正在处理这个项目，请等当前任务结束');
    this.active.add(id);
    try { return await run(); } finally { this.active.delete(id); }
  }

  private unchanged(p: ExplainerProject) {
    if (!isDeepStrictEqual(this.store.get(p.owner, p.id), p)) {
      throw new ConflictException('处理期间项目已更新，未覆盖改动，请刷新后重试');
    }
  }

  openPhone(owner: string, id: string, input: Record<string, unknown>) {
    const slot = String(input?.slot || '');
    const p = this.project(owner, id, slot);
    const segs = p.segments.filter(s => slot === WHOLE || s.id === slot);
    return this.phone.open(owner, id, {
      title: p.title,
      cards: segs.map(s => ({
        label: s.label, narration: s.narration, keywords: keywords(s),
        media: s.brollAsset ? s.brollKind : undefined,
      })),
      readMedia: async index => {
        this.unchanged(p);
        const name = segs[index]?.brollAsset;
        if (!name || !/^seg_[\w-]{1,32}_broll\.(png|mp4)$/.test(name)) throw new NotFoundException();
        const r = await this.engine.explainerMedia(owner, id, name, AbortSignal.timeout(60_000));
        if (!r.body) throw new NotFoundException();
        return { body: Readable.fromWeb(r.body), type: name.endsWith('.png') ? 'image/png' : 'video/mp4' };
      },
      upload: async (body, mime) => {
        this.unchanged(p);
        return this.record(owner, id, slot, input, { body, mime });
      },
    });
  }

  record(owner: string, id: string, slot: string, input: Record<string, unknown>, file?: { body: Buffer; mime: string }) {
    return this.exclusive(id, async () => {
      const p = this.project(owner, id, slot);
      const layout = slot === WHOLE ? 'whole' : 'segments';
      const previous = p.live?.takes[slot];
      if (file && (!Buffer.isBuffer(file.body) || !file.body.length || file.body.length > 256 * 1024 * 1024)) {
        throw new BadRequestException('请上传 256 MB 以内的录制视频');
      }
      const sourceAsset = file ? await this.engine.saveLiveSource(owner, id, file.body, file.mime) : previous?.sourceAsset;
      if (!sourceAsset) throw new BadRequestException('找不到可重新处理的原片');
      const flags = options(input);
      const hint = p.segments.filter(s => slot === WHOLE || s.id === slot)
        .flatMap(s => keywords(s)).join('、').slice(0, 200);
      const slotLabel = slot === WHOLE ? '整条' : (p.segments.find(s => s.id === slot)?.label || slot);
      const job = await this.engine.startExternalJob?.({
        kind: 'explainer-live',
        title: `${p.title} · 轻录制后期（${slotLabel}）`,
        argv: ['explainer-live', id, slot],
        project: `explainer:${owner}:${id}:live`,
        queue: 'local',
        lines: [`${jobTimestamp()} 轻录制：开始后期处理（${slotLabel}）`],
      });
      let take: LiveTake;
      try {
        const edit = await this.engine.processLiveTake(owner, id, { sourceAsset, hint, ...flags });
        if (job?.id) {
          await this.engine.updateExternalJob?.(job.id, {
            stage: '后期处理',
            status: 'succeeded',
            lines: [`${jobTimestamp()} 轻录制：后期处理完成（${edit.durationSec}s · 精简 ${edit.removedCount} 处）`],
          });
        }
        take = { ...edit, sourceAsset, ...flags };
        take.matches = matchLiveVisuals(take, p.segments, slot);
      } catch (err) {
        if (job?.id) {
          await this.engine.updateExternalJob?.(job.id, {
            stage: '后期处理',
            status: 'failed',
            lines: [`${jobTimestamp()} 轻录制：后期处理失败（${warning(err)}）`],
          });
        }
        this.unchanged(p);
        // 失败的重录不能替换可用版本。首次录制则留存原片，允许重试。
        if (previous?.asset) throw new BadRequestException(warning(err) + '。已保留上次录制。');
        take = { ...flags, sourceAsset, asset: '', durationSec: 0, transcript: '', cues: [],
          removedCount: 0, removedSec: 0, error: warning(err) };
      }
      this.unchanged(p);
      const takes = { ...p.live?.takes, [slot]: take };
      const saved = this.store.save(owner, { ...p, live: { layout, takes } });
      if (take.error) return { project: saved, warning: take.error };
      if (!slots(saved, layout).every(key => takes[key]?.asset)) return { project: saved };
      try {
        return await this.compose(saved, layout);
      } catch (err) {
        if (err instanceof ConflictException) throw err;
        return { project: this.store.get(owner, id), warning: '录制已保存，成片合成失败。' + warning(err) };
      }
    });
  }

  render(owner: string, id: string, layout: LiveLayout) {
    return this.exclusive(id, () => this.compose(this.project(owner, id), layout));
  }

  private async compose(p: ExplainerProject, layout: LiveLayout) {
    const keys = slots(p, layout);
    const takes = { ...p.live?.takes };
    if (!keys.length || keys.some(key => !takes[key]?.asset)) throw new BadRequestException('请先录完需要的片段');
    for (const key of keys) {
      takes[key] = { ...takes[key], matches: matchLiveVisuals(takes[key], p.segments, key) };
    }
    const job = await this.engine.startExternalJob?.({
      kind: 'explainer-live',
      title: `${p.title} · 轻录制合成成片`,
      argv: ['explainer-live', p.id, 'render', layout],
      project: `explainer:${p.owner}:${p.id}:live`,
      queue: 'local',
      lines: [`${jobTimestamp()} 轻录制：开始合成成片（${layout === 'whole' ? '整条' : `${keys.length} 段`}）`],
    });
    let result: { filmAsset: string; filmDurationSec: number };
    try {
      result = await this.engine.renderLiveFilm(p.owner, p.id, p.aspectRatio || '9:16', keys.map(k => takes[k]));
    } catch (err) {
      if (job?.id) {
        await this.engine.updateExternalJob?.(job.id, {
          stage: '合成成片',
          status: 'failed',
          lines: [`${jobTimestamp()} 轻录制：合成成片失败（${warning(err)}）`],
        });
      }
      throw err;
    }
    if (job?.id) {
      const durationText = typeof result.filmDurationSec === 'number' ? `（${result.filmDurationSec}s）` : '';
      await this.engine.updateExternalJob?.(job.id, {
        stage: '合成成片',
        status: 'succeeded',
        lines: [`${jobTimestamp()} 轻录制：合成成片完成${durationText}`],
      });
    }
    this.unchanged(p);
    return { project: this.store.save(p.owner, { ...p, live: { layout, takes, ...result } }) };
  }
}
