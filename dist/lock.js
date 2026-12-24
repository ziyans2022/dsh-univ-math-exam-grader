/**
 * 跨进程文件锁（.grader/.lock）：
 *   保证多入口（MCP / Workbench）或多个进程并发执行读-改-写（state.json + audit.jsonl）时
 *   互斥执行，避免 state 覆盖丢失与 audit.jsonl prev_hash 分叉。
 *   支持过期锁（stale lock）自动回收，避免进程异常退出造成死锁。
 */
import { mkdir, open, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { stateDirPath } from "./state.js";
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_RETRY_DELAY_MS = 25;
const DEFAULT_STALE_MS = 30_000;
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}
/** 进程内同目录串行队列，配合跨进程 wx 锁文件实现双层保护。 */
const inProcessQueues = new Map();
export async function withExamLock(folder, stateDir, fn, opts = {}) {
    const dir = stateDirPath(folder, stateDir);
    const lockPath = join(dir, '.lock');
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const retryDelayMs = opts.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    const staleMs = opts.staleMs ?? DEFAULT_STALE_MS;
    const prev = inProcessQueues.get(dir) ?? Promise.resolve();
    const run = prev.catch(() => { }).then(async () => {
        await mkdir(dir, { recursive: true });
        const deadline = Date.now() + timeoutMs;
        let handle = null;
        while (!handle) {
            try {
                handle = await open(lockPath, 'wx');
                await handle.writeFile(JSON.stringify({ pid: process.pid, ts: Date.now() }), 'utf8');
            }
            catch (e) {
                if (e?.code !== 'EEXIST')
                    throw e;
                // 检查是否为残留的过期锁
                try {
                    const st = await stat(lockPath);
                    if (Date.now() - st.mtimeMs > staleMs) {
                        await unlink(lockPath).catch(() => { });
                        continue;
                    }
                }
                catch {
                    // 锁刚被释放，立即重试
                    continue;
                }
                if (Date.now() >= deadline) {
                    throw new Error(`获取考试目录锁超时（${timeoutMs}ms）：${lockPath}`);
                }
                await sleep(retryDelayMs);
            }
        }
        try {
            return await fn();
        }
        finally {
            await handle.close().catch(() => { });
            await unlink(lockPath).catch(() => { });
        }
    });
    inProcessQueues.set(dir, run.catch(() => { }));
    return run;
}
