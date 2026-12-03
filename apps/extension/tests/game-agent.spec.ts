/**
 * game-agent spec: the bounded perception→decision→actuation loop. A fake
 * provider serves scripted pages (extraction + click dispatch by expression
 * content), the recommendation/engine faces are fakes — no chrome, no
 * worker, no GPU.
 * @module @deepseek-ai/dsh-extension/tests/game-agent
 */
import { describe, expect, it } from 'vitest'
import { playGame } from '../src/offscreen/game-agent.ts'
import type { GameHost, GameState } from '../src/offscreen/game-agent.ts'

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
  decideCalls: Array<{ stateText: string; options: Record<string, string> }>
} {
  const openedUrls: string[] = []
  const closedTabIds: number[] = []
  const clickedIndexes: number[] = []
  const generatedPrompts: string[] = []
  const decideCalls: Array<{ stateText: string; options: Record<string, string> }> = []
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
    decideChoice: async (stateText, _instruction, opts) => {
      decideCalls.push({ stateText, options: opts })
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
    const env = fakeHost({ recommendation: { reasonZh: '建议安装 Laya 决策模型', downloadSuggestionId: 'decision-laya-mm-int8' }, extractions: [] })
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

  it('hands the state back on a low-confidence abstain (int8 engine id)', async () => {
    const env = fakeHost({
      recommendation: { recommendedId: 'decision-laya-mm-int8', reasonZh: '已就绪' },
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
})
