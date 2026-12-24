/**
 * 客观题程序判分引擎（选择题 / 判断题 / 填空题）：
 *   核心原则：选择题和填空题不让模型判分！模型只转写学生作答（student_answer），
 *   对错与得分完全由程序确定性判断：
 *     - 选择题（choice）：标准化选项字母（支持单选/多选、全角字母、乱序、标点清洗）后精确比对；
 *     - 判断题（judge）：标准化 T/F、对/错、√/× 后精确比对；
 *     - 填空题（fill）：优先调用 SymPy 做精确符号等价性比对（如 1/2 与 0.5、\frac{1}{2} 与 0.5）；
 *       若本机未安装 SymPy 或涉及区间/集合/矩阵等结构，自动无缝回退至内置符号/精确证书验证器（equiv.ts），
 *       并诚实标注所用 backend。
 */
import { checkEquivalence, isAutoConfirmed, toEvidenceStatus } from "./equiv.js";
import { sanitizeTranscript } from "./ocr.js";
import { roundScore } from "./state.js";
import { probeExternalVerifiers, verifyWithSymPy } from "./verifiers.js";
export const OBJECTIVE_TYPES = ['choice', 'judge', 'fill'];
export function isObjectiveType(t) {
    return t === 'choice' || t === 'judge' || t === 'fill';
}
function stripAnswerNoise(raw) {
    let s = sanitizeTranscript(String(raw ?? '')).text.trim();
    s = s.replace(/^\$\$|\$\$$/g, '').replace(/^\$|\$$/g, '').trim();
    s = s.replace(/\\boxed\s*\{([^{}]*)\}/g, '$1');
    s = s.replace(/^(?:标准)?答案\s*[:：]\s*|^答\s*[:：]\s*|^选\s*/i, '').trim();
    return s;
}
function isBlankAnswer(raw, standard) {
    const s = stripAnswerNoise(raw);
    if (!s)
        return true;
    if (/^(?:空|空白|未答|未作答|略|无作答|blank|none|-|—|\/)$/i.test(s))
        return true;
    if (/^无$/.test(s) && !/无解|空集|∅/.test(standard))
        return true;
    return false;
}
/** 标准化选择题选项：全角转半角、提取 A-Z、去重并按字典序排列。 */
export function normalizeChoiceAnswer(raw) {
    let s = stripAnswerNoise(raw);
    // 全角 A-Z -> 半角 A-Z
    s = s.replace(/[Ａ-Ｚ]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
    s = s.replace(/[ａ-ｚ]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
    const letters = s.toUpperCase().match(/[A-H]/g);
    if (!letters || letters.length === 0)
        return '';
    return [...new Set(letters)].sort().join('');
}
/** 标准化判断题作答：映射为 'T' / 'F' / ''。 */
export function normalizeJudgeAnswer(raw) {
    const s = stripAnswerNoise(raw).replace(/[()（）\[\]【】.。]/g, '').trim();
    if (/^(?:T|TRUE|Y|YES|1|对|正确|√|✓|✔|是)$/i.test(s))
        return 'T';
    if (/^(?:F|FALSE|N|NO|0|错|错误|×|✗|✘|否)$/i.test(s))
        return 'F';
    return '';
}
function shouldTrySymPy(standard, candidate, mode) {
    if (mode && mode !== 'auto' && mode !== 'expr')
        return false;
    const combined = `${standard} ${candidate}`;
    // 区间、集合、矩阵、方程、无解、±、或等结构交给内置 equiv 处理
    if (/[=<>≤≥∪∩∅±]|\\pm|\\cup|\\cap|\\begin\{|\[.*,.*\]|无解|或/.test(combined))
        return false;
    return true;
}
export async function gradeObjectiveItem(item, opts = {}) {
    const q = String(item.q).trim();
    const maxPts = roundScore(Math.max(0, Number(item.max_points ?? 0)));
    const stdRaw = String(item.standard_answer ?? '').trim();
    const stuCleaned = sanitizeTranscript(String(item.student_answer ?? ''));
    const stuRaw = stuCleaned.text.trim();
    // 模糊标记 [?] 直接标记待复核，不自动确认
    const hasAmbiguous = stuCleaned.ambiguousCount > 0;
    if (isBlankAnswer(stuRaw, stdRaw)) {
        return {
            q,
            type: item.type,
            standard_answer: stdRaw,
            student_answer: stuRaw,
            verdict: 'blank',
            score: 0,
            max_points: maxPts,
            backend: 'blank',
            evidence_status: 'blank',
            auto_confirmed: false,
            needs_review: true,
            detail: '学生作答为空，建议用 ink_check 复核是否为淡笔迹',
        };
    }
    // 1) 选择题：纯程序比对
    if (item.type === 'choice') {
        const stdNorm = normalizeChoiceAnswer(stdRaw);
        const stuNorm = normalizeChoiceAnswer(stuRaw);
        if (!stdNorm || !stuNorm || hasAmbiguous) {
            return {
                q,
                type: 'choice',
                standard_answer: stdRaw,
                student_answer: stuRaw,
                normalized_standard: stdNorm,
                normalized_student: stuNorm,
                verdict: 'wrong',
                score: 0,
                max_points: maxPts,
                backend: 'exact-choice',
                evidence_status: hasAmbiguous ? 'ocr_ambiguous' : 'parse_error',
                auto_confirmed: false,
                needs_review: true,
                detail: hasAmbiguous
                    ? `转写含 ${stuCleaned.ambiguousCount} 处 [?]，需裁剪复核`
                    : `无法解析选项字母（标准="${stdRaw}"，学生="${stuRaw}"）`,
            };
        }
        if (stdNorm === stuNorm) {
            return {
                q,
                type: 'choice',
                standard_answer: stdRaw,
                student_answer: stuRaw,
                normalized_standard: stdNorm,
                normalized_student: stuNorm,
                verdict: 'correct',
                score: maxPts,
                max_points: maxPts,
                backend: 'exact-choice',
                evidence_status: 'exact_certificate',
                auto_confirmed: true,
                needs_review: false,
                detail: `选项完全一致（${stuNorm}）`,
            };
        }
        // 多选题漏选按比例给分（仅当开启 partial_choice 且无错选）
        if (item.partial_choice && stdNorm.length > 1 && stuNorm.length > 0 && [...stuNorm].every(c => stdNorm.includes(c))) {
            const partialScore = roundScore((maxPts * stuNorm.length) / stdNorm.length);
            return {
                q,
                type: 'choice',
                standard_answer: stdRaw,
                student_answer: stuRaw,
                normalized_standard: stdNorm,
                normalized_student: stuNorm,
                verdict: 'partial',
                score: partialScore,
                max_points: maxPts,
                backend: 'exact-choice',
                evidence_status: 'exact_certificate',
                auto_confirmed: true,
                needs_review: false,
                detail: `多选漏选（选 ${stuNorm}，标答 ${stdNorm}），按比例给 ${partialScore}/${maxPts}`,
            };
        }
        return {
            q,
            type: 'choice',
            standard_answer: stdRaw,
            student_answer: stuRaw,
            normalized_standard: stdNorm,
            normalized_student: stuNorm,
            verdict: 'wrong',
            score: 0,
            max_points: maxPts,
            backend: 'exact-choice',
            evidence_status: 'counterexample_found',
            auto_confirmed: true,
            needs_review: false,
            detail: `选项不符（学生 ${stuNorm} ≠ 标答 ${stdNorm}）`,
        };
    }
    // 2) 判断题：纯程序比对
    if (item.type === 'judge') {
        const stdNorm = normalizeJudgeAnswer(stdRaw);
        const stuNorm = normalizeJudgeAnswer(stuRaw);
        if (!stdNorm || !stuNorm || hasAmbiguous) {
            return {
                q,
                type: 'judge',
                standard_answer: stdRaw,
                student_answer: stuRaw,
                normalized_standard: stdNorm,
                normalized_student: stuNorm,
                verdict: 'wrong',
                score: 0,
                max_points: maxPts,
                backend: 'exact-judge',
                evidence_status: hasAmbiguous ? 'ocr_ambiguous' : 'parse_error',
                auto_confirmed: false,
                needs_review: true,
                detail: hasAmbiguous
                    ? `转写含 ${stuCleaned.ambiguousCount} 处 [?]，需裁剪复核`
                    : `无法解析判断题作答（标准="${stdRaw}"，学生="${stuRaw}"）`,
            };
        }
        const ok = stdNorm === stuNorm;
        return {
            q,
            type: 'judge',
            standard_answer: stdRaw,
            student_answer: stuRaw,
            normalized_standard: stdNorm,
            normalized_student: stuNorm,
            verdict: ok ? 'correct' : 'wrong',
            score: ok ? maxPts : 0,
            max_points: maxPts,
            backend: 'exact-judge',
            evidence_status: ok ? 'exact_certificate' : 'counterexample_found',
            auto_confirmed: true,
            needs_review: false,
            detail: ok ? `判断正确（${stuNorm}）` : `判断错误（学生 ${stuNorm} ≠ 标答 ${stdNorm}）`,
        };
    }
    // 3) 填空题：优先 SymPy 等价性比对，不可用或复杂结构时回退至内置 equiv
    if (hasAmbiguous) {
        return {
            q,
            type: 'fill',
            standard_answer: stdRaw,
            student_answer: stuRaw,
            verdict: 'wrong',
            score: 0,
            max_points: maxPts,
            backend: 'builtin-equiv',
            evidence_status: 'ocr_ambiguous',
            auto_confirmed: false,
            needs_review: true,
            detail: `填空转写含 ${stuCleaned.ambiguousCount} 处模糊符号 [?]，请先裁剪核实`,
        };
    }
    const preferSymPy = opts.preferSymPy !== false;
    const canTrySymPy = preferSymPy && opts.sympyAvailable !== false && shouldTrySymPy(stdRaw, stuRaw, item.mode);
    if (canTrySymPy) {
        const spRes = await verifyWithSymPy({
            task: 'expr_identity',
            standard: stdRaw,
            candidate: stuRaw,
            variables: item.variables,
        });
        if (spRes.available && spRes.evidence_status === 'symbolically_proved') {
            return {
                q,
                type: 'fill',
                standard_answer: stdRaw,
                student_answer: stuRaw,
                verdict: 'correct',
                score: maxPts,
                max_points: maxPts,
                backend: 'sympy',
                evidence_status: 'symbolically_proved',
                auto_confirmed: true,
                needs_review: false,
                detail: spRes.detail,
            };
        }
        if (spRes.available &&
            (spRes.evidence_status === 'counterexample_found' || spRes.evidence_status === 'symbolically_disproved') &&
            !(item.tolerance && item.tolerance > 0)) {
            return {
                q,
                type: 'fill',
                standard_answer: stdRaw,
                student_answer: stuRaw,
                verdict: 'wrong',
                score: 0,
                max_points: maxPts,
                backend: 'sympy',
                evidence_status: spRes.evidence_status,
                auto_confirmed: true,
                needs_review: false,
                detail: spRes.detail,
            };
        }
    }
    // 回退至内置确定性等价判定（支持 1/2 === 0.5、区间、解集、方程、导数、积分、矩阵、容差）
    const eq = checkEquivalence(stdRaw, stuRaw, {
        mode: item.mode ?? 'auto',
        variables: item.variables && item.variables.length > 0 ? item.variables : ['x'],
        tolerance: item.tolerance,
    });
    const ev = toEvidenceStatus(eq);
    const autoConfirmed = isAutoConfirmed(ev);
    const verdict = eq.verdict === 'equivalent' ? 'correct' : 'wrong';
    const score = eq.verdict === 'equivalent' ? maxPts : 0;
    const needsReview = !autoConfirmed && eq.verdict !== 'not_equivalent';
    return {
        q,
        type: 'fill',
        standard_answer: stdRaw,
        student_answer: stuRaw,
        verdict,
        score,
        max_points: maxPts,
        backend: 'builtin-equiv',
        evidence_status: ev,
        auto_confirmed: autoConfirmed,
        needs_review: needsReview,
        detail: eq.detail,
        ...(eq.counterexample ? { counterexample: eq.counterexample } : {}),
    };
}
export async function gradeObjectiveBatch(items, opts = {}) {
    const preferSymPy = opts.preferSymPy !== false;
    const hasFill = items.some(it => it.type === 'fill');
    const sympyAvailable = preferSymPy && hasFill ? (await probeExternalVerifiers()).sympy.available : false;
    const results = [];
    const reviewQueueIds = [];
    let totalScore = 0;
    let maxScore = 0;
    for (const item of items) {
        const res = await gradeObjectiveItem(item, { preferSymPy, sympyAvailable });
        results.push(res);
        totalScore += res.score;
        maxScore += res.max_points;
        if (res.needs_review)
            reviewQueueIds.push(res.q);
    }
    return {
        sympy_available: sympyAvailable,
        results,
        total_score: roundScore(totalScore),
        max_score: roundScore(maxScore),
        review_queue_ids: reviewQueueIds,
    };
}
