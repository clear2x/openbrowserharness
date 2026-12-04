/**
 * `AiLocalCard`: the services panel's「本地 AI」card — the panel-side
 * consumer of the `aiLocal.*` RPC family. Renders the machine's device tiers
 * (WebGPU real / SwiftShader software / missing, built-in Gemini Nano) and
 * the on-device model catalog with real transfer progress, disk-reconciled
 * ready state, inline self-test verification, and per-model removal.
 *
 * Download state rides the manager's `catalog` response (`state ===
 * 'downloading'` + `progress`), so closing and reopening the services panel
 * preserves live progress bars instead of dropping back to a Download button.
 *
 * @module ai-local-card
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { JSX } from 'react'
import { rpc } from './rpc-client.ts'
import { AI_LOCAL_LABEL_KEYS, AI_LOCAL_PURPOSE_KEYS } from './locales/ai-local.ts'
import { shellT, useShellT } from './locales/index.ts'
import type { ShellLocaleKey } from './locales/index.ts'

/** The device-tier block of the `aiLocal.catalog` view. */
interface DeviceView {
  webgpu: 'real' | 'software' | 'unavailable'
  geminiNano: 'ready' | 'downloadable' | 'unavailable' | 'unsupported'
}

/** Live download/load progress reported while an install is active. */
interface ProgressView {
  percent: number
  loadedBytes?: number
  totalBytes?: number
  file?: string
  stage: 'downloading' | 'loading'
  updatedAt: number
}

/** One catalog row as the card renders it. */
interface ModelRow {
  id: string
  label: string
  purposeZh: string
  declaredBytes: number
  minDevice: 'any' | 'webgpu'
  planned: boolean
  state: 'unavailable' | 'downloading' | 'ready' | 'failed'
  error?: string
  sizeBytes?: number
  progress?: ProgressView
}

/** The whole `aiLocal.catalog` value. */
interface AiLocalCatalogView {
  device: DeviceView & { at: number }
  models: ModelRow[]
}

/** One usage-ledger row (`aiLocal.usage`). */
interface UsageEntry {
  ts: number
  capability: string
  model: string
  durationMs: number
  detail: string
  selfTest?: boolean
}

/** One model's residency row (`aiLocal.memory`). */
interface MemoryRow {
  id: string
  resident: boolean
  bytes: number
  lastUsedAt?: number
}

/** The whole `aiLocal.memory` value. */
interface MemoryView {
  budgetBytes: number
  idleUnloadMs: number
  totalResidentBytes: number
  models: MemoryRow[]
}

/** Inline self-test feedback for one model row. */
interface VerifyOutcome {
  ok: boolean
  text: string
}

/** Dictionary keys for the usage ledger's capability column; an uncatalogued capability renders its wire value. */
const CAPABILITY_LABEL_KEYS: Record<string, ShellLocaleKey> = {
  ocr: 'aiLocal.capability.ocr',
  caption: 'aiLocal.capability.caption',
  asr: 'aiLocal.capability.asr',
  embed: 'aiLocal.capability.embed',
  decision: 'aiLocal.capability.decision',
  chat: 'aiLocal.capability.chat',
}

/** Dictionary keys for the WebGPU tier. */
const WEBGPU_LABEL_KEYS: Record<DeviceView['webgpu'], ShellLocaleKey> = {
  real: 'aiLocal.webgpu.real',
  software: 'aiLocal.webgpu.software',
  unavailable: 'aiLocal.webgpu.unavailable',
}

/** Dictionary keys for the built-in Gemini Nano tier. */
const NANO_LABEL_KEYS: Record<DeviceView['geminiNano'], ShellLocaleKey> = {
  ready: 'aiLocal.nano.ready',
  downloadable: 'aiLocal.nano.downloadable',
  unavailable: 'aiLocal.nano.unavailable',
  unsupported: 'aiLocal.nano.unsupported',
}

/** Format one byte count as a compact MB label (`47.5MB` below 100MB, whole MB at/above). */
function mbLabel(bytes: number): string {
  const mb = bytes / (1024 * 1024)
  if (mb < 1) return `${Math.max(1, Math.round(bytes / 1024))}KB`
  if (mb < 100) return `${mb.toFixed(1)}MB`
  return `${Math.round(mb)}MB`
}

/** Format declared model size as integer MB (matches catalog copy). */
function declaredMbLabel(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / (1024 * 1024)))}MB`
}

/**
 * Render the on-device AI section.
 * @returns the section body.
 */
export function AiLocalCard(): JSX.Element {
  const t = useShellT()
  const [view, setView] = useState<AiLocalCatalogView | null>(null)
  const [error, setError] = useState('')
  const [installingId, setInstallingId] = useState('')
  const [verifyingId, setVerifyingId] = useState('')
  const [removingId, setRemovingId] = useState('')
  const [confirmRemoveId, setConfirmRemoveId] = useState('')
  /** Per-row install/remove failure text (the row's own error line, not the panel's). */
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({})
  /** Per-row latest self-test verdict. */
  const [verifyOutcomes, setVerifyOutcomes] = useState<Record<string, VerifyOutcome>>({})
  const [usage, setUsage] = useState<UsageEntry[]>([])
  const [memory, setMemory] = useState<MemoryView | null>(null)
  const [releasingMemory, setReleasingMemory] = useState(false)
  const [releasingModelId, setReleasingModelId] = useState('')
  const [memoryReleased, setMemoryReleased] = useState('')
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const refresh = useCallback(async (reconcile = false): Promise<void> => {
    const outcome = await rpc('aiLocal.catalog', reconcile ? { reconcile: true } : {}, 15_000)
    if (!mounted.current) return
    if (outcome.ok) {
      setView((outcome.value ?? null) as AiLocalCatalogView | null)
      setError('')
    } else {
      setError(outcome.error?.message ?? shellT()('aiLocal.catalogReadFailed'))
    }
    const usageOutcome = await rpc('aiLocal.usage', {}, 10_000)
    if (!mounted.current) return
    if (usageOutcome.ok) {
      const value = usageOutcome.value as { entries?: UsageEntry[] } | undefined
      setUsage(Array.isArray(value?.entries) ? value.entries : [])
    }
    const memoryOutcome = await rpc('aiLocal.memory', {}, 15_000)
    if (!mounted.current) return
    if (memoryOutcome.ok) setMemory((memoryOutcome.value ?? null) as MemoryView | null)
  }, [])

  /** Manual full release: sweep every resident stack, then recycle the worker. */
  const releaseAllMemory = useCallback(async (): Promise<void> => {
    setReleasingMemory(true)
    setMemoryReleased('')
    const outcome = await rpc('aiLocal.releaseMemory', {}, 150_000)
    if (!mounted.current) return
    if (outcome.ok) {
      setMemoryReleased(shellT()('aiLocal.memoryReleased'))
    } else {
      const reason = outcome.error?.message ?? shellT()('aiLocal.memoryReleaseFailed')
      setMemoryReleased(`${shellT()('aiLocal.memoryReleaseFailed')}：${reason.slice(0, 120)}`)
    }
    setReleasingMemory(false)
    await refresh()
  }, [refresh])

  /** Release one model's resident stack (the card's per-model 释放). */
  const releaseModel = useCallback(async (id: string): Promise<void> => {
    setRowErrors(previous => ({ ...previous, [id]: '' }))
    setReleasingModelId(id)
    const outcome = await rpc('aiLocal.releaseModel', { id }, 60_000)
    if (!mounted.current) return
    if (!outcome.ok) {
      setRowErrors(previous => ({
        ...previous,
        [id]: outcome.error?.message ?? shellT()('aiLocal.releaseModelFailed'),
      }))
    }
    setReleasingModelId('')
    await refresh()
  }, [refresh])

  /**
   * Install one model and surface every failure on the row. Live transfer
   * progress is read from `aiLocal.catalog` at 1 s cadence while active.
   */
  const install = useCallback(async (id: string): Promise<void> => {
    setRowErrors(previous => ({ ...previous, [id]: '' }))
    setConfirmRemoveId('')
    setInstallingId(id)
    // Trigger an immediate poll shortly after dispatch so the progress bar shows up right away.
    const kickoff = setTimeout(() => { void refresh() }, 300)
    const outcome = await rpc('aiLocal.install', { id }, 600_000)
    clearTimeout(kickoff)
    if (!mounted.current) return
    const value = outcome.value as { ok?: boolean; error?: string } | undefined
    if (!outcome.ok || !value?.ok) {
      const detail = value?.error ?? outcome.error?.message ?? shellT()('aiLocal.installFailed')
      setRowErrors(previous => ({ ...previous, [id]: detail.slice(0, 220) }))
    }
    setInstallingId('')
    await refresh()
  }, [refresh])

  /** Run the real worker-side self-test for one ready model. */
  const verify = useCallback(async (id: string): Promise<void> => {
    setRowErrors(previous => ({ ...previous, [id]: '' }))
    setVerifyingId(id)
    const outcome = await rpc('aiLocal.selfTest', { id }, 240_000)
    if (!mounted.current) return
    const value = outcome.value as { ok?: boolean; lines?: string[]; error?: string } | undefined
    if (outcome.ok && value?.ok === true) {
      const summary = (value.lines ?? []).join(' ').trim() || 'OK'
      setVerifyOutcomes(previous => ({ ...previous, [id]: { ok: true, text: summary.slice(0, 120) } }))
    } else {
      const reason = value?.error ?? outcome.error?.message ?? shellT()('shell.transcript.failed')
      setVerifyOutcomes(previous => ({ ...previous, [id]: { ok: false, text: reason.slice(0, 160) } }))
    }
    setVerifyingId('')
    await refresh()
  }, [refresh])

  /** Remove one model's stored artifacts and clear its state (two-step confirmation). */
  const remove = useCallback(async (id: string): Promise<void> => {
    if (confirmRemoveId !== id) {
      setConfirmRemoveId(id)
      return
    }
    setConfirmRemoveId('')
    setRowErrors(previous => ({ ...previous, [id]: '' }))
    setRemovingId(id)
    const outcome = await rpc('aiLocal.remove', { id }, 30_000)
    if (!mounted.current) return
    if (!outcome.ok) {
      setRowErrors(previous => ({
        ...previous,
        [id]: outcome.error?.message ?? shellT()('aiLocal.removeFailed'),
      }))
    } else {
      setVerifyOutcomes((previous) => {
        const next: Record<string, VerifyOutcome> = {}
        for (const [key, value] of Object.entries(previous)) {
          if (key !== id) next[key] = value
        }
        return next
      })
    }
    setRemovingId('')
    await refresh(true)
  }, [confirmRemoveId, refresh])

  useEffect(() => {
    void refresh()
    const timer = setInterval(() => { void refresh() }, 8_000)
    return () => { clearInterval(timer) }
  }, [refresh])

  const anyDownloading = installingId !== '' || (view?.models.some(model => model.state === 'downloading') ?? false)
  /** Resident stacks by catalog id, for the per-model 驻留中 chip and 释放 button. */
  const residentBy = new Map((memory?.models ?? []).filter(row => row.resident).map(row => [row.id, row]))

  // While any install is in flight (even started before this panel opened),
  // poll at 1 s so the progress bar and ready flip stay responsive.
  useEffect(() => {
    if (!anyDownloading) return undefined
    const timer = setInterval(() => { void refresh() }, 1_000)
    return () => { clearInterval(timer) }
  }, [anyDownloading, refresh])

  return (
    <section className="dshx-up-section dshx-ailocal">
      <div className="dshx-up-sechead">
        <span className="dshx-up-sectitle">{t('aiLocal.title')}</span>
        <button type="button" className="dshx-up-portbtn" onClick={() => { void refresh(true) }}>{t('aiLocal.refresh')}</button>
      </div>
      {view !== null && (
        <div className="dshx-up-hint">
          {t('aiLocal.deviceLine', { webgpu: t(WEBGPU_LABEL_KEYS[view.device.webgpu]), nano: t(NANO_LABEL_KEYS[view.device.geminiNano]) })}
        </div>
      )}
      {view !== null && (
        <div className="dshx-ailocal-list">
          {view.models.map((model) => {
            const isDownloading = model.state === 'downloading' || installingId === model.id
            const progress = model.progress
            const percent = progress?.percent ?? 0
            const rowError = rowErrors[model.id] || (model.state === 'failed' ? model.error ?? t('shell.transcript.failed') : '')
            const purposeKey = AI_LOCAL_PURPOSE_KEYS[model.id]
            const labelKey = AI_LOCAL_LABEL_KEYS[model.id]
            const gpuBlocked = model.minDevice === 'webgpu' && view.device.webgpu !== 'real'
            const verifyResult = verifyOutcomes[model.id]
            const resident = residentBy.get(model.id)
            return (
              <div key={model.id} className="dshx-ailocal-row" data-model-id={model.id}>
                <div className="dshx-ailocal-head">
                  <div className="dshx-ailocal-titlewrap">
                    <span className="dshx-ailocal-name">{labelKey === undefined ? model.label : t(labelKey)}</span>
                    <span className="dshx-ailocal-size">
                      {t('aiLocal.sizeMeta', {
                        size: declaredMbLabel(model.declaredBytes),
                        gpu: model.minDevice === 'webgpu' ? t('aiLocal.needsGpu') : '',
                      })}
                    </span>
                    {resident !== undefined && (
                      <span className="dshx-ailocal-badge is-resident">
                        {t('aiLocal.residentChip', { size: mbLabel(resident.bytes) })}
                      </span>
                    )}
                  </div>
                  <div className="dshx-ailocal-ops">
                    {model.planned ? (
                      <span className="dshx-ailocal-badge is-planned">{t('aiLocal.planned')}</span>
                    ) : isDownloading ? (
                      <span className="dshx-ailocal-badge is-downloading">
                        {progress?.stage === 'loading'
                          ? t('aiLocal.loadingStage')
                          : t('aiLocal.downloadingPct', { percent: String(percent) })}
                      </span>
                    ) : model.state === 'ready' ? (
                      <>
                        <span className="dshx-ailocal-badge is-ready">{t('aiLocal.ready')}</span>
                        {resident !== undefined && (
                          <button
                            type="button"
                            className="dshx-up-portbtn dshx-ailocal-btn"
                            disabled={releasingModelId === model.id || removingId === model.id || verifyingId === model.id}
                            onClick={() => { void releaseModel(model.id) }}
                          >{releasingModelId === model.id ? t('aiLocal.releasingModel') : t('aiLocal.releaseModel')}</button>
                        )}
                        <button
                          type="button"
                          className="dshx-up-portbtn dshx-ailocal-btn"
                          disabled={verifyingId === model.id || removingId === model.id || releasingModelId === model.id}
                          onClick={() => { void verify(model.id) }}
                        >{verifyingId === model.id ? t('aiLocal.verifying') : t('aiLocal.verify')}</button>
                        <button
                          type="button"
                          className={`dshx-up-portbtn dshx-ailocal-btn${confirmRemoveId === model.id ? ' is-danger' : ''}`}
                          disabled={removingId === model.id || verifyingId === model.id}
                          onClick={() => { void remove(model.id) }}
                        >
                          {removingId === model.id
                            ? t('aiLocal.removing')
                            : confirmRemoveId === model.id
                              ? t('aiLocal.removeConfirm')
                              : t('aiLocal.remove')}
                        </button>
                      </>
                    ) : (
                      <>
                        {model.state === 'failed' && (
                          <span className="dshx-ailocal-badge is-failed">{t('aiLocal.failed')}</span>
                        )}
                        <button
                          type="button"
                          className="dshx-up-portbtn dshx-ailocal-btn"
                          disabled={gpuBlocked}
                          title={gpuBlocked ? t('aiLocal.gpuRequiredTitle') : undefined}
                          onClick={() => { void install(model.id) }}
                        >{model.state === 'failed' ? t('aiLocal.retry') : t('aiLocal.download')}</button>
                      </>
                    )}
                  </div>
                </div>
                <div className="dshx-ailocal-purpose">{purposeKey === undefined ? model.purposeZh : t(purposeKey)}</div>
                {isDownloading && (
                  <div className="dshx-ailocal-progwrap">
                    <div className="dshx-ailocal-bar" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
                      <div className="dshx-ailocal-barfill" style={{ width: `${String(Math.max(2, percent))}%` }} />
                    </div>
                    <div className="dshx-ailocal-progmeta">
                      {progress?.stage === 'loading'
                        ? t('aiLocal.loadingStage')
                        : t('aiLocal.progressDetail', {
                          percent: String(percent),
                          bytes: progress?.loadedBytes !== undefined
                            ? t('aiLocal.progressBytes', {
                              loaded: mbLabel(progress.loadedBytes),
                              total: mbLabel(progress.totalBytes ?? model.declaredBytes),
                            })
                            : declaredMbLabel(model.declaredBytes),
                          file: progress?.file !== undefined ? ` · ${progress.file}` : '',
                        })}
                    </div>
                  </div>
                )}
                {verifyResult !== undefined && (
                  <div className={`dshx-ailocal-verify${verifyResult.ok ? ' is-ok' : ' is-err'}`}>
                    {verifyResult.ok
                      ? t('aiLocal.verifyPassed', { summary: verifyResult.text })
                      : t('aiLocal.verifyFailed', { reason: verifyResult.text })}
                  </div>
                )}
                {rowError !== '' && <div className="dshx-up-error" role="alert">{rowError}</div>}
              </div>
            )
          })}
        </div>
      )}
      {memory !== null && (
        <div className="dshx-ailocal-mem">
          <div className="dshx-ailocal-memhead">
            <span className="dshx-ailocal-usagetitle">{t('aiLocal.memoryTitle')}</span>
            <button
              type="button"
              className="dshx-up-portbtn dshx-ailocal-btn"
              disabled={releasingMemory}
              onClick={() => { void releaseAllMemory() }}
            >{releasingMemory ? t('aiLocal.memoryReleasing') : t('aiLocal.memoryRelease')}</button>
          </div>
          <div className="dshx-up-hint">
            {t('aiLocal.memoryLine', {
              resident: mbLabel(memory.totalResidentBytes),
              budget: mbLabel(memory.budgetBytes),
              minutes: String(Math.max(1, Math.round(memory.idleUnloadMs / 60_000))),
            })}
          </div>
          {memoryReleased !== '' && <div className="dshx-ailocal-verify is-ok">{memoryReleased}</div>}
          {memory.models.filter(row => row.resident).map((row) => {
            const labelKey = AI_LOCAL_LABEL_KEYS[row.id]
            const idleMs = row.lastUsedAt !== undefined ? Date.now() - row.lastUsedAt : undefined
            const idleText = idleMs === undefined
              ? ''
              : idleMs < 60_000
                ? ` · ${t('aiLocal.memoryJustUsed')}`
                : ` · ${t('aiLocal.memoryIdleFor', { minutes: String(Math.floor(idleMs / 60_000)) })}`
            return (
              <div key={row.id} className="dshx-ailocal-memrow">
                <span>{labelKey === undefined ? row.id : t(labelKey)}</span>
                <span className="dshx-ailocal-memmeta">
                  <span className="dshx-ailocal-size">{mbLabel(row.bytes)} · {t('aiLocal.memoryResident')}{idleText}</span>
                  <button
                    type="button"
                    className="dshx-up-portbtn dshx-ailocal-btn"
                    disabled={releasingModelId === row.id}
                    onClick={() => { void releaseModel(row.id) }}
                  >{releasingModelId === row.id ? t('aiLocal.releasingModel') : t('aiLocal.releaseModel')}</button>
                </span>
              </div>
            )
          })}
        </div>
      )}
      {usage.length > 0 && (
        <div className="dshx-up-hint dshx-ailocal-usage">
          <div className="dshx-ailocal-usagetitle">{t('aiLocal.recentTitle')}</div>
          {usage.slice(0, 5).map((entry) => {
            const capabilityKey = CAPABILITY_LABEL_KEYS[entry.capability]
            return (
              <div key={`${String(entry.ts)}-${entry.capability}`}>
                {t('aiLocal.usageEntry', {
                  time: new Date(entry.ts).toLocaleTimeString(),
                  capability: capabilityKey === undefined ? entry.capability : t(capabilityKey),
                  model: entry.model,
                  selfTest: entry.selfTest === true ? t('aiLocal.selfTest') : '',
                  seconds: (Math.max(1, Math.round(entry.durationMs / 100) / 10)).toFixed(1),
                  detail: entry.detail,
                })}
              </div>
            )
          })}
          {usage.length > 5 ? <div>{t('aiLocal.archived', { count: usage.length - 5 })}</div> : ''}
        </div>
      )}
      {error !== '' && <div className="dshx-up-error" role="alert">{error}</div>}
    </section>
  )
}

/** Scoped stylesheet for `AiLocalCard` (joined into the shell root `<style>`). */
export const AI_LOCAL_CARD_CSS = `
.dshx-ailocal-list{display:flex;flex-direction:column;gap:8px}
.dshx-ailocal-row{display:flex;flex-direction:column;gap:5px;padding:9px 10px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.08));background:var(--dsw-alias-bg-base,#fff)}
.dshx-ailocal-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.dshx-ailocal-titlewrap{display:flex;align-items:baseline;flex-wrap:wrap;gap:6px;min-width:0}
.dshx-ailocal-name{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary,#171717)}
.dshx-ailocal-size{font-size:11px;color:var(--dsw-alias-label-tertiary,#888);white-space:nowrap}
.dshx-ailocal-ops{display:flex;align-items:center;gap:6px;flex:0 0 auto;white-space:nowrap}
.dshx-ailocal-badge{display:inline-flex;align-items:center;height:22px;padding:0 8px;border-radius:99px;font-size:11px;font-weight:500;white-space:nowrap}
.dshx-ailocal-badge.is-ready{color:#18794e;background:color-mix(in srgb,#22a06b 14%,transparent)}
.dshx-ailocal-badge.is-downloading{color:var(--dsw-alias-brand-primary,#4c7dfd);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4c7dfd) 12%,transparent)}
.dshx-ailocal-badge.is-failed{color:var(--dsw-alias-state-error-primary,#dc2626);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 12%,transparent)}
.dshx-ailocal-badge.is-planned{color:var(--dsw-alias-label-tertiary,#888);background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.05))}
.dshx-ailocal-badge.is-resident{color:var(--dsw-alias-brand-primary,#4c7dfd);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4c7dfd) 12%,transparent)}
.dshx-ailocal-btn{height:22px;padding:0 8px;font-size:11px}
.dshx-ailocal-btn.is-danger{color:var(--dsw-alias-state-error-primary,#dc2626);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 45%,transparent)}
.dshx-ailocal-purpose{font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-secondary,#666)}
.dshx-ailocal-progwrap{display:flex;flex-direction:column;gap:4px;margin-top:2px}
.dshx-ailocal-bar{height:5px;width:100%;border-radius:99px;overflow:hidden;background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.08))}
.dshx-ailocal-barfill{height:100%;border-radius:99px;background:var(--dsw-alias-brand-primary,#4c7dfd);transition:width .25s ease}
.dshx-ailocal-progmeta{font-size:11px;color:var(--dsw-alias-label-tertiary,#888);word-break:break-all}
.dshx-ailocal-verify{font-size:11px;line-height:1.45}
.dshx-ailocal-verify.is-ok{color:#18794e}
.dshx-ailocal-verify.is-err{color:var(--dsw-alias-state-error-primary,#dc2626)}
.dshx-ailocal-usage{padding-top:6px;border-top:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.08))}
.dshx-ailocal-usagetitle{font-weight:500;color:var(--dsw-alias-label-secondary,#666);margin-bottom:2px}
.dshx-ailocal-mem{display:flex;flex-direction:column;gap:5px;padding-top:6px;border-top:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.08))}
.dshx-ailocal-memhead{display:flex;align-items:center;justify-content:space-between;gap:8px}
.dshx-ailocal-memrow{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px;color:var(--dsw-alias-label-secondary,#666)}
.dshx-ailocal-memmeta{display:flex;align-items:center;gap:8px;min-width:0}
`
