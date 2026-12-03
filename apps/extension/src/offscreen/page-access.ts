/**
 * page-access: the offscreen→SW debugger-free page faces for the watch
 * sentinel and the game agent. Text/element extraction and clicks run via
 * chrome.scripting's one fixed operation function; frames via
 * captureVisibleTab — because the CDP debugger is exclusive per tab and a
 * background sentinel check collides with the agent's own debugging sessions
 * (canceled_by_user, batch 291 probe evidence).
 *
 * @module page-access
 */

/** One extracted page state (the game agent's perception shape). */
export interface ExtractedPage {
  text: string
  actions: Array<{ index: number; tag: string; text: string }>
}

/** One runtime-message reply envelope. */
type Reply = { ok: boolean; result?: string; error?: string } | { ok: boolean; dataUrl?: string; error?: string }

/** Send one request to the SW and await its reply. */
async function request<T extends Reply>(message: unknown): Promise<T> {
  const response = await chrome.runtime.sendMessage(message) as T | undefined
  if (response === undefined) throw new Error('页面注入操作无响应（SW 未应答）')
  return response
}

/** Run one op and unwrap the string result. */
async function runOp(tabId: number, op: 'click' | 'canvas-click', index: number): Promise<void> {
  const reply = await request<{ ok: boolean; result?: string; error?: string }>({ k: 'dsh-page-op', tabId, op, index })
  if (!reply.ok) throw new Error(reply.error ?? '页面注入操作失败')
}

/**
 * Read one tab's state: body text plus the clickable candidate actions
 * (background tabs fine, no debugger attached).
 * @param tabId - the target tab.
 */
export async function extractPage(tabId: number): Promise<ExtractedPage> {
  const reply = await request<{ ok: boolean; result?: string; error?: string }>({ k: 'dsh-page-op', tabId, op: 'extract' })
  if (!reply.ok) throw new Error(reply.error ?? '页面文本抽取失败')
  const parsed = JSON.parse(reply.result ?? '{"text":"","actions":[]}') as Partial<ExtractedPage>
  return {
    text: typeof parsed.text === 'string' ? parsed.text : '',
    actions: Array.isArray(parsed.actions) ? parsed.actions : [],
  }
}

/** Read one tab's body text only (the sentinel's text mode). */
export async function pageText(tabId: number): Promise<string> {
  return (await extractPage(tabId)).text
}

/** Click one candidate element (buttons/links/role=button/canvas list order). */
export async function clickElement(tabId: number, index: number): Promise<void> {
  await runOp(tabId, 'click', index)
}

/** Pointer-click one canvas at its center (visual games). */
export async function clickCanvasCenter(tabId: number, index: number): Promise<void> {
  await runOp(tabId, 'canvas-click', index)
}

/**
 * Capture one tab for the sentinel's visual mode (activates the tab in its
 * own window; captureVisibleTab is SW-only).
 * @param tabId - the target tab.
 * @returns the JPEG data URL at OCR-legible quality.
 */
export async function captureTab(tabId: number): Promise<string> {
  const reply = await request<{ ok: boolean; dataUrl?: string; error?: string }>({ k: 'dsh-sentinel-capture', tabId })
  if (!reply.ok || reply.dataUrl === undefined) throw new Error(reply.error ?? '哨兵视觉帧采集失败')
  return reply.dataUrl
}

/**
 * Reload one tab and wait for its load to settle (the sentinel's reload
 * mode; tabs.reload runs SW-side — debugger-free).
 * @param tabId - the target tab.
 */
export async function reloadTab(tabId: number): Promise<void> {
  const reply = await request<{ ok: boolean; error?: string }>({ k: 'dsh-sentinel-reload', tabId })
  if (!reply.ok) throw new Error(reply.error ?? '哨兵刷新页面失败')
}
