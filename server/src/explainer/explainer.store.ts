import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { editInputs, invalidateFilm } from './live-edit';
import { FLOW_STUDIO_PREVIEW_ASSET } from './flow-studio';
import { longFormScriptIssue } from './long-form';
import type { ExplainerProject } from './explainer.types';

export const EXPLAINER_PROJECT_LIMIT = 120;
export const SAFE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const LOCAL_VOICE_ID = /^[0-9a-f]{32}$/;
type FlowVoiceBinding = { voiceId: string; version: string };

@Injectable()
export class ExplainerStore {
  private get dir() {
    return process.env.EXPLAINER_DATA_DIR || 'data/explainer';
  }

  private fileOf(owner: string): string {
    if (!/^(local|[a-f0-9]{64})$/.test(owner)) throw new NotFoundException();
    return join(this.dir, `${owner}.json`);
  }

  private load(owner: string): ExplainerProject[] {
    try {
      const parsed = JSON.parse(readFileSync(this.fileOf(owner), 'utf8'));
      return Array.isArray(parsed) ? (parsed as ExplainerProject[]) : [];
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      return [];
    }
  }

  private write(file: string, data: unknown) {
    mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, file);
  }

  localFlowVoice(): FlowVoiceBinding | null {
    try {
      const binding = JSON.parse(readFileSync(join(this.dir, 'flow-voice-default.json'), 'utf8'));
      if (binding === null) return null;
      if (typeof binding.voiceId === 'string' && LOCAL_VOICE_ID.test(binding.voiceId) &&
          typeof binding.version === 'string' && /^[0-9a-f]{64}$/.test(binding.version)) return binding;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    }
    throw new BadRequestException('本机 Flow 默认音色设置无法读取，请重新固定或清除默认音色');
  }

  saveLocalFlowVoice(binding: FlowVoiceBinding | null) {
    this.write(join(this.dir, 'flow-voice-default.json'), binding);
  }

  list(owner: string): ExplainerProject[] {
    return this.load(owner).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(owner: string, id: string): ExplainerProject {
    if (!SAFE_ID.test(id)) throw new NotFoundException('找不到该口播项目');
    const found = this.load(owner).find((p) => p.id === id);
    if (!found) throw new NotFoundException('找不到该口播项目');
    return found;
  }

  save(owner: string, project: ExplainerProject): ExplainerProject {
    if (!SAFE_ID.test(project.id)) throw new NotFoundException('无效的口播项目 ID');
    const all = this.load(owner);
    const updated: ExplainerProject = { ...project, owner, updatedAt: new Date().toISOString() };
    if (updated.previewAsset !== FLOW_STUDIO_PREVIEW_ASSET) {
      delete updated.flowTimeline;
      delete updated.presenterDurationSec;
    }
    const issue = longFormScriptIssue(updated);
    if (issue) updated.longFormIssue = issue;
    else delete updated.longFormIssue;
    const previous = all.find(p => p.id === project.id);
    if (updated.live && previous?.live && !isDeepStrictEqual(editInputs(previous), editInputs(updated))) {
      updated.live = invalidateFilm(updated.live);
    }
    const next = [updated, ...all.filter((p) => p.id !== project.id)].slice(0, EXPLAINER_PROJECT_LIMIT);
    this.write(this.fileOf(owner), next);
    return updated;
  }

  remove(owner: string, id: string): boolean {
    if (!SAFE_ID.test(id)) throw new NotFoundException('找不到该口播项目');
    const all = this.load(owner);
    if (!all.some((p) => p.id === id)) return false;
    this.write(this.fileOf(owner), all.filter((p) => p.id !== id));
    return true;
  }
}
