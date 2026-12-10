/**
 * 全局导演助手本地小说 / 剧本文档解析与智能切集服务（纯 Node 标准库零外置原生依赖）
 *
 * 支持：
 * - .txt / .md / .csv / .srt / .vtt / .json（自动识别 UTF-8 / UTF-16 / GB18030/GBK 中文编码防乱码）
 * - .docx（纯 Node ZIP 中央目录 + word/document.xml 解析，跨平台无需外置依赖）
 * - .doc / .rtf / .odt（macOS 自动走系统 textutil 高保真提取，其他平台走 RTF 文本回退）
 * - .html / .htm（语义块级换行提取）
 * - .pdf（纯 Node FlateDecode + ToUnicode CMap / UTF-16BE / 文本流提取）
 * - 章节目录识别 + 面向竖屏短剧的 N 集原著智能切分（sliceNovelForEpisodes）
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { execFileSync } from 'node:child_process'
import { DATA_ROOT } from '../utils/paths.js'

const MAX_DOCUMENT_BYTES = 30 * 1024 * 1024 // 30 MB

export interface DocumentChapterInfo {
  index: number
  title: string
  startChar: number
  endChar: number
  charCount: number
}

export interface StoredDocumentMeta {
  docId: string
  fileName: string
  ext: string
  sourcePath?: string
  sizeBytes: number
  charCount: number
  chapterCount: number
  titleGuess: string
  preview: string
  chapters: DocumentChapterInfo[]
  createdAt: string
}

export interface NovelEpisodeSlice {
  episodeNumber: number
  title: string
  sourceExcerpt: string
  charCount: number
}

function docsStorageDir(): string {
  const dir = path.join(DATA_ROOT, 'assistant-docs')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function decodeTextBufferSmart(buf: Buffer): { text: string; encoding: string } {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: new TextDecoder('utf-8').decode(buf.subarray(3)), encoding: 'utf-8' }
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(buf.subarray(2)), encoding: 'utf-16le' }
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return { text: new TextDecoder('utf-16be').decode(buf.subarray(2)), encoding: 'utf-16be' }
  }
  try {
    const strictUtf8 = new TextDecoder('utf-8', { fatal: true }).decode(buf)
    return { text: strictUtf8, encoding: 'utf-8' }
  } catch {
    return { text: new TextDecoder('gb18030', { fatal: false }).decode(buf), encoding: 'gb18030' }
  }
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

/** 纯 Node 读取 ZIP 归档中指定条目（支持 method 0 Store 与 method 8 Deflate） */
function readZipEntry(buf: Buffer, targetName: string): Buffer | null {
  const minEocd = 22
  if (buf.length < minEocd) return null
  const searchStart = Math.max(0, buf.length - 65557)
  let eocdOffset = -1
  for (let i = buf.length - minEocd; i >= searchStart; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset === -1) return null

  const totalEntries = buf.readUInt16LE(eocdOffset + 10)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)
  let pos = cdOffset

  for (let idx = 0; idx < totalEntries && pos + 46 <= buf.length; idx++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break
    const method = buf.readUInt16LE(pos + 10)
    const compressedSize = buf.readUInt32LE(pos + 20)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const localHeaderOffset = buf.readUInt32LE(pos + 42)
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf-8')
    pos += 46 + nameLen + extraLen + commentLen

    if (name !== targetName) continue
    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      return null
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataEnd > buf.length) return null
    const rawSlice = buf.subarray(dataStart, dataEnd)
    if (method === 0) return rawSlice
    if (method === 8) return zlib.inflateRawSync(rawSlice)
    throw new Error(`暂不支持的 DOCX 压缩方式 (method=${method})`)
  }
  return null
}

function extractDocxText(buf: Buffer): string {
  const xmlBuf = readZipEntry(buf, 'word/document.xml')
  if (!xmlBuf) {
    throw new Error('无效的 .docx 文档：未找到 word/document.xml 正文节点')
  }
  const xml = xmlBuf.toString('utf-8')
  const withBreaks = xml
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<w:(?:br|cr)\b[^>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<\/w:tr>/g, '\n')
    .replace(/<[^>]+>/g, '')
  return decodeXmlEntities(withBreaks)
}

function extractHtmlText(buf: Buffer): string {
  const raw = decodeTextBufferSmart(buf).text
  const stripped = raw
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<(?:br|hr)\b[^>]*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|h[1-6]|li|tr|section|article|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
  return decodeXmlEntities(stripped)
}

function extractViaMacTextutil(buf: Buffer, ext: string, localPathHint?: string): string | null {
  if (process.platform !== 'darwin' || !fs.existsSync('/usr/bin/textutil')) return null
  let tmpPath = ''
  try {
    const target = localPathHint && fs.existsSync(localPathHint)
      ? localPathHint
      : (tmpPath = path.join(os.tmpdir(), `huobao-doc-${crypto.randomUUID()}${ext}`), fs.writeFileSync(tmpPath, buf), tmpPath)
    const out = execFileSync('/usr/bin/textutil', ['-convert', 'txt', '-stdout', target], {
      maxBuffer: 32 * 1024 * 1024,
      encoding: 'utf-8',
    })
    return out
  } catch {
    return null
  } finally {
    if (tmpPath && fs.existsSync(tmpPath)) {
      try { fs.unlinkSync(tmpPath) } catch { /* ignore */ }
    }
  }
}

function extractRtfFallback(buf: Buffer): string {
  const raw = buf.toString('latin1')
  const outBytes: number[] = []
  let text = raw
    .replace(/\{\\\*[^}]*\}/g, '')
    .replace(/\\par\b\s?/g, '\n')
    .replace(/\\line\b\s?/g, '\n')
    .replace(/\\u(-?\d+)\??/g, (_m, n) => {
      let code = Number(n)
      if (code < 0) code += 65536
      return String.fromCharCode(code)
    })
  // 解码 \'hh 十六进制字节
  text = text.replace(/(?:\\'[0-9a-fA-F]{2})+/g, (seq) => {
    outBytes.length = 0
    for (const m of seq.matchAll(/\\'([0-9a-fA-F]{2})/g)) {
      outBytes.push(Number.parseInt(m[1], 16))
    }
    return decodeTextBufferSmart(Buffer.from(outBytes)).text
  })
  return text
    .replace(/\\[a-zA-Z]+-?\d*\s?/g, '')
    .replace(/[{}]/g, '')
}

function decodePdfHexToUnicode(hex: string, cmap: Map<string, string>): string {
  const clean = hex.replace(/\s+/g, '').toUpperCase()
  if (!clean) return ''
  if (clean.startsWith('FEFF') && clean.length >= 8) {
    const bytes = Buffer.from(clean.slice(4), 'hex')
    return new TextDecoder('utf-16be').decode(bytes)
  }
  if (cmap.size > 0) {
    let out = ''
    let matched = false
    for (let i = 0; i < clean.length;) {
      const k4 = clean.slice(i, i + 4)
      const k2 = clean.slice(i, i + 2)
      if (k4.length === 4 && cmap.has(k4)) {
        out += cmap.get(k4)!
        matched = true
        i += 4
      } else if (k2.length === 2 && cmap.has(k2)) {
        out += cmap.get(k2)!
        matched = true
        i += 2
      } else {
        i += 2
      }
    }
    if (matched) return out
  }
  const bytes = Buffer.from(clean.length % 2 === 0 ? clean : `${clean}0`, 'hex')
  return bytes.toString('latin1')
}

function decodePdfLiteralString(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch !== '\\') {
      out += ch
      continue
    }
    const next = raw[++i]
    if (next === 'n') out += '\n'
    else if (next === 'r') out += '\r'
    else if (next === 't') out += '\t'
    else if (next === 'b') out += '\b'
    else if (next === 'f') out += '\f'
    else if (next === '(' || next === ')' || next === '\\') out += next
    else if (next && /[0-7]/.test(next)) {
      let oct = next
      for (let k = 0; k < 2 && raw[i + 1] && /[0-7]/.test(raw[i + 1]); k++) {
        oct += raw[++i]
      }
      out += String.fromCharCode(Number.parseInt(oct, 8))
    } else if (next) {
      out += next
    }
  }
  return out
}

function extractPdfTextPure(buf: Buffer): string {
  const latin = buf.toString('latin1')
  const streams: string[] = []
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g
  let m: RegExpExecArray | null
  while ((m = streamRe.exec(latin)) !== null) {
    const rawBytes = Buffer.from(m[1], 'latin1')
    let textStream = ''
    try {
      textStream = zlib.inflateSync(rawBytes).toString('latin1')
    } catch {
      try {
        textStream = zlib.inflateRawSync(rawBytes).toString('latin1')
      } catch {
        textStream = m[1]
      }
    }
    streams.push(textStream)
  }

  // 第一轮：收集 ToUnicode CMap 映射（支持中文 CID 字体）
  const cmap = new Map<string, string>()
  for (const s of streams) {
    if (!s.includes('beginbfchar') && !s.includes('beginbfrange')) continue
    for (const block of s.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
      for (const pair of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
        const src = pair[1].toUpperCase()
        const dstBuf = Buffer.from(pair[2], 'hex')
        const uni = dstBuf.length >= 2 && dstBuf.length % 2 === 0
          ? new TextDecoder('utf-16be').decode(dstBuf)
          : dstBuf.toString('latin1')
        cmap.set(src, uni)
      }
    }
    for (const block of s.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
      for (const line of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
        const start = Number.parseInt(line[1], 16)
        const end = Number.parseInt(line[2], 16)
        let dst = Number.parseInt(line[3], 16)
        const width = line[1].length
        if (end - start > 2048) continue
        for (let code = start; code <= end; code++, dst++) {
          cmap.set(code.toString(16).toUpperCase().padStart(width, '0'), String.fromCodePoint(dst))
        }
      }
    }
  }

  // 第二轮：提取 BT ... ET 内的文本
  const chunks: string[] = []
  for (const s of streams) {
    if (!s.includes('BT') || !s.includes('ET')) continue
    for (const bt of s.matchAll(/BT([\s\S]*?)ET/g)) {
      const body = bt[1]
      let line = ''
      for (const tok of body.matchAll(/\((?:\\.|[^\\()])*\)|<([0-9a-fA-F\s]+)>|\bT[dD*]\b/g)) {
        const rawTok = tok[0]
        if (rawTok === 'T*' || rawTok === 'Td' || rawTok === 'TD') {
          if (line.trim()) line += '\n'
        } else if (rawTok.startsWith('(')) {
          line += decodePdfLiteralString(rawTok.slice(1, -1))
        } else if (tok[1]) {
          line += decodePdfHexToUnicode(tok[1], cmap)
        }
      }
      if (line.trim()) chunks.push(line.trim())
    }
  }
  const joined = chunks.join('\n')
  if (joined.replace(/\s+/g, '').length < 10) {
    throw new Error('该 PDF 未提取到可复制文本（可能是纯图片扫描版 PDF），建议另存为 .docx 或 .txt 后再导入')
  }
  return joined
}

export function extractTextFromBuffer(buf: Buffer, fileName: string, localPathHint?: string): string {
  if (!buf || !buf.length) throw new Error('文档文件为空')
  if (buf.length > MAX_DOCUMENT_BYTES) {
    throw new Error('文档体积超过 30MB 上限，请拆分后导入')
  }
  const ext = path.extname(fileName || '').toLowerCase()
  let raw = ''

  if (ext === '.docx') {
    raw = extractDocxText(buf)
  } else if (ext === '.doc' || ext === '.rtf' || ext === '.odt') {
    const macText = extractViaMacTextutil(buf, ext, localPathHint)
    if (macText !== null) {
      raw = macText
    } else if (ext === '.rtf') {
      raw = extractRtfFallback(buf)
    } else {
      throw new Error(`当前系统暂不支持直接解析旧版 ${ext} 二进制格式，请在 Word/WPS 中另存为 .docx 或 .txt 后导入`)
    }
  } else if (ext === '.html' || ext === '.htm') {
    raw = extractHtmlText(buf)
  } else if (ext === '.pdf') {
    raw = extractPdfTextPure(buf)
  } else {
    raw = decodeTextBufferSmart(buf).text
  }

  const normalized = raw
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  if (!normalized) {
    throw new Error('文档内容为空，未提取到有效文字')
  }
  return normalized
}

function guessDocumentTitle(text: string, fileName: string): string {
  const nameMatch = fileName.match(/《([^》]{1,40})》/)
  if (nameMatch?.[1]) return nameMatch[1].trim()

  const head = text.slice(0, 300)
  const bookMatch = head.match(/《([^》]{1,40})》/)
  if (bookMatch?.[1]) return bookMatch[1].trim()

  const stem = path.basename(fileName || '未命名小说', path.extname(fileName || ''))
    .replace(/[-_（(]?(?:完结版|全本|精校版|校对版|完整版|无删减|v\d+)[）)]?$/i, '')
    .trim()
  return stem || '小说改编短剧'
}

function snapBoundary(text: string, approxPos: number, minPos: number, maxPos: number): number {
  const safeMin = Math.max(0, Math.min(minPos, text.length))
  const safeMax = Math.max(safeMin, Math.min(maxPos, text.length))
  const target = Math.max(safeMin, Math.min(safeMax, approxPos))
  const radius = Math.min(260, Math.max(20, Math.floor((safeMax - safeMin) / 2)))
  const windowStart = Math.max(safeMin, target - radius)
  const windowEnd = Math.min(safeMax, target + radius)
  const slice = text.slice(windowStart, windowEnd)

  const paraIdx = slice.lastIndexOf('\n\n')
  if (paraIdx > 0) return windowStart + paraIdx + 2

  const nlIdx = slice.lastIndexOf('\n')
  if (nlIdx > 0) return windowStart + nlIdx + 1

  const punctMatches = [...slice.matchAll(/[。！？!?…]+/g)]
  if (punctMatches.length > 0) {
    const last = punctMatches[punctMatches.length - 1]
    if (last.index !== undefined) return windowStart + last.index + last[0].length
  }
  return target
}

export function analyzeDocumentStructure(text: string, fileName: string): {
  titleGuess: string
  chapters: DocumentChapterInfo[]
} {
  const titleGuess = guessDocumentTitle(text, fileName)
  const headingRe = /^[ \t]*(第[零一二三四五六七八九十百千万两0-9]{1,8}[章节回集卷幕篇部][^\n]{0,42}|Chapter\s+\d+[^\n]{0,42}|Episode\s+\d+[^\n]{0,42}|#{1,3}\s+[^\n]{1,50}|【第[^】]{1,20}】[^\n]{0,24})[ \t]*$/gmi
  const matches: Array<{ title: string; index: number }> = []
  let m: RegExpExecArray | null
  while ((m = headingRe.exec(text)) !== null) {
    const title = m[1].replace(/^#+\s*/, '').trim()
    matches.push({ title, index: m.index })
  }

  const chapters: DocumentChapterInfo[] = []
  if (matches.length >= 2) {
    for (let i = 0; i < matches.length; i++) {
      const startChar = matches[i].index
      const endChar = i + 1 < matches.length ? matches[i + 1].index : text.length
      if (endChar - startChar < 20) continue
      chapters.push({
        index: chapters.length + 1,
        title: matches[i].title,
        startChar,
        endChar,
        charCount: endChar - startChar,
      })
    }
  }

  if (chapters.length < 2) {
    chapters.length = 0
    const chunkSize = 2200
    let pos = 0
    while (pos < text.length) {
      const next = pos + chunkSize >= text.length
        ? text.length
        : snapBoundary(text, pos + chunkSize, pos + 800, Math.min(text.length, pos + chunkSize + 400))
      chapters.push({
        index: chapters.length + 1,
        title: `第 ${chapters.length + 1} 段`,
        startChar: pos,
        endChar: next,
        charCount: next - pos,
      })
      pos = next
    }
  }

  return { titleGuess, chapters }
}

export function ingestDocumentFromBuffer(buf: Buffer, fileName: string, sourcePath?: string): StoredDocumentMeta {
  const text = extractTextFromBuffer(buf, fileName, sourcePath)
  const { titleGuess, chapters } = analyzeDocumentStructure(text, fileName)
  const docId = `doc_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`
  const ext = path.extname(fileName || '.txt').toLowerCase() || '.txt'

  const meta: StoredDocumentMeta = {
    docId,
    fileName: path.basename(fileName || `${docId}${ext}`),
    ext,
    ...(sourcePath ? { sourcePath } : {}),
    sizeBytes: buf.length,
    charCount: text.length,
    chapterCount: chapters.length,
    titleGuess,
    preview: text.slice(0, 420),
    chapters,
    createdAt: new Date().toISOString(),
  }

  const dir = docsStorageDir()
  fs.writeFileSync(path.join(dir, `${docId}.txt`), text, 'utf-8')
  fs.writeFileSync(path.join(dir, `${docId}.json`), JSON.stringify(meta, null, 2), 'utf-8')
  return meta
}

export function ingestDocumentFromLocalPath(rawFilePath: string): StoredDocumentMeta {
  const trimmed = String(rawFilePath || '').trim().replace(/^['"]|['"]$/g, '')
  if (!trimmed) throw new Error('请提供有效的文件路径')
  const expanded = trimmed.startsWith('~/') || trimmed.startsWith('~\\') || trimmed === '~'
    ? path.join(os.homedir(), trimmed.slice(2))
    : trimmed
  const resolved = path.resolve(expanded)
  if (!fs.existsSync(resolved)) {
    throw new Error(`未找到本地文件：${resolved}`)
  }
  const stat = fs.statSync(resolved)
  if (!stat.isFile()) {
    throw new Error(`路径不是普通文件：${resolved}`)
  }
  if (stat.size > MAX_DOCUMENT_BYTES) {
    throw new Error(`文件体积超过 30MB 上限：${resolved}`)
  }
  const buf = fs.readFileSync(resolved)
  return ingestDocumentFromBuffer(buf, path.basename(resolved), resolved)
}

export function getStoredDocument(docId: string): { meta: StoredDocumentMeta; text: string } {
  const safeId = String(docId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '')
  if (!safeId) throw new Error('无效的文档 ID')
  const dir = docsStorageDir()
  const metaPath = path.join(dir, `${safeId}.json`)
  const textPath = path.join(dir, `${safeId}.txt`)
  if (!fs.existsSync(metaPath) || !fs.existsSync(textPath)) {
    throw new Error(`未找到已上传的文档 (${safeId})，请重新导入`)
  }
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as StoredDocumentMeta
  const text = fs.readFileSync(textPath, 'utf-8')
  return { meta, text }
}

/**
 * 按目标集数将小说智能切分为前 N 集原著片段：
 * - 长篇多章小说（总字数 > N × 3800 且章节数 >= N）：按开篇章节顺序逐集映射（每集约 1500~3600 字，保住短剧节奏）；
 * - 短中篇小说（总字数 <= N × 3800 或章节少于 N）：将全文按段落/句末边界均衡切分为 N 集。
 */
export function sliceNovelForEpisodes(
  meta: StoredDocumentMeta,
  text: string,
  targetEpisodes: number,
): NovelEpisodeSlice[] {
  const n = Math.max(1, Math.min(60, Math.round(targetEpisodes || 1)))
  const slices: NovelEpisodeSlice[] = []

  if (meta.chapters.length >= n) {
    // 1. 章节数与目标集数正好相等，或属于长篇多章小说（总字数 > n × 3800）：按开篇章节逐集映射
    if (meta.chapters.length === n || text.length > n * 3800) {
      let chCursor = 0
      for (let ep = 1; ep <= n && chCursor < meta.chapters.length; ep++) {
        const start = meta.chapters[chCursor].startChar
        let end = meta.chapters[chCursor].endChar
        let title = meta.chapters[chCursor].title
        chCursor++
        // 长篇小说中若开篇楔子/序章极短（< 500 字）且后面还有富余章节，自动合并下一章
        if (text.length > n * 3800 && end - start < 500 && meta.chapters.length - chCursor >= n - ep + 1) {
          end = meta.chapters[chCursor].endChar
          title = meta.chapters[chCursor].title
          chCursor++
        }
        const rawExcerpt = text.slice(start, end).trim()
        const capped = rawExcerpt.length > 3600
          ? rawExcerpt.slice(0, snapBoundary(rawExcerpt, 3400, 2600, 3600)).trim()
          : rawExcerpt
        slices.push({
          episodeNumber: ep,
          title: title.replace(/^第[零一二三四五六七八九十百千万两0-9]+[章节回集卷幕篇部]\s*/, '').trim() || `第${ep}集`,
          sourceExcerpt: capped,
          charCount: capped.length,
        })
      }
      return slices
    }
    // 2. 中短篇多章小说（章节数 > n 且总字数 <= n × 3800）：将全书章节均衡打包进 n 集
    for (let ep = 1; ep <= n; ep++) {
      const chStartIdx = Math.floor(((ep - 1) * meta.chapters.length) / n)
      const chEndIdx = Math.max(chStartIdx + 1, Math.floor((ep * meta.chapters.length) / n))
      const start = meta.chapters[chStartIdx].startChar
      const end = meta.chapters[chEndIdx - 1].endChar
      const rawExcerpt = text.slice(start, end).trim()
      const capped = rawExcerpt.length > 3800 ? rawExcerpt.slice(0, 3800).trim() : rawExcerpt
      slices.push({
        episodeNumber: ep,
        title: meta.chapters[chStartIdx].title.replace(/^第[零一二三四五六七八九十百千万两0-9]+[章节回集卷幕篇部]\s*/, '').trim() || `第${ep}集`,
        sourceExcerpt: capped,
        charCount: capped.length,
      })
    }
    return slices
  }

  // 短中篇或章节不足：按自然段落边界将全文均衡切分为 n 集
  const step = Math.max(200, Math.floor(text.length / n))
  let pos = 0
  for (let ep = 1; ep <= n; ep++) {
    const start = pos
    const end = ep === n
      ? text.length
      : snapBoundary(text, Math.min(text.length, Math.round((text.length * ep) / n)), start + Math.floor(step * 0.4), Math.min(text.length, start + Math.ceil(step * 1.6)))
    const excerpt = text.slice(start, end).trim()
    const matchedCh = meta.chapters.find(c => c.startChar >= start && c.startChar < end)
    const cleanTitle = matchedCh
      ? matchedCh.title.replace(/^第[零一二三四五六七八九十百千万两0-9]+[章节回集卷幕篇部]\s*/, '').trim()
      : ''
    slices.push({
      episodeNumber: ep,
      title: cleanTitle || `第${ep}集`,
      sourceExcerpt: excerpt.slice(0, 3800),
      charCount: Math.min(excerpt.length, 3800),
    })
    pos = end
  }
  return slices
}

export function readDocumentRange(params: {
  docId?: string
  filePath?: string
  chapterIndex?: number
  startChar?: number
  maxChars?: number
  sliceForEpisodes?: number
}) {
  let meta: StoredDocumentMeta
  let text: string
  if (params.docId) {
    const loaded = getStoredDocument(params.docId)
    meta = loaded.meta
    text = loaded.text
  } else if (params.filePath) {
    meta = ingestDocumentFromLocalPath(params.filePath)
    text = getStoredDocument(meta.docId).text
  } else {
    throw new Error('请提供 doc_id（已上传文档 ID）或 file_path（本地文件路径）')
  }

  const maxChars = Math.max(500, Math.min(30_000, Math.round(params.maxChars || 8000)))
  let content = ''
  let startChar = 0
  let endChar = 0

  if (params.chapterIndex && params.chapterIndex >= 1) {
    const ch = meta.chapters[params.chapterIndex - 1]
    if (!ch) throw new Error(`文档共 ${meta.chapters.length} 章/段，未找到第 ${params.chapterIndex} 章`)
    startChar = ch.startChar
    endChar = Math.min(ch.endChar, ch.startChar + maxChars)
    content = text.slice(startChar, endChar)
  } else {
    startChar = Math.max(0, Math.min(text.length, Math.round(params.startChar || 0)))
    endChar = Math.min(text.length, startChar + maxChars)
    content = text.slice(startChar, endChar)
  }

  return {
    doc_id: meta.docId,
    file_name: meta.fileName,
    title_guess: meta.titleGuess,
    char_count: meta.charCount,
    chapter_count: meta.chapterCount,
    chapters: meta.chapters.slice(0, 40).map(c => ({
      index: c.index,
      title: c.title,
      char_count: c.charCount,
    })),
    start_char: startChar,
    end_char: endChar,
    has_more: endChar < text.length,
    next_start_char: endChar < text.length ? endChar : null,
    content,
    ...(params.sliceForEpisodes && params.sliceForEpisodes > 0
      ? { episode_slices: sliceNovelForEpisodes(meta, text, params.sliceForEpisodes) }
      : {}),
  }
}
