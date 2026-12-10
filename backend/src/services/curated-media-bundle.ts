import fs from 'node:fs'
import path from 'node:path'
import { CURATED_MEDIA_ROOT } from '../utils/paths.js'

export type CuratedMediaKind = 'bgm' | 'voices' | 'sfx'

interface CuratedManifest {
  bgm?: Record<string, number>
  voices?: Record<string, number>
  sfx?: Record<string, number>
}

let cachedManifest: CuratedManifest | null | undefined

function loadManifest(): CuratedManifest | null {
  if (cachedManifest !== undefined) return cachedManifest
  try {
    const manifestPath = path.join(CURATED_MEDIA_ROOT, 'manifest.json')
    if (fs.existsSync(manifestPath)) {
      cachedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as CuratedManifest
      return cachedManifest
    }
  } catch {
    // ignore invalid manifest
  }
  cachedManifest = null
  return null
}

/** 返回仓库/安装包内置离线精选音频的绝对路径（不存在则返回 null） */
export function resolveBundledCuratedMediaFile(kind: CuratedMediaKind, slug: string): string | null {
  const filePath = path.join(CURATED_MEDIA_ROOT, kind, `${slug}.mp3`)
  if (!fs.existsSync(filePath)) return null
  try {
    const st = fs.statSync(filePath)
    if (!st.isFile() || st.size < 1000) return null
    return filePath
  } catch {
    return null
  }
}

/** 读取预计算音频时长（秒），用于启动零开销离线入库 */
export function getBundledCuratedDurationSec(kind: CuratedMediaKind, slug: string, fallback: number): number {
  const manifest = loadManifest()
  const val = manifest?.[kind]?.[slug]
  return typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : fallback
}
