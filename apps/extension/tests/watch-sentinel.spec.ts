/**
 * watch-sentinel spec: the scheduled page-watching engine — roster/history
 * storage roundtrip, the tick pacing gate, the content-hash pre-filter, the
 * escalation decision with its cooldown, and the session-inbox sink's
 * steer/followup pick. Every face is a fake; no chrome and no worker.
 * @module @deepseek-ai/dsh-extension/tests/watch-sentinel
 */
import { describe, expect, it } from 'vitest'
import {
  isDue,
  listHistory,
  listTargets,
  resetSentinelRuntime,
  runSentinelCheck,
  saveTargets,
  sessionSink,
} from '../src/offscreen/watch-sentinel.ts'
import type { SentinelHost, SentinelTarget } from '../src/offscreen/watch-sentinel.ts'

/** One mutable chrome.storage double + provider/decide/deliver recorder. */
function fakeHost(options?: { text?: string; answerProb?: number; escalateProb?: number }): {
  host: SentinelHost
  storage: Map<string, unknown>
  pageTextCalls: number[]
  openedUrls: string[]
  closedTabIds: number[]
  delivered: Array<{ sessionId: string; evidence: string; status: string }>
} {
  const storage = new Map<string, unknown>()
  const pageTextCalls: number[] = []
  const openedUrls: string[] = []
  const closedTabIds: number[] = []
  const delivered: Array<{ sessionId: string; evidence: string; status: string }> = []
  const host: SentinelHost = {
    storageGet: async (keys) => {
      const out: Record<string, unknown> = {}
      for (const key of keys) {
        if (storage.has(key)) out[key] = storage.get(key)
      }
      return out
    },
    storageSet: async (items) => {
      for (const [key, value] of Object.entries(items)) storage.set(key, value)
    },
    provider: () => ({
      tabs: async () => [],
      openTab: async (url) => {
        openedUrls.push(url)
        return { tabId: 42 }
      },
      closeTab: async (tabId) => {
        closedTabIds.push(tabId)
      },
    }),
    reloadTab: async () => {},
    pageText: async (tabId) => {
      pageTextCalls.push(tabId)
      return options?.text ?? '页面快照：价格 ¥299'
    },
    decide: async () => ({
      answerProb: options?.answerProb ?? 0.99,
      escalateProb: options?.escalateProb ?? 0.0,
      latencyMs: 12,
    }),
    deliver: async (target, outcome, evidence) => {
      delivered.push({ sessionId: target.sessionId, evidence, status: outcome.status })
    },
  }
  return { host, storage, pageTextCalls, openedUrls, closedTabIds, delivered }
}

const TARGET: SentinelTarget = {
  id: 's1',
  name: '自选股',
  url: 'https://quote.example/stock/1',
  question: '有异动吗？',
  intervalSec: 300,
  sessionId: 'session-main',
  enabled: true,
}

describe('roster + history storage', () => {
  it('round-trips targets and treats absent storage as empty', async () => {
    const env = fakeHost()
    await expect(listTargets(env.host)).resolves.toEqual([])
    await saveTargets(env.host, [TARGET])
    await expect(listTargets(env.host)).resolves.toEqual([TARGET])
    await expect(listHistory(env.host)).resolves.toEqual([])
  })
})

describe('tick pacing', () => {
  it('is due when never checked and not before the interval elapses', async () => {
    const now = Date.now()
    expect(isDue(TARGET, now)).toBe(true)
    const env = fakeHost()
    await runSentinelCheck(env.host, TARGET)
    // Immediately after a check the target is not due (interval 300 s).
    expect(isDue(TARGET, Date.now())).toBe(false)
    expect(isDue(TARGET, now + 301_000)).toBe(true)
  })
})

describe('runSentinelCheck', () => {
  it('escalates the first sighting, then reports quiet-hash when unchanged', async () => {
    resetSentinelRuntime()
    const env = fakeHost()
    // First sight: no baseline hash → changed by definition → escalates
    // (product default: any change escalates, cooldown-bounded).
    const first = await runSentinelCheck(env.host, TARGET)
    expect(first.status).toBe('escalated')
    expect(env.delivered.length).toBe(1)
    const second = await runSentinelCheck(env.host, TARGET)
    expect(second.status).toBe('quiet-hash')
    expect(second.detail).toContain('无变化')
    expect(env.pageTextCalls).toEqual([42, 42])
    // The opened background tab was closed again.
    expect(env.closedTabIds).toEqual([42, 42])
  })

  it('escalates any changed page and records history', async () => {
    resetSentinelRuntime()
    const env = fakeHost()
    await runSentinelCheck(env.host, TARGET)
    // A fresh runtime (the cooldown is in-memory, per target): the changed
    // page escalates again regardless of the model's answer prior.
    resetSentinelRuntime()
    const envChanged = fakeHost({ text: '页面快照：价格 ¥199（原价 ¥299）' })
    const outcome = await runSentinelCheck(envChanged.host, TARGET)
    expect(outcome.status).toBe('escalated')
    expect(outcome.answerProb).toBeDefined()
    const history = await listHistory(envChanged.host)
    const row = history[0]
    expect(row?.targetName).toBe('自选股')
    expect(row?.status).toBe('escalated')
    // The escalation evidence names the target and the local probabilities.
    expect(envChanged.delivered[0]?.evidence).toContain('自选股')
    expect(envChanged.delivered[0]?.evidence).toContain('answer=')
    expect(envChanged.delivered[0]?.sessionId).toBe('session-main')
  })

  // Per-target cooldown: an escalated target stays quiet for 10 minutes.
  it('stays inside the escalation cooldown after an escalation', async () => {
    resetSentinelRuntime()
    const env = fakeHost({ escalateProb: 0.6 })
    const first = await runSentinelCheck(env.host, TARGET)
    expect(first.status).toBe('escalated')
    const second = fakeHost({ text: '页面快照：价格 ¥188', escalateProb: 0.6 })
    const outcome = await runSentinelCheck(second.host, TARGET)
    expect(outcome.status).toBe('quiet-decision')
    expect(outcome.detail).toContain('冷却期')
    expect(second.delivered.length).toBe(0)
  })

  it('escalates immediately when the model abstains (high escalate prob)', async () => {
    resetSentinelRuntime()
    const env = fakeHost({ escalateProb: 0.6 })
    const outcome = await runSentinelCheck(env.host, TARGET)
    expect(outcome.status).toBe('escalated')
    expect(outcome.escalateProb).toBe(0.6)
  })

  it('records an error outcome when the page read fails', async () => {
    resetSentinelRuntime()
    const env = fakeHost()
    env.host.pageText = async () => { throw new Error('标签页打不开') }
    const outcome = await runSentinelCheck(env.host, TARGET)
    expect(outcome.status).toBe('error')
    expect(outcome.detail).toContain('标签页打不开')
    const history = await listHistory(env.host)
    expect(history[0]?.status).toBe('error')
  })
})

describe('sessionSink', () => {
  it('steers a running agent and follows up an idle one', async () => {
    const steered: string[] = []
    const followed: string[] = []
    const ctx = {
      agents: {
        get: (id: string) => id === 'session-live'
          ? {
            status: 'running',
            steer: (message: { content: Array<{ text?: string }> }) => { steered.push(message.content[0]?.text ?? '') },
            followup: (message: { content: Array<{ text?: string }> }) => { followed.push(message.content[0]?.text ?? '') },
          }
          : undefined,
        resume: async ({ resumeSessionId }: { resumeSessionId: string }) => ({
          agent: {
            status: 'idle',
            steer: (message: { content: Array<{ text?: string }> }) => { steered.push(message.content[0]?.text ?? '') },
            followup: (message: { content: Array<{ text?: string }> }) => { followed.push(message.content[0]?.text ?? '') },
          },
          // eslint-disable-next-line @typescript-eslint/no-unused-vars
          resumeSessionId,
        }),
      },
    } as never
    const deliver = sessionSink(ctx)
    const target = { ...TARGET, sessionId: 'session-live' }
    await deliver(target, { targetId: target.id, at: 0, status: 'escalated', detail: '' }, '证据文本')
    expect(steered).toEqual(['证据文本'])
    expect(followed).toEqual([])

    const deliverIdle = sessionSink(ctx)
    await deliverIdle({ ...TARGET, sessionId: 'session-cold' }, { targetId: target.id, at: 0, status: 'escalated', detail: '' }, '冷会话证据')
    expect(followed).toEqual(['冷会话证据'])
  })
})

describe('reload mode', () => {
  it('reloads the tab before extracting when the target opts in', async () => {
    resetSentinelRuntime()
    const reloads: number[] = []
    const env = fakeHost()
    env.host.reloadTab = async (tabId) => { reloads.push(tabId) }
    const target = { ...TARGET, reload: true }
    const outcome = await runSentinelCheck(env.host, target)
    expect(outcome.status).toBe('escalated')
    expect(reloads).toEqual([42])
  })

  it('migrates a legacy intervalMin roster on read', async () => {
    const env = fakeHost()
    env.storage.set('dsh-sentinel-targets', [{ ...TARGET, intervalMin: 2, intervalSec: undefined }])
    const targets = await listTargets(env.host)
    expect(targets[0]?.intervalSec).toBe(120)
  })
})
