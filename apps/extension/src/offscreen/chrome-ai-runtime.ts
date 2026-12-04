/**
 * `chrome-ai-runtime`: the on-device AI runtime service (`ctx.aiLocal`) —
 * the model catalog with its hard 1 GiB ceiling, the device-tier probe
 * (WebGPU real vs SwiftShader fallback vs missing, built-in Gemini Nano),
 * and the per-model lifecycle state over the extension's OPFS world. The
 * inference engines themselves land with each capability batch (OCR, caption,
 * ASR, embeddings) on top of this face; nothing here loads a model yet.
 *
 * @module chrome-ai-runtime
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { AiLocalManager } from './ai-runtime/manager.ts'
import type { AiLocalWatchdogOptions } from './ai-runtime/manager.ts'

/** Plugin config: the memory watchdog's enforced limits. */
export interface Config {
  /** Idle span before the watchdog unloads a warm model (ms, default 300000). */
  idleUnloadMs?: number
  /** Total resident weight budget the watchdog enforces by LRU eviction (bytes, default 1610612736). */
  residentBudgetBytes?: number
  /** Watchdog sweep interval (ms, default 30000). */
  evictionIntervalMs?: number
}

/** Schemastery config with defaults; limits are validated again in the manager. */
export const Config: z<Config> = z.object({
  idleUnloadMs: z.number().min(30_000).default(300_000),
  residentBudgetBytes: z.number().min(268_435_456).default(1_610_612_736),
  evictionIntervalMs: z.number().min(10_000).default(30_000),
})

/** The module reads the OPFS fs seam for the lifecycle state file. */
export const inject = ['fs'] as const

/**
 * Mount the manager on the context. Catalog validation runs here, so a
 * size-budget violation fails the composition loudly at boot.
 * @param ctx - the cordis context.
 * @param config - the memory watchdog's enforced limits.
 */
export function apply(ctx: Context, config: Config): void {
  // exactOptionalPropertyTypes: an absent config key must not become an
  // explicit `undefined` on the options object.
  const watchdog: AiLocalWatchdogOptions = {
    ...(config.idleUnloadMs === undefined ? {} : { idleUnloadMs: config.idleUnloadMs }),
    ...(config.residentBudgetBytes === undefined ? {} : { residentBudgetBytes: config.residentBudgetBytes }),
    ...(config.evictionIntervalMs === undefined ? {} : { checkIntervalMs: config.evictionIntervalMs }),
  }
  const manager = new AiLocalManager(ctx, ctx.fs, undefined, undefined, undefined, undefined, watchdog)
  // Reconcile disk/cache truth and probe WebGPU once at boot so the dynamic
  // system-prompt context knows which local models are already ready before
  // the user ever opens the services panel.
  ctx.effect(() => {
    void manager.catalog({ reconcile: true }).catch(() => undefined)
    return () => undefined
  }, 'ai-local boot reconcile')
  // The residency watchdog lives with the manager's fiber: idle and
  // budget-breaking stacks unload for as long as the module is active.
  ctx.effect(() => manager.startMemoryWatchdog(), 'ai-local memory watchdog')
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The on-device AI runtime: catalog view, device probe, lifecycle state. */
    aiLocal: AiLocalManager
  }
}
