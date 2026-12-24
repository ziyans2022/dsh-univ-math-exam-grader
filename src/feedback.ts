/**
 * Error Taxonomy + Weakmap（二维错因分类与学习反馈分析，借鉴 optimeta/paideia paideia_lib.py）：
 *   第一维：错误发生阶段 phase（reading / comprehension / transformation / execution / encoding）
 *   第二维：错误性质 nature（slip / misconception / gap）
 *   与正式考试分数分离：正式分数只由评分标准与验证决定，错因标签用于匿名班级分析与个人诊断。
 */
import type { ErrorType, ExamState, StudentState } from './state.ts'
import { scopeStudents } from './state.ts'

export type ErrorPhase = 'reading' | 'comprehension' | 'transformation' | 'execution' | 'encoding'
export type ErrorNature = 'slip' | 'misconception' | 'gap'

export const ERROR_PHASES: readonly ErrorPhase[] = [
  'reading',
  'comprehension',
  'transformation',
  'execution',
  'encoding',
]

export const ERROR_NATURES: readonly ErrorNature[] = ['slip', 'misconception', 'gap']

export const DEFAULT_PHASE: Record<ErrorType, ErrorPhase> = {
  'pattern-missed': 'transformation',
  'wrong-variable': 'comprehension',
  'wrong-end-form': 'encoding',
  algebraic: 'execution',
  sign: 'execution',
  definition: 'comprehension',
}

export const DEFAULT_NATURE: Record<ErrorType, ErrorNature> = {
  'pattern-missed': 'gap',
  'wrong-variable': 'misconception',
  'wrong-end-form': 'slip',
  algebraic: 'slip',
  sign: 'slip',
  definition: 'misconception',
}

export function inferPhase(errorType: ErrorType | undefined, explicit?: ErrorPhase): ErrorPhase | undefined {
  if (explicit && ERROR_PHASES.includes(explicit)) return explicit
  return errorType ? DEFAULT_PHASE[errorType] : undefined
}

export function inferNature(errorType: ErrorType | undefined, explicit?: ErrorNature): ErrorNature | undefined {
  if (explicit && ERROR_NATURES.includes(explicit)) return explicit
  return errorType ? DEFAULT_NATURE[errorType] : undefined
}

export interface ErrorAggregate {
  byType: Record<string, number>
  byPhase: Record<string, number>
  byNature: Record<string, number>
  totalErrors: number
}

function accumulateEntry(
  agg: ErrorAggregate,
  errorType: ErrorType | undefined,
  phase: ErrorPhase | undefined,
  nature: ErrorNature | undefined,
): void {
  if (!errorType && !phase && !nature) return
  agg.totalErrors++
  if (errorType) agg.byType[errorType] = (agg.byType[errorType] ?? 0) + 1
  const p = inferPhase(errorType, phase)
  const n = inferNature(errorType, nature)
  if (p) agg.byPhase[p] = (agg.byPhase[p] ?? 0) + 1
  if (n) agg.byNature[n] = (agg.byNature[n] ?? 0) + 1
}

export function buildClassAnalytics(state: ExamState): ErrorAggregate {
  const agg: ErrorAggregate = { byType: {}, byPhase: {}, byNature: {}, totalErrors: 0 }
  for (const s of scopeStudents(state)) {
    for (const g of Object.values(s.grades)) {
      if (g.error_type || g.phase || g.nature) {
        accumulateEntry(agg, g.error_type, g.phase, g.nature)
      } else if (g.steps && g.steps.length > 0) {
        for (const st of g.steps) {
          if (st.error_type) accumulateEntry(agg, st.error_type, undefined, undefined)
        }
      }
    }
  }
  return agg
}

export interface WeaknessItem {
  error_type: string
  occurrences: number
  phase: string
  nature: string
}

export function buildStudentWeakmap(student: StudentState): WeaknessItem[] {
  const map = new Map<string, WeaknessItem>()
  const add = (et: ErrorType | undefined, ph?: ErrorPhase, na?: ErrorNature) => {
    if (!et) return
    const key = et
    const cur = map.get(key)
    if (cur) {
      cur.occurrences++
    } else {
      map.set(key, {
        error_type: et,
        occurrences: 1,
        phase: inferPhase(et, ph) ?? 'execution',
        nature: inferNature(et, na) ?? 'slip',
      })
    }
  }
  for (const g of Object.values(student.grades)) {
    if (g.error_type) add(g.error_type, g.phase, g.nature)
    else if (g.steps) for (const st of g.steps) add(st.error_type)
  }
  return [...map.values()].sort((a, b) => b.occurrences - a.occurrences)
}
