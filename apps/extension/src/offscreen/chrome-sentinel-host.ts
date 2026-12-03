/**
 * The sentinel tick host: checks run on an offscreen second-timer (primary,
 * supports sub-minute intervals) with the SW's one-minute `dsh-sentinel-tick`
 * alarm forwarded here as the fallback after an offscreen restart. Both lanes
 * run every due target through the watch-sentinel engine (hash pre-filter →
 * local decision → escalation sink); the engine's per-target pacing and
 * in-flight guard keep the lanes from double-running. Split from the engine
 * so the engine stays a pure face for tests.
 * @module chrome-sentinel-host
 */
import type { Context } from '@deepseek-ai/cordis'
import { decideInWorker } from './ai-runtime/worker-bridge.ts'
import { runAllSentinels, sessionSink, type SentinelHost } from './watch-sentinel.ts'
import { storageGet, storageSet } from '../chrome/storage-client.ts'
import { captureTab, pageText, reloadTab } from './page-access.ts'
import { captureVisualFromDataUrl } from './visual-state.ts'

/** Services the host reads: the browser seam. */
export const inject = ['browser'] as const

/** The one alarm name the SW owns; the tick message key it forwards. */
export const SENTINEL_ALARM = 'dsh-sentinel-tick'
export const SENTINEL_TICK_MESSAGE = 'dsh-sentinel-tick'

/** The offscreen tick cadence (ms): targets pace themselves via isDue. */
const TICK_INTERVAL_MS = 5_000

/** Plugin entry: wire the engine host, listen for the SW tick, and run the offscreen timer. */
export function apply(ctx: Context): void {
  const host: SentinelHost = {
    storageGet,
    storageSet,
    provider: () => ctx.browser.provider,
    pageText: async tabId => await pageText(tabId),
    reloadTab: async tabId => await reloadTab(tabId),
    visualState: async tabId => await captureVisualFromDataUrl(await captureTab(tabId)),
    decide: async (stateText, question) => await decideInWorker(stateText, question) as {
      answerProb: number
      escalateProb: number
      latencyMs: number
    },
    deliver: sessionSink(ctx),
  }
  let running = false
  const tick = (): void => {
    if (running) return
    running = true
    void runAllSentinels(host).finally(() => {
      running = false
    })
  }
  chrome.runtime.onMessage.addListener((message: unknown) => {
    const kind = (message as { k?: unknown } | null)?.k
    if (kind !== SENTINEL_TICK_MESSAGE) return
    tick()
  })
  // Primary lane: the offscreen document is long-lived, so a plain timer
  // reaches sub-minute intervals the SW alarm cannot.
  const timer = setInterval(tick, TICK_INTERVAL_MS)
  ctx.effect(() => () => {
    clearInterval(timer)
  })
}
