/**
 * The on-device AI runtime manager: the catalog view the UI and later
 * pipelines consume, the cached device probe, and the per-model lifecycle
 * state persisted under `ai-local/state.json` in the extension's OPFS world.
 * Download/load machinery lands with the first concrete (non-planned) entry;
 * this face already owns the state vocabulary so that batch only adds the
 * transfer, not a second store.
 *
 * @module ai-runtime/manager
 */
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import { AI_LOCAL_CATALOG, assertCatalogWithinBudget } from './catalog.ts'
import type { AiLocalModelSpec } from './catalog.ts'
import { probeDeviceEnvironment } from './device.ts'
import { installModel, modelInstalled, opfsModelStore, removeModel as removeModelFiles, OCR_PPOCR_MOBILE_SPEC, LAYA_MM_DECISION_INT4_SPEC } from './models.ts'
import type { ModelBytesStore, DownloadProgress, ModelSpec } from './models.ts'
import { captionCapable } from './caption-run.ts'
import { decodeTo16k } from './asr-run.ts'
import { FileProgressTracker } from './progress.ts'
import { deleteTransformersModelFromCache, hasTransformersModelInCache, isTransformersModelId } from './tjs-cache.ts'
import {
  aiWorkerBusy,
  aiWorkerLive,
  aiWorkerMemoryInWorker,
  asrSelfTestInWorker,
  captionSelfTestInWorker,
  decisionSelfTestInWorker,
  embedSelfTestInWorker,
  generateSelfTestInWorker,
  ocrSelfTestInWorker,
  recycleAiWorker,
  unloadAllInWorker,
  unloadModelInWorker,
  warmAsrInWorker,
  warmCaptionInWorker,
  warmDecisionInWorker,
  warmEmbedInWorker,
  warmGenerateInWorker,
} from './worker-bridge.ts'
import { planEvictions } from './memory-policy.ts'
import type { EvictionDecision, MemoryPolicyConfig } from './memory-policy.ts'
import { AiLocalError } from './types.ts'
import type { AiLocalCapability, AiLocalMemoryRow, AiLocalMemoryView, AiLocalStateFile, AiLocalUsageEntry, AiLocalUsageFile, AiLocalWorkerMemoryStatus, DeviceProbe, ModelDownloadProgress, ModelEntryState, WebGpuTier } from './types.ts'

/**
 * The narrow filesystem face the manager needs — the same structural subset
 * the video-index store uses, so both the OPFS provider and the test memory
 * double satisfy it.
 */
export interface AiLocalFs {
  resolve(path: string, opts?: { signal?: AbortSignal }): Promise<unknown>
  readText(target: unknown, signal?: AbortSignal): Promise<string>
  writeText(target: unknown, content: string): Promise<unknown>
  deleteFile(target: unknown): Promise<unknown>
}

/** The OPFS path of the persisted state file. */
const STATE_PATH = 'ai-local/state.json'

/** The OPFS path of the usage ledger. */
const USAGE_PATH = 'ai-local/usage.json'

/** The usage ledger's row cap (newest kept). */
const USAGE_CAP = 50

/**
 * The downloadable spec per catalog id. Later capability batches append
 * their spec here alongside flipping their catalog row to `planned: false`.
 */
const SPEC_BY_ID: Record<string, typeof OCR_PPOCR_MOBILE_SPEC> = {
  'ocr-ppocr-mobile': OCR_PPOCR_MOBILE_SPEC,
  'decision-laya-mm': LAYA_MM_DECISION_INT4_SPEC,
}

/** How long one device probe answer stays authoritative. */
const PROBE_TTL_MS = 10_000

/** Default idle span before the watchdog unloads a warm model (ms). */
const DEFAULT_IDLE_UNLOAD_MS = 300_000

/**
 * Default total resident weight budget (1.5 GiB): the int8 decision stack
 * (~947 MB) plus the generation model (~581 MB) fit with ~80 MB of slack;
 * anything warmer on top forces the oldest-use stack out.
 */
const DEFAULT_RESIDENT_BUDGET_BYTES = 1_536 * 1024 * 1024

/** Default watchdog sweep interval (ms). */
const DEFAULT_CHECK_INTERVAL_MS = 30_000

/**
 * The memory watchdog's seams and enforced limits. The limits are module
 * config (cordis.yml); `statusFn` exists so tests drive eviction without a
 * live AI worker.
 */
export interface AiLocalWatchdogOptions {
  /** Idle span before a warm model unloads (ms, min 30 000; default 300 000). */
  idleUnloadMs?: number
  /** Total resident weight budget (bytes, min 256 MiB; default 1.5 GiB). */
  residentBudgetBytes?: number
  /** Sweep interval (ms, min 10 000; default 30 000). */
  checkIntervalMs?: number
  /** The worker residency source; default reads the live worker's ledger. */
  statusFn?: () => Promise<AiLocalWorkerMemoryStatus | undefined>
}

/** Whether a value is a well-formed worker memory status (structured-clone wire). */
function isWorkerMemoryStatus(value: unknown): value is AiLocalWorkerMemoryStatus {
  if (value === null || typeof value !== 'object') return false
  const candidate = value as { bootAt?: unknown; now?: unknown; models?: unknown }
  return typeof candidate.bootAt === 'number' && typeof candidate.now === 'number' && Array.isArray(candidate.models)
}

/** Read the live AI worker's residency ledger; `undefined` when none is up. */
async function liveWorkerMemoryStatus(): Promise<AiLocalWorkerMemoryStatus | undefined> {
  const status = await aiWorkerMemoryInWorker()
  return isWorkerMemoryStatus(status) ? status : undefined
}

/** Validate the enforced limits (misconfiguration fails loud at mount). */
function assertWatchdogPolicy(policy: MemoryPolicyConfig): void {
  if (!Number.isInteger(policy.idleUnloadMs) || policy.idleUnloadMs < 30_000) {
    throw new AiLocalError(`空闲卸载阈值 ${String(policy.idleUnloadMs)}ms 低于 30000ms 下限`, 'AI_LOCAL_WATCHDOG_INVALID')
  }
  if (!Number.isInteger(policy.residentBudgetBytes) || policy.residentBudgetBytes < 256 * 1024 * 1024) {
    throw new AiLocalError(`驻留预算 ${String(policy.residentBudgetBytes)}B 低于 256MiB 下限`, 'AI_LOCAL_WATCHDOG_INVALID')
  }
  if (!Number.isInteger(policy.checkIntervalMs) || policy.checkIntervalMs < 10_000) {
    throw new AiLocalError(`看门狗轮询间隔 ${String(policy.checkIntervalMs)}ms 低于 10000ms 下限`, 'AI_LOCAL_WATCHDOG_INVALID')
  }
}

/** Fold a catalog task family onto the usage ledger's capability names. */
function capabilityOfTask(task: AiLocalModelSpec['task']): AiLocalCapability {
  return task === 'embedding' ? 'embed' : task
}

/** One catalog row as the UI/RPC sees it (spec + live state + gating). */
export interface AiLocalCatalogEntryView {
  id: string
  label: string
  task: AiLocalModelSpec['task']
  purposeZh: string
  declaredBytes: number
  minDevice: AiLocalModelSpec['minDevice']
  planned: boolean
  /** Lifecycle state: `planned` rows report `unavailable`, in-flight installs report `downloading`. */
  state: 'unavailable' | 'downloading' | 'ready' | 'failed'
  readyAt?: number
  sizeBytes?: number
  error?: string
  /** Live transfer/load progress while `state === 'downloading'`. */
  progress?: ModelDownloadProgress
}

/** Injectable seam for inspecting and evicting transformers.js Cache-API entries. */
export interface TransformersCacheInspector {
  has(modelId: string): Promise<boolean | undefined>
  remove(modelId: string): Promise<number>
}

const DEFAULT_CACHE_INSPECTOR: TransformersCacheInspector = {
  has: hasTransformersModelInCache,
  remove: deleteTransformersModelFromCache,
}

/**
 * The manager over one fs seam. Mount-time catalog validation fails loud
 * (misconfiguration is never silently skipped), and every state write
 * survives an absent or unreadable file as the empty default.
 */
export class AiLocalManager extends Service {
  private readonly fs: AiLocalFs
  private readonly probeFn: () => Promise<DeviceProbe>
  private readonly specs: readonly AiLocalModelSpec[]
  private readonly bytesStore: ModelBytesStore
  private readonly cacheInspector: TransformersCacheInspector
  private readonly policy: MemoryPolicyConfig
  private readonly statusFn: () => Promise<AiLocalWorkerMemoryStatus | undefined>
  private probeCache: { at: number; probe: DeviceProbe } | undefined
  private installs: Map<string, Promise<number>> = new Map()
  private activeProgress: Map<string, ModelDownloadProgress> = new Map()
  private readyIds: Set<string> = new Set()
  private lastWebGpuTier: WebGpuTier = 'unavailable'
  private reconciled = false

  constructor(
    ctx: Context,
    fs: AiLocalFs,
    probeFn: () => Promise<DeviceProbe> = probeDeviceEnvironment,
    catalog: readonly AiLocalModelSpec[] = AI_LOCAL_CATALOG,
    bytesStore: ModelBytesStore = opfsModelStore(),
    cacheInspector: TransformersCacheInspector = DEFAULT_CACHE_INSPECTOR,
    watchdog?: AiLocalWatchdogOptions,
  ) {
    // Register as the `aiLocal` service so inject declarations (the api
    // bridge's) can see it; the base removes it with the owning fiber.
    super(ctx, 'aiLocal')
    this.fs = fs
    this.probeFn = probeFn
    this.specs = catalog
    this.bytesStore = bytesStore
    this.cacheInspector = cacheInspector
    this.policy = {
      idleUnloadMs: watchdog?.idleUnloadMs ?? DEFAULT_IDLE_UNLOAD_MS,
      residentBudgetBytes: watchdog?.residentBudgetBytes ?? DEFAULT_RESIDENT_BUDGET_BYTES,
      checkIntervalMs: watchdog?.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS,
    }
    assertWatchdogPolicy(this.policy)
    this.statusFn = watchdog?.statusFn ?? liveWorkerMemoryStatus
    assertCatalogWithinBudget(catalog)
  }

  /**
   * Synchronous snapshot of currently ready local models and last probed GPU
   * tier — read by system-prompt context and post-tool enhancers without
   * blocking turns on disk I/O.
   */
  readySnapshot(): { webgpu: WebGpuTier; readyIds: string[] } {
    return { webgpu: this.lastWebGpuTier, readyIds: [...this.readyIds] }
  }

  /**
   * Probe the machine tiers, answering from a fresh-enough cache so the
   * panel's periodic refreshes do not re-request adapters.
   */
  async probe(): Promise<DeviceProbe & { at: number }> {
    if (this.probeCache !== undefined && Date.now() - this.probeCache.at < PROBE_TTL_MS) {
      return { ...this.probeCache.probe, at: this.probeCache.at }
    }
    const probe = await this.probeFn()
    this.probeCache = { at: Date.now(), probe }
    this.lastWebGpuTier = probe.webgpu
    return { ...probe, at: this.probeCache.at }
  }

  /**
   * The full catalog view: every spec joined with its persisted state, live
   * download progress, and device gating verdict (`planned` rows stay
   * `unavailable`). Reconciles against real disk/cache truth on first call or
   * when `options.reconcile` is set.
   */
  async catalog(options?: { reconcile?: boolean }): Promise<{ device: DeviceProbe & { at: number }; models: AiLocalCatalogEntryView[] }> {
    const device = await this.probe()
    if (!this.reconciled || options?.reconcile === true) {
      await this.reconcileFromDisk()
    }
    const state = await this.readState()
    this.syncReadyIds(state)
    return {
      device,
      models: this.specs.map((spec) => {
        const row = state.models[spec.id]
        const downloading = !spec.planned && this.installs.has(spec.id)
        const progress = downloading ? this.activeProgress.get(spec.id) : undefined
        const base: AiLocalCatalogEntryView = {
          id: spec.id,
          label: spec.label,
          task: spec.task,
          purposeZh: spec.purposeZh,
          declaredBytes: spec.declaredBytes,
          minDevice: spec.minDevice,
          planned: spec.planned,
          state: spec.planned
            ? 'unavailable'
            : downloading
              ? 'downloading'
              : (row?.state ?? 'unavailable'),
          ...(progress === undefined ? {} : { progress }),
        }
        if (row === undefined) return base
        return {
          ...base,
          ...(row.readyAt === undefined ? {} : { readyAt: row.readyAt }),
          ...(row.sizeBytes === undefined ? {} : { sizeBytes: row.sizeBytes }),
          ...(!downloading && row.error !== undefined ? { error: row.error } : {}),
        }
      }),
    }
  }

  /**
   * Record one model as ready (its landing batch calls this after a verified
   * download/load).
   * @param id - the catalog id.
   * @param sizeBytes - the measured artifact size (also the 1 GiB re-check).
   */
  async markReady(id: string, sizeBytes: number): Promise<void> {
    this.assertKnownDownloadable(id)
    if (!Number.isInteger(sizeBytes) || sizeBytes <= 0 || sizeBytes > 1024 * 1024 * 1024) {
      throw new AiLocalError(`模型 ${id} 的实测体积 ${String(sizeBytes)} 超出 1GB 约定`, 'AI_LOCAL_MODEL_UNAVAILABLE')
    }
    const row: ModelEntryState = { state: 'ready', readyAt: Date.now(), sizeBytes }
    await this.writeRow(id, row)
    this.readyIds.add(id)
  }

  /**
   * Promote a model to `ready` after a first-use auto-download succeeds
   * outside `install()` (e.g. `page_find_related` warming e5-small on demand).
   */
  async markReadyFromUse(id: string): Promise<void> {
    if (this.readyIds.has(id)) return
    const spec = this.specs.find(entry => entry.id === id)
    if (spec === undefined || spec.planned) return
    const state = await this.readState()
    if (state.models[id]?.state === 'ready') {
      this.readyIds.add(id)
      return
    }
    await this.writeRow(id, { state: 'ready', readyAt: Date.now(), sizeBytes: spec.declaredBytes })
    this.readyIds.add(id)
  }

  /**
   * Record one model's failure (its landing batch surfaces the error in the
   * card and allows retry).
   */
  async markFailed(id: string, error: string): Promise<void> {
    this.assertKnownDownloadable(id)
    await this.writeRow(id, { state: 'failed', error })
    this.readyIds.delete(id)
  }

  /**
   * Install one downloadable model. The OCR row streams artifacts into the
   * OPFS model directory; the transformers.js rows warm their pipelines inside
   * the AI worker with live progress reporting. Concurrent calls for the same
   * id share one in-flight install.
   * @param id - the catalog id.
   * @param onProgress - per-artifact download progress (OPFS rows only).
   * @returns the installed byte total where known.
   */
  async install(id: string, onProgress?: DownloadProgress): Promise<{ ok: boolean; sizeBytes?: number; error?: string }> {
    const spec = this.assertKnownDownloadable(id)
    const existing = this.installs.get(id)
    if (existing !== undefined) return this.awaitInstall(id, existing)
    this.activeProgress.set(id, {
      percent: 0,
      totalBytes: spec.declaredBytes,
      stage: 'downloading',
      updatedAt: Date.now(),
    })
    const onModelProgress = (progress: ModelDownloadProgress): void => {
      this.activeProgress.set(id, progress)
    }
    const run = id === 'caption-smolvlm2-256m'
      ? this.warmCaption(spec.declaredBytes, onModelProgress)
      : id === 'asr-whisper-base'
        ? this.warmAsr(spec.declaredBytes, onModelProgress)
        : id === 'embed-e5-small'
          ? this.warmEmbed(spec.declaredBytes, onModelProgress)
          : id === 'decision-laya-mm'
            ? this.installDecision(spec.declaredBytes, onModelProgress, onProgress)
            : id === 'chat-qwen3-06b'
              ? this.warmGenerate(spec.declaredBytes, onModelProgress)
              : this.installOcrFiles(SPEC_BY_ID[id], spec.declaredBytes, onModelProgress, onProgress)
    this.installs.set(id, run)
    return this.awaitInstall(id, run)
  }

  /** The OCR row's OPFS download (the spec is required to exist here). */
  private async installOcrFiles(
    spec: ModelSpec | undefined,
    declaredBytes: number,
    onModelProgress: (progress: ModelDownloadProgress) => void,
    onProgress?: DownloadProgress,
  ): Promise<number> {
    if (spec === undefined) {
      throw new AiLocalError('模型没有可安装的文件清单', 'AI_LOCAL_MODEL_UNAVAILABLE')
    }
    const bytesByFile = new Map(spec.files.map(file => [file.name, file.bytes]))
    const tracker = new FileProgressTracker(declaredBytes)
    const bytes = await installModel(spec, this.bytesStore, (fileName, fraction) => {
      const fileTotal = bytesByFile.get(fileName) ?? 0
      onModelProgress(tracker.updateFile(fileName, fileTotal * fraction, fileTotal))
      onProgress?.(fileName, fraction)
    })
    onModelProgress(tracker.markLoading())
    return bytes
  }

  /**
   * The decision row's install: OPFS download first (the shared lane with
   * live progress), then the in-worker WASM session + tokenizer load — the
   * load is the expensive stage and must not run on the main context.
   */
  private async installDecision(
    declaredBytes: number,
    onModelProgress: (progress: ModelDownloadProgress) => void,
    onProgress?: DownloadProgress,
  ): Promise<number> {
    const bytes = await this.installOcrFiles(SPEC_BY_ID['decision-laya-mm'], declaredBytes, onModelProgress, onProgress)
    onModelProgress({ percent: 0.98, totalBytes: declaredBytes, stage: 'loading', updatedAt: Date.now() })
    // A loaded stack would make the warm below a no-op and keep serving the
    // previously loaded graph (e.g. the int8 export when int4 was just
    // installed); unload first so the worker reloads through the
    // canonical-first resolution.
    await unloadModelInWorker('decision-laya-mm')
    await this.warmWithRetry(async () => { await warmDecisionInWorker(undefined, declaredBytes) })
    return bytes
  }

  /**
   * Retry a transformers.js warm: its downloader has no retry of its own,
   * and the mirror origin serves large artifacts with intermittent
   * connection failures — three attempts with linear backoff covers them.
   */
  private async warmWithRetry(warm: () => Promise<void>): Promise<void> {
    let lastError: unknown = undefined
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await warm()
        return
      } catch (error: unknown) {
        lastError = error
        await new Promise(resolve => setTimeout(resolve, 3000 * (attempt + 1)))
      }
    }
    throw lastError instanceof Error ? lastError : new AiLocalError(String(lastError), 'AI_LOCAL_MODEL_UNAVAILABLE')
  }

  /**
   * The caption row's install: gate on a real GPU adapter (the pipeline
   * would silently fall to wasm otherwise), then warm the pipeline in worker.
   */
  private async warmCaption(declaredBytes: number, onProgress: (progress: ModelDownloadProgress) => void): Promise<number> {
    const probe = await this.probe()
    if (!captionCapable(probe.webgpu)) {
      throw new AiLocalError('画面描述需要真实 GPU（WebGPU）；此机器将依赖本地 OCR 通道', 'AI_LOCAL_MODEL_UNAVAILABLE')
    }
    await this.warmWithRetry(async () => { await warmCaptionInWorker(onProgress, declaredBytes) })
    return declaredBytes
  }

  /**
   * The ASR row's install: CPU-tier by contract (offline indexing), no
   * device gate. Warms inside the AI worker with live progress.
   */
  private async warmAsr(declaredBytes: number, onProgress: (progress: ModelDownloadProgress) => void): Promise<number> {
    await this.warmWithRetry(async () => { await warmAsrInWorker(onProgress, declaredBytes) })
    return declaredBytes
  }

  /**
   * The embedding row's install: CPU-tier (118M encoder). Warms inside the
   * AI worker so no ONNX session is ever constructed on the offscreen main
   * thread.
   */
  private async warmEmbed(declaredBytes: number, onProgress: (progress: ModelDownloadProgress) => void): Promise<number> {
    await this.warmWithRetry(async () => { await warmEmbedInWorker(onProgress, declaredBytes) })
    return declaredBytes
  }

  /**
   * The chat row's install: gate on a real GPU adapter (WebGPU generation
   * would silently fall back otherwise), then warm inside the AI worker.
   */
  private async warmGenerate(declaredBytes: number, onProgress: (progress: ModelDownloadProgress) => void): Promise<number> {
    const probe = await this.probe()
    if (!captionCapable(probe.webgpu)) {
      throw new AiLocalError('生成模型需要真实 GPU（WebGPU）；此设备建议使用 Laya 决策模型', 'AI_LOCAL_MODEL_UNAVAILABLE')
    }
    await this.warmWithRetry(async () => { await warmGenerateInWorker(onProgress, declaredBytes) })
    return declaredBytes
  }

  /** Fold one install run into the state file, clearing the in-flight maps. */
  private async awaitInstall(id: string, run: Promise<number>): Promise<{ ok: boolean; sizeBytes?: number; error?: string }> {
    try {
      const sizeBytes = await run
      await this.writeRow(id, { state: 'ready', readyAt: Date.now(), sizeBytes })
      this.readyIds.add(id)
      return { ok: true, sizeBytes }
    } catch (error: unknown) {
      const detail = error instanceof Error
        ? `${error.message} :: ${(error.stack ?? '').slice(0, 200)}`
        : String(error)
      await this.writeRow(id, { state: 'failed', error: detail }).catch(() => undefined)
      this.readyIds.delete(id)
      return { ok: false, error: detail }
    } finally {
      this.installs.delete(id)
      this.activeProgress.delete(id)
    }
  }

  /**
   * Reconcile the persisted rows with real OPFS and Cache-API ground truth:
   * - Stale `ready` rows whose files/cache entries disappeared are cleared so
   *   the card never lies with a false "已就绪".
   * - Present artifacts (e.g. from first-use auto-download) are promoted to
   *   `ready` so the card and prompt context see them immediately.
   */
  async reconcileFromDisk(): Promise<void> {
    const state = await this.readState()
    for (const spec of this.specs) {
      if (spec.planned || this.installs.has(spec.id)) continue
      const row = state.models[spec.id]
      const fileSpec = SPEC_BY_ID[spec.id]
      if (fileSpec !== undefined) {
        const present = await modelInstalled(fileSpec, this.bytesStore)
        if (row?.state === 'ready' && !present) {
          await this.writeRow(spec.id, undefined)
        } else if (row?.state !== 'ready' && present) {
          await this.writeRow(spec.id, { state: 'ready', readyAt: Date.now(), sizeBytes: spec.declaredBytes })
        }
        continue
      }
      if (isTransformersModelId(spec.id)) {
        const cached = await this.cacheInspector.has(spec.id)
        if (cached === false && row?.state === 'ready') {
          await this.writeRow(spec.id, undefined)
        } else if (cached === true && row?.state !== 'ready') {
          await this.writeRow(spec.id, { state: 'ready', readyAt: Date.now(), sizeBytes: spec.declaredBytes })
        }
      }
    }
    this.syncReadyIds(await this.readState())
    this.reconciled = true
  }

  /**
   * Render a synthetic frame and push it through the real pipeline of `id`
   * (default: the OCR row's det+rec; the caption row runs its VLM on a red
   * canvas and answers with a description naming the color) — the install's
   * end-to-end self-proof: a mis-shaped graph, a misaligned dictionary, or
   * a broken runtime shows up here, not at the first real video frame.
   * @param id - the catalog id (defaults to the OCR row).
   * @returns the recognized lines, plus ok=false with the reason when the
   *   model is not installed or inference fails.
   */
  async selfTest(id = 'ocr-ppocr-mobile', audioBase64?: string): Promise<{ ok: boolean; lines?: string[]; error?: string }> {
    try {
      // Every inference runs in the AI worker — the main context must never
      // create an onnxruntime session (see worker-bridge.ts header).
      if (id === 'caption-smolvlm2-256m') {
        const startedAt = Date.now()
        const result = await captionSelfTestInWorker() as { lines?: string[] }
        await this.recordUsage({ capability: 'caption', model: 'SmolVLM2-256M', durationMs: Date.now() - startedAt, detail: (result.lines ?? []).join(' ').slice(0, 80), selfTest: true })
        return { ok: true, ...(result.lines === undefined ? {} : { lines: result.lines }) }
      }
      if (id === 'asr-whisper-base') {
        // AudioContext lives on the main context only: decode here, infer in
        // the worker.
        let samples: Float32Array | undefined
        if (audioBase64 !== undefined && audioBase64.length > 0) {
          const binary = atob(audioBase64)
          const bytes = new Uint8Array(binary.length)
          for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index) ?? 0
          samples = await decodeTo16k(bytes.buffer)
        }
        const startedAt = Date.now()
        const result = await asrSelfTestInWorker(samples) as { lines?: string[] }
        await this.recordUsage({ capability: 'asr', model: 'Whisper-base', durationMs: Date.now() - startedAt, detail: (result.lines ?? []).join(' ').slice(0, 80), selfTest: true })
        return { ok: true, ...(result.lines === undefined ? {} : { lines: result.lines }) }
      }
      if (id === 'embed-e5-small') {
        // The property the DOM pre-filter depends on: a paraphrase of the
        // query must outrank a topic-unrelated passage.
        const startedAt = Date.now()
        const result = await embedSelfTestInWorker(
          '点击这个按钮即可登录账号',
          '今天下午天气预报显示有雷阵雨',
        ) as { relatedScore?: number; unrelatedScore?: number }
        const related = result.relatedScore ?? 0
        const unrelated = result.unrelatedScore ?? 0
        if (related <= unrelated) {
          throw new Error(`嵌入语义排序异常（相关 ${related.toFixed(3)} ≤ 无关 ${unrelated.toFixed(3)}）`)
        }
        await this.recordUsage({ capability: 'embed', model: 'e5-small', durationMs: Date.now() - startedAt, detail: `相关 ${related.toFixed(3)} > 无关 ${unrelated.toFixed(3)}`, selfTest: true })
        return { ok: true, lines: [`相关 ${related.toFixed(3)} > 无关 ${unrelated.toFixed(3)}`] }
      }
      if (id === 'decision-laya-mm') {
        // The sentinel's local gate: the self-proof loads the stack and runs
        // a stable page and a changed page; the recorded outcome shows both
        // action probabilities for later calibration. The worker resolves
        // the canonical (int4) directory first, so an install made from an
        // older build keeps serving its graph until reinstalled.
        if (!(await modelInstalled(LAYA_MM_DECISION_INT4_SPEC, this.bytesStore))) {
          return { ok: false, error: '决策模型未安装' }
        }
        const startedAt = Date.now()
        const result = await decisionSelfTestInWorker() as { lines?: string[] }
        const lines = result.lines ?? []
        await this.recordUsage({ capability: 'decision', model: 'Laya-mmBERT', durationMs: Date.now() - startedAt, detail: (lines.join(' ') || '(空)').slice(0, 80), selfTest: true })
        return { ok: lines.length > 0, ...(lines.length > 0 ? { lines } : {}) }
      }
      if (id === 'chat-qwen3-06b') {
        // The generation lane's arithmetic probe: coherent decode + right
        // answer proves the WebGPU graph end to end.
        const startedAt = Date.now()
        const result = await generateSelfTestInWorker() as { lines?: string[] }
        const lines = result.lines ?? []
        await this.recordUsage({ capability: 'chat', model: 'Qwen3-0.6B', durationMs: Date.now() - startedAt, detail: (lines.join(' ') || '(空)').slice(0, 80), selfTest: true })
        return { ok: lines.length > 0, ...(lines.length > 0 ? { lines } : {}) }
      }
      if (!(await modelInstalled(OCR_PPOCR_MOBILE_SPEC, this.bytesStore))) {
        return { ok: false, error: 'OCR 模型未安装' }
      }
      const startedAt = Date.now()
      const width = 640
      const height = 160
      const canvas = new OffscreenCanvas(width, height)
      const context = canvas.getContext('2d')
      if (context === null) return { ok: false, error: 'Offscreen 2D 上下文不可用' }
      context.fillStyle = '#ffffff'
      context.fillRect(0, 0, width, height)
      context.fillStyle = '#000000'
      context.font = '48px sans-serif'
      context.fillText('字幕测试 00:42', 40, 100)
      const outcome = await ocrSelfTestInWorker() as { lines?: string[] }
      const lines = outcome.lines ?? []
      await this.recordUsage({ capability: 'ocr', model: 'PP-OCRv4-mobile', durationMs: Date.now() - startedAt, detail: (lines.join(' ') || '(空)').slice(0, 80), selfTest: true })
      return { ok: lines.length > 0, ...(lines.length > 0 ? { lines } : {}) }
    } catch (error: unknown) {
      if (error instanceof Error) {
        return { ok: false, error: `${error.message} :: ${(error.stack ?? '').slice(0, 260)}` }
      }
      return { ok: false, error: String(error) }
    }
  }

  /**
   * Clear one model's state and evict ONLY that model's stored weights and
   * in-memory worker pipeline (planned rows report unknown).
   */
  async removeModel(id: string): Promise<{ ok: boolean }> {
    this.assertKnownDownloadable(id)
    if (isTransformersModelId(id)) {
      await this.cacheInspector.remove(id)
      await unloadModelInWorker(id)
      await this.writeRow(id, undefined)
    } else {
      const spec = SPEC_BY_ID[id]
      if (spec !== undefined) await removeModelFiles(spec, this.bytesStore)
      await this.writeRow(id, undefined)
    }
    this.readyIds.delete(id)
    return { ok: true }
  }

  /**
   * Start the memory watchdog: every `checkIntervalMs` it reads the worker's
   * residency ledger and unloads idle-over / budget-breaking stacks. The
   * returned disposer stops the sweep (the mount effect owns it).
   */
  startMemoryWatchdog(): () => void {
    const timer = setInterval(() => {
      void this.evictOnce().catch(() => undefined)
    }, this.policy.checkIntervalMs)
    return () => { clearInterval(timer) }
  }

  /**
   * Run one eviction sweep: unload every resident stack idle past
   * `idleUnloadMs`, then keep evicting least-recently-used stacks until the
   * weight estimate fits `residentBudgetBytes`. In-flight installs are never
   * evicted. Every eviction lands in the usage ledger so the card explains
   * why a model went cold.
   * @param now - the sweep's epoch ms (injectable for tests).
   * @returns the executed unload plan.
   */
  async evictOnce(now = Date.now()): Promise<{ evicted: EvictionDecision[] }> {
    const status = await this.statusFn()
    if (status === undefined) return { evicted: [] }
    const installing = new Set(this.installs.keys())
    const candidates = status.models.filter(model => !installing.has(model.modelId))
    const plan = planEvictions(candidates, this.policy, now)
    for (const decision of plan) {
      await unloadModelInWorker(decision.modelId)
      const spec = this.specs.find(entry => entry.id === decision.modelId)
      if (spec !== undefined) {
        await this.recordUsage({
          capability: capabilityOfTask(spec.task),
          model: decision.modelId,
          durationMs: 0,
          detail: decision.reason === 'idle' ? '内存回收：空闲超时自动卸载' : '内存回收：超出驻留预算',
        }).catch(() => undefined)
      }
    }
    return { evicted: plan }
  }

  /**
   * The residency view the services card's memory section renders: every
   * concrete model row joined with its live residency, against the enforced
   * budget. `undefined` worker simply reads as nothing resident.
   */
  async memory(): Promise<AiLocalMemoryView> {
    const status = await this.statusFn()
    const residentBy = new Map((status?.models ?? []).map(model => [model.modelId, model]))
    const models: AiLocalMemoryRow[] = []
    for (const spec of this.specs) {
      if (spec.planned) continue
      const entry = residentBy.get(spec.id)
      models.push({
        id: spec.id,
        label: spec.label,
        task: spec.task,
        resident: entry !== undefined,
        bytes: entry?.bytes ?? 0,
        ...(entry?.loadedAt === undefined ? {} : { loadedAt: entry.loadedAt }),
        ...(entry?.lastUsedAt === undefined ? {} : { lastUsedAt: entry.lastUsedAt }),
      })
    }
    return {
      budgetBytes: this.policy.residentBudgetBytes,
      idleUnloadMs: this.policy.idleUnloadMs,
      totalResidentBytes: models.reduce((sum, row) => sum + row.bytes, 0),
      ...(status === undefined ? {} : { workerBootAt: status.bootAt }),
      models,
    }
  }

  /**
   * Release one resident model (the card's per-model 释放 button): unload the
   * stack inside the worker and record why in the usage ledger. A model that
   * is installed but not resident is a no-op — `released` reports what
   * happened, so the card never claims a release that did not occur.
   * @param id - the catalog id to release.
   * @returns whether a resident stack was actually unloaded.
   */
  async releaseModelMemory(id: string): Promise<{ ok: boolean; released: boolean }> {
    const spec = this.assertKnownDownloadable(id)
    const status = await this.statusFn()
    const resident = status?.models.some(model => model.modelId === id) ?? false
    if (!resident) return { ok: true, released: false }
    await unloadModelInWorker(id)
    await this.recordUsage({
      capability: capabilityOfTask(spec.task),
      model: id,
      durationMs: 0,
      detail: '内存回收：手动释放',
    }).catch(() => undefined)
    return { ok: true, released: true }
  }

  /**
   * Manual full release (the card's 立即释放 button): sweep every resident
   * stack, then — when no call is in flight — recycle the worker itself,
   * the one step that instantly frees every WASM heap and WebGPU buffer.
   * `recycled` is honest about what happened: no live worker or a busy one
   * means nothing was terminated. A busy worker is left running; its
   * in-flight inference finishes first and the next sweep reclaims.
   */
  async releaseAllMemory(): Promise<{ ok: boolean; recycled: boolean }> {
    if (!aiWorkerLive()) return { ok: true, recycled: false }
    try {
      await unloadAllInWorker()
    } catch {
      // Best-effort sweep; the recycle below is the authoritative reclaim.
    }
    if (aiWorkerBusy()) return { ok: true, recycled: false }
    recycleAiWorker()
    return { ok: true, recycled: true }
  }

  /** Sync the in-memory ready set from the persisted state file. */
  private syncReadyIds(state: AiLocalStateFile): void {
    this.readyIds.clear()
    for (const spec of this.specs) {
      if (!spec.planned && state.models[spec.id]?.state === 'ready') {
        this.readyIds.add(spec.id)
      }
    }
  }

  /** Unknown or planned ids never enter the state file. */
  private assertKnownDownloadable(id: string): AiLocalModelSpec {
    const spec = this.specs.find(entry => entry.id === id)
    if (spec === undefined) {
      throw new AiLocalError(`未知模型：${id}`, 'AI_LOCAL_MODEL_UNKNOWN')
    }
    if (spec.planned) {
      throw new AiLocalError(`模型 ${id} 尚未开放下载（roadmap 行）`, 'AI_LOCAL_MODEL_UNAVAILABLE')
    }
    return spec
  }

  /** Merge one row into the persisted state file. */
  private async writeRow(id: string, row: ModelEntryState | undefined): Promise<void> {
    const state = await this.readState()
    const models = Object.fromEntries(
      Object.entries(state.models).filter(([key]) => key !== id),
    )
    if (row !== undefined) {
      models[id] = row
    }
    const target = await this.fs.resolve(STATE_PATH)
    await this.fs.writeText(target, JSON.stringify({ version: 1, models }))
  }

  /**
   * Read the persisted state file; an absent or unreadable file is the empty
   * default (the file is a cache of lifecycle facts, never an authority).
   */
  private async readState(): Promise<AiLocalStateFile> {
    try {
      const target = await this.fs.resolve(STATE_PATH)
      const text = await this.fs.readText(target)
      const parsed = JSON.parse(text) as Partial<AiLocalStateFile>
      if (parsed.version === 1 && typeof parsed.models === 'object' && parsed.models !== null) {
        return { version: 1, models: parsed.models }
      }
    } catch {
      // Absent or corrupt state starts clean; the next write recreates it.
    }
    return { version: 1, models: {} }
  }

  /**
   * Record one real on-device inference (the usage ledger the 本地 AI card
   * and probes read back). Appends to `ai-local/usage.json`, newest first,
   * capped so the file stays small. Never throws — the ledger is a nicety
   * and must not break the inference caller.
   * @param entry - the capability, model, duration, and result summary.
   */
  async recordUsage(entry: Omit<AiLocalUsageEntry, 'ts'>): Promise<void> {
    try {
      const entries = await this.readUsage()
      entries.unshift({ ...entry, ts: Date.now() })
      const capped = entries.slice(0, USAGE_CAP)
      const target = await this.fs.resolve(USAGE_PATH)
      await this.fs.writeText(target, JSON.stringify({ version: 1, entries: capped }))
    } catch {
      // Ledger write failures are invisible to the inference caller.
    }
  }

  /** Read the usage ledger, newest first. */
  async usage(): Promise<{ entries: AiLocalUsageEntry[] }> {
    return { entries: await this.readUsage() }
  }

  /** Read the usage ledger; absent or corrupt file is the empty ledger. */
  private async readUsage(): Promise<AiLocalUsageEntry[]> {
    try {
      const target = await this.fs.resolve(USAGE_PATH)
      const text = await this.fs.readText(target)
      const parsed = JSON.parse(text) as Partial<AiLocalUsageFile>
      if (parsed.version === 1 && Array.isArray(parsed.entries)) {
        return parsed.entries
      }
    } catch {
      // Absent or corrupt ledger starts empty.
    }
    return []
  }
}

export type { AiLocalModelSpec } from './catalog.ts'
