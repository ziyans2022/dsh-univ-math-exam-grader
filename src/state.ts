/**
 * 阅卷状态（.grader/state.json）：把进度、逐题得分、证据外置到磁盘。
 * 目的：
 *   - 上下文被压缩/会话中断后，一次 grade_univ_math_exam（恢复）即可继续，不必重读图片；
 *   - 总分、进度、下一人由程序计算，避免模型心算出错；
 *   - 供 grader_finalize 生成报告与分数表。
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { QuestionDef } from './answerkey.ts'
import type { ErrorNature, ErrorPhase } from './feedback.ts'
import type { OcrTier } from './ocr.ts'
import type { ProofDag } from './proof-dag.ts'
import type { StrictnessLevel } from './prompt-loader.ts'
import type { PointJudgment } from './rubric.ts'
import type { GradingMode } from './transcript.ts'

export type Verdict = 'correct' | 'partial' | 'wrong' | 'blank' | 'needs_human'
export type ItemState = 'scored' | 'blank' | 'needs_human'
export type Method = 'visual' | 'crop' | 'equiv' | 'ink' | 'rubric' | 'objective' | 'property'
export type ErrorType =
  | 'pattern-missed'
  | 'wrong-variable'
  | 'wrong-end-form'
  | 'algebraic'
  | 'sign'
  | 'definition'

export const VERDICTS: readonly Verdict[] = ['correct', 'partial', 'wrong', 'blank', 'needs_human']
export const ITEM_STATES: readonly ItemState[] = ['scored', 'blank', 'needs_human']
export const METHODS: readonly Method[] = ['visual', 'crop', 'equiv', 'ink', 'rubric', 'objective', 'property']
export const ERROR_TYPES: readonly ErrorType[] = [
  'pattern-missed',
  'wrong-variable',
  'wrong-end-form',
  'algebraic',
  'sign',
  'definition',
]

export type StepRole = 'setup' | 'algebra' | 'substitution' | 'result' | 'justification'
export type StepVerdict = 'correct' | 'wrong' | 'unclear'

export const STEP_ROLES: readonly StepRole[] = ['setup', 'algebra', 'substitution', 'result', 'justification']
export const STEP_VERDICTS: readonly StepVerdict[] = ['correct', 'wrong', 'unclear']

export interface StepEntry {
  idx: number
  role: StepRole
  checkable?: boolean
  verdict: StepVerdict
  error_type?: ErrorType
  note?: string
}

export interface GradeEntry {
  q: string
  score: number
  verdict: Verdict
  /** 三态结果：scored（已给分）/ blank（空白）/ needs_human（进人工队列，不计入总分） */
  item_state?: ItemState
  answer?: string
  note?: string
  method?: Method
  evidence?: string
  error_type?: ErrorType
  phase?: ErrorPhase
  nature?: ErrorNature
  first_wrong_step?: number
  steps?: StepEntry[]
  ocr_tier?: OcrTier
  transcription_confidence?: number
  transcript_latex?: string
  transcript_path?: string
  grading_mode?: GradingMode
  verification_status?: string
  rubric_hits?: Array<{
    id: string
    earned?: number
    present?: boolean
    judgment?: PointJudgment
    quote?: string
    note?: string
  }>
  proof_dag?: ProofDag
  at: string
}

export interface HistoryEntry {
  q: string
  from: string
  to: string
  at: string
  evidence?: string
}

export interface StudentState {
  id: string
  name: string
  index: number
  page?: string
  grades: Record<string, GradeEntry>
  history?: HistoryEntry[]
  updatedAt?: string
}

export interface ExamState {
  version: 2
  folder: string
  createdAt: string
  updatedAt: string
  files: { answer_sheet_pdf: string; roster_xlsx: string; answer_md: string; rubric_json?: string }
  sourceHashes?: { pdf?: string; roster?: string; answer_md?: string; rubric?: string }
  rubricVersion?: string
  rubricPrefixHash?: string
  config: { courseHint: string; ocrEngine?: OcrTier; strictness?: StrictnessLevel }
  pdfPages: number
  questions: QuestionDef[]
  questionsSource: 'answer_md' | 'manual' | 'none'
  students: StudentState[]
  scope: string[]
  warnings: string[]
}

export function nowIso(): string {
  return new Date().toISOString()
}

export function stateDirPath(folder: string, stateDir: string): string {
  return resolve(folder, stateDir || '.grader')
}

export function stateFilePath(folder: string, stateDir: string): string {
  return join(stateDirPath(folder, stateDir), 'state.json')
}

export async function loadState(folder: string, stateDir: string): Promise<{ state: ExamState | null; error?: string }> {
  const path = stateFilePath(folder, stateDir)
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return { state: null }
  }
  try {
    const raw = JSON.parse(text) as ExamState
    if (!raw || raw.version !== 2 || !Array.isArray(raw.students)) {
      return { state: null, error: '状态文件版本不符或已损坏' }
    }
    return { state: raw }
  } catch (e: any) {
    return { state: null, error: `状态文件 JSON 解析失败：${e?.message ?? e}` }
  }
}

const writeQueues = new Map<string, Promise<void>>()

export async function saveState(folder: string, stateDir: string, state: ExamState): Promise<void> {
  const dir = stateDirPath(folder, stateDir)
  const prev = writeQueues.get(dir) ?? Promise.resolve()
  const task = prev.then(async () => {
    await mkdir(dir, { recursive: true })
    state.updatedAt = nowIso()
    const path = join(dir, 'state.json')
    const tmp = `${path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
    await writeFile(tmp, JSON.stringify(state, null, 1), 'utf8')
    await rename(tmp, path)
  })
  writeQueues.set(dir, task.catch(() => {}))
  return task
}

export async function backupCorruptState(folder: string, stateDir: string): Promise<string | null> {
  const path = stateFilePath(folder, stateDir)
  const backup = `${path}.corrupt-${Date.now()}`
  try {
    await rename(path, backup)
    return backup
  } catch {
    return null
  }
}

export async function removeState(folder: string, stateDir: string): Promise<void> {
  await rm(stateDirPath(folder, stateDir), { recursive: true, force: true })
}

export function roundScore(n: number): number {
  return Math.round(n * 1e4) / 1e4
}

export function resolveItemState(g: Pick<GradeEntry, 'verdict' | 'item_state'>): ItemState {
  if (g.item_state && ITEM_STATES.includes(g.item_state)) return g.item_state
  if (g.verdict === 'needs_human') return 'needs_human'
  if (g.verdict === 'blank') return 'blank'
  return 'scored'
}

export function isNeedsHuman(g: Pick<GradeEntry, 'verdict' | 'item_state'>): boolean {
  return resolveItemState(g) === 'needs_human'
}

export function isBlankItem(g: Pick<GradeEntry, 'verdict' | 'item_state'>): boolean {
  return resolveItemState(g) === 'blank'
}

export interface GradeInvariantCheck {
  ok: boolean
  error?: string
  score: number
  verdict: Verdict
  item_state: ItemState
  warnings: string[]
}

/**
 * 统一成绩不变量（MCP / Workbench 两个入口必须共享）：
 *   1) verdict 与 item_state 必须在合法枚举内；
 *   2) state(g) === 'blank'       => score(g) === 0（强制归零）；
 *   3) state(g) === 'needs_human' => score(g) === 0（强制归零，不入总分）；
 *   4) 0 <= score(g) <= maxPoints(g)（当 maxPoints > 0 时严格校验上限）。
 */
export function enforceGradeInvariants(
  input: { score: unknown; verdict: unknown; item_state?: unknown },
  maxPoints = 0,
): GradeInvariantCheck {
  const warnings: string[] = []
  let verdict = input.verdict as Verdict
  if (input.item_state === 'needs_human') verdict = 'needs_human'
  if (input.item_state === 'blank') verdict = 'blank'

  if (!VERDICTS.includes(verdict)) {
    return { ok: false, error: `verdict 非法（${String(input.verdict)}）`, score: 0, verdict: 'wrong', item_state: 'scored', warnings }
  }
  if (input.item_state !== undefined && !ITEM_STATES.includes(input.item_state as ItemState)) {
    return { ok: false, error: `item_state 非法（${String(input.item_state)}）`, score: 0, verdict, item_state: 'scored', warnings }
  }

  const item_state = resolveItemState({ verdict, item_state: input.item_state as ItemState | undefined })
  if (item_state === 'needs_human') {
    const raw = Number(input.score ?? 0)
    if (Number.isFinite(raw) && raw > 0) {
      warnings.push(`判定为 needs_human 但传入正分 ${raw}，已强制归零且不计入总分`)
    }
    return { ok: true, score: 0, verdict: 'needs_human', item_state: 'needs_human', warnings }
  }
  if (item_state === 'blank') {
    const raw = Number(input.score ?? 0)
    if (Number.isFinite(raw) && raw > 0) {
      warnings.push(`判定为 blank 但传入正分 ${raw}，已强制归零`)
    }
    return { ok: true, score: 0, verdict: 'blank', item_state: 'blank', warnings }
  }

  const rawScore = Number(input.score)
  if (!Number.isFinite(rawScore) || rawScore < 0) {
    return { ok: false, error: `得分非法（${String(input.score)}）`, score: 0, verdict, item_state, warnings }
  }
  if (maxPoints > 0 && rawScore > maxPoints + 1e-9) {
    return { ok: false, error: `得分 ${rawScore} 超出满分 ${maxPoints}`, score: 0, verdict, item_state, warnings }
  }
  return { ok: true, score: roundScore(rawScore), verdict, item_state, warnings }
}

export function gradeTotal(s: StudentState): number {
  let sum = 0
  for (const g of Object.values(s.grades)) {
    // 统一不变量：needs_human 与 blank 均不计入总分
    if (isNeedsHuman(g) || isBlankItem(g)) continue
    sum += g.score
  }
  return roundScore(sum)
}

export function maxTotal(questions: QuestionDef[]): number {
  return roundScore(questions.reduce((a, q) => a + (q.score > 0 ? q.score : 0), 0))
}

export function questionById(state: ExamState, qid: string): QuestionDef | undefined {
  return state.questions.find(q => q.id === qid)
}

export function pendingQuestions(state: ExamState, s: StudentState): string[] {
  if (state.questions.length === 0) return Object.keys(s.grades).length > 0 ? [] : ['*']
  return state.questions.filter(q => !s.grades[q.id]).map(q => q.id)
}

export function isStudentDone(state: ExamState, s: StudentState): boolean {
  if (state.questions.length === 0) return Object.keys(s.grades).length > 0
  return state.questions.every(q => Boolean(s.grades[q.id]))
}

export function scopeStudents(state: ExamState): StudentState[] {
  const ids = new Set(state.scope)
  return state.students.filter(s => ids.has(s.id))
}

export function progress(state: ExamState): { total: number; done: number; pending: number } {
  const list = scopeStudents(state)
  const done = list.filter(s => isStudentDone(state, s)).length
  return { total: list.length, done, pending: list.length - done }
}

export function nextStudent(state: ExamState): StudentState | null {
  for (const s of scopeStudents(state)) {
    if (!isStudentDone(state, s)) return s
  }
  return null
}

export function resolveStudent(state: ExamState, idOrName: string): { student: StudentState } | { error: string } {
  const key = idOrName.trim()
  if (!key) return { error: 'student_id 为空' }
  const byId = state.students.find(s => s.id === key)
  if (byId) return { student: byId }
  const byName = state.students.filter(s => s.name === key)
  if (byName.length === 1) return { student: byName[0]! }
  if (byName.length > 1) return { error: `姓名 ${key} 对应多名学生：${byName.map(s => s.id).join(', ')}，请用学号` }
  const byPartial = state.students.filter(s => s.id.includes(key) || (key.length >= 2 && s.name.includes(key)))
  if (byPartial.length === 1) return { student: byPartial[0]! }
  if (byPartial.length > 1) return { error: `匹配到多名学生：${byPartial.slice(0, 6).map(s => `${s.name}(${s.id})`).join(', ')}` }
  return { error: `名单中没有 ${key}` }
}

/** 解析 student_filter（逗号/分号/空白分隔），返回命中的学号列表；空过滤返回全部。 */
export function applyStudentFilter(students: StudentState[], filter: string | undefined): string[] {
  const tokens = String(filter ?? '').split(/[,，;；\s]+/).map(t => t.trim()).filter(Boolean)
  if (tokens.length === 0) return students.map(s => s.id)
  const ids: string[] = []
  for (const s of students) {
    if (tokens.some(t => s.id === t || s.name === t || s.id.includes(t) || (t.length >= 2 && s.name.includes(t)))) {
      ids.push(s.id)
    }
  }
  return ids
}

export function formatQuestions(questions: QuestionDef[]): string {
  if (questions.length === 0) return '?'
  return questions.map(q => `${q.id}:${q.score > 0 ? q.score : '?'}`).join(' ')
}

export function formatNext(state: ExamState, s: StudentState | null): string {
  if (!s) return ''
  const p = progress(state)
  const idx = scopeStudents(state).findIndex(x => x.id === s.id) + 1
  const pend = pendingQuestions(state, s)
  const page = s.page
    ? `page=${s.page}`
    : state.pdfPages > 0 && state.pdfPages === state.students.length
      ? `page=${s.index}`
      : 'page=?'
  return `${idx}/${p.total} ${s.name} ${s.id} ${page} pending=${pend.join(',')}`
}

export function verdictMark(v: Verdict): string {
  switch (v) {
    case 'correct':
      return '✓'
    case 'partial':
      return '△'
    case 'wrong':
      return '✗'
    case 'blank':
      return '空'
    case 'needs_human':
      return '人'
  }
}

export function formatRecorded(grades: GradeEntry[]): string {
  return grades.map(g => (isNeedsHuman(g) ? `${g.q}:待人工` : `${g.q}:${g.score}${verdictMark(g.verdict)}`)).join(' ')
}

export function verdictLabel(v: Verdict): string {
  switch (v) {
    case 'correct':
      return '对'
    case 'partial':
      return '部分'
    case 'wrong':
      return '错'
    case 'blank':
      return '空'
    case 'needs_human':
      return '待人工'
  }
}
