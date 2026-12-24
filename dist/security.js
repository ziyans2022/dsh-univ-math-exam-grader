/**
 * 统一路径授权与安全边界模块（MCP 与工作台共用）：
 *   1) 通过 realpathSync 规范化符号链接后再比对授权根目录，阻止目录内 symlink 越界访问；
 *   2) 对尚不存在的目标文件，沿父目录向上找到最近存在的祖先做 realpathSync 再拼接剩余路径；
 *   3) Windows 下自动大小写不敏感比对；
 *   4) MCP 默认未配置 GRADER_ALLOWED_ROOTS 时仅允许 cwd。
 */
import { realpathSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
const normPath = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
/** 沿父目录向上解析真实路径（处理尚不存在的文件路径同时防 symlink 逃逸）。 */
export function resolveRealPathSafe(targetPath) {
    const abs = resolve(targetPath);
    const tail = [];
    let cur = abs;
    for (let guard = 0; guard < 64; guard++) {
        try {
            const real = realpathSync(cur);
            return tail.length > 0 ? join(real, ...tail.reverse()) : real;
        }
        catch {
            const parent = dirname(cur);
            if (parent === cur)
                return abs;
            const base = cur.slice(parent.endsWith(sep) ? parent.length : parent.length + 1);
            if (base)
                tail.push(base);
            cur = parent;
        }
    }
    return abs;
}
export function getAllowedRoots(opts = {}) {
    const raw = process.env.GRADER_ALLOWED_ROOTS ?? '';
    const parts = raw
        .split(/[;,]/)
        .map(s => s.trim().replace(/^"(.*)"$/, '$1'))
        .filter(Boolean)
        .map(p => resolveRealPathSafe(p));
    if (parts.length > 0)
        return parts;
    return opts.defaultToCwd ? [resolveRealPathSafe(process.cwd())] : [];
}
export function isPathAllowed(targetPath, opts = { defaultToCwd: true }) {
    const roots = getAllowedRoots(opts);
    if (roots.length === 0)
        return true;
    const resolved = normPath(resolveRealPathSafe(targetPath));
    return roots.some(root => {
        const r = normPath(root);
        const withSep = r.endsWith(sep) ? r : r + sep;
        return resolved === r || resolved.startsWith(withSep);
    });
}
export function assertAllowedPath(targetPath, opts = { defaultToCwd: true }) {
    const real = resolveRealPathSafe(targetPath);
    if (!isPathAllowed(real, opts)) {
        throw new Error(`路径不在 GRADER_ALLOWED_ROOTS 允许范围内（已解析符号链接）: ${real}`);
    }
    return real;
}
