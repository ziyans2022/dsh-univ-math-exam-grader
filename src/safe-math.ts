/**
 * 受限 mathjs 实例：学生答案经模型转写后会被 parse / compile / evaluate，
 * 这里按 mathjs 官方安全建议，在表达式作用域内禁用 import、createUnit、
 * evaluate、parse、simplify、derivative 等可改写实例或二次求值的函数。
 * 程序内部使用的 parse / simplify / derivative 在禁用前取出引用，不受影响。
 */
import { create, all } from 'mathjs'

const math = create(all, {})

export const parse = math.parse
export const simplify = math.simplify
export const derivative = math.derivative

function disabled(name: string) {
  return () => {
    throw new Error(`函数 ${name} 在阅卷表达式中被禁用`)
  }
}

math.import(
  {
    import: disabled('import'),
    createUnit: disabled('createUnit'),
    reviver: disabled('reviver'),
    evaluate: disabled('evaluate'),
    parse: disabled('parse'),
    compile: disabled('compile'),
    simplify: disabled('simplify'),
    derivative: disabled('derivative'),
    resolve: disabled('resolve'),
    parser: disabled('parser'),
  },
  { override: true },
)

export { math }
