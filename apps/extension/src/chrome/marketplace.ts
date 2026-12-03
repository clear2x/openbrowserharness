/**
 * marketplace: the 插件/Agent 市场 — a directory in the extension's GitHub
 * repository (`marketplace/index.json` + item files) is the single source;
 * the panel lists it, installs plugin/preset items through the existing
 * authoring faces, caches what it fetched, and compares versions so an
 * extension update never re-downloads unchanged items.
 *
 * Caching: the fetched index and each installed item's version live in
 * chrome.storage.local (`dsh-market-*`), which persists across browser and
 * extension updates. Compatibility: an item may declare
 * `minExtensionVersion`; the installed extension's manifest version is
 * compared and incompatible rows are tagged instead of installed.
 *
 * @module chrome-marketplace
 */

/** The default index source (raw.githubusercontent; jsdelivr mirror fallback). */
export const MARKET_INDEX_PATH = 'marketplace/index.json'
export const MARKET_RAW_ORIGIN = 'https://raw.githubusercontent.com'
export const MARKET_MIRROR_ORIGIN = 'https://cdn.jsdelivr.net'
export const MARKET_REPO = 'clear2x/openbrowserharness'

/** The storage keys: the fetched index cache and the installed registry. */
export const MARKET_CACHE_KEY = 'dsh-market-cache'
export const MARKET_INSTALLED_KEY = 'dsh-market-installed'

/** The storage key of an optional source override ({origin, repo, path}). */
export const MARKET_SOURCE_KEY = 'dsh-market-source'

/** An optional market source override (self-hosted / fork catalog). */
export interface MarketSourceOverride {
  origin: string
  repo: string
  path?: string
}

/** Read the source override; absent/corrupt storage is the official default. */
export async function readMarketSourceOverride(storage: MarketStorage): Promise<MarketSourceOverride | undefined> {
  try {
    const stored = await storage.storageGet([MARKET_SOURCE_KEY])
    const value = stored[MARKET_SOURCE_KEY] as Partial<MarketSourceOverride> | undefined
    if (typeof value?.origin === 'string' && typeof value?.repo === 'string' && value.origin !== '' && value.repo !== '') {
      return { origin: value.origin, repo: value.repo, ...(typeof value.path === 'string' && value.path !== '' ? { path: value.path } : {}) }
    }
  } catch {
    // No override → official default.
  }
  return undefined
}

/** One marketplace item as index.json lists it. */
export interface MarketItem {
  id: string
  kind: 'plugin' | 'preset' | 'download'
  name: string
  descriptionZh: string
  /** The item's own semver-ish version (compared against the installed one). */
  version: string
  /** Minimum extension version; older extensions see the row as incompatible. */
  minExtensionVersion?: string
  /** The file path under the marketplace directory (plugin/preset items). */
  file?: string
  /** The external download page (download items, e.g. 飞书 CLI). */
  url?: string
}

/** The marketplace index document. */
export interface MarketIndex {
  version: 1
  items: MarketItem[]
}

/** One installed market item's local record. */
export interface MarketInstalledRecord {
  version: string
  installedAt: number
}

/** The storage subset the market needs. */
export interface MarketStorage {
  storageGet(keys: string[]): Promise<Record<string, unknown>>
  storageSet(items: Record<string, unknown>): Promise<void>
}

/** Parse-error or shape-mismatch of a fetched document. */
export class MarketError extends Error {
  readonly code: 'MARKET_FETCH_FAILED' | 'MARKET_SHAPE_INVALID' | 'MARKET_ITEM_INCOMPATIBLE'

  constructor(message: string, code: MarketError['code']) {
    super(message)
    this.name = 'MarketError'
    this.code = code
  }
}

/** Reject loopback, private-range, and reserved hosts (fetch targets must be public http(s)). */
export function assertPublicHttpUrl(url: string): URL {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new MarketError(`市场地址不是合法 URL：${url}`, 'MARKET_SHAPE_INVALID')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new MarketError(`市场地址必须是 http(s)：${url}`, 'MARKET_SHAPE_INVALID')
  }
  const host = parsed.hostname.toLowerCase()
  const isPrivateV4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.test(host) && (() => {
    const [a, b] = host.split('.').map(Number)
    return a === 0 || a === 10 || a === 127 || (a === 172 && b !== undefined && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 169 && b === 254)
  })()
  const reserved = host === 'localhost' || host === '::1' || host === '[::1]'
    || host.endsWith('.local') || host.endsWith('.internal') || isPrivateV4
    || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')
  if (reserved) {
    throw new MarketError(`市场地址指向保留/私有网段：${url}`, 'MARKET_SHAPE_INVALID')
  }
  return parsed
}

/** Compare dotted versions: -1 older, 0 equal, 1 newer (segment-wise numeric). */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(part => Number.parseInt(part, 10) || 0)
  const pb = b.split('.').map(part => Number.parseInt(part, 10) || 0)
  for (let index = 0; index < Math.max(pa.length, pb.length); index += 1) {
    const left = pa[index] ?? 0
    const right = pb[index] ?? 0
    if (left !== right) return left < right ? -1 : 1
  }
  return 0
}

/** The installed registry, by item id. */
export async function installedRecords(storage: MarketStorage): Promise<Record<string, MarketInstalledRecord>> {
  try {
    const stored = await storage.storageGet([MARKET_INSTALLED_KEY])
    const value = stored[MARKET_INSTALLED_KEY]
    if (typeof value === 'object' && value !== null) return value as Record<string, MarketInstalledRecord>
  } catch {
    // Absent registry starts empty.
  }
  return {}
}

async function noteInstalled(storage: MarketStorage, id: string, version: string): Promise<void> {
  const records = await installedRecords(storage)
  records[id] = { version, installedAt: Date.now() }
  await storage.storageSet({ [MARKET_INSTALLED_KEY]: records })
}

/** Fetch a marketplace document (source override aware; public hosts only). */
async function fetchDocument(path: string, storage: MarketStorage): Promise<unknown> {
  const override = await readMarketSourceOverride(storage)
  const origin = override?.origin ?? MARKET_RAW_ORIGIN
  const repo = override?.repo ?? MARKET_REPO
  const indexPath = override?.path !== undefined ? `${override.path}/${path}` : path
  const urls: string[] = []
  if (override === undefined) {
    // Official default: raw origin + jsdelivr mirror fallback.
    urls.push(`${origin}/${repo}/${indexPath}`, `${MARKET_MIRROR_ORIGIN}/gh/${repo}@main/${indexPath}`)
  } else {
    urls.push(`${origin}/${repo}/${indexPath}`)
  }
  let lastError = 'no attempt'
  for (const [attempt, rawUrl] of urls.entries()) {
    const url = assertPublicHttpUrl(rawUrl)
    try {
      const response = await fetch(url)
      if (!response.ok) {
        lastError = `HTTP ${String(response.status)}`
        continue
      }
      return await response.json()
    } catch (error: unknown) {
      if (error instanceof MarketError) throw error
      lastError = error instanceof Error ? error.message : String(error)
      if (attempt === urls.length - 1) {
        throw new MarketError(`市场文档拉取失败（直连与镜像均失败：${lastError}）`, 'MARKET_FETCH_FAILED')
      }
    }
  }
  throw new MarketError(`市场文档拉取失败：${lastError}`, 'MARKET_FETCH_FAILED')
}

/** Validate one index document's shape (loud, never partial). */
function parseIndex(document: unknown): MarketIndex {
  if (typeof document !== 'object' || document === null) throw new MarketError('市场索引不是对象', 'MARKET_SHAPE_INVALID')
  const items = (document as { items?: unknown }).items
  if (!Array.isArray(items)) throw new MarketError('市场索引缺 items 数组', 'MARKET_SHAPE_INVALID')
  return {
    version: 1,
    items: items.filter((entry): entry is MarketItem => {
      const item = entry as MarketItem
      return typeof item?.id === 'string' && typeof item?.kind === 'string'
        && typeof item?.name === 'string' && typeof item?.version === 'string'
    }),
  }
}

/**
 * The market view for the panel: the index (cache-first for responsiveness,
 * then a fresh fetch), each item annotated with installed version, update
 * availability, and extension compatibility.
 * @param storage - the storage face.
 * @param extensionVersion - the running extension's manifest version.
 * @returns the annotated items and the fetch age.
 */
export async function marketView(storage: MarketStorage, extensionVersion: string): Promise<{
  fetchedAt?: number
  items: Array<MarketItem & { installedVersion?: string; updateAvailable: boolean; compatible: boolean }>
}> {
  let index: MarketIndex | undefined
  let fetchedAt: number | undefined
  try {
    const stored = await storage.storageGet([MARKET_CACHE_KEY])
    const cached = stored[MARKET_CACHE_KEY] as { fetchedAt?: number; index?: MarketIndex } | undefined
    if (cached?.index !== undefined) {
      index = cached.index
      fetchedAt = cached.fetchedAt
    }
  } catch {
    // Cache miss: fetch fresh below.
  }
  try {
    const fresh = parseIndex(await fetchDocument(MARKET_INDEX_PATH, storage))
    index = fresh
    fetchedAt = Date.now()
    await storage.storageSet({ [MARKET_CACHE_KEY]: { fetchedAt, index: fresh } })
  } catch {
    // Both origins failed: serve the cache (if any) — the panel says how old.
    if (index === undefined) throw new MarketError('市场索引不可用（离线且无缓存）', 'MARKET_FETCH_FAILED')
  }
  const records = await installedRecords(storage)
  return {
    ...(fetchedAt === undefined ? {} : { fetchedAt }),
    items: index.items.map((item) => {
      const installed = records[item.id]
      return {
        ...item,
        ...(installed === undefined ? {} : { installedVersion: installed.version }),
        updateAvailable: installed !== undefined && compareVersions(item.version, installed.version) > 0,
        compatible: item.minExtensionVersion === undefined || compareVersions(extensionVersion, item.minExtensionVersion) >= 0,
      }
    }),
  }
}

/**
 * Install one market item. `plugin` and `preset` kinds fetch their file and
 * hand the payload to the caller-provided installers (the existing
 * authoring faces — plugin.write / agentPreset.copy); `download` items only
 * open their URL and need no install.
 * @param storage - the storage face.
 * @param item - the index item to install.
 * @param installers - the authoring faces for plugin/preset payloads.
 * @param extensionVersion - the running extension version (compatibility gate).
 */
export async function installMarketItem(
  storage: MarketStorage,
  item: MarketItem,
  installers: {
    installPlugin(payload: unknown): Promise<void>
    installPreset(payload: unknown): Promise<void>
  },
  extensionVersion: string,
): Promise<void> {
  if (item.minExtensionVersion !== undefined && compareVersions(extensionVersion, item.minExtensionVersion) < 0) {
    throw new MarketError(
      `「${item.name}」需要扩展版本 ≥ ${item.minExtensionVersion}（当前 ${extensionVersion}），请先更新扩展`,
      'MARKET_ITEM_INCOMPATIBLE',
    )
  }
  if (item.kind === 'download') {
    // Nothing to install: the panel opens item.url. Recorded as installed so
    // the row shows its version state consistently.
    await noteInstalled(storage, item.id, item.version)
    return
  }
  if (typeof item.file !== 'string' || item.file === '') {
    throw new MarketError(`「${item.name}」缺 file 字段`, 'MARKET_SHAPE_INVALID')
  }
  const document = await fetchDocument(`marketplace/${item.file}`, storage)
  if (item.kind === 'plugin') {
    await installers.installPlugin(document)
  } else {
    await installers.installPreset(document)
  }
  await noteInstalled(storage, item.id, item.version)
}
