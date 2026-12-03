/**
 * The Laya sequence construction, ported from upstream `laya-ts/src/common.ts`
 * (Apache-2.0, NandhaKishorM/laya): the question prefix, the state pairing,
 * and the noul/choice/score option rendering. Pure token-id math over a
 * tokenizer face — no onnxruntime import — so unit tests run against a
 * double.
 *
 * The multilingual checkpoint's budgets: maxLen 1024, headMaxLen 256
 * (rl_agent_config.json). Question type ints: choice 0, score 1, noul 2.
 *
 * @module ai-runtime/laya-sequence
 */

/** The question families the decision head was trained on. */
export type LayaQType = 'choice' | 'score' | 'noul'

/** The graph's qtype ints (upstream laya-ts agent.ts `QTYPES`). */
export const LAYA_QTYPE_INTS: Readonly<Record<LayaQType, number>> = { choice: 0, score: 1, noul: 2 }

/** The tokenizer face the sequence math needs (ids without special tokens). */
export interface LayaTokenizerFace {
  clsId: number
  sepId: number
  maskId: number
  maskToken: string
  encode(text: string): number[]
}

/** A typed decision question, reduced to what the prefix builder reads. */
export interface LayaQuestion {
  t: LayaQType
  /** The instruction text the model answers (no mask token inside). */
  ins: string
  /** choice: option label → criterion; score: one entry per level; noul: optional per-branch criteria. */
  crit?: unknown
  /** noul only: custom branch labels. */
  labels?: { false: string; true: string }
}

/** Budgets of the multilingual checkpoint (rl_agent_config.json). */
export const LAYA_MM_MAX_LEN = 1024
export const LAYA_MM_HEAD_MAX_LEN = 256

/** Upstream's head-budget literals (common.py's build_head, unnamed there). */
const OPTION_TOKEN_CAP = 48
const MIN_OPTION_BUDGET = 16
const MIN_TOKENS_PER_OPTION = 4
const MIN_INSTRUCTION_TOKENS = 8

/** The text of one criterion: the string itself, else its Python-style JSON. */
function renderCriterion(value: unknown): string {
  return typeof value === 'string' ? value : pythonJson(value) ?? String(value)
}

/** The question's option texts, in presentation order. */
export function renderOptions(question: LayaQuestion): string[] {
  if (question.t === 'choice') {
    const crit = (question.crit ?? {}) as Record<string, unknown>
    return Object.entries(crit).map(([key, value]) =>
      value === null || value === undefined || value === '' ? key : `${key}: ${renderCriterion(value)}`)
  }
  if (question.t === 'score') {
    return (Array.isArray(question.crit) ? question.crit : []).map((entry, index) => `level ${String(index)}: ${renderCriterion(entry)}`)
  }
  const crit = (question.crit ?? {}) as Record<string, unknown>
  const labels = question.labels ?? { false: 'false', true: 'true' }
  const no = crit['false']
  const yes = crit['true']
  return [
    `${labels.false}: ${no !== null && no !== undefined && no !== '' ? renderCriterion(no) : 'no, the statement does not hold'}`,
    `${labels.true}: ${yes !== null && yes !== undefined && yes !== '' ? renderCriterion(yes) : 'yes, the statement holds'}`,
  ]
}

/** Python `json.dumps(v, ensure_ascii=False)` for the JSON subset the criteria use. */
function pythonJson(value: unknown): string | undefined {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'NaN'
    if (value === Infinity) return 'Infinity'
    if (value === -Infinity) return '-Infinity'
    return String(value)
  }
  if (Array.isArray(value)) return `[${value.map(entry => pythonJson(entry) ?? 'null').join(', ')}]`
  return undefined
}

/** The question half of a sequence: `[CLS] head [SEP] options [SEP]`. */
export interface QuestionPrefix {
  ids: number[]
  /** Mask-marker positions, absolute in the final sequence. */
  markers: number[]
  nOptions: number
}

/**
 * Build the question prefix (upstream `buildQuestionPrefix`): the instruction
 * encoded under the head budget, then one `[MASK]` + capped-option-text span
 * per option, then the closing `[SEP]`. When the options overflow the head
 * budget they are re-capped together (min 4 tokens each, mask included).
 * @param tok - the tokenizer face (plain encode, no special tokens).
 * @param question - the typed question.
 * @param headMaxLen - the head half's budget (multilingual: 256).
 * @returns the prefix ids and marker positions.
 */
export function buildQuestionPrefix(tok: LayaTokenizerFace, question: LayaQuestion, headMaxLen: number): QuestionPrefix {
  const options = renderOptions(question)
  const instruction = question.ins.split(tok.maskToken).join(' ')
  let headIds = tok.encode(`${question.t} question: ${instruction}`)
  const optionSpans = options.map(option => [
    tok.maskId,
    ...tok.encode(` ${option.split(tok.maskToken).join(' ')}`).slice(0, OPTION_TOKEN_CAP),
  ])
  let budget = headMaxLen - optionSpans.reduce((sum, span) => sum + span.length, 0)
  if (budget < MIN_OPTION_BUDGET) {
    const per = Math.max(MIN_TOKENS_PER_OPTION, Math.floor((headMaxLen - MIN_OPTION_BUDGET) / Math.max(1, optionSpans.length)))
    for (const [index, span] of optionSpans.entries()) {
      optionSpans[index] = span.slice(0, per)
    }
    budget = headMaxLen - optionSpans.reduce((sum, span) => sum + span.length, 0)
  }
  headIds = headIds.slice(0, Math.max(MIN_INSTRUCTION_TOKENS, budget))
  const ids = [tok.clsId, ...headIds, tok.sepId]
  const markers: number[] = []
  for (const span of optionSpans) {
    markers.push(ids.length)
    ids.push(...span)
  }
  ids.push(tok.sepId)
  return { ids, markers, nOptions: options.length }
}

/** One assembled sequence with its clamp stats. */
export interface LayaSequence {
  ids: number[]
  markers: number[]
  stateTokens: number
  stateTokensUsed: number
  stateTokensDropped: number
  truncated: boolean
}

/**
 * Pair a question prefix with pre-encoded state ids (upstream
 * `sequenceWithState`): the state keeps its START (a page snapshot string),
 * the whole sequence clamps to maxLen, and a marker past maxLen refuses —
 * the model must never be asked about fewer options than defined.
 * @param prefix - the question prefix.
 * @param stateIds - the state's plain token ids.
 * @param tok - the tokenizer face (for the closing `[SEP]`).
 * @param maxLen - the whole-sequence budget (multilingual: 1024).
 * @returns the assembled sequence.
 */
export function sequenceWithState(
  prefix: QuestionPrefix,
  stateIds: readonly number[],
  tok: LayaTokenizerFace,
  maxLen: number,
): LayaSequence {
  const room = Math.max(0, maxLen - prefix.ids.length - 1)
  const kept = stateIds.slice(0, room)
  const ids = [...prefix.ids, ...kept, tok.sepId].slice(0, maxLen)
  const markers = prefix.markers.filter(marker => marker < maxLen)
  if (markers.length !== prefix.markers.length) {
    throw new Error(`决策问题选项超出 max_len=${String(maxLen)}：仅 ${String(markers.length)}/${String(prefix.markers.length)} 个选项标记放得下，请减少选项或缩短问题`)
  }
  const used = Math.max(0, Math.min(kept.length, maxLen - prefix.ids.length))
  return {
    ids,
    markers,
    stateTokens: stateIds.length,
    stateTokensUsed: used,
    stateTokensDropped: stateIds.length - used,
    truncated: used < stateIds.length,
  }
}

/**
 * Build one full sequence for a yes/no sentinel question over a page state
 * (upstream `buildSequence`, noul with default branch wording).
 * @param tok - the tokenizer face.
 * @param stateText - the page-state snapshot text.
 * @param instruction - the yes/no question's instruction.
 * @param maxLen - the whole-sequence budget.
 * @param headMaxLen - the head half's budget.
 * @returns the assembled sequence.
 */
export function buildNoulSequence(
  tok: LayaTokenizerFace,
  stateText: string,
  instruction: string,
  maxLen: number,
  headMaxLen: number,
): LayaSequence {
  const stateIds = tok.encode(stateText.split(tok.maskToken).join(' '))
  const prefix = buildQuestionPrefix(tok, { t: 'noul', ins: instruction }, headMaxLen)
  return sequenceWithState(prefix, stateIds, tok, maxLen)
}

/** Numerically stable softmax over one row. */
export function softmaxRow(values: readonly number[]): number[] {
  const max = Math.max(...values)
  const exps = values.map(value => Math.exp(value - max))
  const sum = exps.reduce((a, b) => a + b, 0)
  return exps.map(value => value / sum)
}
