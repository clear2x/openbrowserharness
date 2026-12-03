/**
 * laya-sequence spec: the upstream `laya-ts` sequence construction port —
 * option rendering (noul/choice/score wording), the head budget with its
 * re-cap, the state pairing with its clamp, and the marker refusal. Runs
 * against a deterministic double tokenizer (one id per character, specials
 * pinned), so every id in the assertions is hand-computable.
 * @module @deepseek-ai/dsh-extension/tests/laya-sequence
 */
import { describe, expect, it } from 'vitest'
import {
  buildNoulSequence,
  buildQuestionPrefix,
  LAYA_QTYPE_INTS,
  renderOptions,
  sequenceWithState,
  softmaxRow,
} from '../src/offscreen/ai-runtime/laya-sequence.ts'
import type { LayaTokenizerFace } from '../src/offscreen/ai-runtime/laya-sequence.ts'

/** A double tokenizer: ids are character codes; specials are pinned values. */
const tok: LayaTokenizerFace = {
  clsId: 1,
  sepId: 2,
  maskId: 3,
  maskToken: '<mask>',
  encode(text: string): number[] {
    return [...text].map(char => char.codePointAt(0) ?? 0)
  },
}

describe('renderOptions', () => {
  it('renders noul branches with upstream default wording', () => {
    const options = renderOptions({ t: 'noul', ins: '异动？' })
    expect(options).toEqual([
      'false: no, the statement does not hold',
      'true: yes, the statement holds',
    ])
  })

  it('renders choice options as label: criterion and score as levels', () => {
    expect(renderOptions({ t: 'choice', ins: 'x', crit: { A: '补货', B: '' } })).toEqual(['A: 补货', 'B'])
    expect(renderOptions({ t: 'score', ins: 'x', crit: ['低', '高'] })).toEqual(['level 0: 低', 'level 1: 高'])
  })
})

describe('buildQuestionPrefix', () => {
  it('assembles CLS + instruction + SEP + per-option MASK spans + SEP', () => {
    const prefix = buildQuestionPrefix(tok, { t: 'noul', ins: '异动？' }, 256)
    const instructionLen = tok.encode('noul question: 异动？').length
    const sepAfterInstruction = 1 + instructionLen
    expect(prefix.ids[0]).toBe(1)
    expect(prefix.ids[sepAfterInstruction]).toBe(2) // SEP closes the instruction
    // Each option span starts at its marker with the mask id.
    expect(prefix.ids[prefix.markers[0] ?? 0]).toBe(3)
    expect(prefix.ids[prefix.markers[1] ?? 0]).toBe(3)
    expect(prefix.markers[0]).toBe(sepAfterInstruction + 1)
    expect(prefix.markers[1]).toBe((prefix.markers[0] ?? 0) + 40) // 1 + 39-char first option
    expect(prefix.ids.at(-1)).toBe(2)
    expect(prefix.nOptions).toBe(2)
  })

  it('re-caps option spans when the head budget overflows', () => {
    // headMaxLen 40 with two options (spans ~40 chars each): budget < 16 →
    // per = max(4, floor((40-16)/2)) = 12; every span is clamped to 12 ids.
    const longOption = 'x'.repeat(60)
    const prefix = buildQuestionPrefix(tok, { t: 'choice', ins: 'q', crit: { A: longOption, B: longOption } }, 40)
    const firstSpanStart = prefix.markers[0] ?? 0
    const secondSpanStart = prefix.markers[1] ?? 0
    expect(secondSpanStart - firstSpanStart).toBe(12)
    expect(secondSpanStart).toBeLessThan(prefix.ids.length)
  })
})

describe('sequenceWithState', () => {
  it('keeps the state head, appends the closing SEP, and reports clamp stats', () => {
    const prefix = buildQuestionPrefix(tok, { t: 'noul', ins: '异动？' }, 256)
    const state = [9, 9, 9, 9]
    const seq = sequenceWithState(prefix, state, tok, 1024)
    expect(seq.ids.slice(-4)).toEqual([9, 9, 9, 2])
    expect(seq.stateTokens).toBe(4)
    expect(seq.stateTokensUsed).toBe(4)
    expect(seq.truncated).toBe(false)
    // The markers sit before the state, so they keep their positions.
    expect(seq.markers).toEqual(prefix.markers)
  })

  it('drops state tokens past the room and refuses markers past maxLen', () => {
    const prefix = buildQuestionPrefix(tok, { t: 'noul', ins: '异动？' }, 256)
    const huge = Array.from({ length: 1500 }, (_, index) => (index % 90) + 10)
    const seq = sequenceWithState(prefix, huge, tok, 1024)
    expect(seq.ids.length).toBeLessThanOrEqual(1024)
    expect(seq.stateTokensUsed).toBeLessThan(1500)
    expect(seq.truncated).toBe(true)
    // maxLen 50 sits past the first marker but before the second → loud
    // refusal rather than a sequence silently asking about one option.
    expect(() => sequenceWithState(prefix, [9], tok, 50)).toThrow(/仅 1\/2 个选项标记放得下/)
  })
})

describe('buildNoulSequence', () => {
  it('produces a full sequence and uses the noul qtype int 2', () => {
    const seq = buildNoulSequence(tok, '页面快照：价格 ¥299', '有异动吗？', 1024, 256)
    expect(seq.ids[0]).toBe(1)
    expect(seq.ids.at(-1)).toBe(2)
    expect(seq.markers.length).toBe(2)
    expect(LAYA_QTYPE_INTS.noul).toBe(2)
  })
})

describe('softmaxRow', () => {
  it('returns a normalized distribution, stable under large logits', () => {
    const row = softmaxRow([1000, 999])
    expect(row[0]).toBeCloseTo(0.731, 2)
    expect(row.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6)
  })
})
