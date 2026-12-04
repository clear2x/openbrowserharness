/**
 * game-log spec: the live operation log of the game agent's latest run —
 * progress entries fold into one snapshot under the calling session, every
 * fold broadcasts the snapshot on the game-log channel, and a finished run
 * ignores a late round entry.
 *
 * @module @deepseek-ai/dsh-extension/tests/game-log
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyGameProgress, currentGameLog } from '../src/offscreen/game-log.ts'
import type { GameProgress } from '../src/offscreen/game-agent.ts'
import { GAME_LOG_CHANNEL, isGameLogMessage } from '../src/shared/protocol.ts'

interface Sent {
  channel: string
  snapshot: unknown
}

/** A chrome.runtime double that records every sendMessage call. */
function stubRuntime(): Sent[] {
  const sent: Sent[] = []
  vi.stubGlobal('chrome', {
    runtime: {
      sendMessage: (message: Sent) => {
        sent.push(message)
        return Promise.resolve(undefined)
      },
    },
  })
  return sent
}

const START: GameProgress = { phase: 'start', goal: '为了让小鸟穿过管道缺口，下一步执行哪个动作？', maxRounds: 15 }
const ROUND: GameProgress = {
  phase: 'round',
  round: { round: 1, stateSummary: '得分 12', actionText: '跳跃', engine: 'decision', confidence: 0.82, afterText: '得分 13' },
}
const STOP: GameProgress = { phase: 'stop', stopReason: 'rounds-exhausted', roundCount: 1 }

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the game agent live log', () => {
  it('is empty before the first run of the engine', () => {
    expect(currentGameLog()).toBeUndefined()
  })

  it('folds a run under the calling session and broadcasts every fold', () => {
    const sent = stubRuntime()
    applyGameProgress('session-game', START)
    applyGameProgress('session-game', ROUND)
    applyGameProgress('session-game', STOP)

    expect(currentGameLog()).toMatchObject({
      sessionId: 'session-game',
      goal: '为了让小鸟穿过管道缺口，下一步执行哪个动作？',
      maxRounds: 15,
      rounds: [{ round: 1, actionText: '跳跃', confidence: 0.82 }],
      running: false,
      stopReason: 'rounds-exhausted',
    })
    // start → one row → stop: three snapshots on the channel, each the whole run.
    expect(sent).toHaveLength(3)
    for (const message of sent) expect(isGameLogMessage(message)).toBe(true)
    expect(sent[0]?.channel).toBe(GAME_LOG_CHANNEL)
    expect(sent.map(message => (message.snapshot as { rounds: unknown[] }).rounds.length)).toEqual([0, 1, 1])
    expect(sent.map(message => (message.snapshot as { running: boolean }).running)).toEqual([true, true, false])
  })

  it('drops a round entry that arrives after the run stopped', () => {
    stubRuntime()
    const before = currentGameLog()
    applyGameProgress('session-game', ROUND)
    expect(currentGameLog()).toBe(before)
  })

  it('starts a new run from a start entry, replacing the previous one', () => {
    stubRuntime()
    applyGameProgress(undefined, { phase: 'start', goal: '拿高分', maxRounds: 10 })
    const snapshot = currentGameLog()
    expect(snapshot).toMatchObject({ goal: '拿高分', rounds: [], running: true })
    // A call that carried no agent leaves the run unbound: no sessionId key at all.
    expect(snapshot !== undefined && 'sessionId' in snapshot).toBe(false)
  })

  it('keeps folding without a runtime (a non-extension host sends nothing)', () => {
    vi.stubGlobal('chrome', undefined)
    applyGameProgress('session-game', START)
    applyGameProgress('session-game', ROUND)
    expect(currentGameLog()?.rounds).toHaveLength(1)
  })
})
