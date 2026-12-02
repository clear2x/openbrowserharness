/**
 * Multi-file download progress tracker for on-device AI installs.
 * Both the OPFS downloader (`models.ts`) and `@huggingface/transformers`
 * fetch multiple artifacts sequentially or concurrently; this tracker folds
 * per-file byte counts against the model's declared total so the reported
 * percentage stays monotonic and never jumps backwards between files.
 *
 * @module ai-runtime/progress
 */
import type { ModelDownloadProgress } from './types.ts'

/** Subset of `@huggingface/transformers` progress callback events. */
export interface TransformersProgressEvent {
  status?: string
  file?: string
  loaded?: number
  total?: number
  progress?: number
}

/** Strip directory prefixes so UI rows show a compact file name. */
function shortFileName(file: string | undefined): string | undefined {
  if (file === undefined || file === '') return undefined
  const parts = file.split('/')
  return parts.at(-1) || file
}

/**
 * Stateful monotonic progress aggregator for one model install.
 */
export class FileProgressTracker {
  private readonly declaredBytes: number
  private readonly files = new Map<string, { loaded: number; total: number }>()
  private peakPercent = 0
  private lastFile: string | undefined
  private stage: 'downloading' | 'loading' = 'downloading'

  constructor(declaredBytes: number) {
    this.declaredBytes = Math.max(1, declaredBytes)
  }

  /** Current snapshot without mutating any file entry. */
  snapshot(): ModelDownloadProgress {
    let loadedBytes = 0
    let knownTotal = 0
    for (const entry of this.files.values()) {
      loadedBytes += entry.loaded
      knownTotal += entry.total
    }
    const totalBytes = Math.max(this.declaredBytes, knownTotal)
    const rawPercent = this.stage === 'loading'
      ? Math.max(this.peakPercent, 99)
      : Math.min(99, Math.round((loadedBytes / Math.max(1, totalBytes)) * 100))
    this.peakPercent = Math.max(this.peakPercent, rawPercent)
    return {
      percent: this.peakPercent,
      ...(loadedBytes > 0 ? { loadedBytes } : {}),
      totalBytes,
      ...(this.lastFile === undefined ? {} : { file: this.lastFile }),
      stage: this.stage,
      updatedAt: Date.now(),
    }
  }

  /**
   * Record byte progress for one named artifact.
   * @param fileName - artifact path or name.
   * @param loaded - bytes downloaded so far for this artifact.
   * @param total - total artifact size when known.
   */
  updateFile(fileName: string, loaded: number, total?: number): ModelDownloadProgress {
    const clean = shortFileName(fileName)
    if (clean !== undefined) this.lastFile = clean
    const key = clean ?? '__default__'
    const prev = this.files.get(key)
    const safeLoaded = Math.max(prev?.loaded ?? 0, Math.max(0, Math.round(loaded)))
    const safeTotal = Math.max(
      prev?.total ?? 0,
      typeof total === 'number' && Number.isFinite(total) && total > 0 ? Math.round(total) : 0,
      safeLoaded,
    )
    this.files.set(key, { loaded: safeLoaded, total: safeTotal })
    return this.snapshot()
  }

  /** Mark the download phase complete and session initialization underway. */
  markLoading(): ModelDownloadProgress {
    this.stage = 'loading'
    return this.snapshot()
  }

  /**
   * Fold one `@huggingface/transformers` `progress_callback` payload.
   * Returns `undefined` when the event carries no useful update.
   */
  onTransformersEvent(raw: unknown): ModelDownloadProgress | undefined {
    if (typeof raw !== 'object' || raw === null) return undefined
    const event = raw as TransformersProgressEvent
    const status = event.status
    if (status === 'ready') return this.markLoading()
    if (status === 'initiate' || status === 'download') {
      const clean = shortFileName(event.file)
      if (clean !== undefined) this.lastFile = clean
      return this.snapshot()
    }
    if (status === 'progress') {
      const key = event.file ?? '__tjs__'
      if (typeof event.loaded === 'number' && Number.isFinite(event.loaded)) {
        return this.updateFile(key, event.loaded, event.total)
      }
      if (typeof event.progress === 'number' && Number.isFinite(event.progress)) {
        const clamped = Math.max(0, Math.min(99, Math.round(event.progress)))
        this.peakPercent = Math.max(this.peakPercent, clamped)
        const clean = shortFileName(event.file)
        if (clean !== undefined) this.lastFile = clean
        return this.snapshot()
      }
      return undefined
    }
    if (status === 'done' && event.file !== undefined) {
      const clean = shortFileName(event.file) ?? event.file
      const prev = this.files.get(clean)
      if (prev !== undefined) {
        return this.updateFile(clean, Math.max(prev.loaded, prev.total), prev.total)
      }
      return this.snapshot()
    }
    return undefined
  }
}
