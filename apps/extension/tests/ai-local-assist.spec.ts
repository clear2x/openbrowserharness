/**
 * `ai-local-assist` spec: dynamic system-prompt context gating, universal
 * OCR/visual formatters, and `tools/post-execute` auto-enhancement for large
 * `page_snapshot` and text-only `page_screenshot` failures.
 *
 * @module ai-local-assist.spec
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as nativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import {
  apply as applyAssist,
  formatDescribeOutput,
  formatOcrOutput,
  renderAiLocalContext,
} from '../src/offscreen/chrome-ai-local-assist.ts'

describe('renderAiLocalContext', () => {
  it('returns empty string when no local models are ready', () => {
    expect(renderAiLocalContext({ webgpu: 'real', readyIds: [] })).toBe('')
  })

  it('lists only ready models and gates SmolVLM2 on real WebGPU', () => {
    const withRealGpu = renderAiLocalContext({
      webgpu: 'real',
      readyIds: ['embed-e5-small', 'ocr-ppocr-mobile', 'caption-smolvlm2-256m'],
    })
    expect(withRealGpu).toContain('page_find_related')
    expect(withRealGpu).toContain('page_ocr')
    expect(withRealGpu).toContain('page_describe_image')
    expect(withRealGpu).not.toContain('Whisper-base')

    const withSoftwareGpu = renderAiLocalContext({
      webgpu: 'software',
      readyIds: ['ocr-ppocr-mobile', 'caption-smolvlm2-256m'],
    })
    expect(withSoftwareGpu).toContain('page_ocr')
    expect(withSoftwareGpu).not.toContain('page_describe_image')
  })
})

describe('visual tool output formatters', () => {
  it('formats OCR results for full viewport, cropped element, empty, and error', () => {
    expect(formatOcrOutput({ tabId: 1, lines: ['订单号 42', '总计 ¥99'] })).toContain('提取到 2 行文字')
    expect(formatOcrOutput({ tabId: 1, selector: '#chart', cropped: true, lines: ['100%'] })).toContain('元素 #chart')
    expect(formatOcrOutput({ tabId: 1, selector: '#off', cropped: false, lines: [] })).toContain('退回整视口')
    expect(formatOcrOutput({ tabId: 1, lines: [], error: '未安装' })).toContain('失败：未安装')
  })

  it('formats visual descriptions with companion OCR and degraded fallback', () => {
    const both = formatDescribeOutput({
      tabId: 2,
      caption: '一个折线图显示收入持续上升',
      ocrLines: ['Q1 120万', 'Q2 180万'],
    })
    expect(both).toContain('画面描述：一个折线图显示收入持续上升')
    expect(both).toContain('同画面提取文字（2 行）')

    const degraded = formatDescribeOutput({
      tabId: 2,
      degradedReason: '当前设备无真实 WebGPU，已自动降级为本地 OCR 文字提取。',
      ocrLines: ['价格 ¥88'],
    })
    expect(degraded).toContain('自动降级为本地 OCR')
    expect(degraded).toContain('价格 ¥88')
  })
})

/** Successful canonical tool result carrying a JSON value. */
function successResult(value: Record<string, unknown>): ToolExecutionResult {
  return { isError: false, value: value as never, content: [] }
}

/** Failed canonical tool result carrying the model-facing message. */
function failureResult(message: string): ToolExecutionResult {
  return { isError: true, error: { message }, content: [] }
}

describe('tools/post-execute auto-enhancement', () => {
  async function mountAssist(readyIds: string[], webgpu: 'real' | 'unavailable' = 'real'): Promise<{
    ctx: Context
    runPostExecute: (name: string, result: ToolExecutionResult) => Promise<PostToolDecision>
  }> {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(nativeToolExecutor)
    ctx.provide('browser')
    ctx.set('browser', {
      provider: {
        screenshot: async () => ({ data: new Uint8Array(), mediaType: 'image/png' as const, width: 1, height: 1 }),
        evaluate: async () => null,
      },
    } as never)
    ctx.provide('aiLocal')
    ctx.set('aiLocal', {
      readySnapshot: () => ({ webgpu, readyIds }),
      probe: async () => ({ webgpu, geminiNano: 'unsupported' as const, at: Date.now() }),
      recordUsage: async () => undefined,
      markReadyFromUse: async () => undefined,
    } as never)
    await ctx.plugin({ name: 'chrome-ai-local-assist', inject: ['tools', 'browser', 'systemPrompt', 'aiLocal'], apply: applyAssist }, { snapshotHintThreshold: 60 })
    const acceptUnchanged = (): Promise<PostToolDecision> => Promise.resolve({ kind: 'accept' })
    const runPostExecute = async (toolName: string, result: ToolExecutionResult): Promise<PostToolDecision> => {
      const exec = { name: toolName } as ToolExecution
      return await ctx.waterfall('tools/post-execute', exec, result, acceptUnchanged)
    }
    return { ctx, runPostExecute }
  }

  it('nudges page_find_related when page_snapshot is large and e5-small is ready', async () => {
    const { ctx, runPostExecute } = await mountAssist(['embed-e5-small'])
    try {
      const small = await runPostExecute('page_snapshot', successResult({ elements: Array.from({ length: 12 }, (_, i) => ({ index: i })) }))
      expect(small.kind === 'accept' ? small.additionalContexts : undefined).toBeUndefined()

      const large = await runPostExecute('page_snapshot', successResult({ elements: Array.from({ length: 85 }, (_, i) => ({ index: i })) }))
      expect(large.kind).toBe('accept')
      const contexts = large.kind === 'accept' ? large.additionalContexts : undefined
      expect(contexts).toHaveLength(1)
      expect(JSON.stringify(contexts?.[0])).toContain('page_find_related')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('guides text-only models to page_ocr / page_describe_image when page_screenshot fails on image input', async () => {
    const { ctx, runPostExecute } = await mountAssist(['ocr-ppocr-mobile', 'caption-smolvlm2-256m'], 'real')
    try {
      const decision = await runPostExecute('page_screenshot', failureResult('current model does not support image input'))
      expect(decision.kind).toBe('accept')
      const contexts = decision.kind === 'accept' ? decision.additionalContexts : undefined
      expect(contexts).toHaveLength(1)
      const text = JSON.stringify(contexts?.[0])
      expect(text).toContain('page_ocr')
      expect(text).toContain('page_describe_image')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('registers page_ocr, page_describe_image, and dynamic chrome:ai-local system prompt context', async () => {
    const { ctx } = await mountAssist(['embed-e5-small', 'ocr-ppocr-mobile'], 'unavailable')
    try {
      expect(ctx.tools.get('page_ocr')).toBeDefined()
      expect(ctx.tools.get('page_describe_image')).toBeDefined()
      const assembled = await ctx.systemPrompt.assemble({})
      const localContext = assembled.contexts.find(entry => entry.name === 'chrome:ai-local')?.text ?? ''
      expect(localContext).toContain('page_find_related')
      expect(localContext).toContain('page_ocr')
      expect(localContext).not.toContain('page_describe_image')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
