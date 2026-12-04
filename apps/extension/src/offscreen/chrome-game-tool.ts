/**
 * `chrome-game-tool`: the model-facing `game_play` tool — the bounded
 * game-agent loop over a web game page. Perception→decision→actuation with
 * the device-adaptive engine (Qwen3-0.6B on a real GPU, Laya everywhere
 * else), each round deciding under the goal the calling model hands over;
 * low confidence or a missing engine returns the download recommendation /
 * the game state so the calling model can take over. Every completed round
 * streams to the SidePanel's game log while the loop plays.
 *
 * @module chrome-game-tool
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { DEFAULT_GAME_INSTRUCTION, gameHostOf, playGame } from './game-agent.ts'
import type { GameHost, GameOutcome, GameProgress, GameRound, GameStopReason } from './game-agent.ts'
import { applyGameProgress } from './game-log.ts'
import { recordGameTraining } from './training-log.ts'
import { storageGet, storageSet } from '../chrome/storage-client.ts'

/** Services the tool reads: the tool registry and the browser seam. */
export const inject = ['tools', 'browser'] as const

/** The output schema literal. */
const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    stopReason: { type: 'string', required: true },
    detail: { type: 'string', required: true },
    engine: { type: 'string' },
    roundCount: { type: 'integer' },
    transcript: { type: 'string' },
    error: { type: 'string' },
  },
} as const

/** The model-visible render for one outcome. */
function renderBlocks(value: GameOutcome & { detail: string }): ContentBlock[] {
  return [{ type: 'text', text: value.detail }]
}

/** Summarize one outcome into the tool value + detail text. */
function summarize(outcome: GameOutcome): GameOutcome & { detail: string } {
  const engine = outcome.engineUsed === undefined ? '' : `（引擎：${outcome.engineUsed === 'chat' ? 'Qwen3-0.6B' : 'Laya 决策'}）`
  const transcript = outcome.rounds.map(round => `第 ${String(round.round)} 轮：${round.actionText} → ${round.afterText.slice(0, 80)}`).join('\n')
  const detail = [
    `${outcome.ok ? '完成' : '失败'}：${stopReasonText(outcome.stopReason)}${engine}，共 ${String(outcome.rounds.length)} 轮`,
    outcome.error,
    transcript === '' ? undefined : `动作记录：\n${transcript}`,
    outcome.stopReason === 'low-confidence' ? '本地质信不足——请根据下面的最终页面状态接管操作。' : undefined,
    outcome.recommendation !== undefined && outcome.stopReason === 'model-missing' ? `下载建议：${outcome.recommendation.reasonZh}` : undefined,
    outcome.finalState === undefined ? undefined : `最终页面状态（截断）：${outcome.finalState.slice(0, 300)}`,
  ].filter(entry => entry !== undefined).join('\n')
  return {
    ...outcome,
    detail,
    ...(outcome.engineUsed === undefined ? {} : { engine: outcome.engineUsed }),
    roundCount: outcome.rounds.length,
    transcript: transcript === '' ? undefined : transcript,
  } as GameOutcome & { detail: string }
}

function stopReasonText(reason: GameStopReason): string {
  switch (reason) {
    case 'rounds-exhausted': return '达到轮次上限'
    case 'no-actions': return '页面已无可交互元素（可能游戏结束）'
    case 'stuck': return '连续多轮页面无变化（卡住）'
    case 'low-confidence': return '本地质信不足'
    case 'model-missing': return '本地决策模型未安装'
    case 'error': return '执行出错'
    case 'aborted': return '用户中止'
  }
}

/** Plugin entry: register the tool over the composition's host. */
export function apply(ctx: Context): void {
  registerGameTool(ctx.tools, gameHostOf(ctx), {
    progress: applyGameProgress,
    training: async (url, rounds, question) => { await recordGameTraining({ storageGet, storageSet }, url, rounds, question) },
  })
}

/** The faces `game_play` writes besides its host. */
export interface GameToolSinks {
  /** Streams the loop's progress entries to the live game log, under the calling session. */
  progress(sessionId: string | undefined, entry: GameProgress): void
  /** Records the fine-tune samples: one row per played round, asked under `question`. */
  training(url: string, rounds: GameRound[], question: string): Promise<void>
}

/**
 * Register `game_play`.
 * @param tools - the tool registry.
 * @param host - the wired game-agent faces.
 * @param sinks - the live log and the training sample log.
 */
export function registerGameTool(tools: { register(tool: unknown): void }, host: GameHost, sinks: GameToolSinks): void {
  tools.register(defineTool({
    name: 'game_play',
    description: '本地游戏 Agent：把一局网页游戏交给本地决策模型执行。先由你看懂页面，把目标写成一句判定问题（goal），工具对游戏页跑有界的感知→决策→执行循环：每轮抽取页面状态与可点击候选，让本地引擎（真 GPU 用 Qwen3-0.6B 生成，其余用 Laya choice 决策头）在 goal 下选动作并点击；每轮操作会实时显示在对话框。低置信、卡住或模型未安装时如实回报，把局面交回给你判断是否调整 goal 再交接。只读打开+点击页面内元素，不提交表单。',
    parameters: {
      url: { type: 'string', description: '游戏页 URL；缺省时玩当前活动标签页' },
      rounds: { type: 'integer', description: '本段最多玩几轮（默认 10，上限 30）；建议一段 10-15 轮，打完回看局面再决定是否续打' },
      goal: { type: 'string', description: `本局目标的判定问题，一句话、以问句结尾，只用决策模型能从页面状态文本读到的东西表述（例：「为了让小鸟穿过管道缺口，下一步执行哪个动作？」）。缺省时用通用提问「${DEFAULT_GAME_INSTRUCTION}」` },
    },
    isConcurrencySafe: () => false,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => renderBlocks(value as GameOutcome & { detail: string }),
    },
    async execute(args, exec) {
      const p = (args ?? {}) as { url?: unknown; rounds?: unknown; goal?: unknown }
      const url = typeof p.url === 'string' && p.url.trim() !== '' ? p.url.trim() : undefined
      const gameUrl = url ?? '(active tab)'
      const goal = typeof p.goal === 'string' ? p.goal.trim() : ''
      const sessionId = exec.agent?.id
      const outcome = await playGame(
        host,
        url,
        typeof p.rounds === 'number' ? p.rounds : 10,
        {
          ...(goal === '' ? {} : { goal }),
          signal: exec.signal,
          onProgress: (entry) => { sinks.progress(sessionId, entry) },
        },
      )
      await sinks.training(gameUrl, outcome.rounds, goal === '' ? DEFAULT_GAME_INSTRUCTION : goal).catch(() => undefined)
      return summarize(outcome)
    },
    presentCall: () => ({ card: 'generic', title: '游戏 Agent', kind: 'other' }),
  }))
}
