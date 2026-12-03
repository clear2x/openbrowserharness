/**
 * Agent tab group: tabs the agent opens collect into one labeled Chrome tab
 * group, so the agent's workspace stays visually separate from the user's own
 * tabs. The group id survives Service Worker restarts in
 * chrome.storage.session. Everything here is best-effort presentation: a
 * grouping failure must never break the underlying tab operation.
 * @module background/agent-tab-group
 */

const AGENT_GROUP_KEY = 'dsh-agent-tab-group'

/** The visible group label and color (set once at group creation). */
const GROUP_TITLE = 'Agent'
const GROUP_COLOR = 'blue'

/** In-memory cache; restored from session storage on first use. */
let cachedGroup: { windowId: number; groupId: number } | undefined

function persistGroup(group: { windowId: number; groupId: number } | undefined): void {
  cachedGroup = group
  if (group === undefined) {
    void chrome.storage.session.remove(AGENT_GROUP_KEY).catch(() => {})
    return
  }
  void chrome.storage.session.set({ [AGENT_GROUP_KEY]: group }).catch(() => {
    // Session storage unavailable (rare) — the in-memory id still works.
  })
}

async function restoreGroup(): Promise<void> {
  if (cachedGroup !== undefined) return
  try {
    const stored = await chrome.storage.session.get(AGENT_GROUP_KEY)
    const group = stored[AGENT_GROUP_KEY]
    if (
      typeof group === 'object' && group !== null
      && typeof (group as { windowId?: unknown }).windowId === 'number'
      && typeof (group as { groupId?: unknown }).groupId === 'number'
    ) {
      cachedGroup = { windowId: (group as { windowId: number }).windowId, groupId: (group as { groupId: number }).groupId }
    }
  } catch {
    // Falls through: grouping degrades to creating a fresh group.
  }
}

/**
 * Add `tabId` to the agent's tab group, creating the group on first use and
 * reusing the cached group while it still exists in the tab's window. A
 * stale id (group ungrouped/closed) falls back to creating a new group.
 * @param tabId - the agent-opened tab.
 */
export async function groupAgentTab(tabId: number): Promise<void> {
  try {
    await restoreGroup()
    const tab = await chrome.tabs.get(tabId)
    if (tab.windowId === undefined) return
    if (cachedGroup !== undefined && cachedGroup.windowId === tab.windowId) {
      try {
        await chrome.tabGroups.get(cachedGroup.groupId)
        await chrome.tabs.group({ tabIds: [tabId], groupId: cachedGroup.groupId })
        return
      } catch {
        // The cached group is gone; drop it and create a fresh one below.
        cachedGroup = undefined
      }
    }
    const groupId = await chrome.tabs.group({ tabIds: [tabId] })
    await chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: GROUP_COLOR })
    persistGroup({ windowId: tab.windowId, groupId })
  } catch {
    // Grouping is presentation; the tab operation itself must proceed.
  }
}
