/**
 * Rubric Engine（结构化评分标准引擎 v2.8）：
 *   1) 每题结构化 JSON：包含标准答案（standard_answer）、题型（type）、给分点（items）和每点分值（max_points）；
 *   2) 固定前缀缓存（buildRubricPrefix）：生成规范化、键序稳定的 JSON 前缀与 SHA-256，放在每次请求最前面以命中 prompt cache；
 *   3) 计算题/证明题按给分点判：模型只回答“这个点有没有”（judgment: present / method_correct_calc_error / missing）
 *      并引用卷面原文作证据（quote），不直接给总分；总分由程序相加，支持“方法对、计算错”的部分给分（method_credit_ratio / method_credit_points）。
 *   4) 完全兼容 v2.7 的数值型 hit（{ id, earned }）。
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { EquivMode } from './equiv.ts'
import type { QuestionDef } from './answerkey.ts'
import { roundScore, stateDirPath } from './state.ts'

export type PointJudgment = 'present' | 'method_correct_calc_error' | 'missing'

export const POINT_JUDGMENTS: readonly PointJudgment[] = [
  'present',
  'method_correct_calc_error',
  'missing',
]

export interface RubricItem {
  id: string
  label: string
  max_points: number
  required?: boolean
  depends_on?: string[]
  follow_through?: boolean // Carry-forward marking：前置出错时，若后续方法有效仍允许给分
  penalty_scope?: 'local' | 'cascading'
  alt_methods?: string[]
  partial_credit?: boolean
  /** “方法对、计算错”时的给分比例，默认 0.5（仅当 partial_credit !== false 时生效） */
  method_credit_ratio?: number
  /** “方法对、计算错”时的显式分值（若设置则优先于 method_credit_ratio） */
  method_credit_points?: number
  check_relation?: 'expr' | 'equation' | 'set' | 'interval' | 'derivative' | 'integral' | 'matrix' | 'proof_step'
}

export interface RubricSolutionBranch {
  id: string
  label?: string
  items: RubricItem[]
}

export interface QuestionRubric {
  question_id: string
  version: string
  /** 题型：choice / judge / fill / calc / proof / short / app */
  type?: string
  /** 标准答案（选择题选项字母、判断题 T/F、填空题数学表达式或计算/证明参考结论） */
  standard_answer?: string
  /** 题目总分（缺省时由 items 的 max_points 之和决定） */
  max_points?: number
  /** 填空/客观题可选等价判定模式、变量与容差 */
  equiv_mode?: EquivMode
  variables?: string[]
  tolerance?: number
  /** 多选题漏选是否按比例给分（默认 false） */
  partial_choice?: boolean
  items: RubricItem[]
  /** 可执行多解法评分分支（Method A ∨ Method B）：命中任一分支即按最高得分分支计分 */
  solution_branches?: RubricSolutionBranch[]
}

export interface ExamRubric {
  schema_version: '1.0'
  exam_id?: string
  version: string
  questions: QuestionRubric[]
}

export interface RubricPrefixBundle {
  prefix: string
  sha256: string
  question_count: number
  total_points: number
  version: string
}

export interface RubricHit {
  id: string
  /** 兼容旧版直接传分值；新版计算题推荐只传 present / judgment + quote，由程序计算得分 */
  earned?: number
  /** “这个点有没有”布尔写法（true -> present, false -> missing） */
  present?: boolean
  /** 三态判定：有该给分点 / 方法对计算错 / 缺失 */
  judgment?: PointJudgment
  /** 卷面原文引用证据（计算题/证明题给分点必填） */
  quote?: string
  note?: string
}

export interface RubricEvalItem {
  id: string
  label: string
  earned: number
  max: number
  status: 'full' | 'partial' | 'zero' | 'blocked'
  judgment?: PointJudgment
  quote?: string
  note?: string
}

export interface RubricEvalResult {
  question_id: string
  version: string
  /** 多解法题目最终选中的评分分支 ID（如 'primary' 或 'sol_2'） */
  selected_branch?: string
  earned_points: number
  max_points: number
  ratio: number
  missing_required: string[]
  blocked_dependencies: string[]
  missing_quotes: string[]
  warnings: string[]
  items: RubricEvalItem[]
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[k]
      if (v !== undefined) out[k] = canonicalize(v)
    }
    return out
  }
  return value
}

/**
 * 规范化 ExamRubric：按题号稳定排序，补全每题 max_points，确保输出字节级确定性，
 * 以便作为固定前缀放在每次 LLM 请求最前面命中 prompt cache。
 */
export function normalizeExamRubric(rubric: ExamRubric): ExamRubric {
  const questions = [...(rubric.questions ?? [])]
    .map(q => {
      const items = (q.items ?? []).map(it => ({
        ...it,
        id: String(it.id).trim(),
        label: String(it.label ?? '').trim(),
        max_points: roundScore(Math.max(0, Number(it.max_points ?? 0))),
      }))
      const itemsSum = roundScore(items.reduce((s, it) => s + it.max_points, 0))
      const maxPts = q.max_points !== undefined && Number.isFinite(Number(q.max_points)) && Number(q.max_points) > 0
        ? roundScore(Number(q.max_points))
        : itemsSum
      const normalized: QuestionRubric = {
        question_id: String(q.question_id).trim(),
        version: String(q.version || rubric.version || '1.0'),
        ...(q.type ? { type: String(q.type).trim() } : {}),
        ...(q.standard_answer !== undefined ? { standard_answer: String(q.standard_answer).trim() } : {}),
        max_points: maxPts,
        ...(q.equiv_mode ? { equiv_mode: q.equiv_mode } : {}),
        ...(Array.isArray(q.variables) && q.variables.length > 0 ? { variables: q.variables.map(String) } : {}),
        ...(typeof q.tolerance === 'number' && Number.isFinite(q.tolerance) ? { tolerance: q.tolerance } : {}),
        ...(typeof q.partial_choice === 'boolean' ? { partial_choice: q.partial_choice } : {}),
        items,
        ...(Array.isArray(q.solution_branches) && q.solution_branches.length > 0
          ? {
              solution_branches: q.solution_branches.map(br => ({
                id: String(br.id).trim(),
                ...(br.label ? { label: String(br.label).trim() } : {}),
                items: (br.items ?? []).map(it => ({
                  ...it,
                  id: String(it.id).trim(),
                  label: String(it.label ?? '').trim(),
                  max_points: roundScore(Math.max(0, Number(it.max_points ?? 0))),
                })),
              })),
            }
          : {}),
      }
      return normalized
    })
    .sort((a, b) => {
      const na = parseInt(a.question_id, 10)
      const nb = parseInt(b.question_id, 10)
      if (!Number.isNaN(na) && !Number.isNaN(nb) && na !== nb) return na - nb
      return a.question_id.localeCompare(b.question_id)
    })

  return {
    schema_version: '1.0',
    ...(rubric.exam_id ? { exam_id: String(rubric.exam_id) } : {}),
    version: String(rubric.version || '1.0'),
    questions,
  }
}

/**
 * 生成可命中 prompt cache 的固定评分细则前缀（不含任何时间戳或学生信息）。
 */
export function buildRubricPrefix(rubric: ExamRubric): RubricPrefixBundle {
  const norm = normalizeExamRubric(rubric)
  const canonicalJson = JSON.stringify(canonicalize(norm))
  const prefix = [
    '[GRADING_RUBRIC_PREFIX_V1]',
    '# 以下评分细则 JSON 为本次考试固定前缀，请置于每次阅卷请求最前面以命中缓存。',
    '# 规则：选择/填空题仅转写学生作答，由程序判分；计算/证明题按给分点逐点回答有/无或方法对计算错并引用卷面原文，由程序累加总分。',
    canonicalJson,
    '[/GRADING_RUBRIC_PREFIX_V1]',
  ].join('\n')
  const sha256 = createHash('sha256').update(prefix, 'utf8').digest('hex')
  const totalPoints = roundScore(norm.questions.reduce((s, q) => s + (q.max_points ?? 0), 0))
  return {
    prefix,
    sha256,
    question_count: norm.questions.length,
    total_points: totalPoints,
    version: norm.version,
  }
}

/** 从题目定义列表生成初始结构化 ExamRubric（未提供 rubric.json 时使用）。 */
export function buildStarterExamRubric(questions: QuestionDef[], version = '1.0'): ExamRubric {
  return normalizeExamRubric({
    schema_version: '1.0',
    version,
    questions: questions.map(q => ({
      question_id: q.id,
      version,
      ...(q.type ? { type: q.type } : {}),
      ...(q.standard_answer !== undefined ? { standard_answer: q.standard_answer } : {}),
      max_points: q.score > 0 ? q.score : 0,
      items: q.rubric_items && q.rubric_items.length > 0
        ? q.rubric_items
        : (q.type === 'choice' || q.type === 'judge' || q.type === 'fill')
          ? []
          : q.score > 0
            ? [{ id: 'p1', label: q.label || `第${q.id}题完整解答`, max_points: q.score, partial_credit: true }]
            : [],
    })),
  })
}

export function rubricFilePath(folder: string, stateDir: string): string {
  return join(stateDirPath(folder, stateDir), 'rubric.json')
}

export async function saveExamRubric(folder: string, stateDir: string, rubric: ExamRubric): Promise<{ path: string; bundle: RubricPrefixBundle }> {
  const norm = normalizeExamRubric(rubric)
  const dir = stateDirPath(folder, stateDir)
  await mkdir(dir, { recursive: true })
  const target = rubricFilePath(folder, stateDir)
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  await writeFile(tmp, JSON.stringify(norm, null, 2) + '\n', 'utf8')
  await rename(tmp, target)
  return { path: target, bundle: buildRubricPrefix(norm) }
}

/** 读取考试目录的结构化评分细则：优先读 .grader/rubric.json，其次读 <folder>/rubric.json。 */
export async function loadExamRubric(folder: string, stateDir: string): Promise<{ rubric: ExamRubric | null; source?: string; error?: string }> {
  const candidates = [rubricFilePath(folder, stateDir), join(folder, 'rubric.json')]
  for (const p of candidates) {
    try {
      const text = await readFile(p, 'utf8')
      const raw = JSON.parse(text) as ExamRubric
      if (!raw || !Array.isArray(raw.questions)) {
        return { rubric: null, source: p, error: `rubric.json 缺少 questions 数组: ${p}` }
      }
      return { rubric: normalizeExamRubric(raw), source: p }
    } catch (e: any) {
      if (e?.code !== 'ENOENT') {
        return { rubric: null, source: p, error: `rubric.json 解析失败: ${e?.message ?? e}` }
      }
    }
  }
  return { rubric: null }
}

export function findQuestionRubric(examRubric: ExamRubric | null, questionId: string): QuestionRubric | undefined {
  if (!examRubric) return undefined
  const key = String(questionId).trim()
  return examRubric.questions.find(q => q.question_id === key)
}

function resolveHitJudgment(hit: RubricHit): PointJudgment | undefined {
  if (hit.judgment && POINT_JUDGMENTS.includes(hit.judgment)) return hit.judgment
  if (typeof hit.present === 'boolean') return hit.present ? 'present' : 'missing'
  return undefined
}

function evaluateSingleBranch(
  questionId: string,
  version: string,
  branchItems: RubricItem[],
  hits: RubricHit[],
  branchId?: string,
  warnUnknownIds = true,
): RubricEvalResult {
  const hitMap = new Map<string, RubricHit>()
  for (const h of hits) {
    if (h && h.id) hitMap.set(String(h.id).trim(), h)
  }

  const warnings: string[] = []
  const itemMap = new Map<string, RubricItem>()
  for (const item of branchItems) {
    if (itemMap.has(item.id)) warnings.push(`重复评分点 ID: ${item.id}`)
    else itemMap.set(item.id, item)
  }

  if (warnUnknownIds) {
    for (const id of hitMap.keys()) {
      if (!itemMap.has(id)) warnings.push(`忽略未知评分点 ID: ${id}`)
    }
  }

  // 拓扑排序（允许前置依赖写在后面）
  const adj = new Map<string, string[]>()
  const inDeg = new Map<string, number>()
  for (const id of itemMap.keys()) {
    adj.set(id, [])
    inDeg.set(id, 0)
  }
  for (const item of itemMap.values()) {
    for (const dep of item.depends_on ?? []) {
      if (!itemMap.has(dep)) {
        warnings.push(`评分点 ${item.id} 依赖不存在的 ID: ${dep}`)
        continue
      }
      adj.get(dep)!.push(item.id)
      inDeg.set(item.id, (inDeg.get(item.id) ?? 0) + 1)
    }
  }
  const q: string[] = []
  for (const [id, d] of inDeg.entries()) if (d === 0) q.push(id)
  const orderedIds: string[] = []
  while (q.length > 0) {
    const u = q.shift()!
    orderedIds.push(u)
    for (const v of adj.get(u) ?? []) {
      const nd = (inDeg.get(v) ?? 0) - 1
      inDeg.set(v, nd)
      if (nd === 0) q.push(v)
    }
  }
  if (orderedIds.length < itemMap.size) {
    warnings.push('Rubric 存在依赖循环，剩余节点按原顺序计算')
    const seen = new Set(orderedIds)
    for (const id of itemMap.keys()) if (!seen.has(id)) orderedIds.push(id)
  }

  const earnedById = new Map<string, number>()
  const missingRequired: string[] = []
  const blockedDependencies: string[] = []
  const missingQuotes: string[] = []
  const evalItems: RubricEvalItem[] = []
  let totalEarned = 0
  let totalMax = 0

  for (const id of orderedIds) {
    const item = itemMap.get(id)!
    const max = item.max_points > 0 ? item.max_points : 0
    totalMax += max
    const deps = item.depends_on ?? []
    const blocked = !item.follow_through && deps.some(dep => (earnedById.get(dep) ?? 0) <= 0)
    const hit = hitMap.get(item.id)
    const judgment = hit ? resolveHitJudgment(hit) : undefined
    const quote = hit?.quote ? String(hit.quote).trim() : undefined

    let earned = 0
    let status: RubricEvalItem['status'] = 'zero'
    if (blocked && deps.length > 0) {
      blockedDependencies.push(item.id)
      status = 'blocked'
    } else if (hit) {
      if (judgment) {
        // 新版给分点核对模式：模型只回答“有没有 / 方法对计算错”，分值完全由程序计算
        if (judgment === 'present') {
          earned = roundScore(max)
        } else if (judgment === 'method_correct_calc_error') {
          if (item.partial_credit === false) {
            earned = 0
            warnings.push(`评分点 ${item.id} 不允许部分给分（partial_credit=false），方法对计算错按 0 分计`)
          } else if (typeof item.method_credit_points === 'number' && Number.isFinite(item.method_credit_points)) {
            earned = roundScore(Math.max(0, Math.min(max, item.method_credit_points)))
          } else {
            const ratio = typeof item.method_credit_ratio === 'number' && Number.isFinite(item.method_credit_ratio)
              ? Math.max(0, Math.min(1, item.method_credit_ratio))
              : 0.5
            earned = roundScore(max * ratio)
          }
        } else {
          earned = 0
        }
        if (earned > 0 && !quote) {
          missingQuotes.push(item.id)
          warnings.push(`评分点 ${item.id} 判定为 ${judgment} 但未引用卷面原文作证据（quote）`)
        }
      } else {
        // 兼容旧版直接传 earned 数值
        const raw = Number.isFinite(hit.earned) ? Number(hit.earned) : 0
        const clamped = Math.max(0, Math.min(max, raw))
        earned = item.partial_credit === false && clamped < max ? 0 : roundScore(clamped)
      }

      if (max > 0 && earned >= max - 1e-9) status = 'full'
      else if (earned > 0) status = 'partial'
      else status = 'zero'
    }

    if (item.required && earned <= 0) {
      missingRequired.push(item.id)
    }

    earnedById.set(item.id, earned)
    totalEarned += earned

    const out: RubricEvalItem = { id: item.id, label: item.label, earned, max, status }
    if (judgment) out.judgment = judgment
    if (quote) out.quote = quote
    if (hit?.note) out.note = hit.note
    evalItems.push(out)
  }

  const finalEarned = roundScore(totalEarned)
  const finalMax = roundScore(totalMax)
  return {
    question_id: questionId,
    version,
    ...(branchId ? { selected_branch: branchId } : {}),
    earned_points: finalEarned,
    max_points: finalMax,
    ratio: finalMax > 0 ? roundScore(finalEarned / finalMax) : 0,
    missing_required: missingRequired,
    blocked_dependencies: blockedDependencies,
    missing_quotes: missingQuotes,
    warnings,
    items: evalItems,
  }
}

export function evaluateRubric(rubric: QuestionRubric, hits: RubricHit[]): RubricEvalResult {
  const branches = rubric.solution_branches
  if (!Array.isArray(branches) || branches.length === 0) {
    return evaluateSingleBranch(rubric.question_id, rubric.version, rubric.items, hits)
  }

  // 可执行多解法分支（Method A ∨ Method B）：主解法与各备选分支独立核算，取最高得分分支
  const candidates: RubricEvalResult[] = [
    evaluateSingleBranch(rubric.question_id, rubric.version, rubric.items, hits, 'primary', false),
    ...branches.map(br =>
      evaluateSingleBranch(rubric.question_id, rubric.version, br.items, hits, br.id, false),
    ),
  ]

  let best = candidates[0]!
  for (let i = 1; i < candidates.length; i++) {
    const cur = candidates[i]!
    if (
      cur.earned_points > best.earned_points + 1e-9 ||
      (Math.abs(cur.earned_points - best.earned_points) <= 1e-9 && cur.ratio > best.ratio + 1e-9)
    ) {
      best = cur
    }
  }
  return best
}

export function validateRubricScore(submittedScore: number, evalRes: RubricEvalResult): { ok: boolean; warning?: string } {
  if (Math.abs(submittedScore - evalRes.earned_points) > 1e-6) {
    return {
      ok: false,
      warning: `提交得分 ${submittedScore} 与 Rubric 计算得分 ${evalRes.earned_points}/${evalRes.max_points} 不一致，已按 Rubric 确定性结果核校`,
    }
  }
  return { ok: true }
}
