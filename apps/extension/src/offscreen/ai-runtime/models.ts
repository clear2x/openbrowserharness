/**
 * The on-device model store: file manifests, the streaming HF downloader
 * (direct origin first, hf-mirror.com fallback), and the OPFS layout under
 * `ai-local/models/<modelId>/`. A per-model `manifest.json` written LAST is
 * the publication marker (the video-index store precedent): a partial
 * download reads as absent and re-install simply overwrites.
 *
 * @module ai-runtime/models
 */

/** One downloadable artifact of a model. */
export interface ModelFileSpec {
  /** The file name inside the model's OPFS directory. */
  name: string
  /** The path on the model host (appended to the origin base), or an absolute URL. */
  remotePath: string
  /** The expected byte size; a mismatched download fails the install. */
  bytes: number
  /** An absolute fallback URL tried when every origin attempt fails. */
  fallbackUrl?: string
}

/** One installable model's full manifest. */
export interface ModelSpec {
  /** The catalog id this spec belongs to. */
  modelId: string
  /** Direct download origin. */
  origin: string
  /** Mirror origin consulted when the direct origin fails. */
  mirrorOrigin: string
  files: ModelFileSpec[]
}

/** The PP-OCRv4 mobile Chinese det+rec pair plus its CTC dictionary. */
export const OCR_PPOCR_MOBILE_SPEC: ModelSpec = {
  modelId: 'ocr-ppocr-mobile',
  origin: 'https://huggingface.co',
  mirrorOrigin: 'https://hf-mirror.com',
  files: [
    { name: 'det.onnx', remotePath: '/SWHL/RapidOCR/resolve/main/PP-OCRv4/ch_PP-OCRv4_det_infer.onnx', bytes: 4_745_517 },
    { name: 'rec.onnx', remotePath: '/SWHL/RapidOCR/resolve/main/PP-OCRv4/ch_PP-OCRv4_rec_infer.onnx', bytes: 10_857_958 },
    {
      name: 'keys.txt',
      // PaddleOCR's upstream path (6623 lines, no trailing newline); the
      // jsdelivr CDN mirror rides the fallback slot for blocked raw access.
      remotePath: 'https://raw.githubusercontent.com/PaddlePaddle/PaddleOCR/main/ppocr/utils/ppocr_keys_v1.txt',
      bytes: 26_250,
      fallbackUrl: 'https://cdn.jsdelivr.net/gh/PaddlePaddle/PaddleOCR@main/ppocr/utils/ppocr_keys_v1.txt',
    },
  ],
}

/**
 * The Laya System-1 decision model (mmBERT-base encoder + typed decision
 * head + RL action head with the built-in `escalate` abstain primitive):
 * the codenamev ONNX export of the multilingual checkpoint. The fp16-on-disk
 * graph widens weights to fp32 in-graph, exactly like upstream's load path.
 */
export const LAYA_MM_DECISION_SPEC: ModelSpec = {
  modelId: 'decision-laya-mm',
  origin: 'https://huggingface.co',
  mirrorOrigin: 'https://hf-mirror.com',
  files: [
    { name: 'model.onnx', remotePath: '/codenamev/laya-onnx/resolve/main/multilingual/model.onnx', bytes: 646_693_695 },
    { name: 'tokenizer.json', remotePath: '/codenamev/laya-onnx/resolve/main/multilingual/tokenizer/tokenizer.json', bytes: 34_363_188 },
    { name: 'tokenizer_config.json', remotePath: '/codenamev/laya-onnx/resolve/main/multilingual/tokenizer/tokenizer_config.json', bytes: 524 },
    { name: 'rl_agent_config.json', remotePath: '/codenamev/laya-onnx/resolve/main/multilingual/rl_agent_config.json', bytes: 472 },
    { name: 'onnx_config.json', remotePath: '/codenamev/laya-onnx/resolve/main/multilingual/onnx_config.json', bytes: 428 },
  ],
}

/**
 * The int8-quantized export of the same checkpoint (the default decision
 * install): dynamic int8 matmul weights remove the fp16→fp32 weight-widening
 * spike that makes the fp16 graph a ~1.3GB resident and eviction-prone under
 * memory pressure. The graph inputs/outputs are identical. The onnx artifact
 * rides this repo's GitHub release (release assets serve no CORS headers, so
 * no generic mirror exists; extension pages fetch them under the manifest's
 * host permissions); the tokenizer files stay on the HF mirrors.
 */
export const LAYA_MM_DECISION_INT8_SPEC: ModelSpec = {
  modelId: 'decision-laya-mm-int8',
  origin: 'https://huggingface.co',
  mirrorOrigin: 'https://hf-mirror.com',
  files: [
    {
      name: 'model.onnx',
      remotePath: 'https://github.com/clear2x/openbrowserharness/releases/download/laya-models-v1/laya-mm-multilingual-int8.onnx',
      bytes: 912_897_949,
    },
    { name: 'tokenizer.json', remotePath: '/codenamev/laya-onnx/resolve/main/multilingual/tokenizer/tokenizer.json', bytes: 34_363_188 },
    { name: 'tokenizer_config.json', remotePath: '/codenamev/laya-onnx/resolve/main/multilingual/tokenizer/tokenizer_config.json', bytes: 524 },
    { name: 'rl_agent_config.json', remotePath: '/codenamev/laya-onnx/resolve/main/multilingual/rl_agent_config.json', bytes: 472 },
    { name: 'onnx_config.json', remotePath: '/codenamev/laya-onnx/resolve/main/multilingual/onnx_config.json', bytes: 428 },
  ],
}

/** Download failure with a stable code for the card and probes. */
export class ModelDownloadError extends Error {
  readonly code: 'MODEL_FETCH_FAILED' | 'MODEL_SIZE_MISMATCH'

  constructor(message: string, code: 'MODEL_FETCH_FAILED' | 'MODEL_SIZE_MISMATCH') {
    super(message)
    this.name = 'ModelDownloadError'
    this.code = code
  }
}

/**
 * One streaming file sink: the transfer drains chunks straight into it so a
 * multi-hundred-MB artifact never accumulates as a JS array plus a merged
 * copy (the load-time double residency the int8 decision row used to pay).
 */
export interface ModelStreamWriter {
  /** Append one chunk. */
  write(chunk: Uint8Array): Promise<void>
  /** Commit the written bytes; resolves the written byte total. */
  close(): Promise<number>
  /** Discard everything written (failed or size-mismatched transfer). */
  abort(): Promise<void>
}

/**
 * The OPFS byte face the store needs — the attachment-store's sink shape,
 * restricted to what the downloader and the OCR pipeline read back. Stores
 * may optionally expose a streaming writer; the downloader prefers it and
 * falls back to accumulate-then-put when absent (test doubles).
 */
export interface ModelBytesStore {
  /** Write one file (full overwrite). */
  put(path: string[], data: Uint8Array): Promise<void>
  /** Read one file, `undefined` when absent. */
  get(path: string[]): Promise<Uint8Array | undefined>
  /** Check whether a non-empty file exists without reading its bytes. */
  exists?(path: string[]): Promise<boolean>
  /** Remove one file if present (no-op when absent). */
  remove?(path: string[]): Promise<void>
  /** Open one streaming sink for the file (create/overwrite). */
  writer?(path: string[]): Promise<ModelStreamWriter>
}

/**
 * The OPFS-backed store rooted at the extension origin, precedent
 * `opfsImageSink`: per-path directory walk, exclusive-create writeables.
 */
export function opfsModelStore(): ModelBytesStore {
  let rootPromise: Promise<FileSystemDirectoryHandle> | undefined
  const rootOf = (): Promise<FileSystemDirectoryHandle> => {
    rootPromise ??= (async () => {
      let root = await navigator.storage.getDirectory()
      for (const segment of ['ai-local', 'models']) {
        root = await root.getDirectoryHandle(segment, { create: true })
      }
      return root
    })()
    return rootPromise
  }
  return {
    async put(path, data) {
      const name = path.at(-1)
      if (name === undefined) throw new Error('model store: empty path')
      let dir = await rootOf()
      for (const segment of path.slice(0, -1)) {
        dir = await dir.getDirectoryHandle(segment, { create: true })
      }
      const handle = await dir.getFileHandle(name, { create: true })
      const writable = await handle.createWritable()
      // The chunk type requires an ArrayBuffer-backed view; a fresh wrapper
      // detaches the value from any SharedArrayBuffer-capable buffer type.
      await writable.write(new Uint8Array(data))
      await writable.close()
    },
    async writer(path) {
      const name = path.at(-1)
      if (name === undefined) throw new Error('model store: empty path')
      let dir = await rootOf()
      for (const segment of path.slice(0, -1)) {
        dir = await dir.getDirectoryHandle(segment, { create: true })
      }
      const handle = await dir.getFileHandle(name, { create: true })
      const writable = await handle.createWritable()
      let written = 0
      return {
        async write(chunk) {
          const view = new Uint8Array(chunk)
          await writable.write(view)
          written += view.byteLength
        },
        async close() {
          await writable.close()
          return written
        },
        async abort() {
          // abort() discards the temp file so the artifact stays unpublished;
          // an already-closed swap surfaces as a rejection we can ignore.
          try {
            await writable.abort()
          } catch {
            // Already closed or the platform rejected the discard; the next
            // install overwrites the file anyway.
          }
        },
      }
    },
    async get(path) {
      const name = path.at(-1)
      if (name === undefined) return undefined
      try {
        let dir = await rootOf()
        for (const segment of path.slice(0, -1)) {
          dir = await dir.getDirectoryHandle(segment)
        }
        const handle = await dir.getFileHandle(name)
        const file = await handle.getFile()
        return new Uint8Array(await file.arrayBuffer())
      } catch (error: unknown) {
        if (error instanceof DOMException && error.name === 'NotFoundError') return undefined
        throw error
      }
    },
    async exists(path) {
      const name = path.at(-1)
      if (name === undefined) return false
      try {
        let dir = await rootOf()
        for (const segment of path.slice(0, -1)) {
          dir = await dir.getDirectoryHandle(segment)
        }
        const handle = await dir.getFileHandle(name)
        const file = await handle.getFile()
        return file.size > 0
      } catch (error: unknown) {
        if (error instanceof DOMException && error.name === 'NotFoundError') return false
        throw error
      }
    },
    async remove(path) {
      const name = path.at(-1)
      if (name === undefined) return
      try {
        let dir = await rootOf()
        for (const segment of path.slice(0, -1)) {
          dir = await dir.getDirectoryHandle(segment)
        }
        await dir.removeEntry(name)
      } catch (error: unknown) {
        if (error instanceof DOMException && error.name === 'NotFoundError') return
        throw error
      }
    },
  }
}

/** Progress callback: artifact name plus 0–1 fraction (file-granular). */
export type DownloadProgress = (fileName: string, fraction: number) => void

/** The download URLs for one artifact: absolute path as-is, else origin then mirror, then the extra fallback. */
function urlsOf(spec: ModelSpec, file: ModelFileSpec): string[] {
  const urls = file.remotePath.startsWith('https://')
    ? [file.remotePath]
    : [spec.origin + file.remotePath, spec.mirrorOrigin + file.remotePath]
  if (file.fallbackUrl !== undefined) urls.push(file.fallbackUrl)
  return urls
}

/** Verify the transferred byte total: binaries exact, `.txt` files get a 2KB newline-encoding slack. */
function assertArtifactSize(file: ModelFileSpec, total: number): void {
  const slack = file.name.endsWith('.txt') ? 2048 : 0
  if (Math.abs(total - file.bytes) > slack) {
    throw new ModelDownloadError(
      `${file.name} 体积不符：期望 ${String(file.bytes)}B，实得 ${String(total)}B`,
      'MODEL_SIZE_MISMATCH',
    )
  }
}

/** Drain one response body into the sink, reporting progress as chunks land. */
async function drainIntoSink(
  body: ReadableStream<Uint8Array>,
  file: ModelFileSpec,
  sink: ModelStreamWriter,
  onProgress: DownloadProgress,
): Promise<number> {
  const reader = body.getReader()
  let received = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    await sink.write(value)
    received += value.byteLength
    onProgress(file.name, Math.min(0.99, received / Math.max(1, file.bytes)))
  }
  return received
}

/**
 * Stream one artifact straight into the store's writer with mirror fallback,
 * verifying the byte size. Chunks never accumulate in JS — the peak
 * footprint is one network chunk plus the store's own buffer, instead of
 * the full artifact twice. A failed attempt or a size mismatch aborts the
 * writer (the artifact stays unpublished) before the next URL is tried.
 */
async function streamArtifactToStore(
  spec: ModelSpec,
  file: ModelFileSpec,
  writerOf: (path: string[]) => Promise<ModelStreamWriter>,
  path: string[],
  onProgress: DownloadProgress,
): Promise<number> {
  const urls = urlsOf(spec, file)
  let lastError = 'no attempt'
  for (const [attempt, url] of urls.entries()) {
    const sink = await writerOf(path)
    try {
      const response = await fetch(url)
      if (!response.ok || response.body === null) {
        lastError = `HTTP ${String(response.status)}`
        continue
      }
      const received = await drainIntoSink(response.body, file, sink, onProgress)
      assertArtifactSize(file, received)
      await sink.close()
      onProgress(file.name, 1)
      return received
    } catch (error: unknown) {
      await sink.abort()
      if (error instanceof ModelDownloadError) throw error
      lastError = error instanceof Error ? error.message : String(error)
      if (attempt === urls.length - 1) {
        throw new ModelDownloadError(`${file.name} 下载失败（直连与镜像都失败：${lastError}）`, 'MODEL_FETCH_FAILED')
      }
    }
  }
  throw new ModelDownloadError(`${file.name} 下载失败：${lastError}`, 'MODEL_FETCH_FAILED')
}

/**
 * Fetch one artifact with mirror fallback, verifying the byte size. A
 * direct-origin failure (network blocks, geo) silently falls to the mirror;
 * a mirror failure is the reported error. The accumulate-and-merge path —
 * only taken by stores without a writer — holds two full artifact copies in
 * memory at the end (chunks plus merged), which is why the writer path
 * above is preferred wherever the store provides one.
 */
async function fetchOne(spec: ModelSpec, file: ModelFileSpec, onProgress: DownloadProgress): Promise<Uint8Array> {
  const urls = urlsOf(spec, file)
  let lastError = 'no attempt'
  for (const [attempt, url] of urls.entries()) {
    try {
      const response = await fetch(url)
      if (!response.ok || response.body === null) {
        lastError = `HTTP ${String(response.status)}`
        continue
      }
      const reader = response.body.getReader()
      const chunks: Uint8Array[] = []
      let received = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        chunks.push(value)
        received += value.byteLength
        onProgress(file.name, Math.min(0.99, received / Math.max(1, file.bytes)))
      }
      assertArtifactSize(file, received)
      const merged = new Uint8Array(received)
      let offset = 0
      for (const chunk of chunks) {
        merged.set(chunk, offset)
        offset += chunk.byteLength
      }
      onProgress(file.name, 1)
      return merged
    } catch (error: unknown) {
      if (error instanceof ModelDownloadError) throw error
      lastError = error instanceof Error ? error.message : String(error)
      if (attempt === urls.length - 1) {
        throw new ModelDownloadError(`${file.name} 下载失败（直连与镜像都失败：${lastError}）`, 'MODEL_FETCH_FAILED')
      }
    }
  }
  throw new ModelDownloadError(`${file.name} 下载失败：${lastError}`, 'MODEL_FETCH_FAILED')
}

/**
 * Install one model: download every artifact (mirror fallback per file),
 * write the bytes into the OPFS model directory, then publish. Publication
 * is all-or-nothing per file; the manifest lands last.
 * @param spec - the model's file manifest.
 * @param store - the OPFS byte store.
 * @param onProgress - per-artifact progress.
 * @returns the installed byte total.
 */
export async function installModel(spec: ModelSpec, store: ModelBytesStore, onProgress: DownloadProgress): Promise<number> {
  const dir = [spec.modelId]
  let total = 0
  for (const file of spec.files) {
    const path = [...dir, file.name]
    const { writer } = store
    if (writer !== undefined) {
      // Streaming path: chunks land in the store as they arrive (no full
      // artifact in JS memory, ever). The writer is a store method — bind it
      // so doubles relying on `this` keep working.
      total += await streamArtifactToStore(spec, file, sinkPath => writer.call(store, sinkPath), path, onProgress)
      continue
    }
    const bytes = await fetchOne(spec, file, onProgress)
    await store.put(path, bytes)
    total += bytes.byteLength
  }
  // A failed fetch above leaves the already-written files in place but no
  // manifest: absence of the manifest is the absence of the install, and a
  // retry simply overwrites the partial artifacts.
  const manifest = `${JSON.stringify({ version: 1, files: spec.files.map(file => file.name), installedAt: Date.now() })}\n`
  await store.put([...dir, 'manifest.json'], new TextEncoder().encode(manifest))
  return total
}

/**
 * Whether one model's published manifest exists (the ready check the
 * manager caches at boot).
 * @param spec - the model's file manifest.
 * @param store - the OPFS byte store.
 */
export async function modelInstalled(spec: ModelSpec, store: ModelBytesStore): Promise<boolean> {
  const manifest = await store.get([spec.modelId, 'manifest.json'])
  if (manifest === undefined || manifest.byteLength <= 2) return false
  if (store.exists !== undefined) {
    for (const file of spec.files) {
      if (!(await store.exists([spec.modelId, file.name]))) return false
    }
  }
  return true
}

/**
 * Remove one model's published artifacts and manifest. Uses real OPFS file
 * removal when the store provides `remove`, freeing disk space; falls back to
 * zeroing `manifest.json` on minimal test doubles.
 * @param spec - the model's file manifest.
 * @param store - the OPFS byte store.
 */
export async function removeModel(spec: ModelSpec, store: ModelBytesStore): Promise<void> {
  if (store.remove !== undefined) {
    for (const file of spec.files) {
      await store.remove([spec.modelId, file.name])
    }
    await store.remove([spec.modelId, 'manifest.json'])
    return
  }
  await store.put([spec.modelId, 'manifest.json'], new Uint8Array(0))
}
