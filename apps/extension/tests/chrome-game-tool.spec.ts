/**
 * game_play tool spec: the tool hands the calling model's goal to the loop as
 * the decision question, streams the loop's progress to the live log under
 * the calling session, honours the call's abort signal, and records the
 * training samples under the question actually asked.
 *
 * @module @deepseek-ai/dsh-extension/tests/chrome-game-tool
 */
import { describe, expect, it, vi } from 'vitest'
import { registerGameTool } from '../src/offscreen/chrome-game-tool.ts'
import type { GameToolSinks } from '../src/offscreen/chrome-game-tool.ts'
import { DEFAULT_GAME_INSTRUCTION } from '../src/offscreen/game-agent.ts'
import type { GameHost, GameProgress, GameState } from '../src/offscreen/game-agent.ts'

interface RegisteredTool {
  name: string
  /** The binding-time JSON schema: the parameter names live under `properties`. */
  parameters: { properties: Record<string, unknown> }
  execute(args: unknown, exec: { agent?: { id: string }; signal: AbortSignal }): Promise<unknown>
}

/** Capture what register() was handed. */
function fakeRegistry(): { register(tool: unknown): void; tool(): RegisteredTool } {
  let registered: unknown
  return {
    register: (tool) => { registered = tool },
    tool: () => registered as RegisteredTool,
  }
}

/**
 * A host that plays on the active tab (at `tabUrl`), answers every decision
 * with candidate 1, and ends the game (no actions left) once `endsAfter`
 * rounds were played.
 */
function fakeHost(tabUrl = 'https://game.example/', endsAfter = Number.POSITIVE_INFINITY): GameHost & { instructions: string[] } {
  const instructions: string[] = []
  let extraction = 0
  const page = (index: number): GameState => ({ text: `得分 ${String(index)}`, actions: [{ index: 0, tag: 'button', text: '跳跃' }] })
  return {
    instructions,
    provider: () => ({
      tabs: async () => [{ tabId: 7, url: tabUrl, active: true }],
      openTab: async () => ({ tabId: 7 }),
      closeTab: async () => undefined,
    }),
    // Two reads per round (before and after the click): the read that would
    // start the round after the last played one sees the end page.
    extract: async () => {
      extraction += 1
      return extraction > endsAfter * 2 ? { text: '结束页', actions: [] } : page(extraction)
    },
    click: async () => undefined,
    recommend: async () => ({ recommendedId: 'decision-laya-mm', reasonZh: '已就绪' }),
    decideChoice: async (_stateText, instruction) => {
      instructions.push(instruction)
      return { chosenKey: '1', chosenProb: 0.9, escalateProb: 0 }
    },
    generate: async () => '1',
  }
}

function fakeSinks(): GameToolSinks & {
  progress: ReturnType<typeof vi.fn>
  training: ReturnType<typeof vi.fn>
} {
  const progress = vi.fn()
  const training = vi.fn(async () => undefined)
  return { progress, training }
}

describe('game_play tool', () => {
  it('declares the goal parameter next to url and rounds', () => {
    const registry = fakeRegistry()
    registerGameTool(registry, fakeHost(), fakeSinks())
    const tool = registry.tool()
    expect(tool.name).toBe('game_play')
    expect(Object.keys(tool.parameters.properties).sort()).toEqual(['goal', 'rounds', 'url'])
  })

  it('hands the goal to every round as the question and streams progress under the calling session', async () => {
    const host = fakeHost()
    const sinks = fakeSinks()
    const registry = fakeRegistry()
    registerGameTool(registry, host, sinks)
    const value = await registry.tool().execute(
      { goal: ' 为了让小鸟穿过管道缺口，下一步执行哪个动作？ ', rounds: 2 },
      { agent: { id: 'session-game' }, signal: new AbortController().signal },
    ) as { ok: boolean; stopReason: string; roundCount: number }

    expect(host.instructions).toEqual([
      '为了让小鸟穿过管道缺口，下一步执行哪个动作？',
      '为了让小鸟穿过管道缺口，下一步执行哪个动作？',
    ])
    const phases = sinks.progress.mock.calls.map(call => (call[1] as GameProgress).phase)
    expect(phases).toEqual(['start', 'round', 'round', 'stop'])
    expect(sinks.progress.mock.calls.every(call => call[0] === 'session-game')).toBe(true)
    expect(sinks.training).toHaveBeenCalledWith('(active tab)', expect.arrayContaining([expect.objectContaining({ round: 1 })]), '为了让小鸟穿过管道缺口，下一步执行哪个动作？')
    expect(value).toMatchObject({ ok: true, stopReason: 'rounds-exhausted', roundCount: 2 })
  })

  it('falls back to the default question without a goal', async () => {
    // The game tab is already open at this address; the game ends after one
    // round.
    const host = fakeHost('https://game.example/play', 1)
    const sinks = fakeSinks()
    const registry = fakeRegistry()
    registerGameTool(registry, host, sinks)
    await registry.tool().execute({ url: 'https://game.example/play' }, { signal: new AbortController().signal })
    expect(host.instructions[0]).toBe(DEFAULT_GAME_INSTRUCTION)
    // No agent on the call: the run streams unbound, and the sample names the page.
    expect(sinks.progress.mock.calls[0]?.[0]).toBeUndefined()
    expect(sinks.training).toHaveBeenCalledWith('https://game.example/play', expect.anything(), DEFAULT_GAME_INSTRUCTION)
  })

  it("stops the loop when the call's signal aborts", async () => {
    const host = fakeHost()
    const registry = fakeRegistry()
    const controller = new AbortController()
    registerGameTool(registry, host, {
      progress: (_sessionId, entry) => { if (entry.phase === 'round') controller.abort() },
      training: async () => undefined,
    })
    const value = await registry.tool().execute({ rounds: 5 }, { signal: controller.signal }) as { stopReason: string; roundCount: number }
    expect(value).toMatchObject({ stopReason: 'aborted', roundCount: 1 })
  })
})
