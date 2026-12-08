import { Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type DanceTrack = 'a';
export type DanceAudioMode = 'reference' | 'none';
export type DanceOrientation = 'video' | 'image';

export interface DanceReferenceInfo {
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  warnings?: string[];
  uploadedAt: string;
}

export interface DanceFrameOptions {
  useReferenceFirst: boolean;
  usePortrait: boolean;
  useScene: boolean;
  useOutfit: boolean;
}

export interface DanceProject {
  id: string;
  title: string;
  characterId: string;
  characterName: string;
  sceneId?: string;
  motionModel: string;
  characterOrientation: DanceOrientation;
  keepAudio: DanceAudioMode;
  framePromptA: string;
  frameOutfitId?: string;
  frameOptions?: DanceFrameOptions;
  motionPrompt: string;
  coverTitle: string;
  coverSubtitle: string;
  publishCopy?: string;
  publishCopyEn?: string;
  reference?: DanceReferenceInfo;
  jobs: {
    frameA?: string;
    motionA?: string;
    compose?: string;
  };
  createdAt: string;
  updatedAt: string;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const SCOPE = /^(local|[0-9a-f]{64})$/;

function normalizeProject(raw: DanceProject & Record<string, unknown>): DanceProject {
  const jobs = raw.jobs ?? {};
  const reference = raw.reference
    ? {
        durationSec: raw.reference.durationSec,
        width: raw.reference.width,
        height: raw.reference.height,
        fps: raw.reference.fps,
        hasAudio: raw.reference.hasAudio,
        ...(Array.isArray(raw.reference.warnings) && { warnings: raw.reference.warnings }),
        uploadedAt: raw.reference.uploadedAt,
      }
    : undefined;
  const frameOptionsRaw = raw.frameOptions as Partial<DanceFrameOptions> | undefined;
  const frameOptions = frameOptionsRaw && typeof frameOptionsRaw === 'object'
    ? {
        useReferenceFirst: Boolean(frameOptionsRaw.useReferenceFirst),
        usePortrait: Boolean(frameOptionsRaw.usePortrait),
        useScene: Boolean(frameOptionsRaw.useScene),
        useOutfit: Boolean(frameOptionsRaw.useOutfit),
      }
    : undefined;
  return {
    id: raw.id,
    title: raw.title,
    characterId: raw.characterId,
    characterName: raw.characterName,
    ...(raw.sceneId && { sceneId: raw.sceneId }),
    motionModel: raw.motionModel,
    characterOrientation: raw.characterOrientation,
    keepAudio: raw.keepAudio,
    framePromptA: raw.framePromptA,
    ...(typeof raw.frameOutfitId === 'string' && raw.frameOutfitId && { frameOutfitId: raw.frameOutfitId }),
    ...(frameOptions && { frameOptions }),
    motionPrompt: raw.motionPrompt,
    coverTitle: raw.coverTitle,
    coverSubtitle: raw.coverSubtitle,
    ...(typeof raw.publishCopy === 'string' && raw.publishCopy.trim() && {
      publishCopy: raw.publishCopy.replace(/\r\n/g, '\n').trim().slice(0, 2000),
    }),
    ...(typeof raw.publishCopyEn === 'string' && raw.publishCopyEn.trim() && {
      publishCopyEn: raw.publishCopyEn.replace(/\r\n/g, '\n').trim().slice(0, 2000),
    }),
    ...(reference && { reference }),
    jobs: {
      ...(jobs.frameA && { frameA: jobs.frameA }),
      ...(jobs.motionA && { motionA: jobs.motionA }),
      ...(jobs.compose && { compose: jobs.compose }),
    },
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

@Injectable()
export class DanceCloneStore {
  private readonly root: string;

  constructor(config: ConfigService) {
    this.root = config.get<string>('DANCE_DATA_DIR') || join(config.get<string>('RUN_DATA_DIR') || 'data/runs', 'dance');
  }

  list(scope: string): DanceProject[] {
    this.checkScope(scope);
    const dir = join(this.root, scope);
    return entries(dir)
      .filter((name) => name.endsWith('.json') && UUID.test(name.slice(0, -5)))
      .map((name) => read<DanceProject & Record<string, unknown>>(join(dir, name)))
      .filter((item): item is DanceProject & Record<string, unknown> => Boolean(item))
      .map(normalizeProject)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(scope: string, id: string): DanceProject {
    const project = read<DanceProject & Record<string, unknown>>(this.projectPath(scope, id));
    if (!project) throw new NotFoundException('找不到动作复刻项目');
    return normalizeProject(project);
  }

  create(
    scope: string,
    input: Omit<DanceProject, 'id' | 'createdAt' | 'updatedAt' | 'jobs'>,
  ): DanceProject {
    this.checkScope(scope);
    const now = new Date().toISOString();
    const project: DanceProject = {
      ...input,
      id: randomUUID(),
      jobs: {},
      createdAt: now,
      updatedAt: now,
    };
    this.save(scope, project);
    return project;
  }

  save(scope: string, project: DanceProject): DanceProject {
    const clean = normalizeProject({ ...project, updatedAt: new Date().toISOString() } as DanceProject & Record<string, unknown>);
    write(this.projectPath(scope, clean.id), clean);
    return clean;
  }

  remove(scope: string, id: string) {
    const file = this.projectPath(scope, id);
    if (!read<DanceProject>(file)) throw new NotFoundException('找不到动作复刻项目');
    rmSync(file, { force: true });
    return { deleted: true };
  }

  private checkScope(scope: string) {
    if (!SCOPE.test(scope)) throw new NotFoundException();
  }

  private projectPath(scope: string, id: string) {
    this.checkScope(scope);
    if (!UUID.test(id)) throw new NotFoundException('找不到动作复刻项目');
    return join(this.root, scope, `${id}.json`);
  }
}

function entries(dir: string) {
  try { return readdirSync(dir); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}

function read<T>(file: string): T | undefined {
  try { return JSON.parse(readFileSync(file, 'utf8')) as T; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

function write(file: string, data: unknown) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}
