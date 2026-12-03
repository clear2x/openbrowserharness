/**
 * The sentinel tick host: the SW fires a one-minute `dsh-sentinel-tick`
 * alarm and forwards it here as a runtime message; this plugin runs every
 * due target through the watch-sentinel engine (hash pre-filter → local
 * decision → escalation sink). Split from the engine so the engine stays a
 * pure face for tests.
 * @module chrome-sentinel-host
 */
import type { Context } from '@deepseek-ai/cordis'
import { decideInWorker } from './ai-runtime/worker-bridge.ts'
import { runAllSentinels, sessionSink, type SentinelHost } from './watch-sentinel.ts'
import { storageGet, storageSet } from '../chrome/storage-client.ts'
import { pageText, captureTab } from './page-access.ts'
import { captureVisualFromDataUrl } from './visual-state.ts'

/** Services the host reads: the browser seam. */
export const inject = ['browser'] as const

/** The one alarm name the SW owns; the tick message key it forwards. */
export const SENTINEL_ALARM = 'dsh-sentinel-tick'
export const SENTINEL_TICK_MESSAGE = 'dsh-sentinel-tick'

/** Plugin entry: wire the engine host and listen for the tick. */
export function apply(ctx: Context): void {
  const host: SentinelHost = {
    storageGet,
    storageSet,
    provider: () => ctx.browser.provider,
    pageText: async tabId => await pageText(tabId),
    visualState: async tabId => await captureVisualFromDataUrl(await captureTab(tabId)),
    decide: async (stateText, question) => await decideInWorker(stateText, question) as {
      answerProb: number
      escalateProb: number
      latencyMs: number
    },
    deliver: sessionSink(ctx),
  }
  let running = false
  chrome.runtime.onMessage.addListener((message: unknown) => {
    const kind = (message as { k?: unknown } | null)?.k
    if (kind !== SENTINEL_TICK_MESSAGE || running) return
    running = true
    void runAllSentinels(host).finally(() => {
      running = false
    })
  })
}
