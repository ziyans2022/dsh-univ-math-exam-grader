/**
 * 可选外部 SymPy 验证器适配层：
 *   - 零强制依赖：未安装时诚实返回 unavailable，不影响纯 Node.js 主流程；
 *   - 使用 Python ast.parse(mode="eval") 白名单 AST 解析器（移除裸 sp.sympify）；
 *   - 支持精确符号恒等、指定变量偏导、定积分（含区间端点）、极限与实数解集；
 *   - 所有外部调用均使用 execFile（禁止 shell 拼接），并设置严格超时。
 */
import { execFile } from 'node:child_process'
import { parse as safeParse, derivative as safeDerivative } from './safe-math.ts'
import { checkEquivalence, toEvidenceStatus, type EvidenceStatus } from './equiv.ts'

const math = { parse: safeParse, derivative: safeDerivative }

export type ExternalBackend = 'sympy'

export interface ExternalProbeResult {
  sympy: { available: boolean; python?: string; detail: string }
}

export interface ExternalVerifyResult {
  backend: ExternalBackend
  available: boolean
  evidence_status: EvidenceStatus | 'unavailable'
  detail: string
  certificate?: string
}

async function runExec(
  cmd: string,
  args: string[],
  timeoutMs: number,
  input?: string,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const wrapped = Object.assign(err, { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
        reject(wrapped)
      } else {
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      }
    })
    if (input !== undefined && child.stdin) {
      child.stdin.write(input, 'utf8')
      child.stdin.end()
    }
  })
}

async function findSymPyPython(): Promise<{ python: string; version: string } | null> {
  for (const py of ['python3', 'python']) {
    try {
      const { stdout } = await runExec(py, ['-c', 'import sympy; print(sympy.__version__)'], 4000)
      const ver = stdout.trim()
      if (ver) return { python: py, version: ver }
    } catch {
      // try next
    }
  }
  return null
}

export async function probeExternalVerifiers(): Promise<ExternalProbeResult> {
  const sympy = await findSymPyPython()
  return {
    sympy: sympy
      ? { available: true, python: sympy.python, detail: `sympy ${sympy.version} via ${sympy.python}` }
      : { available: false, detail: '未检测到安装 sympy 的 python3/python' },
  }
}

export type SymPyTask =
  | 'expr_identity'
  | 'partial_derivative'
  | 'definite_integral'
  | 'limit'
  | 'equation_roots'
  | 'indefinite_integral_property'
  | 'ode_substitution'

export interface SymPyRequest {
  task: SymPyTask
  standard: string
  candidate: string
  variable?: string
  variables?: string[]
  lower?: string
  upper?: string
  point?: string
  direction?: '+' | '-' | '+-'
  timeoutMs?: number
}

/**
 * 将常见 LaTeX / 手写数学表达式规范化为 SymPy 白名单 AST 可解析的表达式：
 *   \frac{1}{2} -> (1)/(2), \sqrt{2} -> sqrt(2), \pi -> pi, 2x -> 2*x 等。
 */
export function latexToSympyExpr(raw: string): string {
  let s = String(raw ?? '').trim()
  if (!s) return ''
  // 去掉包裹的 $ / \( \) / \boxed{} / \left \right / \text{}
  s = s.replace(/^\$\$|\$\$$/g, '').replace(/^\$|\$$/g, '').trim()
  s = s.replace(/^\\\(|\\\)$/g, '').trim()
  s = s.replace(/\\boxed\s*\{([^{}]*)\}/g, '$1')
  s = s.replace(/\\(?:left|right|big|Big|bigg|Bigg)\b/g, '')
  s = s.replace(/\\(?:mathrm|text|operatorname)\s*\{([^{}]*)\}/g, '$1')
  s = s.replace(/\\[,;:! ]/g, ' ')
  // 替换常见中文/全角符号
  s = s.replace(/[−–—]/g, '-').replace(/[×·⋅]/g, '*').replace(/÷/g, '/').replace(/π/g, 'pi').replace(/∞/g, 'oo')
  // \frac{a}{b} (支持简单嵌套，循环展开)
  for (let i = 0; i < 5; i++) {
    const next = s.replace(/\\(?:d|t)?frac\s*\{([^{}]+)\}\s*\{([^{}]+)\}/g, '(($1)/($2))')
    if (next === s) break
    s = next
  }
  // \sqrt[n]{x} 与 \sqrt{x}
  s = s.replace(/\\sqrt\s*\[([^\]]+)\]\s*\{([^{}]+)\}/g, '(($2)**(1/($1)))')
  for (let i = 0; i < 4; i++) {
    const next = s.replace(/\\sqrt\s*\{([^{}]+)\}/g, 'sqrt($1)')
    if (next === s) break
    s = next
  }
  // 常见函数与常数
  s = s.replace(/\\(sin|cos|tan|cot|asin|acos|atan|sinh|cosh|tanh|exp|log|ln)\b/g, '$1')
  s = s.replace(/\\pi\b/g, 'pi').replace(/\\infty\b/g, 'oo').replace(/\\cdot\b/g, '*').replace(/\\times\b/g, '*')
  // 花括号指数/分组：{...} -> (...)
  s = s.replace(/\^\s*\{([^{}]+)\}/g, '**($1)').replace(/\^/g, '**')
  s = s.replace(/\{/g, '(').replace(/\}/g, ')')
  // 绝对值 |x| -> Abs(x)（简单单层）
  s = s.replace(/\|([^|]+)\|/g, 'Abs($1)')
  // 隐式乘法：2x -> 2*x, 2(x+1) -> 2*(x+1), )( -> )*(, x(x+1) -> x*(x+1) (避免破坏函数调用)
  const fnNames = new Set(['sin', 'cos', 'tan', 'cot', 'asin', 'acos', 'atan', 'sinh', 'cosh', 'tanh', 'exp', 'log', 'ln', 'sqrt', 'Abs', 'abs'])
  s = s.replace(/(\d)([a-zA-Z(])/g, '$1*$2')
  s = s.replace(/\)(\d|[a-zA-Z(])/g, ')*$1')
  s = s.replace(/([a-zA-Z]+)\s*\(/g, (m, fn) => (fnNames.has(fn) ? `${fn}(` : `${fn}*(`))
  // 去掉末尾中文句号等噪声
  s = s.replace(/[。，,;；]+$/g, '').trim()
  return s
}

const SYMPY_SCRIPT = `
import ast, json, sys
import sympy as sp

req = json.loads(sys.stdin.read())
task = req.get("task", "expr_identity")
var_name = req.get("variable") or "x"
x = sp.Symbol(var_name, real=True)

ALLOWED_FUNCS = {
    "sin": sp.sin, "cos": sp.cos, "tan": sp.tan, "cot": sp.cot,
    "asin": sp.asin, "acos": sp.acos, "atan": sp.atan,
    "sinh": sp.sinh, "cosh": sp.cosh, "tanh": sp.tanh,
    "exp": sp.exp, "log": sp.log, "ln": sp.log, "sqrt": sp.sqrt, "Abs": sp.Abs, "abs": sp.Abs,
}
ALLOWED_NAMES = {
    var_name: x, "x": sp.Symbol("x", real=True), "y": sp.Symbol("y", real=True),
    "z": sp.Symbol("z", real=True), "t": sp.Symbol("t", real=True),
    "u": sp.Symbol("u", real=True), "v": sp.Symbol("v", real=True),
    "r": sp.Symbol("r", real=True), "n": sp.Symbol("n", real=True),
    "a": sp.Symbol("a", real=True), "b": sp.Symbol("b", real=True), "c": sp.Symbol("c", real=True),
    "C": sp.Symbol("C", real=True), "C1": sp.Symbol("C1", real=True), "C2": sp.Symbol("C2", real=True),
    "C_1": sp.Symbol("C1", real=True), "C_2": sp.Symbol("C2", real=True),
    "k": sp.Symbol("k", real=True),
    "pi": sp.pi, "e": sp.E, "E": sp.E, "oo": sp.oo, "inf": sp.oo,
}
for _vn in (req.get("variables") or []):
    _vn = str(_vn).strip()
    if _vn and _vn.isidentifier() and not _vn.startswith("_"):
        ALLOWED_NAMES[_vn] = sp.Symbol(_vn, real=True)

def eval_ast(node):
    if isinstance(node, ast.Expression):
        return eval_ast(node.body)
    if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)):
        return sp.Rational(str(node.value)) if isinstance(node.value, float) else sp.Integer(node.value)
    if isinstance(node, ast.Name):
        if node.id.startswith("_") or node.id not in ALLOWED_NAMES:
            raise ValueError(f"disallowed symbol: {node.id}")
        return ALLOWED_NAMES[node.id]
    if isinstance(node, ast.UnaryOp):
        v = eval_ast(node.operand)
        if isinstance(node.op, ast.UAdd): return v
        if isinstance(node.op, ast.USub): return -v
        raise ValueError("disallowed unary op")
    if isinstance(node, ast.BinOp):
        l = eval_ast(node.left)
        r = eval_ast(node.right)
        if isinstance(node.op, ast.Add): return l + r
        if isinstance(node.op, ast.Sub): return l - r
        if isinstance(node.op, ast.Mult): return l * r
        if isinstance(node.op, ast.Div): return l / r
        if isinstance(node.op, ast.Pow): return l ** r
        raise ValueError("disallowed binary op")
    if isinstance(node, ast.Call):
        if not isinstance(node.func, ast.Name) or node.func.id not in ALLOWED_FUNCS:
            raise ValueError("disallowed function call")
        if node.keywords:
            raise ValueError("keyword arguments disallowed")
        args = [eval_ast(a) for a in node.args]
        return ALLOWED_FUNCS[node.func.id](*args)
    raise ValueError(f"disallowed syntax: {type(node).__name__}")

def parse(s):
    expr_str = str(s).strip().replace("^", "**")
    tree = ast.parse(expr_str, mode="eval")
    return eval_ast(tree)

try:
    if task == "expr_identity":
        diff = sp.simplify(parse(req["standard"]) - parse(req["candidate"]))
        ok = (diff == 0)
        print(json.dumps({"ok": bool(ok), "status": "symbolically_proved" if ok else "symbolically_disproved", "cert": f"simplify(std-cand)={diff}"}))
    elif task == "partial_derivative":
        d = sp.diff(parse(req["standard"]), x)
        diff = sp.simplify(d - parse(req["candidate"]))
        ok = (diff == 0)
        print(json.dumps({"ok": bool(ok), "status": "symbolically_proved" if ok else "symbolically_disproved", "cert": f"d/d{var_name}={d}, diff={diff}"}))
    elif task == "definite_integral":
        a = parse(req.get("lower", "0"))
        b = parse(req.get("upper", "1"))
        val = sp.integrate(parse(req["standard"]), (x, a, b))
        diff = sp.simplify(val - parse(req["candidate"]))
        ok = (diff == 0)
        print(json.dumps({"ok": bool(ok), "status": "symbolically_proved" if ok else "symbolically_disproved", "cert": f"int({a},{b})={val}, diff={diff}"}))
    elif task == "limit":
        pt = parse(req.get("point", "0"))
        d = req.get("direction", "+-")
        val = sp.limit(parse(req["standard"]), x, pt, dir=d)
        diff = sp.simplify(val - parse(req["candidate"]))
        ok = (diff == 0)
        print(json.dumps({"ok": bool(ok), "status": "symbolically_proved" if ok else "symbolically_disproved", "cert": f"lim={val}, diff={diff}"}))
    elif task == "equation_roots":
        def eq_set(expr_str):
            if "=" in expr_str:
                l, r = expr_str.split("=", 1)
                return sp.solveset(sp.Eq(parse(l), parse(r)), x, domain=sp.S.Reals)
            return sp.solveset(parse(expr_str), x, domain=sp.S.Reals)
        s1 = eq_set(req["standard"])
        s2 = eq_set(req["candidate"])
        ok = (s1 == s2)
        print(json.dumps({"ok": bool(ok), "status": "symbolically_proved" if ok else "symbolically_disproved", "cert": f"std_roots={s1}, cand_roots={s2}"}))
    elif task == "indefinite_integral_property":
        # 性质验证：对学生原函数求导，验证 d/dx(candidate) - integrand == 0（无需与标答字面一致）
        cand_expr = parse(req["candidate"])
        deriv = sp.diff(cand_expr, x)
        diff = sp.simplify(sp.trigsimp(deriv - parse(req["standard"])))
        ok = (diff == 0)
        print(json.dumps({"ok": bool(ok), "status": "symbolically_proved" if ok else "symbolically_disproved", "cert": f"d/d{var_name}(cand)={deriv}, diff={diff}"}))
    elif task == "ode_substitution":
        # 性质验证：把学生解 y(x) 及其一/二阶导数代回微分方程 LHS - RHS == 0
        # 占位符不得以下划线开头（eval_ast 白名单禁止 _ 前缀）且不含数字（防隐式乘法拆分）
        cand_str = req["candidate"].strip()
        if "=" in cand_str:
            lhs_c, rhs_c = cand_str.split("=", 1)
            if lhs_c.strip() in ("y", "y(x)", "y(t)"):
                cand_str = rhs_c.strip()
        y_expr = parse(cand_str)
        dy_expr = sp.diff(y_expr, x)
        d2y_expr = sp.diff(dy_expr, x)
        ALLOWED_NAMES["ODEDDY"] = d2y_expr
        ALLOWED_NAMES["ODEDY"] = dy_expr
        ALLOWED_NAMES["ODEY"] = y_expr
        ode_raw = req["standard"].strip()
        ode_sub = ode_raw.replace("y''", "ODEDDY").replace("y'", "ODEDY")
        import re as _re
        ode_sub = _re.sub(r"\\by\\b", "ODEY", ode_sub)
        if "=" in ode_sub:
            ol, orhs = ode_sub.split("=", 1)
            residual = sp.simplify(sp.trigsimp(parse(ol) - parse(orhs)))
        else:
            residual = sp.simplify(sp.trigsimp(parse(ode_sub)))
        ok = (residual == 0)
        print(json.dumps({"ok": bool(ok), "status": "symbolically_proved" if ok else "symbolically_disproved", "cert": f"residual={residual}"}))
    else:
        print(json.dumps({"ok": False, "status": "parse_error", "cert": f"unknown task: {task}"}))
except Exception as e:
    print(json.dumps({"ok": False, "status": "parse_error", "cert": str(e)}))
`

export async function verifyWithSymPy(req: SymPyRequest): Promise<ExternalVerifyResult> {
  const py = await findSymPyPython()
  if (!py) {
    return {
      backend: 'sympy',
      available: false,
      evidence_status: 'unavailable',
      detail: 'SymPy 不可用（未安装 python3/sympy），请保留人工复核或使用内置验证器',
    }
  }
  try {
    const normalizedReq: SymPyRequest = {
      ...req,
      standard: req.task === 'ode_substitution' ? normalizeOdeForSymPy(req.standard) : latexToSympyExpr(req.standard),
      candidate: latexToSympyExpr(req.candidate),
    }
    const { stdout } = await runExec(py.python, ['-c', SYMPY_SCRIPT], req.timeoutMs ?? 5000, JSON.stringify(normalizedReq))
    const parsed = JSON.parse(stdout.trim()) as { ok: boolean; status: EvidenceStatus; cert: string }
    return {
      backend: 'sympy',
      available: true,
      evidence_status: parsed.status,
      detail: `sympy ${py.version} · ${parsed.cert}`,
      certificate: parsed.cert,
    }
  } catch (e: any) {
    const timedOut = e?.killed === true || /ETIMEDOUT|timeout/i.test(String(e?.message ?? ''))
    return {
      backend: 'sympy',
      available: true,
      evidence_status: timedOut ? 'undecided' : 'parse_error',
      detail: timedOut ? 'SymPy 验证超时' : `SymPy 执行失败：${e?.message ?? e}`,
    }
  }
}

function normalizeOdeForSymPy(raw: string): string {
  // 保留 y'' 与 y'，其余部分按 LaTeX 规范化（占位符不以下划线开头且不含数字）
  const protectedOde = String(raw ?? '')
    .replace(/\\frac\{d\^2\s*y\}\{d\s*x\^2\}/g, 'ODEDDY')
    .replace(/\\frac\{dy\}\{dx\}/g, 'ODEDY')
    .replace(/y''/g, 'ODEDDY')
    .replace(/y'/g, 'ODEDY')
  return latexToSympyExpr(protectedOde)
    .replace(/ODEDDY/g, "y''")
    .replace(/ODEDY/g, "y'")
}

export type PropertyVerifyTask = 'indefinite_integral_property' | 'ode_substitution'

export interface PropertyVerifyRequest {
  task: PropertyVerifyTask
  /** indefinite_integral_property: 被积函数 f(x)；ode_substitution: 微分方程如 "y'' + y = 0" */
  problem: string
  /** 学生作答（如原函数 "1/2*sin(x)^2 + C" 或微分方程解 "C1*cos(x) + C2*sin(x)"） */
  candidate: string
  variable?: string
  preferSymPy?: boolean
}

export interface PropertyVerifyResult {
  task: PropertyVerifyTask
  backend: 'sympy' | 'builtin-property'
  verified: boolean
  evidence_status: EvidenceStatus
  detail: string
  certificate?: string
}

function toMathJsExpr(raw: string): string {
  return latexToSympyExpr(raw)
    .replace(/\*\*/g, '^')
    .replace(/\bln\(/g, 'log(')
    .replace(/\bAbs\(/g, 'abs(')
    .replace(/\bC_1\b/g, 'C1')
    .replace(/\bC_2\b/g, 'C2')
}

/**
 * 性质验证替代答案比对（优先 SymPy，未安装时自动使用内置符号求导 + 代回验证）：
 *   - indefinite_integral_property：对学生原函数求导并与被积函数比较（允许任意常数 C 与不同等价写法）；
 *   - ode_substitution：对学生解求一/二阶导数并代回原微分方程，验证残差恒等于 0。
 */
export async function verifyMathProperty(req: PropertyVerifyRequest): Promise<PropertyVerifyResult> {
  const variable = req.variable?.trim() || 'x'
  if (req.preferSymPy !== false) {
    const sp = await verifyWithSymPy({
      task: req.task,
      standard: req.problem,
      candidate: req.candidate,
      variable,
    })
    if (sp.available && sp.evidence_status !== 'unavailable' && sp.evidence_status !== 'parse_error') {
      return {
        task: req.task,
        backend: 'sympy',
        verified: sp.evidence_status === 'symbolically_proved',
        evidence_status: sp.evidence_status,
        detail: sp.detail,
        certificate: sp.certificate,
      }
    }
  }

  // 内置纯 JS 性质验证回退
  if (req.task === 'indefinite_integral_property') {
    const eq = checkEquivalence(req.problem, req.candidate, { mode: 'integral', variables: [variable] })
    const ev = toEvidenceStatus(eq)
    return {
      task: req.task,
      backend: 'builtin-property',
      verified: eq.verdict === 'equivalent',
      evidence_status: ev,
      detail: `builtin d/d${variable}(candidate) vs integrand · ${eq.detail}`,
      certificate: eq.detail,
    }
  }

  // ode_substitution 内置回退：mathjs 符号求导 + 代回残差核验
  try {
    let candStr = String(req.candidate ?? '').trim()
    if (candStr.includes('=')) {
      const [l, r] = candStr.split('=', 2)
      if (/^y(?:\([a-zA-Z]\))?$/.test(l!.trim())) candStr = r!.trim()
    }
    const yStr = toMathJsExpr(candStr)
    const yNode = math.parse(yStr)
    const dyNode = math.derivative(yNode, variable)
    const d2yNode = math.derivative(dyNode, variable)

    const odeNorm = normalizeOdeForSymPy(req.problem)
    const odeMath = odeNorm
      .replace(/y''/g, `(${d2yNode.toString()})`)
      .replace(/y'/g, `(${dyNode.toString()})`)
      .replace(/\by\b/g, `(${yNode.toString()})`)
      .replace(/\*\*/g, '^')
      .replace(/\bln\(/g, 'log(')

    let residualExpr = odeMath
    if (odeMath.includes('=')) {
      const [ol, orhs] = odeMath.split('=', 2)
      residualExpr = `(${ol}) - (${orhs})`
    }

    const vars = [variable]
    for (const c of ['C', 'C1', 'C2', 'k']) {
      if (new RegExp(`\\b${c}\\b`).test(residualExpr)) vars.push(c)
    }
    const eq = checkEquivalence(residualExpr, '0', { mode: 'expr', variables: vars })
    const ev = toEvidenceStatus(eq)
    return {
      task: req.task,
      backend: 'builtin-property',
      verified: eq.verdict === 'equivalent',
      evidence_status: ev,
      detail: `builtin ODE substitution · ${eq.detail}`,
      certificate: `y'=${dyNode.toString()}, y''=${d2yNode.toString()}`,
    }
  } catch (e: any) {
    return {
      task: req.task,
      backend: 'builtin-property',
      verified: false,
      evidence_status: 'parse_error',
      detail: `ODE 性质验证解析失败：${e?.message ?? e}`,
    }
  }
}
