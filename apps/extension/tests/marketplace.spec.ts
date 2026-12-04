/**
 * marketplace spec: the 插件/Agent 市场源 — public-host URL validation,
 * dotted-version comparison, the cache-first view with update/compatibility
 * annotations, and install through the authoring faces. Network fetches are
 * scripted via a stubbed fetch; storage is an in-memory double.
 * @module @deepseek-ai/dsh-extension/tests/marketplace
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { resolve as resolvePath } from 'node:path'
import {
  assertPublicHttpUrl,
  compareVersions,
  installMarketItem,
  marketView,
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

const INDEX = {
  version: 1,
  items: [
    { id: 'p1', kind: 'preset', name: '盯盘哨兵', descriptionZh: 'x', version: '1.0.0', file: 'presets/p1.json' },
    { id: 'd1', kind: 'download', name: '飞书 CLI', descriptionZh: '下载页', version: '1.0.0', url: 'https://open.feishu.cn/x', minExtensionVersion: '0.9.0' },
  ],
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

describe('compareVersions', () => {
  it('compares segment-wise', () => {
    expect(compareVersions('1.2.0', '1.2.0')).toBe(0)
    expect(compareVersions('1.10.0', '1.9.0')).toBe(1)
    expect(compareVersions('1.2', '1.2.0')).toBe(0)
    expect(compareVersions('0.8.4', '0.9.0')).toBe(-1)
  })
})

describe('marketView', () => {
  it('fetches, caches, and annotates update/compatibility', async () => {
    const storage = fakeStorage()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(INDEX), { status: 200 })))
    const view = await marketView(storage, '0.8.4')
    expect(view.items.length).toBe(2)
    const p1 = view.items.find(item => item.id === 'p1')
    expect(p1?.compatible).toBe(true)
    expect(p1?.updateAvailable).toBe(false)
    // d1 needs ≥0.9.0 → incompatible on 0.8.4.
    const d1 = view.items.find(item => item.id === 'd1')
    expect(d1?.compatible).toBe(false)
    expect(view.fetchedAt).toBeDefined()

    // Second view: offline (fetch fails) → serves the cache.
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })))
    const cached = await marketView(storage, '0.8.4')
    expect(cached.items.length).toBe(2)
    expect(cached.fetchedAt).toBeDefined()
    expect(storage.map.has(MARKET_CACHE_KEY)).toBe(true)
  })

  it('fails loud when offline with no cache', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })))
    await expect(marketView(fakeStorage(), '0.8.4')).rejects.toThrow(MarketError)
  })
})

describe('published marketplace source', () => {
  const REPO_MARKET = resolvePath(__dirname, '../../../marketplace')

  it('ships a well-formed index whose preset files exist', () => {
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
      if (item.kind === 'preset' || item.kind === 'plugin') {
        expect(typeof item.file).toBe('string')
        const filePath = resolve(REPO_MARKET, item.file ?? '')
        expect(existsSync(filePath), `条目文件缺失：${item.file}`).toBe(true)
        JSON.parse(readFileSync(filePath, 'utf8'))
      } else if (item.kind === 'download') {
        expect(item.url).toMatch(/^https:\/\//)
      }
    }
  })

  it('ships the game preset as a goal-driven game_play handoff', () => {
    // The prompt drives `game_play` through its goal parameter: a renamed tool
    // or parameter would leave the preset handing off to nothing.
    const preset = JSON.parse(readFileSync(resolve(REPO_MARKET, 'presets/game-player.json'), 'utf8')) as { agentPreset: string; systemPrompt: string }
    expect(preset.agentPreset).toBe('game-player')
    expect(preset.systemPrompt).toContain('game_play')
    expect(preset.systemPrompt).toContain('goal')
  })
})

describe('installMarketItem', () => {
  it('routes plugin/preset payloads through the authoring faces and records the version', async () => {
    const storage = fakeStorage()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('presets/p1.json')) {
        return new Response(JSON.stringify({ agentPreset: 'stock-sentinel', name: '盯盘哨兵' }), { status: 200 })
      }
      return new Response(JSON.stringify(INDEX), { status: 200 })
    }))
    const installed: string[] = []
    const item = INDEX.items[0] as { id: string; kind: 'preset'; name: string; descriptionZh: string; version: string; file: string }
    await installMarketItem(storage, item, {
      installPlugin: async () => { installed.push('plugin') },
      installPreset: async () => { installed.push('preset') },
    }, '0.8.4')
    expect(installed).toEqual(['preset'])
    const records = storage.map.get(MARKET_INSTALLED_KEY) as Record<string, { version: string }>
    expect(records.p1?.version).toBe('1.0.0')
  })

  it('refuses incompatible items without fetching their file', async () => {
    const storage = fakeStorage()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(INDEX), { status: 200 })))
    const d1 = INDEX.items[1] as { id: string; kind: 'download'; name: string; descriptionZh: string; version: string; url: string; minExtensionVersion: string }
    await expect(installMarketItem(storage, d1, {
      installPlugin: async () => {},
      installPreset: async () => {},
    }, '0.8.4')).rejects.toThrow(/需要扩展版本/)
    expect(storage.map.has(MARKET_INSTALLED_KEY)).toBe(false)
  })

  it('records download items as installed (the panel opens the URL)', async () => {
    const storage = fakeStorage()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(INDEX), { status: 200 })))
    const d1 = INDEX.items[1] as { id: string; kind: 'download'; name: string; descriptionZh: string; version: string; url: string; minExtensionVersion: string }
    await installMarketItem(storage, d1, {
      installPlugin: async () => {},
      installPreset: async () => {},
    }, '0.9.0')
    const records = storage.map.get(MARKET_INSTALLED_KEY) as Record<string, { version: string }>
    expect(records.d1?.version).toBe('1.0.0')
  })
})
