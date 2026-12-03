/**
 * The chat runner: a small generative LLM (Qwen3-0.6B, onnx-community ONNX
 * q4f16) through transformers.js's text-generation pipeline on WebGPU —
 * the caption row's device contract (a real adapter or nothing). The game
 * agent and future local assistants read one `generate` face: prompt in,
 * completion text out.
 *
 * @module ai-runtime/generate-run
 */
import { env, pipeline, type TextGenerationPipeline } from '@huggingface/transformers'

/** The model the chat capability ships with (q4f16 WebGPU, ~570 MB). */
export const GENERATE_MODEL_ID = 'onnx-community/Qwen3-0.6B-ONNX'
export const GENERATE_DTYPE = 'q4f16' as const

let generatePipeline: TextGenerationPipeline | undefined

/**
 * Load (once) the generation pipeline; the mirror hosts the weights when the
 * direct origin is unreachable. WebGPU tier only — same contract as caption.
 */
async function ensureGeneratePipeline(progressCallback?: (event: unknown) => void): Promise<TextGenerationPipeline> {
  if (generatePipeline !== undefined) return generatePipeline
  env.remoteHost = 'https://hf-mirror.com'
  env.allowLocalModels = false
  const wasm = env.backends.onnx.wasm as { wasmPaths?: string } | undefined
  if (wasm !== undefined) wasm.wasmPaths = '/ort-tjs/'
  generatePipeline = await pipeline('text-generation', GENERATE_MODEL_ID, {
    dtype: GENERATE_DTYPE,
    device: 'webgpu',
    ...(progressCallback === undefined ? {} : { progress_callback: progressCallback }),
  })
  return generatePipeline
}

/**
 * Generate one completion from a plain prompt (the game agent's face: the
 * caller embeds the game state and asks for a single-line answer). Qwen3 is
 * a thinking model: the `/no_think` soft switch suppresses the reasoning
 * block and any leaked `<think>` content is stripped before returning.
 * @param prompt - the full user prompt text.
 * @param maxNewTokens - generation cap (short answers by contract).
 * @returns the generated completion text, thinking blocks removed.
 */
export async function generateText(prompt: string, maxNewTokens = 64): Promise<string> {
  const generator = await ensureGeneratePipeline()
  const content = prompt.includes('/no_think') ? prompt : `${prompt} /no_think`
  const messages = [{ role: 'user' as const, content }]
  const output = await generator(messages, { max_new_tokens: maxNewTokens, do_sample: false })
  const last = output.at(-1)
  const text = (last as { generated_text?: unknown })?.generated_text
  // transformers.js returns the full message list; the completion is the last
  // assistant entry's content when the shape matches, else the stringified row.
  let completion: string
  if (typeof text === 'string') completion = text
  else if (Array.isArray(text)) {
    const assistant = text.filter(entry => (entry as { role?: string }).role === 'assistant').at(-1)
    const content2 = (assistant as { content?: unknown })?.content
    completion = typeof content2 === 'string' ? content2 : JSON.stringify(text ?? '')
  } else {
    completion = JSON.stringify(text ?? '')
  }
  return completion
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(/<think>[\s\S]*$/g, '')
    .trim()
}

/**
 * Download-and-warm the generation pipeline (the `aiLocal.install` verb).
 */
export async function warmGeneratePipeline(progressCallback?: (event: unknown) => void): Promise<void> {
  await ensureGeneratePipeline(progressCallback)
}

/** Release the in-memory generation pipeline inside the worker. */
export function unloadGeneratePipeline(): void {
  generatePipeline = undefined
}

/**
 * The chat row's self-proof: the model must answer an arithmetic probe with
 * the right digit — proof the WebGPU graph runs and decodes coherently.
 */
export async function generateSelfTestInWorker(): Promise<{ lines: string[] }> {
  const answer = await generateText('17 + 25 = ?\n只回答数字。', 48)
  // The completion may echo the question ("17 + 25 = 42"); the ANSWER is the
  // last number in the string.
  const numbers = answer.match(/\d+/g) ?? []
  const last = numbers.at(-1)
  if (last !== '42') {
    throw new Error(`生成自证失败：期望 42，得到「${answer.slice(0, 60)}」`)
  }
  return { lines: [`17 + 25 = ${last}`] }
}
