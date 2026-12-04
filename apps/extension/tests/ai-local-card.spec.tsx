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

  it('renders the residency section and releases all memory on demand', async () => {
    vi.mocked(rpc).mockImplementation((method: string) => {
      if (method === 'aiLocal.catalog') {
        return Promise.resolve({
          ok: true,
          value: {
            device: { webgpu: 'real', geminiNano: 'unsupported', at: 1 },
            models: [
              {
                id: 'decision-laya-mm',
                label: 'Laya 决策 (mmBERT·int4)',
                purposeZh: '哨兵决策',
                declaredBytes: 510_928_694,
                minDevice: 'any',
                planned: false,
                state: 'ready',
              },
            ],
          },
        })
      }
      if (method === 'aiLocal.usage') {
        return Promise.resolve({ ok: true, value: { entries: [] } })
      }
      if (method === 'aiLocal.memory') {
        return Promise.resolve({
          ok: true,
          value: {
            budgetBytes: 1_610_612_736,
            idleUnloadMs: 300_000,
            totalResidentBytes: 510_928_694,
            workerBootAt: Date.now(),
            models: [
              { id: 'decision-laya-mm', resident: true, bytes: 510_928_694, lastUsedAt: Date.now() },
              { id: 'embed-e5-small', resident: false, bytes: 0 },
            ],
          },
        })
      }
      if (method === 'aiLocal.releaseMemory') {
        return Promise.resolve({ ok: true, value: { ok: true, recycled: true } })
      }
      if (method === 'aiLocal.releaseModel') {
        return Promise.resolve({ ok: true, value: { ok: true, released: true } })
      }
      return Promise.resolve({ ok: false, error: { message: 'unexpected' } })
    })

    const { container } = render(<AiLocalCard />)
    expect(await screen.findByText(/驻留 487MB \/ 预算 1536MB/)).toBeDefined()
    // The resident decision row shows its size and freshness; the idle row is hidden.
    expect(container.textContent).toContain('Laya 决策 (mmBERT·int4)')
    expect(container.textContent).toContain('驻留中')
    expect(container.textContent).not.toContain('multilingual-e5-small')
    // The model's own card carries the residency chip and a per-model release.
    const chip = screen.getByText('驻留中 487MB')
    expect(chip.closest('[data-model-id="decision-laya-mm"]')).not.toBeNull()

    fireEvent.click(screen.getAllByRole('button', { name: '释放' })[0] as HTMLElement)
    await waitFor(() => {
      expect(vi.mocked(rpc)).toHaveBeenCalledWith('aiLocal.releaseModel', { id: 'decision-laya-mm' }, 60_000)
    })

    fireEvent.click(screen.getByRole('button', { name: '全部释放' }))
    await waitFor(() => {
      expect(vi.mocked(rpc)).toHaveBeenCalledWith('aiLocal.releaseMemory', {}, 150_000)
    })
    expect(await screen.findByText('已全部释放')).toBeDefined()
  })
})
