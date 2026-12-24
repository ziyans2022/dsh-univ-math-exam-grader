/**
 * 笔迹（墨迹）检测：读取 PNG / JPEG，统计区域内暗像素占比。
 * 用途：视觉看似空白时复核，避免把淡笔迹误判为 0 分；也避免为空白题多渲染一张放大图。
 */
import { readFile } from 'node:fs/promises'
import { extname } from 'node:path'
import { PNG } from 'pngjs'
import jpeg from 'jpeg-js'

export type InkVerdict = 'ink' | 'faint' | 'blank' | 'error'

export interface InkResult {
  verdict: InkVerdict
  dark_ratio: number
  pixels: string
  detail: string
}

export interface Rgba {
  width: number
  height: number
  data: Uint8Array | Buffer
}

function decodeImage(buf: Buffer, path: string): Rgba {
  // PNG 签名
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    const png = PNG.sync.read(buf)
    return { width: png.width, height: png.height, data: png.data }
  }
  // JPEG 签名
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) {
    const img = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true })
    return { width: img.width, height: img.height, data: img.data }
  }
  const ext = extname(path).toLowerCase()
  throw new Error(`不支持的图片格式（仅 PNG/JPEG）：${ext || '未知'}`)
}

/** 归一化区域 [x0,y0,x1,y1]（0~1）→ 像素边界，非法时返回 null。 */
function resolveRegion(region: number[] | undefined, width: number, height: number): [number, number, number, number] | null {
  let x0 = 0
  let y0 = 0
  let x1 = 1
  let y1 = 1
  if (region !== undefined) {
    if (!Array.isArray(region) || region.length !== 4 || region.some(v => typeof v !== 'number' || !Number.isFinite(v))) return null
    ;[x0, y0, x1, y1] = region as [number, number, number, number]
    if (x0 < 0 || y0 < 0 || x1 > 1 || y1 > 1 || x0 >= x1 || y0 >= y1) return null
  }
  const px0 = Math.max(0, Math.min(width - 1, Math.floor(x0 * width)))
  const py0 = Math.max(0, Math.min(height - 1, Math.floor(y0 * height)))
  const px1 = Math.max(px0 + 1, Math.min(width, Math.ceil(x1 * width)))
  const py1 = Math.max(py0 + 1, Math.min(height, Math.ceil(y1 * height)))
  return [px0, py0, px1, py1]
}

export async function checkInk(imagePath: string, region?: number[], threshold = 160): Promise<InkResult> {
  let buf: Buffer
  try {
    buf = await readFile(imagePath)
  } catch (e: any) {
    return { verdict: 'error', dark_ratio: 0, pixels: '', detail: `无法读取图片：${e?.message ?? e}` }
  }
  let img: Rgba
  try {
    img = decodeImage(buf, imagePath)
  } catch (e: any) {
    return { verdict: 'error', dark_ratio: 0, pixels: '', detail: e?.message ?? String(e) }
  }
  return analyzeInk(img, region, threshold)
}

/** 对已解码 RGBA 像素做暗像素统计（checkInk 与渲染前空白预筛共用）。 */
export function analyzeInk(img: Rgba, region?: number[], threshold = 160): InkResult {
  const rect = resolveRegion(region, img.width, img.height)
  if (!rect) {
    return { verdict: 'error', dark_ratio: 0, pixels: '', detail: 'region 非法：需为 [x0,y0,x1,y1] 且 0<=x0<x1<=1, 0<=y0<y1<=1' }
  }
  const [px0, py0, px1, py1] = rect
  const th = Number.isFinite(threshold) ? Math.max(0, Math.min(255, threshold)) : 160
  let dark = 0
  let total = 0
  for (let y = py0; y < py1; y++) {
    for (let x = px0; x < px1; x++) {
      const i = (y * img.width + x) * 4
      const r = img.data[i] ?? 255
      const g = img.data[i + 1] ?? 255
      const b = img.data[i + 2] ?? 255
      const a = img.data[i + 3] ?? 255
      total++
      if (a < 128) continue // 透明视为空白
      const lum = 0.299 * r + 0.587 * g + 0.114 * b
      if (lum < th) dark++
    }
  }
  const ratio = total > 0 ? dark / total : 0
  const pct = (ratio * 100).toFixed(3)
  // 阈值经验值：区域应尽量只框住作答区（避开印刷题干与表格线）
  let verdict: InkVerdict
  if (dark >= 12 && ratio >= 0.008) verdict = 'ink'
  else if (dark >= 6 && ratio >= 0.0015) verdict = 'faint'
  else verdict = 'blank'
  const detail =
    verdict === 'ink'
      ? `检测到明显笔迹（暗像素 ${dark}/${total}，${pct}%）`
      : verdict === 'faint'
        ? `检测到少量暗像素（${dark}/${total}，${pct}%），可能是淡笔迹或噪点，建议放大裁剪确认`
        : `几乎无暗像素（${dark}/${total}，${pct}%），可判空白（若区域内含印刷题干/表格线，请缩小区域重测）`
  return { verdict, dark_ratio: Number(ratio.toFixed(6)), pixels: `${dark}/${total}`, detail }
}
