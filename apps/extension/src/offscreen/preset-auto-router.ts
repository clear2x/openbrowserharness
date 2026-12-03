/**
 * Automatic Agent Preset router: selects the best matching preset for a user
 * prompt using fast keyword + active-tab URL rules first, with optional
 * on-device `embed-e5-small` semantic similarity fallback for custom or
 * ambiguous prompts.
 *
 * @module preset-auto-router
 */
import type { StoredAgentPreset } from '../shared/shipped-agent-presets.ts'

/** Result of one preset routing evaluation. */
export interface PresetRouteDecision {
  presetId: string
  reason: string
  source: 'rule' | 'embedding'
}

/** Optional on-device embedding function (e.g. `embedInWorker`). */
export type PresetEmbedFn = (
  query: string,
  passages: string[],
) => Promise<{ query: number[]; passages: number[][] }>

/** Input to `routeAgentPreset`. */
export interface PresetRouteInput {
  userText: string
  activeTabUrl?: string
  presets: readonly StoredAgentPreset[]
  currentPresetId?: string
  embed?: PresetEmbedFn
}

interface RuleEntry {
  presetId: string
  reason: string
  test: (text: string, url: string) => boolean
}

const STOCK_RE = /股市|股票|大盘|A股|港股|美股|个股|K线|板块|涨停|跌停|复盘|看盘|行情|财经\s*up|财经博主|基金|期货|牛市|熊市|操盘/i
const BILI_TEXT_RE = /b站|bilibili|哔哩哔哩|BV[0-9A-Z]{6,}|up主|弹幕|番剧|投币|三连|b站动态/i
const BILI_ACTION_RE = /视频|评论|动态|投稿|合集|收藏|关注|看下|看看|总结|逐帧/i
const DEV_PROBE_RE = /调试|报错|控制台|console|network|抓包|请求失败|接口返回|DOM结构|元素样式|CSS样式|排查bug|页面报错/i
const MONITOR_RE = /监控|盯盘|盯着|定时检查|价格变动|降价提醒|有货通知|库存变化|页面哨兵|变化提醒/i
const RESEARCH_RE = /深度调研|深度研究|多来源|交叉验证|对比评测|竞品分析|写一份报告|系统调研|全面调研/i
const CORDIS_RE = /创建.*预设|新建.*预设|定制.*agent|写一个.*预设|设计.*预设/i
const PTC_RE = /批量处理|批量抓取|写个脚本|程序化执行|run_code|用代码批量/i

const RULES: readonly RuleEntry[] = [
  {
    presetId: 'stock-watcher',
    reason: '命中股市/财经分析规则',
    test: text => STOCK_RE.test(text),
  },
  {
    presetId: 'bilibili-assistant',
    reason: '命中 B 站任务规则',
    test: (text, url) => BILI_TEXT_RE.test(text) || (url.includes('bilibili.com') && BILI_ACTION_RE.test(text)),
  },
  {
    presetId: 'dev-probe',
    reason: '命中页面调试规则',
    test: text => DEV_PROBE_RE.test(text),
  },
  {
    presetId: 'page-monitor',
    reason: '命中页面监控规则',
    test: text => MONITOR_RE.test(text),
  },
  {
    presetId: 'web-research',
    reason: '命中深度调研规则',
    test: text => RESEARCH_RE.test(text),
  },
  {
    presetId: 'cordis',
    reason: '命中预设创作规则',
    test: text => CORDIS_RE.test(text),
  },
  {
    presetId: 'ptc',
    reason: '命中程序化批量执行规则',
    test: text => PTC_RE.test(text),
  },
]

function dot(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length)
  let sum = 0
  for (let i = 0; i < len; i += 1) {
    sum += (a[i] ?? 0) * (b[i] ?? 0)
  }
  return sum
}

/** Minimum cosine similarity for embedding fallback to trigger a switch. */
const EMBED_MIN_SCORE = 0.80
/** Minimum margin over the runner-up preset to avoid noisy switches. */
const EMBED_MIN_MARGIN = 0.03

/**
 * Decide whether the user's message should switch the active agent preset.
 * Returns `undefined` when no preset clearly matches or the matched preset is
 * already active.
 * @param input - user text, active tab URL, available presets, current preset, and optional embedder.
 * @returns the routing decision, or `undefined` to keep the current preset.
 */
export async function routeAgentPreset(input: PresetRouteInput): Promise<PresetRouteDecision | undefined> {
  const text = input.userText.trim()
  if (text.length === 0) return undefined
  const url = (input.activeTabUrl ?? '').toLowerCase()
  const available = new Set(input.presets.map(p => p.id))

  // 1. Deterministic keyword + URL rules.
  for (const rule of RULES) {
    if (!available.has(rule.presetId)) continue
    if (rule.test(text, url)) {
      if (rule.presetId === input.currentPresetId) return undefined
      return { presetId: rule.presetId, reason: rule.reason, source: 'rule' }
    }
  }

  // 2. Optional on-device e5-small semantic fallback (covers custom presets too).
  if (input.embed !== undefined) {
    const candidates = input.presets.filter(p =>
      p.id !== 'standard' && p.id !== 'minimal' && typeof p.description === 'string' && p.description.trim().length > 0,
    )
    if (candidates.length > 0) {
      try {
        const passages = candidates.map(p => `${p.name ?? p.id}：${p.description ?? ''}`)
        const { query, passages: vectors } = await input.embed(text, passages)
        let bestIdx = -1
        let bestScore = -1
        let secondScore = -1
        for (let i = 0; i < vectors.length; i += 1) {
          const score = dot(query, vectors[i] ?? [])
          if (score > bestScore) {
            secondScore = bestScore
            bestScore = score
            bestIdx = i
          } else if (score > secondScore) {
            secondScore = score
          }
        }
        const winner = bestIdx >= 0 ? candidates[bestIdx] : undefined
        if (
          winner !== undefined
          && bestScore >= EMBED_MIN_SCORE
          && (candidates.length === 1 || bestScore - secondScore >= EMBED_MIN_MARGIN)
        ) {
          if (winner.id === input.currentPresetId) return undefined
          return {
            presetId: winner.id,
            reason: `本地模型 e5-small 语义匹配（相似度 ${bestScore.toFixed(2)}）`,
            source: 'embedding',
          }
        }
      } catch {
        // Embedding fallback is best-effort; never block message submission.
      }
    }
  }

  return undefined
}
