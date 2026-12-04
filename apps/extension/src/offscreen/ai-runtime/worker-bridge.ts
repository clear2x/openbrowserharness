/**
 * The main-thread bridge to the on-device AI worker (batch 276 fix): every
 * model inference request is marshalled to `ai-worker.js` over postMessage
 * with an id-matched reply. The worker boundary exists because creating an
 * onnxruntime session on the offscreen main context was observed to
 * permanently stall the agent loop's LLM requests — so NOTHING in this
 * module may fall back to in-context inference.
 *
 * @module ai-runtime/worker-bridge
 */

import type { ModelDownloadProgress } from './types.ts'

/** One pending request's resolver and optional progress sink. */
interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
  onProgress?: (progress: ModelDownloadProgress) => void
  resetTimer: () => void
}

/** Wire message shape from `ai-worker.js` (either a progress tick or a terminal reply). */
interface WorkerReply {
  id: number
  ok?: boolean
  result?: unknown
  error?: string
  progress?: ModelDownloadProgress
}

/** The pending-request table and the lazily created worker. */
const pending = new Map<number, Pending>()
let worker: Worker | undefined
let nextId = 1

/** Default per-call budget: model warm-ups download, OCR/caption infer. */
const DEFAULT_TIMEOUT_MS = 420_000

/**
 * Drop the current worker (crashed or timed out). The next request creates a
 * fresh one; crashed workers never answer their pending messages, so the
 * timeout path terminates the corpse explicitly.
 */
function discardWorker(): void {
  worker?.terminate()
  worker = undefined
}

/**
 * Create the worker once. Module worker over the extension origin; the
 * onerror path (uncaught worker exception kills the worker) drops the corpse
 * so the next request rebuilds, and rejects everything pending.
 */
function ensureWorker(): Worker {
  if (worker !== undefined) return worker
  worker = new Worker(chrome.runtime.getURL('ai-worker.js'), { type: 'module' })
  worker.addEventListener('message', (event: MessageEvent<WorkerReply>) => {
    const message = event.data
    const entry = pending.get(message.id)
    if (entry === undefined) return
    // Non-terminal progress tick: forward to caller and refresh the inactivity deadline.
    if (message.progress !== undefined && message.ok === undefined) {
      entry.resetTimer()
      entry.onProgress?.(message.progress)
      return
    }
    pending.delete(message.id)
    clearTimeout(entry.timer)
    if (message.ok === true) entry.resolve(message.result)
    else entry.reject(new Error(message.error ?? 'AI worker 请求失败'))
  })
  worker.addEventListener('error', (event) => {
    discardWorker()
    const error = new Error(`AI worker 故障：${event.message}`)
    for (const [id, entry] of pending) {
      pending.delete(id)
      clearTimeout(entry.timer)
      entry.reject(error)
    }
  })
  return worker
}

/** Attempts per request: the first, and one retry on a fresh worker. */
const DEFAULT_ATTEMPTS = 2
/** Slack past the transcription budget before the bridge gives up on the worker (ms). */
const TRANSCRIBE_TIMEOUT_MARGIN_MS = 60_000

/**
 * Send one request to the worker and await its reply. A worker crash or a
 * timeout terminates the current worker and retries ONCE on a fresh one —
 * a single worker crash (uncaught exception mid-inference) must not wedge
 * the capability permanently. A CPU-bound job whose timeout means "too slow
 * for this machine" passes one attempt instead: a retry would burn the same
 * budget again for the same answer.
 * @param kind - the request type (see ai-worker.ts).
 * @param payload - the request fields (pixels/dataUrl/audioBase64).
 * @param timeoutMs - the per-call budget (each attempt).
 * @param attempts - how many tries (default 2).
 * @param timeoutText - the timeout's message builder; the default names the kind and the seconds.
 * @param onProgress - optional live download progress listener.
 * @returns the worker's reply.
 */
async function callWorker(
  kind: string,
  payload: Record<string, unknown>,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  attempts = DEFAULT_ATTEMPTS,
  timeoutText: (seconds: number) => string = seconds => `AI worker 请求超时（${kind}，${String(seconds)}s）`,
  onProgress?: (progress: ModelDownloadProgress) => void,
): Promise<unknown> {
  let lastError: Error | undefined
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const w = ensureWorker()
    const id = nextId
    nextId += 1
    try {
      return await new Promise((resolve, reject) => {
        const arm = (): ReturnType<typeof setTimeout> => setTimeout(() => {
          pending.delete(id)
          // A timeout alone is not proof of a dead worker: the worker is
          // single-threaded, so later calls queued behind a legitimately slow
          // one time out while their work has not even started. Terminate
          // only when this was the last pending call (a wedged worker the
          // next request would otherwise inherit); otherwise keep the worker
          // serving the calls that share it — killing it here used to wipe
          // every warm model and force a full multi-GB reload.
          if (pending.size === 0) discardWorker()
          reject(new Error(timeoutText(Math.round(timeoutMs / 1000))))
        }, timeoutMs)
        const entry: Pending = {
          resolve,
          reject,
          timer: arm(),
          ...(onProgress === undefined ? {} : { onProgress }),
          resetTimer() {
            clearTimeout(entry.timer)
            entry.timer = arm()
          },
        }
        pending.set(id, entry)
        w.postMessage({ id, kind, ...payload })
      })
    } catch (error: unknown) {
      // No discard here: a crash already dropped the corpse through the
      // onerror handler, and a timeout kept it only when other calls still
      // share the worker.
      lastError = error instanceof Error ? error : new Error(String(error))
    }
  }
  throw lastError ?? new Error('AI worker 请求失败')
}

/** The warm-up verbs (downloads + pipeline creation, no inference). */
export const warmAsrInWorker = (
  onProgress?: (progress: ModelDownloadProgress) => void,
  declaredBytes?: number,
): Promise<unknown> => callWorker(
  'warmAsr',
  declaredBytes === undefined ? {} : { declaredBytes },
  DEFAULT_TIMEOUT_MS,
  DEFAULT_ATTEMPTS,
  undefined,
  onProgress,
)

export const warmCaptionInWorker = (
  onProgress?: (progress: ModelDownloadProgress) => void,
  declaredBytes?: number,
): Promise<unknown> => callWorker(
  'warmCaption',
  declaredBytes === undefined ? {} : { declaredBytes },
  DEFAULT_TIMEOUT_MS,
  DEFAULT_ATTEMPTS,
  undefined,
  onProgress,
)

/** One frame's OCR: pixels ride structured clone; returns OcrOutcome. */
export const ocrInWorker = (pixels: Uint8ClampedArray, width: number, height: number): Promise<unknown> =>
  callWorker('ocr', { pixels, width, height }, 180_000)

/** One frame's caption: the PNG data URL rides clone; optional custom prompt; returns { caption }. */
export const captionInWorker = (dataUrl: string, prompt?: string): Promise<unknown> =>
  callWorker('caption', prompt === undefined ? { dataUrl } : { dataUrl, prompt }, 180_000)

/**
 * Audio transcription: decoded mono-16k samples in, the paced transcript out.
 * One attempt only — a timeout here means the machine could not finish even
 * the first window inside the budget, and running it again answers the same.
 * @param samples - decoded mono 16 kHz samples.
 * @param budgetMs - the transcription's wall-clock budget (ms).
 * @returns the worker's transcript (`AsrTranscript`).
 */
export const transcribeInWorker = (samples: Float32Array, budgetMs: number): Promise<unknown> =>
  callWorker('transcribe', { samples, budgetMs }, budgetMs + TRANSCRIBE_TIMEOUT_MARGIN_MS, 1, seconds =>
    `本地转写超时（已运行 ${String(seconds)} 秒）：这台设备的转写速度太慢，连第一段音频都没能完成。可改用带字幕的视频，或在性能更好的设备上重试。`)

/** The embedding row's semantic self-test (related vs unrelated passage). */
export const embedSelfTestInWorker = (related: string, unrelated: string): Promise<unknown> =>
  callWorker('embedSelfTest', { related, unrelated }, 240_000)

/** Embed one query and its passages (normalized vectors, row-major). */
export const embedInWorker = (query: string, passages: string[]): Promise<unknown> =>
  callWorker('embed', { query, passages }, 240_000)

/** Warm the embedding pipeline (downloads + pipeline creation). */
export const warmEmbedInWorker = (
  onProgress?: (progress: ModelDownloadProgress) => void,
  declaredBytes?: number,
): Promise<unknown> => callWorker(
  'warmEmbed',
  declaredBytes === undefined ? {} : { declaredBytes },
  DEFAULT_TIMEOUT_MS,
  DEFAULT_ATTEMPTS,
  undefined,
  onProgress,
)

/**
 * Load the decision model's WASM session inside the worker (the OPFS
 * download has already run; this warms the in-worker load).
 */
export const warmDecisionInWorker = (
  onProgress?: (progress: ModelDownloadProgress) => void,
  declaredBytes?: number,
): Promise<unknown> => callWorker(
  'warmDecision',
  declaredBytes === undefined ? {} : { declaredBytes },
  DEFAULT_TIMEOUT_MS,
  DEFAULT_ATTEMPTS,
  undefined,
  onProgress,
)

/** The decision row's worker-side self-test (load + two fixed probes). */
export const decisionSelfTestInWorker = (): Promise<unknown> => callWorker('decisionSelfTest', {}, 420_000)

/**
 * One local yes/no decision over a page state (the sentinel's gate and the
 * `sentinel_check` tool's engine).
 * @param stateText - the page-state snapshot text.
 * @param question - the yes/no question instruction.
 * @returns the DecisionOutcome (action probabilities + latency).
 */
export const decideInWorker = (stateText: string, question: string): Promise<unknown> =>
  callWorker('decide', { stateText, question }, 240_000)

/**
 * One local choice decision over a state (the game agent's core primitive).
 * @param stateText - the game/page state text.
 * @param instruction - the choice question's instruction.
 * @param options - option label → criterion text.
 * @returns the ChoiceOutcome (chosen key + distribution).
 */
export const decideChoiceInWorker = (stateText: string, instruction: string, options: Record<string, string>): Promise<unknown> =>
  callWorker('decideChoice', { stateText, instruction, options }, 240_000)

/** Warm the generation pipeline (downloads + WebGPU pipeline creation). */
export const warmGenerateInWorker = (
  onProgress?: (progress: ModelDownloadProgress) => void,
  declaredBytes?: number,
): Promise<unknown> => callWorker(
  'warmGenerate',
  declaredBytes === undefined ? {} : { declaredBytes },
  DEFAULT_TIMEOUT_MS,
  DEFAULT_ATTEMPTS,
  undefined,
  onProgress,
)

/**
 * One local generation (the game agent's chat face).
 * @param prompt - the full prompt text.
 * @param maxNewTokens - the completion cap.
 * @returns `{ text }`.
 */
export const generateInWorker = (prompt: string, maxNewTokens = 64): Promise<unknown> =>
  callWorker('generate', { genPrompt: prompt, genMaxTokens: maxNewTokens }, 300_000)

/** The chat row's arithmetic self-test (WebGPU graph + coherent decode). */
export const generateSelfTestInWorker = (): Promise<unknown> => callWorker('generateSelfTest', {}, 300_000)

/** Release one model's cached pipeline inside the worker (no-op if no worker is live). */
export async function unloadModelInWorker(modelId: string): Promise<void> {
  if (worker === undefined) return
  try {
    await callWorker('unload', { modelId }, 10_000, 1)
  } catch {
    // Best-effort unload: a stalled worker is discarded by callWorker anyway.
  }
}

/**
 * The worker's residency ledger (the memory watchdog's input), or `undefined`
 * when no worker is live — reading it must never spawn a worker.
 */
export async function aiWorkerMemoryInWorker(): Promise<unknown> {
  if (worker === undefined) return undefined
  return callWorker('memoryStatus', {}, 15_000, 1)
}

/** Unload every resident model inside the worker (no-op if no worker is live). */
export async function unloadAllInWorker(): Promise<unknown> {
  if (worker === undefined) return undefined
  return callWorker('unloadAll', {}, 120_000, 1)
}

/** Whether the worker has calls in flight (a recycle would kill them). */
export function aiWorkerBusy(): boolean {
  return worker !== undefined && pending.size > 0
}

/** Whether a worker is live at all (nothing to sweep or recycle when absent). */
export function aiWorkerLive(): boolean {
  return worker !== undefined
}

/**
 * Terminate the worker now; the next request rebuilds it and lazily reloads
 * whatever it touches. The one reclamation that frees every WASM heap and
 * WebGPU buffer immediately — the transformers.js stacks have no session
 * release API, so a reference drop alone may keep their heaps until GC.
 */
export function recycleAiWorker(): void {
  discardWorker()
}

/** The OCR row's synthetic-frame self-test. */
export const ocrSelfTestInWorker = (): Promise<unknown> => callWorker('ocrSelfTest', {}, 180_000)

/** The caption row's red-canvas self-test. */
export const captionSelfTestInWorker = (): Promise<unknown> => callWorker('captionSelfTest', {}, 240_000)

/** The ASR row's speech self-test (decoded samples optional = load-only). */
export const asrSelfTestInWorker = (samples?: Float32Array): Promise<unknown> =>
  callWorker('asrSelfTest', samples === undefined ? {} : { samples }, DEFAULT_TIMEOUT_MS)
