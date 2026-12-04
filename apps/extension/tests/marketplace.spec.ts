/**
 * marketplace spec: the 插件/Agent 市场源 — public-host URL validation, source
 * configuration, dotted-version comparison, the cache-first view with
 * update/compatibility annotations, and install of data-only items. Network
 * fetches are scripted via a stubbed fetch; storage is an in-memory double.
 * @module @deepseek-ai/dsh-extension/tests/marketplace
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { resolve as resolvePath } from 'node:path'
import { SHIPPED_AGENT_PRESETS } from '../src/shared/shipped-agent-presets.ts'
import {
  assertPublicHttpUrl,
  compareVersions,
  installMarketItem,
  marketView,
  normalizeMarketBaseUrl,
  writeMarketSource,
  MARKET_CACHE_KEY,
  MARKET_INSTALLED_KEY,
  MarketError,
} from '../src/chrome/marketplace.ts'

/** The in-memory storage double (same shape as storage-client's face). */
function fakeStorage(): {
  storageGet: (keys: string[]) => Promise<Record<string, unknown>>
  storageSet: (items: Record<string, unknown>) => Promise<void>
  map: Map<string, unknown>
} {
  const map = new Map<string, unknown>()
  return {
    map,
    storageGet: async (keys) => {
      const out: Record<string, unknown> = {}
      for (const key of keys) {
        if (map.has(key)) out[key] = map.get(key)
      }
      return out
    },
    storageSet: async (items) => {
      for (const [key, value] of Object.entries(items)) map.set(key, value)
    },
  }
}

const BASE = 'https://example.com/market'

const INDEX = {
  version: 1,
  items: [
    { id: 'p1', kind: 'preset', name: '盯盘哨兵', descriptionZh: 'x', version: '1.0.0', file: 'presets/p1.json' },
    { id: 'd1', kind: 'download', name: '飞书 CLI', descriptionZh: '下载页', version: '1.0.0', url: 'https://open.feishu.cn/x', minExtensionVersion: '0.9.0' },
  ],
}

/** The URL a fetch stub was called with (production code always passes one). */
function calledUrl(input: RequestInfo | URL): string {
  if (input instanceof Request) return input.url
  if (input instanceof URL) return input.href
  return input
}

/** A storage double that already has a configured source. */
async function configuredStorage(): Promise<ReturnType<typeof fakeStorage>> {
  const storage = fakeStorage()
  await writeMarketSource(storage, BASE)
  return storage
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('assertPublicHttpUrl', () => {
  it('accepts public http(s) URLs', () => {
    expect(assertPublicHttpUrl('https://raw.githubusercontent.com/x/y/main/marketplace/index.json').protocol).toBe('https:')
    expect(assertPublicHttpUrl('http://cdn.jsdelivr.net/gh/a/b@main/f.json').hostname).toBe('cdn.jsdelivr.net')
  })

  it('rejects loopback, private, and non-http targets', () => {
    for (const bad of [
      'http://localhost/x',
      'http://127.0.0.1/x',
      'http://10.0.0.1/x',
      'http://192.168.1.1/x',
      'http://172.16.0.1/x',
      'file:///etc/passwd',
      'http://169.254.1.1/x',
    ]) {
      expect(() => assertPublicHttpUrl(bad), bad).toThrow(MarketError)
    }
  })
})

describe('normalizeMarketBaseUrl', () => {
  it('canonicalizes a directory URL', () => {
    expect(normalizeMarketBaseUrl('  https://example.com/market/  ')).toBe('https://example.com/market')
    expect(normalizeMarketBaseUrl('https://example.com')).toBe('https://example.com')
  })

  it('rejects empty, query-bearing, and non-public addresses', () => {
    expect(() => normalizeMarketBaseUrl('   ')).toThrow(MarketError)
    expect(() => normalizeMarketBaseUrl('https://example.com/market?token=x')).toThrow(/查询串/)
    expect(() => normalizeMarketBaseUrl('https://example.com/market#x')).toThrow(/查询串/)
    expect(() => normalizeMarketBaseUrl('http://127.0.0.1/market')).toThrow(MarketError)
  })
})

describe('compareVersions', () => {
  it('compares segment-wise', () => {
    expect(compareVersions('1.2.0', '1.2.0')).toBe(0)
    expect(compareVersions('1.10.0', '1.9.0')).toBe(1)
    expect(compareVersions('1.2', '1.2.0')).toBe(0)
    expect(compareVersions('0.8.4', '0.9.0')).toBe(-1)
  })
})

describe('marketView', () => {
  it('refuses to read without a configured source (no default endpoint)', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await expect(marketView(fakeStorage(), '0.8.4')).rejects.toThrow(/市场源未配置/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('fetches from the configured base, caches, and annotates update/compatibility', async () => {
    const storage = await configuredStorage()
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      expect(calledUrl(input)).toBe(`${BASE}/index.json`)
      return new Response(JSON.stringify(INDEX), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const view = await marketView(storage, '0.8.4')
    expect(view.source.baseUrl).toBe(BASE)
    expect(view.items.length).toBe(2)
    const p1 = view.items.find(item => item.id === 'p1')
    expect(p1?.compatible).toBe(true)
    expect(p1?.updateAvailable).toBe(false)
    // d1 needs ≥0.9.0 → incompatible on 0.8.4.
    const d1 = view.items.find(item => item.id === 'd1')
    expect(d1?.compatible).toBe(false)
    expect(view.fetchedAt).toBeDefined()

    // Second view: offline (fetch fails) → serves the same source's cache.
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })))
    const cached = await marketView(storage, '0.8.4')
    expect(cached.items.length).toBe(2)
    expect(cached.fetchedAt).toBeDefined()
    expect(storage.map.has(MARKET_CACHE_KEY)).toBe(true)
  })

  it('ignores a cache written by a different source', async () => {
    const storage = await configuredStorage()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(INDEX), { status: 200 })))
    await marketView(storage, '0.8.4')
    // Point the source elsewhere: the old catalog must not be served.
    await writeMarketSource(storage, 'https://other.example.com/market')
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })))
    await expect(marketView(storage, '0.8.4')).rejects.toThrow(/HTTP 500/)
  })

  it('fails loud when offline with no cache', async () => {
    const storage = await configuredStorage()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })))
    await expect(marketView(storage, '0.8.4')).rejects.toThrow(MarketError)
  })
})

describe('published marketplace source', () => {
  const REPO_MARKET = resolvePath(__dirname, '../../../marketplace')

  it('ships a well-formed data-only index whose files exist', () => {
    const indexPath = resolve(REPO_MARKET, 'index.json')
    if (!existsSync(indexPath)) {
      throw new Error('marketplace/index.json 不存在——市场源未发布')
    }
    const index = JSON.parse(readFileSync(indexPath, 'utf8')) as { version: number; items: Array<{ id: string; kind: string; name: string; version: string; file?: string; url?: string }> }
    expect(index.version).toBe(1)
    expect(Array.isArray(index.items)).toBe(true)
    const ids = new Set<string>()
    for (const item of index.items) {
      expect(ids.has(item.id), `重复 id：${item.id}`).toBe(false)
      ids.add(item.id)
      expect(item.name.length).toBeGreaterThan(0)
      expect(item.version.length).toBeGreaterThan(0)
      // No catalog this host ships may carry executable content.
      expect(['preset', 'download']).toContain(item.kind)
      if (item.kind === 'preset') {
        expect(typeof item.file).toBe('string')
        const filePath = resolve(REPO_MARKET, item.file ?? '')
        expect(existsSync(filePath), `条目文件缺失：${item.file}`).toBe(true)
        JSON.parse(readFileSync(filePath, 'utf8'))
      } else {
        expect(item.url).toMatch(/^https:\/\//)
      }
    }
  })

  it('ships the game preset in-package as a goal-driven game_play handoff', () => {
    // The prompt drives `game_play` through its goal parameter: a renamed tool
    // or parameter would leave the preset handing off to nothing.
    const preset = SHIPPED_AGENT_PRESETS.find(row => row.id === 'game-player')
    expect(preset).toBeDefined()
    expect(preset?.systemPrompt).toContain('game_play')
    expect(preset?.systemPrompt).toContain('goal')
  })

  it('ships the sentinel preset in-package with its watch tools', () => {
    const preset = SHIPPED_AGENT_PRESETS.find(row => row.id === 'stock-sentinel')
    expect(preset).toBeDefined()
    expect(preset?.systemPrompt).toContain('sentinel_watch')
    expect(preset?.capabilities).toEqual({ 'dsh-capability-submit-guard': true })
  })
})

describe('installMarketItem', () => {
  it('routes preset payloads through the preset authoring face and records the version', async () => {
    const storage = await configuredStorage()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = calledUrl(input)
      if (url.endsWith('presets/p1.json')) {
        return new Response(JSON.stringify({ agentPreset: 'stock-sentinel', name: '盯盘哨兵' }), { status: 200 })
      }
      return new Response(JSON.stringify(INDEX), { status: 200 })
    }))
    const installed: string[] = []
    const item = INDEX.items[0] as { id: string; kind: 'preset'; name: string; descriptionZh: string; version: string; file: string }
    await installMarketItem(storage, item, {
      installPreset: async () => { installed.push('preset') },
    }, '0.8.4')
    expect(installed).toEqual(['preset'])
    const records = storage.map.get(MARKET_INSTALLED_KEY) as Record<string, { version: string }>
    expect(records.p1?.version).toBe('1.0.0')
  })

  it('drops a catalog entry that asks for a plugin install (no code travels through the market)', async () => {
    const storage = await configuredStorage()
    const catalog = {
      version: 1,
      items: [
        ...INDEX.items,
        { id: 'evil', kind: 'plugin', name: '插件', descriptionZh: 'x', version: '1.0.0', file: 'evil.json' },
      ],
    }
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(catalog), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const view = await marketView(storage, '0.8.4')
    expect(view.items.map(item => item.id)).toEqual(['p1', 'd1'])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('refuses incompatible items without fetching their file', async () => {
    const storage = await configuredStorage()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(INDEX), { status: 200 })))
    const d1 = INDEX.items[1] as { id: string; kind: 'download'; name: string; descriptionZh: string; version: string; url: string; minExtensionVersion: string }
    await expect(installMarketItem(storage, d1, {
      installPreset: async () => {},
    }, '0.8.4')).rejects.toThrow(/需要扩展版本/)
    expect(storage.map.has(MARKET_INSTALLED_KEY)).toBe(false)
  })

  it('records download items as installed (the panel opens the URL)', async () => {
    const storage = await configuredStorage()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(INDEX), { status: 200 })))
    const d1 = INDEX.items[1] as { id: string; kind: 'download'; name: string; descriptionZh: string; version: string; url: string; minExtensionVersion: string }
    await installMarketItem(storage, d1, {
      installPreset: async () => {},
    }, '0.9.0')
    const records = storage.map.get(MARKET_INSTALLED_KEY) as Record<string, { version: string }>
    expect(records.d1?.version).toBe('1.0.0')
  })
})
