// @vitest-environment jsdom
/**
 * transcript display spec: the tool-result lane of the conversation view.
 * Pins the two regressions behind "工具结果不显示": image-only tool results
 * (page_screenshot / sense_now / video_index zoom) must surface their
 * committed images, and the history poll must skip unchanged pages instead of
 * re-rendering the whole transcript every tick.
 * @module @deepseek-ai/dsh-extension/tests/transcript-display
 */
import { cleanup, render, waitFor } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createDebouncedBurst,
  historyPageSignature,
  ToolResultCard,
  toolResultImages,
  toolResultSummary,
} from '../src/sidepanel-dsh/extension-shell.tsx'
import type { BlockData } from '../src/sidepanel-dsh/extension-shell.tsx'
import { bindShellLocaleFace, installShellLocale, type ShellLocaleHost } from '../src/sidepanel-dsh/locales/index.ts'
import { rpc } from '../src/sidepanel-dsh/rpc-client.ts'
import type { RpcOutcome } from '../src/sidepanel-dsh/rpc-client.ts'

vi.mock('../src/sidepanel-dsh/rpc-client.ts', () => ({
  rpc: vi.fn(),
}))

beforeEach(() => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }))
  const ctx = new Context()
  ctx.provide('locale', new LocaleRuntime(ctx))
  void ctx.plugin((inner: ShellLocaleHost) => { installShellLocale(inner) })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  bindShellLocaleFace(undefined)
})

describe('createDebouncedBurst', () => {
  it('fires once per burst on the trailing edge', () => {
    vi.useFakeTimers()
    try {
      const fires = vi.fn()
      const burst = createDebouncedBurst(200, fires)
      burst.push()
      vi.advanceTimersByTime(150)
      burst.push()
      vi.advanceTimersByTime(150)
      expect(fires).not.toHaveBeenCalled()
      vi.advanceTimersByTime(50)
      expect(fires).toHaveBeenCalledTimes(1)
      burst.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('dispose cancels a pending fire', () => {
    vi.useFakeTimers()
    try {
      const fires = vi.fn()
      const burst = createDebouncedBurst(200, fires)
      burst.push()
      burst.dispose()
      vi.advanceTimersByTime(500)
      expect(fires).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('toolResultImages', () => {
  it('extracts image attachments with an inherited png default', () => {
    const content: BlockData[] = [
      { type: 'text', text: 'PNG screenshot (viewport)' },
      { type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png' } },
      { type: 'image', attachment: { attachmentId: 'att-2' } },
      { type: 'image' },
      { type: 'tool-result', toolCallId: 'c1' },
    ]
    expect(toolResultImages(content)).toEqual([
      { attachmentId: 'att-1', mediaType: 'image/png' },
      { attachmentId: 'att-2', mediaType: 'image/png' },
    ])
  })

  it('returns nothing for absent or image-less content', () => {
    expect(toolResultImages(undefined)).toEqual([])
    expect(toolResultImages([{ type: 'text', text: 'plain' }])).toEqual([])
  })
})

describe('historyPageSignature', () => {
  const event = (seq: number) => ({ event: { seq, type: 'turn/start', data: {} } })

  it('is stable for the same page and changes when the log appends', () => {
    const page = [event(1), event(2)]
    const same = [event(1), event(2)]
    expect(historyPageSignature('s1', page)).toBe(historyPageSignature('s1', same))
    expect(historyPageSignature('s1', page)).not.toBe(historyPageSignature('s1', [...page, event(3)]))
    expect(historyPageSignature('s1', page)).not.toBe(historyPageSignature('s2', page))
  })

  it('names the empty page distinctly', () => {
    expect(historyPageSignature('s1', [])).toBe('s1|empty')
  })
})

describe('ToolResultCard image cells', () => {
  it('fetches and renders committed images through the session-authorized read', async () => {
    vi.mocked(rpc).mockImplementation((method: string) => {
      if (method === 'session.attachment') {
        return Promise.resolve({ ok: true, value: { data: 'aGk=' } } as RpcOutcome)
      }
      return Promise.resolve({ ok: false, error: { message: 'unscripted' } } as RpcOutcome)
    })
    const { container } = render(
      <ToolResultCard
        name="page_screenshot"
        ok
        summary="(image result ×1)"
        detail=""
        images={[{ attachmentId: 'att-fetch-1', mediaType: 'image/png' }]}
        sessionId="session-main"
        onOpenDetail={vi.fn()}
      />,
    )
    await waitFor(() => { expect(container.querySelector('img.dshx-resimg')).toBeTruthy() })
    expect(container.querySelector('img.dshx-resimg')?.getAttribute('src')).toBe('data:image/png;base64,aGk=')
    // The authorized read is exactly one rpc per attachment.
    expect(vi.mocked(rpc)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(rpc)).toHaveBeenCalledWith('session.attachment', { sessionId: 'session-main', attachmentId: 'att-fetch-1' })
  })

  it('summarizes image-only results and falls back to the status word', () => {
    expect(toolResultSummary('', 1)).toContain('×1')
    expect(toolResultSummary('Button clicked', 0)).toBe('Button clicked')
    expect(toolResultSummary('', 0)).toBe('')
    const { container } = render(
      <ToolResultCard
        name="sense_now"
        ok
        summary=""
        detail=""
        images={[{ attachmentId: 'att-summary-9', mediaType: 'image/png' }]}
        sessionId="session-main"
        onOpenDetail={vi.fn()}
      />,
    )
    // The card itself falls back to the status word for '' summaries.
    expect(container.querySelector('.dshx-summary-text')?.textContent).toBe('Done')
  })
})
