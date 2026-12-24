/**
 * 真实卷子回归测试集引擎（Regression Corpus）：
 *   “每发现一个误判，就把它加成一条测试用例。”
 *   同时借鉴 exam-grader-skill 的零误放行不变量（false_accepts 必须为 0：任何错误答案不得被误判为正确）。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { checkEquivalence } from "./equiv.js";
import { scanNotationRisks } from "./notation.js";
import { gradeObjectiveItem } from "./objective.js";
import { evaluateRubric } from "./rubric.js";
import { nowIso } from "./state.js";
import { verifyMathProperty } from "./verifiers.js";
export async function loadRegressionCorpus(corpusPath) {
    try {
        const text = await readFile(corpusPath, 'utf8');
        const raw = JSON.parse(text);
        if (raw && Array.isArray(raw.cases))
            return raw;
    }
    catch {
        // 尚未创建时返回空语料库
    }
    return {
        schema_version: '1.0',
        description: '大学数学真实答卷误判回归测试集（每发现一个误判即追加一条用例）',
        cases: [],
    };
}
export async function addRegressionCase(corpusPath, newCase) {
    const corpus = await loadRegressionCorpus(corpusPath);
    const id = String(newCase.id ?? '').trim();
    if (!id)
        throw new Error('回归用例缺少 id');
    const entry = {
        ...newCase,
        id,
        added_at: newCase.added_at ?? nowIso(),
    };
    const idx = corpus.cases.findIndex(c => c.id === id);
    let updated = false;
    if (idx >= 0) {
        corpus.cases[idx] = entry;
        updated = true;
    }
    else {
        corpus.cases.push(entry);
    }
    await mkdir(dirname(corpusPath), { recursive: true });
    const tmp = `${corpusPath}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tmp, JSON.stringify(corpus, null, 2) + '\n', 'utf8');
    await rename(tmp, corpusPath);
    return { path: corpusPath, total: corpus.cases.length, updated };
}
export async function runRegressionCorpus(corpusPath) {
    const corpus = await loadRegressionCorpus(corpusPath);
    const failures = [];
    let passed = 0;
    let falseAccepts = 0;
    for (const c of corpus.cases) {
        try {
            if (c.kind === 'objective') {
                const res = await gradeObjectiveItem(c.input);
                const expVerdict = c.expected.verdict;
                const expScore = c.expected.score;
                const verdictOk = expVerdict === undefined || res.verdict === expVerdict;
                const scoreOk = expScore === undefined || Math.abs(res.score - Number(expScore)) < 1e-6;
                if (verdictOk && scoreOk) {
                    passed++;
                }
                else {
                    if (expVerdict === 'wrong' && res.verdict === 'correct')
                        falseAccepts++;
                    failures.push({
                        id: c.id,
                        kind: c.kind,
                        source: c.source,
                        reason: `expected verdict=${expVerdict} score=${expScore}, got verdict=${res.verdict} score=${res.score} (${res.detail})`,
                    });
                }
            }
            else if (c.kind === 'equiv') {
                const res = checkEquivalence(String(c.input.standard ?? ''), String(c.input.candidate ?? ''), {
                    mode: c.input.mode ?? 'auto',
                    variables: Array.isArray(c.input.variables) ? c.input.variables : ['x'],
                    tolerance: c.input.tolerance,
                });
                if (res.verdict === c.expected.verdict) {
                    passed++;
                }
                else {
                    if (c.expected.verdict === 'not_equivalent' && res.verdict === 'equivalent')
                        falseAccepts++;
                    failures.push({
                        id: c.id,
                        kind: c.kind,
                        source: c.source,
                        reason: `expected ${c.expected.verdict}, got ${res.verdict} (${res.detail})`,
                    });
                }
            }
            else if (c.kind === 'property') {
                const res = await verifyMathProperty({
                    task: c.input.task,
                    problem: String(c.input.problem ?? ''),
                    candidate: String(c.input.candidate ?? ''),
                    variable: c.input.variable,
                });
                if (res.verified === Boolean(c.expected.verified)) {
                    passed++;
                }
                else {
                    if (c.expected.verified === false && res.verified === true)
                        falseAccepts++;
                    failures.push({
                        id: c.id,
                        kind: c.kind,
                        source: c.source,
                        reason: `expected verified=${c.expected.verified}, got ${res.verified} (${res.detail})`,
                    });
                }
            }
            else if (c.kind === 'rubric') {
                const res = evaluateRubric(c.input.rubric, (c.input.hits ?? []));
                const ptsOk = c.expected.earned_points === undefined || Math.abs(res.earned_points - Number(c.expected.earned_points)) < 1e-6;
                const quotesOk = c.expected.missing_quotes_count === undefined || res.missing_quotes.length === Number(c.expected.missing_quotes_count);
                if (ptsOk && quotesOk) {
                    passed++;
                }
                else {
                    failures.push({
                        id: c.id,
                        kind: c.kind,
                        source: c.source,
                        reason: `expected earned=${c.expected.earned_points} missing_quotes=${c.expected.missing_quotes_count}, got earned=${res.earned_points} missing_quotes=${res.missing_quotes.length}`,
                    });
                }
            }
            else if (c.kind === 'notation') {
                const res = scanNotationRisks(String(c.input.text ?? ''));
                const rrOk = c.expected.requires_reread === undefined || res.requires_reread === Boolean(c.expected.requires_reread);
                const brOk = c.expected.has_back_reference === undefined || res.has_back_reference === Boolean(c.expected.has_back_reference);
                const injOk = c.expected.injection_suspect === undefined || res.injection_suspect === Boolean(c.expected.injection_suspect);
                if (rrOk && brOk && injOk) {
                    passed++;
                }
                else {
                    failures.push({
                        id: c.id,
                        kind: c.kind,
                        source: c.source,
                        reason: `expected ${JSON.stringify(c.expected)}, got reread=${res.requires_reread} back_ref=${res.has_back_reference} inj=${res.injection_suspect}`,
                    });
                }
            }
            else {
                failures.push({ id: c.id, kind: c.kind, source: c.source, reason: `未知回归用例类型: ${c.kind}` });
            }
        }
        catch (e) {
            failures.push({ id: c.id, kind: c.kind, source: c.source, reason: `执行异常: ${e?.message ?? e}` });
        }
    }
    return {
        corpus_path: corpusPath,
        total: corpus.cases.length,
        passed,
        failed: failures.length,
        false_accepts: falseAccepts,
        failures,
    };
}
