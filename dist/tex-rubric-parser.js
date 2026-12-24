/**
 * .tex 评分标准解析器（借鉴 CPHOS/AI_Scoring src/judge/answer_parser.py）：
 *   支持将标准答案与给分点写在同一个 .tex 文件中，解析为结构化的 ScoringItem[]，
 *   并可直接转换为 ExamRubric / QuestionRubric[] 供 Rubric Engine 与固定前缀缓存使用。
 *
 * 支持语法：
 *   - \begin{problem}[总分]{题目标题} ... \end{problem}
 *   - \begin{problemstatement} ... \end{problemstatement}
 *   - \begin{solution} ... \end{solution}
 *   - \solsubq{小题号}{分值} / \solsubsubq{小小题号}{分值}
 *   - \eqtagscore{评分点ID}{分值}（可位于 \begin{equation}...\end{equation} 内）
 *   - \addtext{文字评分点标签}{分值}
 *   - \begin{multisol} \item 解法一 ... \item 解法二 ... \end{multisol}（多解法）
 */
import { readFile } from 'node:fs/promises';
import { normalizeExamRubric } from "./rubric.js";
const PROBLEM_RE = /\\begin\{problem\}\s*\[(\d+(?:\.\d+)?)\]\s*\{([^}]*)\}/s;
const PROBLEM_STATEMENT_RE = /\\begin\{problemstatement\}([\s\S]*?)\\end\{problemstatement\}/;
const SOLUTION_RE = /\\begin\{solution\}([\s\S]*?)\\end\{solution\}/;
const MULTISOL_RE = /\\begin\{multisol\}([\s\S]*?)\\end\{multisol\}/g;
const EQUATION_ENV_RE = /\\begin\{equation\*?\}([\s\S]*?)\\end\{equation\*?\}/g;
const EQTAGSCORE_RE = /\\eqtagscore\{([^}]*)\}\{(\d+(?:\.\d+)?)\}/g;
const EQTAG_RE = /\\eqtag\{([^}]*)\}/g;
const ADDTEXT_RE = /\\addtext\{([^}]*)\}\{(\d+(?:\.\d+)?)\}/g;
function cleanEquation(raw) {
    return raw
        .replace(EQTAGSCORE_RE, '')
        .replace(EQTAG_RE, '')
        .replace(/%[^\n]*/g, '')
        .trim();
}
function findEnclosingEquation(text, pos) {
    for (const m of text.matchAll(EQUATION_ENV_RE)) {
        const start = m.index ?? 0;
        const end = start + m[0].length;
        if (start <= pos && pos <= end)
            return cleanEquation(m[1] ?? '');
    }
    return '';
}
function findPrecedingText(text, pos) {
    const start = Math.max(0, pos - 300);
    const segment = text.slice(start, pos);
    const lines = segment.split(/\r?\n/);
    const meaningful = [];
    for (let i = lines.length - 1; i >= 0; i--) {
        const stripped = lines[i].trim();
        if (!stripped) {
            if (meaningful.length > 0)
                break;
            continue;
        }
        if (stripped.startsWith('\\solsubq') || stripped.startsWith('\\solsubsubq'))
            continue;
        if (stripped.startsWith('\\begin{') || stripped.startsWith('\\end{'))
            continue;
        meaningful.push(stripped);
        if (meaningful.length >= 3)
            break;
    }
    return meaningful.reverse().join(' ');
}
function parseMultisolBlock(blockText, subQuestion, addtextCounter) {
    const parts = blockText.split(/\\item\b/);
    const solutionParts = parts.length > 1 ? parts.slice(1) : [];
    const items = [];
    solutionParts.forEach((part, solIdx) => {
        const isAlt = solIdx > 0;
        for (const eqMatch of part.matchAll(EQUATION_ENV_RE)) {
            const eqBody = eqMatch[1] ?? '';
            for (const es of eqBody.matchAll(EQTAGSCORE_RE)) {
                items.push({
                    item_type: 'equation',
                    item_id: es[1].trim(),
                    max_score: Number(es[2]),
                    context: cleanEquation(eqBody),
                    sub_question: subQuestion,
                    alternative: isAlt,
                    solution_index: solIdx,
                });
            }
        }
        for (const at of part.matchAll(ADDTEXT_RE)) {
            const label = at[1].trim();
            const nextCount = (addtextCounter.get(label) ?? 0) + 1;
            addtextCounter.set(label, nextCount);
            items.push({
                item_type: 'text',
                item_id: `${label}_${nextCount}`,
                max_score: Number(at[2]),
                context: findPrecedingText(part, at.index ?? 0),
                sub_question: subQuestion,
                alternative: isAlt,
                solution_index: solIdx,
            });
        }
    });
    return items;
}
export function parseTexRubricText(tex) {
    const probMatch = PROBLEM_RE.exec(tex);
    const totalScore = probMatch ? Number(probMatch[1]) : 0;
    const problemTitle = probMatch ? probMatch[2].trim() : 'Untitled Problem';
    const stmtMatch = PROBLEM_STATEMENT_RE.exec(tex);
    const solMatch = SOLUTION_RE.exec(tex);
    const problemStatement = stmtMatch ? stmtMatch[1].trim() : '';
    const solutionText = solMatch ? solMatch[1].trim() : tex;
    const multisolBlocks = [];
    const workingText = solutionText.replace(MULTISOL_RE, (_m, body) => {
        const idx = multisolBlocks.length;
        multisolBlocks.push(body);
        return `\u0000MULTISOL_${idx}\u0000`;
    });
    const items = [];
    let currentSubq = '';
    const addtextCounter = new Map();
    const TOKEN_RE = /\\solsubsubq\{([^}]*)\}\{(\d+(?:\.\d+)?)\}|\\solsubq\{([^}]*)\}\{(\d+(?:\.\d+)?)\}|\u0000MULTISOL_(\d+)\u0000|\\eqtagscore\{([^}]*)\}\{(\d+(?:\.\d+)?)\}|\\addtext\{([^}]*)\}\{(\d+(?:\.\d+)?)\}/g;
    for (const tok of workingText.matchAll(TOKEN_RE)) {
        const pos = tok.index ?? 0;
        if (tok[1] !== undefined) {
            currentSubq = tok[1].trim();
        }
        else if (tok[3] !== undefined) {
            currentSubq = tok[3].trim();
        }
        else if (tok[5] !== undefined) {
            const msIdx = Number(tok[5]);
            items.push(...parseMultisolBlock(multisolBlocks[msIdx] ?? '', currentSubq, addtextCounter));
        }
        else if (tok[6] !== undefined) {
            items.push({
                item_type: 'equation',
                item_id: tok[6].trim(),
                max_score: Number(tok[7]),
                context: findEnclosingEquation(workingText, pos),
                sub_question: currentSubq,
                alternative: false,
                solution_index: 0,
            });
        }
        else if (tok[8] !== undefined) {
            const label = tok[8].trim();
            const nextCount = (addtextCounter.get(label) ?? 0) + 1;
            addtextCounter.set(label, nextCount);
            items.push({
                item_type: 'text',
                item_id: `${label}_${nextCount}`,
                max_score: Number(tok[9]),
                context: findPrecedingText(workingText, pos),
                sub_question: currentSubq,
                alternative: false,
                solution_index: 0,
            });
        }
    }
    return {
        problem_title: problemTitle,
        total_score: totalScore || items.filter(it => !it.alternative).reduce((s, it) => s + it.max_score, 0),
        problem_statement: problemStatement,
        solution_text: solutionText,
        items,
    };
}
export async function parseTexRubricFile(texPath) {
    const tex = await readFile(texPath, 'utf8');
    return parseTexRubricText(tex);
}
/** 将 .tex 解析结果转换为统一 ExamRubric（按小题分组；multisol 备选解法转为可执行 solution_branches）。 */
export function texRubricToExamRubric(parsed, version = '1.0') {
    const bySubq = new Map();
    for (const item of parsed.items) {
        const qid = item.sub_question || parsed.problem_title || '1';
        const list = bySubq.get(qid) ?? [];
        list.push(item);
        bySubq.set(qid, list);
    }
    const toRubricItem = (it) => ({
        id: it.item_id,
        label: it.context ? `${it.item_id}: ${it.context.slice(0, 100)}` : it.item_id,
        max_points: it.max_score,
        partial_credit: true,
        check_relation: it.item_type === 'equation' ? 'equation' : 'proof_step',
    });
    const questions = [];
    for (const [qid, list] of bySubq.entries()) {
        const primary = list.filter(it => !it.alternative);
        const alts = list.filter(it => it.alternative);
        const altBySolIdx = new Map();
        for (const a of alts) {
            const grp = altBySolIdx.get(a.solution_index) ?? [];
            grp.push(a);
            altBySolIdx.set(a.solution_index, grp);
        }
        const altLabels = alts.map(a => `[解法${a.solution_index + 1}] ${a.item_id}(${a.max_score}分): ${a.context.slice(0, 80)}`);
        const rubricItems = primary.map((it, idx) => ({
            ...toRubricItem(it),
            ...(idx === 0 && altLabels.length > 0 ? { alt_methods: altLabels } : {}),
        }));
        const solutionBranches = [...altBySolIdx.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([solIdx, branchItems]) => ({
            id: `sol_${solIdx + 1}`,
            label: `解法 ${solIdx + 1}`,
            items: branchItems.map(toRubricItem),
        }));
        questions.push({
            question_id: qid,
            version,
            type: 'calc',
            max_points: primary.reduce((s, it) => s + it.max_score, 0),
            items: rubricItems,
            ...(solutionBranches.length > 0 ? { solution_branches: solutionBranches } : {}),
        });
    }
    return normalizeExamRubric({
        schema_version: '1.0',
        exam_id: parsed.problem_title,
        version,
        questions,
    });
}
