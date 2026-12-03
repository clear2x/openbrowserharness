/**
 * background/agent-tab-group: agent-opened tabs collect into one labeled
 * Chrome tab group. The group id survives SW restarts via
 * chrome.storage.session; a stale group falls back to a fresh one; any
 * failure stays silent so the underlying tab operation always proceeds.
 * @module @deepseek-ai/dsh-extension/tests/agent-tab-group
 */
import { describe, expect, it, vi } from 'vitest'

interface GroupRow {
  windowId: number
  title: string
  color: string
}

/** Mutable fake of the chrome APIs the group module touches. */
function installChromeDouble(): {
  storage: Map<string, unknown>
  groups: Map<number, GroupRow>
  groupCalls: Array<{ tabIds: number[]; groupId?: number }>
} {
  const storage = new Map<string, unknown>()
  const groups = new Map<number, GroupRow>()
  const groupCalls: Array<{ tabIds: number[]; groupId?: number }> = []
  let nextGroupId = 100
  const chromeAny = globalThis as { chrome?: unknown }
  chromeAny.chrome = {
    tabs: {
      get: async (tabId: number) => ({ id: tabId, windowId: 3 }),
      group: async (options: { tabIds: number[]; groupId?: number }) => {
        groupCalls.push(options)
        if (options.groupId !== undefined) {
          if (!groups.has(options.groupId)) throw new Error('no such group')
          return options.groupId
        }
        const groupId = nextGroupId
        nextGroupId += 1
        groups.set(groupId, { windowId: 3, title: '', color: '' })
        return groupId
      },
    },
    tabGroups: {
      get: async (groupId: number) => {
        const group = groups.get(groupId)
        if (group === undefined) throw new Error('no such group')
        return group
      },
      update: async (groupId: number, props: { title: string; color: string }) => {
        const group = groups.get(groupId)
        if (group === undefined) throw new Error('no such group')
        Object.assign(group, props)
        return group
      },
    },
    storage: {
      session: {
        get: async (key: string) => (storage.has(key) ? { [key]: storage.get(key) } : {}),
        set: async (items: Record<string, unknown>) => {
          for (const [key, value] of Object.entries(items)) storage.set(key, value)
        },
        remove: async (key: string) => {
          storage.delete(key)
        },
      },
    },
  }
  return { storage, groups, groupCalls }
}

/** Boot a fresh module instance against a fresh chrome double. */
async function boot() {
  const double = installChromeDouble()
  vi.resetModules()
  const { groupAgentTab } = await import('../src/background/agent-tab-group.ts')
  return { ...double, groupAgentTab }
}

/** Re-import the module against an EXISTING double (same browser, SW restart). */
async function rebootInto(double: ReturnType<typeof installChromeDouble>) {
  vi.resetModules()
  const { groupAgentTab } = await import('../src/background/agent-tab-group.ts')
  return { ...double, groupAgentTab }
}

describe('groupAgentTab', () => {
  it('creates a titled group for the first tab and reuses it for the next', async () => {
    const env = await boot()
    await env.groupAgentTab(1)
    // Creation path: tabs.group ran without a groupId, then got titled.
    expect(env.groupCalls[0]).toMatchObject({ tabIds: [1] })
    expect(env.groupCalls[0]?.groupId).toBeUndefined()
    const created = Number(env.groups.keys().next().value)
    expect(created).toBeGreaterThan(0)
    expect(env.groups.get(created)).toMatchObject({ title: 'Agent', color: 'blue' })

    await env.groupAgentTab(2)
    expect(env.groupCalls[1]).toMatchObject({ tabIds: [2], groupId: created })
  })

  it('reuses the persisted group id across a module reload (SW restart)', async () => {
    const first = await boot()
    await first.groupAgentTab(1)
    const groupId = Number(first.groups.keys().next().value)

    // Fresh module instance, same browser: the second boot reads the
    // persisted id and joins the existing group. The call log is shared
    // across boots, so assert on the newest call.
    const second = await rebootInto(first)
    await second.groupAgentTab(9)
    expect(second.groupCalls.at(-1)).toMatchObject({ tabIds: [9], groupId })
  })

  it('falls back to a fresh group when the cached id is stale', async () => {
    const env = await boot()
    await env.storage.set('dsh-agent-tab-group', { windowId: 3, groupId: 999 })
    await env.groupAgentTab(5)
    expect(env.groupCalls[0]).toMatchObject({ tabIds: [5] })
    expect(env.groupCalls[0]?.groupId).toBeUndefined()
    expect(env.groups.size).toBe(1)
  })

  it('never rejects when the chrome APIs fail', async () => {
    const env = await boot()
    const chromeAny = globalThis as { chrome?: unknown }
    const tabs = (chromeAny.chrome as { tabs?: { group?: (options: { tabIds: number[] }) => Promise<number> } }).tabs
    if (tabs !== undefined) tabs.group = async () => { throw new Error('boom') }
    await expect(env.groupAgentTab(7)).resolves.toBeUndefined()
  })
})
