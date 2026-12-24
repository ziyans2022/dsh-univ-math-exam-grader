/**
 * OCR / 视觉转写抗幻觉清洗工具（借鉴 optimeta/paideia vision_ocr.py）：
 *   1) 剔除泄漏的 <think>...</think> 推理标签；
 *   2) 行级去重：仅折叠连续 3 行以上完全相同的非空行（保留学生正常的重复书写）；
 *   3) 行尾 3-peat n-gram 循环截断（防止 VLM 解码死循环污染转写文本）；
 *   4) 统计模糊符号标记 `[?]` 数量，避免模型把看不清的字默默脑补成正确结果。
 */

export type OcrTier = 'native-vision' | 'local-vlm' | 'tesseract' | 'manual'

export const OCR_TIERS: readonly OcrTier[] = ['native-vision', 'local-vlm', 'tesseract', 'manual']

export interface OcrMetadata {
  tier: OcrTier
  confidence?: number
  ambiguous_count: number
  had_loop_trim: boolean
  had_think_strip: boolean
}

export interface TranscriptSanitizeResult {
  raw_text: string
  text: string
  modified: boolean
  ambiguousCount: number
  hadLoopTrim: boolean
  hadThinkStrip: boolean
}

function stripNgramTail(line: string, n = 5, maxRepeats = 3): { line: string; trimmed: boolean } {
  const tokens = line.split(/\s+/).filter(Boolean)
  if (tokens.length < n * maxRepeats) return { line, trimmed: false }
  const tail = tokens.slice(-n * maxRepeats)
  const window = tail.slice(0, n)
  let matched = true
  for (let i = 1; i < maxRepeats; i++) {
    for (let j = 0; j < n; j++) {
      if (tail[i * n + j] !== window[j]) {
        matched = false
        break
      }
    }
    if (!matched) break
  }
  if (!matched) return { line, trimmed: false }
  return { line: tokens.slice(0, -n * (maxRepeats - 1)).join(' '), trimmed: true }
}

export function stripThinkBlocks(raw: string): { text: string; stripped: boolean } {
  const withoutBlocks = raw.replace(/<think>[\s\S]*?<\/think>/gi, '')
  const withoutTags = withoutBlocks.replace(/<\/?think>/gi, '')
  return { text: withoutTags, stripped: withoutTags !== raw }
}

export function dedupeLoops(raw: string): { text: string; trimmed: boolean } {
  const kept: string[] = []
  let runNorm: string | null = null
  let runCount = 0
  let trimmed = false

  for (const ln of raw.split(/\r?\n/)) {
    const norm = ln.trim().replace(/\s+/g, ' ')
    if (norm && norm === runNorm) {
      runCount++
      if (runCount >= 3) {
        trimmed = true
        continue
      }
    } else {
      runNorm = norm || null
      runCount = 1
    }
    const tail = stripNgramTail(ln)
    if (tail.trimmed) trimmed = true
    kept.push(tail.line)
  }

  return { text: kept.join('\n').trim(), trimmed }
}

export function countAmbiguousGlyphs(text: string): number {
  const matches = text.match(/\[\?\]/g)
  return matches ? matches.length : 0
}

export function sanitizeTranscript(raw: string): TranscriptSanitizeResult {
  const rawText = String(raw ?? '')
  const think = stripThinkBlocks(rawText)
  const deduped = dedupeLoops(think.text)
  return {
    raw_text: rawText,
    text: deduped.text,
    modified: deduped.text !== rawText.trim(),
    ambiguousCount: countAmbiguousGlyphs(deduped.text),
    hadLoopTrim: deduped.trimmed,
    hadThinkStrip: think.stripped,
  }
}

export function buildOcrMeta(
  raw: string,
  tier: OcrTier = 'native-vision',
  confidence?: number,
): OcrMetadata {
  const res = sanitizeTranscript(raw)
  const meta: OcrMetadata = {
    tier,
    ambiguous_count: res.ambiguousCount,
    had_loop_trim: res.hadLoopTrim,
    had_think_strip: res.hadThinkStrip,
  }
  if (typeof confidence === 'number' && Number.isFinite(confidence)) {
    meta.confidence = Math.max(0, Math.min(1, Number(confidence.toFixed(4))))
  }
  return meta
}
