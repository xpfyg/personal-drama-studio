/**
 * 运行时连接清单（~/.tuotu-drama/runtime.json）
 *
 * 桌面版（Electron）启动时使用随机空闲端口，且数据目录可能已迁移到自定义位置。
 * 后端监听成功后原子写入本清单，供全局 `pds` CLI 与外部 Agent 技能脚本自动发现
 * 当前运行中的工作台地址与数据目录（无需硬编码 localhost:5679）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface TuotuRuntimeManifest {
  baseUrl: string
  apiUrl: string
  port: number
  dataDir: string
  pid: number
  version?: string
  mode: 'desktop' | 'server'
  updatedAt: string
}

export function getTuotuHomeDir(): string {
  return process.env.TUOTU_HOME_DIR?.trim() || path.join(os.homedir(), '.tuotu-drama')
}

export function getRuntimeManifestPath(): string {
  return path.join(getTuotuHomeDir(), 'runtime.json')
}

export function writeRuntimeManifest(input: {
  port: number
  dataDir: string
  version?: string
  mode?: 'desktop' | 'server'
}): TuotuRuntimeManifest | null {
  try {
    const homeDir = getTuotuHomeDir()
    fs.mkdirSync(homeDir, { recursive: true })
    const port = Number(input.port)
    const baseUrl = `http://127.0.0.1:${port}`
    const manifest: TuotuRuntimeManifest = {
      baseUrl,
      apiUrl: `${baseUrl}/api/v1`,
      port,
      dataDir: path.resolve(input.dataDir),
      pid: process.pid,
      ...(input.version ? { version: input.version } : {}),
      mode: input.mode || (process.env.HUOBAO_DESKTOP === '1' ? 'desktop' : 'server'),
      updatedAt: new Date().toISOString(),
    }
    const target = getRuntimeManifestPath()
    const tmp = `${target}.tmp-${process.pid}`
    fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
    fs.renameSync(tmp, target)
    return manifest
  } catch (err) {
    console.warn(`[runtime-manifest] 写入 runtime.json 失败（忽略，不影响启动）: ${(err as Error).message}`)
    return null
  }
}

export function readRuntimeManifest(): TuotuRuntimeManifest | null {
  try {
    const file = getRuntimeManifestPath()
    if (!fs.existsSync(file)) return null
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return null
    if (typeof parsed.baseUrl !== 'string' || !parsed.baseUrl.trim()) return null
    if (typeof parsed.port !== 'number' || !Number.isFinite(parsed.port)) return null
    return {
      baseUrl: parsed.baseUrl.replace(/\/+$/, ''),
      apiUrl: typeof parsed.apiUrl === 'string' && parsed.apiUrl.trim()
        ? parsed.apiUrl.replace(/\/+$/, '')
        : `${parsed.baseUrl.replace(/\/+$/, '')}/api/v1`,
      port: parsed.port,
      dataDir: typeof parsed.dataDir === 'string' ? parsed.dataDir : '',
      pid: typeof parsed.pid === 'number' ? parsed.pid : 0,
      version: typeof parsed.version === 'string' ? parsed.version : undefined,
      mode: parsed.mode === 'desktop' ? 'desktop' : 'server',
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
    }
  } catch {
    return null
  }
}
