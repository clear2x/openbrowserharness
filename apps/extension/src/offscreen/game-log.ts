/**
 * The live operation log of the game agent's latest run. `game_play` folds
 * its progress entries into one snapshot and every change is broadcast to
 * the SidePanel's log dock; the snapshot also answers the `game.log` RPC, so
 * a panel opened mid-run catches up on the run in progress.
 *
 * @module chrome-game-log
 */

import type { GameProgress } from './game-agent.ts'
import { GAME_LOG_CHANNEL } from '../shared/protocol.ts'
import type { GameLogSnapshot } from '../shared/protocol.ts'

let current: GameLogSnapshot | undefined

/** The latest run's snapshot, or undefined before the first run of this engine. */
export function currentGameLog(): GameLogSnapshot | undefined {
  return current
}

/** Broadcast one snapshot; a panel that is closed simply misses it (the snapshot stays here). */
function broadcast(snapshot: GameLogSnapshot): void {
  if (typeof chrome === 'undefined' || chrome.runtime === undefined) return
  void chrome.runtime.sendMessage({ channel: GAME_LOG_CHANNEL, snapshot }).catch(() => undefined)
}

/**
 * Fold one progress entry into the latest run's snapshot and broadcast it.
 * @param sessionId - the session that launched the run (the calling agent).
 * @param entry - the loop's progress entry.
 */
export function applyGameProgress(sessionId: string | undefined, entry: GameProgress): void {
  if (entry.phase === 'start') {
    current = {
      runId: globalThis.crypto.randomUUID?.() ?? `game-${String(Date.now())}`,
      ...(sessionId === undefined || sessionId === '' ? {} : { sessionId }),
      goal: entry.goal,
      maxRounds: entry.maxRounds,
      startedAt: Date.now(),
      rounds: [],
      running: true,
    }
  } else if (current === undefined || !current.running) {
    return
  } else if (entry.phase === 'round') {
    current = { ...current, rounds: [...current.rounds, entry.round] }
  } else {
    current = { ...current, running: false, stopReason: entry.stopReason }
  }
  broadcast(current)
}
