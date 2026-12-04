import { Inject, Injectable, Optional } from '@nestjs/common';
import { ENGINE_ADAPTER, EngineAdapter } from '../../agent/engine-port';
import { RunFinish, RunInput, RunStore, RunView } from '../../agent/run-store';
import { LoopResult, runToolLoop, Tool, ToolLoopError, ToolTrace } from '../../agent/tool-loop';
import { LlmService } from '../../llm/llm.service';
import { modelOwner } from '../../llm/model-settings';
import { bagWithInput, createDramaTools, DramaBag } from './drama.tools';

export interface RunResultBody {
  file: string;
  shotCount: number;
  job: RunView['job'];
  storyboard: NonNullable<RunView['storyboard']>;
}

export const RUN_TOOLS = Symbol('RUN_TOOLS');

type Send = (event: string, data: unknown) => void;

/**
 * 把一次 run 跑完一轮 drama 计划。
 * 故事正文只留在 store 的执行期副本里；发出去的 tool 事件只有工具名和一句摘要。
 */
@Injectable()
export class DramaRunService {
  constructor(
    private readonly store: RunStore,
    private readonly llm: LlmService,
    @Inject(ENGINE_ADAPTER) private readonly engine: EngineAdapter,
    /** 测试替换计划。生产不注册这个 token，走 createDramaTools。 */
    @Optional() @Inject(RUN_TOOLS) private readonly toolsOverride?: Array<Tool<DramaBag>>,
  ) {}

  create(input: RunInput): RunView {
    return this.store.create(input);
  }

  get(id: string): RunView | undefined {
    return this.store.get(id);
  }

  /**
   * 调用前必须已经 tryStart。成功时返回要写进 `result` 事件的产物；
   * 中途保存已完成的拆分镜；仅服务关闭会中止，重启后从这份分镜续跑。
   */
  async execute(id: string, send: Send, signal: AbortSignal): Promise<RunResultBody | void> {
    const input = this.store.readInput(id);
    if (!input) throw new ToolLoopError('internal_error');

    send('status', { status: 'running' });
    const bag = bagWithInput(input);
    bag.storyboard = this.store.get(id)?.storyboard ?? undefined;
    const trace: ToolTrace[] = [];
    let outcome: LoopResult;
    try {
      outcome = await runToolLoop(this.toolsOverride ?? createDramaTools(this.llm, this.engine, modelOwner(this.store.owner(id))), {
        signal,
        bag,
        emit: (event) => {
          send('tool', event);
          if (event.phase === 'end' && event.ok !== undefined && event.summary !== undefined) {
            trace.push({ name: event.name, ok: event.ok, summary: event.summary });
            this.store.noteTools(id, trace, bag.storyboard);
          }
        },
      });
    } catch (error) {
      const code = error instanceof ToolLoopError ? error.code : 'internal_error';
      if (signal.aborted) return;
      this.persist(id, trace, bag, 'failed', code);
      throw error instanceof ToolLoopError ? error : new ToolLoopError(code);
    }

    if (!outcome.ok) {
      const code = outcome.errorCode ?? 'internal_error';
      if (signal.aborted) return;
      this.persist(id, outcome.tools, bag, 'failed', code);
      throw new ToolLoopError(code);
    }

    if (!bag.storyboard || !bag.handoff) {
      this.persist(id, outcome.tools, bag, 'failed', 'internal_error');
      throw new ToolLoopError('internal_error');
    }
    this.persist(id, outcome.tools, bag, 'succeeded');
    return {
      file: bag.handoff.file,
      shotCount: bag.handoff.shotCount,
      job: bag.handoff.job,
      storyboard: bag.storyboard,
    };
  }

  private persist(
    id: string,
    tools: ToolTrace[],
    bag: DramaBag,
    status: RunFinish['status'],
    errorCode?: string,
  ): void {
    this.store.finish(id, {
      status,
      tools,
      errorCode,
      storyboard: bag.storyboard,
      job: bag.handoff?.job ?? null,
      file: bag.handoff?.file,
    });
  }
}
