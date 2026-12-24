/**
 * 阅卷状态（.grader/state.json）：把进度、逐题得分、证据外置到磁盘。
 * 目的：
 *   - 上下文被压缩/会话中断后，一次 grade_univ_math_exam（恢复）即可继续，不必重读图片；
 *   - 总分、进度、下一人由程序计算，避免模型心算出错；
 *   - 供 grader_finalize 生成报告与分数表。
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
export const VERDICTS = ['correct', 'partial', 'wrong', 'blank', 'needs_human'];
export const ITEM_STATES = ['scored', 'blank', 'needs_human'];
export const METHODS = ['visual', 'crop', 'equiv', 'ink', 'rubric', 'objective', 'property'];
export const ERROR_TYPES = [
    'pattern-missed',
    'wrong-variable',
    'wrong-end-form',
    'algebraic',
    'sign',
    'definition',
];
export const STEP_ROLES = ['setup', 'algebra', 'substitution', 'result', 'justification'];
export const STEP_VERDICTS = ['correct', 'wrong', 'unclear'];
export function nowIso() {
    return new Date().toISOString();
}
export function stateDirPath(folder, stateDir) {
    return resolve(folder, stateDir || '.grader');
}
export function stateFilePath(folder, stateDir) {
    return join(stateDirPath(folder, stateDir), 'state.json');
}
export async function loadState(folder, stateDir) {
    const path = stateFilePath(folder, stateDir);
    let text;
    try {
        text = await readFile(path, 'utf8');
    }
    catch {
        return { state: null };
    }
    try {
        const raw = JSON.parse(text);
        if (!raw || raw.version !== 2 || !Array.isArray(raw.students)) {
            return { state: null, error: '状态文件版本不符或已损坏' };
        }
        return { state: raw };
    }
    catch (e) {
        return { state: null, error: `状态文件 JSON 解析失败：${e?.message ?? e}` };
    }
}
const writeQueues = new Map();
export async function saveState(folder, stateDir, state) {
    const dir = stateDirPath(folder, stateDir);
    const prev = writeQueues.get(dir) ?? Promise.resolve();
    const task = prev.then(async () => {
        await mkdir(dir, { recursive: true });
        state.updatedAt = nowIso();
        const path = join(dir, 'state.json');
        const tmp = `${path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
        await writeFile(tmp, JSON.stringify(state, null, 1), 'utf8');
        await rename(tmp, path);
    });
    writeQueues.set(dir, task.catch(() => { }));
    return task;
}
export async function backupCorruptState(folder, stateDir) {
    const path = stateFilePath(folder, stateDir);
    const backup = `${path}.corrupt-${Date.now()}`;
    try {
        await rename(path, backup);
        return backup;
    }
    catch {
        return null;
    }
}
export async function removeState(folder, stateDir) {
    await rm(stateDirPath(folder, stateDir), { recursive: true, force: true });
}
export function roundScore(n) {
    return Math.round(n * 1e4) / 1e4;
}
export function resolveItemState(g) {
    if (g.item_state && ITEM_STATES.includes(g.item_state))
        return g.item_state;
    if (g.verdict === 'needs_human')
        return 'needs_human';
    if (g.verdict === 'blank')
        return 'blank';
    return 'scored';
}
export function isNeedsHuman(g) {
    return resolveItemState(g) === 'needs_human';
}
export function isBlankItem(g) {
    return resolveItemState(g) === 'blank';
}
/**
 * 统一成绩不变量（MCP / Workbench 两个入口必须共享）：
 *   1) verdict 与 item_state 必须在合法枚举内；
 *   2) state(g) === 'blank'       => score(g) === 0（强制归零）；
 *   3) state(g) === 'needs_human' => score(g) === 0（强制归零，不入总分）；
 *   4) 0 <= score(g) <= maxPoints(g)（当 maxPoints > 0 时严格校验上限）。
 */
export function enforceGradeInvariants(input, maxPoints = 0) {
    const warnings = [];
    let verdict = input.verdict;
    if (input.item_state === 'needs_human')
        verdict = 'needs_human';
    if (input.item_state === 'blank')
        verdict = 'blank';
    if (!VERDICTS.includes(verdict)) {
        return { ok: false, error: `verdict 非法（${String(input.verdict)}）`, score: 0, verdict: 'wrong', item_state: 'scored', warnings };
    }
    if (input.item_state !== undefined && !ITEM_STATES.includes(input.item_state)) {
        return { ok: false, error: `item_state 非法（${String(input.item_state)}）`, score: 0, verdict, item_state: 'scored', warnings };
    }
    const item_state = resolveItemState({ verdict, item_state: input.item_state });
    if (item_state === 'needs_human') {
        const raw = Number(input.score ?? 0);
        if (Number.isFinite(raw) && raw > 0) {
            warnings.push(`判定为 needs_human 但传入正分 ${raw}，已强制归零且不计入总分`);
        }
        return { ok: true, score: 0, verdict: 'needs_human', item_state: 'needs_human', warnings };
    }
    if (item_state === 'blank') {
        const raw = Number(input.score ?? 0);
        if (Number.isFinite(raw) && raw > 0) {
            warnings.push(`判定为 blank 但传入正分 ${raw}，已强制归零`);
        }
        return { ok: true, score: 0, verdict: 'blank', item_state: 'blank', warnings };
    }
    const rawScore = Number(input.score);
    if (!Number.isFinite(rawScore) || rawScore < 0) {
        return { ok: false, error: `得分非法（${String(input.score)}）`, score: 0, verdict, item_state, warnings };
    }
    if (maxPoints > 0 && rawScore > maxPoints + 1e-9) {
        return { ok: false, error: `得分 ${rawScore} 超出满分 ${maxPoints}`, score: 0, verdict, item_state, warnings };
    }
    return { ok: true, score: roundScore(rawScore), verdict, item_state, warnings };
}
export function gradeTotal(s) {
    let sum = 0;
    for (const g of Object.values(s.grades)) {
        // 统一不变量：needs_human 与 blank 均不计入总分
        if (isNeedsHuman(g) || isBlankItem(g))
            continue;
        sum += g.score;
    }
    return roundScore(sum);
}
export function maxTotal(questions) {
    return roundScore(questions.reduce((a, q) => a + (q.score > 0 ? q.score : 0), 0));
}
export function questionById(state, qid) {
    return state.questions.find(q => q.id === qid);
}
export function pendingQuestions(state, s) {
    if (state.questions.length === 0)
        return Object.keys(s.grades).length > 0 ? [] : ['*'];
    return state.questions.filter(q => !s.grades[q.id]).map(q => q.id);
}
export function isStudentDone(state, s) {
    if (state.questions.length === 0)
        return Object.keys(s.grades).length > 0;
    return state.questions.every(q => Boolean(s.grades[q.id]));
}
export function scopeStudents(state) {
    const ids = new Set(state.scope);
    return state.students.filter(s => ids.has(s.id));
}
export function progress(state) {
    const list = scopeStudents(state);
    const done = list.filter(s => isStudentDone(state, s)).length;
    return { total: list.length, done, pending: list.length - done };
}
export function nextStudent(state) {
    for (const s of scopeStudents(state)) {
        if (!isStudentDone(state, s))
            return s;
    }
    return null;
}
export function resolveStudent(state, idOrName) {
    const key = idOrName.trim();
    if (!key)
        return { error: 'student_id 为空' };
    const byId = state.students.find(s => s.id === key);
    if (byId)
        return { student: byId };
    const byName = state.students.filter(s => s.name === key);
    if (byName.length === 1)
        return { student: byName[0] };
    if (byName.length > 1)
        return { error: `姓名 ${key} 对应多名学生：${byName.map(s => s.id).join(', ')}，请用学号` };
    const byPartial = state.students.filter(s => s.id.includes(key) || (key.length >= 2 && s.name.includes(key)));
    if (byPartial.length === 1)
        return { student: byPartial[0] };
    if (byPartial.length > 1)
        return { error: `匹配到多名学生：${byPartial.slice(0, 6).map(s => `${s.name}(${s.id})`).join(', ')}` };
    return { error: `名单中没有 ${key}` };
}
/** 解析 student_filter（逗号/分号/空白分隔），返回命中的学号列表；空过滤返回全部。 */
export function applyStudentFilter(students, filter) {
    const tokens = String(filter ?? '').split(/[,，;；\s]+/).map(t => t.trim()).filter(Boolean);
    if (tokens.length === 0)
        return students.map(s => s.id);
    const ids = [];
    for (const s of students) {
        if (tokens.some(t => s.id === t || s.name === t || s.id.includes(t) || (t.length >= 2 && s.name.includes(t)))) {
            ids.push(s.id);
        }
    }
    return ids;
}
export function formatQuestions(questions) {
    if (questions.length === 0)
        return '?';
    return questions.map(q => `${q.id}:${q.score > 0 ? q.score : '?'}`).join(' ');
}
export function formatNext(state, s) {
    if (!s)
        return '';
    const p = progress(state);
    const idx = scopeStudents(state).findIndex(x => x.id === s.id) + 1;
    const pend = pendingQuestions(state, s);
    const page = s.page
        ? `page=${s.page}`
        : state.pdfPages > 0 && state.pdfPages === state.students.length
            ? `page=${s.index}`
            : 'page=?';
    return `${idx}/${p.total} ${s.name} ${s.id} ${page} pending=${pend.join(',')}`;
}
export function verdictMark(v) {
    switch (v) {
        case 'correct':
            return '✓';
        case 'partial':
            return '△';
        case 'wrong':
            return '✗';
        case 'blank':
            return '空';
        case 'needs_human':
            return '人';
    }
}
export function formatRecorded(grades) {
    return grades.map(g => (isNeedsHuman(g) ? `${g.q}:待人工` : `${g.q}:${g.score}${verdictMark(g.verdict)}`)).join(' ');
}
export function verdictLabel(v) {
    switch (v) {
        case 'correct':
            return '对';
        case 'partial':
            return '部分';
        case 'wrong':
            return '错';
        case 'blank':
            return '空';
        case 'needs_human':
            return '待人工';
    }
}
