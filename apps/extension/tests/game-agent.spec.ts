/**
 * game-agent spec: the bounded perception→decision→actuation loop. A fake
 * provider serves scripted pages (extraction + click dispatch by expression
 * content), the recommendation/engine faces are fakes — no chrome, no
 * worker, no GPU.
 * @module @deepseek-ai/dsh-extension/tests/game-agent
 */
import { describe, expect, it } from 'vitest'
import { DEFAULT_GAME_INSTRUCTION, playGame } from '../src/offscreen/game-agent.ts'
import type { GameHost, GameState, GameProgress } from '../src/offscreen/game-agent.ts'

/** Scripted page: extraction results per round + click acks. */
function fakeHost(options: {
  recommendation: { recommendedId?: string; reasonZh: string; downloadSuggestionId?: string }
  extractions: Array<{ text: string; actions: Array<{ index: number; tag: string; text: string }> }>
  generateAnswer?: string
  decideChoice?: { chosenKey: string; chosenProb: number; escalateProb: number }
  tabs?: Array<{ tabId: number; url: string; active?: boolean }>
}): GameHost & {
  openedUrls: string[]
  closedTabIds: number[]
  clickedIndexes: number[]
  generatedPrompts: string[]
  decideCalls: Array<{ stateText: string; instruction: string; options: Record<string, string> }>
} {
  const openedUrls: string[] = []
  const closedTabIds: number[] = []
  const clickedIndexes: number[] = []
  const generatedPrompts: string[] = []
  const decideCalls: Array<{ stateText: string; instruction: string; options: Record<string, string> }> = []
  let extractionRound = 0
  const host: GameHost = {
    provider: () => ({
      tabs: async () => options.tabs ?? [],
      openTab: async (url) => {
        openedUrls.push(url)
        return { tabId: 7 }
      },
      closeTab: async (tabId) => {
        closedTabIds.push(tabId)
      },
    }),
    extract: async (): Promise<GameState> => {
      const page = options.extractions[Math.min(extractionRound, options.extractions.length - 1)] ?? { text: '', actions: [] }
      extractionRound += 1
      return page
    },
    click: async (_tabId, index) => {
      clickedIndexes.push(index)
    },
    recommend: async () => options.recommendation,
    decideChoice: async (stateText, instruction, opts) => {
      decideCalls.push({ stateText, instruction, options: opts })
      return options.decideChoice ?? { chosenKey: '1', chosenProb: 0.9, escalateProb: 0 }
    },
    generate: async (prompt) => {
      generatedPrompts.push(prompt)
      return options.generateAnswer ?? '1'
    },
  }
  return { ...host, openedUrls, closedTabIds, clickedIndexes, generatedPrompts, decideCalls }
}

const BUTTON = { index: 0, tag: 'button', text: '得分' }

describe('playGame', () => {
  it('refuses with the download recommendation when no engine is installed', async () => {
    const env = fakeHost({ recommendation: { reasonZh: '建议安装 Laya 决策模型', downloadSuggestionId: 'decision-laya-mm' }, extractions: [] })
    const outcome = await playGame(env, 'https://game.example/', 5)
    expect(outcome.ok).toBe(false)
    expect(outcome.stopReason).toBe('model-missing')
    expect(outcome.error).toContain('建议安装 Laya 决策模型')
    expect(env.openedUrls).toEqual([])
  })

  it('plays the chat-engine path: extracts, picks candidate 1, clicks, loops', async () => {
    const page = { text: '贪吃蛇 得分 0', actions: [BUTTON, { index: 1, tag: 'button', text: '转向' }] }
    const env = fakeHost({
      recommendation: { recommendedId: 'chat-qwen3-06b', reasonZh: '真 GPU' },
      extractions: Array.from({ length: 12 }, (_, index) => ({ ...page, text: `贪吃蛇 得分 ${String(index)}` })),
      generateAnswer: '1',
      tabs: [{ tabId: 7, url: 'https://game.example/', active: true }],
    })
    const outcome = await playGame(env, undefined, 4)
    expect(outcome.ok).toBe(true)
    expect(outcome.stopReason).toBe('rounds-exhausted')
    expect(outcome.engineUsed).toBe('chat')
    expect(outcome.rounds.length).toBe(4)
    expect(env.clickedIndexes.length).toBe(4)
    expect(env.generatedPrompts[0]).toContain('可选动作')
    expect(env.generatedPrompts[0]).toContain('得分')
    // The active-tab path: no open/close.
    expect(env.openedUrls).toEqual([])
    expect(env.closedTabIds).toEqual([])
  })

  it('plays the Laya choice path and reports the confidence', async () => {
    const page = { text: '猜数字', actions: [BUTTON, { index: 1, tag: 'a', text: '重开' }] }
    const env = fakeHost({
      recommendation: { recommendedId: 'decision-laya-mm', reasonZh: '已就绪' },
      extractions: Array.from({ length: 6 }, () => page),
      decideChoice: { chosenKey: '2', chosenProb: 0.8, escalateProb: 0.05 },
      tabs: [{ tabId: 7, url: 'https://game.example/', active: true }],
    })
    const outcome = await playGame(env, undefined, 2)
    expect(outcome.engineUsed).toBe('decision')
    expect(outcome.rounds[0]?.confidence).toBe(0.8)
    expect(outcome.rounds[0]?.actionText).toBe('重开')
    expect(env.decideCalls[0]?.options['2']).toBe('重开')
  })

  it('hands the state back on a low-confidence abstain', async () => {
    const env = fakeHost({
      recommendation: { recommendedId: 'decision-laya-mm', reasonZh: '已就绪' },
      extractions: [{ text: '游戏', actions: [BUTTON] }],
      decideChoice: { chosenKey: '1', chosenProb: 0.4, escalateProb: 0.7 },
      tabs: [{ tabId: 7, url: 'https://game.example/', active: true }],
    })
    const outcome = await playGame(env, undefined, 5)
    expect(outcome.stopReason).toBe('low-confidence')
    expect(outcome.finalState).toBe('游戏')
    expect(outcome.error).toContain('弃权')
    expect(env.clickedIndexes).toEqual([])
  })

  it('stops on a stuck page (no change for three rounds)', async () => {
    const page = { text: '同一状态', actions: [BUTTON] }
    const env = fakeHost({
      recommendation: { recommendedId: 'chat-qwen3-06b', reasonZh: '真 GPU' },
      extractions: Array.from({ length: 10 }, () => page),
      generateAnswer: '1',
      tabs: [{ tabId: 7, url: 'https://game.example/', active: true }],
    })
    const outcome = await playGame(env, undefined, 10)
    expect(outcome.stopReason).toBe('stuck')
    expect(outcome.rounds.length).toBeGreaterThanOrEqual(3)
    expect(outcome.finalState).toBe('同一状态')
  })

  it('ends with no-actions and closes a tab it opened', async () => {
    const env = fakeHost({
      recommendation: { recommendedId: 'decision-laya-mm', reasonZh: '已就绪' },
      extractions: [{ text: '结束页', actions: [] }],
    })
    const outcome = await playGame(env, 'https://game.example/end', 5)
    expect(outcome.stopReason).toBe('no-actions')
    expect(env.openedUrls).toEqual(['https://game.example/end'])
    expect(env.closedTabIds).toEqual([7])
  })

  it('asks the decision under the goal the caller hands over', async () => {
    const page = { text: '得分 3', actions: [BUTTON, { index: 1, tag: 'button', text: '跳跃' }] }
    const env = fakeHost({
      recommendation: { recommendedId: 'decision-laya-mm', reasonZh: '已就绪' },
      extractions: Array.from({ length: 6 }, (_, index) => ({ ...page, text: `得分 ${String(index)}` })),
      decideChoice: { chosenKey: '2', chosenProb: 0.8, escalateProb: 0.05 },
      tabs: [{ tabId: 7, url: 'https://game.example/', active: true }],
    })
    await playGame(env, undefined, 2, { goal: ' 为了让小鸟穿过管道缺口，下一步执行哪个动作？ ' })
    // The goal is the question of every round, trimmed; without one the loop asks its default.
    expect(env.decideCalls.map(call => call.instruction)).toEqual([
      '为了让小鸟穿过管道缺口，下一步执行哪个动作？',
      '为了让小鸟穿过管道缺口，下一步执行哪个动作？',
    ])
    await playGame(env, undefined, 1)
    expect(env.decideCalls[2]?.instruction).toBe(DEFAULT_GAME_INSTRUCTION)
  })

  it('puts the goal in front of the generative engine', async () => {
    const page = { text: '得分 0', actions: [BUTTON, { index: 1, tag: 'button', text: '转向' }] }
    const env = fakeHost({
      recommendation: { recommendedId: 'chat-qwen3-06b', reasonZh: '真 GPU' },
      extractions: Array.from({ length: 4 }, (_, index) => ({ ...page, text: `得分 ${String(index)}` })),
      generateAnswer: '1',
      tabs: [{ tabId: 7, url: 'https://game.example/', active: true }],
    })
    await playGame(env, undefined, 1, { goal: '为了吃到豆子，下一步执行哪个动作？' })
    expect(env.generatedPrompts[0]).toContain('目标：为了吃到豆子，下一步执行哪个动作？')
  })

  it('streams the operation log: a start, one entry per played round, and the stop', async () => {
    const page = { text: '得分 0', actions: [BUTTON, { index: 1, tag: 'button', text: '转向' }] }
    const env = fakeHost({
      recommendation: { recommendedId: 'chat-qwen3-06b', reasonZh: '真 GPU' },
      extractions: Array.from({ length: 6 }, (_, index) => ({ ...page, text: `得分 ${String(index)}` })),
      generateAnswer: '1',
      tabs: [{ tabId: 7, url: 'https://game.example/', active: true }],
    })
    const entries: GameProgress[] = []
    const outcome = await playGame(env, undefined, 2, { goal: '拿高分', onProgress: (entry) => { entries.push(entry) } })
    expect(entries.map(entry => entry.phase)).toEqual(['start', 'round', 'round', 'stop'])
    expect(entries[0]).toEqual({ phase: 'start', goal: '拿高分', maxRounds: 2 })
    const streamed = entries[1]
    expect(streamed?.phase === 'round' && streamed.round).toMatchObject({ round: 1, actionText: '得分', engine: 'chat' })
    expect(entries.at(-1)).toEqual({ phase: 'stop', stopReason: 'rounds-exhausted', roundCount: outcome.rounds.length })
  })

  it('stops between rounds once the caller aborts', async () => {
    const page = { text: '得分 0', actions: [BUTTON] }
    const env = fakeHost({
      recommendation: { recommendedId: 'decision-laya-mm', reasonZh: '已就绪' },
      extractions: Array.from({ length: 6 }, (_, index) => ({ ...page, text: `得分 ${String(index)}` })),
      tabs: [{ tabId: 7, url: 'https://game.example/', active: true }],
    })
    const controller = new AbortController()
    const outcome = await playGame(env, undefined, 5, {
      signal: controller.signal,
      onProgress: (entry) => { if (entry.phase === 'round') controller.abort() },
    })
    expect(outcome.stopReason).toBe('aborted')
    expect(outcome.rounds.length).toBe(1)
    expect(env.clickedIndexes.length).toBe(1)
  })

  it('records the state the decision read on a canvas-only page', async () => {
    const page = { text: '', actions: [{ index: 0, tag: 'canvas', text: '' }] }
    const env = fakeHost({
      recommendation: { recommendedId: 'decision-laya-mm', reasonZh: '已就绪' },
      extractions: Array.from({ length: 4 }, () => page),
      tabs: [{ tabId: 7, url: 'https://game.example/', active: true }],
    })
    env.visualState = async () => ({ ocrLines: ['得分 12'], text: '得分 12 小鸟高度中' })
    const outcome = await playGame(env, undefined, 1)
    expect(env.decideCalls[0]?.stateText).toBe('得分 12 小鸟高度中')
    expect(outcome.rounds[0]?.stateSummary).toBe('得分 12 小鸟高度中')
    expect(outcome.rounds[0]?.actionText).toBe('[canvas]')
  })
})
