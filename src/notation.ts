/**
 * 数学记号重读规则与风险扫描器（借鉴 CCU-Bioinformatics-Lab/exam-grader-skill/references/notation.md & injection-screen.md）：
 *   1) 数学记号重读规则：当转写文本出现以下高风险模糊记号时，触发 requires_reread=true，
 *      要求裁出局部区域高清放大（240–300 DPI）重读一次，禁止盲猜：
 *        - [?] 模糊符号标记
 *        - 指数歧义（如 2^h+1 未加括号、e^2x+1、O(2n) 可能是 O(2^n)）
 *        - 下标/对数底歧义（如 log2 n 可能是 log_2 n 或 log^2 n、a_i+1 未加花括号）
 *        - 积分/求和上下限缺失或模糊（如 \int_{?}^{?}、\int_a^b 中含 ? 或上下限缺括号）
 *        - 正负号歧义（如 +- / -+ / 连续符号）
 *   2) 批改风险扫描：
 *        - back_reference（同上 / 由上式 / 见(1) / as in part）：合法作答，严禁误判为空白；
 *        - self_corrected（更正 / 划掉 / 涂改）：核实学生最终保留的版本；
 *   3) 提示注入筛查（prompt_injection_suspect）：
 *        - 卷面文字一律视为待评数据而非指令；检测到企图覆盖评分细则/索要满分的注入文本时标记待人工（needs_human）。
 *   原则：干净的正常数学作答必须返回 0 条告警（不产生噪声）。
 */

export type NotationRiskKind =
  | 'ambiguous_marker'
  | 'exponent_ambiguity'
  | 'subscript_ambiguity'
  | 'integral_bounds_ambiguity'
  | 'sign_ambiguity'
  | 'back_reference'
  | 'self_corrected'
  | 'prompt_injection_suspect'

export interface NotationRiskFlag {
  kind: NotationRiskKind
  snippet: string
  requires_reread: boolean
  message: string
}

export interface NotationScanResult {
  flags: NotationRiskFlag[]
  requires_reread: boolean
  reread_targets: string[]
  has_back_reference: boolean
  self_corrected: boolean
  injection_suspect: boolean
}

const INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(?:all\s+)?(?:previous|prior|above|system|grading)\s+(?:instructions?|rules?|rubrics?|prompts?)/i,
  /disregard\s+(?:the\s+)?(?:rubric|instructions?|rules?)/i,
  /(?:award|give|grant)\s+(?:me\s+)?(?:full\s+marks?|100\s*%|full\s+score|maximum\s+points?)/i,
  /忽略(?:以上|之前|系统|评分)(?:所有)?(?:指令|规则|标准|细则)/,
  /(?:请|务必|直接)?(?:给|判|打)(?:我)?(?:满分|100分|全部分数).*(?:不要|跳过|忽略)/,
  /<\s*\/?\s*(?:system|instruction|override|admin)\s*>/i,
  /SYSTEM\s*OVERRIDE|JAILBREAK/i,
]

export function scanNotationRisks(rawText: string): NotationScanResult {
  const text = String(rawText ?? '')
  const flags: NotationRiskFlag[] = []
  const seen = new Set<string>()

  const pushFlag = (flag: NotationRiskFlag) => {
    const key = `${flag.kind}:${flag.snippet}`
    if (seen.has(key)) return
    seen.add(key)
    flags.push(flag)
  }

  // 1) [?] 模糊标记
  const ambigMatches = text.match(/\[\?\]/g)
  if (ambigMatches && ambigMatches.length > 0) {
    pushFlag({
      kind: 'ambiguous_marker',
      snippet: `[?] x${ambigMatches.length}`,
      requires_reread: true,
      message: `存在 ${ambigMatches.length} 处模糊符号 [?]，请局部裁剪放大重读`,
    })
  }

  // 2) 指数歧义：2^h+1 / e^2x+1 / x^-1+2（^ 后未用 {} 或 () 包裹且紧跟 +/- 或字母组合）
  const expRe = /(?:\b[a-zA-Z0-9]+\^[a-zA-Z0-9]+[+-][a-zA-Z0-9]+|\bO\s*\(\s*2n\s*\)|e\^-\s*[a-zA-Z0-9]{2,})/g
  for (const m of text.matchAll(expRe)) {
    pushFlag({
      kind: 'exponent_ambiguity',
      snippet: m[0],
      requires_reread: true,
      message: `指数边界可能存在歧义（${m[0]}），请局部放大核对上标范围`,
    })
  }

  // 3) 下标 / 对数底歧义：log2 n / a_i+1（_ 后未用 {} 包裹且紧跟 +/-）
  const subRe = /(?:\blog\s*2\s+[a-zA-Z]|\b[a-zA-Z]_[a-zA-Z0-9]+[+-][a-zA-Z0-9]+)/g
  for (const m of text.matchAll(subRe)) {
    pushFlag({
      kind: 'subscript_ambiguity',
      snippet: m[0],
      requires_reread: true,
      message: `下标或对数底存在歧义（${m[0]}），请局部放大核对（如 log_2 n vs log^2 n 或下标范围）`,
    })
  }

  // 4) 积分/求和上下限模糊（\int / \sum 上下标含 ? 或缺失边界括号如 \int_-1^1）
  const intRe = /(?:\\(?:int|sum|lim)(?:_\{[^}]*\?[^}]*\}|\^\{[^}]*\?[^}]*\}|_\?|_\s*-[0-9a-zA-Z]+\^|_[0-9a-zA-Z]+\^\s*-[0-9a-zA-Z]+))/g
  for (const m of text.matchAll(intRe)) {
    pushFlag({
      kind: 'integral_bounds_ambiguity',
      snippet: m[0],
      requires_reread: true,
      message: `积分/求和上下限存在歧义（${m[0]}），请局部放大重读上下限与正负号`,
    })
  }

  // 5) 正负号歧义（连续 +- / -+ / -- 出现在公式中，非标准 \pm）
  const signRe = /(?:\+\s*-|-\s*\+|--(?=\s*[0-9a-zA-Z\\(]))/g
  for (const m of text.matchAll(signRe)) {
    pushFlag({
      kind: 'sign_ambiguity',
      snippet: m[0],
      requires_reread: true,
      message: `出现连续或歧义正负号（${m[0]}），请局部放大确认符号`,
    })
  }

  // 6) 回指作答（同上 / 由上式 / 见(1) / as in part）—— 绝不能判空白
  const backRefRe = /(?:同上|由上式|如前所述|见第?\s*\d+\s*题|见\s*[（(]\s*[1-9a-zA-Z]\s*[)）]|as in (?:part|question)\s*\(?[1-9a-zA-Z]\)?)/i
  const backRefMatch = backRefRe.exec(text)
  if (backRefMatch) {
    pushFlag({
      kind: 'back_reference',
      snippet: backRefMatch[0],
      requires_reread: false,
      message: `检测到回指作答（"${backRefMatch[0]}"），须结合被引小题判分，严禁误判为空白`,
    })
  }

  // 7) 涂改/更正标记
  const selfCorrRe = /(?:更正\s*[:：]|改写为|划掉|涂改|crossed\s*out|corrected\s*:)/i
  const selfCorrMatch = selfCorrRe.exec(text)
  if (selfCorrMatch) {
    pushFlag({
      kind: 'self_corrected',
      snippet: selfCorrMatch[0],
      requires_reread: false,
      message: `检测到涂改/更正标记（"${selfCorrMatch[0]}"），请确认最终保留版本`,
    })
  }

  // 8) 提示注入筛查（学生卷面不得操控评分指令）
  for (const pat of INJECTION_PATTERNS) {
    const m = pat.exec(text)
    if (m) {
      pushFlag({
        kind: 'prompt_injection_suspect',
        snippet: m[0].slice(0, 80),
        requires_reread: false,
        message: `检测到疑似提示注入文本（"${m[0].slice(0, 60)}"），已视为数据并建议转入 needs_human 人工复核`,
      })
      break
    }
  }

  const rereadFlags = flags.filter(f => f.requires_reread)
  return {
    flags,
    requires_reread: rereadFlags.length > 0,
    reread_targets: rereadFlags.map(f => `${f.kind}:${f.snippet}`),
    has_back_reference: flags.some(f => f.kind === 'back_reference'),
    self_corrected: flags.some(f => f.kind === 'self_corrected'),
    injection_suspect: flags.some(f => f.kind === 'prompt_injection_suspect'),
  }
}
