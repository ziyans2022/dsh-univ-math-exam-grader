/**
 * 手写 LaTeX 转写留档模块（先读后判 / 直接看图判分+保留转写）：
 *   - 每次转写结果以完整 LaTeX（不截断）落盘至 .grader/transcripts/<student_id>.json，留档可查；
 *   - 支持两种模式：
 *       * transcribe_then_grade：先盲转写手写为 LaTeX 并留档，再依据转写判分；
 *       * vision_direct_with_transcript：模型直接看图判分，但同时保留手写 LaTeX 转写便于查错与复核；
 *   - 自动经过 sanitizeTranscript() 清洗 <think> 标签与 VLM 重复循环，并记录模糊符号 `[?]` 计数。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { OCR_TIERS, sanitizeTranscript, type OcrTier } from './ocr.ts'
import { validateLatexMarkdown } from './latex-normalizer.ts'
import { nowIso, stateDirPath } from './state.ts'

export type GradingMode = 'transcribe_then_grade' | 'vision_direct_with_transcript'

export const GRADING_MODES: readonly GradingMode[] = [
  'transcribe_then_grade',
  'vision_direct_with_transcript',
]

export interface QuestionTranscriptInput {
  q: string
  latex: string
  final_answer?: string
  ocr_tier?: OcrTier
  confidence?: number
  note?: string
}

export interface QuestionTranscript {
  q: string
  latex: string
  final_answer?: string
  ocr_tier: OcrTier
  confidence?: number
  ambiguous_count: number
  had_think_strip: boolean
  had_loop_trim: boolean
  note?: string
  recorded_at: string
}

export interface StudentTranscriptArchive {
  schema_version: '1.0'
  student_id: string
  name?: string
  page?: string
  grading_mode: GradingMode
  updated_at: string
  items: Record<string, QuestionTranscript>
}

export function safeStudentFilename(studentId: string): string {
  return String(studentId).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64) || 'unknown'
}

export function transcriptFilePath(folder: string, stateDir: string, studentId: string): string {
  return join(stateDirPath(folder, stateDir), 'transcripts', `${safeStudentFilename(studentId)}.json`)
}

export async function loadStudentTranscript(
  folder: string,
  stateDir: string,
  studentId: string,
): Promise<StudentTranscriptArchive | null> {
  try {
    const text = await readFile(transcriptFilePath(folder, stateDir, studentId), 'utf8')
    const raw = JSON.parse(text) as StudentTranscriptArchive
    if (!raw || typeof raw !== 'object' || !raw.items) return null
    return raw
  } catch {
    return null
  }
}

export async function saveStudentTranscript(
  folder: string,
  stateDir: string,
  opts: {
    student_id: string
    name?: string
    page?: string
    grading_mode?: GradingMode
    items: QuestionTranscriptInput[]
  },
): Promise<{ path: string; archive: StudentTranscriptArchive; saved_questions: string[]; warnings: string[] }> {
  const existing = await loadStudentTranscript(folder, stateDir, opts.student_id)
  const mode: GradingMode = opts.grading_mode && GRADING_MODES.includes(opts.grading_mode)
    ? opts.grading_mode
    : existing?.grading_mode ?? 'transcribe_then_grade'

  const archive: StudentTranscriptArchive = {
    schema_version: '1.0',
    student_id: opts.student_id,
    ...(opts.name ? { name: opts.name } : existing?.name ? { name: existing.name } : {}),
    ...(opts.page ? { page: opts.page } : existing?.page ? { page: existing.page } : {}),
    grading_mode: mode,
    updated_at: nowIso(),
    items: { ...(existing?.items ?? {}) },
  }

  const savedQuestions: string[] = []
  const warnings: string[] = []
  for (const item of opts.items ?? []) {
    const q = String(item.q ?? '').trim()
    if (!q) continue
    const cleaned = sanitizeTranscript(String(item.latex ?? ''))
    const latexCheck = validateLatexMarkdown(cleaned.text)
    const tier: OcrTier = item.ocr_tier && OCR_TIERS.includes(item.ocr_tier) ? item.ocr_tier : 'native-vision'
    const entry: QuestionTranscript = {
      q,
      latex: latexCheck.normalized,
      ocr_tier: tier,
      ambiguous_count: cleaned.ambiguousCount,
      had_think_strip: cleaned.hadThinkStrip,
      had_loop_trim: cleaned.hadLoopTrim,
      recorded_at: nowIso(),
    }
    for (const w of latexCheck.warnings) {
      warnings.push(`第${q}题 LaTeX 校验：${w}`)
    }
    if (item.final_answer !== undefined && String(item.final_answer).trim()) {
      entry.final_answer = sanitizeTranscript(String(item.final_answer)).text
    }
    if (typeof item.confidence === 'number' && Number.isFinite(item.confidence)) {
      entry.confidence = Math.max(0, Math.min(1, Number(item.confidence.toFixed(4))))
    }
    if (item.note && String(item.note).trim()) {
      entry.note = String(item.note).trim().slice(0, 200)
    }
    if (cleaned.ambiguousCount > 0) {
      warnings.push(`第${q}题转写含 ${cleaned.ambiguousCount} 处模糊符号 [?]，建议裁剪放大复核`)
    }
    archive.items[q] = entry
    savedQuestions.push(q)
  }

  const dir = join(stateDirPath(folder, stateDir), 'transcripts')
  await mkdir(dir, { recursive: true })
  const target = transcriptFilePath(folder, stateDir, opts.student_id)
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  await writeFile(tmp, JSON.stringify(archive, null, 2) + '\n', 'utf8')
  await rename(tmp, target)

  return { path: target, archive, saved_questions: savedQuestions, warnings }
}
