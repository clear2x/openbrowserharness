/**
 * The game agent: a bounded perception→decision→actuation loop over a web
 * game page. Each round extracts the page state and the clickable candidate
 * actions, picks one with the best available local engine (the generative
 * model on a real GPU, the Laya choice head everywhere else), clicks it via
 * the browser seam, and reads the page back. A low-confidence choice or a
 * missing engine surfaces the download recommendation / hands the state back
 * to the calling model — the escalation is data, not a hidden retry.
 *
 * @module chrome-game-agent
 */
import { decideChoiceInWorker, generateInWorker } from './ai-runtime/worker-bridge.ts'
import { recommendDecisionModel } from './ai-runtime/recommend.ts'
import type { ModelRecommendation } from './ai-runtime/recommend.ts'
import type { Context } from '@deepseek-ai/cordis'
import { captureVisualFromDataUrl } from './visual-state.ts'
import { captureTab, extractPage, clickElement, clickCanvasCenter } from './page-access.ts'

/** One candidate action collected from the page. */
export interface GameAction {
  index: number
  tag: string
  text: string
}

/** One extracted game round's page state. */
export interface GameState {
  text: string
  actions: GameAction[]
}

/** One played round's record. */
export interface GameRound {
  round: number
  stateSummary: string
  actionText: string
  engine: 'chat' | 'decision'
  confidence?: number
  afterText: string
}

/** The bounded loop's outcome. */
export interface GameOutcome {
  ok: boolean
  rounds: GameRound[]
  /** Why the loop stopped. */
  stopReason: 'rounds-exhausted' | 'no-actions' | 'stuck' | 'low-confidence' | 'model-missing' | 'error'
  engineUsed?: 'chat' | 'decision'
  recommendation?: ModelRecommendation
  finalState?: string
  error?: string
}

/** The faces the loop needs (structural for tests). Reads and clicks go
    through the debugger-free chrome.scripting lane (page-access), never the
    CDP debugger. */
export interface GameHost {
  provider(): {
    tabs(): Promise<Array<{ tabId: number; url: string; active?: boolean }>>
    openTab(url: string, opts?: { active?: boolean }): Promise<{ tabId: number }>
    closeTab(tabId: number): Promise<void>
  }
  /** Extract the page state (body text + clickable candidates). */
  extract(tabId: number): Promise<GameState>
  /** Click one candidate (canvas → pointer events at center). */
  click(tabId: number, index: number, canvas: boolean): Promise<void>
  /** The device recommendation (which engine to use / what to download). */
  recommend(): Promise<ModelRecommendation>
  /** The local choice decision (Laya). */
  decideChoice(stateText: string, instruction: string, options: Record<string, string>): Promise<{
    chosenKey: string
    chosenProb: number
    escalateProb: number
  }>
  /** The local generation (chat tier). */
  generate(prompt: string): Promise<string>
  /** The visual state channel (captureVisibleTab → OCR/caption) for canvas games. */
  visualState?(tabId: number): Promise<{ ocrLines: string[]; caption?: string; text: string }>
}

/** Extract one game state from the tab (debugger-free lane). */
async function extractState(host: GameHost, tabId: number): Promise<GameState> {
  return await host.extract(tabId)
}

/** Decide the next action with the recommended engine. */
async function decideAction(
  host: GameHost,
  recommendation: ModelRecommendation,
  state: GameState,
): Promise<{ action: GameAction; engine: 'chat' | 'decision'; confidence?: number } | { action: undefined; reason: string }> {
  const optionTexts = state.actions.map(action => action.text === '' ? `[${action.tag}]` : action.text)
  const options: Record<string, string> = {}
  state.actions.forEach((_, index) => {
    options[String(index + 1)] = optionTexts[index] ?? `候选 ${String(index + 1)}`
  })
  const instruction = '网页游戏下一步执行哪个动作？'
  const engineId = recommendation.recommendedId
  if (engineId === 'chat-qwen3-06b') {
    const prompt = [
      '你在玩一个网页游戏。根据当前状态选择下一步动作。',
      `当前状态：${state.text}`,
      `可选动作：${optionTexts.map((text, index) => `${String(index + 1)}) ${text}`).join('；')}`,
      '只回复动作编号数字。',
    ].join('\n')
    const answer = (await host.generate(prompt)).trim()
    const match = answer.match(/\d+/)
    const choice = match !== null ? Number.parseInt(match[0] ?? '', 10) : Number.NaN
    const picked = Number.isInteger(choice) && choice >= 1 && choice <= state.actions.length ? state.actions[choice - 1] : undefined
    if (picked !== undefined) return { action: picked, engine: 'chat' }
    return { action: undefined, reason: `生成模型回复无法解析为候选编号：「${answer.slice(0, 40)}」` }
  }
  if (engineId === 'decision-laya-mm' || engineId === 'decision-laya-mm-int8') {
    const outcome = await host.decideChoice(state.text, instruction, options)
    if (outcome.escalateProb >= 0.5) {
      return { action: undefined, reason: `本地模型弃权（escalate=${String(outcome.escalateProb)}）` }
    }
    const choice = Number.parseInt(outcome.chosenKey, 10)
    const picked = Number.isInteger(choice) && choice >= 1 && choice <= state.actions.length ? state.actions[choice - 1] : undefined
    if (picked !== undefined) return { action: picked, engine: 'decision', confidence: outcome.chosenProb }
    return { action: undefined, reason: `本地模型选择的编号超出候选范围：${outcome.chosenKey}` }
  }
  return { action: undefined, reason: '没有可用的本地决策引擎' }
}

/**
 * Play a web game for up to `maxRounds` rounds.
 * @param host - the wired faces.
 * @param url - the game page URL (the active tab when absent).
 * @param maxRounds - the loop bound (default 10, hard-capped at 30).
 * @returns the outcome with the round log; `stopReason` names why it ended.
 */
export async function playGame(host: GameHost, url: string | undefined, maxRounds: number): Promise<GameOutcome> {
  const roundsCap = Math.max(1, Math.min(30, Math.floor(maxRounds) || 10))
  try {
    const recommendation = await host.recommend()
    if (recommendation.recommendedId === undefined) {
      return {
        ok: false,
        rounds: [],
        stopReason: 'model-missing',
        recommendation,
        error: `没有已安装的本地决策模型：${recommendation.reasonZh}。请到「服务 → 本地 AI」安装${recommendation.downloadSuggestionId === 'chat-qwen3-06b' ? ' Qwen3-0.6B 生成模型' : ' Laya 决策模型'}后重试。`,
      }
    }
    let tabId: number | undefined
    let opened = false
    if (url === undefined || url.trim() === '') {
      const tabs = await host.provider().tabs()
      tabId = tabs.find(tab => tab.active)?.tabId
    } else {
      const prefix = url.split('#')[0] ?? url
      const tabs = await host.provider().tabs()
      tabId = tabs.find(tab => (tab.url ?? '').startsWith(prefix))?.tabId
      if (tabId === undefined) {
        tabId = (await host.provider().openTab(url, { active: false })).tabId
        opened = true
        await new Promise(resolve => setTimeout(resolve, 3000))
      }
    }
    if (tabId === undefined) {
      return { ok: false, rounds: [], stopReason: 'error', recommendation, error: '没有可玩的活动标签页，请传 url 参数' }
    }
    try {
      const rounds: GameRound[] = []
      let engineUsed: GameOutcome['engineUsed']
      let stuckCount = 0
      let lastAfter = ''
      for (let round = 1; round <= roundsCap; round += 1) {
        const state = await extractState(host, tabId)
        if (state.actions.length === 0) {
          return {
            ok: true,
            rounds,
            stopReason: 'no-actions',
            ...(engineUsed === undefined ? {} : { engineUsed }),
            recommendation,
            finalState: state.text,
          }
        }
        // Canvas-only page (a visual game): read the frame with the local
        // OCR/caption channel so the decision sees the chart, not an empty
        // text body. The loop's actions are the canvas pointer-click itself.
        const canvasOnly = state.actions.every(action => action.tag === 'canvas')
        let stateText = state.text
        if (canvasOnly && host.visualState !== undefined) {
          const visual = await host.visualState(tabId)
          if (visual.text.trim() !== '') stateText = visual.text
        }
        const decision = await decideAction(host, recommendation, { ...state, text: stateText })
        if (decision.action === undefined) {
          if (decision.reason.includes('弃权') || decision.reason.includes('无法解析')) {
            return {
              ok: true,
              rounds,
              stopReason: 'low-confidence',
              ...(engineUsed === undefined ? {} : { engineUsed }),
              recommendation,
              finalState: state.text,
              error: decision.reason,
            }
          }
          return { ok: false, rounds, stopReason: 'model-missing', recommendation, error: decision.reason }
        }
        engineUsed = decision.engine
        await host.click(tabId, decision.action.index, decision.action.tag === 'canvas')
        await new Promise(resolve => setTimeout(resolve, 900))
        const after = await extractState(host, tabId)
        rounds.push({
          round,
          stateSummary: state.text.slice(0, 160),
          actionText: decision.action.text === '' ? `[${decision.action.tag}]` : decision.action.text,
          engine: decision.engine,
          ...(decision.confidence === undefined ? {} : { confidence: decision.confidence }),
          afterText: after.text.slice(0, 160),
        })
        // Stuck detection: the page text did not move for three rounds.
        if (after.text === lastAfter) stuckCount += 1
        else stuckCount = 0
        lastAfter = after.text
        if (stuckCount >= 3) {
          return {
            ok: true,
            rounds,
            stopReason: 'stuck',
            ...(engineUsed === undefined ? {} : { engineUsed }),
            recommendation,
            finalState: after.text,
          }
        }
      }
      const finalState = await extractState(host, tabId)
      return {
        ok: true,
        rounds,
        stopReason: 'rounds-exhausted',
        ...(engineUsed === undefined ? {} : { engineUsed }),
        recommendation,
        finalState: finalState.text,
      }
    } finally {
      if (opened) {
        try {
          await host.provider().closeTab(tabId)
        } catch {
          // Best-effort cleanup of a tab the loop opened.
        }
      }
    }
  } catch (error: unknown) {
    return {
      ok: false,
      rounds: [],
      stopReason: 'error',
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/** The aiLocal catalog face the recommendation reads (structural). */
interface AiLocalCatalogFace {
  catalog(options?: { reconcile?: boolean }): Promise<{
    device: { webgpu: 'real' | 'software' | 'unavailable' }
    models: Array<{ id: string; state: string }>
  }>
}

/** The composition host: provider + recommendation + local engines. */
export function gameHostOf(ctx: Context): GameHost {
  return {
    provider: () => ctx.browser.provider,
    extract: async tabId => await extractPage(tabId),
    click: async (tabId, index, canvas) => {
      if (canvas) await clickCanvasCenter(tabId, index)
      else await clickElement(tabId, index)
    },
    recommend: async () => {
      const aiLocal = ctx.reflect.get('aiLocal', false) as AiLocalCatalogFace | undefined
      const catalog = await aiLocal?.catalog()
      if (catalog === undefined) {
        return { reasonZh: '本地 AI 服务未挂载' }
      }
      return recommendDecisionModel(catalog.device, catalog.models)
    },
    decideChoice: async (stateText, instruction, options) => await decideChoiceInWorker(stateText, instruction, options) as {
      chosenKey: string
      chosenProb: number
      escalateProb: number
    },
    generate: async prompt => (await generateInWorker(prompt) as { text: string }).text,
    visualState: async tabId => await captureVisualFromDataUrl(await captureTab(tabId)),
  }
}
