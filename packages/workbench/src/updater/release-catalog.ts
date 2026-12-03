import { createHash } from 'node:crypto'
import {
  CHECK_CACHE_TTL_MS,
  MAX_TARBALL_VERIFY_BYTES,
  RELEASE_FETCH_TIMEOUT_MS,
  SHA256_RE,
  TARBALL_VERIFY_TIMEOUT_MS,
  normalizeVersion,
  parseSha256Sums,
  resolveLoopbackMirrorBase,
  type FetchLike,
  type ManagedPluginId,
  type ManagedPluginSpec,
  type ReleaseCacheEntry,
  type ReleaseInfo,
} from './types.js'

interface GitHubReleaseAssetPayload {
  readonly name?: string
  readonly browser_download_url?: string
  readonly digest?: string
}

interface GitHubReleasePayload {
  readonly tag_name?: string
  readonly published_at?: string
  readonly html_url?: string
  readonly body?: string
  readonly assets?: readonly GitHubReleaseAssetPayload[]
}

interface MirrorReleasePayload {
  readonly version?: string
  readonly tagName?: string
  readonly publishedAt?: string
  readonly releaseUrl?: string
  readonly tarballUrl?: string
  readonly assetName?: string
  readonly expectedSha256?: string
  readonly checksumUrl?: string
  readonly releaseNotes?: string
}

type StreamHashOutcome =
  | {
      readonly ok: true
      readonly bytes: number
      readonly sha256: string
      readonly sha512?: string
    }
  | {
      readonly ok: false
      readonly reason: 'content-length-exceeded' | 'stream-exceeded' | 'empty'
      readonly contentLength?: number
    }

export function summarizeReleaseNotes(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^###\s+通过\s+GitHub\s+Release/i.test(line))
  if (lines.length === 0) return undefined
  const joined = lines.slice(0, 6).join('\n')
  return joined.length > 420 ? `${joined.slice(0, 417)}...` : joined
}

export function parseGitHubReleasePayload(
  spec: ManagedPluginSpec,
  payload: GitHubReleasePayload,
): ReleaseInfo {
  const tagName = String(payload.tag_name ?? '').trim()
  const version = normalizeVersion(tagName)
  if (!version) {
    throw new Error(`无法解析 GitHub Release 版本标签：${tagName || '(empty)'}`)
  }
  const assets = Array.isArray(payload.assets) ? payload.assets : []
  const versionedName = `${spec.versionedAssetPrefix}${version}.tgz`
  const chosenAsset =
    assets.find((a) => a.name === versionedName && a.browser_download_url) ??
    assets.find((a) => a.name === spec.latestAssetAlias && a.browser_download_url) ??
    assets.find((a) => typeof a.name === 'string' && a.name.endsWith('.tgz') && a.browser_download_url)
  if (!chosenAsset?.browser_download_url || !chosenAsset.name) {
    throw new Error(`Release ${tagName} 未包含可用的 .tgz 资产`)
  }
  const checksumAsset = assets.find((a) => a.name === 'SHA256SUMS.txt' && a.browser_download_url)
  let expectedSha256: string | undefined
  if (typeof chosenAsset.digest === 'string' && chosenAsset.digest.startsWith('sha256:')) {
    const candidate = chosenAsset.digest.slice('sha256:'.length).trim().toLowerCase()
    if (SHA256_RE.test(candidate)) expectedSha256 = candidate
  }
  const releaseNotes = summarizeReleaseNotes(payload.body)
  return {
    version,
    tagName,
    ...(payload.published_at ? { publishedAt: payload.published_at } : {}),
    releaseUrl: payload.html_url || `https://github.com/${spec.githubRepo}/releases/tag/${tagName}`,
    tarballUrl: chosenAsset.browser_download_url,
    assetName: chosenAsset.name,
    ...(expectedSha256 ? { expectedSha256 } : {}),
    ...(checksumAsset?.browser_download_url ? { checksumUrl: checksumAsset.browser_download_url } : {}),
    ...(releaseNotes ? { releaseNotes } : {}),
    source: 'github-api',
  }
}

export function resolveManagedTarballChecksum(
  plugins: readonly ManagedPluginSpec[],
  tarballUrl: string,
): { readonly checksumUrl: string; readonly assetName: string } | undefined {
  for (const spec of plugins) {
    const escapedRepo = spec.githubRepo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const match = new RegExp(
      `^https://github\\.com/${escapedRepo}/releases/download/([^/]+)/([^/?#]+\\.tgz)(?:[?#].*)?$`,
      'i',
    ).exec(tarballUrl)
    if (match) {
      const tagName = match[1]!
      const assetName = match[2]!
      return {
        checksumUrl: `https://github.com/${spec.githubRepo}/releases/download/${tagName}/SHA256SUMS.txt`,
        assetName,
      }
    }
  }
  return undefined
}

async function fetchChecksumForAsset(
  fetchImpl: FetchLike,
  checksumUrl: string,
  assetName: string,
): Promise<string | undefined> {
  try {
    const sumRes = await fetchImpl(checksumUrl, {
      headers: { 'user-agent': 'workmate-updater' },
      signal: AbortSignal.timeout(RELEASE_FETCH_TIMEOUT_MS),
    })
    if (!sumRes.ok) return undefined
    const sums = parseSha256Sums(await sumRes.text())
    return sums.get(assetName)
  } catch {
    // Optional checksum fetch; callers still enforce download bounds and integrity rules.
    return undefined
  }
}

async function hashTarballResponse(
  res: Response,
  includeSha512: boolean,
): Promise<StreamHashOutcome> {
  const contentLength = Number(res.headers.get('content-length') ?? '0')
  if (Number.isFinite(contentLength) && contentLength > MAX_TARBALL_VERIFY_BYTES) {
    return { ok: false, reason: 'content-length-exceeded', contentLength }
  }

  const sha256Hash = createHash('sha256')
  const sha512Hash = includeSha512 ? createHash('sha512') : undefined
  let bytes = 0

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > MAX_TARBALL_VERIFY_BYTES) {
        await reader.cancel().catch(() => {})
        return { ok: false, reason: 'stream-exceeded' }
      }
      sha256Hash.update(chunk.value)
      sha512Hash?.update(chunk.value)
    }
  } else {
    const buf = Buffer.from(await res.arrayBuffer())
    bytes = buf.byteLength
    if (bytes > MAX_TARBALL_VERIFY_BYTES) {
      return { ok: false, reason: 'stream-exceeded' }
    }
    sha256Hash.update(buf)
    sha512Hash?.update(buf)
  }

  if (bytes === 0) {
    return { ok: false, reason: 'empty' }
  }
  return {
    ok: true,
    bytes,
    sha256: sha256Hash.digest('hex'),
    ...(sha512Hash ? { sha512: sha512Hash.digest('base64') } : {}),
  }
}

export interface ReleaseCatalogOptions {
  readonly fetchImpl: FetchLike
  readonly plugins: readonly ManagedPluginSpec[]
  readonly cacheTtlMs?: number
}

export class ReleaseCatalog {
  private readonly fetchImpl: FetchLike
  private readonly plugins: readonly ManagedPluginSpec[]
  private readonly cacheTtlMs: number
  private readonly releaseCache = new Map<string, ReleaseCacheEntry>()

  constructor(options: ReleaseCatalogOptions) {
    this.fetchImpl = options.fetchImpl
    this.plugins = options.plugins
    this.cacheTtlMs = options.cacheTtlMs ?? CHECK_CACHE_TTL_MS
  }

  getCachedEntry(pluginId: ManagedPluginId): ReleaseCacheEntry | undefined {
    return this.releaseCache.get(pluginId)
  }

  private async fetchReleaseFromMirror(
    spec: ManagedPluginSpec,
    mirrorBase: string,
    requestedVersion?: string,
  ): Promise<ReleaseInfo> {
    const query = requestedVersion ? `?version=${encodeURIComponent(requestedVersion)}` : ''
    const url = `${mirrorBase}/${spec.id}/latest.json${query}`
    const res = await this.fetchImpl(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(RELEASE_FETCH_TIMEOUT_MS),
    })
    if (!res.ok) {
      throw new Error(`镜像查询失败 (HTTP ${res.status})`)
    }
    const doc = (await res.json()) as MirrorReleasePayload
    const version = normalizeVersion(doc.version ?? doc.tagName)
    if (!version || !doc.tarballUrl) {
      throw new Error('镜像返回的 Release 元数据不完整')
    }
    return {
      version,
      tagName: doc.tagName || `v${version}`,
      ...(doc.publishedAt ? { publishedAt: doc.publishedAt } : {}),
      releaseUrl: doc.releaseUrl || `${mirrorBase}/${spec.id}`,
      tarballUrl: doc.tarballUrl,
      assetName: doc.assetName || `${spec.versionedAssetPrefix}${version}.tgz`,
      ...(doc.expectedSha256 ? { expectedSha256: doc.expectedSha256.toLowerCase() } : {}),
      ...(doc.checksumUrl ? { checksumUrl: doc.checksumUrl } : {}),
      ...(doc.releaseNotes ? { releaseNotes: doc.releaseNotes } : {}),
      source: 'mirror',
    }
  }

  private async fetchReleaseViaGitHubApi(
    spec: ManagedPluginSpec,
    requestedVersion?: string,
    cached?: ReleaseCacheEntry,
  ): Promise<ReleaseInfo> {
    const normalizedReq = requestedVersion ? normalizeVersion(requestedVersion) : undefined
    if (requestedVersion && !normalizedReq) {
      throw new Error(`版本号格式无效：${requestedVersion}`)
    }
    const endpoint = normalizedReq
      ? `https://api.github.com/repos/${spec.githubRepo}/releases/tags/v${normalizedReq}`
      : `https://api.github.com/repos/${spec.githubRepo}/releases/latest`
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'user-agent': 'workmate-updater',
    }
    if (!normalizedReq && cached?.etag) {
      headers['if-none-match'] = cached.etag
    }
    const res = await this.fetchImpl(endpoint, {
      headers,
      signal: AbortSignal.timeout(RELEASE_FETCH_TIMEOUT_MS),
    })
    if (res.status === 304 && cached) {
      return cached.info
    }
    if (!res.ok) {
      throw new Error(`GitHub API HTTP ${res.status}`)
    }
    const payload = (await res.json()) as GitHubReleasePayload
    const info = parseGitHubReleasePayload(spec, payload)
    if (!normalizedReq) {
      const etag = res.headers.get('etag') ?? undefined
      this.releaseCache.set(spec.id, {
        info,
        ...(etag ? { etag } : {}),
        fetchedAtMs: Date.now(),
      })
    }
    return info
  }

  private async resolveRedirectTag(
    spec: ManagedPluginSpec,
    requestedVersion?: string,
  ): Promise<{ readonly tagName: string; readonly version: string }> {
    if (requestedVersion) {
      const version = normalizeVersion(requestedVersion)
      if (!version) throw new Error(`版本号格式无效：${requestedVersion}`)
      return { tagName: `v${version}`, version }
    }
    const latestUrl = `https://github.com/${spec.githubRepo}/releases/latest`
    const res = await this.fetchImpl(latestUrl, {
      method: 'HEAD',
      redirect: 'manual',
      headers: { 'user-agent': 'workmate-updater' },
      signal: AbortSignal.timeout(RELEASE_FETCH_TIMEOUT_MS),
    })
    if (res.status !== 301 && res.status !== 302) {
      throw new Error(`GitHub Release 重定向探测失败 (HTTP ${res.status})`)
    }
    const location = res.headers.get('location') ?? ''
    const parsed = new URL(location, latestUrl)
    const prefix = `/${spec.githubRepo}/releases/tag/`
    if (
      parsed.origin !== 'https://github.com' ||
      !parsed.pathname.toLowerCase().startsWith(prefix.toLowerCase())
    ) {
      throw new Error(`无法从重定向路径解析 Release 标签：${location}`)
    }
    const tagName = parsed.pathname.slice(prefix.length).replace(/\/+$/, '')
    const version = normalizeVersion(tagName)
    if (!version) {
      throw new Error(`非法的 Release 标签：${tagName}`)
    }
    return { tagName, version }
  }

  private async fetchReleaseViaGitHubRedirect(
    spec: ManagedPluginSpec,
    requestedVersion?: string,
  ): Promise<ReleaseInfo> {
    const { tagName, version } = await this.resolveRedirectTag(spec, requestedVersion)
    const candidates = [`${spec.versionedAssetPrefix}${version}.tgz`, spec.latestAssetAlias]
    for (const assetName of candidates) {
      const tarballUrl = `https://github.com/${spec.githubRepo}/releases/download/${tagName}/${assetName}`
      const head = await this.fetchImpl(tarballUrl, {
        method: 'HEAD',
        redirect: 'manual',
        headers: { 'user-agent': 'workmate-updater' },
        signal: AbortSignal.timeout(RELEASE_FETCH_TIMEOUT_MS),
      })
      if (head.status !== 200 && head.status !== 301 && head.status !== 302) {
        continue
      }
      const info: ReleaseInfo = {
        version,
        tagName,
        releaseUrl: `https://github.com/${spec.githubRepo}/releases/tag/${tagName}`,
        tarballUrl,
        assetName,
        checksumUrl: `https://github.com/${spec.githubRepo}/releases/download/${tagName}/SHA256SUMS.txt`,
        source: 'github-redirect',
      }
      if (!requestedVersion) {
        this.releaseCache.set(spec.id, { info, fetchedAtMs: Date.now() })
      }
      return info
    }
    throw new Error(`Release ${tagName} 中未找到可下载的 .tgz 资产`)
  }

  async resolveLatestRelease(
    spec: ManagedPluginSpec,
    options: { readonly force?: boolean; readonly version?: string } = {},
  ): Promise<ReleaseInfo> {
    const mirrorBase = resolveLoopbackMirrorBase()
    if (mirrorBase) {
      const info = await this.fetchReleaseFromMirror(spec, mirrorBase, options.version)
      if (!options.version) {
        this.releaseCache.set(spec.id, { info, fetchedAtMs: Date.now() })
      }
      return info
    }

    const cached = !options.version ? this.releaseCache.get(spec.id) : undefined
    if (cached && !options.force && Date.now() - cached.fetchedAtMs < this.cacheTtlMs) {
      return cached.info
    }

    try {
      return await this.fetchReleaseViaGitHubApi(spec, options.version, cached)
    } catch (apiErr) {
      try {
        return await this.fetchReleaseViaGitHubRedirect(spec, options.version)
      } catch (redirectErr) {
        const msg1 = apiErr instanceof Error ? apiErr.message : String(apiErr)
        const msg2 = redirectErr instanceof Error ? redirectErr.message : String(redirectErr)
        throw new Error(`检测新版本失败：${msg1}；降级探测也失败：${msg2}`)
      }
    }
  }

  /**
   * Pre-download and cryptographically verify the release tarball before removing the currently
   * installed bundle, ensuring a broken network or corrupted asset never leaves the plugin missing.
   */
  async verifyReleaseAsset(release: ReleaseInfo): Promise<{ readonly bytes: number; readonly sha256: string }> {
    let expectedSha256 = release.expectedSha256?.toLowerCase()
    if (!expectedSha256 && release.checksumUrl) {
      expectedSha256 = await fetchChecksumForAsset(this.fetchImpl, release.checksumUrl, release.assetName)
    }

    const res = await this.fetchImpl(release.tarballUrl, {
      headers: { 'user-agent': 'workmate-updater' },
      signal: AbortSignal.timeout(TARBALL_VERIFY_TIMEOUT_MS),
    })
    if (!res.ok) {
      throw new Error(`下载发布包预检失败 (HTTP ${res.status})：${release.assetName}`)
    }
    const hashed = await hashTarballResponse(res, false)
    if (!hashed.ok) {
      if (hashed.reason === 'content-length-exceeded') {
        throw new Error(`发布包体积异常 (${hashed.contentLength} bytes)，已拒绝更新`)
      }
      if (hashed.reason === 'stream-exceeded') {
        throw new Error(`发布包体积超过上限 (${MAX_TARBALL_VERIFY_BYTES} bytes)，已拒绝更新`)
      }
      throw new Error(`发布包内容为空：${release.assetName}`)
    }
    if (expectedSha256 && hashed.sha256 !== expectedSha256) {
      throw new Error(
        `发布包 SHA256 校验不匹配（期望 ${expectedSha256.slice(0, 12)}…，实际 ${hashed.sha256.slice(0, 12)}…）`,
      )
    }
    return { bytes: hashed.bytes, sha256: hashed.sha256 }
  }

  /**
   * Compute verified `sha512-<base64>` SRI integrity for a remote tarball URL declared in the
   * profile manifest. For managed GitHub Release URLs, cross-checks SHA256 against `SHA256SUMS.txt`
   * when available and fails closed on mismatch.
   */
  async computeVerifiedTarballIntegrity(tarballUrl: string): Promise<string | undefined> {
    const managedChecksum = resolveManagedTarballChecksum(this.plugins, tarballUrl)
    const expectedSha256 = managedChecksum
      ? await fetchChecksumForAsset(this.fetchImpl, managedChecksum.checksumUrl, managedChecksum.assetName)
      : undefined

    const res = await this.fetchImpl(tarballUrl, {
      headers: { 'user-agent': 'workmate-updater' },
      signal: AbortSignal.timeout(TARBALL_VERIFY_TIMEOUT_MS),
    })
    if (!res.ok) return undefined

    const hashed = await hashTarballResponse(res, true)
    if (!hashed.ok || !hashed.sha512) return undefined
    if (expectedSha256 && hashed.sha256 !== expectedSha256) return undefined
    return `sha512-${hashed.sha512}`
  }
}
