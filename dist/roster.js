/**
 * 名单解析：支持 xlsx / xls / csv。
 * 优先按表头（学号/编号/ID + 姓名/name）定位列；找不到表头时按“长数字 + 中文姓名”启发式识别。
 * 解析在本地完成，不消耗模型视觉/上下文 token。
 */
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import * as XLSX from 'xlsx';
const ID_HEADER = /学\s*号|学\s*生\s*号|考\s*号|编\s*号|学\s*生\s*编\s*号|student\s*id|^id$|number/i;
const NAME_HEADER = /姓\s*名|名\s*字|学生姓名|^name$|student\s*name/i;
function cellText(v) {
    if (v === null || v === undefined)
        return '';
    if (typeof v === 'number')
        return Number.isInteger(v) ? String(v) : String(v);
    return String(v).replace(/ /g, ' ').trim();
}
function cleanId(s) {
    let t = s.trim().replace(/^['"]/, '');
    if (/^\d+\.0+$/.test(t))
        t = t.replace(/\.0+$/, '');
    return t.replace(/\s+/g, '');
}
function cleanName(s) {
    return s.trim().replace(/\s+/g, ' ');
}
function isHeaderWord(s) {
    return ID_HEADER.test(s) || NAME_HEADER.test(s);
}
function looksLikeId(s) {
    return /^[A-Za-z]?\d{4,}$/.test(s) || /^[A-Za-z]{1,3}\d{5,}$/.test(s);
}
function looksLikeName(s) {
    if (!s || isHeaderWord(s))
        return false;
    if (/^[一-鿿·•]{2,8}$/.test(s))
        return true;
    if (/^[A-Za-z][A-Za-z .'-]{1,30}$/.test(s) && !looksLikeId(s))
        return true;
    return false;
}
function decodeText(buf) {
    const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(buf);
    if (!utf8.includes('�'))
        return utf8;
    try {
        return new TextDecoder('gbk').decode(buf);
    }
    catch {
        return utf8;
    }
}
function readWorkbook(ext, buf) {
    if (ext === '.csv' || ext === '.tsv' || ext === '.txt') {
        const text = decodeText(buf);
        return XLSX.read(text, { type: 'string', raw: false });
    }
    return XLSX.read(buf, { type: 'buffer', raw: false });
}
function rowsFromSheet(ws) {
    return XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: false, blankrows: false });
}
function parseRows(rows) {
    const table = rows.map(r => (Array.isArray(r) ? r.map(cellText) : []));
    // 1) 表头定位
    for (let r = 0; r < Math.min(table.length, 20); r++) {
        const row = table[r];
        let idCol = -1;
        let nameCol = -1;
        for (let c = 0; c < row.length; c++) {
            const cell = row[c];
            if (idCol < 0 && ID_HEADER.test(cell))
                idCol = c;
            else if (nameCol < 0 && NAME_HEADER.test(cell))
                nameCol = c;
        }
        if (idCol >= 0 && nameCol >= 0 && idCol !== nameCol) {
            const entries = [];
            for (let k = r + 1; k < table.length; k++) {
                const id = cleanId(table[k][idCol] ?? '');
                const name = cleanName(table[k][nameCol] ?? '');
                if (!id && !name)
                    continue;
                if (!id)
                    continue;
                if (isHeaderWord(id) || isHeaderWord(name))
                    continue;
                entries.push({ id, name });
            }
            if (entries.length > 0)
                return { entries, method: 'header' };
        }
    }
    // 2) 启发式：长数字 + 姓名
    const entries = [];
    for (const row of table) {
        const cells = row.filter(c => c.length > 0);
        if (cells.length < 2)
            continue;
        const idIdx = cells.findIndex(looksLikeId);
        if (idIdx < 0)
            continue;
        const nameIdx = cells.findIndex((c, i) => i !== idIdx && looksLikeName(c));
        if (nameIdx < 0)
            continue;
        entries.push({ id: cleanId(cells[idIdx]), name: cleanName(cells[nameIdx]) });
    }
    if (entries.length > 0)
        return { entries, method: 'heuristic' };
    return { entries: [], method: 'none' };
}
export async function parseRoster(path) {
    const warnings = [];
    let buf;
    try {
        buf = await readFile(path);
    }
    catch (e) {
        return { entries: [], sheet: '', method: 'none', warnings: [`名单读取失败：${e?.message ?? e}`] };
    }
    let wb;
    try {
        wb = readWorkbook(extname(path).toLowerCase(), buf);
    }
    catch (e) {
        return { entries: [], sheet: '', method: 'none', warnings: [`名单解析失败：${e?.message ?? e}`] };
    }
    for (const name of wb.SheetNames) {
        const ws = wb.Sheets[name];
        if (!ws)
            continue;
        const rows = rowsFromSheet(ws);
        if (rows.length === 0)
            continue;
        const parsed = parseRows(rows);
        if (parsed.entries.length === 0)
            continue;
        // 去重（按学号）
        const seen = new Map();
        for (const e of parsed.entries) {
            if (seen.has(e.id)) {
                warnings.push(`名单学号重复：${e.id}（保留首次出现）`);
                continue;
            }
            seen.set(e.id, e);
        }
        const entries = [...seen.values()];
        const noName = entries.filter(e => !e.name).length;
        if (noName > 0)
            warnings.push(`有 ${noName} 条记录缺姓名`);
        return { entries, sheet: name, method: parsed.method, warnings };
    }
    warnings.push('未能在名单中识别出学号+姓名（可把名单另存为 xlsx/csv，或在 questions 参数之外手工检查表头）');
    return { entries: [], sheet: wb.SheetNames[0] ?? '', method: 'none', warnings };
}
