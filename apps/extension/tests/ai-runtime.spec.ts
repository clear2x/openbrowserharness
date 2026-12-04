/**
 * The on-device AI runtime substrate: the device-tier mapping matrix, the
 * catalog's hard size ceiling, the manager's lifecycle-state machine
 * over a memory fs double, the residency-eviction policy, and the streaming
 * artifact installer. The real probes (GPU adapter, LanguageModel) are
 * exercised by the on-device probe; these specs pin the decision logic.
 *
 * @module ai-runtime.spec
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AI_LOCAL_CATALOG, assertCatalogWithinBudget, MAX_MODEL_BYTES } from '../src/offscreen/ai-runtime/catalog.ts'
import { asrNextWindowFits, planAsrCuts } from '../src/offscreen/ai-runtime/asr-pacing.ts'
import { describeDeviceEnvironment, probeDeviceEnvironment, webgpuCapable } from '../src/offscreen/ai-runtime/device.ts'
import { installModel, ModelDownloadError } from '../src/offscreen/ai-runtime/models.ts'
import { planEvictions } from '../src/offscreen/ai-runtime/memory-policy.ts'
import { AiLocalManager } from '../src/offscreen/ai-runtime/manager.ts'
import { FileProgressTracker } from '../src/offscreen/ai-runtime/progress.ts'
import { AiLocalError } from '../src/offscreen/ai-runtime/types.ts'
import type { AiLocalModelSpec } from '../src/offscreen/ai-runtime/catalog.ts'
import type { AiLocalWorkerMemoryStatus, AiLocalWorkerResident, DeviceProbe } from '../src/offscreen/ai-runtime/types.ts'

describe('describeDeviceEnvironment', () => {
  it('maps a real adapter to the real GPU tier and Nano availability verbatim', () => {
    expect(describeDeviceEnvironment({ webgpuAdapter: 'real', nanoAvailability: 'available' })).toEqual({
      webgpu: 'real',
      geminiNano: 'ready',
    })
  })

  it('maps the SwiftShader fallback to the software tier, not real', () => {
    expect(describeDeviceEnvironment({ webgpuAdapter: 'software', nanoAvailability: 'downloadable' })).toEqual({
      webgpu: 'software',
      geminiNano: 'downloadable',
    })
  })

  it('maps downloading Nano to downloadable and unavailable Nano verbatim', () => {
    expect(describeDeviceEnvironment({ webgpuAdapter: 'real', nanoAvailability: 'downloading' }).geminiNano).toBe('downloadable')
    expect(describeDeviceEnvironment({ webgpuAdapter: 'real', nanoAvailability: 'unavailable' }).geminiNano).toBe('unavailable')
  })

  it('maps missing globals to unavailable / unsupported', () => {
    expect(describeDeviceEnvironment({ webgpuAdapter: null, nanoAvailability: null })).toEqual({
      webgpu: 'unavailable',
      geminiNano: 'unsupported',
    })
  })

  it('gates webgpu models on a real adapter only', () => {
    expect(webgpuCapable({ webgpu: 'real', geminiNano: 'unsupported' })).toBe(true)
    expect(webgpuCapable({ webgpu: 'software', geminiNano: 'unsupported' })).toBe(false)
    expect(webgpuCapable({ webgpu: 'unavailable', geminiNano: 'unsupported' })).toBe(false)
  })
})

describe('probeDeviceEnvironment', () => {
  it('reports an honest tier set on a WebGPU-less Node runtime', async () => {
    // Node has neither navigator.gpu nor LanguageModel: the probe degrades
    // both instead of throwing.
    const probe = await probeDeviceEnvironment()
    expect(probe.webgpu).toBe('unavailable')
    expect(probe.geminiNano).toBe('unsupported')
  })
})

describe('catalog', () => {
  it('keeps every shipped entry inside the 1 GiB ceiling', () => {
    expect(() => { assertCatalogWithinBudget(AI_LOCAL_CATALOG) }).not.toThrow()
    for (const spec of AI_LOCAL_CATALOG) {
      expect(spec.declaredBytes).toBeGreaterThan(0)
      expect(spec.declaredBytes).toBeLessThanOrEqual(MAX_MODEL_BYTES)
    }
  })

  it('ships every entry except the landed rows as a roadmap row', () => {
    const landed = new Set(['ocr-ppocr-mobile', 'caption-smolvlm2-256m', 'asr-whisper-base', 'embed-e5-small', 'decision-laya-mm', 'chat-qwen3-06b'])
    for (const spec of AI_LOCAL_CATALOG) {
      expect(spec.planned).toBe(!landed.has(spec.id))
    }
  })

  it('rejects a catalog that breaks the size ceiling or repeats an id', () => {
    const over: AiLocalModelSpec[] = [{
      id: 'huge', label: 'huge', task: 'embedding', purposeZh: 'x',
      declaredBytes: MAX_MODEL_BYTES + 1, minDevice: 'any', planned: false,
    }]
    expect(() => { assertCatalogWithinBudget(over) }).toThrow(AiLocalError)
    expect(() => { assertCatalogWithinBudget(over) }).toThrow(/1GB/)
    const fine: AiLocalModelSpec[] = [{ ...over[0]!, declaredBytes: 1024 }]
    const dup: AiLocalModelSpec[] = [fine[0]!, { ...fine[0]! }]
    expect(() => { assertCatalogWithinBudget(dup) }).toThrow(/重复/)
  })
})

/** A memory fs double over the manager's narrow seam. */
class MemoryFs {
  readonly files = new Map<string, string>()
  broken = false

  async resolve(path: string): Promise<{ path: string }> {
    if (this.broken) throw new Error('fs broken')
    return { path }
  }

  async readText(target: { path: string }): Promise<string> {
    const content = this.files.get(target.path)
    if (content === undefined) throw new Error(`not found: ${target.path}`)
    return content
  }

  async writeText(target: { path: string }, content: string): Promise<undefined> {
    this.files.set(target.path, content)
    return undefined
  }

  async deleteFile(target: { path: string }): Promise<undefined> {
    this.files.delete(target.path)
    return undefined
  }
}

const PROBE: DeviceProbe = { webgpu: 'real', geminiNano: 'ready' }

describe('AiLocalManager', () => {
  const testCatalog: AiLocalModelSpec[] = [{
    id: 'm1',
    label: 'M1',
    task: 'embedding',
    purposeZh: 'test',
    declaredBytes: 1024,
    minDevice: 'any',
    planned: false,
  }, {
    id: 'p1',
    label: 'P1',
    task: 'ocr',
    purposeZh: 'test',
    declaredBytes: 1024,
    minDevice: 'any',
    planned: true,
  }]

  function makeManager(probeFn: () => Promise<DeviceProbe> = async () => PROBE): {
    manager: AiLocalManager
    fs: MemoryFs
  } {
    const fs = new MemoryFs()
    return { manager: new AiLocalManager(new Context(), fs, probeFn, testCatalog), fs }
  }

  it('reports planned rows as unavailable and keeps them out of the state file', async () => {
    const { manager } = makeManager()
    const view = await manager.catalog()
    expect(view.models.every(row => row.state === 'unavailable')).toBe(true)
    expect(view.device.webgpu).toBe(PROBE.webgpu)
    expect(view.device.geminiNano).toBe(PROBE.geminiNano)
    expect(typeof view.device.at).toBe('number')
    await expect(manager.markReady('p1', 100)).rejects.toThrow(/尚未开放下载/)
    await expect(manager.removeModel('nope')).rejects.toThrow(/未知模型/)
  })

  it('persists a ready row and clears it on remove', async () => {
    const { manager, fs } = makeManager()
    await manager.markReady('m1', 2048)
    const ready = await manager.catalog()
    const m1 = ready.models.find(row => row.id === 'm1')
    expect(m1).toEqual(expect.objectContaining({ state: 'ready', sizeBytes: 2048 }))
    expect(ready.models.find(row => row.id === 'p1')).toEqual(expect.objectContaining({ state: 'unavailable', planned: true }))
    const persisted = JSON.parse(fs.files.get('ai-local/state.json')!) as { models: Record<string, unknown> }
    expect(Object.keys(persisted.models)).toEqual(['m1'])
    await manager.removeModel('m1')
    const view = await manager.catalog()
    expect(view.models[0]!.state).toBe('unavailable')
  })

  it('rejects a measured size beyond the ceiling and a failed row survives a re-read', async () => {
    const { manager } = makeManager()
    await expect(manager.markReady('m1', MAX_MODEL_BYTES + 1)).rejects.toThrow(/1GB/)
    await manager.markFailed('m1', '磁盘满')
    const view = await manager.catalog()
    expect(view.models[0]!.state).toBe('failed')
    expect(view.models[0]!.error).toBe('磁盘满')
  })

  it('caches the device probe within its TTL', async () => {
    const probeFn = vi.fn(async () => PROBE)
    const { manager } = makeManager(probeFn)
    await manager.probe()
    await manager.probe()
    expect(probeFn).toHaveBeenCalledTimes(1)
  })

  it('keeps a usage ledger: newest first, capped, ts stamped, readable', async () => {
    const { manager, fs } = makeManager()
    await manager.recordUsage({ capability: 'ocr', model: 'PP-OCRv4-mobile', durationMs: 120, detail: '字幕测试' })
    await manager.recordUsage({ capability: 'embed', model: 'e5-small', durationMs: 80, detail: 'top8/40' })
    const { entries } = await manager.usage()
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({ capability: 'embed' })
    expect(typeof entries[0]?.ts).toBe('number')
    expect(entries[1]).toEqual(expect.objectContaining({ capability: 'ocr' }))
    expect((JSON.parse(fs.files.get('ai-local/usage.json') ?? 'null') as { entries: unknown[] }).entries).toHaveLength(2)
  })

  it('caps the usage ledger at 50 rows', async () => {
    const { manager, fs } = makeManager()
    for (let index = 0; index < 55; index += 1) {
      await manager.recordUsage({ capability: 'ocr', model: 'm', durationMs: 1, detail: String(index) })
    }
    const { entries } = await manager.usage()
    expect(entries).toHaveLength(50)
    expect((JSON.parse(fs.files.get('ai-local/usage.json') ?? 'null') as { entries: unknown[] }).entries).toHaveLength(50)
  })

  it('survives ledger write failures invisibly', async () => {
    const { manager, fs } = makeManager()
    fs.broken = true
    await expect(manager.recordUsage({ capability: 'ocr', model: 'm', durationMs: 1, detail: 'x' })).resolves.toBeUndefined()
    const { entries } = await manager.usage()
    expect(entries).toHaveLength(0)
  })
})

describe('local transcription pacing (批280-F)', () => {
  const rate = 16_000

  /** A loud tone with one near-silent dip at `dipS` — a pause between words. */
  const tone = (seconds: number, dipS: number): Float32Array => {
    const samples = new Float32Array(Math.round(seconds * rate))
    for (let index = 0; index < samples.length; index += 1) {
      const time = index / rate
      samples[index] = Math.abs(time - dipS) < 0.05 ? 0.001 : Math.abs(Math.sin(2 * Math.PI * 220 * time)) * 0.5
    }
    return samples
  }

  it('cuts every window at the quietest moment near its nominal position', () => {
    const cuts = planAsrCuts(tone(200, 61.5), rate)

    expect(cuts).toHaveLength(3)
    const first = (cuts[0] ?? 0) / rate
    expect(first).toBeGreaterThan(61.4)
    expect(first).toBeLessThan(61.6)
    for (const [position, nominal] of [[1, 120], [2, 180]] as const) {
      const at = (cuts[position] ?? 0) / rate
      expect(Math.abs(at - nominal)).toBeLessThanOrEqual(3.01)
    }
    expect(cuts).toEqual([...cuts].sort((a, b) => a - b))
  })

  it('keeps a short remainder with the window before it and leaves short audio whole', () => {
    expect(planAsrCuts(tone(69, 0), rate)).toHaveLength(0)
    expect(planAsrCuts(tone(61, 0), rate)).toHaveLength(0)
    expect(planAsrCuts(tone(75, 0), rate)).toHaveLength(1)
    expect(planAsrCuts(new Float32Array(0), rate)).toHaveLength(0)
  })

  it('projects the next window from the measured rate', () => {
    const windowMs = 60_000
    // 60 s of audio in 25 s: the next window ends at 50 s, well inside the budget.
    expect(asrNextWindowFits({ processedMs: 60_000, remainingMs: 349_000, elapsedMs: 25_000, budgetMs: 300_000, windowMs })).toBe(true)
    // 60 s of audio per 100 s: after two windows the third ends exactly at the budget.
    expect(asrNextWindowFits({ processedMs: 120_000, remainingMs: 289_000, elapsedMs: 200_000, budgetMs: 300_000, windowMs })).toBe(true)
    // …and the fourth would end at 400 s: stop here with three windows done.
    expect(asrNextWindowFits({ processedMs: 180_000, remainingMs: 229_000, elapsedMs: 300_000, budgetMs: 300_000, windowMs })).toBe(false)
    // A short tail costs less than a window: 40 s of audio in 40 s, 20 s left, 40 s of budget.
    expect(asrNextWindowFits({ processedMs: 40_000, remainingMs: 20_000, elapsedMs: 40_000, budgetMs: 80_000, windowMs })).toBe(true)
    // Nothing left means no next window.
    expect(asrNextWindowFits({ processedMs: 409_000, remainingMs: 0, elapsedMs: 170_000, budgetMs: 300_000, windowMs })).toBe(false)
  })
})

describe('FileProgressTracker', () => {
  it('folds multi-file transformers progress monotonically and marks loading stage', () => {
    const tracker = new FileProgressTracker(100)
    const p1 = tracker.onTransformersEvent({ status: 'progress', file: 'onnx/model.onnx', loaded: 30, total: 80 })
    expect(p1?.percent).toBe(30)
    expect(p1?.file).toBe('model.onnx')
    expect(p1?.stage).toBe('downloading')

    const p2 = tracker.onTransformersEvent({ status: 'progress', file: 'tokenizer.json', loaded: 20, total: 20 })
    expect(p2?.percent).toBe(50)
    expect(p2?.loadedBytes).toBe(50)

    // Starting a tiny new file must never reduce peak percentage.
    const p3 = tracker.onTransformersEvent({ status: 'initiate', file: 'config.json' })
    expect(p3?.percent).toBe(50)

    const loading = tracker.onTransformersEvent({ status: 'ready' })
    expect(loading?.stage).toBe('loading')
    expect(loading?.percent).toBe(99)
  })
})

describe('AiLocalManager cache reconciliation & per-model removal', () => {
  it('reconciles transformers cache truth (demotes stale ready, promotes cached model) and removes one model without wiping siblings', async () => {
    const fs = new MemoryFs()
    const cachedSet = new Set<string>(['caption-smolvlm2-256m'])
    const removedCalls: string[] = []
    const cacheInspector = {
      has: async (id: string) => cachedSet.has(id),
      remove: async (id: string) => {
        removedCalls.push(id)
        cachedSet.delete(id)
        return 1
      },
    }
    const emptyBytes = {
      put: async () => undefined,
      get: async () => undefined,
      exists: async () => false,
      remove: async () => undefined,
    }
    const manager = new AiLocalManager(new Context(), fs, async () => PROBE, AI_LOCAL_CATALOG, emptyBytes, cacheInspector)
    // Seed a stale ready row for embed-e5-small (not in cache) while caption is actually cached.
    await manager.markReady('embed-e5-small', 1000)

    const view = await manager.catalog({ reconcile: true })
    const embed = view.models.find(m => m.id === 'embed-e5-small')
    const caption = view.models.find(m => m.id === 'caption-smolvlm2-256m')
    expect(embed?.state).toBe('unavailable')
    expect(caption?.state).toBe('ready')
    expect(manager.readySnapshot().readyIds).toEqual(['caption-smolvlm2-256m'])

    // Now mark asr ready & cached too, then remove ONLY caption: asr must survive!
    cachedSet.add('asr-whisper-base')
    await manager.markReady('asr-whisper-base', 2000)
    await manager.removeModel('caption-smolvlm2-256m')
    expect(removedCalls).toEqual(['caption-smolvlm2-256m'])
    const after = await manager.catalog({ reconcile: true })
    expect(after.models.find(m => m.id === 'caption-smolvlm2-256m')?.state).toBe('unavailable')
    expect(after.models.find(m => m.id === 'asr-whisper-base')?.state).toBe('ready')
  })
})

describe('residency eviction policy (planEvictions)', () => {
  const CONFIG = { idleUnloadMs: 300_000, residentBudgetBytes: 1_000, checkIntervalMs: 30_000 }
  const residentOf = (modelId: string, bytes: number, lastUsedAt: number): AiLocalWorkerResident => ({
    modelId,
    bytes,
    loadedAt: lastUsedAt - 1_000,
    lastUsedAt,
  })

  it('unloads stacks idle past the span, oldest use first', () => {
    const now = 1_000_000
    const plan = planEvictions(
      [residentOf('hot', 400, now - 10_000), residentOf('cold', 300, now - 400_000), residentOf('warm', 300, now - 100_000)],
      CONFIG,
      now,
    )
    expect(plan).toEqual([{ modelId: 'cold', reason: 'idle' }])
  })

  it('evicts least-recently-used stacks until the total fits the budget', () => {
    const now = 1_000_000
    // All fresh; total 1200 > budget 700 → the two oldest-use stacks leave,
    // and the sweep stops once the remaining 400 fits.
    const plan = planEvictions(
      [residentOf('a', 400, now - 300_000), residentOf('b', 400, now - 200_000), residentOf('c', 400, now - 10_000)],
      { ...CONFIG, residentBudgetBytes: 700 },
      now,
    )
    expect(plan).toEqual([
      { modelId: 'a', reason: 'budget' },
      { modelId: 'b', reason: 'budget' },
    ])
  })

  it('never evicts a fitting most-recently-used stack, even when it is the only resident', () => {
    const now = 1_000_000
    const plan = planEvictions([residentOf('only', 900, now - 10_000)], CONFIG, now)
    expect(plan).toEqual([])
  })

  it('evicts even the newest stack when it alone cannot fit the budget', () => {
    const now = 1_000_000
    const plan = planEvictions([residentOf('huge', 2_000, now - 10_000)], CONFIG, now)
    expect(plan).toEqual([{ modelId: 'huge', reason: 'budget' }])
  })
})

/** A streaming store double: chunks land here, close/abort outcomes recorded. */
class WriterStore {
  readonly written = new Map<string, number>()
  readonly closed: string[] = []
  readonly aborted: string[] = []
  failAbort = false

  async put(path: string[], data: Uint8Array): Promise<void> {
    this.written.set(path.join('/'), data.byteLength)
    this.closed.push(path.join('/'))
  }

  async get(path: string[]): Promise<Uint8Array | undefined> {
    const key = path.join('/')
    return this.written.has(key) ? new Uint8Array(this.written.get(key)!) : undefined
  }

  /** Open one sink; fields are captured up front so no closure aliases `this`. */
  readonly writer = (path: string[]): Promise<{
    write: (chunk: Uint8Array) => Promise<void>
    close: () => Promise<number>
    abort: () => Promise<void>
  }> => {
    const key = path.join('/')
    let total = 0
    const { written, closed, aborted, failAbort } = this
    return Promise.resolve({
      async write(chunk: Uint8Array) {
        total += chunk.byteLength
        written.set(key, total)
      },
      async close() {
        closed.push(key)
        return total
      },
      async abort() {
        if (failAbort) throw new Error('abort refused')
        aborted.push(key)
        written.delete(key)
      },
    })
  }
}

/** One chunked stubbed network body. */
function bodyOf(chunks: Uint8Array[]): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  }))
}

/** Stub the global fetch; returns the mock for call assertions. */
function stubFetch(impl: (url: string | URL | Request) => Promise<Response>): ReturnType<typeof vi.fn> {
  const mock = vi.fn(impl)
  vi.stubGlobal('fetch', mock)
  return mock
}

/** Drop every global stub (the streaming describe's afterEach). */
function unstubFetch(): void {
  vi.unstubAllGlobals()
}

describe('streaming artifact install', () => {
  const SPEC = {
    modelId: 'm',
    origin: 'https://direct.example',
    mirrorOrigin: 'https://mirror.example',
    files: [
      { name: 'a.bin', remotePath: '/m/a.bin', bytes: 10 },
    ],
  }

  afterEach(() => {
    unstubFetch()
  })

  it('streams chunks straight into the store writer and skips the accumulate put', async () => {
    const fetchMock = stubFetch(async () => bodyOf([new Uint8Array(4), new Uint8Array(6)]))
    const store = new WriterStore()
    const total = await installModel(SPEC, store, () => undefined)
    expect(total).toBe(10)
    expect(fetchMock).toHaveBeenCalledWith('https://direct.example/m/a.bin')
    expect(store.written.get('m/a.bin')).toBe(10)
    expect(store.closed).toContain('m/a.bin')
    expect(store.aborted).toEqual([])
  })

  it('aborts the writer and fails loud on a size mismatch', async () => {
    stubFetch(async () => bodyOf([new Uint8Array(4)]))
    const store = new WriterStore()
    await expect(installModel(SPEC, store, () => undefined)).rejects.toThrow(ModelDownloadError)
    expect(store.aborted).toEqual(['m/a.bin'])
    expect(store.written.has('m/a.bin')).toBe(false)
  })

  it('falls back to the mirror when the direct origin fails mid-stream', async () => {
    const fetchMock = stubFetch(async (url) => {
      if (String(url).startsWith('https://direct.example')) throw new Error('conn reset')
      return bodyOf([new Uint8Array(10)])
    })
    const store = new WriterStore()
    const total = await installModel(SPEC, store, () => undefined)
    expect(total).toBe(10)
    expect(fetchMock).toHaveBeenCalledWith('https://mirror.example/m/a.bin')
    expect(store.aborted).toEqual(['m/a.bin'])
    expect(store.written.get('m/a.bin')).toBe(10)
  })

  it('keeps the accumulate-put path for stores without a writer', async () => {
    stubFetch(async () => bodyOf([new Uint8Array(4), new Uint8Array(6)]))
    const puts: string[] = []
    const store = {
      put: async (path: string[], data: Uint8Array) => { puts.push(`${path.join('/')}=${String(data.byteLength)}`) },
      get: async () => undefined,
    }
    const total = await installModel(SPEC, store, () => undefined)
    expect(total).toBe(10)
    expect(puts).toContain('m/a.bin=10')
  })
})

describe('AiLocalManager memory watchdog', () => {
  /** The watchdog tests' two-row catalog (embedding + ocr for ledger mapping). */
  const WATCHDOG_CATALOG: AiLocalModelSpec[] = [
    { id: 'm1', label: 'M1', task: 'embedding', purposeZh: 'test', declaredBytes: 1024, minDevice: 'any', planned: false },
    { id: 'p1', label: 'P1', task: 'ocr', purposeZh: 'test', declaredBytes: 1024, minDevice: 'any', planned: false },
  ]

  /** A local manager over the shared fs double with an injected worker ledger. */
  function watchdogManager(status: AiLocalWorkerMemoryStatus | undefined, policy?: { residentBudgetBytes?: number }): AiLocalManager {
    return new AiLocalManager(new Context(), new MemoryFs(), async () => PROBE, WATCHDOG_CATALOG, undefined, undefined, {
      idleUnloadMs: 300_000,
      residentBudgetBytes: policy?.residentBudgetBytes ?? 450_000_000,
      checkIntervalMs: 30_000,
      statusFn: async () => status,
    })
  }

  it('rejects a watchdog policy below the validated floors', () => {
    const invalid = (policy: Record<string, number>): AiLocalManager =>
      new AiLocalManager(new Context(), new MemoryFs(), async () => PROBE, WATCHDOG_CATALOG, undefined, undefined, policy)
    expect(() => invalid({ idleUnloadMs: 1_000 })).toThrow(/30000ms/)
    expect(() => invalid({ residentBudgetBytes: 1024 })).toThrow(/256MiB/)
    expect(() => invalid({ checkIntervalMs: 100 })).toThrow(/10000ms/)
  })

  it('is a no-op sweep when no AI worker is live', async () => {
    const manager = watchdogManager(undefined)
    const outcome = await manager.evictOnce()
    expect(outcome.evicted).toEqual([])
  })

  it('unloads an idle-over stack and records why in the ledger', async () => {
    const now = 1_000_000
    const status: AiLocalWorkerMemoryStatus = {
      bootAt: now - 500_000,
      now,
      models: [
        { modelId: 'm1', bytes: 400_000_000, loadedAt: now - 400_000, lastUsedAt: now - 400_000 },
        { modelId: 'p1', bytes: 300_000_000, loadedAt: now - 60_000, lastUsedAt: now - 60_000 },
      ],
    }
    const manager = watchdogManager(status)
    const outcome = await manager.evictOnce(now)
    // m1 is idle past 300s; p1 is fresh and the remaining total fits the budget.
    expect(outcome.evicted).toEqual([{ modelId: 'm1', reason: 'idle' }])
    const { entries } = await manager.usage()
    expect(entries.map(entry => entry.model)).toEqual(['m1'])
    expect(entries[0]?.detail).toBe('内存回收：空闲超时自动卸载')
    expect(entries[0]?.capability).toBe('embed')
  })

  it('evicts least-recently-used stacks while the total breaks the budget', async () => {
    const now = 1_000_000
    const status: AiLocalWorkerMemoryStatus = {
      bootAt: now - 500_000,
      now,
      models: [
        { modelId: 'm1', bytes: 400_000_000, loadedAt: now - 10_000, lastUsedAt: now - 10_000 },
        { modelId: 'p1', bytes: 300_000_000, loadedAt: now - 60_000, lastUsedAt: now - 60_000 },
      ],
    }
    // Total 700MB > 450MB budget: the older p1 leaves, then m1 fits alone.
    const manager = watchdogManager(status)
    const outcome = await manager.evictOnce(now)
    expect(outcome.evicted).toEqual([{ modelId: 'p1', reason: 'budget' }])
    const { entries } = await manager.usage()
    expect(entries[0]?.detail).toBe('内存回收：超出驻留预算')
    expect(entries[0]?.capability).toBe('ocr')
  })

  it('joins the worker ledger with the catalog in the memory view', async () => {
    const status: AiLocalWorkerMemoryStatus = {
      bootAt: 1_000,
      now: 2_000,
      models: [{ modelId: 'm1', bytes: 1024, loadedAt: 1_100, lastUsedAt: 1_900 }],
    }
    const manager = watchdogManager(status)
    const view = await manager.memory()
    expect(view.budgetBytes).toBe(450_000_000)
    expect(view.totalResidentBytes).toBe(1024)
    expect(view.workerBootAt).toBe(1_000)
    const m1 = view.models.find(row => row.id === 'm1')
    expect(m1).toEqual(expect.objectContaining({ resident: true, bytes: 1024, loadedAt: 1_100, lastUsedAt: 1_900 }))
    expect(view.models.find(row => row.id === 'p1')).toEqual({ id: 'p1', label: 'P1', task: 'ocr', resident: false, bytes: 0 })
  })

  it('reports nothing recycled when no AI worker is live', async () => {
    const manager = watchdogManager(undefined)
    await expect(manager.releaseAllMemory()).resolves.toEqual({ ok: true, recycled: false })
  })

  it('releases one resident model and records why in the ledger', async () => {
    const now = 1_000_000
    const status: AiLocalWorkerMemoryStatus = {
      bootAt: now - 5_000,
      now,
      models: [{ modelId: 'm1', bytes: 1024, loadedAt: now - 1_000, lastUsedAt: now - 500 }],
    }
    const manager = watchdogManager(status)
    await expect(manager.releaseModelMemory('m1')).resolves.toEqual({ ok: true, released: true })
    const { entries } = await manager.usage()
    expect(entries[0]).toMatchObject({ model: 'm1', detail: '内存回收：手动释放', capability: 'embed' })
  })

  it('reports no release for an installed model that is not resident', async () => {
    const manager = watchdogManager({ bootAt: 1, now: 2, models: [] })
    await expect(manager.releaseModelMemory('p1')).resolves.toEqual({ ok: true, released: false })
    const { entries } = await manager.usage()
    expect(entries).toEqual([])
  })

  it('refuses an unknown model id', async () => {
    const manager = watchdogManager(undefined)
    await expect(manager.releaseModelMemory('nope')).rejects.toThrow(/未知模型/)
  })
})
