/**
 * Prompt 模板加载器（Prompt 与代码分离，借鉴 CPHOS/AI_Scoring src/prompt/loader.py）：
 *   - 零外部依赖解析 prompts/recognize.yaml 与 prompts/judge.yaml（支持 |、>-、一级与二级嵌套映射）；
 *   - 支持 --strictness (0 | 1 | 2) 与 --verbosity ('score_only' | 'brief' | 'full') 动态拼装 Prompt；
 *   - 支持用户传入自定义 YAML 路径，改 Prompt 无需改任何代码。
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

export type StrictnessLevel = 0 | 1 | 2
export type VerbosityLevel = 'score_only' | 'brief' | 'full'

export const STRICTNESS_LEVELS: readonly StrictnessLevel[] = [0, 1, 2]
export const VERBOSITY_LEVELS: readonly VerbosityLevel[] = ['score_only', 'brief', 'full']

/** 规范化严厉度档位（默认 1：标准/中间档） */
export function normalizeStrictness(v: unknown, fallback: StrictnessLevel = 1): StrictnessLevel {
  if (v === 0 || v === '0') return 0
  if (v === 1 || v === '1') return 1
  if (v === 2 || v === '2') return 2
  return fallback
}

/** 轻量级 YAML 解析器：覆盖本项目 prompts/*.yaml 使用的块标量（| / >-）、标量与两层映射。 */
export function parseSimpleYaml(text: string): Record<string, any> {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const root: Record<string, any> = {}
  let i = 0

  function parseBlock(minIndent: number, folded: boolean): string {
    const buf: string[] = []
    let blockIndent: number | null = null
    while (i < lines.length) {
      const ln = lines[i]!
      if (ln.trim() === '') {
        buf.push('')
        i++
        continue
      }
      const indent = ln.length - ln.trimStart().length
      if (indent < minIndent) break
      if (blockIndent === null) blockIndent = indent
      buf.push(ln.slice(Math.min(blockIndent, indent)))
      i++
    }
    while (buf.length > 0 && buf[buf.length - 1] === '') buf.pop()
    if (folded) {
      return buf.map(l => l.trim()).join(' ').replace(/\s+/g, ' ').trim()
    }
    return buf.join('\n').trimEnd()
  }

  let currentMap: Record<string, any> | null = null
  let currentMapIndent = -1

  while (i < lines.length) {
    const ln = lines[i]!
    const trimmed = ln.trim()
    if (!trimmed || trimmed.startsWith('#')) {
      i++
      continue
    }
    const indent = ln.length - ln.trimStart().length
    if (currentMap && indent <= currentMapIndent) {
      currentMap = null
      currentMapIndent = -1
    }
    const target = currentMap ?? root
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed)
    if (!m) {
      i++
      continue
    }
    const key = m[1]!
    const rest = m[2]!.trim()
    i++
    if (rest === '|' || rest === '|-' || rest === '>' || rest === '>-') {
      const folded = rest.startsWith('>')
      target[key] = parseBlock(indent + 1, folded)
    } else if (rest === '') {
      const child: Record<string, any> = {}
      target[key] = child
      currentMap = child
      currentMapIndent = indent
    } else {
      target[key] = rest.replace(/^["'](.*)["']$/, '$1')
    }
  }

  return root
}

export function defaultPromptPath(name: 'recognize' | 'judge'): string {
  const dir = fileURLToPath(new URL('.', import.meta.url))
  return resolve(dir, '..', 'prompts', `${name}.yaml`)
}

export async function loadPromptYaml(nameOrPath: 'recognize' | 'judge' | string): Promise<Record<string, any>> {
  const path = nameOrPath === 'recognize' || nameOrPath === 'judge'
    ? defaultPromptPath(nameOrPath)
    : nameOrPath
  const raw = await readFile(path, 'utf8')
  return parseSimpleYaml(raw)
}

export async function buildRenderedPrompt(opts: {
  mode: 'recognize' | 'judge' | 'direct'
  strictness?: StrictnessLevel
  verbosity?: VerbosityLevel
  rubricPrefix?: string
  yamlPath?: string
}): Promise<{ system: string; user: string; strictness: StrictnessLevel; verbosity: VerbosityLevel }> {
  const strictness: StrictnessLevel =
    opts.strictness === 0 || opts.strictness === 1 || opts.strictness === 2 ? opts.strictness : 1
  const verbosity: VerbosityLevel =
    opts.verbosity && VERBOSITY_LEVELS.includes(opts.verbosity) ? opts.verbosity : 'brief'

  if (opts.mode === 'recognize') {
    const doc = await loadPromptYaml(opts.yamlPath ?? 'recognize')
    return {
      system: String(doc.system ?? ''),
      user: String(doc.user ?? ''),
      strictness,
      verbosity,
    }
  }

  const doc = await loadPromptYaml(opts.yamlPath ?? 'judge')
  const baseSystem = opts.mode === 'direct' ? String(doc.direct_system ?? doc.system ?? '') : String(doc.system ?? '')
  const strictText = String(doc.strictness_rules?.[String(strictness)] ?? '')
  const verbText = String(doc.verbosity_rules?.[verbosity] ?? '')

  const systemParts: string[] = []
  if (opts.rubricPrefix) systemParts.push(opts.rubricPrefix)
  systemParts.push(baseSystem)
  if (strictText) systemParts.push(strictText)
  if (verbText) systemParts.push(verbText)

  const user = opts.mode === 'direct'
    ? '请直接阅读所附学生答卷图像，按评分细则逐给分点判分并保留 LaTeX 转写。'
    : '请依据评分细则，对已通过覆盖核对的学生 LaTeX 转写文本逐给分点判分。'

  return {
    system: systemParts.filter(Boolean).join('\n\n'),
    user,
    strictness,
    verbosity,
  }
}
