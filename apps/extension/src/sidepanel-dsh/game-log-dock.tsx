/**
 * `game-log-dock`: the game agent's live operation log, rendered by the shell
 * directly above the composer card. While `game_play` runs in the engine,
 * every completed round arrives as a runtime-message broadcast and appends one
 * row; the finished log stays until dismissed. A panel opened mid-run catches
 * up through the `game.log` RPC, which answers the engine's latest snapshot.
 *
 * The dock is shell-owned on purpose: the docked conversation tree that
 * carries the capability seats collapses to zero size in this host (its
 * `flex: 1 1 0%` bodies have no definite height), so the log rides the shell's
 * own composer column where it is visible at every posture.
 *
 * @module game-log-dock
 */

import { useEffect, useRef, useState } from 'react'
import type { JSX } from 'react'
import { isGameLogMessage } from '../shared/protocol.ts'
import type { GameLogSnapshot, GameRound, GameStopReason } from '../shared/protocol.ts'
import { ChevronDownIcon, CloseIcon } from './icons.tsx'
import { shellT, useShellT } from './locales/index.ts'
import type { ShellLocaleKey } from './locales/index.ts'
import { rpc } from './rpc-client.ts'

/** Whether a wire value is a game-log snapshot (checked before any row renders). */
export function isGameLogSnapshot(value: unknown): value is GameLogSnapshot {
  if (typeof value !== 'object' || value === null) return false
  const snapshot = value as Partial<GameLogSnapshot>
  return typeof snapshot.runId === 'string' && Array.isArray(snapshot.rounds) && typeof snapshot.running === 'boolean'
}

/**
 * Subscribe to the engine's game-log broadcasts.
 * @param onSnapshot - receives every broadcast snapshot.
 * @returns the unsubscribe; a no-op outside the extension origin.
 */
export function subscribeGameLog(onSnapshot: (snapshot: GameLogSnapshot) => void): () => void {
  if (typeof chrome === 'undefined' || chrome.runtime === undefined) return () => undefined
  const listener = (message: unknown): void => {
    if (isGameLogMessage(message) && isGameLogSnapshot(message.snapshot)) onSnapshot(message.snapshot)
  }
  chrome.runtime.onMessage.addListener(listener)
  return () => {
    chrome.runtime.onMessage.removeListener(listener)
  }
}

/**
 * Whether a run belongs to the session on screen. A run launched without a
 * session, and a panel that has no session yet, both show the latest run.
 */
function belongsTo(snapshot: GameLogSnapshot, sessionId: string | undefined): boolean {
  return sessionId === undefined || snapshot.sessionId === undefined || snapshot.sessionId === sessionId
}

/** The snapshot inside a `game.log` answer's `{ log }` value. */
function logOf(value: unknown): unknown {
  return typeof value === 'object' && value !== null ? (value as { log?: unknown }).log : undefined
}

/** A page state shortened to one log line; an unread page shows a dash. */
function brief(text: string): string {
  if (text === '') return '—'
  return text.length > 60 ? `${text.slice(0, 60)}…` : text
}

const STOP_LABEL_KEYS: Record<GameStopReason, ShellLocaleKey> = {
  'rounds-exhausted': 'gameLog.stop.rounds-exhausted',
  'no-actions': 'gameLog.stop.no-actions',
  stuck: 'gameLog.stop.stuck',
  'low-confidence': 'gameLog.stop.low-confidence',
  'model-missing': 'gameLog.stop.model-missing',
  error: 'gameLog.stop.error',
  aborted: 'gameLog.stop.aborted',
}

const ENGINE_LABEL_KEYS: Record<GameRound['engine'], ShellLocaleKey> = {
  decision: 'gameLog.engine.decision',
  chat: 'gameLog.engine.chat',
}

/** The dock's stylesheet: one card in the composer's width lane. */
export const GAME_LOG_DOCK_CSS = `
.dshx-glog-lane{flex:0 0 auto;padding:0 12px 8px}
.dshx-glog{box-sizing:border-box;width:100%;max-width:760px;margin:0 auto;padding:5px 9px 7px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.14));border-radius:12px;background:var(--dsw-alias-bg-layer-1,rgba(0,0,0,.03))}
.dshx-glog-head{display:flex;align-items:center;gap:4px}
.dshx-glog-toggle{flex:1;min-width:0;display:flex;align-items:center;gap:8px;padding:2px 0;border:none;background:transparent;color:inherit;font:inherit;font-size:12.5px;text-align:left;cursor:pointer}
.dshx-glog-state{flex:none;font-size:11px;font-weight:600;padding:1px 7px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4c7dfd) 16%,transparent);color:var(--dsw-alias-brand-primary,#4c7dfd)}
.dshx-glog-state.is-finished{background:var(--dsw-alias-fill-tertiary,rgba(0,0,0,.08));color:var(--dsw-alias-label-secondary,#666)}
.dshx-glog-title{flex:none;font-weight:600;white-space:nowrap}
.dshx-glog-progress{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:var(--dsw-alias-label-secondary,#666);font-variant-numeric:tabular-nums}
.dshx-glog-chevron{flex:none;transition:transform .15s ease}
.dshx-glog-toggle[aria-expanded="false"] .dshx-glog-chevron{transform:rotate(-90deg)}
.dshx-glog-goal{margin:4px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary,#666);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshx-glog-list{list-style:none;margin:6px 0 0;padding:0;max-height:132px;overflow-y:auto;display:flex;flex-direction:column;gap:3px}
.dshx-glog-row{display:flex;gap:6px;align-items:baseline;font-size:12px;line-height:1.5}
.dshx-glog-no{flex:none;min-width:26px;color:var(--dsw-alias-label-tertiary,#999);font-variant-numeric:tabular-nums}
.dshx-glog-body{flex:1;min-width:0;overflow-wrap:anywhere}
.dshx-glog-row.is-live,.dshx-glog-row.is-end{color:var(--dsw-alias-label-secondary,#666)}
.dshx-glog-meta{margin-left:6px;font-size:11px;color:var(--dsw-alias-label-tertiary,#999)}
`

/** One played round: what the decision read, what it clicked, and what the page showed next. */
function RoundRow({ round }: { round: GameRound }): JSX.Element {
  const t = useShellT()
  const meta = [
    shellT()(ENGINE_LABEL_KEYS[round.engine]),
    round.confidence === undefined ? '' : t('gameLog.confidence', { value: round.confidence.toFixed(2) }),
  ].filter(text => text !== '').join(' · ')
  return (
    <li className="dshx-glog-row">
      <span className="dshx-glog-no">#{round.round}</span>
      <span className="dshx-glog-body">
        {t('gameLog.saw', { text: brief(round.stateSummary) })}
        {' → '}
        {round.actionText === '[canvas]' ? t('gameLog.clickCanvas') : t('gameLog.click', { action: round.actionText })}
        {' → '}
        {t('gameLog.then', { text: brief(round.afterText) })}
        {meta === '' ? undefined : <span className="dshx-glog-meta">{meta}</span>}
      </span>
    </li>
  )
}

/**
 * The game log: the latest run's operation log for the session on screen, or
 * nothing while no run is on screen.
 * @param props - `sessionId` names the session on screen; absent shows any run.
 * @returns the dock card, or null.
 */
export function GameLogDock({ sessionId }: { sessionId?: string | undefined }): JSX.Element | null {
  const t = useShellT()
  const [log, setLog] = useState<GameLogSnapshot | null>(null)
  const [dismissed, setDismissed] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState(false)
  const listRef = useRef<HTMLOListElement | null>(null)

  useEffect(() => {
    let disposed = false
    let live = false
    const adopt = (snapshot: GameLogSnapshot): void => {
      live = true
      if (!disposed && belongsTo(snapshot, sessionId)) setLog(snapshot)
    }
    // A reopened panel adopts only a run still in progress; a finished log is
    // history the transcript's tool card already carries.
    void rpc('game.log', {}, 10_000).then((outcome) => {
      const stored = outcome.ok ? logOf(outcome.value) : undefined
      if (!disposed && !live && isGameLogSnapshot(stored) && stored.running && belongsTo(stored, sessionId)) {
        setLog(stored)
      }
    })
    const unsubscribe = subscribeGameLog(adopt)
    return () => {
      disposed = true
      unsubscribe()
    }
  }, [sessionId])

  // Keep the newest round in view.
  const roundCount = log?.rounds.length ?? 0
  useEffect(() => {
    const list = listRef.current
    if (list !== null) list.scrollTop = list.scrollHeight
  }, [roundCount])

  if (log === null || dismissed === log.runId || !belongsTo(log, sessionId)) return null
  return (
    <div className="dshx-glog-lane" data-testid="game-log">
      <section className="dshx-glog" aria-label={t('gameLog.title')}>
        <div className="dshx-glog-head">
          <button
            type="button"
            className="dshx-glog-toggle"
            aria-expanded={!collapsed}
            aria-label={collapsed ? t('gameLog.expand') : t('gameLog.collapse')}
            onClick={() => { setCollapsed(value => !value) }}
          >
            <span className={log.running ? 'dshx-glog-state' : 'dshx-glog-state is-finished'}>
              {log.running ? t('gameLog.running') : t('gameLog.finished')}
            </span>
            <span className="dshx-glog-title">{t('gameLog.title')}</span>
            <span className="dshx-glog-progress">
              {log.running
                ? t('gameLog.roundProgress', { done: log.rounds.length, total: log.maxRounds })
                : t('gameLog.roundTotal', { count: log.rounds.length })}
            </span>
            <span className="dshx-glog-chevron"><ChevronDownIcon /></span>
          </button>
          <button
            type="button"
            className="dshx-iconbtn"
            aria-label={t('gameLog.dismiss')}
            onClick={() => { setDismissed(log.runId) }}
          >
            <CloseIcon />
          </button>
        </div>
        {!collapsed && (
          <>
            <p className="dshx-glog-goal" title={log.goal}>{t('gameLog.goal', { goal: log.goal })}</p>
            <ol className="dshx-glog-list" ref={listRef}>
              {log.rounds.map(round => <RoundRow key={round.round} round={round} />)}
              {log.running && (
                <li className="dshx-glog-row is-live">
                  <span className="dshx-glog-no"><span className="dshx-railspin" /></span>
                  <span className="dshx-glog-body">{t('gameLog.inProgress', { round: log.rounds.length + 1 })}</span>
                </li>
              )}
              {!log.running && log.stopReason !== undefined && (
                <li className="dshx-glog-row is-end">
                  <span className="dshx-glog-no">·</span>
                  <span className="dshx-glog-body">{t(STOP_LABEL_KEYS[log.stopReason])}</span>
                </li>
              )}
            </ol>
          </>
        )}
      </section>
    </div>
  )
}
