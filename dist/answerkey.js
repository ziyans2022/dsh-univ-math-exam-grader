/**
 * 答案 md 解析：提取题号与分值（可选题型），用于本地校验得分上限与生成分数表。
 * 支持常见写法：
 *   ## 第1题（10分） / ### 1. (10分) / **第2题** 满分8分 / ## 一、选择题（每题5分）
 *   ### 第3题(1)（5分）  →  id "3(1)"
 * 解析不到时返回空列表，由模型通过 questions 参数手工指定。
 */
import { readFile } from 'node:fs/promises';
const CN_DIGITS = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
export function cnToNumber(s) {
    if (!s)
        return null;
    if (/^\d+$/.test(s))
        return Number(s);
    if (s === '十')
        return 10;
    if (s.length === 1)
        return CN_DIGITS[s] ?? null;
    if (s.length === 2) {
        if (s[0] === '十')
            return 10 + (CN_DIGITS[s[1]] ?? 0);
        if (s[1] === '十')
            return (CN_DIGITS[s[0]] ?? 0) * 10;
    }
    if (s.length === 3 && s[1] === '十')
        return (CN_DIGITS[s[0]] ?? 0) * 10 + (CN_DIGITS[s[2]] ?? 0);
    return null;
}
function detectType(line) {
    if (/证明/.test(line))
        return 'proof';
    if (/选择/.test(line))
        return 'choice';
    if (/判断/.test(line))
        return 'judge';
    if (/填空/.test(line))
        return 'fill';
    if (/计算/.test(line))
        return 'calc';
    if (/简答|简答|问答/.test(line))
        return 'short';
    if (/应用|综合/.test(line))
        return 'app';
    return undefined;
}
function extractScore(line) {
    const m = /(?:满分|共|计|每题|分值)?\s*[（(]?\s*(\d+(?:\.\d+)?)\s*分/.exec(line);
    return m ? Number(m[1]) : 0;
}
/** 判断一行是否像“第N题”的标题，并返回 { id, rest }。 */
function parseHeading(line) {
    const raw = line.replace(/^\s*#{1,6}\s*/, '').replace(/^\s*[-*+]\s+/, '').replace(/\*\*/g, '').replace(/^\s*【\s*/, '').trim();
    if (!raw)
        return null;
    // 第N题（可带小题号）
    let m = /^第\s*(\d{1,2})\s*题\s*(?:[（(]\s*(\d{1,2})\s*[)）])?/.exec(raw);
    if (m) {
        const id = m[2] ? `${Number(m[1])}(${Number(m[2])})` : String(Number(m[1]));
        return { id, text: raw };
    }
    m = /^第\s*([一二三四五六七八九十]{1,3})\s*题/.exec(raw);
    if (m) {
        const n = cnToNumber(m[1]);
        if (n !== null)
            return { id: String(n), text: raw };
    }
    // 1. / 1、 / 1) 开头，且行内含“分”或行是标题（# 开头）
    m = /^(\d{1,2})\s*[.、．)）]\s*/.exec(raw);
    if (m) {
        const isHeadingLine = /^\s*#/.test(line);
        if (isHeadingLine || /\d+(?:\.\d+)?\s*分/.test(raw)) {
            // 小题：1.(1) / 1(1)
            const sub = /^(\d{1,2})\s*[.、．)）]\s*[（(]\s*(\d{1,2})\s*[)）]/.exec(raw);
            if (sub)
                return { id: `${Number(sub[1])}(${Number(sub[2])})`, text: raw };
            return { id: String(Number(m[1])), text: raw };
        }
    }
    return null;
}
export function parseAnswerKeyText(md) {
    const warnings = [];
    const lines = md.split(/\r?\n/);
    const found = [];
    const seen = new Set();
    let lastType;
    let current = null;
    let currentBodyLines = [];
    const flushBody = () => {
        if (!current)
            return;
        const nonEmpty = currentBodyLines.map(l => l.trim()).filter(Boolean);
        if (nonEmpty.length > 0) {
            // 提取给分点列表（如 "- 写出积分公式（3分）" 或 "1) 设变量 (2分)"）
            const items = [];
            for (const ln of nonEmpty) {
                const bullet = /^(?:[-*+]|\d+[)）.]|[（(]\d+[)）])\s*(.+)$/.exec(ln);
                if (!bullet)
                    continue;
                const body = bullet[1].trim();
                const ptsMatch = /[（(]\s*(\d+(?:\.\d+)?)\s*分\s*[)）]/.exec(body);
                if (ptsMatch) {
                    const pts = Number(ptsMatch[1]);
                    const label = body.replace(/[（(]\s*\d+(?:\.\d+)?\s*分\s*[)）]/, '').trim();
                    if (pts > 0 && label) {
                        items.push({ id: `p${items.length + 1}`, label: label.slice(0, 80), max_points: pts, partial_credit: true });
                    }
                }
            }
            if (items.length > 0)
                current.rubric_items = items;
            // 提取标准答案行（优先匹配“答案：/答：”，否则取第一行非标题内容）
            const explicitAns = nonEmpty.find(l => /^(?:标准)?答案\s*[:：]|^答\s*[:：]/.test(l));
            const rawAns = explicitAns
                ? explicitAns.replace(/^(?:标准)?答案\s*[:：]\s*|^答\s*[:：]\s*/, '').trim()
                : nonEmpty[0];
            if (rawAns && !/^[-*+]/.test(rawAns)) {
                current.standard_answer = rawAns.slice(0, 200);
            }
        }
        currentBodyLines = [];
    };
    for (const line of lines) {
        // 题型也可能写在“一、选择题”这种大标题上，向下继承
        if (/^\s*#{1,6}\s*/.test(line) || /^\s*[一二三四五六七八九十]+\s*[、.．]/.test(line)) {
            const t = detectType(line);
            if (t)
                lastType = t;
        }
        const h = parseHeading(line);
        if (!h) {
            if (current && !/^\s*#{1,6}\s*/.test(line)) {
                currentBodyLines.push(line);
            }
            continue;
        }
        flushBody();
        if (seen.has(h.id)) {
            current = null;
            continue;
        }
        seen.add(h.id);
        const score = extractScore(h.text);
        const type = detectType(h.text) ?? lastType;
        const label = h.text.replace(/^\d{1,2}\s*[.、．)）]\s*/, '').replace(/[（(]\s*\d+(?:\.\d+)?\s*分\s*[)）]/, '').trim().slice(0, 24);
        const q = { id: h.id, score };
        if (label)
            q.label = label;
        if (type)
            q.type = type;
        found.push(q);
        current = q;
    }
    flushBody();
    // 若同时有父题与小题（如 1 与 1(1)），丢弃父题
    const parents = new Set();
    for (const q of found) {
        const m = /^(\d+)\(/.exec(q.id);
        if (m)
            parents.add(m[1]);
    }
    let questions = found.filter(q => !(parents.has(q.id)));
    // 去重并按题号排序
    questions = questions.sort((a, b) => {
        const na = parseInt(a.id, 10);
        const nb = parseInt(b.id, 10);
        if (na !== nb)
            return na - nb;
        return a.id.localeCompare(b.id);
    });
    const noScore = questions.filter(q => !(q.score > 0)).map(q => q.id);
    if (noScore.length > 0)
        warnings.push(`以下题未解析到分值：${noScore.join(',')}（可手工传 questions）`);
    if (questions.length === 0)
        warnings.push('答案 md 未解析出题号分值（可手工传 questions）');
    return { questions, warnings };
}
export async function parseAnswerKey(path) {
    let md;
    try {
        md = await readFile(path, 'utf8');
    }
    catch (e) {
        return { questions: [], warnings: [`答案文件读取失败：${e?.message ?? e}`] };
    }
    return parseAnswerKeyText(md);
}
