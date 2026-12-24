/**
 * 工程韧性工具集（借鉴 CPHOS/AI_Scoring src/client/key_pool.py & settings.py）：
 *   1) KeyPool：支持逗号分隔的多 API Key 轮换，失败后将对应 Key 移至队尾优先用其他 Key；
 *   2) retryWithBackoff：失败后按指数退避重试（适配 429 / 网络抖动）；
 *   3) runWithConcurrency：受控并发执行（--concurrency）；
 *   4) withTimeout：识别（recognizeTimeoutMs）与判分（judgeTimeoutMs）分别设超时。
 */
export const DEFAULT_RUNTIME_CONFIG = {
    concurrency: 4,
    recognizeTimeoutMs: 60_000,
    judgeTimeoutMs: 120_000,
    maxRetries: 3,
    baseDelayMs: 1_000,
    maxDelayMs: 16_000,
};
export class KeyPool {
    keys;
    index = 0;
    constructor(keysOrCsv) {
        const raw = Array.isArray(keysOrCsv)
            ? keysOrCsv
            : String(keysOrCsv ?? '').split(/[,，\s]+/);
        const unique = [];
        const seen = new Set();
        for (const k of raw) {
            const t = k.trim();
            if (t && !seen.has(t)) {
                seen.add(t);
                unique.push(t);
            }
        }
        if (unique.length === 0)
            throw new Error('KeyPool 至少需要一个非空 API Key');
        this.keys = unique;
    }
    get size() {
        return this.keys.length;
    }
    acquire() {
        const key = this.keys[this.index % this.keys.length];
        this.index++;
        return key;
    }
    reportFailure(key) {
        const pos = this.keys.indexOf(key);
        if (pos >= 0 && this.keys.length > 1) {
            this.keys.splice(pos, 1);
            this.keys.push(key);
        }
    }
    snapshot() {
        return [...this.keys];
    }
}
function defaultSleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}
export async function retryWithBackoff(fn, opts = {}) {
    const maxRetries = Math.max(0, opts.maxRetries ?? DEFAULT_RUNTIME_CONFIG.maxRetries);
    const baseDelay = Math.max(1, opts.baseDelayMs ?? DEFAULT_RUNTIME_CONFIG.baseDelayMs);
    const maxDelay = Math.max(baseDelay, opts.maxDelayMs ?? DEFAULT_RUNTIME_CONFIG.maxDelayMs);
    const sleep = opts.sleepFn ?? defaultSleep;
    const shouldRetry = opts.shouldRetry ?? (() => true);
    let lastErr;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            return await fn(attempt);
        }
        catch (err) {
            lastErr = err;
            if (attempt >= maxRetries || !shouldRetry(err, attempt))
                break;
            let delay = Math.min(maxDelay, baseDelay * Math.pow(2, attempt));
            if (opts.jitter) {
                delay = Math.round(delay * (0.75 + Math.random() * 0.5));
            }
            await sleep(delay);
        }
    }
    throw lastErr;
}
export async function withTimeout(promise, timeoutMs, label = 'operation') {
    if (!(timeoutMs > 0))
        return promise;
    let timer;
    try {
        return await Promise.race([
            promise,
            new Promise((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
            }),
        ]);
    }
    finally {
        if (timer !== undefined)
            clearTimeout(timer);
    }
}
export async function runWithConcurrency(items, concurrency, worker) {
    const limit = Math.max(1, Math.floor(concurrency || 1));
    const results = new Array(items.length);
    let nextIdx = 0;
    async function runWorker() {
        while (nextIdx < items.length) {
            const idx = nextIdx++;
            results[idx] = await worker(items[idx], idx);
        }
    }
    const workers = Array.from({ length: Math.min(limit, items.length) }, () => runWorker());
    await Promise.all(workers);
    return results;
}
