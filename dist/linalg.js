/**
 * Exact Rational Linear Algebra（有理数域 Q 上的精确线性代数）：
 *   使用 BigInt 分子/分母实现精确算术，消除浮点容差导致的秩误判。
 *   例如 [[1, 1], [1, 1 + 1e-12]] 在 Q 上精确判定 rank = 2，而 [[1, 2], [2, 4]] 精确判定 rank = 1。
 */
function absBig(n) {
    return n < 0n ? -n : n;
}
function gcdBig(a, b) {
    let x = absBig(a);
    let y = absBig(b);
    while (y !== 0n) {
        const t = x % y;
        x = y;
        y = t;
    }
    return x === 0n ? 1n : x;
}
export function rat(num, den = 1n) {
    if (den === 0n)
        throw new Error('Division by zero in rational arithmetic');
    if (num === 0n)
        return { num: 0n, den: 1n };
    const sign = den < 0n ? -1n : 1n;
    const n = num * sign;
    const d = den * sign;
    const g = gcdBig(n, d);
    return { num: n / g, den: d / g };
}
export function ratAdd(a, b) {
    return rat(a.num * b.den + b.num * a.den, a.den * b.den);
}
export function ratSub(a, b) {
    return rat(a.num * b.den - b.num * a.den, a.den * b.den);
}
export function ratMul(a, b) {
    return rat(a.num * b.num, a.den * b.den);
}
export function ratDiv(a, b) {
    if (b.num === 0n)
        throw new Error('Division by zero in rational arithmetic');
    return rat(a.num * b.den, a.den * b.num);
}
export function ratEq(a, b) {
    return a.num === b.num && a.den === b.den;
}
export function ratIsZero(a) {
    return a.num === 0n;
}
export function ratToString(a) {
    return a.den === 1n ? a.num.toString() : `${a.num.toString()}/${a.den.toString()}`;
}
/** 解析精确有理数：支持整数、小数、科学计数法（如 1e-12）、分数（如 -3/7、\frac{3}{7}）及简单加法（如 1+10^{-12}） */
export function parseRat(raw) {
    let s = String(raw ?? '').trim().replace(/[−–—]/g, '-');
    if (!s)
        return null;
    // 简单 \frac{a}{b}
    const fracLatex = /^([+-]?)\\frac\{([^{}]+)\}\{([^{}]+)\}$/.exec(s);
    if (fracLatex) {
        const a = parseRat(fracLatex[2]);
        const b = parseRat(fracLatex[3]);
        if (!a || !b || ratIsZero(b))
            return null;
        const q = ratDiv(a, b);
        return fracLatex[1] === '-' ? rat(-q.num, q.den) : q;
    }
    // 分数 a/b
    if (s.includes('/') && !/[()+*]/.test(s)) {
        const parts = s.split('/');
        if (parts.length !== 2)
            return null;
        const a = parseRat(parts[0]);
        const b = parseRat(parts[1]);
        if (!a || !b || ratIsZero(b))
            return null;
        return ratDiv(a, b);
    }
    // 简单形如 1+1e-12 或 1+10^-12 或 1+10^{-12}
    const plusPow = /^([+-]?\d+(?:\.\d+)?)\s*([+-])\s*10\^\{?([+-]?\d+)\}?$/.exec(s);
    if (plusPow) {
        const base = parseRat(plusPow[1]);
        const exp = Number(plusPow[3]);
        if (!base || !Number.isInteger(exp) || Math.abs(exp) > 100)
            return null;
        const term = exp >= 0 ? rat(10n ** BigInt(exp), 1n) : rat(1n, 10n ** BigInt(-exp));
        return plusPow[2] === '-' ? ratSub(base, term) : ratAdd(base, term);
    }
    // 科学计数法或普通小数/整数
    const sci = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(s);
    if (!sci)
        return null;
    const sign = sci[1] === '-' ? -1n : 1n;
    const intPart = sci[2];
    const fracPart = sci[3] ?? '';
    const exp = sci[4] ? Number(sci[4]) : 0;
    if (!Number.isInteger(exp) || Math.abs(exp) > 100)
        return null;
    const digits = BigInt(intPart + fracPart);
    const scale = exp - fracPart.length;
    if (scale >= 0) {
        return rat(sign * digits * 10n ** BigInt(scale), 1n);
    }
    return rat(sign * digits, 10n ** BigInt(-scale));
}
/** 解析精确有理数矩阵：支持 [[1,2],[3,4]] 或 \begin{pmatrix} 1 & 2 \\ 3 & 4 \end{pmatrix} */
export function parseRationalMatrix(raw) {
    const s = String(raw ?? '').trim();
    const env = /^\\begin\{[pbvBV]?matrix\}([\s\S]*?)\\end\{[pbvBV]?matrix\}$/.exec(s);
    if (env) {
        const rows = env[1]
            .split(/\\\\/)
            .map(r => r.trim())
            .filter(Boolean);
        if (rows.length === 0)
            return null;
        const mat = [];
        for (const r of rows) {
            const cols = r.split('&').map(c => parseRat(c));
            if (cols.length === 0 || cols.some(v => v === null))
                return null;
            mat.push(cols);
        }
        const width = mat[0].length;
        if (mat.some(r => r.length !== width))
            return null;
        return mat;
    }
    if (s.startsWith('[') && s.endsWith(']')) {
        try {
            const parsed = JSON.parse(s);
            if (!Array.isArray(parsed) || parsed.length === 0)
                return null;
            const mat = [];
            for (const row of parsed) {
                if (!Array.isArray(row) || row.length === 0)
                    return null;
                const cells = row.map(v => parseRat(String(v)));
                if (cells.some(v => v === null))
                    return null;
                mat.push(cells);
            }
            const width = mat[0].length;
            if (mat.some(r => r.length !== width))
                return null;
            return mat;
        }
        catch {
            return null;
        }
    }
    return null;
}
/** 精确有理数域 RREF（Reduced Row Echelon Form）与秩证书 */
export function rrefRational(mat) {
    const rows = mat.length;
    const cols = mat[0]?.length ?? 0;
    const a = mat.map(r => r.map(c => rat(c.num, c.den)));
    let rank = 0;
    for (let c = 0; c < cols && rank < rows; c++) {
        let pivot = -1;
        for (let r = rank; r < rows; r++) {
            if (!ratIsZero(a[r][c])) {
                pivot = r;
                break;
            }
        }
        if (pivot < 0)
            continue;
        if (pivot !== rank) {
            ;
            [a[rank], a[pivot]] = [a[pivot], a[rank]];
        }
        const pv = a[rank][c];
        for (let j = c; j < cols; j++) {
            a[rank][j] = ratDiv(a[rank][j], pv);
        }
        for (let r = 0; r < rows; r++) {
            if (r === rank)
                continue;
            const factor = a[r][c];
            if (ratIsZero(factor))
                continue;
            for (let j = c; j < cols; j++) {
                a[r][j] = ratSub(a[r][j], ratMul(factor, a[rank][j]));
            }
        }
        rank++;
    }
    return { rref: a, rank };
}
export function matrixRankRational(mat) {
    return rrefRational(mat).rank;
}
export function matricesEqualRational(a, b) {
    if (a.length !== b.length || a[0].length !== b[0].length)
        return { equal: false };
    for (let i = 0; i < a.length; i++) {
        for (let j = 0; j < a[0].length; j++) {
            if (!ratEq(a[i][j], b[i][j]))
                return { equal: false, diffAt: [i + 1, j + 1] };
        }
    }
    return { equal: true };
}
