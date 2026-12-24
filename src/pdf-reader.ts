/**
 * PDF Exam Reader & Mathematical Document Parser（v2.7）：
 *   - 区分四类文档角色：question_paper / answer_sheets / answer_key / rubric；
 *   - 检查页数、加密、SHA-256 与是否含文字层（自动推荐 text / vision / hybrid）；
 *   - 文字提取与页面渲染均使用纯 JS 的 pdfjs-dist（+ @napi-rs/canvas），不再依赖 Poppler（pdftotext/pdftoppm）；
 *   - 区域裁剪在 canvas 上完成，无需外部 Python/PIL；
 *   - parseQuestionPaperText() 将试卷文本转为结构化数学题目 JSON（含题号、满分、LaTeX 候选、小题与待复核状态）。
 */
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { PDFDocument } from 'pdf-lib'
import { createCanvas, type Canvas, type SKRSContext2D } from '@napi-rs/canvas'
import { computeFileHash } from './audit.ts'
import { analyzeInk } from './ink.ts'

export type DocumentRole = 'question_paper' | 'answer_sheets' | 'answer_key' | 'rubric'
export const DOCUMENT_ROLES: readonly DocumentRole[] = ['question_paper', 'answer_sheets', 'answer_key', 'rubric']

export type TextBackend = 'pdfjs'

export interface PdfInspection {
  path: string
  pages: number
  encrypted: boolean
  file_hash: string
  has_text_layer: boolean | null
  recommended_mode: 'text' | 'vision' | 'hybrid'
  extract_backend: TextBackend
  detail: string
}

export interface ExtractedPdfText {
  backend: TextBackend
  pages: Array<{ page: number; text: string }>
  detail: string
}

export interface RenderedImage {
  data: string
  mimeType: 'image/png' | 'image/jpeg'
  width: number
  height: number
  cropped: boolean
  /** 整页渲染且本地预筛判为空白时为 true（此时 data 为空串，不应再送给模型） */
  blank?: boolean
  dark_ratio?: number
  effective_dpi?: number
}

export type ImageFormat = 'png' | 'jpeg'

// ---------- pdfjs-dist 加载（Node 环境、无字体 FontFace、标准字体/CMap 从包内读取） ----------

type PdfJs = any
let pdfjsPromise: Promise<PdfJs> | null = null

function pdfjsAssetDir(sub: 'cmaps' | 'standard_fonts'): string {
  const req = createRequire(import.meta.url)
  return join(dirname(req.resolve('pdfjs-dist/package.json')), sub) + '/'
}

async function loadPdfJs(): Promise<PdfJs> {
  if (!pdfjsPromise) {
    pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs') as Promise<PdfJs>
  }
  return pdfjsPromise
}

/** pdfjs 渲染所需的 canvas 工厂，基于 @napi-rs/canvas。 */
const canvasFactory = {
  create(width: number, height: number) {
    if (width <= 0 || height <= 0) throw new Error('canvas 尺寸非法')
    const canvas = createCanvas(width, height)
    return { canvas, context: canvas.getContext('2d') }
  },
  reset(cc: { canvas: Canvas; context: SKRSContext2D }, width: number, height: number) {
    cc.canvas.width = width
    cc.canvas.height = height
  },
  destroy(cc: { canvas: Canvas | null; context: SKRSContext2D | null }) {
    if (cc.canvas) {
      cc.canvas.width = 0
      cc.canvas.height = 0
    }
    cc.canvas = null
    cc.context = null
  },
}

async function openDocument(pdfPath: string): Promise<{ doc: any; close: () => Promise<void> }> {
  const pdfjs = await loadPdfJs()
  const data = new Uint8Array(await readFile(pdfPath))
  const task = pdfjs.getDocument({
    data,
    disableFontFace: true,
    isEvalSupported: false,
    useSystemFonts: false,
    verbosity: 0,
    cMapUrl: pdfjsAssetDir('cmaps'),
    cMapPacked: true,
    standardFontDataUrl: pdfjsAssetDir('standard_fonts'),
    canvasFactory,
  })
  const doc = await task.promise
  return { doc, close: async () => { await doc.destroy() } }
}

function checkPage(page: number, numPages: number): void {
  if (!Number.isInteger(page) || page < 1 || page > numPages) {
    throw new Error(`页码非法：${page}（该 PDF 共 ${numPages} 页）`)
  }
}

/** 把 pdfjs 的 textContent 项拼成文本，遇到换行标记 hasEOL 时换行。 */
function textFromContent(content: { items: any[] }): string {
  let out = ''
  for (const item of content.items) {
    if (typeof item.str !== 'string') continue
    out += item.str
    if (item.hasEOL) out += '\n'
    else if (item.str.length > 0) out += ' '
  }
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

// ---------- 对外 API ----------

export async function inspectPdf(pdfPath: string): Promise<PdfInspection> {
  const bytes = await readFile(pdfPath)
  const lib = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false })
  const encrypted = Boolean((lib as any).isEncrypted)
  const file_hash = await computeFileHash(pdfPath)

  const { doc, close } = await openDocument(pdfPath)
  try {
    const pages = doc.numPages as number
    let textLen = 0
    for (let p = 1; p <= Math.min(2, pages); p++) {
      const page = await doc.getPage(p)
      const content = await page.getTextContent()
      textLen += textFromContent(content).replace(/\s+/g, '').length
    }
    const hasText = textLen >= 20
    const detail = hasText
      ? `检测到文字层（前 ${Math.min(2, pages)} 页约 ${textLen} 字符），推荐 hybrid（文本+公式视觉复核）`
      : '前页几乎无文字层，疑似扫描件，推荐 vision'
    return {
      path: pdfPath,
      pages,
      encrypted,
      file_hash,
      has_text_layer: hasText,
      recommended_mode: hasText ? 'hybrid' : 'vision',
      extract_backend: 'pdfjs',
      detail,
    }
  } finally {
    await close()
  }
}

export async function extractPdfText(pdfPath: string, page?: number): Promise<ExtractedPdfText> {
  const { doc, close } = await openDocument(pdfPath)
  try {
    const numPages = doc.numPages as number
    const range = page !== undefined ? [page] : Array.from({ length: numPages }, (_, i) => i + 1)
    for (const p of range) checkPage(p, numPages)
    const pages: Array<{ page: number; text: string }> = []
    for (const p of range) {
      const pg = await doc.getPage(p)
      const text = textFromContent(await pg.getTextContent())
      pages.push({ page: p, text })
    }
    return { backend: 'pdfjs', pages, detail: `pdfjs-dist 提取完成（${pages.length} 页）` }
  } finally {
    await close()
  }
}

export interface RenderOptions {
  /** JPEG 质量 1-100，默认 80 */
  quality?: number
  /** 整页渲染时长边像素上限（0 = 不限）；仅对未裁剪整页生效 */
  maxEdge?: number
  /** 整页渲染后本地统计暗像素，空白页直接返回 blank=true 且不编码图像 */
  skipBlank?: boolean
}

export async function renderPdfPagePng(
  pdfPath: string,
  page: number,
  dpi = 150,
  region?: [number, number, number, number],
  format: ImageFormat = 'png',
  opts: RenderOptions = {},
): Promise<RenderedImage> {
  if (!Number.isFinite(dpi) || dpi < 72 || dpi > 300) {
    throw new Error(`dpi 非法：${dpi}（允许范围 72–300）`)
  }
  if (region !== undefined) {
    if (region.length !== 4) throw new Error('region 必须为 [x0,y0,x1,y1]')
    const [x0, y0, x1, y1] = region
    if (x0 < 0 || y0 < 0 || x1 > 1 || y1 > 1 || x0 >= x1 || y0 >= y1) {
      throw new Error('region 非法：需为 [x0,y0,x1,y1] 且 0<=x0<x1<=1, 0<=y0<y1<=1')
    }
  }

  const { doc, close } = await openDocument(pdfPath)
  try {
    checkPage(page, doc.numPages as number)
    const pg = await doc.getPage(page)
    let scale = dpi / 72
    if (!region && opts.maxEdge && opts.maxEdge > 0) {
      const base = pg.getViewport({ scale: 1 })
      const longEdge = Math.max(base.width, base.height) * scale
      if (longEdge > opts.maxEdge) scale = opts.maxEdge / Math.max(base.width, base.height)
    }
    const effectiveDpi = Math.round(scale * 72)
    const viewport = pg.getViewport({ scale })
    const w = Math.ceil(viewport.width)
    const h = Math.ceil(viewport.height)
    const cc = canvasFactory.create(w, h)
    try {
      await pg.render({ canvasContext: cc.context, viewport, background: 'rgb(255,255,255)' }).promise
      if (!region) {
        if (opts.skipBlank) {
          const px = (cc.context as SKRSContext2D).getImageData(0, 0, w, h)
          // 保守亮度阈值 200 + analyzeInk 判 blank，避免把淡笔迹误判为空白
          const r = analyzeInk({ width: w, height: h, data: px.data as unknown as Uint8Array }, undefined, 200)
          if (r.verdict === 'blank') {
            return { data: '', mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png', width: w, height: h, cropped: false, blank: true, dark_ratio: r.dark_ratio, effective_dpi: effectiveDpi }
          }
        }
        const full = await encodeCanvas(cc.canvas, format, w, h, false, opts.quality)
        full.effective_dpi = effectiveDpi
        return full
      }
      const [x0, y0, x1, y1] = region
      const px0 = Math.max(0, Math.floor(x0 * w))
      const py0 = Math.max(0, Math.floor(y0 * h))
      const cw = Math.max(1, Math.min(w - px0, Math.ceil((x1 - x0) * w)))
      const ch = Math.max(1, Math.min(h - py0, Math.ceil((y1 - y0) * h)))
      const out = createCanvas(cw, ch)
      out.getContext('2d').drawImage(cc.canvas, px0, py0, cw, ch, 0, 0, cw, ch)
      return await encodeCanvas(out, format, cw, ch, true, opts.quality)
    } finally {
      canvasFactory.destroy(cc)
    }
  } finally {
    await close()
  }
}

async function encodeCanvas(c: Canvas, format: ImageFormat, width: number, height: number, cropped: boolean, quality = 80): Promise<RenderedImage> {
  if (format === 'jpeg') {
    const buf = await c.encode('jpeg', Math.max(1, Math.min(100, Math.round(quality))))
    return { data: Buffer.from(buf).toString('base64'), mimeType: 'image/jpeg', width, height, cropped }
  }
  const buf = await c.encode('png')
  return { data: Buffer.from(buf).toString('base64'), mimeType: 'image/png', width, height, cropped }
}

export interface ParsedQuestion {
  id: string
  page_start: number
  page_end: number
  max_score: number
  statement: string
  latex_candidates: string[]
  subquestions: string[]
  parse_status: 'parsed' | 'needs_review'
}

export interface ParsedQuestionPaper {
  exam_id: string
  document_type: 'question_paper'
  pages: number
  questions: ParsedQuestion[]
  warnings: string[]
}

/** 将提取的试卷页文本结构化为数学题目 JSON（供教师 Exam Preview 确认） */
export function parseQuestionPaperText(
  pages: Array<{ page: number; text: string }>,
  examId = 'exam',
): ParsedQuestionPaper {
  const questions: ParsedQuestion[] = []
  const warnings: string[] = []
  const headingRe = /^\s*(?:第\s*([0-9]+|[一二三四五六七八九十]+)\s*题|Q\s*([0-9]+)|([0-9]{1,2})\s*[.、．])(.*)$/i
  const scoreRe = /[（(\[]\s*(\d+(?:\.\d+)?)\s*(?:分|pts?|points?)\s*[）)\]]/i
  const latexRe = /(\$[^$]+\$|\\[A-Za-z]+(?:\{[^{}]*\})*)/g
  const subQRe = /(?:^|\s)[(（]([a-z0-9]{1,2})[)）]/gi

  let current: ParsedQuestion | null = null
  const flush = () => {
    if (!current) return
    current.statement = current.statement.trim()
    const lx = current.statement.match(latexRe) ?? []
    current.latex_candidates = [...new Set(lx.slice(0, 12))]
    const subs: string[] = []
    for (const m of current.statement.matchAll(subQRe)) subs.push(m[1]!)
    current.subquestions = [...new Set(subs)]
    current.parse_status = current.max_score > 0 && current.statement.length > 0 ? 'parsed' : 'needs_review'
    questions.push(current)
    current = null
  }

  for (const p of pages) {
    for (const rawLine of p.text.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line) continue
      const m = headingRe.exec(line)
      if (m) {
        flush()
        const idNum = m[1] || m[2] || m[3] || String(questions.length + 1)
        const sm = scoreRe.exec(line)
        current = {
          id: `Q${idNum}`,
          page_start: p.page,
          page_end: p.page,
          max_score: sm ? Number(sm[1]) : 0,
          statement: (m[4] ?? '').trim(),
          latex_candidates: [],
          subquestions: [],
          parse_status: 'needs_review',
        }
      } else if (current) {
        current.page_end = p.page
        current.statement += (current.statement ? '\n' : '') + line
        if (current.max_score === 0) {
          const sm = scoreRe.exec(line)
          if (sm) current.max_score = Number(sm[1])
        }
      }
    }
  }
  flush()

  if (questions.length === 0) warnings.push('未识别到标准题号标题，请使用视觉渲染模式人工核对')
  const noScore = questions.filter(q => q.max_score <= 0).map(q => q.id)
  if (noScore.length > 0) warnings.push(`以下题目未解析到满分：${noScore.join(', ')}`)

  return { exam_id: examId, document_type: 'question_paper', pages: pages.length, questions, warnings }
}
