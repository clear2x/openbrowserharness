/**
 * `chrome-ai-local-assist`: turns ready on-device AI models into proactive,
 * general-purpose webpage capabilities across every preset and every website:
 *
 * 1. **Dynamic system-prompt context (`chrome:ai-local`)**: reads the live
 *    in-memory ready snapshot from `ctx.aiLocal` and tells the model which
 *    local models are ALREADY installed right now and when to prefer them
 *    (silent when no local models are installed).
 * 2. **Universal webpage visual tools (`page_ocr`, `page_describe_image`)**:
 *    work on ANY website (charts, images, canvases, embedded notices, video
 *    frames) and work EVEN WHEN the main LLM is text-only (no image-input
 *    route required). Support optional CSS `selector` cropping.
 * 3. **Automatic post-tool enhancement (`tools/post-execute`)**:
 *    - Dense `page_snapshot` (`elements.length >= snapshotHintThreshold`) +
 *      ready `embed-e5-small` → reminds the model it can call
 *      `page_find_related` directly.
 *    - Successful `page_screenshot` + ready `ocr-ppocr-mobile` → runs local
 *      PaddleOCR on the captured PNG and attaches crisp extracted text.
 *    - Failed `page_screenshot` due to text-only model → guides the model to
 *      call `page_ocr` / `page_describe_image` instead.
 *
 * @module chrome-ai-local-assist
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-browser'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed, UserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { captionCapable } from './ai-runtime/caption-run.ts'
import { modelInstalled, OCR_PPOCR_MOBILE_SPEC, opfsModelStore } from './ai-runtime/models.ts'
import { hasTransformersModelInCache } from './ai-runtime/tjs-cache.ts'
import type { WebGpuTier } from './ai-runtime/types.ts'
import { captionInWorker, ocrInWorker } from './ai-runtime/worker-bridge.ts'
import type {} from './chrome-ai-runtime.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'ai-local-assist': { kind: 'ai-local-assist' } & ContextFormed
  }
}

export const name = 'chrome-ai-local-assist'

export const inject = ['tools', 'browser', 'systemPrompt', 'aiLocal'] as const

/** Plugin config: thresholds validated at load time. */
export interface Config {
  /** Minimum `page_snapshot` element count before nudging `page_find_related` (default 60). */
  snapshotHintThreshold?: number
}

/** Schemastery config with defaults. */
export const Config: z<Config> = z.object({
  snapshotHintThreshold: z.number().default(60),
})

/** Per-tool execution budget (capture + optional crop + worker inference). */
const VISUAL_TOOL_TIMEOUT_MS = 180_000

/** Build a model-visible notice labeled `ai-local-assist`. */
export function aiLocalNotice(summary: string, text: string): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind: 'ai-local-assist',
      form: 'notice',
      summary: boundContextSummary(summary),
    },
  })
}

/**
 * Render the dynamic system-prompt context listing currently ready local AI
 * models and actionable triggers. Returns an empty string when no local model
 * is ready so deployments without local downloads pay zero prompt tokens.
 * @param snapshot - live ready ids and probed WebGPU tier.
 */
export function renderAiLocalContext(snapshot: {
  webgpu: WebGpuTier
  readyIds: readonly string[]
}): string {
  const ready = new Set(snapshot.readyIds)
  const lines: string[] = []
  if (ready.has('embed-e5-small')) {
    lines.push('- **语义定位（multilingual-e5-small，已就绪）**：面对元素多、导航复杂或快照很长的网页，**优先直接调用 `page_find_related(tab_id, task)`** 按任务语义筛选目标元素及 selector，再交给 `page_click` / `page_type` / `page_batch_actions`，比逐行翻快照更快更准。')
  }
  if (ready.has('ocr-ppocr-mobile')) {
    lines.push('- **本地 OCR 文字识别（PaddleOCR，已就绪）**：需要读取页面图片、图表数值、Canvas、扫描件、视频烧录字幕、不可选文字，或当前主模型不支持图片输入时，**主动调用 `page_ocr(tab_id, selector?)`** 提取精准中文/英文文字；调用 `page_screenshot` 时也会自动附带本地 OCR 文字。')
  }
  if (ready.has('caption-smolvlm2-256m') && captionCapable(snapshot.webgpu)) {
    lines.push('- **本地视觉描述（SmolVLM2-256M，WebGPU 已就绪）**：当前主模型不支持图片输入，或需要快速理解网页插图、图表趋势、弹窗或视频画面时，**主动调用 `page_describe_image(tab_id, selector?, question?)`**（自动融合本地 OCR 文字），离线运行且零额外 API 成本。')
  }
  if (ready.has('asr-whisper-base')) {
    lines.push('- **本地语音转写（Whisper-base，已就绪）**：无官方字幕的视频/音频索引场景可使用本地语音转写。')
  }
  if (lines.length === 0) return ''
  return [
    '本机端侧 AI 模型已就绪（离线本地推理，无需额外 API 费用），符合场景时请主动优先使用：',
    ...lines,
  ].join('\n')
}

/** Cropped viewport region measured in CSS pixels plus device pixel ratio. */
interface CropRect {
  x: number
  y: number
  width: number
  height: number
  dpr: number
}

/** Query an element's viewport bounding box without mutating page state. */
async function readElementRect(ctx: Context, tabId: number, selector: string): Promise<CropRect | undefined> {
  const expression = `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height, dpr: window.devicePixelRatio || 1 };
  })()`
  const raw = await ctx.browser.provider.evaluate(tabId, expression)
  if (raw === null || typeof raw !== 'object') return undefined
  const r = raw as Partial<CropRect>
  if (
    typeof r.x !== 'number'
    || typeof r.y !== 'number'
    || typeof r.width !== 'number'
    || typeof r.height !== 'number'
    || r.width <= 0
    || r.height <= 0
  ) {
    return undefined
  }
  const dpr = typeof r.dpr === 'number' && Number.isFinite(r.dpr) && r.dpr > 0 ? r.dpr : 1
  return { x: r.x, y: r.y, width: r.width, height: r.height, dpr }
}

/** Decode a PNG buffer, optionally cropping to a CSS rect, into RGBA pixels + PNG data URL. */
async function decodeAndCropPng(
  pngBytes: Uint8Array,
  rect?: CropRect,
): Promise<{ pixels: Uint8ClampedArray; width: number; height: number; dataUrl: string; cropped: boolean }> {
  const blob = new Blob([new Uint8Array(pngBytes)], { type: 'image/png' })
  const bitmap = await createImageBitmap(blob)
  try {
    let sx = 0
    let sy = 0
    let sw = bitmap.width
    let sh = bitmap.height
    let cropped = false
    if (rect !== undefined) {
      const rx = Math.max(0, Math.floor(rect.x * rect.dpr))
      const ry = Math.max(0, Math.floor(rect.y * rect.dpr))
      const rw = Math.min(bitmap.width - rx, Math.ceil(rect.width * rect.dpr))
      const rh = Math.min(bitmap.height - ry, Math.ceil(rect.height * rect.dpr))
      if (rw >= 8 && rh >= 8) {
        sx = rx
        sy = ry
        sw = rw
        sh = rh
        cropped = true
      }
    }
    const canvas = new OffscreenCanvas(sw, sh)
    const context = canvas.getContext('2d')
    if (context === null) throw new Error('Offscreen 2D 上下文不可用')
    context.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh)
    const imageData = context.getImageData(0, 0, sw, sh)
    const outBlob = await canvas.convertToBlob({ type: 'image/png' })
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => {
        if (typeof reader.result === 'string') resolve(reader.result)
        else reject(new Error('图片编码 data URL 失败'))
      }
      reader.onerror = () => { reject(new Error('图片读取失败')) }
      reader.readAsDataURL(outBlob)
    })
    return { pixels: imageData.data, width: sw, height: sh, dataUrl, cropped }
  } finally {
    bitmap.close()
  }
}

/** Decoded, optionally cropped PNG plus the metadata the OCR lane needs. */
interface DecodedPng {
  pixels: Uint8ClampedArray
  width: number
  height: number
  cropped: boolean
}

/** Run local PaddleOCR on PNG bytes (best-effort helper shared by `page_ocr` and screenshot auto-OCR). */
async function runLocalOcrOnPng(
  pngBytes: Uint8Array,
  rect?: CropRect,
): Promise<{ lines: string[]; cropped: boolean }> {
  const decoded: DecodedPng = await decodeAndCropPng(pngBytes, rect)
  const outcome = await ocrInWorker(decoded.pixels, decoded.width, decoded.height) as { lines?: string[] }
  return {
    lines: (outcome.lines ?? []).map(line => line.trim()).filter(line => line.length > 0),
    cropped: decoded.cropped,
  }
}

/** `page_ocr` tool result shape. */
export interface PageOcrValue {
  tabId: number
  selector?: string
  cropped?: boolean
  lines: string[]
  error?: string
}

/** `page_describe_image` tool result shape. */
export interface PageDescribeValue {
  tabId: number
  selector?: string
  cropped?: boolean
  caption?: string
  ocrLines?: string[]
  degradedReason?: string
  error?: string
}

/** Render `page_ocr` output for the model. */
export function formatOcrOutput(value: PageOcrValue): string {
  if (value.error !== undefined) return `[本地AI·OCR / PP-OCRv4-mobile] 失败：${value.error}`
  const scope = value.selector !== undefined
    ? (value.cropped === true ? `元素 ${value.selector}` : `视口（元素 ${value.selector} 未在当前视口内，已退回整视口）`)
    : '当前视口'
  if (value.lines.length === 0) return `[本地AI·OCR / PP-OCRv4-mobile] 已扫描${scope}（tab ${String(value.tabId)}），未识别出明显文字。`
  return `[本地AI·OCR / PP-OCRv4-mobile] 从${scope}（tab ${String(value.tabId)}）提取到 ${String(value.lines.length)} 行文字：\n${value.lines.join('\n')}`
}

/** Render `page_describe_image` output for the model. */
export function formatDescribeOutput(value: PageDescribeValue): string {
  if (value.error !== undefined) return `[本地AI·视觉 / SmolVLM2-256M] 失败：${value.error}`
  const scope = value.selector !== undefined
    ? (value.cropped === true ? `元素 ${value.selector}` : `视口（元素 ${value.selector} 未在当前视口内，已退回整视口）`)
    : '当前视口'
  const parts: string[] = []
  if (value.caption !== undefined && value.caption !== '') {
    parts.push(`[本地AI·视觉 / SmolVLM2-256M] ${scope}（tab ${String(value.tabId)}）画面描述：${value.caption}`)
  } else if (value.degradedReason !== undefined) {
    parts.push(`[本地AI·视觉 / SmolVLM2-256M] ${value.degradedReason}`)
  }
  if (value.ocrLines !== undefined && value.ocrLines.length > 0) {
    parts.push(`[本地AI·OCR / PP-OCRv4-mobile] 同画面提取文字（${String(value.ocrLines.length)} 行）：\n${value.ocrLines.join('\n')}`)
  } else if (parts.length === 0) {
    parts.push(`[本地AI·视觉 / SmolVLM2-256M] 已分析${scope}，未提取到画面描述或文字。`)
  }
  return parts.join('\n\n')
}

/** Prepend one notice while preserving downstream additional contexts. */
function prependContext(ours: UserMessage, theirs: UserMessage[] | undefined): UserMessage[] {
  return [ours, ...theirs ?? []]
}

/** Narrow attachment-store read face used by screenshot auto-OCR. */
interface AttachmentReader {
  readImage(ref: ImageAttachmentRef): Promise<{ data: Uint8Array }>
}

/**
 * Mount the dynamic system prompt, universal local-AI webpage tools, and
 * automatic post-execute enhancers.
 */
export function apply(ctx: Context, config: Config): void {
  const snapshotHintThreshold = config.snapshotHintThreshold ?? 60
  if (!Number.isInteger(snapshotHintThreshold) || snapshotHintThreshold < 1) {
    throw new Error(`chrome-ai-local-assist: invalid snapshotHintThreshold ${String(snapshotHintThreshold)}`)
  }

  // 1. Dynamic system prompt context naming ready local models.
  ctx.systemPrompt.context({
    name: 'chrome:ai-local',
    order: ctx.systemPrompt.getContextOrder('SITE_KNOWLEDGE') + 1,
    text: () => renderAiLocalContext(ctx.aiLocal.readySnapshot()),
  })

  // 2. Universal `page_ocr` tool (works on any webpage, even with text-only LLMs).
  ctx.tools.register(defineTool({
    name: 'page_ocr',
    description: '使用本地 PaddleOCR（离线零费用，中文强）识别当前网页视口或指定 CSS 元素区域内的文字。适合读取图片文字、图表数值、Canvas、扫描件、视频烧录字幕、不可选文本，或当前主模型不支持图片输入时读取画面文字。',
    parameters: {
      tab_id: { type: 'integer', required: true, description: '目标标签页 id。' },
      selector: { type: 'string', description: '可选 CSS selector：仅识别该元素在视口内的区域（如某张 img、canvas 或视频播放器）；省略则识别整个当前视口。' },
    },
    timeoutMs: VISUAL_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          tabId: { type: 'integer', required: true },
          selector: { type: 'string' },
          cropped: { type: 'boolean' },
          lines: { type: 'array', required: true, items: { type: 'string' } },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: formatOcrOutput(value) }],
    },
    presentCall: (args): GenericCallView => ({
      card: 'generic',
      title: args.selector === undefined ? '本地 OCR 识别当前页面' : `本地 OCR：${args.selector.slice(0, 40)}`,
      kind: 'read',
      rawInput: args.selector ?? `tab ${String(args.tab_id)}`,
    }),
    async execute(args): Promise<PageOcrValue> {
      const tabId = args.tab_id
      const selector = typeof args.selector === 'string' && args.selector.trim() !== '' ? args.selector.trim() : undefined
      if (!(await modelInstalled(OCR_PPOCR_MOBILE_SPEC, opfsModelStore()))) {
        return {
          tabId,
          ...(selector === undefined ? {} : { selector }),
          lines: [],
          error: '本地 OCR 模型（PaddleOCR 移动版）尚未下载。请在「服务 → 本地 AI」点击下载后重试。',
        }
      }
      const startedAt = Date.now()
      const rect = selector === undefined ? undefined : await readElementRect(ctx, tabId, selector)
      const shot = await ctx.browser.provider.screenshot(tabId, { fullPage: false })
      const { lines, cropped } = await runLocalOcrOnPng(shot.data, rect)
      await ctx.aiLocal.markReadyFromUse('ocr-ppocr-mobile')
      await ctx.aiLocal.recordUsage({
        capability: 'ocr',
        model: 'PP-OCRv4-mobile',
        durationMs: Date.now() - startedAt,
        detail: `${selector === undefined ? '页面' : '区域'} ${String(lines.length)} 行：${(lines.join(' ') || '(空)').slice(0, 60)}`,
      })
      return {
        tabId,
        ...(selector === undefined ? {} : { selector, cropped }),
        lines,
      }
    },
  }))

  // 3. Universal `page_describe_image` tool (SmolVLM2-256M WebGPU + optional PaddleOCR).
  ctx.tools.register(defineTool({
    name: 'page_describe_image',
    description: '使用本地 SmolVLM2-256M（WebGPU 离线视觉模型）描述当前网页视口或指定元素区域的画面内容，并可在 OCR 就绪时同时提取文字。无需主模型支持图片输入，适合纯文本主模型看图、理解图表/插图/弹窗/视频画面。',
    parameters: {
      tab_id: { type: 'integer', required: true, description: '目标标签页 id。' },
      selector: { type: 'string', description: '可选 CSS selector：聚焦特定图片、图表、弹窗或播放器区域；省略则分析整个当前视口。' },
      question: { type: 'string', description: '可选具体问题（例如「图中的折线趋势是什么」「弹窗提示了什么错误」）；省略则用简短中文描述画面。' },
      include_ocr: { type: 'boolean', description: '是否在本地 OCR 已就绪时一并提取画面文字（默认 true）。' },
    },
    timeoutMs: VISUAL_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          tabId: { type: 'integer', required: true },
          selector: { type: 'string' },
          cropped: { type: 'boolean' },
          caption: { type: 'string' },
          ocrLines: { type: 'array', items: { type: 'string' } },
          degradedReason: { type: 'string' },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: formatDescribeOutput(value) }],
    },
    presentCall: (args): GenericCallView => ({
      card: 'generic',
      title: args.question !== undefined && args.question.trim() !== ''
        ? `本地视觉：${args.question.trim().slice(0, 36)}`
        : args.selector !== undefined
          ? `本地视觉：${args.selector.slice(0, 36)}`
          : '本地视觉描述当前页面',
      kind: 'read',
      rawInput: args.question ?? args.selector ?? `tab ${String(args.tab_id)}`,
    }),
    async execute(args): Promise<PageDescribeValue> {
      const tabId = args.tab_id
      const selector = typeof args.selector === 'string' && args.selector.trim() !== '' ? args.selector.trim() : undefined
      const question = typeof args.question === 'string' && args.question.trim() !== '' ? args.question.trim() : undefined
      const includeOcr = args.include_ocr !== false

      const probe = await ctx.aiLocal.probe()
      const gpuOk = captionCapable(probe.webgpu)
      const snapshot = ctx.aiLocal.readySnapshot()
      const captionReady = gpuOk && (
        snapshot.readyIds.includes('caption-smolvlm2-256m')
        || (await hasTransformersModelInCache('caption-smolvlm2-256m')) === true
      )
      const ocrReady = includeOcr && (await modelInstalled(OCR_PPOCR_MOBILE_SPEC, opfsModelStore()))

      if (!captionReady && !ocrReady) {
        return {
          tabId,
          ...(selector === undefined ? {} : { selector }),
          error: gpuOk
            ? '本地视觉描述模型（SmolVLM2-256M）与本地 OCR 模型均未下载。请在「服务 → 本地 AI」安装后重试。'
            : '当前设备不支持真实 WebGPU（无法运行 SmolVLM2-256M），且本地 OCR 模型未下载。请在「服务 → 本地 AI」安装 PaddleOCR 后使用 page_ocr。',
        }
      }

      const rect = selector === undefined ? undefined : await readElementRect(ctx, tabId, selector)
      const shot = await ctx.browser.provider.screenshot(tabId, { fullPage: false })
      const decoded = await decodeAndCropPng(shot.data, rect)

      let caption: string | undefined
      let degradedReason: string | undefined
      if (captionReady) {
        const capStart = Date.now()
        try {
          const outcome = await captionInWorker(decoded.dataUrl, question) as { caption?: string }
          caption = outcome.caption?.trim() || undefined
          if (caption !== undefined) {
            await ctx.aiLocal.markReadyFromUse('caption-smolvlm2-256m')
            await ctx.aiLocal.recordUsage({
              capability: 'caption',
              model: 'SmolVLM2-256M',
              durationMs: Date.now() - capStart,
              detail: caption.slice(0, 80),
            })
          }
        } catch (error: unknown) {
          degradedReason = `本地视觉描述调用失败（${error instanceof Error ? error.message : String(error)}），已保留 OCR 结果。`
        }
      } else {
        degradedReason = gpuOk
          ? '本地视觉描述模型（SmolVLM2-256M）尚未下载，已自动降级为本地 OCR 文字提取。'
          : '当前设备无真实 WebGPU，已自动降级为本地 OCR 文字提取。'
      }

      let ocrLines: string[] | undefined
      if (ocrReady) {
        const ocrStart = Date.now()
        try {
          const outcome = await ocrInWorker(decoded.pixels, decoded.width, decoded.height) as { lines?: string[] }
          ocrLines = (outcome.lines ?? []).map(line => line.trim()).filter(line => line.length > 0)
          await ctx.aiLocal.recordUsage({
            capability: 'ocr',
            model: 'PP-OCRv4-mobile',
            durationMs: Date.now() - ocrStart,
            detail: `视觉辅助 OCR ${String(ocrLines.length)} 行`,
          })
        } catch {
          // Best-effort companion OCR: never fail a working caption.
        }
      }

      return {
        tabId,
        ...(selector === undefined ? {} : { selector, cropped: decoded.cropped }),
        ...(caption === undefined ? {} : { caption }),
        ...(ocrLines === undefined ? {} : { ocrLines }),
        ...(degradedReason === undefined ? {} : { degradedReason }),
      }
    },
  }))

  // 4. Automatic post-tool enhancement for `page_snapshot` and `page_screenshot`.
  ctx.on('tools/post-execute', async (exec: ToolExecution, result: ToolExecutionResult, next): Promise<PostToolDecision> => {
    let notice: UserMessage | undefined
    const snap = ctx.aiLocal.readySnapshot()
    const ready = new Set(snap.readyIds)

    if (exec.name === 'page_snapshot' && !result.isError && ready.has('embed-e5-small')) {
      const val = result.value as { elements?: unknown[]; tabId?: number } | undefined
      const count = Array.isArray(val?.elements) ? val.elements.length : 0
      if (count >= snapshotHintThreshold) {
        notice = aiLocalNotice(
          `页面元素较多（${String(count)} 个），可用本地语义定位`,
          `[本地AI提示] 当前页面快照包含 ${String(count)} 个元素。本机语义定位模型（multilingual-e5-small）已就绪，可直接调用 page_find_related(tab_id, task) 快速按自然语言定位最相关的元素与 selector，无需逐行扫描整份快照。`,
        )
      }
    } else if (exec.name === 'page_screenshot' && !result.isError && ready.has('ocr-ppocr-mobile')) {
      const val = result.value as { image?: ImageAttachmentRef } | undefined
      const attachments = ctx.get('attachments') as AttachmentReader | undefined
      if (val?.image !== undefined && attachments !== undefined) {
        try {
          const stored = await attachments.readImage(val.image)
          const startedAt = Date.now()
          const { lines } = await runLocalOcrOnPng(stored.data)
          if (lines.length > 0) {
            await ctx.aiLocal.recordUsage({
              capability: 'ocr',
              model: 'PP-OCRv4-mobile',
              durationMs: Date.now() - startedAt,
              detail: `截图自动 OCR · ${String(lines.length)} 行`,
            })
            const preview = lines.slice(0, 60).join('\n')
            notice = aiLocalNotice(
              `截图自动 OCR 提取 ${String(lines.length)} 行文字`,
              `[本地AI·截图自动OCR] 已用本地 PaddleOCR 从刚截取的画面中精准提取 ${String(lines.length)} 行文字（可直接核对小字与数字）：\n${preview}`,
            )
          }
        } catch {
          // Best-effort enhancement: never fail or delay the screenshot result.
        }
      }
    } else if (exec.name === 'page_screenshot' && result.isError) {
      const msg = result.error.message
      if (/(?:image|vision|图片|视觉)/iu.test(msg)) {
        const available: string[] = []
        if (ready.has('ocr-ppocr-mobile')) available.push('page_ocr（本地提取画面文字）')
        if (ready.has('caption-smolvlm2-256m') && captionCapable(snap.webgpu)) {
          available.push('page_describe_image（本地视觉模型描述画面）')
        }
        if (available.length > 0) {
          notice = aiLocalNotice(
            '当前模型不支持看图，可改用本地视觉/OCR 工具',
            `[本地AI提示] 当前主模型不支持图片输入，但本机已就绪离线视觉能力：请改用 ${available.join(' 或 ')} 读取页面画面内容。`,
          )
        }
      }
    }

    const downstream = await next()
    if (notice === undefined) return downstream
    if (downstream.kind === 'block') {
      return { kind: 'block', feedback: downstream.feedback, additionalContexts: prependContext(notice, downstream.additionalContexts) }
    }
    return {
      ...downstream,
      additionalContexts: prependContext(notice, downstream.additionalContexts),
    }
  })
}
