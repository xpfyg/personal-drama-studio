/**
 * 国内高速下载源加速工具（多节点自动竞速回退 + 连接超时控制）
 *
 * 适用于 GitHub Releases / raw.githubusercontent.com / codeload.github.com 资产下载：
 * 1. 若配置了自定义国内对象存储 / CDN（TUOTU_MIRROR_BASE 或调用方 customMirrorBase），优先直连；
 * 2. 对 GitHub 域名自动前置国内高速代理镜像链（gh-proxy.com → hk.gh-proxy.com → ghfast.top → ghproxy.net）；
 * 3. 最后保留 GitHub 官方源作为兜底；
 * 4. 非 GitHub 域名（如本地测试 mock 或私有内网源）直接原样请求，不包裹代理。
 */

export const DOMESTIC_GITHUB_PROXIES = [
  'https://gh-proxy.com/',
  'https://hk.gh-proxy.com/',
  'https://ghfast.top/',
  'https://ghproxy.net/',
] as const

export const DOMESTIC_DOWNLOAD_SOURCE_LABEL =
  '国内高速 CDN 加速源（gh-proxy / 多节点自动切换 + SHA256 校验）'

export interface DomesticMirrorCandidate {
  url: string
  sourceLabel: string
}

const GITHUB_ACCELERATED_HOSTS = new Set([
  'github.com',
  'raw.githubusercontent.com',
  'codeload.github.com',
  'objects.githubusercontent.com',
])

function joinBaseAndPath(base: string, relPath: string): string {
  return `${base.replace(/\/+$/, '')}/${relPath.replace(/^\/+/, '')}`
}

export function buildDomesticGitHubCandidateUrls(
  rawUrl: string,
  opts: {
    customMirrorBase?: string
    assetRelativePath?: string
  } = {},
): DomesticMirrorCandidate[] {
  const candidates: DomesticMirrorCandidate[] = []
  const seen = new Set<string>()
  const pushUnique = (url: string, sourceLabel: string) => {
    const clean = url.trim()
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    candidates.push({ url: clean, sourceLabel })
  }

  const customBase = (opts.customMirrorBase ?? process.env.TUOTU_MIRROR_BASE ?? '').trim()
  if (customBase && opts.assetRelativePath) {
    pushUnique(joinBaseAndPath(customBase, opts.assetRelativePath), '国内专属云存储 CDN')
  }

  let parsed: URL | null = null
  try {
    parsed = new URL(rawUrl)
  } catch {
    pushUnique(rawUrl, '自定义源')
    return candidates
  }

  const isGitHubHost = GITHUB_ACCELERATED_HOSTS.has(parsed.hostname.toLowerCase())
  if (!isGitHubHost) {
    pushUnique(rawUrl, parsed.host || '自定义源')
    return candidates
  }

  if (process.env.TUOTU_DISABLE_GH_PROXY !== '1') {
    for (const prefix of DOMESTIC_GITHUB_PROXIES) {
      let proxyHost: string = prefix
      try {
        proxyHost = new URL(prefix).hostname
      } catch { /* ignore */ }
      pushUnique(`${prefix}${rawUrl}`, `国内加速节点 (${proxyHost})`)
    }
  }

  pushUnique(rawUrl, 'GitHub 官方源 (兜底)')
  return candidates
}

export interface FetchWithDomesticFallbackOptions {
  customMirrorBase?: string
  assetRelativePath?: string
  connectTimeoutMs?: number
  headers?: Record<string, string>
  onAttempt?: (candidate: DomesticMirrorCandidate, index: number, total: number) => void
  onFailure?: (candidate: DomesticMirrorCandidate, reason: string) => void
}

export interface FetchWithDomesticFallbackResult {
  response: Response
  usedUrl: string
  sourceLabel: string
  notFoundOnly: boolean
}

/**
 * 按国内加速镜像链依次请求，仅对“建立连接 + 响应头返回”施加超时，
 * 连接成功后立即清除定时器，防止大文件流式下载中途被超时中断。
 */
export async function fetchWithDomesticFallback(
  rawUrl: string,
  opts: FetchWithDomesticFallbackOptions = {},
): Promise<FetchWithDomesticFallbackResult> {
  const candidates = buildDomesticGitHubCandidateUrls(rawUrl, {
    customMirrorBase: opts.customMirrorBase,
    assetRelativePath: opts.assetRelativePath,
  })
  const connectTimeoutMs = Math.max(3_000, opts.connectTimeoutMs ?? 15_000)
  const errors: string[] = []
  let sawNon404 = false

  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i]
    opts.onAttempt?.(cand, i, candidates.length)
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(new Error(`连接超时 (${Math.round(connectTimeoutMs / 1000)}s)`)), connectTimeoutMs)
    try {
      const resp = await fetch(cand.url, {
        redirect: 'follow',
        signal: ac.signal,
        headers: {
          'User-Agent': 'TuotuDramaStudio/1.3',
          ...(opts.headers || {}),
        },
      })
      clearTimeout(timer)
      if (resp.ok) {
        return {
          response: resp,
          usedUrl: cand.url,
          sourceLabel: cand.sourceLabel,
          notFoundOnly: false,
        }
      }
      if (resp.status !== 404) {
        sawNon404 = true
      }
      const msg = `HTTP ${resp.status}`
      errors.push(`${cand.sourceLabel}: ${msg}`)
      opts.onFailure?.(cand, msg)
      // 及时释放非 ok 响应体，避免句柄泄漏
      try { await resp.body?.cancel() } catch { /* ignore */ }
    } catch (err: any) {
      clearTimeout(timer)
      sawNon404 = true
      const msg = err?.name === 'AbortError'
        ? `连接超时 (${Math.round(connectTimeoutMs / 1000)}s)`
        : (err?.message || String(err))
      errors.push(`${cand.sourceLabel}: ${msg}`)
      opts.onFailure?.(cand, msg)
    }
  }

  const err = new Error(`所有下载源均不可达（已尝试 ${candidates.length} 个节点）：${errors.slice(0, 3).join('；')}`) as Error & { notFoundOnly?: boolean }
  err.notFoundOnly = !sawNon404 && errors.length > 0
  throw err
}
