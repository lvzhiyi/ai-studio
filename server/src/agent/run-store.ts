import { ConflictException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EngineJobRef, EngineStep, EngineStoryboard, storyboardFileName } from './engine-port';
import { ToolTrace } from './tool-loop';

export interface RunInput {
  story: string;
  characters: Array<{ name: string; appearance?: string; outfit?: string; personality?: string }>;
  title: string;
  file: string;
  step?: EngineStep;
  requestId?: string;
}

export interface RunView {
  id: string;
  status: 'created' | 'running' | 'succeeded' | 'failed';
  createdAt: string;
  updatedAt: string;
  title: string;
  file: string;
  step: EngineStep | null;
  tools: ToolTrace[];
  shotCount: number | null;
  job: EngineJobRef | null;
  errorCode: string | null;
  storyboard: EngineStoryboard | null;
  preview: PreviewRun | null;
}

export interface PreviewRun {
  requestId: string;
  status: 'submitting' | 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  jobId: string | null;
  stage: string | null;
  progress: [number, number] | null;
  errorCode: string | null;
}

interface RunRecord extends RunView {
  owner?: string;
  /** 原文只留到拆分镜成功，不进查询响应。失败时保留供用户重试。 */
  story: string;
  characters: RunInput['characters'];
  jobRequestId?: string;
}

export interface RunFinish {
  status: 'succeeded' | 'failed';
  tools: ToolTrace[];
  errorCode?: string;
  storyboard?: EngineStoryboard;
  job?: EngineJobRef | null;
  file?: string;
}

/** 单进程写入。每个运行用独立文件，原子替换避免重启读到半份记录。 */
@Injectable()
export class RunStore {
  private readonly runs = new Map<string, RunRecord>();
  private readonly editing = new Set<string>();
  private readonly dir?: string;

  constructor(@Optional() config?: ConfigService) {
    if (!config) return;
    const dir = config.get<string>('RUN_DATA_DIR', 'data/runs');
    if (dir === '') return; // 测试显式关闭写盘
    this.dir = dir;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(this.dir).filter((name) => name.endsWith('.json'))) {
      const run = JSON.parse(readFileSync(join(this.dir, name), 'utf8')) as RunRecord;
      if (run.status === 'running') run.status = 'created';
      this.runs.set(run.id, run);
    }
  }

  create(input: RunInput, id: string = randomUUID(), owner?: string): RunView {
    const existing = this.runs.get(id);
    if (existing) {
      if (existing.owner !== owner) throw new NotFoundException();
      return this.view(existing);
    }
    const now = new Date().toISOString();
    const file = storyboardFileName(input.file) ?? `agent-run-${id}.json`;
    const run: RunRecord = {
      id,
      owner,
      status: 'created',
      createdAt: now,
      updatedAt: now,
      title: input.title,
      file,
      step: input.step ?? null,
      tools: [],
      shotCount: null,
      job: null,
      errorCode: null,
      storyboard: null,
      preview: null,
      story: input.story,
      characters: input.characters,
      jobRequestId: input.step ? randomUUID() : undefined,
    };
    return this.save(run);
  }

  get(id: string): RunView | undefined {
    const run = this.runs.get(id);
    return run ? this.view(run) : undefined;
  }

  owned(id: string, owner: string | undefined): RunView | undefined {
    const run = this.runs.get(id);
    return run && run.owner === owner ? this.view(run) : undefined;
  }

  projects(owner: string): RunView[] {
    return [...this.runs.values()].filter((run) => run.owner === owner && run.status === 'succeeded').map((run) => this.view(run));
  }

  /** 同步把 created 改成 running。重复调用返回 conflict，避免两条 SSE 同时跑一轮循环。 */
  tryStart(id: string): 'missing' | 'conflict' | 'started' {
    const run = this.runs.get(id);
    if (!run) return 'missing';
    if (run.status !== 'created') return 'conflict';
    this.save({ ...run, status: 'running' });
    return 'started';
  }

  readInput(id: string): RunInput | undefined {
    const run = this.runs.get(id);
    if (!run) return undefined;
    return {
      story: run.story,
      characters: run.characters,
      title: run.title,
      file: run.file,
      step: run.step ?? undefined,
      requestId: run.jobRequestId,
    };
  }

  owner(id: string): string | undefined {
    return this.runs.get(id)?.owner;
  }

  noteTools(id: string, tools: ToolTrace[], storyboard?: EngineStoryboard): void {
    const run = this.runs.get(id);
    if (!run) return;
    this.save({ ...run, tools, storyboard: storyboard ?? run.storyboard });
  }

  finish(id: string, patch: RunFinish): void {
    const run = this.runs.get(id);
    if (!run) return;
    this.save({ ...run, status: patch.status, tools: patch.tools, errorCode: patch.errorCode ?? null,
      storyboard: patch.storyboard ?? run.storyboard, shotCount: patch.storyboard?.shots.length ?? null,
      job: patch.job ?? null, file: patch.file ?? run.file,
      ...(patch.status === 'succeeded' ? { story: '', characters: [] } : {}),
    });
  }

  pending(): RunView[] {
    return [...this.runs.values()]
      .filter((run) => run.status === 'created' || (run.preview && ['submitting', 'queued', 'running'].includes(run.preview.status)))
      .map((run) => this.view(run));
  }

  retryDraft(id: string, retryOf: string): void {
    const run = this.runs.get(id);
    if (run?.status === 'failed' && run.updatedAt === retryOf) {
      this.save({ ...run, status: 'created', errorCode: null, tools: [] });
    }
  }

  requestPreview(id: string, retryOf?: string): RunView {
    const run = this.runs.get(id)!;
    if (this.editing.has(id)) throw new ConflictException('分镜正在保存，请稍后确认');
    if (run.status !== 'succeeded' || run.step || run.file !== `agent-run-${id}.json`) throw new ConflictException();
    const current = run.preview;
    if (current && !(current.requestId === retryOf && ['failed', 'cancelled'].includes(current.status))) {
      return this.view(run);
    }
    return this.save({ ...run, preview: { requestId: randomUUID(), status: 'submitting', jobId: null,
      stage: null, progress: null, errorCode: null } });
  }

  async edit<T>(id: string, write: () => Promise<T>): Promise<T> {
    return this.mutate(id, async () => {
      const result = await write();
      const run = this.runs.get(id)!;
      if (run.preview) this.save({ ...run, preview: null });
      return result;
    });
  }

  async remove(id: string, purge: () => Promise<unknown>): Promise<void> {
    await this.mutate(id, async () => {
      await purge();
      if (this.dir) {
        rmSync(join(this.dir, `${id}.json.tmp`), { force: true });
        rmSync(join(this.dir, `${id}.json`), { force: true });
      }
      this.runs.delete(id);
    });
  }

  private async mutate<T>(id: string, write: () => Promise<T>): Promise<T> {
    const run = this.runs.get(id);
    if (!run) throw new NotFoundException();
    if (this.editing.has(id) || (run.preview && ['submitting', 'queued', 'running'].includes(run.preview.status))) {
      throw new ConflictException('请等待项目任务结束后再操作');
    }
    this.editing.add(id);
    try { return await write(); }
    finally { this.editing.delete(id); }
  }

  updatePreview(id: string, preview: PreviewRun): RunView {
    const run = this.runs.get(id)!;
    if (run.preview?.requestId !== preview.requestId || JSON.stringify(run.preview) === JSON.stringify(preview)) {
      return this.view(run);
    }
    return this.save({ ...run, preview });
  }

  private save(record: RunRecord): RunView {
    const run = { ...record, updatedAt: new Date(Math.max(Date.now(), Date.parse(record.updatedAt) + 1)).toISOString() };
    if (this.dir) {
      const target = join(this.dir, `${run.id}.json`);
      writeFileSync(`${target}.tmp`, JSON.stringify(run), { mode: 0o600 });
      renameSync(`${target}.tmp`, target);
    }
    this.runs.set(run.id, run);
    return this.view(run);
  }

  private view(run: RunRecord): RunView {
    return {
      id: run.id,
      status: run.status,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      title: run.title,
      file: run.file,
      step: run.step,
      tools: run.tools.map((tool) => ({ ...tool })),
      shotCount: run.shotCount,
      job: run.job,
      errorCode: run.errorCode,
      storyboard: run.storyboard,
      preview: run.preview,
    };
  }
}
