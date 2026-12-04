/**
 * Shared vocabulary for the on-device AI runtime (`chrome-ai-runtime`): the
 * device-tier probe result, the per-model entry states, and the one coded
 * error the surface reports. Every model runs INSIDE the extension (an
 * offscreen Web Worker over WebGPU or WASM, or the browser's built-in
 * Gemini Nano) — no external inference server, per the v0.7.x product line.
 *
 * @module ai-runtime/types
 */

/** One coded failure of the local-AI surface. */
export class AiLocalError extends Error {
  /** The stable machine-readable failure code. */
  readonly code: AiLocalErrorCode

  constructor(message: string, code: AiLocalErrorCode) {
    super(message)
    this.name = 'AiLocalError'
    this.code = code
  }
}

/** The closed set of local-AI failure codes. */
export type AiLocalErrorCode =
  | 'AI_LOCAL_CATALOG_INVALID'
  | 'AI_LOCAL_MODEL_UNKNOWN'
  | 'AI_LOCAL_MODEL_UNAVAILABLE'
  | 'AI_LOCAL_STATE_IO'
  | 'AI_LOCAL_WATCHDOG_INVALID'

/**
 * The WebGPU tier of the host machine. `software` is Chromium's fallback
 * adapter (SwiftShader): WebGPU exists but every matmul runs on the CPU, so
 * model gating must treat it as the CPU tier, not as a GPU.
 */
export type WebGpuTier = 'real' | 'software' | 'unavailable'

/**
 * The browser built-in Gemini Nano (Prompt API) tier. `unsupported` means
 * this browser build does not expose `LanguageModel` at all (e.g. an Edge
 * version without the built-in AI work).
 */
export type NanoTier = 'ready' | 'downloadable' | 'unavailable' | 'unsupported'

/** The resolved capability tiers of the current browser/machine pair. */
export interface DeviceProbe {
  webgpu: WebGpuTier
  geminiNano: NanoTier
}

/** The pure probe inputs, so tests drive the mapping without real globals. */
export interface DeviceProbeInput {
  /** The adapter verdict, or `null` when WebGPU is missing or errored. */
  webgpuAdapter: 'real' | 'software' | null
  /** `LanguageModel.availability()`'s verdict, or `null` when absent/throwing. */
  nanoAvailability: 'available' | 'downloadable' | 'downloading' | 'unavailable' | null
}

/** One model's persisted lifecycle state (the OPFS state file's row). */
export interface ModelEntryState {
  state: 'ready' | 'failed'
  readyAt?: number
  sizeBytes?: number
  error?: string
}

/** Live in-flight download/load progress reported while an install runs. */
export interface ModelDownloadProgress {
  /** Monotonic 0–100 integer percentage across the model's artifacts. */
  percent: number
  /** Downloaded bytes accumulated across known artifacts. */
  loadedBytes?: number
  /** Total expected bytes (floored by the catalog's declared byte size). */
  totalBytes?: number
  /** Short artifact file name currently transferring. */
  file?: string
  /** Current install phase: transferring weights or compiling the session. */
  stage: 'downloading' | 'loading'
  /** Epoch ms of the latest progress update. */
  updatedAt: number
}

/** The OPFS-persisted runtime state (`ai-local/state.json`). */
export interface AiLocalStateFile {
  version: 1
  models: Record<string, ModelEntryState>
}

/** The on-device inference capability that produced one usage record. */
export type AiLocalCapability = 'ocr' | 'caption' | 'asr' | 'embed' | 'decision' | 'chat'

/**
 * One on-device inference record (the usage ledger's row): what ran, on
 * which model, how long it took, and a short result summary — the real
 * trace the 本地 AI card and probes read back.
 */
export interface AiLocalUsageEntry {
  /** Epoch ms of the inference completion. */
  ts: number
  capability: AiLocalCapability
  /** The model label that ran (e.g. `PP-OCRv4-mobile`, `Whisper-base`). */
  model: string
  /** Wall-clock duration of the inference call (ms). */
  durationMs: number
  /** Short result summary (line counts, top score, first line…). */
  detail: string
  /** Present when the run was a pipeline self-test rather than real work. */
  selfTest?: boolean
}

/** The OPFS-persisted usage ledger (`ai-local/usage.json`). */
export interface AiLocalUsageFile {
  version: 1
  entries: AiLocalUsageEntry[]
}

/** One model's residency row inside the AI worker (the `memoryStatus` reply). */
export interface AiLocalWorkerResident {
  /** The catalog id whose stack is resident (the decision rows resolve to one). */
  modelId: string
  /** Estimated resident weight bytes (the catalog's declared size). */
  bytes: number
  /** Epoch ms the stack became resident (its last warm). */
  loadedAt: number
  /** Epoch ms of the latest request that touched the stack. */
  lastUsedAt: number
}

/** The AI worker's residency snapshot, read by the manager's memory watchdog. */
export interface AiLocalWorkerMemoryStatus {
  /** Epoch ms the worker booted (worker-recycle detection). */
  bootAt: number
  /** Epoch ms of the snapshot. */
  now: number
  /** One row per resident model stack. */
  models: AiLocalWorkerResident[]
}

/** Why the memory watchdog unloaded one model. */
export type AiLocalEvictionReason = 'idle' | 'budget'

/** One catalog row's inference task family (structurally the catalog's `AiLocalTask`). */
export type AiLocalModelTask = 'embedding' | 'ocr' | 'caption' | 'asr' | 'decision' | 'chat'

/** One resident model as the services card's memory section sees it. */
export interface AiLocalMemoryRow {
  id: string
  label: string
  task: AiLocalModelTask
  /** `true` when the stack is warm in the AI worker right now. */
  resident: boolean
  /** Resident weight bytes (0 when not resident). */
  bytes: number
  loadedAt?: number
  lastUsedAt?: number
}

/** The `aiLocal.memory` answer: residency vs the enforced budget. */
export interface AiLocalMemoryView {
  /** The total resident weight budget the watchdog enforces (bytes). */
  budgetBytes: number
  /** Residency past this idle span is unloaded automatically (ms). */
  idleUnloadMs: number
  /** Sum of resident weight estimates (bytes). */
  totalResidentBytes: number
  /** Epoch ms the AI worker booted (absent when no worker is live). */
  workerBootAt?: number
  models: AiLocalMemoryRow[]
}
