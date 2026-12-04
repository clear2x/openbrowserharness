/**
 * marketplace: 插件/Agent 市场 — a data-only catalog.
 *
 * The source is user-configured: a base URL serving `index.json` plus the item
 * files it names (a GitHub raw directory, a self-hosted index, anything that
 * speaks the same shape). Nothing in this module executes what it fetches —
 * items are prompt presets and download links. The `plugin` kind 0.8.5 shipped
 * would have compiled a downloaded `code` string in the sandbox page, which
 * MV3's remotely-hosted-code policy forbids, so the kind is gone and any other
 * unknown kind fails closed instead of being installed.
 *
 * Caching: the fetched index and each installed item's version live in
 * chrome.storage.local (`dsh-market-*`), which persists across browser and
 * extension updates; the cache is keyed by the source it came from, so
 * switching sources never shows another catalog's rows. Compatibility: an item
 * may declare `minExtensionVersion`; the installed extension's manifest version
 * is compared and incompatible rows are tagged instead of installed.
 *
 * @module chrome-marketplace
 */

/** The storage keys: the fetched index cache and the installed registry. */
export const MARKET_CACHE_KEY = 'dsh-market-cache'
export const MARKET_INSTALLED_KEY = 'dsh-market-installed'

/** The storage key of the user-configured source ({baseUrl}). */
export const MARKET_SOURCE_KEY = 'dsh-market-source'

/** The relative index path under the configured base URL. */
export const MARKET_INDEX_PATH = 'index.json'

/** A user-configured market source: a base URL whose `index.json` lists the items. */
export interface MarketSource {
  baseUrl: string
}

/** The storage subset the market needs. */
export interface MarketStorage {
  storageGet(keys: string[]): Promise<Record<string, unknown>>
  storageSet(items: Record<string, unknown>): Promise<void>
}

/** One marketplace item as index.json lists it. */
export interface MarketItem {
  id: string
  /** Catalog kinds this host can honor: prompt presets and external download links. */
  kind: 'preset' | 'download'
  name: string
  descriptionZh: string
  /** The item's own semver-ish version (compared against the installed one). */
  version: string
  /** Minimum extension version; older extensions see the row as incompatible. */
  minExtensionVersion?: string
  /** The file path under the market base URL (preset items). */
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

/** A fetch, shape, or install rejection; `code` is what the panel shows. */
export class MarketError extends Error {
  readonly code: 'MARKET_FETCH_FAILED' | 'MARKET_SHAPE_INVALID' | 'MARKET_ITEM_INCOMPATIBLE' | 'MARKET_SOURCE_UNCONFIGURED' | 'MARKET_KIND_UNSUPPORTED'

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

/**
 * Canonicalize a user-typed market base URL: public http(s), no query/hash,
 * no trailing slash (every fetch appends a relative path).
 * @param raw - the address the user typed.
 * @returns the base URL without a trailing slash.
 */
export function normalizeMarketBaseUrl(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') throw new MarketError('市场源地址不能为空', 'MARKET_SHAPE_INVALID')
  const parsed = assertPublicHttpUrl(trimmed)
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new MarketError('市场源地址只填目录，不要带查询串或锚点', 'MARKET_SHAPE_INVALID')
  }
  return parsed.href.replace(/\/+$/, '')
}

/** Read the configured source; absent/corrupt storage means unconfigured. */
export async function readMarketSource(storage: MarketStorage): Promise<MarketSource | undefined> {
  try {
    const stored = await storage.storageGet([MARKET_SOURCE_KEY])
    const value = stored[MARKET_SOURCE_KEY] as Partial<MarketSource> | undefined
    if (typeof value?.baseUrl === 'string' && value.baseUrl !== '') return { baseUrl: value.baseUrl }
  } catch {
    // Unreadable storage is the unconfigured state.
  }
  return undefined
}

/**
 * Persist a source, or clear it when the user enters nothing.
 * @param storage - the storage face.
 * @param raw - the base URL the user typed; empty clears the source.
 * @returns the saved source, or undefined after a clear.
 */
export async function writeMarketSource(storage: MarketStorage, raw: string | null): Promise<MarketSource | undefined> {
  if (raw === null || raw.trim() === '') {
    await storage.storageSet({ [MARKET_SOURCE_KEY]: null })
    return undefined
  }
  const source: MarketSource = { baseUrl: normalizeMarketBaseUrl(raw) }
  await storage.storageSet({ [MARKET_SOURCE_KEY]: source })
  return source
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

/** Fetch one document relative to the configured source (public http(s) only). */
async function fetchDocument(source: MarketSource, path: string): Promise<unknown> {
  const url = assertPublicHttpUrl(`${source.baseUrl}/${path}`)
  let response: Response
  try {
    response = await fetch(url)
  } catch (error: unknown) {
    throw new MarketError(
      `市场文档拉取失败：${error instanceof Error ? error.message : String(error)}`,
      'MARKET_FETCH_FAILED',
    )
  }
  if (!response.ok) throw new MarketError(`市场文档拉取失败：HTTP ${String(response.status)}`, 'MARKET_FETCH_FAILED')
  try {
    return await response.json()
  } catch {
    throw new MarketError('市场文档不是合法 JSON', 'MARKET_SHAPE_INVALID')
  }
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
      return typeof item?.id === 'string' && (item?.kind === 'preset' || item?.kind === 'download')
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
  source: MarketSource
  fetchedAt?: number
  items: Array<MarketItem & { installedVersion?: string; updateAvailable: boolean; compatible: boolean }>
}> {
  const source = await readMarketSource(storage)
  if (source === undefined) {
    throw new MarketError('市场源未配置：先填写一个包含 index.json 的目录地址', 'MARKET_SOURCE_UNCONFIGURED')
  }
  let index: MarketIndex | undefined
  let fetchedAt: number | undefined
  try {
    const stored = await storage.storageGet([MARKET_CACHE_KEY])
    const cached = stored[MARKET_CACHE_KEY] as { fetchedAt?: number; baseUrl?: string; index?: MarketIndex } | undefined
    if (cached?.index !== undefined && cached.baseUrl === source.baseUrl) {
      index = cached.index
      fetchedAt = cached.fetchedAt
    }
  } catch {
    // Cache miss: fetch fresh below.
  }
  try {
    const fresh = parseIndex(await fetchDocument(source, MARKET_INDEX_PATH))
    index = fresh
    fetchedAt = Date.now()
    await storage.storageSet({ [MARKET_CACHE_KEY]: { fetchedAt, baseUrl: source.baseUrl, index: fresh } })
  } catch (error: unknown) {
    // The fetch failed: serve this source's cache when there is one, else fail loud.
    if (index === undefined) throw error
  }
  const records = await installedRecords(storage)
  return {
    source,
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
 * Install one market item. `preset` items fetch their JSON and hand it to the
 * preset authoring face; `download` items only open their URL and need no
 * install. Any other kind is rejected — no catalog may hand this host code.
 * @param storage - the storage face.
 * @param item - the index item to install.
 * @param installers - the preset authoring face.
 * @param extensionVersion - the running extension version (compatibility gate).
 */
export async function installMarketItem(
  storage: MarketStorage,
  item: MarketItem,
  installers: {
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
  if (item.kind !== 'preset') {
    throw new MarketError(`「${item.name}」的类型 ${String((item as { kind: unknown }).kind)} 不受支持：市场只提供预设与下载链接`, 'MARKET_KIND_UNSUPPORTED')
  }
  if (typeof item.file !== 'string' || item.file === '') {
    throw new MarketError(`「${item.name}」缺 file 字段`, 'MARKET_SHAPE_INVALID')
  }
  const source = await readMarketSource(storage)
  if (source === undefined) {
    throw new MarketError('市场源未配置：先填写一个包含 index.json 的目录地址', 'MARKET_SOURCE_UNCONFIGURED')
  }
  const document = await fetchDocument(source, item.file)
  await installers.installPreset(document)
  await noteInstalled(storage, item.id, item.version)
}
