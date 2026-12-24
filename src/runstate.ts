/**
 * 断点续跑与两阶段流水线账本（.grader/runstate.jsonl）：
 *   借鉴 CCU-Bioinformatics-Lab/exam-grader-skill 的 runstate.py + 两阶段门禁：
 *   1) 每份卷子每次状态变更单独追加一行 JSONL（pending -> transcribed -> coverage_ok -> graded | failed | needs_human），
 *      中转站报 429 或断线后只重跑未完成/失败的那几份；
 *   2) 分两次调用门禁（checkTranscriptCoverage）：
 *      - Stage 1（medium）：只把手写转写成 LaTeX JSON 并留档；
 *      - Coverage Gate：核对每道题/小题是否全部转写、是否存在 `[?]` 或高风险数学记号（指数/下标/积分上下限/正负号）；
 *      - Stage 2（high）：覆盖核对通过后再按给分点判分，避免在坏转写上浪费高推理 token。
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { nowIso, stateDirPath, type ExamState, type StudentState } from './state.ts'
import type { StudentTranscriptArchive } from './transcript.ts'
import { scanNotationRisks, type NotationScanResult } from './notation.ts'

export type RunStage = 'pending' | 'transcribed' | 'coverage_ok' | 'graded' | 'failed' | 'needs_human'

export const RUN_STAGES: readonly RunStage[] = [
  'pending',
  'transcribed',
  'coverage_ok',
  'graded',
  'failed',
  'needs_human',
]

export interface RunstateLine {
  student_id: string
  name?: string
  page?: string
  stage: RunStage
  attempt: number
  error?: string
  note?: string
  updated_at: string
}

export interface RunstateSummary {
  path: string
  total: number
  counts: Record<RunStage, number>
  students: Record<string, RunstateLine>
  /** 断点续跑队列：仅包含未完成（pending / failed / transcribed / coverage_ok）的卷子 */
  resume_queue: RunstateLine[]
  /** 需要人工介入（needs_human）的卷子 */
  human_queue: RunstateLine[]
  /** 推荐的下一阶段动作 */
  next_action: string
}

export function runstateFilePath(folder: string, stateDir: string): string {
  return join(stateDirPath(folder, stateDir), 'runstate.jsonl')
}

export async function appendRunstateLine(
  folder: string,
  stateDir: string,
  entry: Omit<RunstateLine, 'updated_at'>,
): Promise<RunstateLine> {
  const dir = stateDirPath(folder, stateDir)
  await mkdir(dir, { recursive: true })
  const line: RunstateLine = {
    ...entry,
    updated_at: nowIso(),
  }
  await appendFile(runstateFilePath(folder, stateDir), JSON.stringify(line) + '\n', 'utf8')
  return line
}

export async function loadRunstate(
  folder: string,
  stateDir: string,
  students: StudentState[] = [],
): Promise<RunstateSummary> {
  const path = runstateFilePath(folder, stateDir)
  const map: Record<string, RunstateLine> = {}

  for (const s of students) {
    map[s.id] = {
      student_id: s.id,
      name: s.name,
      ...(s.page ? { page: s.page } : {}),
      stage: 'pending',
      attempt: 0,
      updated_at: s.updatedAt ?? '',
    }
  }

  try {
    const text = await readFile(path, 'utf8')
    for (const raw of text.split(/\r?\n/)) {
      const t = raw.trim()
      if (!t) continue
      try {
        const parsed = JSON.parse(t) as RunstateLine
        if (parsed && parsed.student_id && RUN_STAGES.includes(parsed.stage)) {
          const prev = map[parsed.student_id]
          map[parsed.student_id] = {
            ...(prev ?? {}),
            ...parsed,
          }
        }
      } catch {
        // 忽略损坏尾行（如断电截断），保持断点续跑韧性
      }
    }
  } catch {
    // 尚未创建 runstate.jsonl
  }

  const counts: Record<RunStage, number> = {
    pending: 0,
    transcribed: 0,
    coverage_ok: 0,
    graded: 0,
    failed: 0,
    needs_human: 0,
  }
  const resumeQueue: RunstateLine[] = []
  const humanQueue: RunstateLine[] = []

  const orderedIds = students.length > 0 ? students.map(s => s.id) : Object.keys(map).sort()
  for (const id of orderedIds) {
    const st = map[id]
    if (!st) continue
    counts[st.stage] = (counts[st.stage] ?? 0) + 1
    if (st.stage === 'needs_human') humanQueue.push(st)
    else if (st.stage !== 'graded') resumeQueue.push(st)
  }

  let nextAction = '全部学生已批完'
  if (counts.failed > 0) {
    nextAction = `优先断点续跑 ${counts.failed} 份失败卷子（如 429/断线重试）`
  } else if (counts.pending > 0) {
    nextAction = `Stage 1（medium）：转写剩余 ${counts.pending} 份卷子为 LaTeX JSON 并留档`
  } else if (counts.transcribed > 0) {
    nextAction = `Coverage Gate：对 ${counts.transcribed} 份已转写卷子执行覆盖核对与记号重读`
  } else if (counts.coverage_ok > 0) {
    nextAction = `Stage 2（high）：对 ${counts.coverage_ok} 份覆盖通过卷子按给分点判分`
  } else if (counts.needs_human > 0) {
    nextAction = `人工队列：处理 ${counts.needs_human} 份 needs_human 卷子`
  }

  return {
    path,
    total: orderedIds.length,
    counts,
    students: map,
    resume_queue: resumeQueue,
    human_queue: humanQueue,
    next_action: nextAction,
  }
}

export interface TranscriptCoverageGateResult {
  student_id: string
  passed: boolean
  expected_questions: string[]
  transcribed_questions: string[]
  missing_questions: string[]
  reread_required_questions: Array<{ q: string; reasons: string[]; flags: NotationScanResult['flags'] }>
  back_reference_questions: string[]
  injection_suspect_questions: string[]
  recommended_stage: RunStage
  summary: string
}

/**
 * 两阶段流水线门禁：在进入 Stage 2（high 推理判分）前，核对 Stage 1（medium 转写）的题目覆盖率、
 * 数学记号重读需求（指数/下标/积分上下限/正负号）与潜在提示注入。
 */
export function evaluateTranscriptCoverageGate(
  state: ExamState,
  studentId: string,
  archive: StudentTranscriptArchive | null,
): TranscriptCoverageGateResult {
  const expected = state.questions.map(q => q.id)
  // 边界修复：题目集合尚未确定（0 题）时，禁止将 0/0 覆盖率判为通过
  if (expected.length === 0) {
    return {
      student_id: studentId,
      passed: false,
      expected_questions: [],
      transcribed_questions: archive ? Object.keys(archive.items) : [],
      missing_questions: [],
      reread_required_questions: [],
      back_reference_questions: [],
      injection_suspect_questions: [],
      recommended_stage: 'pending',
      summary: '题目列表为空（questions=0），尚未确定题目集合前禁止通过覆盖门禁',
    }
  }
  if (!archive) {
    return {
      student_id: studentId,
      passed: false,
      expected_questions: expected,
      transcribed_questions: [],
      missing_questions: expected,
      reread_required_questions: [],
      back_reference_questions: [],
      injection_suspect_questions: [],
      recommended_stage: 'pending',
      summary: `学生 ${studentId} 尚未保存 LaTeX 转写，禁止直接进入 Stage 2 判分`,
    }
  }

  const transcribed = Object.keys(archive.items)
  const missing = expected.filter(qid => !archive.items[qid])
  const rereadRequired: TranscriptCoverageGateResult['reread_required_questions'] = []
  const backRefs: string[] = []
  const injections: string[] = []

  for (const [qid, item] of Object.entries(archive.items)) {
    const scan = scanNotationRisks(item.latex)
    if (scan.has_back_reference) backRefs.push(qid)
    if (scan.injection_suspect) injections.push(qid)
    if (scan.requires_reread || item.ambiguous_count > 0) {
      const reasons = scan.flags.filter(f => f.requires_reread).map(f => f.message)
      if (item.ambiguous_count > 0 && !reasons.some(r => r.includes('[?]'))) {
        reasons.push(`含 ${item.ambiguous_count} 处模糊标记 [?]`)
      }
      rereadRequired.push({ q: qid, reasons, flags: scan.flags })
    }
  }

  const passed = missing.length === 0 && rereadRequired.length === 0 && injections.length === 0
  const recommended_stage: RunStage = injections.length > 0
    ? 'needs_human'
    : passed
      ? 'coverage_ok'
      : 'transcribed'

  const parts: string[] = []
  if (missing.length > 0) parts.push(`缺题 ${missing.join(',')}`)
  if (rereadRequired.length > 0) parts.push(`需局部放大重读 ${rereadRequired.map(x => x.q).join(',')}`)
  if (injections.length > 0) parts.push(`疑似提示注入 ${injections.join(',')}（转人工）`)
  if (backRefs.length > 0) parts.push(`含回指作答 ${backRefs.join(',')}（勿判空白）`)

  return {
    student_id: studentId,
    passed,
    expected_questions: expected,
    transcribed_questions: transcribed,
    missing_questions: missing,
    reread_required_questions: rereadRequired,
    back_reference_questions: backRefs,
    injection_suspect_questions: injections,
    recommended_stage,
    summary: passed
      ? `覆盖核对通过（${transcribed.length}/${expected.length} 题齐全且无高风险记号），可进入 Stage 2（high）判分`
      : `覆盖核对未通过：${parts.join('；')}`,
  }
}
