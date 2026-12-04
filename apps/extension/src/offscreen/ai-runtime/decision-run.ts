/**
 * The decision runner: the Laya System-1 decision model (mmBERT-base encoder
 * + typed decision head + RL action head) as a lazy onnxruntime-web WASM
 * session over the installed OPFS artifacts — the OCR row's loading pattern.
 * The sequence construction is the upstream `laya` template, ported in
 * `laya-sequence.ts`; tokenization rides `@huggingface/transformers`'s
 * AutoTokenizer with a custom cache that serves the OPFS-installed tokenizer
 * files (so the install lane stays the shared OPFS downloader).
 *
 * @module ai-runtime/decision-run
 */
import * as ort from 'onnxruntime-web/wasm'
import { AutoTokenizer, env, type PreTrainedTokenizer } from '@huggingface/transformers'
import { opfsModelStore, ModelDownloadError } from './models.ts'
import { buildNoulSequence, buildQuestionPrefix, LAYA_MM_HEAD_MAX_LEN, LAYA_MM_MAX_LEN, LAYA_QTYPE_INTS, sequenceWithState, softmaxRow } from './laya-sequence.ts'
import type { LayaQuestion, LayaTokenizerFace } from './laya-sequence.ts'

// Same staged CPU runtime as the OCR runner (vite's copyOrtWasm output).
ort.env.wasm.wasmPaths = './ort/'
ort.env.wasm.numThreads = 1

/**
 * The installed model directory, resolved at load time: the canonical row
 * (the int4+fp16-embedding artifact) wins; the historical int8 export in its
 * own directory stays loadable for installs made from an older build, until
 * the next reinstall overwrites the canonical directory. Both graphs share
 * inputs/outputs and tokenizer, so nothing downstream branches on the
 * choice. The resolution caches with the session; unloading resets it so a
 * fresh install is picked up on the next load.
 */
const DECISION_MODEL_IDS = ['decision-laya-mm', 'decision-laya-mm-int8'] as const
type DecisionModelId = (typeof DECISION_MODEL_IDS)[number]
let resolvedDir: DecisionModelId[] | undefined

async function resolveModelDir(): Promise<DecisionModelId[]> {
  if (resolvedDir !== undefined) return resolvedDir
  const store = opfsModelStore()
  for (const id of DECISION_MODEL_IDS) {
    // `exists` is optional on the store face; a store without it cannot
    // answer and resolution falls through to the canonical directory.
    if (store.exists !== undefined && await store.exists([id, 'manifest.json'])) {
      resolvedDir = [id]
      return resolvedDir
    }
  }
  // Nothing installed: read from the canonical id so the missing-artifact
  // error keeps the generic install hint.
  resolvedDir = ['decision-laya-mm']
  return resolvedDir
}

/** Session options: CPU tier beside the agent host, same as OCR. */
const SESSION_OPTIONS: ort.InferenceSession.SessionOptions = {
  executionProviders: ['wasm'],
  graphOptimizationLevel: 'all',
}

/** Read one installed artifact, failing with the model-not-installed code. */
async function artifact(name: string): Promise<Uint8Array> {
  const bytes = await opfsModelStore().get([...await resolveModelDir(), name])
  if (bytes === undefined || bytes.byteLength < 64) {
    throw new ModelDownloadError(`模型文件缺失或损坏：${name}（请先在服务面板安装本地决策模型）`, 'MODEL_FETCH_FAILED')
  }
  return bytes
}

/**
 * Serve the OPFS-installed tokenizer files to transformers.js through the
 * custom cache hook. The hook matches ONLY the Laya repo's URLs so the
 * embedding pipeline's own downloads fall through to the network untouched.
 */
function installTokenizerCache(): void {
  if (env.useCustomCache && env.customCache !== undefined) return
  env.useCustomCache = true
  env.customCache = {
    async match(request: string | Request): Promise<Response | undefined> {
      const url = typeof request === 'string' ? request : request.url
      if (!url.includes('laya-onnx')) return undefined
      const name = url.split('/').at(-1)?.split('?')[0] ?? ''
      if (name !== 'tokenizer.json' && name !== 'tokenizer_config.json') return undefined
      try {
        const bytes = await artifact(name)
        return new Response(new Uint8Array(bytes), { headers: { 'content-type': 'application/json' } })
      } catch {
        return undefined
      }
    },
    async put(): Promise<void> {
      // OPFS artifacts are written by the installer; nothing to cache here.
    },
  }
}

/** The lazily created session and tokenizer (one per worker). */
let session: ort.InferenceSession | undefined
let layaTok: LayaTokenizerFace | undefined

/** Resolve one special token's id by encoding its literal (no specials). */
function specialId(tok: PreTrainedTokenizer, tokenText: string): number {
  const encoded = tok(tokenText, { add_special_tokens: false })
  const firstId = Array.from(encoded.input_ids.data as BigInt64Array, Number).at(0)
  const id = Number(firstId)
  if (!Number.isInteger(id) || id < 0) {
    throw new ModelDownloadError(`决策模型 tokenizer 缺特殊 token：${tokenText}`, 'MODEL_FETCH_FAILED')
  }
  return id
}

/** Ensure the session and tokenizer exist (created once, reused per call). */
async function ensureDecisionStack(): Promise<LayaTokenizerFace> {
  if (session === undefined) {
    session = await ort.InferenceSession.create(await artifact('model.onnx'), SESSION_OPTIONS)
  }
  if (layaTok === undefined) {
    installTokenizerCache()
    env.allowLocalModels = false
    env.remoteHost = 'https://hf-mirror.com'
    const tok = await AutoTokenizer.from_pretrained('codenamev/laya-onnx')
    layaTok = {
      clsId: specialId(tok, '<bos>'),
      sepId: specialId(tok, '<eos>'),
      maskId: specialId(tok, '<mask>'),
      maskToken: '<mask>',
      encode(text: string): number[] {
        // Upstream's face: plain ids, NO special tokens (assembly adds them).
        return Array.from(tok(text, { add_special_tokens: false, truncation: false }).input_ids.data as BigInt64Array, Number)
      },
    }
  }
  return layaTok
}

/** One decision outcome: marker logits plus the action probabilities. */
export interface DecisionOutcome {
  markerLogits: number[]
  answerProb: number
  escalateProb: number
  seqLen: number
  stateTruncated: boolean
  latencyMs: number
}

/** One choice outcome: the winning option key plus its calibrated probability. */
export interface ChoiceOutcome {
  chosenKey: string
  chosenProb: number
  probabilities: Record<string, number>
  escalateProb: number
  seqLen: number
  latencyMs: number
}

/** Run one typed question (choice/score/noul) over a state and return the raw marker outcome. */
async function runTypedQuestion(question: LayaQuestion, stateText: string): Promise<{
  markerProbs: number[]
  escalateProb: number
  seqLen: number
  latencyMs: number
}> {
  const tok = await ensureDecisionStack()
  const startedAt = Date.now()
  const stateIds = tok.encode(stateText.split(tok.maskToken).join(' '))
  const prefix = buildQuestionPrefix(tok, question, LAYA_MM_HEAD_MAX_LEN)
  const sequence = sequenceWithState(prefix, stateIds, tok, LAYA_MM_MAX_LEN)
  const bigOf = (values: number[]): ort.Tensor =>
    new ort.Tensor('int64', BigInt64Array.from(values.map(BigInt)), [1, values.length])
  const feeds: Record<string, ort.Tensor> = {
    input_ids: bigOf(sequence.ids),
    attention_mask: bigOf(sequence.ids.map(() => 1)),
    marker_pos: bigOf(sequence.markers),
    marker_mask: new ort.Tensor('bool', sequence.markers.map(() => true), [1, sequence.markers.length]),
    // The fused graph takes a rank-1 qtype ([batch]), unlike upstream's split
    // head graph ([n,1]).
    qtype: new ort.Tensor('int64', BigInt64Array.from([BigInt(LAYA_QTYPE_INTS[question.t])]), [1]),
  }
  const active = session
  if (active === undefined) throw new ModelDownloadError('决策会话未初始化', 'MODEL_FETCH_FAILED')
  const results = await active.run(feeds, ['logits', 'act_logits'])
  const markerLogits = Array.from(results['logits']?.data as Float32Array ?? new Float32Array())
  const act = softmaxRow(Array.from(results['act_logits']?.data as Float32Array ?? new Float32Array()))
  return {
    markerProbs: softmaxRow(markerLogits),
    escalateProb: Number((act[1] ?? 0).toFixed(4)),
    seqLen: sequence.ids.length,
    latencyMs: Date.now() - startedAt,
  }
}

/**
 * Run one yes/no sentinel decision over a page-state text (the upstream
 * noul path: qtype 2, the default branch wording).
 * @param stateText - the page-state snapshot text.
 * @param question - the yes/no question's instruction.
 * @returns the outcome with action probabilities and latency.
 */
export async function runDecision(stateText: string, question: string): Promise<DecisionOutcome> {
  const tok = await ensureDecisionStack()
  const startedAt = Date.now()
  const sequence = buildNoulSequence(tok, stateText, question, LAYA_MM_MAX_LEN, LAYA_MM_HEAD_MAX_LEN)
  const bigOf = (values: number[]): ort.Tensor =>
    new ort.Tensor('int64', BigInt64Array.from(values.map(BigInt)), [1, values.length])
  const feeds: Record<string, ort.Tensor> = {
    input_ids: bigOf(sequence.ids),
    attention_mask: bigOf(sequence.ids.map(() => 1)),
    marker_pos: bigOf(sequence.markers),
    marker_mask: new ort.Tensor('bool', sequence.markers.map(() => true), [1, sequence.markers.length]),
    // The fused graph takes a rank-1 qtype ([batch]), unlike upstream's split
    // head graph ([n,1]).
    qtype: new ort.Tensor('int64', BigInt64Array.from([BigInt(LAYA_QTYPE_INTS.noul)]), [1]),
  }
  const active = session
  if (active === undefined) throw new ModelDownloadError('决策会话未初始化', 'MODEL_FETCH_FAILED')
  const results = await active.run(feeds, ['logits', 'act_logits'])
  const markerLogits = Array.from(results['logits']?.data as Float32Array ?? new Float32Array())
  const act = softmaxRow(Array.from(results['act_logits']?.data as Float32Array ?? new Float32Array()))
  return {
    markerLogits: markerLogits.map(value => Number(value.toFixed(3))),
    // Upstream reads act[r, 0] as the answer's action probability; the
    // second axis entry is the escalate (abstain) probability.
    answerProb: Number((act[0] ?? 0).toFixed(4)),
    escalateProb: Number((act[1] ?? 0).toFixed(4)),
    seqLen: sequence.ids.length,
    stateTruncated: sequence.truncated,
    latencyMs: Date.now() - startedAt,
  }
}

/**
 * Run one choice decision (the game agent's core primitive): pick the best
 * option among the given candidates.
 * @param stateText - the game/page state text.
 * @param instruction - the choice question's instruction.
 * @param options - option label → short criterion text (presentation order = object order).
 * @returns the chosen key, its probability, and the full distribution.
 */
export async function runDecisionChoice(stateText: string, instruction: string, options: Record<string, string>): Promise<ChoiceOutcome> {
  const keys = Object.keys(options)
  if (keys.length === 0) throw new Error('choice 决策需要至少一个候选动作')
  const typed = await runTypedQuestion({ t: 'choice', ins: instruction, crit: options }, stateText)
  let bestIndex = 0
  for (const [index, prob] of typed.markerProbs.entries()) {
    if ((prob ?? 0) > (typed.markerProbs[bestIndex] ?? 0)) bestIndex = index
  }
  const probabilities: Record<string, number> = {}
  keys.forEach((key, index) => {
    probabilities[key] = Number((typed.markerProbs[index] ?? 0).toFixed(4))
  })
  return {
    chosenKey: keys[bestIndex] ?? keys[0] ?? '',
    chosenProb: Number((typed.markerProbs[bestIndex] ?? 0).toFixed(4)),
    probabilities,
    escalateProb: typed.escalateProb,
    seqLen: typed.seqLen,
    latencyMs: typed.latencyMs,
  }
}

/**
 * The install row whose stack is currently resolved (int8 wins when both are
 * installed), or `undefined` before the first load and after an unload —
 * the worker's residency accounting credits the resident weights to this row.
 */
export function resolvedDecisionModelId(): DecisionModelId | undefined {
  return resolvedDir?.[0]
}

/**
 * Release the session and tokenizer inside the worker (resetting the dir
 * resolution). `release()` frees the WASM heap copies the ~1GB byte array
 * fed session creation; dropping the JS reference alone left that heap to
 * GC, which on this artifact size never promptly ran. A run still holding
 * the old session keeps its own reference and just fails that one call.
 */
export async function unloadDecisionStack(): Promise<void> {
  const old = session
  session = undefined
  layaTok = undefined
  resolvedDir = undefined
  if (old !== undefined) {
    try {
      await old.release()
    } catch {
      // The wasm runtime may already have torn the session down (crashed
      // mid-run); the references are dropped either way.
    }
  }
}

/**
 * Load (once) the full stack — session creation over the installed graph
 * plus the tokenizer. The `aiLocal.install` verb calls this after the OPFS
 * download so the card's loading stage covers the real session-creation cost.
 * @param progressCallback - transformers-style progress events (download is
 *   already done; the load stage rides the same reporter shape).
 */
export async function warmDecisionStack(progressCallback?: (event: unknown) => void): Promise<void> {
  void progressCallback
  await ensureDecisionStack()
}

/**
 * The decision row's worker-side self-proof: load the stack and run the two
 * sentinel probes. The probabilities are now REAL (qtype 2 + upstream
 * sequence template); the assertion stays completion-only — threshold
 * calibration is the sentinel integration's job, not the self-test's.
 */
export async function decisionSelfTestInWorker(): Promise<{ lines: string[] }> {
  const stable = await runDecision(
    '页面快照：商品标题「无线蓝牙耳机 Pro」，价格 ¥299，库存：现货。',
    '这个页面相比上次检查有业务异动吗（补货/降价/报错弹窗）？',
  )
  const changed = await runDecision(
    '页面快照：商品标题「无线蓝牙耳机 Pro」，价格 ¥199（原价 ¥299），库存：现货。',
    '这个页面相比上次检查有业务异动吗（补货/降价/报错弹窗）？',
  )
  return {
    lines: [
      `正常页 answer=${stable.answerProb} escalate=${stable.escalateProb}（${String(stable.latencyMs)}ms, ${String(stable.seqLen)}tok）`,
      `异动页 answer=${changed.answerProb} escalate=${changed.escalateProb}（${String(changed.latencyMs)}ms, ${String(changed.seqLen)}tok）`,
    ],
  }
}
