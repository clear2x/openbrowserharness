// @vitest-environment jsdom
/**
 * `AiLocalCard` spec: live download progress bar from backend catalog
 * (surviving panel reopen), inline self-test verification, two-step per-model
 * removal, and force-reconcile refresh.
 *
 * @module ai-local-card.spec
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { AiLocalCard } from '../src/sidepanel-dsh/ai-local-card.tsx'
import { rpc } from '../src/sidepanel-dsh/rpc-client.ts'

vi.mock('../src/sidepanel-dsh/rpc-client.ts', () => ({
  rpc: vi.fn(),
}))

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('AiLocalCard', () => {
  it('renders live progress bar from catalog state even when download started before mount', async () => {
    vi.mocked(rpc).mockImplementation((method: string) => {
      if (method === 'aiLocal.catalog') {
        return Promise.resolve({
          ok: true,
          value: {
            device: { webgpu: 'real', geminiNano: 'unsupported', at: 1 },
            models: [
              {
                id: 'embed-e5-small',
                label: 'multilingual-e5-small 嵌入',
                purposeZh: '语义定位',
                declaredBytes: 113 * 1024 * 1024,
                minDevice: 'any',
                planned: false,
                state: 'downloading',
                progress: {
                  percent: 42,
                  loadedBytes: 47_500_000,
                  totalBytes: 113 * 1024 * 1024,
                  file: 'model_quantized.onnx',
                  stage: 'downloading',
                  updatedAt: Date.now(),
                },
              },
            ],
          },
        })
      }
      if (method === 'aiLocal.usage') {
        return Promise.resolve({ ok: true, value: { entries: [] } })
      }
      return Promise.resolve({ ok: false, error: { message: 'unexpected' } })
    })

    render(<AiLocalCard />)
    const bar = await screen.findByRole('progressbar')
    expect(bar.getAttribute('aria-valuenow')).toBe('42')
    expect(screen.getByText('下载中 42%')).toBeDefined()
    expect(screen.getByText(/model_quantized\.onnx/)).toBeDefined()
  })

  it('supports self-test, two-step removal, and reconcile refresh on ready models', async () => {
    let removed = false
    vi.mocked(rpc).mockImplementation((method: string, payload: unknown) => {
      if (method === 'aiLocal.catalog') {
        return Promise.resolve({
          ok: true,
          value: {
            device: { webgpu: 'real', geminiNano: 'unsupported', at: 1 },
            models: [
              {
                id: 'ocr-ppocr-mobile',
                label: 'PaddleOCR 移动版 识别',
                purposeZh: 'OCR',
                declaredBytes: 16 * 1024 * 1024,
                minDevice: 'any',
                planned: false,
                state: removed ? 'unavailable' : 'ready',
              },
            ],
          },
        })
      }
      if (method === 'aiLocal.usage') {
        return Promise.resolve({ ok: true, value: { entries: [] } })
      }
      if (method === 'aiLocal.selfTest') {
        expect(payload).toEqual({ id: 'ocr-ppocr-mobile' })
        return Promise.resolve({ ok: true, value: { ok: true, lines: ['字幕测试 00:42'] } })
      }
      if (method === 'aiLocal.remove') {
        expect(payload).toEqual({ id: 'ocr-ppocr-mobile' })
        removed = true
        return Promise.resolve({ ok: true, value: { ok: true } })
      }
      return Promise.resolve({ ok: false, error: { message: 'unexpected' } })
    })

    const { container } = render(<AiLocalCard />)
    const row = await waitFor(() => {
      const el = container.querySelector('[data-model-id="ocr-ppocr-mobile"]')
      expect(el).not.toBeNull()
      return el as HTMLElement
    })

    // Self-test runs and displays inline pass result.
    fireEvent.click(within(row).getByRole('button', { name: '自测' }))
    expect(await within(row).findByText(/自测通过：字幕测试 00:42/)).toBeDefined()

    // Two-step removal: first click arms confirmation, second click executes removal.
    fireEvent.click(within(row).getByRole('button', { name: '删除' }))
    expect(vi.mocked(rpc)).not.toHaveBeenCalledWith('aiLocal.remove', expect.anything(), expect.anything())
    fireEvent.click(within(row).getByRole('button', { name: '确认删除' }))
    await waitFor(() => {
      expect(within(row).getByRole('button', { name: '下载' })).toBeDefined()
    })

    // Explicit refresh passes `{ reconcile: true }`.
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    await waitFor(() => {
      expect(vi.mocked(rpc)).toHaveBeenCalledWith('aiLocal.catalog', { reconcile: true }, 15_000)
    })
  })
})
