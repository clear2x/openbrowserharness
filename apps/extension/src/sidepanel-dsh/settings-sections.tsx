/**
 * `settings-sections`: the former「服务」panel's cards, each wrapped as its
 * own settings section page (账号 / 凭证 / MCP / 本地 AI / 关于). The card
 * components are fully self-contained (rpc singleton + CSS classes injected
 * by the shell's style tag); this module only composes them. Every page
 * keeps the `.dshx-up` ancestor the `dshx-up-*` card styles are scoped
 * under, so no card CSS moved.
 *
 * The About page owns the update check (version + manual check + the daily
 * auto-refresh) and the storage key the settings trigger's update dot reads.
 *
 * @module settings-sections
 */
import { useCallback, useEffect, useState } from 'react'
import type { JSX } from 'react'
import { rpc } from './rpc-client.ts'
import { AccountCard } from './account-card.tsx'
import { AiLocalCard } from './ai-local-card.tsx'
import { CredentialsCard } from './credentials-card.tsx'
import { McpPanel } from './mcp-panel.tsx'
import { McpServerCard } from './mcp-server-card.tsx'
import { shellT, useShellT } from './locales/index.ts'

/** chrome.storage.local key caching the last update-check outcome (the settings trigger's dot reads it too). */
export const UPDATE_CHECK_STORAGE_KEY = 'dshx.updateCheck'

/** The cached outcome of one update check (written on success only). */
export interface UpdateCheckCache {
  /** Epoch ms of the last successful check. */
  checkedAt: number
  /** The latest published version string ('' when unresolvable). */
  latest: string
  /** Whether `latest` differs from the running manifest version. */
  available: boolean
  /** The release page to open. */
  url: string
}

/** This build's manifest version — the 关于 page's baseline for the update check. */
const sectionVersion: string = typeof chrome !== 'undefined' && chrome.runtime !== undefined
  ? chrome.runtime.getManifest().version
  : '0.0.0-dev'

/** One day: the page auto-checks at most this often; the button always checks immediately. */
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000

/** Shared page frame: the `dshx-up-*` card styles are scoped under `.dshx-up`. */
function Page({ children }: { children: React.ReactNode }): JSX.Element {
  return (
    <div className="dshx-up">
      <div className="dshx-up-body">
        <div className="dshx-up-inner">{children}</div>
      </div>
    </div>
  )
}

/** 账号:DeepSeek 账号登录/状态(account.* RPC 面,浏览器 OAuth 回环拦截)。 */
export function AccountSection(): JSX.Element {
  return <Page><AccountCard /></Page>
}

/** 凭证:MCP 请求头模板引用的凭证值存取(credentials.* RPC 面)。 */
export function CredentialsSection(): JSX.Element {
  return <Page><CredentialsCard /></Page>
}

/** MCP:本扩展作为 MCP 服务器的开关 + 外部 MCP 编队列表/增删/探测/重启。 */
export function McpSection(): JSX.Element {
  return (
    <Page>
      <McpServerCard />
      <McpPanel />
    </Page>
  )
}

/** 本地 AI:端侧模型目录/设备档位/生命周期(aiLocal.* RPC 面)。 */
export function AiLocalSection(): JSX.Element {
  return <Page><AiLocalCard /></Page>
}

/**
 * 关于:解包安装永不自动更新——对照最新发布标签,让设置能说出一包新 zip 的
 * 存在。Carries the update-check state machine (moved from the services
 * panel); the storage cache also drives the settings trigger's update dot.
 */
export function AboutSection(): JSX.Element {
  const t = useShellT()
  const [updateState, setUpdateState] = useState<
    | { readonly phase: 'idle' }
    | { readonly phase: 'checking' }
    | { readonly phase: 'latest'; readonly current: string }
    | { readonly phase: 'available'; readonly current: string; readonly latest: string; readonly url: string }
    | { readonly phase: 'failed'; readonly message: string }
  >({ phase: 'idle' })

  const checkUpdate = useCallback((): void => {
    setUpdateState({ phase: 'checking' })
    void rpc('app/updateCheck', {}).then((result) => {
      if (!result.ok) {
        setUpdateState({ phase: 'failed', message: result.error?.message ?? shellT()('services.checkFailed') })
        return
      }
      // The bridge reads only the release tag; the comparison uses this
      // build's own manifest version (the offscreen page has no getManifest).
      const value = result.value as { latest?: unknown; url?: unknown }
      const latest = typeof value?.latest === 'string' ? value.latest : ''
      const url = typeof value?.url === 'string' ? value.url : ''
      const available = latest !== '' && latest !== sectionVersion
      if (available) {
        setUpdateState({ phase: 'available', current: sectionVersion, latest, url })
      } else {
        setUpdateState({ phase: 'latest', current: sectionVersion })
      }
      if (typeof chrome !== 'undefined' && chrome.storage !== undefined) {
        const cache: UpdateCheckCache = { checkedAt: Date.now(), latest, available, url }
        void chrome.storage.local.set({ [UPDATE_CHECK_STORAGE_KEY]: cache })
      }
    })
  }, [])

  // Reopen onto the cached outcome and refresh it once a day: the 关于 page
  // speaks on mount instead of waiting for a button the user does not know
  // exists. Failures stay silent here — the manual check surfaces them.
  useEffect(() => {
    if (typeof chrome === 'undefined' || chrome.storage === undefined) return undefined
    let alive = true
    const read = async (): Promise<void> => {
      const stored = await chrome.storage.local.get(UPDATE_CHECK_STORAGE_KEY)
      if (!alive) return
      const cache = stored[UPDATE_CHECK_STORAGE_KEY] as UpdateCheckCache | undefined
      if (cache !== undefined && cache.available) {
        setUpdateState({ phase: 'available', current: sectionVersion, latest: cache.latest, url: cache.url })
      }
      if (cache === undefined || Date.now() - cache.checkedAt > UPDATE_CHECK_INTERVAL_MS) checkUpdate()
    }
    void read()
    return () => { alive = false }
  }, [checkUpdate])

  return (
    <Page>
      <section className="dshx-up-section dshx-up-about">
        <div className="dshx-up-sechead">
          <span className="dshx-up-sectitle">{t('services.aboutTitle')}</span>
        </div>
        <div className="dshx-up-aboutrow">
          <span className="dshx-up-version">{t('shell.services.version', { version: sectionVersion })}</span>
          <button
            type="button"
            className="dshx-up-portbtn"
            disabled={updateState.phase === 'checking'}
            onClick={checkUpdate}
          >{t('services.checkUpdate')}</button>
        </div>
        {updateState.phase === 'checking' && <div className="dshx-up-hint">{t('services.checking')}</div>}
        {updateState.phase === 'latest' && <div className="dshx-up-hint">{t('services.latest')}</div>}
        {updateState.phase === 'available' && (
          <div className="dshx-up-hint">
            {t('services.available', { latest: updateState.latest, current: updateState.current })}
            <a href={updateState.url} target="_blank" rel="noreferrer">{t('services.availableLink')}</a>{t('services.availableAfter')}
          </div>
        )}
        {updateState.phase === 'failed' && <div className="dshx-up-error" role="alert">{updateState.message}</div>}
      </section>
    </Page>
  )
}
