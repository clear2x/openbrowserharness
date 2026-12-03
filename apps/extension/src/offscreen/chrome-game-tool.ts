/**
 * `chrome-game-tool`: the model-facing `game_play` tool — the bounded
 * game-agent loop over a web game page. Perception→decision→actuation with
 * the device-adaptive engine (Qwen3-0.6B on a real GPU, Laya everywhere
 * else); low confidence or a missing engine returns the download
 * recommendation / the game state so the calling model can take over.
 *
 * @module chrome-game-tool
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { gameHostOf, playGame } from './game-agent.ts'
import type { GameOutcome } from './game-agent.ts'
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

function stopReasonText(reason: GameOutcome['stopReason']): string {
  switch (reason) {
    case 'rounds-exhausted': return '达到轮次上限'
    case 'no-actions': return '页面已无可交互元素（可能游戏结束）'
    case 'stuck': return '连续多轮页面无变化（卡住）'
    case 'low-confidence': return '本地质信不足'
    case 'model-missing': return '本地决策模型未安装'
    case 'error': return '执行出错'
  }
}

/** Plugin entry: register the tool over the composition's host. */
export function apply(ctx: Context): void {
  const host = gameHostOf(ctx)
  ctx.tools.register(defineTool({
    name: 'game_play',
    description: '本地游戏 Agent：对网页游戏页跑一个有界感知→决策→执行循环。每轮抽取页面状态与可点击候选，按设备档位用本地引擎（真 GPU 用 Qwen3-0.6B 生成，其余用 Laya choice 决策头）选动作并点击，低置信或模型未安装时如实回报并附下载建议，把状态交回给你接管。只读打开+点击页面内元素，不提交表单。',
    parameters: {
      url: { type: 'string', description: '游戏页 URL；缺省时玩当前活动标签页' },
      rounds: { type: 'integer', description: '最多玩几轮（默认 10，上限 30）' },
    },
    isConcurrencySafe: () => false,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => renderBlocks(value as GameOutcome & { detail: string }),
    },
    async execute(args, exec) {
      void exec
      const p = (args ?? {}) as { url?: unknown; rounds?: unknown }
      const gameUrl = typeof p.url === 'string' && p.url.trim() !== '' ? p.url.trim() : '(active tab)'
      const outcome = await playGame(
        host,
        typeof p.url === 'string' && p.url.trim() !== '' ? p.url.trim() : undefined,
        typeof p.rounds === 'number' ? p.rounds : 10,
      )
      // The fine-tune pipeline's game samples: one row per played round.
      await recordGameTraining({ storageGet, storageSet }, gameUrl, outcome.rounds).catch(() => undefined)
      return summarize(outcome)
    },
    presentCall: () => ({ card: 'generic', title: '游戏 Agent', kind: 'other' }),
  }))
}
