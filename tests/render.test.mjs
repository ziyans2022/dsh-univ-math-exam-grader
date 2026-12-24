import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { renderPdfPagePng } from '../dist/pdf-reader.js'

test('v2.12: 整页渲染 JPEG + 长边上限 + 空白页本地预筛不返回图像', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'render-'))
  const doc = await PDFDocument.create()
  doc.addPage([595, 842]) // 空白
  const p2 = doc.addPage([595, 842])
  const font = await doc.embedFont(StandardFonts.Helvetica)
  p2.drawText('x^2 + y^2 = 1  hello world answer here', { x: 50, y: 700, size: 28, font })
  const pdf = join(dir, 'a.pdf')
  await writeFile(pdf, await doc.save())
  const blank = await renderPdfPagePng(pdf, 1, 150, undefined, 'jpeg', { maxEdge: 1568, skipBlank: true })
  assert.equal(blank.blank, true)
  assert.equal(blank.data, '')
  const inked = await renderPdfPagePng(pdf, 2, 150, undefined, 'jpeg', { maxEdge: 1568, skipBlank: true, quality: 80 })
  assert.ok(!inked.blank && inked.data.length > 100)
  assert.equal(inked.mimeType, 'image/jpeg')
  assert.ok(Math.max(inked.width, inked.height) <= 1569)
  const legacy = await renderPdfPagePng(pdf, 1, 150)
  assert.equal(legacy.mimeType, 'image/png') // 旧调用方式不变，且默认不预筛
  assert.ok(legacy.data.length > 0)
  const jpgHi = await renderPdfPagePng(pdf, 2, 150, undefined, 'jpeg', { quality: 95 })
  assert.ok(jpgHi.data.length > inked.data.length * 0.5)
})
