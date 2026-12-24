/**
 * 统一流程状态机（借鉴 CPHOS/AI_Scoring src/pipeline/states.py）：
 *   三种模式共用同一个状态机，切换模式无需改动业务代码：
 *     - recognize：INIT → LOAD_INPUT → RECOGNIZE → OUTPUT → DONE（只转写）
 *     - judge：    INIT → PARSE_RUBRIC → JUDGE → OUTPUT → DONE（只给已转写文本打分）
 *     - direct：   INIT → LOAD_INPUT → PARSE_RUBRIC → JUDGE → OUTPUT → DONE（直接看图打分）
 *     - full：     INIT → LOAD_INPUT → RECOGNIZE → PARSE_RUBRIC → JUDGE → OUTPUT → DONE（两阶段全流程）
 */

export type PipelineState =
  | 'INIT'
  | 'LOAD_INPUT'
  | 'RECOGNIZE'
  | 'PARSE_RUBRIC'
  | 'JUDGE'
  | 'OUTPUT'
  | 'DONE'
  | 'ERROR'

export type PipelineMode = 'recognize' | 'judge' | 'direct' | 'full'

export const PIPELINE_MODES: readonly PipelineMode[] = ['recognize', 'judge', 'direct', 'full']

export const TRANSITIONS: Record<PipelineMode, Partial<Record<PipelineState, PipelineState>>> = {
  recognize: {
    INIT: 'LOAD_INPUT',
    LOAD_INPUT: 'RECOGNIZE',
    RECOGNIZE: 'OUTPUT',
    OUTPUT: 'DONE',
  },
  judge: {
    INIT: 'PARSE_RUBRIC',
    PARSE_RUBRIC: 'JUDGE',
    JUDGE: 'OUTPUT',
    OUTPUT: 'DONE',
  },
  direct: {
    INIT: 'LOAD_INPUT',
    LOAD_INPUT: 'PARSE_RUBRIC',
    PARSE_RUBRIC: 'JUDGE',
    JUDGE: 'OUTPUT',
    OUTPUT: 'DONE',
  },
  full: {
    INIT: 'LOAD_INPUT',
    LOAD_INPUT: 'RECOGNIZE',
    RECOGNIZE: 'PARSE_RUBRIC',
    PARSE_RUBRIC: 'JUDGE',
    JUDGE: 'OUTPUT',
    OUTPUT: 'DONE',
  },
}

export interface PipelineTraceEntry {
  state: PipelineState
  duration_ms: number
  ok: boolean
  error?: string
}

export interface PipelineRunResult<TContext> {
  mode: PipelineMode
  final_state: PipelineState
  context: TContext
  trace: PipelineTraceEntry[]
  error?: string
}

export type PipelineHandlers<TContext> = Partial<
  Record<Exclude<PipelineState, 'INIT' | 'DONE' | 'ERROR'>, (ctx: TContext) => Promise<void> | void>
>

/** 返回指定模式下的完整状态执行序列（不含 INIT / DONE）。 */
export function getPipelinePlan(mode: PipelineMode): PipelineState[] {
  const table = TRANSITIONS[mode]
  const steps: PipelineState[] = []
  let cur: PipelineState = 'INIT'
  for (let guard = 0; guard < 16; guard++) {
    const next: PipelineState | undefined = table[cur]
    if (!next || next === 'DONE' || next === 'ERROR') break
    steps.push(next)
    cur = next
  }
  return steps
}

/** 按模式状态转移表执行统一状态机。 */
export async function runPipeline<TContext>(
  mode: PipelineMode,
  context: TContext,
  handlers: PipelineHandlers<TContext>,
): Promise<PipelineRunResult<TContext>> {
  const table = TRANSITIONS[mode]
  const trace: PipelineTraceEntry[] = []
  let state: PipelineState = 'INIT'

  for (let guard = 0; guard < 16; guard++) {
    const next: PipelineState | undefined = table[state]
    if (!next) {
      return {
        mode,
        final_state: 'ERROR',
        context,
        trace,
        error: `模式 ${mode} 在状态 ${state} 没有定义下一跳转移`,
      }
    }
    state = next
    if (state === 'DONE') break
    const handler = handlers[state as keyof PipelineHandlers<TContext>]
    const t0 = Date.now()
    try {
      if (handler) await handler(context)
      trace.push({ state, duration_ms: Date.now() - t0, ok: true })
    } catch (e: any) {
      const msg = e?.message ?? String(e)
      trace.push({ state, duration_ms: Date.now() - t0, ok: false, error: msg })
      return { mode, final_state: 'ERROR', context, trace, error: msg }
    }
  }

  return { mode, final_state: 'DONE', context, trace }
}
