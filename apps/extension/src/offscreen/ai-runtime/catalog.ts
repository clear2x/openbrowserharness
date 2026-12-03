/**
 * The on-device model catalog: every model the runtime may ever load, with a
 * HARD 1 GiB per-model size ceiling. Entries ship in two states — `planned`
 * rows are the announced roadmap (visible in the services card, no download
 * path yet), while later batches flip entries to concrete, downloadable
 * specs. Size budgets are product decisions, not runtime checks alone: the
 * {@link assertCatalogWithinBudget} gate runs in tests and at mount, so a
 * catalog edit that breaks the ceiling fails loudly instead of shipping.
 *
 * @module ai-runtime/catalog
 */
import { AiLocalError } from './types.ts'

/** The hard per-model ceiling: no on-device model may exceed 1 GiB. */
export const MAX_MODEL_BYTES = 1024 * 1024 * 1024

/** One catalog entry's inference task family. */
export type AiLocalTask = 'embedding' | 'ocr' | 'caption' | 'asr' | 'decision' | 'chat'

/** One declared on-device model. */
export interface AiLocalModelSpec {
  /** The stable id (OPFS/state keys derive from it). */
  id: string
  /** The user-facing name. */
  label: string
  /** The task family (drives which pipeline loads the entry). */
  task: AiLocalTask
  /** The one-line product purpose shown in the services card. */
  purposeZh: string
  /** The declared (or estimated, for planned rows) download size. */
  declaredBytes: number
  /** `webgpu` entries refuse to load without a real GPU adapter. */
  minDevice: 'any' | 'webgpu'
  /** Planned rows are roadmap-only: no download, no load. */
  planned: boolean
}

/**
 * The shipped catalog. Sizes are the quantized artifact sizes the landing
 * batches pin (estimates until then); every row stays far below the ceiling.
 */
export const AI_LOCAL_CATALOG: readonly AiLocalModelSpec[] = [
  {
    id: 'embed-e5-small',
    label: 'multilingual-e5-small 嵌入',
    task: 'embedding',
    purposeZh: '复杂网页元素语义定位（page_find_related，大页面快照后自动引导）',
    declaredBytes: 113 * 1024 * 1024,
    minDevice: 'any',
    planned: false,
  },
  {
    id: 'ocr-ppocr-mobile',
    label: 'PaddleOCR 移动版 识别',
    task: 'ocr',
    purposeZh: '网页图片/图表/Canvas/视频帧文字提取（page_ocr、截图自动附带 OCR，中文强）',
    declaredBytes: 16 * 1024 * 1024,
    minDevice: 'any',
    planned: false,
  },
  {
    id: 'caption-smolvlm2-256m',
    label: 'SmolVLM2-256M 视频描述',
    task: 'caption',
    purposeZh: '网页/图片/视频画面本地理解（page_describe_image，无视觉主模型也能看图，需 GPU）',
    declaredBytes: 258 * 1024 * 1024,
    minDevice: 'webgpu',
    planned: false,
  },
  {
    id: 'asr-whisper-base',
    label: 'Whisper base 转写',
    task: 'asr',
    purposeZh: '无字幕视频与音频本地语音转写（多语言，后台索引档）',
    declaredBytes: 74 * 1024 * 1024,
    minDevice: 'any',
    planned: false,
  },
  {
    id: 'asr-whisper-small',
    label: 'Whisper small 转写',
    task: 'asr',
    purposeZh: '无字幕视频的本地语音转写（更高质量的中文档）',
    declaredBytes: 280 * 1024 * 1024,
    minDevice: 'any',
    planned: true,
  },
  {
    id: 'decision-laya-mm-int8',
    label: 'Laya 决策 (mmBERT·int8)',
    task: 'decision',
    purposeZh: '页面哨兵本地初筛与元素精排（是/否判断、多选一、自带升级/拒答动作，毫秒级；int8 量化档，运行期内存更省，默认推荐）',
    declaredBytes: 947_262_561,
    minDevice: 'any',
    planned: false,
  },
  {
    id: 'decision-laya-mm',
    label: 'Laya 决策 (mmBERT·fp16 备用)',
    task: 'decision',
    purposeZh: '同上的 fp16 备用档：运行期把权重展开为 fp32（约 1.3GB），内存紧张的设备可能被系统回收；优先安装 int8 档',
    declaredBytes: 681_058_307,
    minDevice: 'any',
    planned: false,
  },
  {
    id: 'chat-qwen3-06b',
    label: 'Qwen3-0.6B 生成',
    task: 'chat',
    purposeZh: '本地生成式小模型（游戏 Agent 自主决策、复杂状态推理；需真 GPU）',
    declaredBytes: 581_000_000,
    minDevice: 'webgpu',
    planned: false,
  },
  {
    id: 'decision-startlux-08b',
    label: 'StartLux 决策 0.8B',
    task: 'decision',
    purposeZh: '中文决策模型 Instant 档（权重已开源；浏览器运行需 ONNX q4 转换，敬请期待）',
    declaredBytes: 520_000_000,
    minDevice: 'any',
    planned: true,
  },
]

/**
 * Validate the catalog invariants loudly: unique ids, positive sizes, and the
 * hard 1 GiB ceiling on every row.
 * @param catalog - the catalog to validate.
 * @throws AiLocalError when any invariant breaks.
 */
export function assertCatalogWithinBudget(catalog: readonly AiLocalModelSpec[]): void {
  const seen = new Set<string>()
  for (const spec of catalog) {
    if (seen.has(spec.id)) {
      throw new AiLocalError(`模型 id 重复：${spec.id}`, 'AI_LOCAL_CATALOG_INVALID')
    }
    seen.add(spec.id)
    if (!Number.isInteger(spec.declaredBytes) || spec.declaredBytes <= 0 || spec.declaredBytes > MAX_MODEL_BYTES) {
      throw new AiLocalError(
        `模型 ${spec.id} 的声明体积 ${String(spec.declaredBytes)} 违反 1GB 上限约定`,
        'AI_LOCAL_CATALOG_INVALID',
      )
    }
  }
}
