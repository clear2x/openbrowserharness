// @vitest-environment jsdom
/**
 * game-log-dock spec: the live operation log above the composer — rows append
 * as the engine broadcasts each played round, another session's run stays out,
 * a reopened panel adopts only a run still in progress, the finished log
 * leaves on dismiss until the next run, and unmount ends the subscription.
 * rpc is mocked at the module boundary; the chrome.runtime listener is a double.
 *
 * @module @deepseek-ai/dsh-extension/tests/game-log-dock
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GameLogDock } from '../src/sidepanel-dsh/game-log-dock.tsx'
import { rpc } from '../src/sidepanel-dsh/rpc-client.ts'
import { GAME_LOG_CHANNEL } from '../src/shared/protocol.ts'
import type { GameLogSnapshot } from '../src/shared/protocol.ts'

vi.mock('../src/sidepanel-dsh/rpc-client.ts', () => ({ rpc: vi.fn() }))

type Listener = (message: unknown) => void

/** A chrome.runtime double: the dock's onMessage subscription, addressable by emit(). */
function stubRuntime(): { emit: (message: unknown) => void; listenerCount: () => number } {
  const listeners = new Set<Listener>()
  vi.stubGlobal('chrome', {
    runtime: {
      onMessage: {
        addListener: (listener: Listener) => { listeners.add(listener) },
        removeListener: (listener: Listener) => { listeners.delete(listener) },
      },
    },
  })
  return {
    emit: (message) => { for (const listener of listeners) listener(message) },
    listenerCount: () => listeners.size,
  }
}

let seq = 0
/** One snapshot of a run, bound to the dock's session unless overridden. */
function run(patch: Partial<GameLogSnapshot> = {}): GameLogSnapshot {
  seq += 1
  return {
    runId: `run-${String(seq)}`,
    sessionId: 's1',
    goal: '为了让小鸟穿过管道缺口，下一步执行哪个动作？',
    maxRounds: 15,
    startedAt: 1,
    rounds: [],
    running: true,
    ...patch,
  }
}
const broadcast = (snapshot: GameLogSnapshot): unknown => ({ channel: GAME_LOG_CHANNEL, snapshot })

const ROUND_ONE = { round: 1, stateSummary: '得分 12', actionText: '跳跃', engine: 'decision' as const, confidence: 0.82, afterText: '得分 13' }

/** Render the dock and wait until its runtime subscription is live. */
async function mount(sessionId: string | undefined = 's1'): Promise<{ emit: (message: unknown) => void; container: HTMLElement }> {
  const runtime = stubRuntime()
  const view = render(<GameLogDock sessionId={sessionId} />)
  await waitFor(() => { expect(runtime.listenerCount()).toBe(1) })
  return { emit: runtime.emit, ...view }
}

describe('game log dock', () => {
  beforeEach(() => {
    vi.mocked(rpc).mockReset()
    vi.mocked(rpc).mockResolvedValue({ ok: true, value: { log: null } })
  })
  afterEach(() => { cleanup() })

  it('renders nothing while no run is on screen', async () => {
    const { container } = await mount()
    await waitFor(() => { expect(rpc).toHaveBeenCalledWith('game.log', {}, 10_000) })
    expect(container.querySelector('[data-testid="game-log"]')).toBeNull()
  })

  it('appends a row per broadcast round and reports the run header', async () => {
    const { emit, container } = await mount()
    const started = run()
    emit(broadcast(started))
    expect(await screen.findByText('运行中')).toBeTruthy()
    expect(screen.getByText('第 0/15 轮')).toBeTruthy()
    expect(screen.getByText('第 1 轮进行中…')).toBeTruthy()
    expect(screen.getByText('目标：为了让小鸟穿过管道缺口，下一步执行哪个动作？')).toBeTruthy()

    emit(broadcast({ ...started, rounds: [ROUND_ONE] }))
    expect(await screen.findByText(/看到「得分 12」 → 点击「跳跃」 → 之后「得分 13」/)).toBeTruthy()
    expect(screen.getByText('Laya 决策 · 置信 0.82')).toBeTruthy()
    // The live row counts the round in progress, after the completed one.
    expect(screen.getByText('第 2 轮进行中…')).toBeTruthy()

    emit(broadcast({ ...started, rounds: [ROUND_ONE], running: false, stopReason: 'rounds-exhausted' }))
    expect(await screen.findByText('已结束')).toBeTruthy()
    expect(screen.getByText('共 1 轮')).toBeTruthy()
    expect(screen.getByText('本段轮次打完')).toBeTruthy()
    // The finished log stays until dismissed.
    expect(container.querySelector('[data-testid="game-log"]')).not.toBeNull()
  })

  it('reads a canvas click as a click on the picture', async () => {
    const { emit } = await mount()
    const started = run()
    emit(broadcast({ ...started, rounds: [{ round: 1, stateSummary: '', actionText: '[canvas]', engine: 'decision', afterText: '得分 13' }] }))
    expect(await screen.findByText(/看到「—」 → 点击画面 → 之后「得分 13」/)).toBeTruthy()
  })

  it("keeps another session's run out of this conversation", async () => {
    const { emit, container } = await mount()
    emit(broadcast(run({ sessionId: 's2' })))
    await Promise.resolve()
    expect(container.querySelector('[data-testid="game-log"]')).toBeNull()
  })

  it('adopts a reopened run only while it is still in progress', async () => {
    vi.mocked(rpc).mockResolvedValue({ ok: true, value: { log: run({ rounds: [ROUND_ONE] }) } })
    await mount()
    expect(await screen.findByText(/点击「跳跃」/)).toBeTruthy()
    cleanup()

    vi.mocked(rpc).mockResolvedValue({ ok: true, value: { log: run({ rounds: [ROUND_ONE], running: false, stopReason: 'stuck' }) } })
    const second = await mount()
    await waitFor(() => { expect(rpc).toHaveBeenCalledTimes(2) })
    expect(second.container.querySelector('[data-testid="game-log"]')).toBeNull()
  })

  it('hides a dismissed log until the next run starts', async () => {
    const { emit, container } = await mount()
    emit(broadcast(run({ rounds: [ROUND_ONE], running: false, stopReason: 'aborted' })))
    expect(await screen.findByText('已中止')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '关闭对局日志' }))
    expect(container.querySelector('[data-testid="game-log"]')).toBeNull()

    emit(broadcast(run()))
    expect(await screen.findByText('运行中')).toBeTruthy()
  })

  it('ends the runtime subscription on unmount', async () => {
    const runtime = stubRuntime()
    const view = render(<GameLogDock sessionId="s1" />)
    await waitFor(() => { expect(runtime.listenerCount()).toBe(1) })
    view.unmount()
    expect(runtime.listenerCount()).toBe(0)
  })

  it('shows the latest run on a panel with no session yet', async () => {
    // Rendered without the prop (the fresh-session sentinel): any run shows.
    const runtime = stubRuntime()
    render(<GameLogDock />)
    await waitFor(() => { expect(runtime.listenerCount()).toBe(1) })
    runtime.emit(broadcast(run({ sessionId: 'session-any' })))
    expect(await screen.findByText('运行中')).toBeTruthy()
  })
})
