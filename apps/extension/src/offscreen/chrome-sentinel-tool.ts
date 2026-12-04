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
import { MIN_INTERVAL_SEC, SENTINEL_TARGETS_KEY, listTargets, runSentinelCheck, saveTargets } from './watch-sentinel.ts'
import type { SentinelHost, SentinelOutcome, SentinelTarget } from './watch-sentinel.ts'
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

/** Plugin entry: register the tools over the composition's host. */
export function apply(ctx: Context): void {
  registerSentinelTool(ctx.tools, buildHost(ctx))
  registerSentinelWatchTools(ctx.tools, rosterFace())
}

// ── 哨兵盯盘管理工具（sentinel_watch / sentinel_targets / sentinel_unwatch）──
// The model-facing seam that turns「盯盘哨兵」into an interactive setup: the
// agent asks what to watch, registers the target here, and the scheduled
// engine (chrome-sentinel-host tick) takes over — escalations ride the
// sessionSink back into the registering session for the model to analyze.

/** One roster row as the tool result projects it. */
interface WatchRow {
  id: string
  name?: string
  url: string
  question: string
  intervalSec: number
  mode: string
  enabled: boolean
  sessionId: string
}

interface WatchToolValue {
  ok: boolean
  detail: string
  targets?: WatchRow[]
  removed?: string
  error?: string
}

const WATCH_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    detail: { type: 'string', required: true },
    targets: { type: 'array', items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', required: true },
        name: { type: 'string' },
        url: { type: 'string', required: true },
        question: { type: 'string', required: true },
        intervalSec: { type: 'number', required: true },
        mode: { type: 'string', required: true },
        enabled: { type: 'boolean', required: true },
        sessionId: { type: 'string', required: true },
      },
    } },
    removed: { type: 'string' },
    error: { type: 'string' },
  },
} as const

function watchRow(target: SentinelTarget): WatchRow {
  return {
    id: target.id,
    ...(target.name !== undefined ? { name: target.name } : {}),
    url: target.url,
    question: target.question,
    intervalSec: target.intervalSec,
    mode: target.mode ?? 'text',
    enabled: target.enabled,
    sessionId: target.sessionId,
  }
}

function renderWatchBlocks(value: WatchToolValue): ContentBlock[] {
  const rows = (value.targets ?? []).map(target =>
    `- ${target.name ?? target.url}｜${target.url}｜${String(target.intervalSec)}s｜${target.mode}${target.enabled ? '' : '（已停用）'}`)
    .join('\n')
  const list = value.targets === undefined ? '' : (value.targets.length === 0 ? '\n（当前没有盯盘目标）' : `\n${rows}`)
  const removed = value.removed === undefined ? '' : `\n已停盯：${value.removed}`
  return [{ type: 'text', text: `${value.ok ? '完成' : '失败'}：${value.detail}${list}${removed}` }]
}

/** The roster storage face (the same store the panel's sentinel.* RPC writes). */
function rosterFace(): Pick<SentinelHost, 'storageGet' | 'storageSet'> {
  return { storageGet, storageSet }
}

/** Validate the url the watch tools share. */
function watchUrlError(url: unknown): string | undefined {
  if (typeof url !== 'string' || url.trim() === '') return '缺少 url 参数'
  if (!/^https?:\/\//.test(url.trim())) return 'url 必须是 http(s) 页面地址'
  return undefined
}

/**
 * Register the watch-management tools over the roster store. Split from
 * apply() so tests drive them with a fake roster host and a stub exec.
 * @param tools - the tool registry face (ctx.tools).
 * @param store - the storage face for the target roster.
 */
export function registerSentinelWatchTools(tools: { register(tool: unknown): void }, store: Pick<SentinelHost, 'storageGet' | 'storageSet'>): void {
  tools.register(defineTool({
    name: 'sentinel_watch',
    description: '注册一个持久盯盘目标：后台哨兵按间隔抓取页面（SHA-256 无变化直接跳过），跑端侧 Laya 决策，判定变化即把证据投递到当前会话（模型收到后按盯盘预设格式分析）。每个目标升级后有 10 分钟投递冷却；开关与历史在「自动化 → 哨兵」。用本工具把用户口述的盯盘需求（页面 + 关注的技术指标）落成哨兵目标。',
    parameters: {
      url: { type: 'string', description: '要盯的页面 URL（http/https）' },
      question: { type: 'string', description: '是/否判定问题；把用户要盯的指标翻译成一句话（如「页面是否出现急拉/跳水/涨停等异动」）；缺省用默认异动问题' },
      name: { type: 'string', description: '目标显示名（如「示范科技分时图」）；缺省用 URL' },
      intervalSec: { type: 'string', description: '检查间隔秒（10-3600，缺省 30）；盯盘建议 15-30' },
      mode: { type: 'string', description: '状态提取方式：text 读页面文本（快、稳）；visual 截图走本地 OCR（图形化分时图/K线等 canvas 页面用）' },
      reload: { type: 'string', description: '每次检查前是否强制刷新页面（仅服务器渲染型行情页需要；模拟页/单页应用不要开）' },
    },
    isConcurrencySafe: () => true,
    output: { schema: WATCH_OUTPUT_SCHEMA, render: (_args, value) => renderWatchBlocks(value as WatchToolValue) },
    async execute(args, exec) {
      const p = (args ?? {}) as Record<string, unknown>
      const urlError = watchUrlError(p.url)
      if (urlError !== undefined) return { ok: false, detail: urlError, error: urlError }
      const sessionId = exec.agent?.id
      if (sessionId === undefined || sessionId === '') {
        return { ok: false, detail: '缺少投递会话（当前调用未绑定会话）', error: 'missing-session' }
      }
      const url = (p.url as string).trim()
      const targets = await listTargets(store)
      // Same URL replaces the previous target (re-watch is an update):
      // unspecified fields keep the existing target's values so a one-field
      // re-watch (e.g. only a new question wording) never silently downgrades
      // the mode or interval the user already settled on.
      const existing = targets.find(entry => entry.url === url)
      const question = typeof p.question === 'string' && p.question.trim() !== ''
        ? p.question.trim()
        : existing?.question ?? '这个页面相比上次检查是否出现值得关注的业务异动（如价格/数据显著变化、放量拉升、突然跳水、报错弹窗、公告更新）？'
      const mode = p.mode === 'visual' || p.mode === 'text'
        ? p.mode
        : existing?.mode ?? 'text'
      const intervalRaw = Number(p.intervalSec)
      const intervalSec = Number.isFinite(intervalRaw) && intervalRaw >= MIN_INTERVAL_SEC
        ? Math.min(3600, Math.floor(intervalRaw))
        : existing?.intervalSec ?? 30
      const minted = globalThis.crypto.randomUUID?.() ?? `t${String(Date.now())}`
      const target: SentinelTarget = {
        id: existing?.id ?? `sentinel-${minted.slice(0, 8)}`,
        ...(typeof p.name === 'string' && p.name.trim() !== ''
          ? { name: p.name.trim() }
          : existing?.name !== undefined ? { name: existing.name } : {}),
        url,
        question,
        intervalSec,
        sessionId,
        enabled: true,
        ...(p.reload === true || p.reload === 'true'
          ? { reload: true }
          : p.reload === false || p.reload === 'false'
            ? {}
            : existing?.reload === true ? { reload: true } : {}),
        ...(mode === 'visual' ? { mode } : {}),
      }
      const index = targets.findIndex(entry => entry.id === target.id)
      if (index >= 0) targets[index] = target
      else targets.push(target)
      await saveTargets(store, targets)
      return {
        ok: true,
        detail: `盯盘已注册：${target.name ?? target.url}｜每 ${String(intervalSec)} 秒检查｜${mode === 'visual' ? '视觉模式（截图+本地 OCR）' : '文本模式'}｜异动证据将投递到当前会话。注意：升级后同目标 10 分钟内不再重复投递；历史与开关在「自动化 → 哨兵」。`,
        targets: [watchRow(target)],
      }
    },
    presentCall: () => ({ card: 'generic', title: '哨兵盯盘注册', kind: 'other' }),
  }))

  tools.register(defineTool({
    name: 'sentinel_targets',
    description: '列出当前全部持久盯盘目标（URL/判定问题/间隔/模式/开关状态）。',
    parameters: {},
    isConcurrencySafe: () => true,
    output: { schema: WATCH_OUTPUT_SCHEMA, render: (_args, value) => renderWatchBlocks(value as WatchToolValue) },
    async execute() {
      const targets = await listTargets(store)
      return {
        ok: true,
        detail: targets.length === 0 ? '当前没有盯盘目标' : `共 ${String(targets.length)} 个盯盘目标`,
        targets: targets.map(watchRow),
      }
    },
    presentCall: () => ({ card: 'generic', title: '哨兵目标列表', kind: 'other' }),
  }))

  tools.register(defineTool({
    name: 'sentinel_unwatch',
    description: '停止盯盘：按 url（或目标 id）移除持久哨兵目标，后台检查即停。',
    parameters: {
      url: { type: 'string', description: '要停盯的页面 URL（与 id 二选一）' },
      id: { type: 'string', description: '要停盯的目标 id（sentinel_targets 返回的 id）' },
    },
    isConcurrencySafe: () => true,
    output: { schema: WATCH_OUTPUT_SCHEMA, render: (_args, value) => renderWatchBlocks(value as WatchToolValue) },
    async execute(args) {
      const p = (args ?? {}) as Record<string, unknown>
      const targets = await listTargets(store)
      const id = typeof p.id === 'string' && p.id.trim() !== '' ? p.id.trim() : undefined
      const url = typeof p.url === 'string' ? p.url.trim() : undefined
      const index = targets.findIndex(entry => (id !== undefined && entry.id === id) || (url !== undefined && entry.url === url))
      if (index < 0) return { ok: false, detail: '没有匹配的盯盘目标', error: 'not-found' }
      const [removed] = targets.splice(index, 1)
      await saveTargets(store, targets)
      return {
        ok: true,
        detail: `已停盯：${removed?.name ?? removed?.url ?? id ?? url}`,
        ...(removed?.id !== undefined ? { removed: removed.id } : {}),
      }
    },
    presentCall: () => ({ card: 'generic', title: '哨兵停盯', kind: 'other' }),
  }))
}

/** Test seam: re-export the roster storage key for specs. */
export { SENTINEL_TARGETS_KEY }
