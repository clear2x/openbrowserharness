/**
 * `chrome-sentinel-tool`: the model-facing `sentinel_check` tool — one
 * foreground watch-sentinel check over a page (default: the active tab).
 * Content-hash pre-filter, the on-device Laya yes/no decision, and the same
 * outcome shape the scheduled sentinel records. Read-only: a missing page
 * opens in a background tab and is closed again.
 *
 * @module chrome-sentinel-tool
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-browser'
import { decideInWorker } from './ai-runtime/worker-bridge.ts'
import { MIN_INTERVAL_SEC, runSentinelCheck } from './watch-sentinel.ts'
import type { SentinelHost, SentinelOutcome } from './watch-sentinel.ts'
import { storageGet, storageSet } from '../chrome/storage-client.ts'
import { captureTab, pageText, reloadTab } from './page-access.ts'
import { captureVisualFromDataUrl } from './visual-state.ts'

/** Services the tool reads: the tool registry and the browser seam. */
export const inject = ['tools', 'browser'] as const

/** The model-facing result of one sentinel check. */
interface SentinelToolValue {
  ok: boolean
  status: SentinelOutcome['status'] | 'skipped'
  detail: string
  answerProb?: number
  escalateProb?: number
  evidence?: string
  error?: string
}

/** The output schema literal (kept at module scope, the video-index style). */
const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    status: { type: 'string', required: true },
    detail: { type: 'string', required: true },
    answerProb: { type: 'number' },
    escalateProb: { type: 'number' },
    evidence: { type: 'string' },
    error: { type: 'string' },
  },
} as const

/**
 * Build the engine host over this composition: chrome.storage for the
 * roster/history, the browser provider for page access, the AI worker for
 * the local decision. Escalation is a no-op here — the foreground check
 * RETURNS the outcome to the model instead of delivering it.
 */
function buildHost(ctx: Context): SentinelHost {
  return {
    storageGet,
    storageSet,
    provider: () => ctx.browser.provider,
    pageText: async tabId => await pageText(tabId),
    reloadTab: async tabId => await reloadTab(tabId),
    visualState: async tabId => await captureVisualFromDataUrl(await captureTab(tabId)),
    decide: async (stateText, question) => await decideInWorker(stateText, question) as {
      answerProb: number
      escalateProb: number
      latencyMs: number
    },
    deliver: async () => {
      // Foreground checks return to the model; no inbox delivery here.
    },
  }
}

/**
 * Register the `sentinel_check` tool. Split from apply() so tests drive it
 * with a fake host seam.
 * @param tools - the tool registry face (ctx.tools).
 * @param host - the wired engine host.
 */
export function registerSentinelTool(tools: { register(tool: unknown): void }, host: SentinelHost): void {
  tools.register(defineTool({
    name: 'sentinel_check',
    description: '对目标页面跑一次本地哨兵检查：提取页面文本状态，内容无变化直接返回 quiet-hash；有变化则调用端侧 Laya 决策模型回答是/否问题（默认问「页面是否出现值得关注的业务异动」），返回 answer/escalate 概率与状态快照证据。只读：目标页不在打开状态时后台打开、检查后关闭。不消耗云端 token。',
    parameters: {
      url: { type: 'string', description: '要检查的页面 URL；缺省时检查当前活动标签页' },
      question: { type: 'string', description: '是/否判定问题；缺省用默认异动问题' },
    },
    isConcurrencySafe: () => false,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => renderBlocks(value as SentinelToolValue),
    },
    async execute(args, exec) {
      void exec
      const p = (args ?? {}) as { url?: unknown; question?: unknown }
      let url = typeof p.url === 'string' ? p.url : undefined
      const question = typeof p.question === 'string' && p.question.trim() !== ''
        ? p.question.trim()
        : '这个页面相比上次检查是否出现值得关注的业务异动（如价格/数据显著变化、放量拉升、突然跳水、报错弹窗、公告更新）？'
      if (url === undefined || url.trim() === '') {
        const tabs = await host.provider().tabs()
        const active = tabs.find(tab => tab.active)
        if (active === undefined || active.url === '') {
          return { ok: false, status: 'error', detail: '没有可检查的活动标签页，请传 url 参数' }
        }
        url = active.url
      }
      const targetUrl = url
      // The runtime key is the URL (not a throwaway id) so the content-hash
      // gate carries across calls — "无变化" is a real answer for the model.
      const outcome = await runSentinelCheck(host, sentinelTargetForCheck(targetUrl, question))
      const value: SentinelToolValue = {
        ok: outcome.status !== 'error',
        status: outcome.status,
        detail: outcome.detail,
        ...(outcome.answerProb === undefined ? {} : { answerProb: outcome.answerProb }),
        ...(outcome.escalateProb === undefined ? {} : { escalateProb: outcome.escalateProb }),
        ...(outcome.status !== 'quiet-hash' ? { evidence: '（快照已用于本地判定；如需完整原文请用 page_extract_text）' } : {}),
      }
      return value
    },
    presentCall: () => ({ card: 'generic', title: '哨兵检查', kind: 'other' }),
  }))
}

/** A throwaway target for one foreground check (never persisted). The id is
    URL-derived so the engine's per-target hash runtime carries across calls. */
function sentinelTargetForCheck(url: string, question: string): Parameters<typeof runSentinelCheck>[1] {
  return {
    id: ['foreground', url].join(':'),
    url,
    question,
    intervalSec: MIN_INTERVAL_SEC,
    sessionId: '',
    enabled: true,
  }
}

/** The model-visible render for one outcome (one text block per call). */
function renderBlocks(value: SentinelToolValue): ContentBlock[] {
  const probs = value.answerProb === undefined ? '' : `（answer=${String(value.answerProb)} escalate=${String(value.escalateProb ?? 0)}）`
  const evidence = value.evidence === undefined ? '' : `\n状态快照（截断）：\n${value.evidence}`
  return [{ type: 'text', text: `${value.ok ? '完成' : '失败'}：${value.detail}${probs}${evidence}` }]
}

/** Plugin entry: register the tool over the composition's host. */
export function apply(ctx: Context): void {
  registerSentinelTool(ctx.tools, buildHost(ctx))
}
