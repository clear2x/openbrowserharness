/**
 * `chrome-video-index-tool`: the model-facing `video_index` tool — the
 * extension-native mirror of Sense Now's subtitle-first long-video index.
 * Indexing pulls text evidence from the Bilibili video page (official CC
 * subtitles first, AI subtitles ride the page lane's login state); retrieval
 * is deterministic and answers with cited, timestamped evidence lines. The
 * tool needs no approval gate: request records are built once at the top and
 * every remote URL is validated against a hardcoded host allowlist; the page
 * lane runs one fixed expression template — the model never chooses a fetch
 * target and never authors the evaluated code.
 *
 * @module chrome-video-index-tool
 */
import type { Context } from '@deepseek-ai/cordis'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-browser'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { modelInstalled, opfsModelStore, OCR_PPOCR_MOBILE_SPEC } from './ai-runtime/models.ts'
import { DEFAULT_ASR_BUDGET_MS } from './ai-runtime/asr-pacing.ts'
import { fetchAudioBytes } from './video-index/asr-audio.ts'
import { captionCapable } from './ai-runtime/caption-run.ts'
import { decodeTo16k } from './ai-runtime/asr-run.ts'
import { captionInWorker, ocrInWorker, transcribeInWorker } from './ai-runtime/worker-bridge.ts'
import { commitImageEvidence } from './image-evidence.ts'
import type { VideoIndexCallContext } from './image-evidence.ts'
import { createVideoIndexEngine } from './video-index/engine.ts'
import { renderText } from './video-index/render.ts'
import { VideoIndexStore } from './video-index/store.ts'
import { VideoIndexError } from './video-index/types.ts'
import type { AsrTranscriptOutcome } from './video-index/types.ts'
import type { VideoIndexDeps } from './video-index/engine.ts'
import type { LocalModelInvocation, ScannedVideoFrame, VideoIndexToolValue, ZoomHost, ZoomOutcome } from './video-index/types.ts'

/** Deployment-varying budget of the local transcription lane; every field has a documented default. */
export interface Config {
  /**
   * Wall-clock budget of one local transcription in ms (default 300000). A
   * machine too slow for the whole audio stops there and keeps the
   * transcript so far.
   */
  asrBudgetMs?: number
}

/** Schemastery config with the loaded defaults. */
export const Config: z<Config> = z.object({
  asrBudgetMs: z.number().step(1).min(1_000).default(DEFAULT_ASR_BUDGET_MS),
})

/** Services the tool reads: the tool registry, the OPFS world, the browser seam. */
export const inject = ['tools', 'fs', 'browser'] as const

/**
 * Resolve the transcription budget from the loaded config.
 * @param config - the plugin config (already through the schema when the loader built it).
 * @returns the budget in ms; the default when the field is absent.
 */
export function resolveAsrBudgetMs(config: Config): number {
  return config.asrBudgetMs ?? DEFAULT_ASR_BUDGET_MS
}

/**
 * The one tool call's deadline. It sits above the transcription budget plus
 * the worker bridge's slack (budget + 60 s, one attempt): a slow machine
 * ends with a partial transcript inside the deadline, never with the
 * deadline itself.
 */
const TOOL_TIMEOUT_MS = 480_000

/** The model-facing argument record for one tool call. */
export interface VideoIndexActionArgs {
  action: 'index' | 'query' | 'status' | 'list' | 'remove' | 'zoom' | 'scan'
  url?: string
  page?: number
  videoKey?: string
  question?: string
  mode?: string
  timestampMs?: number
  intervalSec?: number
  maxFrames?: number
  startSec?: number
  endSec?: number
}

/** One-shot zoom counter for attachment display names. */
let zoomSeq = 0

/**
 * Read burned-in subtitle lines off one captured frame with the local OCR
 * engine. Best-effort and optional: an uninstalled model, a decode failure,
 * or a crashed inference degrades to no lines — the frame itself is still
 * committed, so the zoom path never fails because OCR did.
 * @param frame - the captured PNG frame.
 * @returns the recognized lines and invocation record when OCR actually ran.
 */
async function readFrameSubtitles(
  frame: { data: Uint8Array; width: number; height: number },
  recorder: VideoIndexDeps['usageRecorder'] | undefined,
): Promise<{ lines: string[]; invocation?: LocalModelInvocation }> {
  const startedAt = Date.now()
  try {
    if (!(await modelInstalled(OCR_PPOCR_MOBILE_SPEC, opfsModelStore()))) return { lines: [] }
    const bitmap = await createImageBitmap(new Blob([new Uint8Array(frame.data)], { type: 'image/png' }))
    try {
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
      const context = canvas.getContext('2d')
      if (context === null) return { lines: [] }
      context.drawImage(bitmap, 0, 0)
      const imageData = context.getImageData(0, 0, bitmap.width, bitmap.height)
      const outcome = await ocrInWorker(imageData.data, bitmap.width, bitmap.height) as { lines?: string[] }
      const lines = outcome.lines ?? []
      const durationMs = Date.now() - startedAt
      await recorder?.({
        capability: 'ocr',
        model: 'PP-OCRv4-mobile',
        durationMs,
        detail: (lines.join(' ') || '(未识别出文本)').slice(0, 80),
      })
      return {
        lines,
        invocation: { capability: 'ocr', model: 'PP-OCRv4-mobile', durationMs },
      }
    } finally {
      bitmap.close()
    }
  } catch {
    return { lines: [] }
  }
}

/**
 * Describe the frame with the local VLM (WebGPU tier only — the wasm
 * fallback of a generative VLM is not usable on the interactive path).
 * Best-effort: an unloaded pipeline, a blocked adapter, or an inference
 * failure degrades to undefined.
 */
async function readFrameCaption(
  frame: { data: Uint8Array; width: number; height: number },
  tier: (() => Promise<'real' | 'software' | 'unavailable'>) | undefined,
  recorder: VideoIndexDeps['usageRecorder'] | undefined,
): Promise<{ caption?: string; invocation?: LocalModelInvocation }> {
  const startedAt = Date.now()
  try {
    if (tier === undefined) return {}
    if (!captionCapable(await tier())) return {}
    // The frame rides a data URL — ImageBitmap cannot cross the worker
    // boundary with the request envelope's other fields intact.
    const blob = new Blob([new Uint8Array(frame.data)], { type: 'image/png' })
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => {
        if (typeof reader.result === 'string') resolve(reader.result)
        else reject(new Error('帧数据读取结果不是 data URL'))
      }
      reader.onerror = () => { reject(new Error('帧数据读取失败')) }
      reader.readAsDataURL(blob)
    })
    const outcome = await captionInWorker(dataUrl) as { caption?: string }
    const caption = outcome.caption
    if (caption !== undefined) {
      const durationMs = Date.now() - startedAt
      await recorder?.({
        capability: 'caption',
        model: 'SmolVLM2-256M',
        durationMs,
        detail: caption.slice(0, 80),
      })
      return {
        caption,
        invocation: { capability: 'caption', model: 'SmolVLM2-256M', durationMs },
      }
    }
    return {}
  } catch {
    return {}
  }
}

/**
 * Commit one captured frame through the shared image-evidence lane, persist
 * the citation into the index's frame-evidence store, and fold the
 * reference into the tool value. Gates run in the shared commit; the
 * wrapper only maps the outcome onto the tool value.
 * @param outcome - the engine's frame outcome.
 * @param deps - the host dependencies (the fs seam for the evidence index).
 * @param host - the call-time attachment/llm services.
 * @param exec - the tool-execution context.
 * @returns the final tool value (image reference, frame bytes dropped).
 */
async function commitZoomFrame(
  outcome: ZoomOutcome,
  deps: VideoIndexDeps,
  host: ZoomHost | undefined,
  exec: VideoIndexCallContext,
): Promise<VideoIndexToolValue> {
  const base: VideoIndexToolValue = {
    ok: outcome.ok,
    action: 'zoom',
    ...(outcome.videoKey === undefined ? {} : { videoKey: outcome.videoKey }),
    ...(outcome.timestampMs === undefined ? {} : { timestampMs: outcome.timestampMs }),
    ...(outcome.durationMs === undefined ? {} : { durationMs: outcome.durationMs }),
    ...(outcome.frame === undefined ? {} : { seekedToMs: outcome.frame.seekedToMs }),
  }
  if (!outcome.ok || outcome.frame === undefined) {
    return { ...base, ok: false, error: outcome.error ?? '截帧失败' }
  }
  zoomSeq += 1
  const name = `video-zoom-${String(outcome.timestampMs ?? 0)}-${String(zoomSeq)}.png`
  const committed = await commitImageEvidence(outcome.frame, host, exec, name)
  if (!committed.ok) {
    return { ...base, ok: false, error: committed.error }
  }
  const image = { ...committed.image, mediaType: 'image/png' as const }
  // The local enrichment reads ride the committed frame; neither blocks nor
  // fails the zoom (OCR degrades to [], caption degrades to undefined).
  // Caption additionally gates on the installed row — an uninstalled model
  // must NEVER trigger its download inside a zoom call.
  const ocrResult = await readFrameSubtitles(outcome.frame, deps.usageRecorder)
  const captionInstalled = deps.captionReady === undefined || await deps.captionReady()
  const captionResult = captionInstalled
    ? await readFrameCaption(outcome.frame, deps.captionTier, deps.usageRecorder)
    : {}
  const localModels: LocalModelInvocation[] = []
  if (ocrResult.invocation !== undefined) localModels.push(ocrResult.invocation)
  if (captionResult.invocation !== undefined) localModels.push(captionResult.invocation)
  const enriched: VideoIndexToolValue = {
    ...base,
    image,
    ...(ocrResult.lines.length > 0 ? { ocrLines: ocrResult.lines } : {}),
    ...(captionResult.caption === undefined || captionResult.caption.length === 0 ? {} : { caption: captionResult.caption }),
    ...(localModels.length > 0 ? { localModels } : {}),
  }
  // Evidence-index persistence is best-effort and needs an index to file the
  // frame under: a zoom by video page URL has none, and its frame is already
  // durably committed through the attachment lane.
  if (outcome.videoKey === undefined) return enriched
  try {
    const store = new VideoIndexStore(deps.fs)
    const appended = await store.appendFrameEvidence(outcome.videoKey, {
      attachmentId: committed.image.attachmentId,
      mediaType: committed.image.mediaType,
      file: name,
      startMs: outcome.timestampMs ?? 0,
      width: committed.image.width,
      height: committed.image.height,
      createdAt: Date.now(),
    }, exec.signal)
    return { ...enriched, frameId: appended.frameId }
  } catch (err: unknown) {
    void err
    return enriched
  }
}

/**
 * Sample frames across a Bilibili video at fixed intervals and run local
 * on-device models (PP-OCRv4-mobile and optionally SmolVLM2-256M) on every
 * frame. Fails loud when no local reading model is installed so video reading
 * never silently degrades to skipping video content.
 */
async function runVideoScan(
  args: VideoIndexActionArgs,
  engine: ReturnType<typeof createVideoIndexEngine>,
  deps: VideoIndexDeps,
  signal: AbortSignal | undefined,
): Promise<VideoIndexToolValue> {
  const ocrInstalled = await modelInstalled(OCR_PPOCR_MOBILE_SPEC, opfsModelStore()).catch(() => false)
  const captionInstalled = deps.captionReady !== undefined && await deps.captionReady().catch(() => false)
  const captionReady = captionInstalled && deps.captionTier !== undefined && captionCapable(await deps.captionTier().catch(() => 'unavailable' as const))
  if (!ocrInstalled && !captionReady) {
    return {
      ok: false,
      action: 'scan',
      error: '逐帧阅读视频需要本地 AI 模型：请先在侧栏「服务 → 本地 AI」安装 PP-OCRv4-mobile（或 SmolVLM2-256M）后再重试。',
    }
  }
  const intervalSec = Math.max(5, Math.min(120, Math.floor(args.intervalSec ?? 15)))
  const maxFrames = Math.max(1, Math.min(60, Math.floor(args.maxFrames ?? 24)))
  const startMs = Math.max(0, Math.floor((args.startSec ?? 0) * 1000))
  const endMsLimit = args.endSec === undefined ? undefined : Math.max(startMs, Math.floor(args.endSec * 1000))
  const videoKey = args.videoKey ?? ''

  const first = await engine.zoom({
    videoKey,
    ...(args.url === undefined ? {} : { url: args.url }),
    timestampMs: startMs,
  }, signal)
  if (!first.ok || first.frame === undefined) {
    return { ok: false, action: 'scan', error: first.error ?? '视频首帧截取失败' }
  }

  let durationMs = first.durationMs
  if (durationMs === undefined && deps.zoom !== undefined) {
    try {
      const tabs = await deps.zoom.tabs()
      const videoTab = tabs.find(t => t.url.includes('bilibili.com/video/'))
      if (videoTab !== undefined) {
        const raw = await deps.zoom.evaluate(videoTab.tabId, 'String(Math.round((document.querySelector("video")?.duration || 0) * 1000))')
        const parsed = Number.parseInt(raw, 10)
        if (Number.isFinite(parsed) && parsed > 0) durationMs = parsed
      }
    } catch {
      // Duration probe is best-effort; fallback below still scans frames.
    }
  }

  const defaultEndMs = startMs + intervalSec * 1000 * (maxFrames - 1)
  const effectiveEndMs = endMsLimit ?? (durationMs !== undefined && durationMs > startMs ? durationMs : defaultEndMs)
  const stepMs = Math.max(intervalSec * 1000, Math.ceil((effectiveEndMs - startMs) / Math.max(1, maxFrames - 1)))
  const timestamps: number[] = [startMs]
  for (let ts = startMs + stepMs; ts <= effectiveEndMs && timestamps.length < maxFrames; ts += stepMs) {
    timestamps.push(ts)
  }

  const frames: ScannedVideoFrame[] = []
  let ocrTotalMs = 0
  let ocrRuns = 0
  let captionTotalMs = 0
  let captionRuns = 0

  const processFrame = async (requestedMs: number, frame: NonNullable<ZoomOutcome['frame']>): Promise<void> => {
    const ocrResult = ocrInstalled ? await readFrameSubtitles(frame, deps.usageRecorder) : { lines: [] }
    if (ocrResult.invocation !== undefined) {
      ocrTotalMs += ocrResult.invocation.durationMs
      ocrRuns += 1
    }
    const captionResult = captionReady ? await readFrameCaption(frame, deps.captionTier, deps.usageRecorder) : {}
    if (captionResult.invocation !== undefined) {
      captionTotalMs += captionResult.invocation.durationMs
      captionRuns += 1
    }
    frames.push({
      timestampMs: requestedMs,
      seekedToMs: frame.seekedToMs,
      ...(ocrResult.lines.length > 0 ? { ocrLines: ocrResult.lines } : {}),
      ...(captionResult.caption !== undefined && captionResult.caption.length > 0 ? { caption: captionResult.caption } : {}),
    })
  }

  await processFrame(startMs, first.frame)
  for (let i = 1; i < timestamps.length; i += 1) {
    if (signal?.aborted) break
    const ts = timestamps.at(i)
    if (ts === undefined) break
    const next = await engine.zoom({
      videoKey,
      ...(args.url === undefined ? {} : { url: args.url }),
      timestampMs: ts,
    }, signal)
    if (!next.ok || next.frame === undefined) continue
    await processFrame(ts, next.frame)
  }

  const localModels: LocalModelInvocation[] = []
  if (ocrRuns > 0) {
    localModels.push({ capability: 'ocr', model: 'PP-OCRv4-mobile', durationMs: ocrTotalMs, detail: `${ocrRuns} 帧` })
  }
  if (captionRuns > 0) {
    localModels.push({ capability: 'caption', model: 'SmolVLM2-256M', durationMs: captionTotalMs, detail: `${captionRuns} 帧` })
  }

  return {
    ok: true,
    action: 'scan',
    ...(first.videoKey === undefined ? {} : { videoKey: first.videoKey }),
    ...(durationMs === undefined ? {} : { durationMs }),
    frameCount: frames.length,
    frames,
    localModels,
  }
}

/**
 * Run one tool call through the engine, reporting expected failures as
 * `{ ok: false, error }` instead of throwing. Zoom outcomes pass through
 * the attachment/route enrichment before returning.
 * @param args - the parsed tool arguments.
 * @param deps - the host dependencies (fs seam + fetch lanes + zoom services).
 * @param exec - the calling execution (cancellation signal + agent for route gating).
 * @returns the model-facing outcome.
 */
export async function runVideoIndexAction(
  args: VideoIndexActionArgs,
  deps: VideoIndexDeps,
  exec: VideoIndexCallContext,
): Promise<VideoIndexToolValue> {
  const signal = exec.signal
  const engine = createVideoIndexEngine(deps)
  const ask = (request: { videoKey: string; question: string; mode?: string }): Promise<VideoIndexToolValue> =>
    engine.query(request, signal)
  const action = args.action
  const url = args.url ?? ''
  const videoKey = args.videoKey ?? ''
  const question = args.question ?? ''
  const mode = args.mode
  try {
    if (action === 'index') {
      const request = args.page === undefined ? { url } : { url, page: args.page }
      return await engine.index(request, signal)
    }
    if (action === 'query') {
      const request = mode === undefined ? { videoKey, question } : { videoKey, question, mode }
      return await ask(request)
    }
    if (action === 'status') {
      const request = { videoKey }
      return await engine.status(request, signal)
    }
    if (action === 'list') {
      const outcome = await engine.list(signal)
      return outcome
    }
    if (action === 'remove') {
      const request = { videoKey }
      return await engine.remove(request, signal)
    }
    if (action === 'zoom') {
      const request = {
        videoKey,
        ...(args.url === undefined ? {} : { url: args.url }),
        ...(args.timestampMs === undefined ? {} : { timestampMs: args.timestampMs }),
      }
      const outcome = await engine.zoom(request, signal)
      return await commitZoomFrame(outcome, deps, deps.zoomHost, exec)
    }
    if (action === 'scan') {
      return await runVideoScan(args, engine, deps, signal)
    }
    const unknown: never = action
    return { ok: false, action: unknown, error: '未知动作' }
  } catch (err: unknown) {
    if (err instanceof VideoIndexError) {
      return { ok: false, action, error: err.message }
    }
    throw err
  }
}

/** The output schema literal, kept at module scope to stay readable. */
const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    action: { type: 'string', required: true },
    error: { type: 'string' },
    videoKey: { type: 'string' },
    title: { type: 'string' },
    durationMs: { type: 'integer' },
    utteranceCount: { type: 'integer' },
    chunkCount: { type: 'integer' },
    subtitleSource: { type: 'string' },
    subtitleLan: { type: 'string' },
    asrError: { type: 'string' },
    asrCoveredMs: { type: 'integer' },
    mode: { type: 'string' },
    matched: { type: 'integer' },
    truncated: { type: 'boolean' },
    context: { type: 'string' },
    revision: { type: 'integer' },
    frameCount: { type: 'integer' },
    frameId: { type: 'string' },
    timestampMs: { type: 'integer' },
    seekedToMs: { type: 'integer' },
    ocrLines: { type: 'array', items: { type: 'string' } },
    caption: { type: 'string' },
    localModels: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          capability: { type: 'string', enum: ['ocr', 'caption', 'asr'], required: true },
          model: { type: 'string', required: true },
          durationMs: { type: 'integer', required: true },
          detail: { type: 'string' },
        },
      },
    },
    frames: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          timestampMs: { type: 'integer', required: true },
          seekedToMs: { type: 'integer', required: true },
          ocrLines: { type: 'array', items: { type: 'string' } },
          caption: { type: 'string' },
        },
      },
    },
    image: {
      type: 'object',
      additionalProperties: false,
      properties: {
        attachmentId: { type: 'string', required: true },
        mediaType: { type: 'string', enum: ['image/png'], required: true },
        bytes: { type: 'integer', required: true },
        width: { type: 'integer', required: true },
        height: { type: 'integer', required: true },
        name: { type: 'string' },
      },
    },
    capabilities: {
      type: 'object',
      additionalProperties: false,
      properties: {
        subtitle: { type: 'string', required: true },
        subtitleSource: { type: 'string', required: true },
        visual: { type: 'string', required: true },
        asr: { type: 'string', required: true },
        asrError: { type: 'string' },
        asrCoveredMs: { type: 'integer' },
      },
    },
    evidence: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          evidenceId: { type: 'string', required: true },
          startMs: { type: 'integer', required: true },
          endMs: { type: 'integer', required: true },
          text: { type: 'string', required: true },
        },
      },
    },
    entries: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          videoKey: { type: 'string', required: true },
          title: { type: 'string', required: true },
          durationMs: { type: 'integer', required: true },
          indexedAt: { type: 'integer', required: true },
          subtitleSource: { type: 'string', required: true },
          utteranceCount: { type: 'integer', required: true },
        },
      },
    },
  },
} as const

/**
 * Register the `video_index` tool. Split from apply() so tests drive it with
 * fake seams.
 * @param tools - the tool registry face (ctx.tools).
 * @param deps - the host dependencies captured at registration time.
 * @param host - the call-time zoom enrichment services (attachments + llm).
 */
export function registerVideoIndexTool(tools: { register(tool: unknown): void }, deps: VideoIndexDeps, host?: ZoomHost): void {
  if (host !== undefined) deps.zoomHost = host
  tools.register(defineTool({
    name: 'video_index',
    description: 'B 站视频的逐帧阅读、画面证据与索引问答。scan 动作直接传视频页 URL，按时间步长自动定位播放器并逐帧调用本地模型（PP-OCRv4-mobile / SmolVLM2-256M）读取全片字幕、板书与画面内容，不请求 B 站接口且不要求主模型支持图片输入，并在轨迹中显式汇报所调用的本地模型。zoom 动作按单个时间点（timestampMs）截取画面帧返回并附带本地 OCR/画面描述。index 动作要直接请求 B 站接口拉取字幕建全片索引（默认禁止）。',
    parameters: {
      action: {
        type: 'string',
        enum: ['scan', 'zoom', 'index', 'query', 'status', 'list', 'remove'],
        required: true,
        description: 'scan=按时间步长逐帧调用本地模型阅读全片（传 url）；zoom=按单时间点截取画面帧（传 url 或 videoKey）；query=按问题检索证据；index=建索引（直接请求 B 站接口，默认禁止）；status=单个索引状态；list=列出全部索引；remove=删除索引',
      },
      url: { type: 'string', description: 'B 站视频页 URL（https://www.bilibili.com/video/BV…，可带 ?p=N）或 BV 号；scan/index 时必填；zoom 时可代替 videoKey 直接传' },
      page: { type: 'integer', description: '分P 页码（默认 1）' },
      videoKey: { type: 'string', description: '索引键（index 的返回值给出）；query/status/remove 时必填；zoom/scan 时可改传 url' },
      question: { type: 'string', description: '问题；提问动作必填' },
      mode: { type: 'string', enum: ['auto', 'text', 'time', 'overview', 'visual'], description: '查询模式，默认 auto（自动路由）' },
      timestampMs: { type: 'integer', description: 'zoom 的画面时间点（毫秒，60000 = 第 1 分钟）；zoom 时必填' },
      intervalSec: { type: 'integer', description: 'scan 的采样步长（秒，默认 15，范围 5–120）' },
      maxFrames: { type: 'integer', description: 'scan 的最大采样帧数（默认 24，范围 1–60）' },
      startSec: { type: 'integer', description: 'scan 的起始时间（秒，默认 0）' },
      endSec: { type: 'integer', description: 'scan 的结束时间（秒，默认视频结尾）' },
    },
    timeoutMs: TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => false,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => renderBlocks(value as VideoIndexToolValue),
    },
    async execute(args, exec) {
      return runVideoIndexAction(args, deps, exec)
    },
    presentCall: (args) => {
      const a = args as VideoIndexActionArgs
      if (a.action === 'scan') {
        return { card: 'generic', title: '逐帧阅读视频（本地模型）', kind: 'other' }
      }
      if (a.action === 'zoom') {
        return { card: 'generic', title: '视频截帧（本地模型）', kind: 'other' }
      }
      return { card: 'generic', title: '视频索引', kind: 'other' }
    },
  }))
}

/**
 * Build the model-facing content blocks for one outcome: the render text,
 * plus the image block when a zoom frame was committed.
 * @param value - the tool outcome.
 * @returns the content blocks (text, then image for zoom evidence).
 */
function renderBlocks(value: VideoIndexToolValue): ContentBlock[] {
  const text = renderText(value)
  if (value.ok && value.action === 'zoom' && value.image !== undefined) {
    return [
      { type: 'text', text },
      {
        type: 'image',
        attachment: {
          attachmentId: AttachmentId(value.image.attachmentId),
          mediaType: value.image.mediaType,
          bytes: value.image.bytes,
          width: value.image.width,
          height: value.image.height,
          ...(value.image.name === undefined ? {} : { name: value.image.name }),
        },
      },
    ]
  }
  return [{ type: 'text', text }]
}

/**
 * Register the tool on the real seams: the OPFS fs and the browser seam.
 * The provider is resolved lazily at call time — this row mounts before the
 * provider row in the composition line, and the seam's `provider` getter
 * throws until a provider registers.
 * @param ctx - the cordis context.
 * @param config - the plugin config (the transcription budget).
 */
export function apply(ctx: Context, config: Config = {}): void {
  const asrBudgetMs = resolveAsrBudgetMs(config)
  const provider = () => ctx.browser.provider
  registerVideoIndexTool(ctx.tools, {
    fs: ctx.fs,
    page: {
      tabs: () => provider().tabs(),
      evaluate: (tabId: number, expression: string): Promise<string> =>
        provider().evaluate<string>(tabId, expression),
    },
    zoom: {
      tabs: () => provider().tabs(),
      evaluate: (tabId: number, expression: string): Promise<string> =>
        provider().evaluate<string>(tabId, expression),
      navigate: (tabId: number, url: string) => provider().navigate(tabId, url),
      openTab: (url: string) => provider().openTab(url, { active: false }),
      closeTab: (tabId: number) => provider().closeTab(tabId),
      screenshot: (tabId: number) => provider().screenshot(tabId),
    },
    // The caption gate reads the device tier lazily: this row mounts before
    // chrome-ai-runtime in the composition line, and the aiLocal probe cache
    // makes repeat zooms cheap.
    captionTier: async () => {
      const aiLocal = ctx.get('aiLocal') as { probe(): Promise<{ webgpu: 'real' | 'software' | 'unavailable' }> } | undefined
      if (aiLocal === undefined) return 'unavailable'
      return (await aiLocal.probe()).webgpu
    },
    // The usage ledger recorder: every real OCR/caption/ASR inference lands
    // in the aiLocal ledger (the 本地 AI card and probes read it back).
    usageRecorder: async (entry) => {
      await ctx.get('aiLocal')?.recordUsage(entry)
    },
    // The caption readiness gate reads the persisted aiLocal row — the zoom
    // enrichment must never trigger a download mid-call.
    captionReady: async () => {
      const aiLocal = ctx.get('aiLocal') as { catalog(): Promise<{ models: Array<{ id: string; state: string }> }> } | undefined
      if (aiLocal === undefined) return false
      const view = await aiLocal.catalog()
      return view.models.some(model => model.id === 'caption-smolvlm2-256m' && model.state === 'ready')
    },
    // The local ASR seam: readiness reads the persisted aiLocal row (no
    // download side effect), and transcribeUrl chains the fetch/decode/
    // transcribe pipeline from ai-runtime. The engine only calls this after
    // the subtitle lanes produced nothing.
    asr: {
      ready: async () => {
        const aiLocal = ctx.get('aiLocal') as { catalog(): Promise<{ models: Array<{ id: string; state: string }> }> } | undefined
        if (aiLocal === undefined) return false
        const view = await aiLocal.catalog()
        return view.models.some(model => model.id === 'asr-whisper-base' && model.state === 'ready')
      },
      transcribeUrl: async (audioUrl: string, signal?: AbortSignal) => {
        // Decode on the main context (AudioContext is main-only), infer in
        // the worker under the configured budget. Each stage is timed: the
        // ledger then says where a slow transcription spent its wait.
        const fetchBegan = performance.now()
        const bytes = await fetchAudioBytes((globalThis as { fetch: typeof fetch }).fetch, audioUrl, signal)
        const decodeBegan = performance.now()
        const samples = await decodeTo16k(bytes)
        const transcribeBegan = performance.now()
        const outcome = asrOutcomeFromWorker(await transcribeInWorker(samples, asrBudgetMs))
        return {
          ...outcome,
          timings: {
            fetchMs: Math.round(decodeBegan - fetchBegan),
            decodeMs: Math.round(transcribeBegan - decodeBegan),
            transcribeMs: Math.round(performance.now() - transcribeBegan),
          },
        }
      },
    },
  }, {
    attachments: () => ctx.get('attachments'),
    llm: () => ctx.get('llm'),
  })
}

/**
 * Narrow the worker's transcript reply to the ASR seam's outcome. The reply
 * crosses the worker boundary, so every field is checked; a reply without a
 * well-formed segment list is a failure, not an empty transcript.
 * @param raw - the worker's reply.
 * @returns the transcript in milliseconds.
 */
export function asrOutcomeFromWorker(raw: unknown): AsrTranscriptOutcome {
  if (raw === null || typeof raw !== 'object') throw new Error('转写结果格式异常')
  const { segments, processedMs, truncated } = raw as { segments?: unknown; processedMs?: unknown; truncated?: unknown }
  if (!Array.isArray(segments)) throw new Error('转写结果缺少台词列表')
  const mapped = segments.flatMap((item: unknown) => {
    if (item === null || typeof item !== 'object') return []
    const { start, end, text } = item as { start?: unknown; end?: unknown; text?: unknown }
    if (typeof start !== 'number' || !Number.isFinite(start) || typeof text !== 'string') return []
    const startMs = Math.round(start * 1000)
    const endMs = typeof end === 'number' && Number.isFinite(end) ? Math.round(end * 1000) : startMs
    return [{ startMs, endMs, text }]
  })
  return {
    segments: mapped,
    ...(typeof processedMs === 'number' && Number.isFinite(processedMs) && processedMs > 0 ? { coveredMs: Math.round(processedMs) } : {}),
    ...(truncated === true ? { truncated: true } : {}),
  }
}
