/**
 * 交付物生成与交付前校验：
 *   - 逐人阅卷报告.md（每生一节，含 page-break，逐题得分/判定/学生答案/理由）
 *   - 分数表.xlsx（名单顺序、各题得分、总分公式、满分、平均/最高/最低）
 * 全部由状态文件确定性生成：不占用模型输出 token，也不会算错总分。
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as XLSX from 'xlsx';
import { buildClassAnalytics, buildStudentWeakmap } from "./feedback.js";
import { readAuditEvents, verifyAuditChain } from "./audit.js";
import { gradeTotal, isNeedsHuman, isStudentDone, maxTotal, pendingQuestions, questionById, resolveItemState, roundScore, scopeStudents, verdictLabel, } from "./state.js";
/** 覆盖核对：逐生逐题（含小题）检查是否全覆盖。 */
export function checkCoverage(state) {
    const scope = scopeStudents(state);
    const questions = effectiveQuestions(state);
    const qIds = questions.map(q => q.id);
    let gradedCells = 0;
    const missing = [];
    for (const s of scope) {
        const miss = [];
        for (const qid of qIds) {
            if (s.grades[qid])
                gradedCells++;
            else
                miss.push(qid);
        }
        if (miss.length > 0) {
            missing.push({ student_id: s.id, name: s.name, missing_questions: miss });
        }
    }
    const expectedCells = scope.length * qIds.length;
    return {
        total_students: scope.length,
        total_questions: qIds.length,
        expected_cells: expectedCells,
        graded_cells: gradedCells,
        complete: missing.length === 0 && (qIds.length > 0 || scope.length === 0),
        missing,
    };
}
function naturalCompare(a, b) {
    const na = parseInt(a, 10);
    const nb = parseInt(b, 10);
    if (!Number.isNaN(na) && !Number.isNaN(nb) && na !== nb)
        return na - nb;
    return a.localeCompare(b);
}
/** 题目列表：正式考试不得用学生最高分冒充满分；未知分值保持 0 并由 warnings 提示补齐。 */
export function effectiveQuestions(state) {
    if (state.questions.length > 0) {
        return state.questions.map(q => ({ ...q }));
    }
    const ids = new Set();
    for (const s of state.students)
        for (const q of Object.keys(s.grades))
            ids.add(q);
    const list = [...ids].sort(naturalCompare);
    return list.map(id => ({ id, score: 0 }));
}
function questionMax(q) {
    return q.score > 0 ? q.score : 0;
}
function fmtScore(n) {
    return Number.isInteger(n) ? String(n) : String(roundScore(n));
}
function escapeCell(s) {
    return String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}
export function collectWarnings(state) {
    const warnings = [];
    const scope = scopeStudents(state);
    const missingPages = [];
    const noInkCheck = [];
    const noEquiv = [];
    const needsHumanList = [];
    const overrides = [];
    const pageSeen = new Map();
    for (const s of scope) {
        if (!isStudentDone(state, s)) {
            const pend = pendingQuestions(state, s);
            if (!(pend.length === 1 && pend[0] === '*'))
                warnings.push(`未批完：${s.name}(${s.id}) 缺 ${pend.join(',')}`);
        }
        if (!s.page)
            missingPages.push(`${s.name}(${s.id})`);
        else {
            const list = pageSeen.get(s.page) ?? [];
            list.push(`${s.name}(${s.id})`);
            pageSeen.set(s.page, list);
        }
        for (const g of Object.values(s.grades)) {
            const q = questionById(state, g.q);
            if (isNeedsHuman(g)) {
                needsHumanList.push(`${s.name}(${s.id}) 第${g.q}题`);
                continue;
            }
            if (g.verdict === 'blank' && g.method !== 'ink' && g.verification_status !== 'ink_checked') {
                noInkCheck.push(`${s.name} 第${g.q}题`);
            }
            if (g.verdict === 'correct' && q && q.type === 'calc' && g.method !== 'equiv' && g.method !== 'rubric') {
                noEquiv.push(`${s.name} 第${g.q}题`);
            }
            if (g.verdict !== 'blank' && q && (q.type === 'choice' || q.type === 'judge' || q.type === 'fill') && g.method !== 'objective' && g.method !== 'equiv') {
                noEquiv.push(`${s.name} 第${g.q}题(${q.type}未程序判分)`);
            }
        }
        for (const h of s.history ?? []) {
            if (h.from === 'correct' && (h.to === 'wrong' || h.to === 'blank') && !h.evidence) {
                overrides.push(`${s.name} 第${h.q}题 ${h.from}→${h.to}（无证据）`);
            }
        }
    }
    for (const [page, names] of pageSeen) {
        if (names.length > 1)
            warnings.push(`页码 ${page} 被多名学生共用：${names.join('、')}`);
    }
    if (missingPages.length > 0)
        warnings.push(`未记录页码 ${missingPages.length} 人：${missingPages.slice(0, 8).join('、')}${missingPages.length > 8 ? ' 等' : ''}`);
    if (noInkCheck.length > 0)
        warnings.push(`空白题未做笔迹检测 ${noInkCheck.length} 处：${noInkCheck.slice(0, 8).join('、')}${noInkCheck.length > 8 ? ' 等' : ''}`);
    if (noEquiv.length > 0)
        warnings.push(`计算/填空题判对但未用 grader_equiv 校验 ${noEquiv.length} 处：${noEquiv.slice(0, 8).join('、')}${noEquiv.length > 8 ? ' 等' : ''}`);
    if (needsHumanList.length > 0)
        warnings.push(`存在待人工队列项（未计入总分）${needsHumanList.length} 处：${needsHumanList.slice(0, 8).join('、')}${needsHumanList.length > 8 ? ' 等' : ''}`);
    if (overrides.length > 0)
        warnings.push(`保护锁改判但未写证据 ${overrides.length} 处：${overrides.slice(0, 8).join('、')}${overrides.length > 8 ? ' 等' : ''}`);
    const unknownScore = state.questions.filter(q => !(q.score > 0)).map(q => q.id);
    if (unknownScore.length > 0)
        warnings.push(`以下题分值未知（答案md未解析到，或手工 questions 未含）：${unknownScore.join(',')}`);
    if (state.pdfPages > 0 && state.pdfPages !== state.students.length && state.scope.length === state.students.length) {
        warnings.push(`PDF 页数 ${state.pdfPages} 与名单人数 ${state.students.length} 不一致（若一生多页/多人一页可忽略）`);
    }
    return warnings;
}
export function formatErrorType(et) {
    if (!et)
        return '';
    if (typeof et === 'string')
        return et.trim();
    if (typeof et === 'object') {
        const obj = et;
        const parts = [obj.phase, obj.nature].filter(v => typeof v === 'string' && v.trim());
        if (parts.length > 0)
            return parts.join('/');
        return JSON.stringify(obj);
    }
    return String(et);
}
export function collectErrorStats(state) {
    const counts = {};
    for (const s of scopeStudents(state)) {
        for (const g of Object.values(s.grades)) {
            const et = formatErrorType(g.error_type);
            if (et) {
                counts[et] = (counts[et] ?? 0) + 1;
            }
            else if (g.steps && g.steps.length > 0) {
                for (const st of g.steps) {
                    const stEt = formatErrorType(st.error_type);
                    if (stEt)
                        counts[stEt] = (counts[stEt] ?? 0) + 1;
                }
            }
        }
    }
    return counts;
}
export function collectReviewQueue(state) {
    const items = [];
    for (const s of scopeStudents(state)) {
        const reasons = [];
        if (!isStudentDone(state, s))
            reasons.push('未批完');
        const hist = (s.history ?? []).filter(h => h.from !== h.to);
        if (hist.length > 0) {
            const noEv = hist.some(h => h.from === 'correct' && (h.to === 'wrong' || h.to === 'blank') && !h.evidence);
            reasons.push(noEv ? `改判${hist.length}处(含无证据)` : `改判${hist.length}处`);
        }
        const noInk = Object.values(s.grades).filter(g => g.verdict === 'blank' && g.method !== 'ink').length;
        if (noInk > 0)
            reasons.push(`空白未检${noInk}题`);
        const noEq = Object.values(s.grades).filter(g => {
            const q = questionById(state, g.q);
            if (!q)
                return false;
            if (g.verdict === 'correct' && q.type === 'calc' && g.method !== 'equiv' && g.method !== 'rubric')
                return true;
            if (g.verdict !== 'blank' && (q.type === 'choice' || q.type === 'judge' || q.type === 'fill') && g.method !== 'objective' && g.method !== 'equiv')
                return true;
            return false;
        }).length;
        if (noEq > 0)
            reasons.push(`计算未验${noEq}题`);
        const nhCount = Object.values(s.grades).filter(g => isNeedsHuman(g)).length;
        if (nhCount > 0)
            reasons.push(`待人工${nhCount}题(未计总分)`);
        if (reasons.length > 0)
            items.push(`${s.name}(${s.id}) 第${s.page ?? '?'}页：${reasons.join('、')}`);
    }
    return items;
}
export function collectHumanQueue(state) {
    const out = [];
    for (const s of scopeStudents(state)) {
        for (const g of Object.values(s.grades)) {
            if (isNeedsHuman(g)) {
                out.push({
                    student_id: s.id,
                    name: s.name,
                    page: s.page ?? null,
                    q: g.q,
                    note: g.note ?? '需人工复核（未计入总分）',
                });
            }
        }
    }
    return out;
}
function computeStats(state, questions) {
    const scope = scopeStudents(state);
    const totals = scope.map(s => gradeTotal(s));
    const full = maxTotal(questions);
    const count = totals.length;
    if (count === 0)
        return { count: 0, mean: 0, min: 0, max: 0, full };
    const sum = totals.reduce((a, b) => a + b, 0);
    return {
        count,
        mean: roundScore(sum / count),
        min: Math.min(...totals),
        max: Math.max(...totals),
        full,
    };
}
export function buildReportMarkdown(state, questions, stats, generatedAt) {
    const lines = [];
    lines.push('# 大学数学阅卷报告', '');
    lines.push(`- 文件夹：${state.folder}`);
    if (state.config.courseHint)
        lines.push(`- 课程提示：${state.config.courseHint}`);
    lines.push(`- 生成时间：${generatedAt}`);
    lines.push(`- 学生数：${stats.count}（已完成 ${scopeStudents(state).filter(s => isStudentDone(state, s)).length}）`);
    lines.push(`- 满分：${fmtScore(stats.full)}；平均分：${fmtScore(stats.mean)}；最高：${fmtScore(stats.max)}；最低：${fmtScore(stats.min)}`);
    lines.push(`- 题号分值：${questions.map(q => `${q.id}:${q.score > 0 ? q.score : '?'}`).join(' ') || '（未解析）'}`);
    const cov = checkCoverage(state);
    lines.push(`- 覆盖核对：${cov.graded_cells}/${cov.expected_cells} 题次（${cov.complete ? '全覆盖' : `缺 ${cov.missing.length} 人`}）`);
    if (state.rubricPrefixHash)
        lines.push(`- 评分细则前缀 SHA-256：\`${state.rubricPrefixHash.slice(0, 16)}…\``);
    lines.push('');
    const scope = scopeStudents(state);
    scope.forEach((s, i) => {
        const total = gradeTotal(s);
        const done = isStudentDone(state, s);
        lines.push(`## ${s.name || '（无姓名）'}（${s.id}） · 第${s.page ?? '?'}页 · 总分 ${fmtScore(total)}/${fmtScore(stats.full)}${done ? '' : ' · 未批完'}`);
        lines.push('');
        lines.push('| 题 | 得分 | 判定 | 学生答案 | 理由 |');
        lines.push('|----|------|------|----------|------|');
        for (const q of questions) {
            const g = s.grades[q.id];
            const max = questionMax(q);
            if (!g) {
                lines.push(`| ${q.id} | —/${max > 0 ? fmtScore(max) : '?'} | 未批 |  |  |`);
                continue;
            }
            const answer = escapeCell(g.answer ?? '');
            let note = escapeCell(g.note ?? '');
            const tags = [];
            const etLabel = formatErrorType(g.error_type);
            if (etLabel)
                tags.push(`错因:${etLabel}`);
            if (g.first_wrong_step !== undefined)
                tags.push(`首错步:${g.first_wrong_step}`);
            if (tags.length > 0)
                note = note ? `${note}（${tags.join('，')}）` : tags.join('，');
            if (g.evidence)
                note = note ? `${note}；证据：${escapeCell(g.evidence)}` : `证据：${escapeCell(g.evidence)}`;
            if (Array.isArray(g.rubric_hits) && g.rubric_hits.length > 0) {
                const hitSummaries = g.rubric_hits.map(h => {
                    const jLabel = h.judgment === 'present' ? '✓' : h.judgment === 'method_correct_calc_error' ? '方法对计算错' : h.judgment === 'missing' ? '✗' : `${h.earned ?? 0}分`;
                    return `${h.id}:${jLabel}${h.quote ? `「${escapeCell(h.quote).slice(0, 40)}」` : ''}`;
                });
                const rs = `给分点[${hitSummaries.join('; ')}]`;
                note = note ? `${note}；${rs}` : rs;
            }
            if (g.transcript_path) {
                note = note ? `${note}；已存LaTeX转写` : '已存LaTeX转写';
            }
            const scoreCell = isNeedsHuman(g)
                ? `待人工/${max > 0 ? fmtScore(max) : '?'}`
                : `${fmtScore(g.score)}/${max > 0 ? fmtScore(max) : '?'}`;
            lines.push(`| ${q.id} | ${scoreCell} | ${verdictLabel(g.verdict)} | ${answer} | ${note} |`);
        }
        // 历史改判记录
        const hist = (s.history ?? []).filter(h => h.from !== h.to);
        if (hist.length > 0) {
            lines.push('');
            lines.push(`改判记录：${hist.map(h => `第${h.q}题 ${verdictLabel(h.from)}→${verdictLabel(h.to)}${h.evidence ? `（${escapeCell(h.evidence)}）` : ''}`).join('；')}`);
        }
        if (i < scope.length - 1) {
            lines.push('', '<div style="page-break-after: always"></div>', '');
        }
    });
    const analytics = buildClassAnalytics(state);
    if (analytics.totalErrors > 0) {
        lines.push('');
        lines.push('## 错因统计（匿名聚合）', '');
        const fmtMap = (m) => Object.entries(m)
            .sort((a, b) => b[1] - a[1])
            .map(([k, v]) => `${k}: ${v}`)
            .join('；');
        if (Object.keys(analytics.byType).length > 0)
            lines.push(`- 类型：${fmtMap(analytics.byType)}`);
        if (Object.keys(analytics.byPhase).length > 0)
            lines.push(`- 阶段：${fmtMap(analytics.byPhase)}`);
        if (Object.keys(analytics.byNature).length > 0)
            lines.push(`- 性质：${fmtMap(analytics.byNature)}`);
    }
    const humanQueue = collectHumanQueue(state);
    if (humanQueue.length > 0) {
        lines.push('');
        lines.push('## 人工复核队列（needs_human，未计入总分）', '');
        for (const h of humanQueue) {
            lines.push(`- ${h.name}(${h.student_id}) 第${h.page ?? '?'}页 第${h.q}题：${escapeCell(h.note)}`);
        }
    }
    const reviewQueue = collectReviewQueue(state);
    if (reviewQueue.length > 0) {
        lines.push('');
        lines.push('## 待复核与改判清单', '');
        for (const item of reviewQueue)
            lines.push(`- ${item}`);
    }
    lines.push('');
    lines.push('## 复核与提示', '');
    const warnings = collectWarnings(state);
    if (warnings.length === 0)
        lines.push('- 无');
    else
        for (const w of warnings)
            lines.push(`- ${w}`);
    lines.push('');
    return lines.join('\n');
}
export function buildScoreWorkbook(state, questions) {
    const scope = scopeStudents(state);
    const header = ['序号', '页码', '学号', '姓名'];
    for (const q of questions)
        header.push(q.score > 0 ? `第${q.id}题(${fmtScore(q.score)})` : `第${q.id}题`);
    header.push('总分', '满分');
    const aoa = [header];
    for (const s of scope) {
        const row = [s.index, s.page ?? '', s.id, s.name];
        for (const q of questions) {
            const g = s.grades[q.id];
            if (!g)
                row.push('');
            else if (isNeedsHuman(g))
                row.push('待人工');
            else
                row.push(g.score);
        }
        row.push(gradeTotal(s), maxTotal(questions));
        aoa.push(row);
    }
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    const n = scope.length;
    const firstDataRow = 2;
    const lastDataRow = 1 + n;
    const totalColIdx = 4 + questions.length; // 0-based
    const totalColLetter = XLSX.utils.encode_col(totalColIdx);
    // 总分公式（带缓存值，Excel 打开即显示、重算一致）
    for (let r = 0; r < n; r++) {
        const rowNo = firstDataRow + r;
        const addr = `${totalColLetter}${rowNo}`;
        const firstQCol = XLSX.utils.encode_col(4);
        const lastQCol = XLSX.utils.encode_col(3 + questions.length);
        const total = gradeTotal(scope[r]);
        ws[addr] = questions.length > 0
            ? { t: 'n', f: `SUM(${firstQCol}${rowNo}:${lastQCol}${rowNo})`, v: total }
            : { t: 'n', v: total };
    }
    // 汇总区
    const sumStart = lastDataRow + 2;
    const rows = [
        ['平均分', `ROUND(AVERAGE(${totalColLetter}${firstDataRow}:${totalColLetter}${lastDataRow}),2)`, n > 0 ? roundScore(scope.reduce((a, s) => a + gradeTotal(s), 0) / n) : 0],
        ['最高分', `MAX(${totalColLetter}${firstDataRow}:${totalColLetter}${lastDataRow})`, n > 0 ? Math.max(...scope.map(s => gradeTotal(s))) : 0],
        ['最低分', `MIN(${totalColLetter}${firstDataRow}:${totalColLetter}${lastDataRow})`, n > 0 ? Math.min(...scope.map(s => gradeTotal(s))) : 0],
    ];
    rows.forEach(([label, f, v], i) => {
        const r = sumStart + i;
        ws[`C${r}`] = { t: 's', v: label };
        ws[`${totalColLetter}${r}`] = { t: 'n', f, v };
    });
    const refEnd = `${totalColLetter}${sumStart + rows.length - 1}`;
    ws['!ref'] = `A1:${refEnd}`;
    ws['!cols'] = [
        { wch: 6 },
        { wch: 8 },
        { wch: 14 },
        { wch: 12 },
        ...questions.map(() => ({ wch: 10 })),
        { wch: 8 },
        { wch: 8 },
    ];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '分数表');
    // 第二张表：题目分值
    const qRows = [['题号', '满分', '题型']];
    for (const q of questions)
        qRows.push([q.id, q.score > 0 ? q.score : '', q.type ?? '']);
    const ws2 = XLSX.utils.aoa_to_sheet(qRows);
    ws2['!cols'] = [{ wch: 10 }, { wch: 8 }, { wch: 10 }];
    XLSX.utils.book_append_sheet(wb, ws2, '题目分值');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}
export function buildGradeRecordsJson(state, questions, stats, generatedAt, auditEventCount, auditChain) {
    const payload = {
        schema_version: '2.5',
        generated_at: generatedAt,
        folder: state.folder,
        source_hashes: state.sourceHashes ?? {},
        rubric_version: state.rubricVersion ?? '1.0',
        ...(state.rubricPrefixHash ? { rubric_prefix_hash: state.rubricPrefixHash } : {}),
        ocr_engine: state.config.ocrEngine ?? 'native-vision',
        audit_event_count: auditEventCount,
        audit_chain: auditChain ?? { valid: true, count: auditEventCount },
        stats,
        coverage: checkCoverage(state),
        questions,
        class_analytics: buildClassAnalytics(state),
        human_review_queue: collectHumanQueue(state),
        review_queue: collectReviewQueue(state),
        warnings: collectWarnings(state),
        students: scopeStudents(state).map(s => ({
            student_id: s.id,
            name: s.name,
            page: s.page ?? null,
            total: gradeTotal(s),
            max_score: stats.full,
            done: isStudentDone(state, s),
            needs_human_questions: Object.values(s.grades).filter(g => isNeedsHuman(g)).map(g => g.q),
            weakmap: buildStudentWeakmap(s),
            history: s.history ?? [],
            grades: Object.fromEntries(Object.entries(s.grades).map(([qid, g]) => [qid, { ...g, item_state: resolveItemState(g) }])),
        })),
    };
    return JSON.stringify(payload, null, 2) + '\n';
}
export async function finalizeExam(state, opts) {
    const questions = effectiveQuestions(state);
    const stats = computeStats(state, questions);
    const coverage = checkCoverage(state);
    const warnings = collectWarnings(state);
    const scope = scopeStudents(state);
    const pending = scope.filter(s => !isStudentDone(state, s)).map(s => `${s.name}(${s.id})`);
    const reportPath = join(state.folder, opts.reportName || '逐人阅卷报告.md');
    const scoresPath = join(state.folder, opts.scoresName || '分数表.xlsx');
    const recordsPath = join(state.folder, opts.recordsName || 'grade-records.json');
    if (pending.length > 0 && !opts.force) {
        return { status: 'incomplete', reportPath: '', scoresPath: '', recordsPath: '', stats, coverage, warnings, pending };
    }
    const generatedAt = new Date().toLocaleString('zh-CN', { hour12: false });
    const auditEvents = await readAuditEvents(state.folder, opts.stateDir ?? '.grader');
    const auditChain = await verifyAuditChain(state.folder, opts.stateDir ?? '.grader');
    const md = buildReportMarkdown(state, questions, stats, generatedAt);
    const buf = buildScoreWorkbook(state, questions);
    const recordsJson = buildGradeRecordsJson(state, questions, stats, generatedAt, auditEvents.length, auditChain);
    await mkdir(state.folder, { recursive: true });
    await writeFile(reportPath, md, 'utf8');
    await writeFile(scoresPath, buf);
    await writeFile(recordsPath, recordsJson, 'utf8');
    return { status: 'done', reportPath, scoresPath, recordsPath, stats, coverage, warnings, pending };
}
