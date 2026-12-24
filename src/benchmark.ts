/**
 * 人工 vs AI 评分 Benchmark 评估模块（借鉴 CPHOS/AI_Scoring tests/benchmark.py）：
 *   - 用 score.json 存人工标准分；
 *   - 统计 AI 与人工分的：
 *       * Mean Diff（AI - Human，正值表示 AI 偏高，负值表示 AI 偏低）
 *       * MAE（平均绝对误差）
 *       * RMSE（均方根误差）
 *       * Max Abs Diff（最大绝对偏差及对应学生）
 *   - 支持直接横向对比两种模式（如“先转写再判” transcribe_then_grade vs “直接看图判” direct）谁更准确。
 */
import { readFile } from 'node:fs/promises'
import { gradeTotal, roundScore, type ExamState } from './state.ts'

export interface StudentBenchmarkDiff {
  student_id: string
  human: number
  ai: number
  diff: number // ai - human
  abs_diff: number
}

export interface BenchmarkMetrics {
  label: string
  count: number
  missing_in_ai: string[]
  mean_diff: number
  bias_direction: 'ai_higher' | 'ai_lower' | 'balanced'
  mae: number
  rmse: number
  max_abs_diff: number
  max_diff_student: string | null
  within_2_rate: number
  per_student: StudentBenchmarkDiff[]
}

export interface BenchmarkComparison {
  run_a: BenchmarkMetrics
  run_b: BenchmarkMetrics
  /** 公平对比仅在两组都完成评分的共同学生交集上判定胜负 */
  common_students_count: number
  coverage_a: number
  coverage_b: number
  common_run_a: BenchmarkMetrics
  common_run_b: BenchmarkMetrics
  delta_mae: number // common_run_b.mae - common_run_a.mae（负值表示 B 更准）
  delta_rmse: number
  winner: 'A' | 'B' | 'tie' | 'inconclusive'
  warnings: string[]
  summary: string
}

/** 解析人工分 score.json：支持 { id: score }、{ scores: { id: score } } 或 [{ student_id, score }]。 */
export function parseHumanScoresJson(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  if (Array.isArray(raw)) {
    for (const row of raw) {
      if (!row || typeof row !== 'object') continue
      const r = row as Record<string, any>
      const id = String(r.student_id ?? r.id ?? '').trim()
      const sc = Number(r.score ?? r.human_score ?? r.total)
      if (id && Number.isFinite(sc)) out[id] = sc
    }
    return out
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, any>
    const source = obj.scores && typeof obj.scores === 'object' && !Array.isArray(obj.scores)
      ? (obj.scores as Record<string, any>)
      : obj
    for (const [k, v] of Object.entries(source)) {
      if (k === 'schema_version' || k === 'note' || k === 'description') continue
      const sc = typeof v === 'number' ? v : typeof v === 'object' && v !== null ? Number((v as any).score ?? (v as any).total) : Number(v)
      if (Number.isFinite(sc)) out[String(k).trim()] = sc
    }
  }
  return out
}

export async function loadHumanScoresFile(scoreJsonPath: string): Promise<Record<string, number>> {
  const text = await readFile(scoreJsonPath, 'utf8')
  return parseHumanScoresJson(JSON.parse(text))
}

export function extractAiScoresFromState(state: ExamState): Record<string, number> {
  const out: Record<string, number> = {}
  for (const s of state.students) {
    if (Object.keys(s.grades).length > 0) {
      out[s.id] = gradeTotal(s)
    }
  }
  return out
}

export function evaluateBenchmark(
  humanScores: Record<string, number>,
  aiScores: Record<string, number>,
  label = 'ai',
): BenchmarkMetrics {
  const diffs: StudentBenchmarkDiff[] = []
  const missingInAi: string[] = []

  for (const [sid, human] of Object.entries(humanScores)) {
    if (!Number.isFinite(human)) continue
    const ai = aiScores[sid]
    if (typeof ai !== 'number' || !Number.isFinite(ai)) {
      missingInAi.push(sid)
      continue
    }
    const diff = roundScore(ai - human)
    diffs.push({
      student_id: sid,
      human: roundScore(human),
      ai: roundScore(ai),
      diff,
      abs_diff: roundScore(Math.abs(diff)),
    })
  }

  const n = diffs.length
  if (n === 0) {
    return {
      label,
      count: 0,
      missing_in_ai: missingInAi,
      mean_diff: 0,
      bias_direction: 'balanced',
      mae: 0,
      rmse: 0,
      max_abs_diff: 0,
      max_diff_student: null,
      within_2_rate: 0,
      per_student: [],
    }
  }

  const sumDiff = diffs.reduce((s, d) => s + d.diff, 0)
  const sumAbs = diffs.reduce((s, d) => s + d.abs_diff, 0)
  const sumSq = diffs.reduce((s, d) => s + d.diff * d.diff, 0)
  let maxAbs = -1
  let maxStudent: string | null = null
  let within2 = 0
  for (const d of diffs) {
    if (d.abs_diff > maxAbs) {
      maxAbs = d.abs_diff
      maxStudent = d.student_id
    }
    if (d.abs_diff <= 2 + 1e-9) within2++
  }

  const meanDiff = roundScore(sumDiff / n)
  const mae = roundScore(sumAbs / n)
  const rmse = roundScore(Math.sqrt(sumSq / n))
  const bias: BenchmarkMetrics['bias_direction'] =
    meanDiff > 0.05 ? 'ai_higher' : meanDiff < -0.05 ? 'ai_lower' : 'balanced'

  return {
    label,
    count: n,
    missing_in_ai: missingInAi,
    mean_diff: meanDiff,
    bias_direction: bias,
    mae,
    rmse,
    max_abs_diff: roundScore(maxAbs),
    max_diff_student: maxStudent,
    within_2_rate: roundScore(within2 / n),
    per_student: diffs,
  }
}

export function compareBenchmarkRuns(
  humanScores: Record<string, number>,
  runA: { label: string; scores: Record<string, number> },
  runB: { label: string; scores: Record<string, number> },
): BenchmarkComparison {
  const mA = evaluateBenchmark(humanScores, runA.scores, runA.label)
  const mB = evaluateBenchmark(humanScores, runB.scores, runB.label)
  const totalHuman = Object.values(humanScores).filter(v => Number.isFinite(v)).length
  const coverageA = totalHuman > 0 ? roundScore(mA.count / totalHuman) : 0
  const coverageB = totalHuman > 0 ? roundScore(mB.count / totalHuman) : 0

  // 仅在共同学生交集上比较 MAE / RMSE，避免“只做简单题的低覆盖组”靠挑食胜出
  const commonHuman: Record<string, number> = {}
  for (const [sid, h] of Object.entries(humanScores)) {
    if (
      Number.isFinite(h) &&
      typeof runA.scores[sid] === 'number' && Number.isFinite(runA.scores[sid]) &&
      typeof runB.scores[sid] === 'number' && Number.isFinite(runB.scores[sid])
    ) {
      commonHuman[sid] = h
    }
  }
  const commonA = evaluateBenchmark(commonHuman, runA.scores, runA.label)
  const commonB = evaluateBenchmark(commonHuman, runB.scores, runB.label)
  const commonCount = commonA.count

  const warnings: string[] = []
  if (Math.abs(coverageA - coverageB) > 1e-6) {
    warnings.push(`两组覆盖率不一致（${runA.label}: ${(coverageA * 100).toFixed(1)}% vs ${runB.label}: ${(coverageB * 100).toFixed(1)}%），已强制在 ${commonCount} 名共同样本交集上判定精度`)
  }
  if (commonCount === 0) {
    warnings.push('两组没有共同完成评分的学生交集，无法得出可信对比结论')
    return {
      run_a: mA,
      run_b: mB,
      common_students_count: 0,
      coverage_a: coverageA,
      coverage_b: coverageB,
      common_run_a: commonA,
      common_run_b: commonB,
      delta_mae: 0,
      delta_rmse: 0,
      winner: 'inconclusive',
      warnings,
      summary: '无共同样本交集（inconclusive），请补齐覆盖后再比较',
    }
  }

  const deltaMae = roundScore(commonB.mae - commonA.mae)
  const deltaRmse = roundScore(commonB.rmse - commonA.rmse)
  let winner: 'A' | 'B' | 'tie' = 'tie'
  if (Math.abs(deltaMae) > 1e-6) winner = deltaMae < 0 ? 'B' : 'A'
  else if (Math.abs(deltaRmse) > 1e-6) winner = deltaRmse < 0 ? 'B' : 'A'

  const summary = winner === 'tie'
    ? `${commonA.label} 与 ${commonB.label} 在 ${commonCount} 名共同样本上精度持平（MAE=${commonA.mae}, RMSE=${commonA.rmse}）`
    : winner === 'A'
      ? `${commonA.label} 在 ${commonCount} 名共同样本上更准确（MAE ${commonA.mae} vs ${commonB.mae}，RMSE ${commonA.rmse} vs ${commonB.rmse}）`
      : `${commonB.label} 在 ${commonCount} 名共同样本上更准确（MAE ${commonB.mae} vs ${commonA.mae}，RMSE ${commonB.rmse} vs ${commonA.rmse}）`

  return {
    run_a: mA,
    run_b: mB,
    common_students_count: commonCount,
    coverage_a: coverageA,
    coverage_b: coverageB,
    common_run_a: commonA,
    common_run_b: commonB,
    delta_mae: deltaMae,
    delta_rmse: deltaRmse,
    winner,
    warnings,
    summary,
  }
}
