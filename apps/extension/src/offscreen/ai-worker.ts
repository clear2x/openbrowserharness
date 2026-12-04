/**
 * The on-device AI worker (batch 276 fix): every model inference — OCR,
 * caption, ASR, and the pipeline warm-ups — runs HERE, in a dedicated
 * module worker, never on the offscreen document's main execution context.
 * Creating an onnxruntime session on the main context was observed to
 * permanently stall the agent loop's LLM requests (the video-index probe's
 * bisection: install-without-load passes, install breaks every subsequent
 * turn), so the worker boundary is the product contract, not an
 * optimization.
 *
 * Protocol: one request `{ id, kind, ... }` in, one reply `{ id, ok,
 * result | error }` out. Binary payloads (frame pixels, audio bytes) ride
 * structured clone.
 *
 * @module ai-worker
 */
import { captionFrame, captionSelfTestInWorker, unloadCaptionStack, warmCaptionStack } from './ai-runtime/caption-run.ts'
import { transcribe, unloadAsrPipeline, warmAsrPipeline } from './ai-runtime/asr-run.ts'
import { DEFAULT_ASR_BUDGET_MS } from './ai-runtime/asr-pacing.ts'
import { runOcr, unloadOcrSessions } from './ai-runtime/ocr-run.ts'
import { decisionSelfTestInWorker, resolvedDecisionModelId, runDecision, runDecisionChoice, unloadDecisionStack, warmDecisionStack } from './ai-runtime/decision-run.ts'
import { generateSelfTestInWorker, generateText, unloadGeneratePipeline, warmGeneratePipeline } from './ai-runtime/generate-run.ts'
import { embedSelfTestInWorker, embedQueryAndPassages, unloadEmbedPipeline, warmEmbedPipeline } from './ai-runtime/embed-run.ts'
import { AI_LOCAL_CATALOG } from './ai-runtime/catalog.ts'
import { FileProgressTracker } from './ai-runtime/progress.ts'
import type { AiLocalWorkerMemoryStatus, ModelDownloadProgress } from './ai-runtime/types.ts'

interface WorkerRequest {
  id: number
  kind: 'warmAsr' | 'warmCaption' | 'warmEmbed' | 'warmDecision' | 'warmGenerate' | 'unload' | 'unloadAll' | 'memoryStatus' | 'ocr' | 'caption' | 'transcribe' | 'ocrSelfTest' | 'captionSelfTest' | 'asrSelfTest' | 'embedSelfTest' | 'embed' | 'decisionSelfTest' | 'decide' | 'decideChoice' | 'generate' | 'generateSelfTest'
  /** The RGBA frame pixels (ocr), a PNG data URL (caption), or decoded mono-16k samples (asr). */
  pixels?: Uint8ClampedArray
  width?: number
  height?: number
  dataUrl?: string
  /** Optional custom question/prompt for SmolVLM2 captioning. */
  prompt?: string
  samples?: Float32Array
  /** The transcription's wall-clock budget in ms (transcribe); an unusable value takes the default. */
  budgetMs?: number
  /** Expected total byte size for warm-up progress calculation. */
  declaredBytes?: number
  /** Model id to unload from worker memory. */
  modelId?: string
  query?: string
  passages?: string[]
  related?: string
  unrelated?: string
  /** The page-state text and question of one local yes/no decision (decide). */
  stateText?: string
  question?: string
  /** The choice question's instruction and option map (decideChoice). */
  instruction?: string
  options?: Record<string, string>
  /** The chat prompt and token cap of one local generation (generate); the
      names avoid the caption `prompt` field above. */
  genPrompt?: string
  genMaxTokens?: number
}

/** Reply to the main thread with a settled result. */
function reply(id: number, ok: boolean, result?: unknown, error?: string): void {
  const message = { id, ok, ...(ok ? { result } : { error: error ?? '未知错误' }) }
  self.postMessage(message)
}

/** Post a non-terminal download progress event for an in-flight warm request. */
function makeProgressReporter(id: number, declaredBytes: number): (raw: unknown) => void {
  const tracker = new FileProgressTracker(declaredBytes)
  let lastEmitAt = 0
  let lastPercent = -1
  let lastStage: ModelDownloadProgress['stage'] | undefined
  return (raw: unknown) => {
    const snap = tracker.onTransformersEvent(raw)
    if (snap === undefined) return
    const now = Date.now()
    const changedStage = snap.stage !== lastStage
    const movedEnough = snap.percent - lastPercent >= 2
    if (!changedStage && !movedEnough && now - lastEmitAt < 250) return
    lastEmitAt = now
    lastPercent = snap.percent
    lastStage = snap.stage
    self.postMessage({ id, progress: snap })
  }
}

// ---- Residency accounting ----
// The manager's memory watchdog reads this ledger (memoryStatus) and decides
// which stacks to unload (idle timeout, total budget). Only successful
// requests update it: a failed warm must not report residency it never got.

/** Estimated resident bytes per catalog id (the declared artifact sizes). */
const BYTES_BY_ID = new Map(AI_LOCAL_CATALOG.map(spec => [spec.id, spec.declaredBytes]))

interface ResidentEntry {
  bytes: number
  loadedAt: number
  lastUsedAt: number
}

const resident = new Map<string, ResidentEntry>()
const workerBootAt = Date.now()

const OCR_MODEL_ID = 'ocr-ppocr-mobile'
const ASR_MODEL_ID = 'asr-whisper-base'
const CAPTION_MODEL_ID = 'caption-smolvlm2-256m'
const EMBED_MODEL_ID = 'embed-e5-small'
const GENERATE_MODEL_ID = 'chat-qwen3-06b'
const DECISION_INT8_ID = 'decision-laya-mm-int8'
const DECISION_FP16_ID = 'decision-laya-mm'

/** Mark a stack resident (or refresh its use clock, keeping its load time). */
function noteResident(modelId: string): void {
  const bytes = BYTES_BY_ID.get(modelId)
  if (bytes === undefined) return
  const existing = resident.get(modelId)
  const now = Date.now()
  resident.set(modelId, {
    bytes,
    loadedAt: existing?.loadedAt ?? now,
    lastUsedAt: now,
  })
}

/** Refresh only the use clock of an already-resident stack (no-op otherwise). */
function touchResident(modelId: string): void {
  const entry = resident.get(modelId)
  if (entry === undefined) return
  entry.lastUsedAt = Date.now()
}

/**
 * Credit one successful request to the residency ledger. The decision rows
 * share one stack: the resolved row carries the weight bytes, and the
 * sibling row's clock refreshes so either panel row reads fresh use.
 */
function trackRequest(kind: WorkerRequest['kind']): void {
  switch (kind) {
    case 'warmAsr':
    case 'asrSelfTest':
    case 'transcribe':
      noteResident(ASR_MODEL_ID)
      return
    case 'warmCaption':
    case 'captionSelfTest':
    case 'caption':
      noteResident(CAPTION_MODEL_ID)
      return
    case 'warmEmbed':
    case 'embedSelfTest':
    case 'embed':
      noteResident(EMBED_MODEL_ID)
      return
    case 'warmGenerate':
    case 'generateSelfTest':
    case 'generate':
      noteResident(GENERATE_MODEL_ID)
      return
    case 'warmDecision':
    case 'decisionSelfTest':
    case 'decide':
    case 'decideChoice': {
      const resolved = resolvedDecisionModelId() ?? DECISION_INT8_ID
      noteResident(resolved)
      touchResident(resolved === DECISION_INT8_ID ? DECISION_FP16_ID : DECISION_INT8_ID)
      return
    }
    case 'ocr':
    case 'ocrSelfTest':
      noteResident(OCR_MODEL_ID)
      return
    default:
      return
  }
}

/** One request's handler; every failure is a rejected reply, never a throw. */
async function handle(request: WorkerRequest): Promise<unknown> {
  switch (request.kind) {
    case 'warmAsr':
      await warmAsrPipeline(makeProgressReporter(request.id, request.declaredBytes ?? 74 * 1024 * 1024))
      return { warmed: true }
    case 'warmCaption':
      await warmCaptionStack(makeProgressReporter(request.id, request.declaredBytes ?? 258 * 1024 * 1024))
      return { warmed: true }
    case 'warmEmbed':
      await warmEmbedPipeline(makeProgressReporter(request.id, request.declaredBytes ?? 113 * 1024 * 1024))
      return { warmed: true }
    case 'warmDecision':
      // Loads the OPFS-installed graph into the worker's WASM session (no
      // download here — the installer owns the transfer; this warms the load
      // after install and reports stage progress for the card).
      await warmDecisionStack(makeProgressReporter(request.id, request.declaredBytes ?? 681 * 1024 * 1024))
      return { warmed: true }
    case 'warmGenerate':
      // Downloads + pipeline creation (transformers.js cache lane, like the
      // asr/embed rows) for the WebGPU generation model.
      await warmGeneratePipeline(makeProgressReporter(request.id, request.declaredBytes ?? 581 * 1024 * 1024))
      return { warmed: true }
    case 'unload': {
      const modelId = request.modelId ?? ''
      if (modelId === 'embed-e5-small') unloadEmbedPipeline()
      else if (modelId === 'caption-smolvlm2-256m') unloadCaptionStack()
      else if (modelId === 'asr-whisper-base') unloadAsrPipeline()
      else if (modelId === OCR_MODEL_ID) unloadOcrSessions()
      else if (modelId === DECISION_INT8_ID || modelId === DECISION_FP16_ID) await unloadDecisionStack()
      else if (modelId === GENERATE_MODEL_ID) unloadGeneratePipeline()
      else return { unloaded: false }
      // The decision rows share one stack: either id clears both ledger rows.
      if (modelId === DECISION_INT8_ID || modelId === DECISION_FP16_ID) {
        resident.delete(DECISION_INT8_ID)
        resident.delete(DECISION_FP16_ID)
      } else {
        resident.delete(modelId)
      }
      return { unloaded: true }
    }
    case 'unloadAll': {
      const cleared = [...resident.keys()]
      unloadEmbedPipeline()
      unloadCaptionStack()
      unloadAsrPipeline()
      unloadOcrSessions()
      await unloadDecisionStack()
      unloadGeneratePipeline()
      resident.clear()
      return { unloaded: cleared }
    }
    case 'memoryStatus': {
      const models = [...resident.entries()].map(([modelId, entry]) => ({ modelId, ...entry }))
      const status: AiLocalWorkerMemoryStatus = { bootAt: workerBootAt, now: Date.now(), models }
      return status
    }
    case 'embed': {
      if (request.query === undefined || request.passages === undefined) throw new Error('embed 请求缺 query/passages')
      const out = await embedQueryAndPassages(request.query, request.passages)
      return { query: out.query, passages: out.passages, dim: out.dim }
    }
    case 'embedSelfTest': {
      if (request.related === undefined || request.unrelated === undefined) throw new Error('embedSelfTest 缺对照文本')
      return await embedSelfTestInWorker(request.related, request.unrelated)
    }
    case 'ocr': {
      if (request.pixels === undefined || request.width === undefined || request.height === undefined) {
        throw new Error('ocr 请求缺帧数据')
      }
      return await runOcr(request.pixels, request.width, request.height)
    }
    case 'caption': {
      if (request.dataUrl === undefined) throw new Error('caption 请求缺帧数据')
      const blob = await (await fetch(request.dataUrl)).blob()
      const bitmap = await createImageBitmap(blob)
      try {
        return { caption: await captionFrame(bitmap, 'webgpu', request.prompt) }
      } finally {
        bitmap.close()
      }
    }
    case 'transcribe': {
      // AudioContext does not exist in worker globals: the caller decodes
      // and resamples on the main context; this side only infers. The run
      // is paced against the budget: a machine too slow for the whole audio
      // returns the windows it finished, not a timeout.
      if (request.samples === undefined) throw new Error('transcribe 请求缺音频采样')
      const budgetMs = typeof request.budgetMs === 'number' && Number.isFinite(request.budgetMs) && request.budgetMs > 0
        ? request.budgetMs
        : DEFAULT_ASR_BUDGET_MS
      return await transcribe(request.samples, undefined, budgetMs)
    }
    case 'ocrSelfTest': {
      const width = 640
      const height = 160
      const canvas = new OffscreenCanvas(width, height)
      const context = canvas.getContext('2d')
      if (context === null) throw new Error('Offscreen 2D 上下文不可用')
      context.fillStyle = '#ffffff'
      context.fillRect(0, 0, width, height)
      context.fillStyle = '#000000'
      context.font = '48px sans-serif'
      context.fillText('字幕测试 00:42', 40, 100)
      const image = context.getImageData(0, 0, width, height)
      return await runOcr(image.data, width, height)
    }
    case 'captionSelfTest':
      return await captionSelfTestInWorker()
    case 'decisionSelfTest': {
      const outcome = await decisionSelfTestInWorker()
      return { lines: outcome.lines }
    }
    case 'decide': {
      if (request.stateText === undefined || request.question === undefined) throw new Error('decide 请求缺 stateText/question')
      return await runDecision(request.stateText, request.question)
    }
    case 'decideChoice': {
      if (request.stateText === undefined || request.instruction === undefined || request.options === undefined) {
        throw new Error('decideChoice 请求缺 stateText/instruction/options')
      }
      return await runDecisionChoice(request.stateText, request.instruction, request.options)
    }
    case 'generate': {
      if (request.genPrompt === undefined) throw new Error('generate 请求缺 genPrompt')
      const text = await generateText(request.genPrompt, typeof request.genMaxTokens === 'number' ? request.genMaxTokens : 64)
      return { text }
    }
    case 'generateSelfTest':
      return await generateSelfTestInWorker()
    case 'asrSelfTest': {
      if (request.samples === undefined) {
        await warmAsrPipeline()
        return { lines: ['(管线加载自证通过;未提供音频)'] }
      }
      const segments = (await transcribe(request.samples)).segments
      const joined = segments.map(segment => segment.text).join(' ').trim()
      if (joined.length === 0) throw new Error('转写为空')
      return { lines: [joined] }
    }
    default:
      // postMessage is a wire boundary: a kind outside the union can still arrive.
      throw new Error(`未知 worker 请求类型：${String((request as { kind: unknown }).kind)}`)
  }
}

self.addEventListener('message', (event: MessageEvent<WorkerRequest>) => {
  const request = event.data
  if (typeof request?.id !== 'number' || typeof request?.kind !== 'string') return
  handle(request).then(
    (result) => {
      trackRequest(request.kind as WorkerRequest['kind'])
      reply(request.id, true, result)
    },
    (error: unknown) => {
      reply(request.id, false, undefined, error instanceof Error ? `${error.message} :: ${(error.stack ?? '').slice(0, 200)}` : String(error))
    },
  )
})
