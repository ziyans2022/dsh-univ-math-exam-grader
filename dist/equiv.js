/**
 * 数学等价判定（确定性、离线）：
 *   1) 符号化简快路径（mathjs simplify）；
 *   2) 数值抽样（固定种子，可复现）作为主判定。
 * 支持：表达式/数值、方程（相差非零常数倍）、解集（含 ±、集合括号、无解）、区间（含简单不等式转写）。
 *
 * 设计要点：
 *   - 结果只依赖输入，不做随机猜测；不等的判定必须给出反例点。
 *   - 采样点覆盖多段区间（含 (0,1)、负区间、大范围），定义域过窄时返回 undecided 而不是硬判。
 */
import { derivative as mathDerivative, parse, simplify } from "./safe-math.js";
import { matricesEqualRational, matrixRankRational, parseRationalMatrix } from "./linalg.js";
export function toEvidenceStatus(res) {
    if (res.verdict === 'parse_error')
        return 'parse_error';
    if (res.verdict === 'undecided')
        return 'undecided';
    if (res.verdict === 'not_equivalent')
        return 'counterexample_found';
    const m = res.method.replace(/^fallback-l[12]:/, '');
    if (m === 'exact' || m === 'symbolic' || m === 'equation-exact-power')
        return 'symbolically_proved';
    if (m === 'derivative:exact' || m === 'derivative:symbolic')
        return 'symbolically_proved';
    if (m === 'integral:exact' || m === 'integral:symbolic')
        return 'symbolically_proved';
    if (m === 'matrix' || m === 'matrix-rank')
        return 'exact_certificate';
    if (m === 'set' || m === 'interval')
        return 'exact_certificate';
    // 数值抽样只能提供支持证据，绝不能冒充 symbolically_proved！
    return 'numerically_supported';
}
export function isAutoConfirmed(status) {
    return status === 'symbolically_proved' || status === 'exact_certificate';
}
export function toVerificationStatus(verdictOrResult) {
    if (typeof verdictOrResult === 'object')
        return toEvidenceStatus(verdictOrResult);
    if (verdictOrResult === 'parse_error')
        return 'parse_error';
    if (verdictOrResult === 'undecided')
        return 'undecided';
    if (verdictOrResult === 'not_equivalent')
        return 'counterexample_found';
    return 'numerically_supported';
}
const FUNCTIONS = new Set([
    'sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'asin', 'acos', 'atan', 'atan2', 'acot', 'asec', 'acsc',
    'sinh', 'cosh', 'tanh', 'coth', 'sech', 'csch', 'asinh', 'acosh', 'atanh',
    'log', 'log10', 'log2', 'exp', 'sqrt', 'cbrt', 'abs', 'sign', 'floor', 'ceil', 'round', 'max', 'min',
    'pow', 'mod', 'gcd', 'lcm', 'factorial', 'gamma', 'nthroot', 're', 'im', 'arg', 'conj',
]);
/** mathjs 函数名的规范大小写（小写键 → 实际名） */
const FUNC_CANON = { nthroot: 'nthRoot' };
function canonFunction(name) {
    const lower = name.toLowerCase();
    return FUNC_CANON[lower] ?? lower;
}
const CONSTANTS = new Set(['pi', 'e', 'tau', 'phi', 'infinity', 'nan', 'true', 'false', 'i']);
const ALIASES = {
    ln: 'log',
    lg: 'log10',
    arcsin: 'asin',
    arccos: 'acos',
    arctan: 'atan',
    arctg: 'atan',
    arccot: 'acot',
    arcctg: 'acot',
    tg: 'tan',
    ctg: 'cot',
};
/** 默认自变量集合：所有单字母（e、i 视为常数） */
const DEFAULT_VARS = 'abcdefghjklmnopqrstuvwxyz'.split('');
function unique(xs) {
    return [...new Set(xs)];
}
// ---------------------------------------------------------------- 规范化
/** 读取一个 LaTeX 参数组：{...} 或单个 token。返回 [内容, 结束位置] */
function readGroup(s, start) {
    let i = start;
    while (i < s.length && /\s/.test(s[i]))
        i++;
    if (i >= s.length)
        return null;
    const ch = s[i];
    if (ch === '{') {
        let depth = 0;
        for (let j = i; j < s.length; j++) {
            if (s[j] === '{')
                depth++;
            else if (s[j] === '}') {
                depth--;
                if (depth === 0)
                    return [s.slice(i + 1, j), j + 1];
            }
        }
        return null;
    }
    if (ch === '\\') {
        const m = /^\\[A-Za-z]+/.exec(s.slice(i));
        if (m)
            return [m[0], i + m[0].length];
        return [s.slice(i, i + 2), i + 2];
    }
    if (/[0-9]/.test(ch)) {
        const m = /^[0-9]+(?:\.[0-9]+)?/.exec(s.slice(i));
        return [m[0], i + m[0].length];
    }
    return [ch, i + 1];
}
function convertFrac(s) {
    let out = '';
    let i = 0;
    while (i < s.length) {
        const idx = s.indexOf('\\frac', i);
        if (idx < 0) {
            out += s.slice(i);
            break;
        }
        out += s.slice(i, idx);
        const a = readGroup(s, idx + 5);
        const b = a ? readGroup(s, a[1]) : null;
        if (!a || !b) {
            out += '\\frac';
            i = idx + 5;
            continue;
        }
        out += `((${convertFrac(a[0])})/(${convertFrac(b[0])}))`;
        i = b[1];
    }
    return out;
}
function convertSqrt(s) {
    let out = '';
    let i = 0;
    while (i < s.length) {
        const idx = s.indexOf('\\sqrt', i);
        if (idx < 0) {
            out += s.slice(i);
            break;
        }
        out += s.slice(i, idx);
        let j = idx + 5;
        let degree = '';
        while (j < s.length && /\s/.test(s[j]))
            j++;
        if (s[j] === '[') {
            const close = s.indexOf(']', j);
            if (close > 0) {
                degree = s.slice(j + 1, close);
                j = close + 1;
            }
        }
        const a = readGroup(s, j);
        if (!a) {
            out += '\\sqrt';
            i = idx + 5;
            continue;
        }
        const inner = convertSqrt(a[0]);
        const deg = convertFrac(degree).trim();
        if (deg && /^\d+$/.test(deg))
            out += `nthRoot(${inner}, ${deg})`;
        else if (deg)
            out += `((${inner})^(1/(${deg})))`;
        else
            out += `sqrt(${inner})`;
        i = a[1];
    }
    return out;
}
/** 把 LaTeX / 中文数学写法转成 mathjs 可解析的纯文本（尚未处理隐式乘法）。 */
export function normalizeLatex(raw) {
    let t = String(raw ?? '').trim();
    if (!t)
        return '';
    // 去掉常见包装
    t = t.replace(/\$/g, '');
    t = t.replace(/\\left|\\right/g, '');
    // 命令前若紧跟字母/数字/右括号，补空格：x\cos x -> x \cos x
    t = t.replace(/([A-Za-z0-9)])(\\[A-Za-z]+)/g, '$1 $2');
    // 转义花括号先还原为普通花括号（集合写法）
    t = t.replace(/\\\{/g, '{').replace(/\\\}/g, '}');
    t = t.replace(/\\[,;:!]/g, ' ');
    t = t.replace(/\\quad|\\qquad/g, ' ');
    t = t.replace(/\\text\{([^{}]*)\}/g, '$1');
    t = t.replace(/\\mathrm\{([^{}]*)\}/g, '$1');
    t = t.replace(/\\operatorname\{([^{}]*)\}/g, '$1');
    // 结构
    t = convertFrac(t);
    t = convertSqrt(t);
    // 命令与符号
    t = t.replace(/\\cdot|\\times/g, '*');
    t = t.replace(/\\div/g, '/');
    t = t.replace(/\\pi\b/g, 'pi');
    t = t.replace(/\\infty/g, 'Infinity');
    t = t.replace(/\\leq|\\le\b/g, '<=');
    t = t.replace(/\\geq|\\ge\b/g, '>=');
    t = t.replace(/\\neq|\\ne\b/g, '!=');
    t = t.replace(/\\(sin|cos|tan|cot|sec|csc|arcsin|arccos|arctan|sinh|cosh|tanh|ln|lg|log|exp)\b/g, '$1');
    // 带底数的对数：\log_{2} 8 -> log(8, 2)
    t = t.replace(/\\log_\s*\{([^{}]*)\}\s*\(([^()]*)\)/g, 'log($2, $1)');
    t = t.replace(/\\log_\s*\{([^{}]*)\}\s*([A-Za-z0-9.]+)/g, 'log($2, $1)');
    t = t.replace(/\\log_([0-9]+)\s*\(([^()]*)\)/g, 'log($2, $1)');
    t = t.replace(/\\log_([0-9]+)\s*([A-Za-z0-9.]+)/g, 'log($2, $1)');
    t = t.replace(/\\cup/g, '∪');
    t = t.replace(/\\pm/g, '±');
    t = t.replace(/\\emptyset|\\varnothing/g, '∅');
    // 括号与 Unicode
    t = t.replace(/\{/g, '(').replace(/\}/g, ')');
    t = t.replace(/²/g, '^2').replace(/³/g, '^3').replace(/⁴/g, '^4').replace(/⁵/g, '^5');
    t = t.replace(/[−–—]/g, '-');
    t = t.replace(/[×·]/g, '*').replace(/÷/g, '/');
    t = t.replace(/（/g, '(').replace(/）/g, ')').replace(/，/g, ',').replace(/；/g, ';');
    t = t.replace(/π/g, 'pi').replace(/∞/g, 'Infinity');
    t = t.replace(/≤/g, '<=').replace(/≥/g, '>=').replace(/≠/g, '!=').replace(/＝/g, '=');
    t = t.replace(/√/g, '\\sqrt');
    t = convertSqrt(t);
    // 中缀函数别名（按词边界）
    t = t.replace(/[A-Za-z_][A-Za-z0-9_]*/g, (w) => ALIASES[w.toLowerCase()] ?? w);
    // 无括号函数调用：sin x、sin 2x、sin^2 x、ln x^2 等
    t = applyFunctionSugar(t);
    return t;
}
/**
 * 把 sin x / sin 2x / sin^2 x / ln x^2 这类无括号写法补成 sin(x) 形式。
 * 只处理“函数名后不是左括号”的情形，已有括号的保持原样。
 */
function applyFunctionSugar(s) {
    // sin^2 x -> ((sin(x))^2)，sin^2(x) 同理
    s = s.replace(/\b([a-z]+)\s*\^\s*(\d+)\s*(\([^()]*(?:\([^()]*\)[^()]*)*\)|[A-Za-z0-9_.]+)/g, (m, fn, n, arg) => {
        if (!FUNCTIONS.has(fn))
            return m;
        const inner = arg.startsWith('(') ? arg.slice(1, -1) : arg;
        return `((${fn}(${inner}))^${n})`;
    });
    let out = '';
    let i = 0;
    while (i < s.length) {
        const m = /^([a-z]+)(?![A-Za-z0-9_])/.exec(s.slice(i));
        if (m && FUNCTIONS.has(m[1])) {
            const fn = m[1];
            let j = i + m[0].length;
            while (j < s.length && /\s/.test(s[j]))
                j++;
            if (s[j] === '(') {
                out += fn;
                i = j;
                continue;
            }
            const end = scanTermEnd(s, j);
            if (end > j) {
                out += `${canonFunction(fn)}(${s.slice(j, end).trim()})`;
                i = end;
                continue;
            }
            out += canonFunction(fn);
            i += m[0].length;
            continue;
        }
        out += s[i];
        i++;
    }
    return out;
}
/** 从 j 开始读一个乘性项（数字/标识符/括号组/幂），遇到顶层运算符或下一个函数名停止。 */
function scanTermEnd(s, j) {
    let i = j;
    let consumed = false;
    while (i < s.length) {
        while (i < s.length && /\s/.test(s[i]))
            i++;
        if (i >= s.length)
            break;
        const ch = s[i];
        if (ch === '(') {
            let depth = 0;
            let k = i;
            for (; k < s.length; k++) {
                if (s[k] === '(')
                    depth++;
                else if (s[k] === ')') {
                    depth--;
                    if (depth === 0)
                        break;
                }
            }
            if (depth !== 0)
                break;
            i = k + 1;
            consumed = true;
        }
        else if (/[0-9]/.test(ch)) {
            const m = /^[0-9]+(?:\.[0-9]+)?/.exec(s.slice(i));
            i += m[0].length;
            consumed = true;
        }
        else if (/[A-Za-z_]/.test(ch)) {
            const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(i));
            const word = m[0].toLowerCase();
            if (FUNCTIONS.has(word) || CONSTANTS.has(word)) {
                if (consumed)
                    break;
                // 函数/常数作为项的开头：函数需带括号参数，常数直接消费
                if (FUNCTIONS.has(word)) {
                    let k = i + m[0].length;
                    while (k < s.length && /\s/.test(s[k]))
                        k++;
                    if (s[k] !== '(')
                        break;
                    i = k;
                    continue;
                }
            }
            i += m[0].length;
            consumed = true;
        }
        else if (ch === '^') {
            // 指数
            i++;
            while (i < s.length && /\s/.test(s[i]))
                i++;
            if (s[i] === '(') {
                let depth = 0;
                let k = i;
                for (; k < s.length; k++) {
                    if (s[k] === '(')
                        depth++;
                    else if (s[k] === ')') {
                        depth--;
                        if (depth === 0)
                            break;
                    }
                }
                if (depth !== 0)
                    break;
                i = k + 1;
            }
            else {
                const m = /^-?[0-9]+(?:\.[0-9]+)?/.exec(s.slice(i));
                if (m)
                    i += m[0].length;
            }
        }
        else if (ch === '!') {
            i++;
        }
        else {
            break;
        }
    }
    return consumed ? i : j;
}
function insertImplicitMultiplication(s, variables) {
    const varSet = new Set(variables);
    let t = s;
    // 词级处理：函数名小写化、单字母变量连写拆分（xy -> x*y）
    t = t.replace(/[A-Za-z_][A-Za-z0-9_]*/g, (w) => {
        const lower = w.toLowerCase();
        if (FUNCTIONS.has(lower))
            return canonFunction(w);
        if (CONSTANTS.has(lower))
            return lower === 'infinity' ? 'Infinity' : lower;
        if (varSet.has(w))
            return w;
        if (w.length > 1 && [...w].every(ch => varSet.has(ch)))
            return [...w].join('*');
        return w;
    });
    // 右括号后紧跟 数字/字母/左括号
    t = t.replace(/\)\s*(?=[A-Za-z0-9(])/g, ')*');
    // 数字后紧跟字母或左括号（避开 2e5 科学计数法）
    t = t.replace(/(?<![A-Za-z0-9_.])(\d+(?:\.\d+)?)\s*(?=[A-Za-z(])(?![eE]\d)/g, '$1*');
    // 标识符后紧跟左括号且不是函数名
    t = t.replace(/([A-Za-z_][A-Za-z0-9_]*)\s*\(/g, (m, word) => {
        const lower = word.toLowerCase();
        if (FUNCTIONS.has(lower))
            return canonFunction(word) + '(';
        return `${word}*(`;
    });
    return t;
}
/** 完整规范化：LaTeX → 纯文本 → 隐式乘法。 */
export function normalizeExpr(raw, variables) {
    const plain = normalizeLatex(raw);
    const vars = unique([...(variables ?? []), ...DEFAULT_VARS]);
    return insertImplicitMultiplication(plain, vars);
}
function prepare(raw, variables) {
    const expr = normalizeExpr(raw, variables);
    if (!expr)
        return { error: '空表达式' };
    return prepareExpr(expr);
}
/** 直接解析已规范化的表达式（不再做隐式乘法转换）。 */
function prepareExpr(expr) {
    let node;
    try {
        node = parse(expr);
    }
    catch (e) {
        return { error: `无法解析：${e?.message ?? e}` };
    }
    const free = new Set();
    node.traverse((n, _path, parent) => {
        if (n.type !== 'SymbolNode')
            return;
        if (parent && parent.type === 'FunctionNode' && parent.fn === n)
            return;
        const name = String(n.name);
        if (CONSTANTS.has(name.toLowerCase()))
            return;
        if (FUNCTIONS.has(name.toLowerCase()))
            return;
        free.add(name);
    });
    return { expr, node, free: [...free] };
}
/**
 * 求值结果分类：
 *   ok      —— 有限实数；
 *   hole    —— NaN / ±Infinity（可去间断或极点，采样时跳过）；
 *   outside —— 抛错或复数（超出实数定义域）。
 */
function evalOutcome(node, scope) {
    let v;
    try {
        v = node.compile().evaluate(scope);
    }
    catch {
        return { kind: 'outside' };
    }
    if (typeof v === 'number') {
        if (Number.isNaN(v))
            return { kind: 'hole' };
        if (!Number.isFinite(v))
            return { kind: 'hole' };
        return { kind: 'ok', value: v };
    }
    if (v && typeof v === 'object' && 're' in v && 'im' in v) {
        const re = Number(v.re);
        const im = Number(v.im);
        if (Number.isFinite(re) && Number.isFinite(im) && Math.abs(im) < 1e-12)
            return { kind: 'ok', value: re };
        return { kind: 'outside' };
    }
    return { kind: 'outside' };
}
function evalNumber(node, scope) {
    const o = evalOutcome(node, scope);
    return o.kind === 'ok' ? o.value : null;
}
function close(a, b, tol) {
    if (a === b)
        return true;
    return Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b));
}
function fmt(x) {
    if (!Number.isFinite(x))
        return String(x);
    if (Math.abs(x) >= 1e6 || (Math.abs(x) < 1e-4 && x !== 0))
        return x.toExponential(4);
    const r = Number(x.toPrecision(8));
    return String(r);
}
function fmtScope(scope) {
    return Object.entries(scope).map(([k, v]) => `${k}=${fmt(v)}`).join(', ');
}
function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
const SAMPLE_RANGES = [
    [-3, 3],
    [0.05, 4],
    [-0.95, 0.95],
    [-8, 8],
    [-4, -0.05],
    [0.2, 1.8],
    [1, 6],
    [-1.5, 1.5],
];
function sampleScopes(vars, count) {
    const rng = mulberry32(0x5EED2026);
    const out = [];
    for (let k = 0; k < count; k++) {
        const [lo, hi] = SAMPLE_RANGES[k % SAMPLE_RANGES.length];
        const scope = {};
        vars.forEach((v, i) => {
            const r = (rng() + i * 0.37) % 1;
            scope[v] = lo + r * (hi - lo);
        });
        out.push(scope);
    }
    return out;
}
function symbolicZero(expr) {
    if (expr.length > 200)
        return false;
    try {
        const r = simplify(expr);
        return r.toString().replace(/\s+/g, '') === '0';
    }
    catch {
        return false;
    }
}
// ---------------------------------------------------------------- 表达式 / 方程
function compareExprs(std, cand, variables, tol) {
    const vars = unique([...variables, ...std.free, ...cand.free]);
    if (vars.length === 0) {
        const a = evalNumber(std.node, {});
        const b = evalNumber(cand.node, {});
        if (a === null || b === null) {
            return { verdict: 'undecided', method: 'value', detail: '常数表达式无法求值（定义域或复数问题）' };
        }
        if (close(a, b, tol))
            return { verdict: 'equivalent', method: 'value', detail: `数值相等：${fmt(a)}` };
        return {
            verdict: 'not_equivalent',
            method: 'value',
            detail: `数值不等：standard=${fmt(a)}，candidate=${fmt(b)}`,
            counterexample: `standard=${fmt(a)} candidate=${fmt(b)}`,
        };
    }
    if (symbolicZero(`(${std.expr}) - (${cand.expr})`)) {
        return { verdict: 'equivalent', method: 'symbolic', detail: '化简差为 0' };
    }
    const scopes = sampleScopes(vars, 64);
    let valid = 0;
    let domainMismatch = '';
    for (const scope of scopes) {
        const oa = evalOutcome(std.node, scope);
        const ob = evalOutcome(cand.node, scope);
        if (oa.kind === 'hole' || ob.kind === 'hole')
            continue;
        if (oa.kind === 'outside' && ob.kind === 'outside')
            continue;
        if (oa.kind === 'outside' || ob.kind === 'outside') {
            if (!domainMismatch) {
                domainMismatch = `${fmtScope(scope)}: ${oa.kind === 'outside' ? 'standard 无实数定义' : `standard=${fmt(oa.value)}`}，${ob.kind === 'outside' ? 'candidate 无实数定义' : `candidate=${fmt(ob.value)}`}`;
            }
            continue;
        }
        const a = oa.value;
        const b = ob.value;
        if (Math.abs(a) > 1e12 || Math.abs(b) > 1e12)
            continue;
        valid++;
        if (!close(a, b, tol)) {
            return {
                verdict: 'not_equivalent',
                method: 'numeric',
                detail: `在 ${fmtScope(scope)} 处两式不相等`,
                counterexample: `${fmtScope(scope)}: standard=${fmt(a)} candidate=${fmt(b)}`,
            };
        }
        if (valid >= 24)
            break;
    }
    if (valid < 6) {
        return { verdict: 'undecided', method: 'numeric', detail: `有效采样点仅 ${valid} 个（定义域过窄或含非数值）${domainMismatch ? `；另：${domainMismatch}` : ''}` };
    }
    if (domainMismatch) {
        return {
            verdict: 'undecided',
            method: 'numeric',
            detail: `公共定义域上 ${valid} 点一致，但定义域不同（例：${domainMismatch}）`,
            counterexample: domainMismatch,
        };
    }
    return { verdict: 'equivalent', method: 'numeric', detail: `${valid} 个采样点一致` };
}
function splitEquation(raw) {
    const s = normalizeLatex(raw);
    let depth = 0;
    for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (ch === '(')
            depth++;
        else if (ch === ')')
            depth--;
        else if (ch === '=' && depth === 0) {
            const prev = s[i - 1] ?? '';
            const next = s[i + 1] ?? '';
            if (prev === '<' || prev === '>' || prev === '!' || prev === '=' || next === '=')
                continue;
            return [s.slice(0, i), s.slice(i + 1)];
        }
    }
    return null;
}
/** 剥离简单正整数幂形式：(expr)^k → { base, power } */
function stripPositivePower(expr) {
    const s = expr.trim();
    const m = /^\((.+)\)\s*\^\s*(\d+)$/.exec(s);
    if (m) {
        const p = Number(m[2]);
        if (Number.isInteger(p) && p >= 1)
            return { base: m[1].trim(), power: p };
    }
    const m2 = /^([A-Za-z][A-Za-z0-9_]*)\s*\^\s*(\d+)$/.exec(s);
    if (m2) {
        const p = Number(m2[2]);
        if (Number.isInteger(p) && p >= 1)
            return { base: m2[1].trim(), power: p };
    }
    return { base: s, power: 1 };
}
function compareEquations(stdL, stdR, candL, candR, variables, tol) {
    // f = L - R, g = L' - R'
    const f = prepareExpr(`(${stdL.expr}) - (${stdR.expr})`);
    const g = prepareExpr(`(${candL.expr}) - (${candR.expr})`);
    if ('error' in f)
        return { verdict: 'parse_error', method: 'equation', detail: f.error };
    if ('error' in g)
        return { verdict: 'parse_error', method: 'equation', detail: g.error };
    // 实数域幂次方程等价快路径：若 f=base^p、g=base^q（p,q 为正整数），则 {f=0} 与 {g=0} 实数解集完全相同（如 x^2=0 ⇔ x=0）
    const stdZeroRhs = stdR.expr.trim() === '0';
    const candZeroRhs = candR.expr.trim() === '0';
    if (stdZeroRhs && candZeroRhs) {
        const fp = stripPositivePower(stdL.expr);
        const gp = stripPositivePower(candL.expr);
        if (fp.power !== gp.power && symbolicZero(`(${fp.base}) - (${gp.base})`)) {
            return {
                verdict: 'equivalent',
                method: 'equation-exact-power',
                detail: `实数域幂次方程解集等价：(${fp.base})^${fp.power}=0 ⇔ (${gp.base})^${gp.power}=0`,
            };
        }
    }
    const vars = unique([...variables, ...stdL.free, ...stdR.free, ...candL.free, ...candR.free, ...f.free, ...g.free]);
    if (vars.length === 0) {
        const fv = evalNumber(f.node, {});
        const gv = evalNumber(g.node, {});
        if (fv === null || gv === null)
            return { verdict: 'undecided', method: 'equation', detail: '方程无法求值' };
        if (close(fv, 0, tol) && close(gv, 0, tol))
            return { verdict: 'equivalent', method: 'equation', detail: '两边恒等' };
        return { verdict: 'not_equivalent', method: 'equation', detail: '常数方程真假不一致' };
    }
    const scopes = sampleScopes(vars, 64);
    let ratioBase = null;
    let consistent = 0;
    let bothZero = 0;
    let domainMismatch = '';
    for (const scope of scopes) {
        const of = evalOutcome(f.node, scope);
        const og = evalOutcome(g.node, scope);
        if (of.kind === 'hole' || og.kind === 'hole')
            continue;
        if (of.kind === 'outside' && og.kind === 'outside')
            continue;
        if (of.kind === 'outside' || og.kind === 'outside') {
            if (!domainMismatch) {
                domainMismatch = `${fmtScope(scope)}: ${of.kind === 'outside' ? 'standard 无实数定义' : `standard 左-右=${fmt(of.value)}`}，${og.kind === 'outside' ? 'candidate 无实数定义' : `candidate 左-右=${fmt(og.value)}`}`;
            }
            continue;
        }
        const fv = of.value;
        const gv = og.value;
        if (Math.abs(fv) > 1e12 || Math.abs(gv) > 1e12)
            continue;
        const fZero = Math.abs(fv) <= tol * 10;
        const gZero = Math.abs(gv) <= tol * 10;
        if (fZero && gZero) {
            bothZero++;
            consistent++;
            if (consistent >= 24)
                break;
            continue;
        }
        if (fZero !== gZero) {
            return {
                verdict: 'not_equivalent',
                method: 'equation',
                detail: `在 ${fmtScope(scope)} 处一个为零另一个不为零`,
                counterexample: `${fmtScope(scope)}: standard 左-右=${fmt(fv)} candidate 左-右=${fmt(gv)}`,
            };
        }
        const ratio = fv / gv;
        if (ratioBase === null)
            ratioBase = ratio;
        else if (!close(ratio, ratioBase, 1e-6)) {
            return {
                verdict: 'not_equivalent',
                method: 'equation',
                detail: `两方程左-右之差不是常数倍（比值从 ${fmt(ratioBase)} 变为 ${fmt(ratio)}）`,
                counterexample: `${fmtScope(scope)}: ratio=${fmt(ratio)} vs ${fmt(ratioBase)}`,
            };
        }
        consistent++;
        if (consistent >= 24)
            break;
    }
    if (consistent < 6) {
        return { verdict: 'undecided', method: 'equation', detail: `有效采样点仅 ${consistent} 个${domainMismatch ? `；另：${domainMismatch}` : ''}` };
    }
    if (domainMismatch) {
        return {
            verdict: 'undecided',
            method: 'equation',
            detail: `公共定义域上 ${consistent} 点一致，但定义域不同（例：${domainMismatch}）`,
            counterexample: domainMismatch,
        };
    }
    if (ratioBase === null) {
        return { verdict: 'equivalent', method: 'equation', detail: `${bothZero} 个采样点两侧同时为零` };
    }
    return { verdict: 'equivalent', method: 'equation', detail: `左-右相差常数倍 ${fmt(ratioBase)}（${consistent} 点）` };
}
// ---------------------------------------------------------------- 解集
function splitTopLevel(s, seps) {
    const out = [];
    let depth = 0;
    let cur = '';
    for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (ch === '(' || ch === '[' || ch === '{')
            depth++;
        else if (ch === ')' || ch === ']' || ch === '}')
            depth = Math.max(0, depth - 1);
        if (depth === 0) {
            let matched = '';
            for (const sep of seps) {
                if (sep === 'or') {
                    const rest = s.slice(i);
                    if (/^(?:or\b|OR\b)/.test(rest) && (i === 0 || !/[A-Za-z]/.test(s[i - 1])))
                        matched = rest.slice(0, 2);
                }
                else if (s.startsWith(sep, i)) {
                    matched = sep;
                }
                if (matched)
                    break;
            }
            if (matched) {
                out.push(cur);
                cur = '';
                i += matched.length - 1;
                continue;
            }
        }
        cur += ch;
    }
    out.push(cur);
    return out.map(x => x.trim()).filter(x => x.length > 0);
}
function stripSolutionPrefix(el) {
    return el.replace(/^\s*[A-Za-z][A-Za-z0-9_]*(?:\s*_\s*[A-Za-z0-9{}]+)?\s*=\s*/, '');
}
function evalConstant(raw) {
    const p = prepare(raw, []);
    if ('error' in p)
        return null;
    if (p.free.length > 0)
        return null;
    return evalNumber(p.node, {});
}
/** 去掉包住整个字符串的一对括号/花括号/方括号（如 {1,2}、(1,2) 的集合写法）。 */
function stripOuter(s) {
    let t = s.trim();
    for (;;) {
        if (t.length < 2)
            return t;
        const open = t[0];
        const close = t[t.length - 1];
        const pair = (open === '(' && close === ')') || (open === '[' && close === ']') || (open === '{' && close === '}');
        if (!pair)
            return t;
        let depth = 0;
        let wraps = true;
        for (let i = 0; i < t.length; i++) {
            const ch = t[i];
            if (ch === '(' || ch === '[' || ch === '{')
                depth++;
            else if (ch === ')' || ch === ']' || ch === '}') {
                depth--;
                if (depth === 0 && i < t.length - 1) {
                    wraps = false;
                    break;
                }
            }
        }
        if (!wraps)
            return t;
        t = t.slice(1, -1).trim();
    }
}
function parseSolutionSet(raw) {
    let s = normalizeLatex(raw).trim();
    s = stripOuter(s);
    if (!s || /^(?:无解|空集|∅|none|no solution)$/i.test(s))
        return { values: [] };
    const pieces = splitTopLevel(s, [',', ';', '、', '或', 'or']);
    const expanded = [];
    for (const p of pieces) {
        if (p.includes('±')) {
            const plus = p.replace(/±/g, '+');
            const minus = p.replace(/±/g, '-');
            expanded.push(plus, minus);
        }
        else {
            expanded.push(p);
        }
    }
    const values = [];
    for (const el of expanded) {
        const stripped = stripSolutionPrefix(el).trim();
        if (!stripped)
            continue;
        const v = evalConstant(stripped);
        if (v === null)
            return { values: [], error: `解集元素无法求值：${el}` };
        values.push(v);
    }
    return { values };
}
function compareSets(std, cand, tol) {
    if (std.error)
        return { verdict: 'parse_error', method: 'set', detail: `standard: ${std.error}` };
    if (cand.error)
        return { verdict: 'parse_error', method: 'set', detail: `candidate: ${cand.error}` };
    const a = std.values;
    const b = cand.values;
    if (a.length !== b.length) {
        return {
            verdict: 'not_equivalent',
            method: 'set',
            detail: `解的个数不同：standard ${a.length} 个 [${a.map(fmt).join(', ')}]，candidate ${b.length} 个 [${b.map(fmt).join(', ')}]`,
        };
    }
    const used = new Array(b.length).fill(false);
    for (const x of a) {
        let found = -1;
        for (let j = 0; j < b.length; j++) {
            if (!used[j] && close(x, b[j], tol)) {
                found = j;
                break;
            }
        }
        if (found < 0) {
            return {
                verdict: 'not_equivalent',
                method: 'set',
                detail: `解 ${fmt(x)} 在另一侧没有对应`,
                counterexample: `standard 含 ${fmt(x)}，candidate=[${b.map(fmt).join(', ')}]`,
            };
        }
        used[found] = true;
    }
    return { verdict: 'equivalent', method: 'set', detail: `解集相同（${a.length} 个解）` };
}
function parseEndpoint(raw) {
    const s = normalizeLatex(raw).trim().toLowerCase();
    if (/^\+?(?:∞|inf|infinity)$/.test(s) || s === '+inf')
        return Infinity;
    if (/^-(?:∞|inf|infinity)$/.test(s))
        return -Infinity;
    return evalConstant(raw);
}
function parseIntervalPiece(piece) {
    const m = /^([\[(])\s*(.+?)\s*,\s*(.+?)\s*([\])])$/.exec(piece.trim());
    if (!m)
        return null;
    const lo = parseEndpoint(m[2]);
    const hi = parseEndpoint(m[3]);
    if (lo === null || hi === null)
        return null;
    if (Number.isNaN(lo) || Number.isNaN(hi))
        return null;
    if (lo > hi)
        return null;
    return { lo, hi, loClosed: m[1] === '[', hiClosed: m[4] === ']' };
}
function parseIntervals(raw) {
    const s = normalizeLatex(raw).trim().replace(/^\s*\{+\s*/, '').replace(/\s*\}+\s*$/, '');
    if (!s)
        return null;
    // 按并集符号切分
    const pieces = [];
    let depth = 0;
    let cur = '';
    for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (ch === '(' || ch === '[')
            depth++;
        else if (ch === ')' || ch === ']')
            depth = Math.max(0, depth - 1);
        if (depth === 0 && (ch === '∪' || s.startsWith('\\cup', i))) {
            pieces.push(cur);
            cur = '';
            if (ch === '\\')
                i += 3;
            continue;
        }
        if (depth === 0 && (s.startsWith('或', i) || (i === 0 || !/[A-Za-z]/.test(s[i - 1])) && /^or\b/i.test(s.slice(i)))) {
            pieces.push(cur);
            cur = '';
            if (!s.startsWith('或', i))
                i += 1;
            continue;
        }
        if (depth === 0 && ch === 'U' && /[\)\]]\s*$/.test(cur) && /^\s*[\(\[]/.test(s.slice(i + 1))) {
            pieces.push(cur);
            cur = '';
            continue;
        }
        cur += ch;
    }
    pieces.push(cur);
    const clean = pieces.map(p => p.trim()).filter(p => p.length > 0);
    if (clean.length === 0)
        return null;
    const out = [];
    for (const p of clean) {
        const iv = parseIntervalPiece(p);
        if (!iv)
            return null;
        out.push(iv);
    }
    return out;
}
/** 把简单一元不等式（x<0、x>=2、0<x<1、0<x 等）转成区间。 */
function inequalitiesToIntervals(raw) {
    const s = normalizeLatex(raw).trim();
    const pieces = splitTopLevel(s, ['或', 'or', ',', ';']);
    if (pieces.length === 0)
        return null;
    const out = [];
    for (const piece of pieces) {
        const p = piece.trim();
        if (!p)
            continue;
        // 切出比较符
        const parts = [];
        const ops = [];
        let cur = '';
        for (let i = 0; i < p.length; i++) {
            const two = p.slice(i, i + 2);
            if (two === '<=' || two === '>=') {
                parts.push(cur);
                ops.push(two);
                cur = '';
                i++;
                continue;
            }
            if (p[i] === '<' || p[i] === '>') {
                parts.push(cur);
                ops.push(p[i]);
                cur = '';
                continue;
            }
            cur += p[i];
        }
        parts.push(cur);
        if (ops.length === 0 || parts.length !== ops.length + 1)
            return null;
        const exprParts = parts.map(x => x.trim());
        // 找到变量所在的项
        const varIdx = exprParts.findIndex(x => /^[A-Za-z]$/.test(x));
        if (varIdx < 0)
            return null;
        const varName = exprParts[varIdx];
        if (exprParts.some((x, i) => i !== varIdx && x.includes(varName)))
            return null;
        const endpoints = exprParts.map((x, i) => (i === varIdx ? null : parseEndpoint(x)));
        if (endpoints.some((v, i) => i !== varIdx && (v === null || Number.isNaN(v))))
            return null;
        // 一元：a op x 或 x op a
        if (ops.length === 1) {
            const op = ops[0];
            if (varIdx === 0) {
                const a = endpoints[1];
                if (op === '<')
                    out.push({ lo: -Infinity, hi: a, loClosed: false, hiClosed: false });
                else if (op === '<=')
                    out.push({ lo: -Infinity, hi: a, loClosed: false, hiClosed: true });
                else if (op === '>')
                    out.push({ lo: a, hi: Infinity, loClosed: false, hiClosed: false });
                else if (op === '>=')
                    out.push({ lo: a, hi: Infinity, loClosed: true, hiClosed: false });
                else
                    return null;
            }
            else if (varIdx === 1) {
                const a = endpoints[0];
                if (op === '<')
                    out.push({ lo: a, hi: Infinity, loClosed: false, hiClosed: false }); // a < x
                else if (op === '<=')
                    out.push({ lo: a, hi: Infinity, loClosed: true, hiClosed: false });
                else if (op === '>')
                    out.push({ lo: -Infinity, hi: a, loClosed: false, hiClosed: false }); // a > x
                else if (op === '>=')
                    out.push({ lo: -Infinity, hi: a, loClosed: false, hiClosed: true });
                else
                    return null;
            }
            else
                return null;
        }
        else if (ops.length === 2) {
            // 必须形如 a op1 x op2 b（varIdx === 1）
            if (varIdx !== 1)
                return null;
            const left = endpoints[0];
            const right = endpoints[2];
            const o1 = ops[0];
            const o2 = ops[1];
            let lo, hi, loClosed, hiClosed;
            if ((o1 === '<' || o1 === '<=') && (o2 === '<' || o2 === '<=')) {
                lo = left;
                hi = right;
                loClosed = o1 === '<=';
                hiClosed = o2 === '<=';
            }
            else if ((o1 === '>' || o1 === '>=') && (o2 === '>' || o2 === '>=')) {
                lo = right;
                hi = left;
                loClosed = o2 === '>=';
                hiClosed = o1 === '>=';
            }
            else
                return null;
            if (lo > hi)
                return null;
            out.push({ lo, hi, loClosed, hiClosed });
        }
        else
            return null;
    }
    return out.length ? out : null;
}
function inIntervals(x, ivs) {
    return ivs.some(iv => (x > iv.lo || (x === iv.lo && iv.loClosed))
        && (x < iv.hi || (x === iv.hi && iv.hiClosed)));
}
function compareIntervals(std, cand, tol) {
    const eps = (x) => Math.max(1e-7, Math.abs(x) * 1e-7);
    const pts = [];
    const ends = new Set();
    for (const iv of [...std, ...cand]) {
        if (Number.isFinite(iv.lo))
            ends.add(iv.lo);
        if (Number.isFinite(iv.hi))
            ends.add(iv.hi);
    }
    const sorted = [...ends].sort((a, b) => a - b);
    for (const e of sorted) {
        pts.push(e, e - eps(e), e + eps(e));
    }
    for (let i = 0; i + 1 < sorted.length; i++) {
        const a = sorted[i];
        const b = sorted[i + 1];
        if (b - a > 1e-12)
            pts.push((a + b) / 2);
    }
    const base = sorted.length ? sorted[0] : 0;
    const top = sorted.length ? sorted[sorted.length - 1] : 0;
    pts.push(base - 1, base - 10, top + 1, top + 10, -1e6, 1e6);
    for (const x of pts) {
        if (!Number.isFinite(x))
            continue;
        const a = inIntervals(x, std);
        const b = inIntervals(x, cand);
        if (a !== b) {
            return {
                verdict: 'not_equivalent',
                method: 'interval',
                detail: `在 ${fmt(x)} 处归属不同：standard=${a ? '含' : '不含'}，candidate=${b ? '含' : '不含'}`,
                counterexample: `x=${fmt(x)}: standard ${a ? '包含' : '不包含'}，candidate ${b ? '包含' : '不包含'}`,
            };
        }
    }
    // 容差内的端点比较（近似端点）
    for (const iv of [...std, ...cand]) {
        for (const e of [iv.lo, iv.hi]) {
            if (!Number.isFinite(e))
                continue;
            if (tol > 0) {
                const a = inIntervals(e, std);
                const b = inIntervals(e, cand);
                if (a !== b) {
                    return {
                        verdict: 'not_equivalent',
                        method: 'interval',
                        detail: `端点 ${fmt(e)} 的开闭不同：standard=${a ? '含' : '不含'}，candidate=${b ? '含' : '不含'}`,
                        counterexample: `x=${fmt(e)}: standard ${a ? '包含' : '不包含'}，candidate ${b ? '包含' : '不包含'}`,
                    };
                }
            }
        }
    }
    return { verdict: 'equivalent', method: 'interval', detail: `区间集合一致（${pts.length} 个检验点）` };
}
// ---------------------------------------------------------------- 入口
function tryIntervals(raw) {
    // 集合字面量 {…} 不是区间
    if (/^\s*(?:\\\{|\{)/.test(raw))
        return null;
    const direct = parseIntervals(raw);
    if (direct)
        return direct;
    return inequalitiesToIntervals(raw);
}
function hasTopLevelSeparator(s) {
    const plain = normalizeLatex(s);
    return splitTopLevel(plain, [',', ';', '、', '或', 'or']).length > 1;
}
function isSetLike(s) {
    const plain = normalizeLatex(s).trim();
    if (plain.includes('±'))
        return true;
    if (/^(?:无解|空集|∅|none|no solution)$/i.test(plain))
        return true;
    if (/^\s*(?:\\\{|\{)/.test(s) && /(?:\\\}|\})\s*$/.test(s))
        return true;
    if (/^\s*\{[^}]*,[^}]*\}\s*$/.test(plain))
        return true;
    if (hasTopLevelSeparator(s))
        return true;
    // x=1 且 x=2 之类多解写法
    if (/[A-Za-z][A-Za-z0-9_]*\s*=\s*[^,;]+[,;、或]/.test(s))
        return true;
    return false;
}
function countEquals(s) {
    return (normalizeLatex(s).match(/(?<![<>!=])=(?!=)/g) ?? []).length;
}
const LATEX_META_RE = /[\\^_]/;
function hasLatexMeta(s) {
    return LATEX_META_RE.test(s);
}
function hasEmbeddedDollar(s) {
    return s.includes('$');
}
/** Layer 1：剥离常见 OCR LaTeX 包装/修饰命令（仅在无嵌入 `$` 或完整外层 `$...$` 时触发） */
function cleanLatexLayer1(raw) {
    let s = raw.trim();
    // 去掉完整外层 \boxed{...}
    const boxed = /^\\boxed\{([\s\S]*)\}$/.exec(s);
    if (boxed)
        s = boxed[1];
    // 去掉成对 \left / \right 与常见格式噪声
    s = s
        .replace(/\\(?:left|right)\b/g, '')
        .replace(/\\(?:displaystyle|textstyle|scriptstyle)\b/g, '')
        .replace(/\\(?:,|;|:|!|quad|qquad)/g, ' ')
        .replace(/\\(?:text|mathrm|mathbf|mathit|operatorname)\s*\{([^{}]*)\}/g, '$1')
        .replace(/[−–—]/g, '-')
        .replace(/[×·⋅]/g, '*')
        .replace(/[÷]/g, '/')
        .replace(/[。，；;.,\s]+$/g, '')
        .trim();
    return s;
}
/** Layer 2：纯 ASCII 代数表达式兜底规范化（无 LaTeX 元字符时触发） */
function cleanAsciiLayer2(raw) {
    return raw
        .trim()
        .replace(/\*\*/g, '^')
        .replace(/[−–—]/g, '-')
        .replace(/[×·⋅]/g, '*')
        .replace(/[÷]/g, '/')
        .replace(/（/g, '(')
        .replace(/）/g, ')')
        .replace(/，/g, ',')
        .replace(/；/g, ';')
        .replace(/^[a-zA-Z]\s*[:：]\s*/, '') // 去除如 "ans: x+1" 前缀
        .replace(/[。，；;.,\s]+$/g, '')
        .trim();
}
/** 解析矩阵：支持 [[1,2],[3,4]] 或 \begin{pmatrix} 1 & 2 \\ 3 & 4 \end{pmatrix} */
function parseMatrix(raw) {
    const s = raw.trim();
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
            const cols = r.split('&').map(c => Number(c.trim()));
            if (cols.length === 0 || cols.some(v => !Number.isFinite(v)))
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
                const nums = row.map(v => Number(v));
                if (nums.some(v => !Number.isFinite(v)))
                    return null;
                mat.push(nums);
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
/** 精确有理数域矩阵秩（委托 src/linalg.ts，消除浮点容差误判） */
export function matrixRank(mat) {
    const ratMat = parseRationalMatrix(JSON.stringify(mat));
    if (!ratMat)
        throw new Error('无法将矩阵转换为精确有理数矩阵');
    return matrixRankRational(ratMat);
}
function compareMatrices(stdRaw, candRaw) {
    // 支持 "rank=1" 形式直接比对左侧矩阵在有理数域 Q 上的精确秩
    const rankRe = /^(?:rank|r)(?:\s*\(\s*[A-Za-z]\s*\))?\s*=\s*(\d+)$/i;
    const stdMat = parseRationalMatrix(stdRaw);
    const candMat = parseRationalMatrix(candRaw);
    if (stdMat && candMat) {
        if (stdMat.length !== candMat.length || stdMat[0].length !== candMat[0].length) {
            return {
                verdict: 'not_equivalent',
                method: 'matrix',
                detail: `矩阵维度不同：${stdMat.length}x${stdMat[0].length} vs ${candMat.length}x${candMat[0].length}`,
            };
        }
        const eq = matricesEqualRational(stdMat, candMat);
        if (!eq.equal) {
            const pos = eq.diffAt ? `(${eq.diffAt[0]},${eq.diffAt[1]})` : '';
            return {
                verdict: 'not_equivalent',
                method: 'matrix',
                detail: `精确有理数矩阵不相等${pos ? `，元素 ${pos} 不同` : ''}`,
                counterexample: pos ? `${pos} 不同` : 'matrix mismatch',
            };
        }
        return {
            verdict: 'equivalent',
            method: 'matrix',
            detail: `Q 上精确矩阵相等（${stdMat.length}x${stdMat[0].length}，rank_Q=${matrixRankRational(stdMat)}）`,
        };
    }
    if (stdMat && rankRe.test(candRaw.trim())) {
        const expected = matrixRankRational(stdMat);
        const got = Number(rankRe.exec(candRaw.trim())[1]);
        return expected === got
            ? { verdict: 'equivalent', method: 'matrix-rank', detail: `Q 上精确矩阵秩一致：rank_Q=${expected}` }
            : { verdict: 'not_equivalent', method: 'matrix-rank', detail: `Q 上精确矩阵秩不同：应为 ${expected}，学生为 ${got}` };
    }
    return { verdict: 'parse_error', method: 'matrix', detail: '无法解析精确有理数矩阵（支持 [[1,2],[3,4]] 或 \\begin{pmatrix}...\\end{pmatrix}）' };
}
/** 导数验证：standard 为原函数 f(x)，candidate 为学生求出的导数 f'(x) */
function verifyDerivative(stdRaw, candRaw, variables, tol) {
    const v = variables[0] ?? 'x';
    const stdPrep = prepare(stdRaw, variables);
    if ('error' in stdPrep)
        return { verdict: 'parse_error', method: 'derivative', detail: `standard: ${stdPrep.error}` };
    try {
        const derived = mathDerivative(parse(stdPrep.expr), v).toString();
        const r = checkEquivalencePrimary(derived, candRaw, { mode: 'expr', variables, tolerance: tol });
        return { ...r, method: `derivative:${r.method}`, detail: `f'(${v})=${derived} · ${r.detail}` };
    }
    catch (e) {
        return { verdict: 'parse_error', method: 'derivative', detail: `符号求导失败：${e?.message ?? e}` };
    }
}
/** 积分验证（反向求导核验）：standard 为被积函数 f(x)，candidate 为原函数 F(x)（忽略常数 C） */
function verifyIntegral(stdRaw, candRaw, variables, tol) {
    const v = variables[0] ?? 'x';
    const candNoC = candRaw.replace(/\+\s*[Cc](?![A-Za-z0-9_])/g, '').trim();
    const candPrep = prepare(candNoC, variables);
    if ('error' in candPrep)
        return { verdict: 'parse_error', method: 'integral', detail: `candidate: ${candPrep.error}` };
    try {
        const back = mathDerivative(parse(candPrep.expr), v).toString();
        const r = checkEquivalencePrimary(stdRaw, back, { mode: 'expr', variables, tolerance: tol });
        return { ...r, method: `integral:${r.method}`, detail: `d/d${v}(F)=${back} · ${r.detail}` };
    }
    catch (e) {
        return { verdict: 'parse_error', method: 'integral', detail: `反向求导失败：${e?.message ?? e}` };
    }
}
function checkEquivalencePrimary(stdRaw, candRaw, opts = {}) {
    if (!stdRaw.trim() || !candRaw.trim()) {
        return { verdict: 'parse_error', method: 'none', detail: 'standard 或 candidate 为空' };
    }
    const tol = opts.tolerance && opts.tolerance > 0 ? opts.tolerance : 1e-9;
    const variables = (opts.variables ?? []).filter(v => v.length > 0);
    const mode = opts.mode ?? 'auto';
    // 0) 带类型的符号后端：矩阵 / 导数 / 积分（反向微分核验）
    if (mode === 'matrix' || (mode === 'auto' && parseRationalMatrix(stdRaw) && (parseRationalMatrix(candRaw) || /^(?:rank|r)/i.test(candRaw.trim())))) {
        return compareMatrices(stdRaw, candRaw);
    }
    if (mode === 'derivative') {
        return verifyDerivative(stdRaw, candRaw, variables, tol);
    }
    if (mode === 'integral') {
        return verifyIntegral(stdRaw, candRaw, variables, tol);
    }
    // 1) 区间
    if (mode === 'interval' || mode === 'auto') {
        const stdIv = tryIntervals(stdRaw);
        const candIv = tryIntervals(candRaw);
        if (mode === 'interval' || (stdIv && candIv)) {
            if (!stdIv)
                return { verdict: 'parse_error', method: 'interval', detail: 'standard 不是合法区间/不等式' };
            if (!candIv)
                return { verdict: 'parse_error', method: 'interval', detail: 'candidate 不是合法区间/不等式' };
            return compareIntervals(stdIv, candIv, tol);
        }
    }
    // 2) 解集
    const setLike = mode === 'set' || (mode === 'auto' && (isSetLike(stdRaw) || isSetLike(candRaw)) && !(countEquals(stdRaw) > 0 && countEquals(candRaw) > 0 && !stdRaw.includes('±') && !candRaw.includes('±') && !hasTopLevelSeparator(stdRaw) && !hasTopLevelSeparator(candRaw)));
    if (setLike) {
        // 一侧是带 ± 的解集、另一侧是普通方程（如 x^2=1）：无法自动比较
        const stdIsSet = isSetLike(stdRaw);
        const candIsSet = isSetLike(candRaw);
        if (mode === 'auto' && stdIsSet !== candIsSet && (countEquals(stdRaw) > 0 || countEquals(candRaw) > 0)) {
            const eqSide = countEquals(stdRaw) > 0 ? stdRaw : candRaw;
            if (countEquals(eqSide) === 1 && !eqSide.includes('±') && !hasTopLevelSeparator(eqSide)) {
                return {
                    verdict: 'undecided',
                    method: 'set',
                    detail: '一侧是方程、一侧是解集；请把两侧都写成解集（如 x=1, x=-1）或都写成方程后再比较',
                };
            }
        }
        return compareSets(parseSolutionSet(stdRaw), parseSolutionSet(candRaw), tol);
    }
    // 3) 方程
    const stdEq = splitEquation(stdRaw);
    const candEq = splitEquation(candRaw);
    if (mode === 'equation' || (mode === 'auto' && stdEq && candEq)) {
        if (!stdEq || !candEq)
            return { verdict: 'parse_error', method: 'equation', detail: '方程缺少等号' };
        const sl = prepare(stdEq[0], variables);
        const sr = prepare(stdEq[1], variables);
        const cl = prepare(candEq[0], variables);
        const cr = prepare(candEq[1], variables);
        for (const [label, p] of [['standard 左', sl], ['standard 右', sr], ['candidate 左', cl], ['candidate 右', cr]]) {
            if ('error' in p)
                return { verdict: 'parse_error', method: 'equation', detail: `${label}: ${p.error}` };
        }
        return compareEquations(sl, sr, cl, cr, variables, tol);
    }
    // 4) 表达式 / 数值
    const std = prepare(stdRaw, variables);
    const cand = prepare(candRaw, variables);
    if ('error' in std)
        return { verdict: 'parse_error', method: 'expr', detail: `standard: ${std.error}` };
    if ('error' in cand)
        return { verdict: 'parse_error', method: 'expr', detail: `candidate: ${cand.error}` };
    if (std.expr === cand.expr)
        return { verdict: 'equivalent', method: 'exact', detail: '规范化后完全相同' };
    return compareExprs(std, cand, variables, tol);
}
/**
 * 对外入口（强制 standard 在前的不对称原则 + 双层解析回退，借鉴 optimeta/paideia verify_tool.py）：
 *   1) 主路径：checkEquivalencePrimary
 *   2) Layer 1（LaTeX 包装/修饰清理）：任一侧含 \ ^ _ 且无异常 $ 字符
 *   3) Layer 2（纯 ASCII 代数兜底）：两侧均不含 LaTeX 元字符
 * 垃圾输入（如 \invalid_command_$$）不会通过回退变成 equivalent。
 */
export function checkEquivalence(standardRaw, candidateRaw, opts = {}) {
    const stdRaw = String(standardRaw ?? '');
    const candRaw = String(candidateRaw ?? '');
    const primary = checkEquivalencePrimary(stdRaw, candRaw, opts);
    if (primary.verdict !== 'parse_error')
        return primary;
    // Layer 1: LaTeX-wrap / OCR noise cleanup
    if ((hasLatexMeta(stdRaw) || hasLatexMeta(candRaw)) && !hasEmbeddedDollar(stdRaw) && !hasEmbeddedDollar(candRaw)) {
        const s1 = cleanLatexLayer1(stdRaw);
        const c1 = cleanLatexLayer1(candRaw);
        if (s1 && c1 && (s1 !== stdRaw.trim() || c1 !== candRaw.trim())) {
            const r1 = checkEquivalencePrimary(s1, c1, opts);
            if (r1.verdict !== 'parse_error') {
                return { ...r1, method: `fallback-l1:${r1.method}` };
            }
        }
    }
    // Layer 2: Pure ASCII algebraic fallback (允许 ^，仅排除 \ 与 _)
    if (!/[\\_]/.test(stdRaw) && !/[\\_]/.test(candRaw) && !hasEmbeddedDollar(stdRaw) && !hasEmbeddedDollar(candRaw)) {
        const s2 = cleanAsciiLayer2(stdRaw);
        const c2 = cleanAsciiLayer2(candRaw);
        if (s2 && c2 && (s2 !== stdRaw.trim() || c2 !== candRaw.trim())) {
            const r2 = checkEquivalencePrimary(s2, c2, opts);
            if (r2.verdict !== 'parse_error') {
                return { ...r2, method: `fallback-l2:${r2.method}` };
            }
        }
    }
    return primary;
}
