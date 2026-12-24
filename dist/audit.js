/**
 * Immutable Append-Only Audit Ledger（不可覆盖、防篡改哈希链审计账本）：
 *   - 完整 64 位 SHA-256 文件哈希绑定；
 *   - 每条事件包含 prev_hash 与 event_hash 形成 tamper-evident hash chain；
 *   - 只追加、不覆盖（.grader/audit.jsonl），任何历史成绩永不被擦除。
 */
import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { nowIso, stateDirPath } from "./state.js";
import { withExamLock } from "./lock.js";
const GENESIS_HASH = '0'.repeat(64);
function hashEventPayload(prevHash, body) {
    const payload = JSON.stringify({ prev_hash: prevHash, ...body });
    return createHash('sha256').update(payload).digest('hex');
}
export function auditFilePath(folder, stateDir) {
    return join(stateDirPath(folder, stateDir), 'audit.jsonl');
}
export async function computeFileHash(filePath) {
    if (!filePath)
        return '';
    try {
        const buf = await readFile(filePath);
        return createHash('sha256').update(buf).digest('hex');
    }
    catch {
        return '';
    }
}
export async function readAuditEventsWithMeta(folder, stateDir) {
    try {
        const text = await readFile(auditFilePath(folder, stateDir), 'utf8');
        const out = [];
        let corruptLines = 0;
        for (const ln of text.split(/\r?\n/)) {
            const t = ln.trim();
            if (!t)
                continue;
            try {
                out.push(JSON.parse(t));
            }
            catch {
                corruptLines++;
            }
        }
        return { events: out, corruptLines };
    }
    catch {
        return { events: [], corruptLines: 0 };
    }
}
export async function readAuditEvents(folder, stateDir) {
    return (await readAuditEventsWithMeta(folder, stateDir)).events;
}
/** 在调用方已持有 withExamLock 时使用，避免重入死锁。 */
export async function appendAuditEventUnlocked(folder, stateDir, event) {
    const dir = stateDirPath(folder, stateDir);
    await mkdir(dir, { recursive: true });
    const existing = await readAuditEvents(folder, stateDir);
    const prevHash = existing.length > 0 ? existing[existing.length - 1].event_hash : GENESIS_HASH;
    const body = {
        event_id: randomUUID(),
        ts: nowIso(),
        ...event,
    };
    const eventHash = hashEventPayload(prevHash, body);
    const full = { ...body, prev_hash: prevHash, event_hash: eventHash };
    await appendFile(join(dir, 'audit.jsonl'), JSON.stringify(full) + '\n', 'utf8');
    return full;
}
export async function appendAuditEvent(folder, stateDir, event) {
    return withExamLock(folder, stateDir, () => appendAuditEventUnlocked(folder, stateDir, event));
}
export async function verifyAuditChain(folder, stateDir) {
    const { events, corruptLines } = await readAuditEventsWithMeta(folder, stateDir);
    if (corruptLines > 0) {
        return { valid: false, count: events.length, corruptLines, brokenAt: -1 };
    }
    let expectedPrev = GENESIS_HASH;
    for (let i = 0; i < events.length; i++) {
        const ev = events[i];
        const { prev_hash, event_hash, ...body } = ev;
        if (prev_hash !== expectedPrev) {
            return { valid: false, count: events.length, corruptLines: 0, brokenAt: i };
        }
        const recomputed = hashEventPayload(prev_hash, body);
        if (event_hash !== recomputed) {
            return { valid: false, count: events.length, corruptLines: 0, brokenAt: i };
        }
        expectedPrev = event_hash;
    }
    return { valid: true, count: events.length, corruptLines: 0 };
}
