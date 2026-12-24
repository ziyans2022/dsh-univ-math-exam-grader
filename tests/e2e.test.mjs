/**
 * 端到端测试：通过 MCP 内存传输（InMemoryTransport）连接真实 MCP Server，
 * 在临时考试文件夹上跑完 初始化 → 笔迹检查 → 数学验证 → 记录 → 生成报告与分数表。
 *
 * 运行：npm run build && node --test tests/*.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, rm, writeFile, readdir, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { PDFDocument } from 'pdf-lib'
import * as XLSX from 'xlsx'
import { PNG } from 'pngjs'
import jpeg from 'jpeg-js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

const here = fileURLToPath(new URL('.', import.meta.url))
const pkgRoot = resolve(here, '..')
const { createGraderServer } = await import(pathToFileURL(join(pkgRoot, 'dist', 'mcp', 'server.js')).href)

function makePng(drawInk) {
  const w = 400, h = 560
  const png = new PNG({ width: w, height: h })
  png.data.fill(255)
  if (drawInk) {
    for (let y = 200; y < 240; y++) {
      for (let x = 40; x < 200; x++) {
        const i = (y * w + x) * 4
        if ((x + y) % 7 < 3) {
          png.data[i] = 20
          png.data[i + 1] = 20
          png.data[i + 2] = 20
        }
      }
    }
  }
  return PNG.sync.write(png)
}

function makeJpeg(drawInk) {
  const w = 400, h = 560
  const data = Buffer.alloc(w * h * 4, 255)
  if (drawInk) {
    for (let y = 200; y < 240; y++) {
      for (let x = 40; x < 200; x++) {
        const i = (y * w + x) * 4
        if ((x + y) % 7 < 3) {
          data[i] = 10
          data[i + 1] = 10
          data[i + 2] = 10
        }
      }
    }
  }
  return jpeg.encode({ data, width: w, height: h }, 90).data
}

/** 把 MCP 工具返回统一解析为 { isError, text, value }。 */
function parseResult(res) {
  const text = (res.content ?? []).map(c => c.text ?? '').join('\n')
  let value
  try { value = JSON.parse(text) } catch { value = undefined }
  return { isError: !!res.isError, text, value }
}

test('univ-math-exam-grader end-to-end over MCP (in-memory transport)', async () => {
  const ROOT = join(tmpdir(), `exam-e2e-${process.pid}-${Date.now()}`)
  await mkdir(ROOT, { recursive: true })
  process.env.GRADER_ALLOWED_ROOTS = ROOT

  // ---- 生成答卷 PDF（3 页） ----
  const pdf = await PDFDocument.create()
  for (let i = 0; i < 3; i++) pdf.addPage([595, 842])
  await writeFile(join(ROOT, '答卷.pdf'), await pdf.save())

  // ---- 生成名单 xlsx ----
  const roster = [
    ['序号', '学号', '姓名', '班级'],
    [1, '2023001', '张三', '数学1班'],
    [2, '2023002', '李四', '数学1班'],
    [3, 2023003, '王五', '数学1班'],
    [4, '2023004', '赵六', '数学1班'],
  ]
  const ws = XLSX.utils.aoa_to_sheet(roster)
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, '名单')
  await writeFile(join(ROOT, '学生名单.xlsx'), XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }))

  // ---- 答案 md ----
  const answerMd = `# 高数期末参考答案

## 第1题（10分）
1/2

## 第2题（10分）
x=±1

## 第3题（10分）
证明略（要点：单调有界）

## 第4题（10分）
(-∞,0)∪(1,+∞)

## 第5题（10分）
y=2x+1
`
  await writeFile(join(ROOT, '标准答案.md'), answerMd)
  await writeFile(join(ROOT, 'page1.png'), makePng(true))
  await writeFile(join(ROOT, 'page2.png'), makePng(false))
  await writeFile(join(ROOT, 'page3.jpg'), makeJpeg(true))

  // ---- 连接真实 MCP Server（内存传输，不起子进程） ----
  const [clientT, serverT] = InMemoryTransport.createLinkedPair()
  const server = createGraderServer()
  await server.connect(serverT)
  const client = new Client({ name: 'e2e-test', version: '0.0.0' })
  await client.connect(clientT)

  const call = async (name, args) => parseResult(await client.callTool({ name, arguments: args }))

  try {
    // 1) 初始化考试目录
    let r = await call('exam_initialize', { folder_path: ROOT, course_hint: '高数' })
    assert.equal(r.isError, false, r.text)
    await access(join(ROOT, '.grader'))

    // 2) 检查答卷 PDF
    r = await call('exam_inspect_pdf', { folder_path: ROOT, document_role: 'answer_sheets' })
    assert.equal(r.isError, false, r.text)
    assert.match(r.text, /3/)

    // 3) 笔迹检测（PNG / JPEG / 区域 / 缺文件）
    r = await call('exam_ink_check', { image_path: join(ROOT, 'page1.png') })
    assert.match(r.text, /ink/)
    r = await call('exam_ink_check', { image_path: join(ROOT, 'page2.png') })
    assert.match(r.text, /blank/)
    r = await call('exam_ink_check', { image_path: join(ROOT, 'page3.jpg') })
    assert.match(r.text, /ink/)
    r = await call('exam_ink_check', { image_path: join(ROOT, 'page1.png'), region: [0, 0, 1, 0.2] })
    assert.match(r.text, /blank/)
    r = await call('exam_ink_check', { image_path: join(ROOT, 'nope.png') })
    assert.match(r.text, /"verdict":"error"/)

    // 4) 批量数学验证（符号证明 / 反例 / 等价判定）
    r = await call('math_verify_batch', {
      checks: [
        { id: '1', standard: '(-∞,0)∪(1,+∞)', candidate: 'x<0 或 x>1' },
        { id: '2', standard: '1/2', candidate: '0.5' },
        { id: '3', standard: 'x^2-1', candidate: '(x-1)(x+1)' },
        { id: '4', standard: 'x^2-1', candidate: '(x+1)^2' },
        { id: '5', standard: 'y=2x+1', candidate: 'y-2x-1=0', variables: 'x,y' },
      ],
    })
    assert.equal(r.isError, false, r.text)
    assert.ok(/counterexample|not_equivalent/.test(r.text),
      'x^2-1 vs (x+1)^2 should be reported as counterexample / not equivalent')

    // 5) 记录学生 2023001（超满分的一题应被拒绝或告警）
    r = await call('grade_record', {
      folder_path: ROOT, student_id: '2023001', page: '1',
      grades: [
        { q: '1', score: 10, verdict: 'correct', answer: '1/2', note: '等价', method: 'equiv' },
        { q: '2', score: 10, verdict: 'correct', answer: 'x=±1', note: '等价', method: 'equiv' },
        { q: '3', score: 7, verdict: 'partial', answer: '略', note: '缺有界性', method: 'rubric' },
        { q: '4', score: 10, verdict: 'correct', answer: '(-∞,0)∪(1,+∞)', note: '等价', method: 'equiv' },
        { q: '5', score: 12, verdict: 'correct', answer: 'y=2x+1', method: 'equiv' },
      ],
    })
    assert.equal(r.isError, false, r.text)
    assert.ok(/超出满分|超过|exceed/i.test(r.text), 'over-max score should be flagged: ' + r.text.slice(0, 300))

    // 6) 查询学生状态
    r = await call('exam_get_student', { folder_path: ROOT, student_id: '2023001' })
    assert.equal(r.isError, false, r.text)

    // 7) 生成报告与分数表
    // 覆盖门禁：仅 1/4 名学生已批改，必须拒绝生成正式报告
    r = await call('grade_finalize', { folder_path: ROOT })
    assert.equal(r.isError, false, r.text)
    assert.equal(r.value.status, 'incomplete')
    assert.equal(r.value.reportPath, '')
    // 明确 force 后才生成报告与分数表
    r = await call('grade_finalize', { folder_path: ROOT, force: true })
    assert.equal(r.isError, false, r.text)
    assert.notEqual(r.value.reportPath, '')
    const files = await readdir(ROOT, { recursive: true })
    assert.ok(files.some(f => String(f).includes('grade-records.json')), 'grade-records.json should be generated')
  } finally {
    await client.close()
    await server.close()
    await rm(ROOT, { recursive: true, force: true })
  }
})
