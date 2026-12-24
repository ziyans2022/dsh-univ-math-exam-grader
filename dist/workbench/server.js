#!/usr/bin/env node
/**
 * 可视化阅卷工作台（本地 HTTP 服务，零外部依赖，仅绑定 127.0.0.1）。
 * 安全加固（v2.11）：
 *   - 每次启动生成随机 32 字节 CSRF Token，所有 POST 接口校验 Origin 与 X-CSRF-Token；
 *   - readBody 强制 1 MB 请求体上限（超限返回 413）；
 *   - 改判接口共用 enforceGradeInvariants() 与 withExamLock()，与 MCP 保持同等成绩不变量与原子审计。
 *
 * 用法：node dist/workbench/server.js <exam-folder> [port]
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { enforceGradeInvariants, gradeTotal, loadState, maxTotal, nowIso, progress, roundScore, saveState, scopeStudents, } from "../state.js";
import { appendAuditEventUnlocked, readAuditEvents, verifyAuditChain } from "../audit.js";
import { withExamLock } from "../lock.js";
import { buildClassAnalytics, buildStudentWeakmap } from "../feedback.js";
import { collectReviewQueue, effectiveQuestions, finalizeExam } from "../finalize.js";
const STATE_DIR = '.grader';
export const MAX_BODY_BYTES = 1024 * 1024; // 1 MB
class PayloadTooLargeError extends Error {
    constructor() {
        super(`请求体超过上限（${MAX_BODY_BYTES} bytes）`);
    }
}
function sendJson(res, status, data) {
    const body = JSON.stringify(data);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
}
async function readBody(req, maxBytes = MAX_BODY_BYTES) {
    const chunks = [];
    let total = 0;
    for await (const c of req) {
        const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
        total += buf.length;
        if (total > maxBytes)
            throw new PayloadTooLargeError();
        chunks.push(buf);
    }
    return Buffer.concat(chunks).toString('utf8');
}
function isAllowedOrigin(origin) {
    if (!origin)
        return true;
    try {
        const u = new URL(origin);
        return (u.protocol === 'http:' || u.protocol === 'https:') &&
            (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]');
    }
    catch {
        return false;
    }
}
function verifyCsrf(req, expectedToken) {
    const origin = req.headers.origin;
    if (origin && !isAllowedOrigin(origin)) {
        return { ok: false, error: `非法 Origin: ${origin}` };
    }
    const got = String(req.headers['x-csrf-token'] ?? '');
    if (!got || got.length !== expectedToken.length) {
        return { ok: false, error: '缺少或无效的 X-CSRF-Token' };
    }
    const a = Buffer.from(got, 'utf8');
    const b = Buffer.from(expectedToken, 'utf8');
    if (!timingSafeEqual(a, b)) {
        return { ok: false, error: 'X-CSRF-Token 校验失败' };
    }
    return { ok: true };
}
export function createWorkbenchServer(examFolder) {
    const folder = resolve(examFolder);
    const htmlPath = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'src', 'workbench', 'index.html');
    const csrfToken = randomBytes(32).toString('hex');
    const server = createServer(async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const pathname = url.pathname;
        try {
            if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
                const rawHtml = await readFile(htmlPath, 'utf8');
                const html = rawHtml.replace('</head>', `  <meta name="csrf-token" content="${csrfToken}" />\n</head>`);
                res.writeHead(200, {
                    'Content-Type': 'text/html; charset=utf-8',
                    'X-Content-Type-Options': 'nosniff',
                });
                res.end(html);
                return;
            }
            if (req.method === 'GET' && pathname === '/api/exam') {
                const { state, error } = await loadState(folder, STATE_DIR);
                if (!state) {
                    sendJson(res, 404, { error: error ?? '未找到 .grader/state.json，请先初始化考试' });
                    return;
                }
                const questions = effectiveQuestions(state);
                const scope = scopeStudents(state);
                const totals = scope.map(s => gradeTotal(s));
                const mean = totals.length > 0 ? roundScore(totals.reduce((a, b) => a + b, 0) / totals.length) : 0;
                const auditChain = await verifyAuditChain(folder, STATE_DIR);
                const reviewQueue = collectReviewQueue(state);
                const analytics = buildClassAnalytics(state);
                const students = scope.map(s => ({
                    ...s,
                    total: gradeTotal(s),
                    weakmap: buildStudentWeakmap(s),
                }));
                sendJson(res, 200, {
                    folder: state.folder,
                    courseHint: state.config.courseHint,
                    rubricVersion: state.rubricVersion ?? '1.0',
                    sourceHashes: state.sourceHashes ?? {},
                    progress: progress(state),
                    stats: {
                        count: totals.length,
                        mean,
                        min: totals.length ? Math.min(...totals) : 0,
                        max: totals.length ? Math.max(...totals) : 0,
                        full: maxTotal(questions),
                    },
                    questions,
                    auditChain,
                    reviewQueue,
                    analytics,
                    students,
                });
                return;
            }
            if (req.method === 'GET' && pathname === '/api/audit') {
                const events = await readAuditEvents(folder, STATE_DIR);
                const chain = await verifyAuditChain(folder, STATE_DIR);
                sendJson(res, 200, { chain, events: events.slice(-100).reverse() });
                return;
            }
            if (req.method === 'POST' && pathname === '/api/override') {
                const csrf = verifyCsrf(req, csrfToken);
                if (!csrf.ok)
                    return sendJson(res, 403, { error: csrf.error });
                const body = JSON.parse(await readBody(req));
                const result = await withExamLock(folder, STATE_DIR, async () => {
                    const { state } = await loadState(folder, STATE_DIR);
                    if (!state)
                        return { status: 404, body: { error: '状态不存在' } };
                    const s = state.students.find(x => x.id === body.student_id);
                    if (!s)
                        return { status: 404, body: { error: `未找到学生 ${body.student_id}` } };
                    const qDef = state.questions.find(q => q.id === body.q);
                    const inv = enforceGradeInvariants({ score: body.score, verdict: body.verdict, item_state: body.item_state }, qDef && qDef.score > 0 ? qDef.score : 0);
                    if (!inv.ok)
                        return { status: 400, body: { error: inv.error } };
                    const prev = s.grades[body.q];
                    const nextEntry = {
                        ...(prev ?? { q: body.q, at: nowIso() }),
                        q: body.q,
                        score: inv.score,
                        verdict: inv.verdict,
                        item_state: inv.item_state,
                        note: body.reason || prev?.note,
                        evidence: body.evidence || prev?.evidence,
                        at: nowIso(),
                    };
                    if (prev) {
                        s.history = s.history ?? [];
                        s.history.push({
                            q: body.q,
                            from: prev.verdict === inv.verdict ? `${prev.verdict}(${prev.score})` : prev.verdict,
                            to: prev.verdict === inv.verdict ? `${inv.verdict}(${nextEntry.score})` : inv.verdict,
                            at: nowIso(),
                            ...(body.evidence ? { evidence: body.evidence } : {}),
                        });
                    }
                    s.grades[body.q] = nextEntry;
                    s.updatedAt = nowIso();
                    await saveState(folder, STATE_DIR, state);
                    await appendAuditEventUnlocked(folder, STATE_DIR, {
                        kind: prev ? 'grade_overridden' : 'grade_recorded',
                        student_id: s.id,
                        question_id: body.q,
                        actor: body.actor || 'workbench-teacher',
                        reason: body.reason,
                        evidence: body.evidence,
                        before: prev ? { score: prev.score, verdict: prev.verdict } : undefined,
                        after: { score: nextEntry.score, verdict: nextEntry.verdict, item_state: nextEntry.item_state },
                    });
                    return { status: 200, body: { ok: true, total: gradeTotal(s), entry: nextEntry, warnings: inv.warnings } };
                });
                sendJson(res, result.status, result.body);
                return;
            }
            if (req.method === 'POST' && pathname === '/api/finalize') {
                const csrf = verifyCsrf(req, csrfToken);
                if (!csrf.ok)
                    return sendJson(res, 403, { error: csrf.error });
                await readBody(req);
                const { state } = await loadState(folder, STATE_DIR);
                if (!state)
                    return sendJson(res, 404, { error: '状态不存在' });
                const out = await finalizeExam(state, {
                    reportName: '逐人阅卷报告.md',
                    scoresName: '分数表.xlsx',
                    stateDir: STATE_DIR,
                    force: true,
                });
                sendJson(res, 200, out);
                return;
            }
            if (req.method === 'GET' && pathname.startsWith('/download/')) {
                const name = pathname.slice('/download/'.length);
                const allowed = new Map([
                    ['report.md', { file: '逐人阅卷报告.md', mime: 'text/markdown; charset=utf-8' }],
                    ['scores.xlsx', { file: '分数表.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }],
                    ['grade-records.json', { file: 'grade-records.json', mime: 'application/json; charset=utf-8' }],
                ]);
                const meta = allowed.get(name);
                if (!meta)
                    return sendJson(res, 404, { error: '未知导出文件' });
                const data = await readFile(join(folder, meta.file));
                res.writeHead(200, { 'Content-Type': meta.mime, 'Content-Disposition': `attachment; filename="${encodeURIComponent(meta.file)}"` });
                res.end(data);
                return;
            }
            sendJson(res, 404, { error: 'Not Found' });
        }
        catch (e) {
            if (e instanceof PayloadTooLargeError) {
                sendJson(res, 413, { error: e.message });
                return;
            }
            sendJson(res, 500, { error: e?.message ?? String(e) });
        }
    });
    server.csrfToken = csrfToken;
    return server;
}
if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('server.js')) {
    const folder = process.argv[2] || process.cwd();
    const port = Number(process.argv[3] || process.env.PORT || 4310);
    const server = createWorkbenchServer(folder);
    server.listen(port, '127.0.0.1', () => {
        console.log(`University Math Grading Workbench running at http://127.0.0.1:${port}`);
        console.log(`Exam folder: ${resolve(folder)}`);
    });
}
