/**
 * Device-adaptive decision-model recommendation: reads the device probe and
 * the install states, answers which on-device model the game agent (and the
 * services card) should prefer, with the reason in zh for the UI.
 *
 * Tiers:
 *  - real WebGPU + chat model installed → the generative model ( richest
 *    state understanding);
 *  - otherwise → the Laya decision model (CPU/WASM, any device, millisecond);
 *  - neither installed → the Laya row as the download recommendation (smaller,
 *    CPU-tier, works everywhere); a real-GPU machine also sees the chat row
 *    as an optional upgrade.
 *
 * @module ai-runtime/recommend
 */
import type { DeviceProbe } from './types.ts'
import { captionCapable } from './caption-run.ts'

/** One recommendation: which id to prefer and what to tell the user. */
export interface ModelRecommendation {
  /** The catalog id to use/prefer, or undefined when nothing is installed. */
  recommendedId?: string
  /** The download suggestion when the preferred model is missing. */
  downloadSuggestionId?: string
  /** The zh reason for the services card / tool output. */
  reasonZh: string
}

/**
 * Recommend a decision model from the device tier and the catalog views.
 * @param probe - the cached device probe (webgpu tier).
 * @param models - the catalog views (install states); a narrow structural
 *   subset (id + state) so manager views and test doubles both satisfy it.
 * @returns the recommendation.
 */
export function recommendDecisionModel(probe: Pick<DeviceProbe, 'webgpu'>, models: readonly { id: string; state?: string }[]): ModelRecommendation {
  const stateOf = (id: string): string => models.find(model => model.id === id)?.state ?? 'unavailable'
  const gpu = captionCapable(probe.webgpu)
  const chatReady = stateOf('chat-qwen3-06b') === 'ready'
  // int8 is the default row; the fp16 export only surfaces when it is the
  // sole installed variant.
  const layaReadyId = stateOf('decision-laya-mm-int8') === 'ready'
    ? 'decision-laya-mm-int8'
    : stateOf('decision-laya-mm') === 'ready'
      ? 'decision-laya-mm'
      : undefined
  if (gpu && chatReady) {
    return { recommendedId: 'chat-qwen3-06b', reasonZh: '真 GPU 且生成模型已就绪：用 Qwen3-0.6B 理解复杂游戏状态' }
  }
  if (layaReadyId !== undefined) {
    return {
      recommendedId: layaReadyId,
      ...(gpu && !chatReady ? { downloadSuggestionId: 'chat-qwen3-06b' } : {}),
      reasonZh: gpu
        ? 'Laya 决策已就绪（毫秒级）；此设备支持 WebGPU，可另装 Qwen3-0.6B 获得更强状态理解'
        : 'Laya 决策已就绪（毫秒级，任意设备）',
    }
  }
  return {
    ...(gpu && !chatReady ? { downloadSuggestionId: 'chat-qwen3-06b' } : { downloadSuggestionId: 'decision-laya-mm-int8' }),
    reasonZh: gpu
      ? '建议先装 Laya 决策（任意设备毫秒级）；真 GPU 也可装 Qwen3-0.6B 获得更强状态理解'
      : '建议安装 Laya 决策模型（int8 档约 947MB，CPU 即可运行，毫秒级判定）',
  }
}
