/**
 * The residency policy for the on-device AI worker, as a pure planner: given
 * the worker's resident stacks, the enforced budget, and the idle span, it
 * answers which models to unload and why. The manager's watchdog executes the
 * plan; keeping the decision here keeps it unit-testable without timers or a
 * live worker.
 *
 * @module ai-runtime/memory-policy
 */
import type { AiLocalEvictionReason, AiLocalWorkerResident } from './types.ts'

/** The watchdog's enforced limits (all three are validated module config). */
export interface MemoryPolicyConfig {
  /** A model unused for this long is unloaded on the next sweep (ms). */
  idleUnloadMs: number
  /** Total resident weight bytes above which LRU eviction kicks in. */
  residentBudgetBytes: number
  /** How often the manager sweeps (ms). */
  checkIntervalMs: number
}

/** One planned unload: the model and why the policy picked it. */
export interface EvictionDecision {
  modelId: string
  reason: AiLocalEvictionReason
}

/**
 * Plan one sweep. Least-recently-used first: a model idle past
 * `idleUnloadMs` leaves with the `idle` reason; once the remaining total
 * exceeds `residentBudgetBytes`, still-warm models leave with the `budget`
 * reason until the estimate fits again. The most recently used stack is only
 * evicted when it alone cannot fit the budget — there is no smaller
 * resident set than that.
 * @param models - the worker's resident stacks.
 * @param config - the enforced limits.
 * @param now - the sweep's epoch ms.
 * @returns the unload plan, oldest use first.
 */
export function planEvictions(
  models: readonly AiLocalWorkerResident[],
  config: MemoryPolicyConfig,
  now: number,
): EvictionDecision[] {
  const byOldestUse = [...models].sort((a, b) => a.lastUsedAt - b.lastUsedAt)
  let total = models.reduce((sum, model) => sum + model.bytes, 0)
  const plan: EvictionDecision[] = []
  for (const model of byOldestUse) {
    if (now - model.lastUsedAt > config.idleUnloadMs) {
      plan.push({ modelId: model.modelId, reason: 'idle' })
      total -= model.bytes
      continue
    }
    if (total > config.residentBudgetBytes) {
      plan.push({ modelId: model.modelId, reason: 'budget' })
      total -= model.bytes
    }
  }
  return plan
}
