/**
 * The watch-sentinel engine: scheduled page watching with a local-decision
 * first gate. One sentinel target watches one page (extracted text state);
 * on each check the content hash decides whether anything changed at all
 * (unchanged pages never touch the model), a change runs the on-device Laya
 * yes/no decision, and the escalation sink delivers an evidence prompt to
 * the configured session. The sink is a structural face so notification
 * channels (session inbox now, Feishu/webhook later) plug in without
 * touching the engine.
 *
 * @module chrome-watch-sentinel
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Context } from '@deepseek-ai/cordis'
import { recordTrainingSample } from './training-log.ts'
import type { TrainingSample } from './training-log.ts'

/** One watch target the user configured. */
export interface SentinelTarget {
  /** Stable id (crypto random). */
  id: string
  /** Display name (defaults to the URL). */
  name?: string
  /** The page to watch (absolute URL). */
  url: string
  /** The yes/no question the local model answers over the page state. */
  question: string
  /** Check interval in seconds (floor 10; the tick paces each target at this cadence). */
  intervalSec: number
  /** The session that receives escalations (its id). */
  sessionId: string
  enabled: boolean
  /**
   * Reload the page before extracting state: for pages that only change on a
   * fresh load (server-rendered quotes, paginated boards). The check opens
   * with `tabs.reload` and waits for the load to settle first.
   */
  reload?: boolean
  /**
   * The state extraction mode: `text` reads `document.body.innerText`
   * (default); `visual` screenshots the page and reads it with the local
   * OCR (+caption) — chart pages like 分时图 where the numbers live in
   * pixels, not selectable text.
   */
  mode?: 'text' | 'visual'
}

/** The storage key of the target roster. */
export const SENTINEL_TARGETS_KEY = 'dsh-sentinel-targets'

/** The storage key of the check history (newest first, capped). */
export const SENTINEL_HISTORY_KEY = 'dsh-sentinel-history'

/** History row cap (newest kept). */
const HISTORY_CAP = 100

/** Escalation cooldown per target: a changed page escalates at most this often (ms). */
const ESCALATION_COOLDOWN_MS = 10 * 60 * 1000

/**
 * The answer-probability floor for escalation. Product default: ANY content
 * change escalates (the hash gate already decided "something changed"), with
 * the local probabilities attached as evidence for the session model to
 * verify — the zero-shot prior reads answer≈1 on everything, so the model
 * cannot gate reliably until it is fine-tuned on real sentinel data. The
 * per-target cooldown bounds the spam; a stored config
 * `dsh-sentinel-config` may raise this floor later.
 */
const ESCALATE_ANSWER_FLOOR = 0

/** The escalate-action probability that also forces an escalation. */
const ESCALATE_PROB_FLOOR = 0.3

/** Cap of the extracted page state fed to the model (chars). */
const STATE_TEXT_CAP = 4000

/** Outcome of one check. */
export interface SentinelOutcome {
  targetId: string
  /** `quiet-hash` unchanged page; `quiet-decision` changed but judged calm; `escalated`; `error`. */
  status: 'quiet-hash' | 'quiet-decision' | 'escalated' | 'error'
  detail: string
  answerProb?: number
  escalateProb?: number
  at: number
}

/** One history row (an outcome plus the target name for display). */
export interface SentinelHistoryEntry extends SentinelOutcome {
  targetName: string
}

/** Faces the engine needs; the host plugin wires them (structural for tests). */
export interface SentinelHost {
  storageGet(keys: string[]): Promise<Record<string, unknown>>
  storageSet(items: Record<string, unknown>): Promise<void>
  /** The browser provider face (tab open/close only — reads go through pageText). */
  provider(): {
    tabs(): Promise<Array<{ tabId: number; url: string; active?: boolean }>>
    openTab(url: string, opts?: { active?: boolean }): Promise<{ tabId: number }>
    closeTab(tabId: number): Promise<void>
  }
  /** The debugger-free text read (chrome.scripting injection SW-side). */
  pageText(tabId: number): Promise<string>
  /** The visual state channel (captureVisibleTab → OCR/caption) for visual targets. */
  visualState?(tabId: number): Promise<{ ocrLines: string[]; caption?: string; text: string }>
  /** The local yes/no decision (the AI worker's Laya runner). */
  decide(stateText: string, question: string): Promise<{ answerProb: number; escalateProb: number; latencyMs: number }>
  /** The escalation sink: deliver one evidence prompt to a session. */
  deliver(target: SentinelTarget, outcome: SentinelOutcome, evidence: string): Promise<void>
  /** Reload the target tab and wait for its load to settle (reload targets). */
  reloadTab(tabId: number): Promise<void>
}

/** Stored per-target runtime state (last hash, cooldown, pacing). */
interface TargetRuntime {
  lastHash?: string
  lastEscalatedAt?: number
  lastCheckedAt?: number
  inFlight?: boolean
}

const runtimeByTarget = new Map<string, TargetRuntime>()

/** The minimum check interval in seconds (sub-10s checks are noise). */
export const MIN_INTERVAL_SEC = 10

/**
 * Normalize a stored target: the pre-0.8.5 rosters carried `intervalMin`
 * (minutes); migrate it to `intervalSec` and fill the floor.
 */
export function normalizeTarget(raw: SentinelTarget & { intervalMin?: unknown }): SentinelTarget {
  const legacyMinutes = typeof raw.intervalMin === 'number' && Number.isFinite(raw.intervalMin) ? raw.intervalMin : 5
  const intervalSec = typeof raw.intervalSec === 'number' && Number.isFinite(raw.intervalSec)
    ? Math.max(MIN_INTERVAL_SEC, Math.floor(raw.intervalSec))
    : Math.max(MIN_INTERVAL_SEC, Math.floor(legacyMinutes * 60))
  const migrated: SentinelTarget & { intervalMin?: unknown } = { ...raw, intervalSec }
  delete migrated.intervalMin
  return migrated
}

/**
 * Whether a target is due for a check (the tick's pacing gate): enabled, not
 * already mid-check, and not checked within its interval. Both tick lanes
 * (the offscreen second-timer and the SW minute-alarm backup) run through
 * this gate, so a target never double-runs.
 */
export function isDue(target: SentinelTarget, now: number): boolean {
  if (!target.enabled) return false
  const runtime = runtimeByTarget.get(target.id)
  if (runtime?.inFlight === true) return false
  const intervalMs = Math.max(MIN_INTERVAL_SEC, Math.floor(target.intervalSec)) * 1000
  return runtime?.lastCheckedAt === undefined || now - runtime.lastCheckedAt >= intervalMs
}

/** Note that a target was just checked (the tick's pacing bookkeeping). */
export function markChecked(target: SentinelTarget, now: number): void {
  const runtime = runtimeByTarget.get(target.id) ?? {}
  runtime.lastCheckedAt = now
  runtimeByTarget.set(target.id, runtime)
}

/** SHA-256 hex of the normalized state text (the hard pre-filter). */
async function hashState(text: string): Promise<string> {
  const normalized = text.replace(/\s+/g, ' ').trim()
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(normalized))
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

/** Read the target roster (absent or corrupt storage is the empty roster). */
export async function listTargets(host: Pick<SentinelHost, 'storageGet'>): Promise<SentinelTarget[]> {
  try {
    const stored = await host.storageGet([SENTINEL_TARGETS_KEY])
    const value = stored[SENTINEL_TARGETS_KEY]
    if (Array.isArray(value)) return value.map(normalizeTarget)
  } catch {
    // Absent roster starts empty.
  }
  return []
}

/** Write the target roster. */
export async function saveTargets(host: Pick<SentinelHost, 'storageSet'>, targets: SentinelTarget[]): Promise<void> {
  await host.storageSet({ [SENTINEL_TARGETS_KEY]: targets })
}

/** Read the check history, newest first. */
export async function listHistory(host: Pick<SentinelHost, 'storageGet'>): Promise<SentinelHistoryEntry[]> {
  try {
    const stored = await host.storageGet([SENTINEL_HISTORY_KEY])
    const value = stored[SENTINEL_HISTORY_KEY]
    if (Array.isArray(value)) return value as SentinelHistoryEntry[]
  } catch {
    // Absent history starts empty.
  }
  return []
}

async function appendHistory(host: Pick<SentinelHost, 'storageGet' | 'storageSet'>, entry: SentinelHistoryEntry): Promise<void> {
  const history = await listHistory(host)
  history.unshift(entry)
  await host.storageSet({ [SENTINEL_HISTORY_KEY]: history.slice(0, HISTORY_CAP) })
}

/** Find the tab showing the target page, or open one in the background. */
async function ensureTab(host: SentinelHost, url: string): Promise<{ tabId: number; close: boolean }> {
  const prefix = url.split('#')[0] ?? url
  const tabs = await host.provider().tabs()
  const existing = tabs.find(tab => (tab.url ?? '').startsWith(prefix))
  if (existing !== undefined) return { tabId: existing.tabId, close: false }
  const opened = await host.provider().openTab(url, { active: false })
  return { tabId: opened.tabId, close: true }
}

/**
 * Run one check for a target: hash pre-filter → local decision → escalation
 * sink. Every failure is an outcome row, never a throw. Reload targets
 * (`reload: true`) refresh the page and wait for its load before extracting.
 * @param host - the wired faces.
 * @param target - the watch target.
 * @returns the outcome (also appended to history).
 */
export async function runSentinelCheck(host: SentinelHost, target: SentinelTarget): Promise<SentinelOutcome> {
  const at = Date.now()
  const runtime = runtimeByTarget.get(target.id) ?? {}
  if (runtime.inFlight === true) {
    return { targetId: target.id, at, status: 'quiet-decision', detail: '上一轮检查尚未结束，本轮跳过' }
  }
  runtime.inFlight = true
  runtimeByTarget.set(target.id, runtime)
  try {
    return await runSentinelCheckInner(host, target, at)
  } finally {
    runtime.inFlight = false
  }
}

async function runSentinelCheckInner(host: SentinelHost, target: SentinelTarget, at: number): Promise<SentinelOutcome> {
  markChecked(target, at)
  const runtime = runtimeByTarget.get(target.id) ?? {}
  const outcome = (partial: Omit<SentinelOutcome, 'targetId' | 'at'>): SentinelOutcome => ({ targetId: target.id, at, ...partial })
  try {
    const { tabId, close } = await ensureTab(host, target.url)
    try {
      if (target.reload === true) {
        await host.reloadTab(tabId)
      }
      let stateText: string
      if (target.mode === 'visual') {
        if (host.visualState === undefined) {
          const outcomeRow = outcome({ status: 'error', detail: '视觉通道未接入（visualState 面缺失）' })
          await appendHistory(host, { ...outcomeRow, targetName: target.name ?? target.url }).catch(() => undefined)
          return outcomeRow
        }
        const visual = await host.visualState(tabId)
        stateText = visual.text
        if (stateText.trim() === '') {
          const outcomeRow = outcome({ status: 'error', detail: '视觉通道未读到内容：请确认已安装本地 OCR 模型（服务 → 本地 AI）' })
          await appendHistory(host, { ...outcomeRow, targetName: target.name ?? target.url }).catch(() => undefined)
          return outcomeRow
        }
      } else {
        stateText = (await host.pageText(tabId)).slice(0, STATE_TEXT_CAP)
      }
      const hash = await hashState(stateText)
      if (runtime.lastHash !== undefined && hash === runtime.lastHash) {
        const outcomeRow = outcome({ status: 'quiet-hash', detail: '页面内容无变化，跳过判定' })
        return outcomeRow
      }
      runtime.lastHash = hash
      const decision = await host.decide(stateText, target.question)
      // The fine-tune pipeline's sample: what the model saw, was asked, and
      // answered — the labeling step happens offline on the export.
      const sample: TrainingSample = {
        ts: at,
        kind: 'sentinel',
        url: target.url,
        question: target.question,
        stateText: stateText.slice(0, 1500),
        answerProb: decision.answerProb,
        escalateProb: decision.escalateProb,
        status: 'judged',
      }
      await recordTrainingSample(host, sample).catch(() => undefined)
      const cooledDown = runtime.lastEscalatedAt === undefined
        || at - runtime.lastEscalatedAt >= ESCALATION_COOLDOWN_MS
      const escalated = cooledDown
        && (decision.escalateProb >= ESCALATE_PROB_FLOOR || decision.answerProb >= ESCALATE_ANSWER_FLOOR)
      if (!escalated) {
        const outcomeRow = outcome({
          status: 'quiet-decision',
          detail: cooledDown
            ? `本地判定为静默（answer=${decision.answerProb} escalate=${decision.escalateProb}）`
            : `本地判定触发升级但处于冷却期（answer=${decision.answerProb} escalate=${decision.escalateProb}）`,
          answerProb: decision.answerProb,
          escalateProb: decision.escalateProb,
        })
        await appendHistory(host, { ...outcomeRow, targetName: target.name ?? target.url })
        return outcomeRow
      }
      const evidence = [
        `哨兵目标：${target.name ?? target.url}`,
        `监测页：${target.url}`,
        `判定问题：${target.question}`,
        `本地模型判定：answer=${decision.answerProb} escalate=${decision.escalateProb}（${String(decision.latencyMs)}ms）`,
        '页面状态快照（截断）：',
        stateText.slice(0, 1200),
      ].join('\n')
      await host.deliver(target, outcome({ status: 'escalated', detail: '本地判定触发升级', answerProb: decision.answerProb, escalateProb: decision.escalateProb }), evidence)
      runtime.lastEscalatedAt = at
      const outcomeRow = outcome({
        status: 'escalated',
        detail: `已升级到会话（answer=${decision.answerProb} escalate=${decision.escalateProb}）`,
        answerProb: decision.answerProb,
        escalateProb: decision.escalateProb,
      })
      await appendHistory(host, { ...outcomeRow, targetName: target.name ?? target.url })
      return outcomeRow
    } finally {
      if (close) {
        try {
          await host.provider().closeTab(tabId)
        } catch {
          // Best-effort cleanup of a tab the engine opened.
        }
      }
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    const outcomeRow = outcome({ status: 'error', detail: message })
    await appendHistory(host, { ...outcomeRow, targetName: target.name ?? target.url }).catch(() => undefined)
    return outcomeRow
  }
}

/**
 * Run targets through the engine. The alarm tick paces each target by its
 * own interval; the panel's 立即检查 (and the probe) forces past the pacing
 * gate.
 * @param host - the wired faces.
 * @param options - `force: true` checks every enabled target regardless of pacing.
 * @returns one outcome per checked target.
 */
export async function runAllSentinels(host: SentinelHost, options?: { force?: boolean }): Promise<SentinelOutcome[]> {
  const targets = await listTargets(host)
  const now = Date.now()
  const outcomes: SentinelOutcome[] = []
  for (const target of targets) {
    if (!options?.force && !isDue(target, now)) continue
    outcomes.push(await runSentinelCheck(host, target))
  }
  return outcomes
}

/**
 * The session-inbox escalation sink: deliver the evidence prompt to the
 * target session's live agent (cold resume when persisted), as a user
 * message. A not-found session leaves the outcome recorded — the panel
 * shows the miss and the next alarm retries.
 * @param ctx - the composition context (agents service).
 * @returns nothing; failures propagate to the engine's outcome row.
 */
export function sessionSink(ctx: Context): SentinelHost['deliver'] {
  return async (target, outcome, evidence) => {
    const sessionId = SessionId(target.sessionId)
    let agent = ctx.agents.get(sessionId)
    if (agent === undefined) {
      const handle = await ctx.agents.resume({ resumeSessionId: sessionId })
      agent = handle.agent
    }
    const message = createUserMessage({
      content: [{ type: 'text', text: evidence }],
      source: { kind: 'user' },
    })
    if (agent.status === 'running') agent.steer(message)
    else agent.followup(message)
    void outcome
  }
}

/** Reset the in-memory runtime (tests). */
export function resetSentinelRuntime(): void {
  runtimeByTarget.clear()
}
