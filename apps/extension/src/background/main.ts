/**
 * Extension background Service Worker (no DOM).
 *
 * Responsibilities:
 * - route `dsh-cdp` channel requests to the CDP operation dispatcher
 *   (asynchronous sendResponse, return true);
 * - answer `dsh-agent` channel commands: `ping` (self, for UI/diagnostics),
 *   `ensure_offscreen` (idempotent offscreen document creation),
 *   `offscreen-ping` (answered ONLY by the offscreen host — passively ignored
 *   here so the probe observes the engine, not our own echo);
 * - keep the Offscreen engine host alive: a 1-minute watchdog alarm pings the
 *   offscreen document (8s timeout) and rebuilds it only when it is truly
 *   dead — a ping miss shortly after an engine that reported a running agent
 *   is spared for a grace window, because dropping the document mid-turn is
 *   exactly what crash-orphans its in-flight tool calls into `interrupted`
 *   results on cold recovery;
 * - open the side panel on toolbar action clicks, and on wait-notification
 *   clicks;
 * - mirror offscreen interaction alerts (an approval/question waiting with no
 *   panel connected) into the toolbar badge + a system notification;
 * - mirror chrome.debugger.onDetach into the controller state.
 *
 * All listener registrations happen synchronously at the top level (SWs are
 * killed and restarted around events; listeners must exist in the first turn).
 */

import { AGENT_CHANNEL, isAgentCommand, isCdpRequest, isDownloadRequest, isInteractionAlertRequest, isSenseCaptureRequest, isStorageRequest, OAUTH_LOOPBACK_PORT } from '../shared/protocol'
import type { AgentCommandResponse, CdpRequest, DownloadRequest, DownloadResponse, SenseCaptureRequest, SenseCaptureResponse, StorageRequest, StorageResponse } from '../shared/protocol'
import { cdpController } from './cdp'
import { networkRecorder } from './network'
import { notePanelWindow } from './dock'
import { executeCdpOp } from './ops'

const OFFSCREEN_URL = 'offscreen.html'
const WATCHDOG_ALARM = 'dsh-offscreen-watchdog'
const WATCHDOG_PING_TIMEOUT_MS = 8_000
/**
 * How long an engine that recently reported a running agent is spared from the
 * watchdog rebuild after a missed ping. A slow engine (LLM stream, large log
 * I/O, browser-process freeze under memory pressure) can miss one probe while
 * still making progress; dropping the document mid-turn orphans its open tool
 * calls, which cold recovery then closes as `interrupted`. Three minutes of
 * total silence means the engine is genuinely gone and the rebuild resumes it
 * from the durable log.
 */
const ENGINE_RUNNING_GRACE_MS = 180_000

/**
 * The time of the most recent pong that reported a live running agent (epoch
 * ms; 0 = never seen running). Drives the {@link ENGINE_RUNNING_GRACE_MS} spar.
 */
let lastEngineRunningAt = 0

function log(...args: unknown[]): void {
  console.log('[dsh-bg]', ...args)
}

function warn(...args: unknown[]): void {
  console.warn('[dsh-bg]', ...args)
}

function errText(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === 'string') return err
  try {
    return JSON.stringify(err)
  } catch {
    return String(err)
  }
}

// ───────────────────────── offscreen lifecycle ─────────────────────────

/** Whether the offscreen engine document currently exists. */
async function hasOffscreen(): Promise<boolean> {
  try {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    })
    return contexts.length > 0
  } catch (err) {
    warn('查询 offscreen 上下文失败：', errText(err))
    return false
  }
}

/**
 * Idempotently create the offscreen engine document. An "only one offscreen
 * document" error means it already exists and is swallowed.
 */
export async function ensureOffscreen(): Promise<boolean> {
  if (await hasOffscreen()) return true
  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: [chrome.offscreen.Reason.DOM_SCRAPING],
      justification: 'dsh agent 长时任务运行时',
    })
    log('offscreen 引擎文档已创建')
    return true
  } catch (err) {
    if (/single offscreen|only one/i.test(errText(err))) return true
    warn('创建 offscreen 文档失败：', errText(err))
    return false
  }
}

/** Drop the offscreen document (before a watchdog rebuild). */
async function dropOffscreen(): Promise<void> {
  try {
    // @types/chrome 0.0.287 types closeDocument with no filter argument; an
    // extension can hold at most one offscreen document, so the argumentless
    // overload targets exactly ours.
    await chrome.offscreen.closeDocument()
  } catch {
    // Absent or racing teardown — the create below is the load-bearing step.
  }
}

/**
 * Probe the offscreen engine with a dedicated `offscreen-ping` on the agent
 * channel; resolves `alive` only when the ENGINE answered, plus whether the
 * engine reported any agent mid-turn at answer time.
 */
async function pingOffscreen(): Promise<{ alive: boolean; running: boolean }> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (alive: boolean, running = false): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ alive, running })
    }
    const timer = setTimeout(() => { finish(false) }, WATCHDOG_PING_TIMEOUT_MS)
    try {
      chrome.runtime.sendMessage(
        { channel: AGENT_CHANNEL, type: 'offscreen-ping' },
        (response: unknown) => {
          // Explicitly consume lastError (absence of a receiver, etc.).
          void chrome.runtime.lastError
          const r = response as AgentCommandResponse | undefined
          finish(r !== undefined && r.ok, r?.running === true)
        },
      )
    } catch {
      finish(false)
    }
  })
}

/** Watchdog step: probe the engine; rebuild only a truly dead one. */
async function watchdogCheck(): Promise<void> {
  if (!(await hasOffscreen())) {
    await ensureOffscreen()
    return
  }
  const probe = await pingOffscreen()
  if (probe.alive) {
    if (probe.running) lastEngineRunningAt = Date.now()
    return
  }
  // A missed ping right after an engine that was mid-turn is most likely a
  // slow or transiently frozen document, not a dead one — killing it would
  // crash-orphan its in-flight tool calls. Spare it for the grace window; a
  // genuinely dead engine goes quiet far past it and gets rebuilt.
  if (Date.now() - lastEngineRunningAt < ENGINE_RUNNING_GRACE_MS) {
    warn('offscreen 引擎 ping 超时，但近期有 agent 在运行，本轮跳过重建（宽限内）')
    return
  }
  warn('offscreen 引擎无响应，正在重建…')
  await dropOffscreen()
  await ensureOffscreen()
}

// ───────────────────────── message routing ─────────────────────────

function handleCdpRequest(message: CdpRequest, sendResponse: (response?: unknown) => void): void {
  void executeCdpOp(message.op, message.tabId, message.params ?? {})
    .then((response) => {
      sendResponse(response)
    })
    .catch((err: unknown) => {
      sendResponse({ ok: false, error: errText(err) })
    })
}

/** chrome.storage.local ops on behalf of contexts without storage bindings (offscreen). */
async function handleStorageRequest(message: StorageRequest): Promise<Record<string, unknown> | undefined> {
  switch (message.op) {
    case 'get': {
      const all = (await chrome.storage.local.get(null)) as Record<string, unknown>
      if (message.keys === null) return all
      const wanted: Record<string, unknown> = {}
      for (const key of message.keys) wanted[key] = all[key]
      return wanted
    }
    case 'set':
      await chrome.storage.local.set(message.items)
      return undefined
    case 'remove':
      await chrome.storage.local.remove(message.keys as never)
      return undefined
  }
}

// ───────────────────────── interaction alert (offscreen → SW visibility) ─────────────────────────
//
// The offscreen document hosts the approval/question waits but carries no
// chrome.action/chrome.notifications bindings; when a wait sits with no panel
// connected it reports here, and this SW arms the toolbar badge + a system
// notification (cleared when the panel reconnects or the waits drain).
// Waits themselves carry no time bound on the engine side — this surface only
// mirrors their state.

const WAIT_NOTIFICATION_ID = 'dsh-wait'
// The service worker sits outside the panel's locale service: its copy follows
// the browser UI language through the manifest's `_locales` messages.
const WAIT_NOTIFICATION_TITLE = chrome.i18n.getMessage('waitNotificationTitle')
const WAIT_NOTIFICATION_MESSAGE = chrome.i18n.getMessage('waitNotificationMessage')

/** Whether the wait notification is believed to be on screen (SW-memory; a restart simply re-arms). */
let waitNotificationVisible = false

async function armWaitAlert(): Promise<void> {
  await chrome.action.setBadgeText({ text: '!' })
  try {
    await chrome.notifications.create(WAIT_NOTIFICATION_ID, {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: WAIT_NOTIFICATION_TITLE,
      message: WAIT_NOTIFICATION_MESSAGE,
      requireInteraction: true,
    })
    waitNotificationVisible = true
  } catch (err) {
    // Notifications can be denied at the browser level: the badge alone still
    // points at the toolbar icon.
    warn('创建等待通知失败：', errText(err))
  }
}

async function disarmWaitAlert(): Promise<void> {
  await chrome.action.setBadgeText({ text: '' })
  if (!waitNotificationVisible) return
  waitNotificationVisible = false
  try {
    await chrome.notifications.clear(WAIT_NOTIFICATION_ID)
  } catch {
    // Already gone (auto-dismissed, SW restart) — nothing to clear.
  }
}

// Notification click = recall: open the side panel (a click is a user gesture,
// which chrome.sidePanel.open requires). The badge clears on its own once the
// panel connects and the offscreen bridge reports the audience back.
chrome.notifications.onClicked.addListener((notificationId) => {
  if (notificationId !== WAIT_NOTIFICATION_ID) return
  void chrome.windows.getLastFocused().then((win) => {
    if (win.id === undefined) throw new Error('没有可附着面板的窗口')
    return chrome.sidePanel.open({ windowId: win.id })
  }).catch((err: unknown) => {
    warn('从通知打开侧栏失败：', errText(err))
  })
})

// Rebroadcast committed storage changes so storage-deprived contexts stay live.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return
  void chrome.runtime.sendMessage({ channel: 'dsh-storage', kind: 'changed', area, changes }).catch(() => {
    // No listener (sidepanel closed, offscreen mid-restart): changes resync on next read.
  })
})

/** One agent-artifact download: route the tool-built data URL through
    chrome.downloads (the user's Downloads directory, no network hop). */
async function handleDownloadRequest(message: DownloadRequest): Promise<DownloadResponse> {
  try {
    const downloadId = await chrome.downloads.download({
      url: message.url,
      filename: message.filename,
      saveAs: false,
    })
    return { ok: true, downloadId }
  } catch (err: unknown) {
    warn('处理下载请求失败：', errText(err))
    return { ok: false, error: errText(err) }
  }
}

/** One companion-watch frame: capture the visible tab of the target window
    as a JPEG data URL (quality 50 — diff/sheet fidelity, not archival). */
async function handleSenseCaptureRequest(message: SenseCaptureRequest): Promise<SenseCaptureResponse> {
  try {
    const window = message.windowId === undefined ? await chrome.windows.getLastFocused() : { id: message.windowId }
    const windowId = window.id
    if (windowId === undefined) {
      return { ok: false, error: '无法定位目标窗口' }
    }
    const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 50 })
    return { ok: true, dataUrl, windowId }
  } catch (err: unknown) {
    warn('处理陪看截屏失败：', errText(err))
    return { ok: false, error: errText(err) }
  }
}

// ───────────────────────── sentinel/game page access ─────────────────────────
// The sentinel and game-agent page reads/clicks deliberately avoid the CDP
// debugger lane: the debugger is exclusive per tab, so a background check
// collides with the agent's own debugging sessions (canceled_by_user).
// chrome.scripting injects one fixed operation function (extract / click /
// canvas-click) — no arbitrary code, no debugger.

/** Wire shape of `dsh-page-op` (offscreen → SW). */
interface PageOpRequest {
  k: 'dsh-page-op'
  tabId: number
  op: 'extract' | 'click' | 'canvas-click'
  index?: number
}

function isPageOpRequest(message: unknown): message is PageOpRequest {
  if (typeof message !== 'object' || message === null) return false
  const candidate = message as { k?: unknown; op?: unknown; tabId?: unknown }
  return candidate.k === 'dsh-page-op'
    && (candidate.op === 'extract' || candidate.op === 'click' || candidate.op === 'canvas-click')
    && typeof candidate.tabId === 'number'
}

/** The one injected operation (serialized by chrome.scripting; args only). */
function pageOpFunc(op: 'extract' | 'click' | 'canvas-click', index: number | null): unknown {
  const selectorFor = (): string => op === 'canvas-click' ? 'canvas' : 'button, a, [role="button"], canvas'
  if (op === 'extract') {
    const text = (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 2000)
    const nodes = [...document.querySelectorAll('button, a, [role="button"], canvas')].slice(0, 24)
    const actions = nodes
      .map((node, nodeIndex) => ({ index: nodeIndex, tag: node.tagName.toLowerCase(), text: (node.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40) }))
      .filter(action => action.tag === 'canvas' || action.text.length > 0)
      .slice(0, 12)
    return JSON.stringify({ text, actions })
  }
  const nodes = [...document.querySelectorAll(selectorFor())].slice(0, 24)
  const node = nodes[index ?? -1] as HTMLElement | undefined
  if (node === undefined) return 'missing'
  if (op === 'canvas-click') {
    const rect = node.getBoundingClientRect()
    const x = Math.round(rect.left + rect.width / 2)
    const y = Math.round(rect.top + rect.height / 2)
    for (const type of ['pointerdown', 'pointerup', 'click']) {
      node.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, clientY: y, pointerId: 1 }))
    }
    return 'clicked'
  }
  node.click()
  return 'clicked'
}

/** Run one page op via chrome.scripting (no debugger; background tabs fine). */
async function handlePageOpRequest(message: PageOpRequest): Promise<{ ok: boolean; result?: string; error?: string }> {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: message.tabId },
      func: pageOpFunc,
      args: [message.op, message.index ?? null],
    })
    const result = (results[0] as { result?: unknown } | undefined)?.result
    return { ok: true, result: typeof result === 'string' ? result : '' }
  } catch (err: unknown) {
    warn('页面注入操作失败：', errText(err))
    return { ok: false, error: errText(err) }
  }
}

/** Wire shape of `dsh-sentinel-capture` (offscreen → SW). */
interface SentinelCaptureRequest {
  k: 'dsh-sentinel-capture'
  tabId: number
}

function isSentinelCaptureRequest(message: unknown): message is SentinelCaptureRequest {
  return typeof message === 'object' && message !== null
    && (message as { k?: unknown }).k === 'dsh-sentinel-capture'
    && typeof (message as { tabId?: unknown }).tabId === 'number'
}

/** Wire shape of `dsh-sentinel-reload` (offscreen → SW): reload the tab and
    wait until its load settles (bounded), for reload-mode sentinel targets. */
interface SentinelReloadRequest {
  k: 'dsh-sentinel-reload'
  tabId: number
}

function isSentinelReloadRequest(message: unknown): message is SentinelReloadRequest {
  return typeof message === 'object' && message !== null
    && (message as { k?: unknown }).k === 'dsh-sentinel-reload'
    && typeof (message as { tabId?: unknown }).tabId === 'number'
}

/** Wait for one tab's next `status: complete` (bounded; resolves anyway). */
function waitForTabComplete(tabId: number, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    let settled = false
    const done = (): void => {
      if (settled) return
      settled = true
      chrome.tabs.onUpdated.removeListener(onUpdated)
      clearTimeout(timer)
      resolve()
    }
    const onUpdated = (updateTabId: number, changeInfo: { status?: string }): void => {
      if (updateTabId === tabId && changeInfo.status === 'complete') done()
    }
    const timer = setTimeout(done, timeoutMs)
    chrome.tabs.onUpdated.addListener(onUpdated)
  })
}

/** Reload the target tab (tabs.reload — debugger-free) and wait for it. */
async function handleSentinelReloadRequest(message: SentinelReloadRequest): Promise<{ ok: boolean; error?: string }> {
  try {
    await chrome.tabs.reload(message.tabId)
    await waitForTabComplete(message.tabId, 8000)
    return { ok: true }
  } catch (err: unknown) {
    warn('哨兵刷新页面失败：', errText(err))
    return { ok: false, error: errText(err) }
  }
}

/** Capture the target tab for the sentinel's visual mode: activate it in
    its own window (captureVisibleTab reads the VISIBLE tab; no focus steal),
    then shoot at OCR-legible quality. */
async function handleSentinelCaptureRequest(message: SentinelCaptureRequest): Promise<{ ok: boolean; dataUrl?: string; error?: string }> {
  try {
    const tab = await chrome.tabs.get(message.tabId)
    if (tab.windowId === undefined) return { ok: false, error: '无法定位标签页所在窗口' }
    if (!tab.active) await chrome.tabs.update(message.tabId, { active: true })
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 90 })
    return { ok: true, dataUrl }
  } catch (err: unknown) {
    warn('哨兵视觉帧采集失败：', errText(err))
    return { ok: false, error: errText(err) }
  }
}

// OAuth callback intercept: the platform redirects the approved browser to a
const OAUTH_INTERCEPT_RULE_ID = 1
const oauthInterceptRule = {
  id: OAUTH_INTERCEPT_RULE_ID,
  priority: 1,
  action: {
    type: 'redirect' as const,
    redirect: {
      regexSubstitution: `chrome-extension://${chrome.runtime.id}/oauth-relay.html?code=\\1&state=\\2`,
    },
  },
  condition: {
    regexFilter: `^http://127\\.0\\.0\\.1:${String(OAUTH_LOOPBACK_PORT)}/oauth/callback\\?code=([^&]+)&state=([^&]+)$`,
    resourceTypes: ['main_frame' as chrome.declarativeNetRequest.ResourceType],
  },
}
void chrome.declarativeNetRequest.updateDynamicRules({ addRules: [oauthInterceptRule], removeRuleIds: [OAUTH_INTERCEPT_RULE_ID] })
  .catch((err: unknown) => { warn('注册 OAuth 回调拦截规则失败：', errText(err)) })

chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
  if (isInteractionAlertRequest(message)) {
    // Off-panel wait visibility: arm/disarm the badge + notification. No
    // asynchronous response — the sender is fire-and-forget.
    void (message.kind === 'pending' ? armWaitAlert() : disarmWaitAlert()).catch((err: unknown) => {
      warn('处理交互提醒失败：', errText(err))
    })
    return false
  }
  if (isDownloadRequest(message)) {
    // Agent artifact downloads: chrome.downloads lives SW-side (the offscreen
    // engine document has neither the API nor a visible page to anchor from).
    void handleDownloadRequest(message).then((response) => {
      sendResponse(response)
    })
    return true // asynchronous sendResponse
  }
  if (isSenseCaptureRequest(message)) {
    // 实时陪看帧采集：captureVisibleTab 是 SW 专属 API（offscreen 没有）。
    void handleSenseCaptureRequest(message).then((response) => {
      sendResponse(response)
    })
    return true // asynchronous sendResponse
  }
  if (isPageOpRequest(message)) {
    // 哨兵/游戏的页面读取与点击：chrome.scripting 注入（不经 CDP 调试器
    // ——调试器通道与代理的调试会话互斥，后台检查会被 canceled_by_user 打断）。
    void handlePageOpRequest(message).then((response) => {
      sendResponse(response)
    })
    return true // asynchronous sendResponse
  }
  if (typeof message === 'object' && message !== null && (message as { k?: unknown }).k === 'dsh-manifest-version') {
    // offscreen documents lack chrome.runtime.getManifest; the SW reads it.
    sendResponse({ ok: true, version: chrome.runtime.getManifest().version })
    return false
  }
  if (isSentinelCaptureRequest(message)) {
    // 哨兵视觉帧采集：captureVisibleTab（先激活目标标签页到其窗口前台），
    // 高画质供端侧 OCR 读数。
    void handleSentinelCaptureRequest(message).then((response) => {
      sendResponse(response)
    })
    return true // asynchronous sendResponse
  }
  if (isSentinelReloadRequest(message)) {
    // 哨兵 reload 模式：tabs.reload + 等待加载完成（不经 CDP）。
    void handleSentinelReloadRequest(message).then((response) => {
      sendResponse(response)
    })
    return true // asynchronous sendResponse
  }
  if (isStorageRequest(message)) {
    // Offscreen documents lack chrome.storage bindings; the SW owns storage.
    void handleStorageRequest(message)
      .then((data) => {
        sendResponse({ ok: true, ...(data === undefined ? {} : { data }) } satisfies StorageResponse)
      })
      .catch((err: unknown) => {
        sendResponse({ ok: false, error: errText(err) } satisfies StorageResponse)
      })
    return true // asynchronous sendResponse
  }
  if (isCdpRequest(message)) {
    handleCdpRequest(message, sendResponse)
    return true // asynchronous sendResponse
  }
  if (isAgentCommand(message)) {
    switch (message.type) {
      case 'ping':
        // Answered by the SW itself — a diagnostics surface for the UI.
        sendResponse({ ok: true } satisfies AgentCommandResponse)
        return false
      case 'ensure_offscreen':
        void ensureOffscreen()
          .then((ok) => {
            sendResponse({ ok } satisfies AgentCommandResponse)
          })
          .catch((err: unknown) => {
            sendResponse({ ok: false, error: errText(err) } satisfies AgentCommandResponse)
          })
        return true
      case 'offscreen-ping':
        // The offscreen engine owns this answer; stay passive.
        return false
      case 'panel-window':
        // The SidePanel's host window: browser ops dock the operated tab here.
        notePanelWindow(message.windowId)
        sendResponse({ ok: true } satisfies AgentCommandResponse)
        return false
    }
  }
  return false // foreign messages: no asynchronous response
})

// ───────────────────────── debugger session mirroring ─────────────────────────

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId !== undefined) {
    // The reason rides into the controller so a nearby attach failure can
    // name its cause (canceled_by_user = the debugging notice bar was canceled).
    cdpController.handleDetached(source.tabId, reason)
    networkRecorder.forget(source.tabId)
  }
})

// Feed the page_network recorder; the recorder filters by per-tab capture
// state, so every Network.* event lands here and inactive tabs are cheap.
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId === undefined || params === undefined || !method.startsWith('Network.')) return
  networkRecorder.ingest(source.tabId, method, params as Record<string, unknown>)
})

// ───────────────────────── watchdog alarm ─────────────────────────

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === WATCHDOG_ALARM) {
    void watchdogCheck().catch((err: unknown) => {
      warn('看门狗检查失败：', errText(err))
    })
    return
  }
  // The watch-sentinel tick: forward to the offscreen engine (the SW has no
  // page/worker access; the engine host listens for this message).
  if (alarm.name === 'dsh-sentinel-tick') {
    void chrome.runtime.sendMessage({ k: 'dsh-sentinel-tick' }).catch(() => {
      // Offscreen asleep: the next tick retries (alarms keep firing).
    })
  }
})

try {
  void chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 1 })
} catch (err) {
  warn('创建看门狗定时器失败：', errText(err))
}

// The watch-sentinel's one-minute heartbeat: the engine paces per-target
// checks by their own interval, so a single tick carries every target.
try {
  void chrome.alarms.create('dsh-sentinel-tick', { periodInMinutes: 1 })
} catch (err) {
  warn('创建哨兵定时器失败：', errText(err))
}

// ───────────────────────── side panel & startup recovery ─────────────────────────

try {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })
} catch (err) {
  warn('设置工具栏点击打开面板失败：', errText(err))
}

// Toolbar-icon right-click「进入首页」: opens the full-page workstation tab
// (the dsh-desktop-like posture). The action context keeps the entry scoped
// to this extension's own menu.
const HOME_MENU_ID = 'open-home'
try {
  chrome.contextMenus.create({
    id: HOME_MENU_ID,
    title: chrome.i18n.getMessage('homeMenu'),
    contexts: ['action'],
  }, () => {
    // A re-register on every SW restart throws "duplicate id" unless the
    // stale menu is cleared first — swallow that races' expected failure.
    void chrome.runtime.lastError
  })
} catch (err) {
  warn('注册首页右键菜单失败：', errText(err))
}
chrome.contextMenus.onClicked.addListener((info) => {
  if (info.menuItemId !== HOME_MENU_ID) return
  void chrome.tabs.create({ url: chrome.runtime.getURL('sidepanel.html?view=full') })
})

// First install / extension update: open the side panel so the user sees the
// UI immediately instead of hunting for the toolbar icon.
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install' || details.reason === 'update') {
    void chrome.windows.getCurrent().then((w) => {
      if (w.id !== undefined) void chrome.sidePanel.open({ windowId: w.id }).catch(() => {})
    }).catch(() => {})
  }
})

// SW (re)start: re-adopt debugger sessions this extension still holds (the
// in-memory attach map was lost, the browser layer stayed attached), and make
// sure the engine document exists.
void (async () => {
  await cdpController.recoverFromBrowserState()
  await ensureOffscreen()
})().catch((err: unknown) => {
  warn('后台启动恢复失败：', errText(err))
})
