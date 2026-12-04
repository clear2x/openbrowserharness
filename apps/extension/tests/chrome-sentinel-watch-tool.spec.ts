/**
 * The sentinel watch-management tools (`sentinel_watch` / `sentinel_targets`
 * / `sentinel_unwatch`): registration, the roster persistence contract (the
 * same `dsh-sentinel-targets` store the panel's RPC writes), the
 * exec-agent session binding, argument normalization, and the
 * list/remove paths — over a memory storage double.
 *
 * @module chrome-sentinel-watch-tool.spec
 */
import { describe, expect, it } from 'vitest'
import { registerSentinelWatchTools } from '../src/offscreen/chrome-sentinel-tool.ts'
import { SENTINEL_TARGETS_KEY } from '../src/offscreen/watch-sentinel.ts'
import type { SentinelTarget } from '../src/offscreen/watch-sentinel.ts'

/** A memory chrome.storage double matching the real face: keys array in, record map out; set takes a record. */
function memoryStore(): {
  storageGet: (keys: string[]) => Promise<Record<string, unknown>>
  storageSet: (record: Record<string, unknown>) => Promise<void>
  dump: () => Record<string, unknown>
} {
  const backing = new Map<string, unknown>()
  return {
    storageGet: async keys => Object.fromEntries(keys.map(key => [key, backing.get(key)])),
    storageSet: async (record) => { for (const [key, value] of Object.entries(record)) backing.set(key, value) },
    dump: () => Object.fromEntries(backing),
  }
}

interface RegisteredTool {
  name: string
  execute(args: unknown, exec: { agent?: { id: string } }): Promise<unknown>
}

/** A registry double capturing what register() was handed, by tool name. */
function fakeRegistry(): { register(tool: unknown): void; byName(name: string): RegisteredTool } {
  const byName = new Map<string, RegisteredTool>()
  return {
    register: (tool: unknown) => {
      const named = tool as RegisteredTool & { name: string }
      byName.set(named.name, named)
    },
    byName: (name) => {
      const tool = byName.get(name)
      if (tool === undefined) throw new Error(`tool not registered: ${name}`)
      return tool
    },
  }
}

const AGENT = { agent: { id: 'session-watch' } }

describe('sentinel watch-management tools', () => {
  it('registers the three management tools alongside sentinel_check', () => {
    const registry = fakeRegistry()
    registerSentinelWatchTools(registry, memoryStore())
    expect(registry.byName('sentinel_watch').name).toBe('sentinel_watch')
    expect(registry.byName('sentinel_targets').name).toBe('sentinel_targets')
    expect(registry.byName('sentinel_unwatch').name).toBe('sentinel_unwatch')
  })

  it('persists a watch target bound to the calling session', async () => {
    const store = memoryStore()
    const registry = fakeRegistry()
    registerSentinelWatchTools(registry, store)
    const value = await registry.byName('sentinel_watch').execute({
      url: 'http://127.0.0.1:8797/index.html',
      question: '页面是否出现急拉/跳水/涨停等异动？',
      name: '示范科技分时图',
      intervalSec: '15',
      mode: 'text',
    }, AGENT) as { ok: boolean; targets: Array<{ id: string; sessionId: string; intervalSec: number; mode: string }> }
    expect(value.ok).toBe(true)
    expect(value.targets[0]?.sessionId).toBe('session-watch')
    expect(value.targets[0]?.intervalSec).toBe(15)
    expect(value.targets[0]?.mode).toBe('text')
    const persisted = store.dump()[SENTINEL_TARGETS_KEY] as SentinelTarget[]
    expect(persisted).toHaveLength(1)
    expect(persisted[0]?.question).toContain('急拉')
    expect(persisted[0]?.enabled).toBe(true)
  })

  it('normalizes defaults: visual mode, reload string, clamped interval, url re-watch updates in place', async () => {
    const store = memoryStore()
    const registry = fakeRegistry()
    registerSentinelWatchTools(registry, store)
    const watch = registry.byName('sentinel_watch')
    await watch.execute({ url: 'http://a.example/chart', mode: 'visual', reload: 'true', intervalSec: '3' }, AGENT)
    await watch.execute({ url: 'http://a.example/chart', question: '改口径：是否放量突破？' }, AGENT)
    const persisted = store.dump()[SENTINEL_TARGETS_KEY] as SentinelTarget[]
    expect(persisted).toHaveLength(1)
    expect(persisted[0]?.mode).toBe('visual')
    expect(persisted[0]?.reload).toBe(true)
    expect(persisted[0]?.intervalSec).toBe(30) // 非法间隔回落默认 30（不再钳到下限）
    expect(persisted[0]?.question).toContain('放量突破')
  })

  it('rejects a bad url and a call outside any session', async () => {
    const registry = fakeRegistry()
    registerSentinelWatchTools(registry, memoryStore())
    const watch = registry.byName('sentinel_watch')
    const badUrl = await watch.execute({ url: 'not-a-url' }, AGENT) as { ok: boolean; error: string }
    expect(badUrl.ok).toBe(false)
    const noSession = await watch.execute({ url: 'http://a.example/' }, {}) as { ok: boolean; error: string }
    expect(noSession.ok).toBe(false)
    expect(noSession.error).toBe('missing-session')
  })

  it('lists the roster and removes by url or id', async () => {
    const store = memoryStore()
    const registry = fakeRegistry()
    registerSentinelWatchTools(registry, store)
    const watch = registry.byName('sentinel_watch')
    await watch.execute({ url: 'http://a.example/x', name: 'X 页' }, AGENT)
    await watch.execute({ url: 'http://b.example/y' }, AGENT)

    const listed = await registry.byName('sentinel_targets').execute({}, AGENT) as { ok: boolean; targets: Array<{ url: string }> }
    expect(listed.targets.map(row => row.url)).toEqual(['http://a.example/x', 'http://b.example/y'])

    const removed = await registry.byName('sentinel_unwatch').execute({ url: 'http://a.example/x' }, AGENT) as { ok: boolean; removed?: string }
    expect(removed.ok).toBe(true)
    const afterOne = await registry.byName('sentinel_targets').execute({}, AGENT) as { targets: Array<{ url: string }> }
    expect(afterOne.targets.map(row => row.url)).toEqual(['http://b.example/y'])

    const miss = await registry.byName('sentinel_unwatch').execute({ url: 'http://gone.example/' }, AGENT) as { ok: boolean; error: string }
    expect(miss.ok).toBe(false)
    expect(miss.error).toBe('not-found')
  })

  it('mirrors roster edits to the panel: the persisted shape satisfies the sentinel.list read', async () => {
    const store = memoryStore()
    const registry = fakeRegistry()
    registerSentinelWatchTools(registry, store)
    await registry.byName('sentinel_watch').execute({ url: 'http://a.example/z' }, AGENT)
    // The panel's roster read consumes the same key/shape (storageGet face).
    const stored = await store.storageGet([SENTINEL_TARGETS_KEY])
    const targets = stored[SENTINEL_TARGETS_KEY] as SentinelTarget[]
    expect(targets[0]).toMatchObject({ url: 'http://a.example/z', enabled: true, intervalSec: 30, sessionId: 'session-watch' })
    // The text default is the key's ABSENCE (the engine convention), not a stored value.
    expect(targets[0]?.mode).toBeUndefined()
  })
})
