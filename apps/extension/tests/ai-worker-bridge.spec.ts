/**
 * The AI worker bridge's retry policy. A crashed or timed-out worker is
 * replaced and the request tried once more — except for the CPU-bound
 * transcription, whose timeout means the machine is too slow for the job:
 * a second attempt would spend the same budget for the same answer.
 * @module ai-worker-bridge
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Bridge = typeof import('../src/offscreen/ai-runtime/worker-bridge.ts')

/** The fake worker the bridge creates: records its calls, never answers unless told to. */
interface FakeWorker {
  terminate: ReturnType<typeof vi.fn>
  postMessage: ReturnType<typeof vi.fn>
}

const created: FakeWorker[] = []
let deliver: (message: { id: number; ok?: boolean; result?: unknown; progress?: unknown }) => void = () => {}
let bridge: Bridge

beforeEach(async () => {
  vi.resetModules()
  vi.useFakeTimers()
  created.length = 0
  vi.stubGlobal('chrome', { runtime: { getURL: (path: string) => `chrome-extension://test/${path}` } })
  vi.stubGlobal('Worker', class {
    terminate = vi.fn()
    postMessage = vi.fn()
    addEventListener = vi.fn((type: string, handler: (event: { data: unknown }) => void) => {
      if (type === 'message') {
        deliver = (message) => {
          handler({ data: message })
        }
      }
    })
    constructor() {
      created.push(this)
    }
  })
  bridge = await import('../src/offscreen/ai-runtime/worker-bridge.ts')
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('transcription requests', () => {
  it('gives a timed-out transcription one attempt and names the cause', async () => {
    const pending = bridge.transcribeInWorker(new Float32Array(16), 1_000)

    const rejected = expect(pending).rejects.toThrow('本地转写超时（已运行 61 秒）：这台设备的转写速度太慢')
    await vi.advanceTimersByTimeAsync(61_000)
    await rejected

    expect(created).toHaveLength(1)
    expect(created[0]?.terminate).toHaveBeenCalledTimes(1)
    expect(created[0]?.postMessage).toHaveBeenCalledTimes(1)
  })

  it('carries the budget in the request and resolves the reply', async () => {
    const samples = new Float32Array(16)
    const pending = bridge.transcribeInWorker(samples, 5_000)
    const reply = { segments: [], processedMs: 1, truncated: false }
    deliver({ id: 1, ok: true, result: reply })

    await expect(pending).resolves.toEqual(reply)
    expect(created[0]?.postMessage).toHaveBeenCalledWith({ id: 1, kind: 'transcribe', samples, budgetMs: 5_000 })
  })
})

describe('every other request', () => {
  it('retries a timed-out OCR once on a fresh worker before failing', async () => {
    const pending = bridge.ocrInWorker(new Uint8ClampedArray(4), 1, 1)

    const rejected = expect(pending).rejects.toThrow('AI worker 请求超时（ocr，180s）')
    await vi.advanceTimersByTimeAsync(360_000)
    await rejected

    expect(created).toHaveLength(2)
    expect(created[0]?.terminate).toHaveBeenCalledTimes(1)
    expect(created[1]?.terminate).toHaveBeenCalledTimes(1)
    expect(created.map(worker => worker.postMessage.mock.calls.length)).toEqual([1, 1])
  })

  it('forwards non-terminal progress ticks and refreshes inactivity timeout without resolving early', async () => {
    const ticks: number[] = []
    const pending = bridge.warmEmbedInWorker((p) => { ticks.push(p.percent) }, 1000)

    await vi.advanceTimersByTimeAsync(200_000)
    deliver({ id: 1, progress: { percent: 45, stage: 'downloading', updatedAt: Date.now() } })
    await vi.advanceTimersByTimeAsync(300_000)
    // Total elapsed is 500s > 420s default timeout, yet progress refreshed the timer so it is still alive.
    deliver({ id: 1, ok: true, result: { warmed: true } })

    await expect(pending).resolves.toEqual({ warmed: true })
    expect(ticks).toEqual([45])
    expect(created).toHaveLength(1)
  })

  it('is a no-op for unloadModelInWorker when no worker has been spawned', async () => {
    await bridge.unloadModelInWorker('embed-e5-small')
    expect(created).toHaveLength(0)
  })

  it('keeps a shared worker alive when one call times out while another is still pending', async () => {
    const ocr = bridge.ocrInWorker(new Uint8ClampedArray(4), 1, 1)
    const warm = bridge.warmEmbedInWorker()
    const ocrRejected = expect(ocr).rejects.toThrow('AI worker 请求超时（ocr，180s）')

    // The OCR budget elapses while the warm-up is still in flight: the
    // worker must survive it (killing it wipes every warm model). The retry
    // re-queues onto the same worker and burns its second 180s budget.
    await vi.advanceTimersByTimeAsync(361_000)
    await ocrRejected
    expect(created).toHaveLength(1)
    expect(created[0]?.terminate).not.toHaveBeenCalled()

    deliver({ id: 2, ok: true, result: { warmed: true } })
    await expect(warm).resolves.toEqual({ warmed: true })
    expect(created).toHaveLength(1)
  })

  it('still discards and retries on a fresh worker when the timed-out call was the only one', async () => {
    const pending = bridge.embedSelfTestInWorker('a', 'b')
    const rejected = expect(pending).rejects.toThrow('AI worker 请求超时（embedSelfTest，240s）')
    // Attempt 1 fires at 240s and discards the wedged worker; attempt 2
    // spends its own 240s budget on the fresh one.
    await vi.advanceTimersByTimeAsync(481_000)
    await rejected
    expect(created).toHaveLength(2)
    expect(created[0]?.terminate).toHaveBeenCalledTimes(1)
    expect(created[1]?.terminate).toHaveBeenCalledTimes(1)
  })

  it('answers residency reads without spawning a worker and recycles on demand', async () => {
    await expect(bridge.aiWorkerMemoryInWorker()).resolves.toBeUndefined()
    await expect(bridge.unloadAllInWorker()).resolves.toBeUndefined()
    expect(bridge.aiWorkerBusy()).toBe(false)
    expect(created).toHaveLength(0)

    const pending = bridge.embedInWorker('q', ['p'])
    expect(bridge.aiWorkerBusy()).toBe(true)
    deliver({ id: 1, ok: true, result: { query: [], passages: [], dim: 2 } })
    await expect(pending).resolves.toEqual({ query: [], passages: [], dim: 2 })
    expect(bridge.aiWorkerBusy()).toBe(false)

    bridge.recycleAiWorker()
    expect(created[0]?.terminate).toHaveBeenCalledTimes(1)
  })
})
