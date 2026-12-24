/**
 * LaTeX Markdown 规范化与校验模块（借鉴 CPHOS/AI_Scoring latex_normalizer.py & validation.py）：
 *   1) normalizeLatexMarkdown：
 *        - 统一换行符与空白、折叠 3 行以上空行；
 *        - \uppi -> \pi；
 *        - 规范化 $...\text{ unit }...$ 内部空白；
 *        - 清理多余的零宽字符。
 *   2) validateLatexMarkdown：
 *        - 空文本告警；
 *        - 行内/行间数学分隔符 $ / $$ 平衡校验；
 *        - 花括号 {} 平衡校验；
 *        - \begin{env} 与 \end{env} 成对校验。
 */
export function normalizeLatexMarkdown(raw) {
    let text = String(raw ?? '');
    text = text.replace(/[\u200B-\u200D\uFEFF]/g, '');
    text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    // 折叠行内连续空格与制表符（保留换行）
    text = text.replace(/[ \t]+/g, ' ');
    // 去掉行尾空白
    text = text.replace(/ +\n/g, '\n');
    // 折叠 3 个及以上连续换行
    text = text.replace(/\n{3,}/g, '\n\n');
    // \uppi -> \pi
    text = text.replace(/\\uppi\b/g, '\\pi');
    // 规范化 $...\text{ unit }...$ 内的单位空白
    text = text.replace(/\$([^$]*?)\\text\{([^{}]+)\}([^$]*?)\$/g, (_m, pre, inner, post) => {
        return `$${pre}\\text{${String(inner).trim()}}${post}$`;
    });
    return text.trim();
}
export function validateLatexMarkdown(raw) {
    const normalized = normalizeLatexMarkdown(raw);
    const warnings = [];
    if (!normalized) {
        warnings.push('转写内容为空（Transcription is empty）');
        return { valid: false, warnings, normalized };
    }
    // 忽略转义的 \$，分别检查 $$ 与单个 $
    const unescaped = normalized.replace(/\\\$/g, '');
    const displayDelims = unescaped.match(/\$\$/g) ?? [];
    if (displayDelims.length % 2 !== 0) {
        warnings.push('行间公式分隔符 $$ 未成对闭合（Unbalanced display math delimiters）');
    }
    const withoutDisplay = unescaped.replace(/\$\$/g, '');
    const inlineDelims = withoutDisplay.match(/\$/g) ?? [];
    if (inlineDelims.length % 2 !== 0) {
        warnings.push('行内公式分隔符 $ 未成对闭合（Unbalanced inline math delimiters）');
    }
    // 检查非转义花括号 {} 平衡
    const noEscBraces = normalized.replace(/\\[{}]/g, '');
    let depth = 0;
    let unbalancedBrace = false;
    for (const ch of noEscBraces) {
        if (ch === '{')
            depth++;
        else if (ch === '}') {
            depth--;
            if (depth < 0) {
                unbalancedBrace = true;
                break;
            }
        }
    }
    if (unbalancedBrace || depth !== 0) {
        warnings.push('LaTeX 花括号 {} 未平衡（Unbalanced braces）');
    }
    // 检查 \begin{env} 与 \end{env} 匹配
    const envStack = [];
    const envRe = /\\(begin|end)\{([a-zA-Z0-9*]+)\}/g;
    for (const m of normalized.matchAll(envRe)) {
        const kind = m[1];
        const env = m[2];
        if (kind === 'begin') {
            envStack.push(env);
        }
        else {
            const top = envStack.pop();
            if (top !== env) {
                warnings.push(`LaTeX 环境不匹配：\\end{${env}} 对应 \\begin{${top ?? '无'}}`);
                break;
            }
        }
    }
    if (envStack.length > 0) {
        warnings.push(`LaTeX 环境未闭合：${envStack.map(e => `\\begin{${e}}`).join(', ')}`);
    }
    return { valid: warnings.length === 0, warnings, normalized };
}
