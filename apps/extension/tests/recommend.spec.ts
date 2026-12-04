/**
 * recommend spec: the device-adaptive decision-model recommendation —
 * engine pick per install state and GPU tier, with download suggestions.
 * @module @deepseek-ai/dsh-extension/tests/recommend
 */
import { describe, expect, it } from 'vitest'
import { recommendDecisionModel } from '../src/offscreen/ai-runtime/recommend.ts'

const models = (states: Record<string, string>) =>
  Object.entries(states).map(([id, state]) => ({ id, state }))

describe('recommendDecisionModel', () => {
  it('prefers the generative model on a real GPU when installed', () => {
    const rec = recommendDecisionModel({ webgpu: 'real' }, models({ 'chat-qwen3-06b': 'ready', 'decision-laya-mm': 'ready' }))
    expect(rec.recommendedId).toBe('chat-qwen3-06b')
    expect(rec.downloadSuggestionId).toBeUndefined()
  })

  it('recommends the Laya row when it is installed', () => {
    const rec = recommendDecisionModel({ webgpu: 'unavailable' }, models({ 'decision-laya-mm': 'ready' }))
    expect(rec.recommendedId).toBe('decision-laya-mm')
    expect(rec.downloadSuggestionId).toBeUndefined()
  })

  it('suggests the chat upgrade on a real GPU running Laya', () => {
    const rec = recommendDecisionModel({ webgpu: 'real' }, models({ 'decision-laya-mm': 'ready' }))
    expect(rec.recommendedId).toBe('decision-laya-mm')
    expect(rec.downloadSuggestionId).toBe('chat-qwen3-06b')
  })

  it('recommends a Laya download first on a CPU-only machine', () => {
    const rec = recommendDecisionModel({ webgpu: 'unavailable' }, models({}))
    expect(rec.recommendedId).toBeUndefined()
    expect(rec.downloadSuggestionId).toBe('decision-laya-mm')
  })

  it('keeps the Laya suggestion when the GPU tier is software-fallback', () => {
    const rec = recommendDecisionModel({ webgpu: 'software' }, models({}))
    expect(rec.downloadSuggestionId).toBe('decision-laya-mm')
  })
})
