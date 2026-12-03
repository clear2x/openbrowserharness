/**
 * Per-model Cache-API inspection and eviction for `@huggingface/transformers`.
 * All transformers.js models share the single `'transformers-cache'` bucket;
 * matching by HuggingFace repo id lets reconciliation verify whether each
 * model's weights actually exist on disk and lets removal evict ONLY the
 * requested model instead of wiping its siblings.
 *
 * @module ai-runtime/tjs-cache
 */

/** Cache bucket name owned by `@huggingface/transformers`. */
export const TRANSFORMERS_CACHE_NAME = 'transformers-cache'

/** HuggingFace repo id prefix per transformers-backed catalog entry. */
export const TJS_REPO_BY_MODEL_ID: Readonly<Record<string, string>> = {
  'embed-e5-small': 'Xenova/multilingual-e5-small',
  'caption-smolvlm2-256m': 'HuggingFaceTB/SmolVLM2-256M-Video-Instruct',
  'asr-whisper-base': 'Xenova/whisper-base',
  'chat-qwen3-06b': 'onnx-community/Qwen3-0.6B-ONNX',
}

/** Whether a catalog id is backed by `@huggingface/transformers`. */
export function isTransformersModelId(modelId: string): boolean {
  return modelId in TJS_REPO_BY_MODEL_ID
}

/** Whether a cached request URL belongs to the given model repo. */
function urlMatchesRepo(url: string, repo: string): boolean {
  const encoded = encodeURIComponent(repo)
  return url.includes(repo) || url.includes(encoded)
}

/** Whether a cached URL is a model weight artifact (not just tiny metadata JSON). */
function isWeightArtifactUrl(url: string): boolean {
  const path = url.split('?')[0] ?? url
  return path.endsWith('.onnx') || path.endsWith('.onnx_data')
}

/**
 * Inspect the browser's `'transformers-cache'` for one model's weight files.
 * Returns `undefined` when the Cache API is unavailable (e.g. Node unit tests)
 * so callers do not falsely downgrade persisted state in headless test doubles.
 */
export async function hasTransformersModelInCache(modelId: string): Promise<boolean | undefined> {
  const repo = TJS_REPO_BY_MODEL_ID[modelId]
  if (repo === undefined) return undefined
  if (typeof caches === 'undefined') return undefined
  try {
    const exists = await caches.has(TRANSFORMERS_CACHE_NAME)
    if (!exists) return false
    const cache = await caches.open(TRANSFORMERS_CACHE_NAME)
    const keys = await cache.keys()
    return keys.some(req => urlMatchesRepo(req.url, repo) && isWeightArtifactUrl(req.url))
  } catch {
    return undefined
  }
}

/**
 * Delete only the cached entries belonging to one transformers.js model.
 * Other models in `'transformers-cache'` remain untouched.
 * @returns number of deleted cache entries.
 */
export async function deleteTransformersModelFromCache(modelId: string): Promise<number> {
  const repo = TJS_REPO_BY_MODEL_ID[modelId]
  if (repo === undefined || typeof caches === 'undefined') return 0
  try {
    if (!(await caches.has(TRANSFORMERS_CACHE_NAME))) return 0
    const cache = await caches.open(TRANSFORMERS_CACHE_NAME)
    const keys = await cache.keys()
    let removed = 0
    for (const request of keys) {
      if (urlMatchesRepo(request.url, repo)) {
        if (await cache.delete(request)) removed += 1
      }
    }
    return removed
  } catch {
    return 0
  }
}
