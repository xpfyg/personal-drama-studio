/**
 * 零依赖流式大文件 multipart/form-data 解析器（支持最大 2GB 视频上传，内存占用 < 8MB）
 *
 * 相比 Hono 默认 c.req.parseBody() + file.arrayBuffer() 会把整份文件载入 V8 堆内存，
 * 本解析器按分块流式扫描 multipart boundary，将首个匹配的文件字段直接 pipe 到磁盘 WriteStream。
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

export interface StreamedUploadResult {
  filename: string
  contentType: string
  bytesWritten: number
  destPath: string
}

export function extractMultipartBoundary(contentType: string): string | null {
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType || '')
  return (m?.[1] || m?.[2] || '').trim() || null
}

function parsePartHeaders(headerText: string): {
  fieldName: string
  filename: string | null
  contentType: string
} {
  const dispMatch = /content-disposition:[^\r\n]*/i.exec(headerText)
  const disp = dispMatch ? dispMatch[0] : ''
  const nameMatch = /\bname="([^"]*)"/i.exec(disp)
  const fnStarMatch = /\bfilename\*=UTF-8''([^;\r\n]+)/i.exec(disp)
  const fnMatch = /\bfilename="([^"]*)"/i.exec(disp)
  let filename: string | null = null
  if (fnStarMatch?.[1]) {
    try {
      filename = decodeURIComponent(fnStarMatch[1])
    } catch {
      filename = fnStarMatch[1]
    }
  } else if (fnMatch?.[1]) {
    filename = fnMatch[1]
  }
  const ctMatch = /content-type:\s*([^\r\n;]+)/i.exec(headerText)
  return {
    fieldName: nameMatch?.[1] || '',
    filename,
    contentType: (ctMatch?.[1] || 'application/octet-stream').trim().toLowerCase(),
  }
}

function writeChunk(stream: fs.WriteStream, buf: Buffer): Promise<void> {
  if (!buf.length) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const ok = stream.write(buf, (err) => {
      if (err) reject(err)
    })
    if (ok) resolve()
    else stream.once('drain', resolve)
  })
}

function endStream(stream: fs.WriteStream): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.once('error', reject)
    stream.once('finish', resolve)
    stream.end()
  })
}

/**
 * 从 Web Request 流式写入 multipart 文件字段到指定目标路径
 */
export async function streamMultipartFileToDisk(
  req: Request,
  opts: {
    destDir: string
    allowedExt: Set<string>
    maxBytes: number
    targetBaseName?: string
  },
): Promise<StreamedUploadResult> {
  const contentTypeHeader = req.headers.get('content-type') || ''
  const boundary = extractMultipartBoundary(contentTypeHeader)
  if (!boundary) {
    throw new Error('请求头缺少有效的 multipart/form-data boundary')
  }
  if (!req.body) {
    throw new Error('请求体为空')
  }

  const delimiter = Buffer.from(`\r\n--${boundary}`)
  const startDelimiter = Buffer.from(`--${boundary}`)
  const headerSep = Buffer.from('\r\n\r\n')
  const tailKeep = delimiter.length + 4

  await fsp.mkdir(opts.destDir, { recursive: true })
  const reader = req.body.getReader()

  let buffer: Buffer = Buffer.alloc(0)
  let phase = 'preamble' as 'preamble' | 'headers' | 'file' | 'skip' | 'done'
  let fileStream: fs.WriteStream | null = null
  let destPath = ''
  let filename = ''
  let fileContentType = 'application/octet-stream'
  let bytesWritten = 0
  let foundFile = false

  const cleanup = async () => {
    if (fileStream) {
      try { fileStream.destroy() } catch {}
      fileStream = null
    }
    if (destPath) {
      await fsp.rm(destPath, { force: true }).catch(() => {})
    }
  }

  try {
    while (phase !== 'done') {
      const { value, done } = await reader.read()
      if (value && value.byteLength) {
        const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
        buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk
      }

      let progress = true
      while (progress && (phase as string) !== 'done') {
        progress = false

        if (phase === 'preamble') {
          const idx = buffer.indexOf(startDelimiter)
          if (idx === -1) {
            if (done) throw new Error('未找到有效的 multipart 文件边界')
            if (buffer.length > startDelimiter.length) {
              buffer = buffer.subarray(buffer.length - startDelimiter.length)
            }
            break
          }
          const after = idx + startDelimiter.length
          if (buffer.length < after + 2) {
            if (done) throw new Error('multipart 数据不完整')
            break
          }
          if (buffer[after] === 0x2d && buffer[after + 1] === 0x2d) {
            phase = 'done'
            break
          }
          if (buffer[after] === 0x0d && buffer[after + 1] === 0x0a) {
            buffer = buffer.subarray(after + 2)
            phase = 'headers'
            progress = true
          } else {
            throw new Error('multipart 起始边界格式无效')
          }
        } else if (phase === 'headers') {
          const sepIdx = buffer.indexOf(headerSep)
          if (sepIdx === -1) {
            if (buffer.length > 64 * 1024) throw new Error('multipart 头部过大')
            if (done) throw new Error('multipart 头部不完整')
            break
          }
          const headerText = buffer.subarray(0, sepIdx).toString('utf8')
          buffer = buffer.subarray(sepIdx + 4)
          const parsed = parsePartHeaders(headerText)

          if (parsed.filename !== null && !foundFile) {
            foundFile = true
            filename = path.basename(parsed.filename) || 'source.mp4'
            fileContentType = parsed.contentType
            const ext = path.extname(filename).toLowerCase()
            if (!opts.allowedExt.has(ext)) {
              throw new Error(`仅支持 ${Array.from(opts.allowedExt).join('/')} 格式的视频文件`)
            }
            const baseName = opts.targetBaseName || 'source'
            destPath = path.join(opts.destDir, `${baseName}${ext}`)
            fileStream = fs.createWriteStream(destPath)
            phase = 'file'
          } else {
            phase = 'skip'
          }
          progress = true
        } else if (phase === 'file') {
          const idx = buffer.indexOf(delimiter)
          if (idx !== -1) {
            const finalSlice = buffer.subarray(0, idx)
            bytesWritten += finalSlice.length
            if (bytesWritten > opts.maxBytes) {
              throw new Error(`视频文件大小超过上限（${Math.round(opts.maxBytes / 1024 / 1024)}MB）`)
            }
            if (fileStream) {
              await writeChunk(fileStream, finalSlice)
              await endStream(fileStream)
              fileStream = null
            }
            buffer = buffer.subarray(idx + delimiter.length)
            // 我们已拿到目标文件，直接结束即可
            phase = 'done'
            try { await reader.cancel() } catch {}
            break
          }

          if (done) {
            throw new Error('上传视频流提前中断，未检测到结束边界')
          }

          if (buffer.length > tailKeep) {
            const safeLen = buffer.length - tailKeep
            const toWrite = buffer.subarray(0, safeLen)
            bytesWritten += toWrite.length
            if (bytesWritten > opts.maxBytes) {
              throw new Error(`视频文件大小超过上限（${Math.round(opts.maxBytes / 1024 / 1024)}MB）`)
            }
            if (fileStream) await writeChunk(fileStream, toWrite)
            buffer = buffer.subarray(safeLen)
          }
        } else if (phase === 'skip') {
          const idx = buffer.indexOf(delimiter)
          if (idx !== -1) {
            const after = idx + delimiter.length
            if (buffer.length < after + 2) {
              if (done) {
                phase = 'done'
                break
              }
              break
            }
            if (buffer[after] === 0x2d && buffer[after + 1] === 0x2d) {
              phase = 'done'
              break
            }
            if (buffer[after] === 0x0d && buffer[after + 1] === 0x0a) {
              buffer = buffer.subarray(after + 2)
              phase = 'headers'
              progress = true
            } else {
              phase = 'done'
              break
            }
          } else if (done) {
            phase = 'done'
            break
          } else if (buffer.length > tailKeep) {
            buffer = buffer.subarray(buffer.length - tailKeep)
          }
        }
      }

      if (done && phase !== 'done') {
        break
      }
    }

    if (!foundFile || !destPath || bytesWritten === 0) {
      await cleanup()
      throw new Error('未上传有效的视频文件或文件内容为空')
    }

    return {
      filename,
      contentType: fileContentType,
      bytesWritten,
      destPath,
    }
  } catch (err) {
    await cleanup()
    throw err
  }
}
