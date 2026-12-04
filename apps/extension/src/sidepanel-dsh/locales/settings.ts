/**
 * Copy of the settings root and the shell's transport and workspace helpers.
 * The transport refusals surface in the shell's notices, so they follow the
 * locale like any other copy. The former services panel's rows live here as
 * their own categorized sections.
 *
 * @module extension-shell-locales-settings
 */

export const settingsZh = {
  'settings.title': '设置',
  'settings.back': '返回',
  'settings.closeLabel': '关闭设置',
  'settings.loading': '设置加载中…',
  'settings.general': '通用设置',
  'settings.updateAvailable': '设置（有新版本发布）',
  'settings.services.account': '账号',
  'settings.services.credentials': '凭证',
  'settings.services.mcp': 'MCP',
  'settings.services.aiLocal': '本地 AI',
  'settings.services.about': '关于',

  'rpc.runtimeUnavailable': 'chrome.runtime 在当前环境不可用',
  'rpc.bridgeDisconnected': 'dsh-api 桥已断开',
  'rpc.timeout': 'dsh-api RPC 超时',

  'workspace.pickerUnsupported': '此浏览器不支持选择本地文件夹',
} as const

export type SettingsLocaleKey = keyof typeof settingsZh

export const settingsEn: Record<SettingsLocaleKey, string> = {
  'settings.title': 'Settings',
  'settings.back': 'Back',
  'settings.closeLabel': 'Close settings',
  'settings.loading': 'Loading settings…',
  'settings.general': 'General',
  'settings.updateAvailable': 'Settings (a new version is available)',
  'settings.services.account': 'Account',
  'settings.services.credentials': 'Credentials',
  'settings.services.mcp': 'MCP',
  'settings.services.aiLocal': 'Local AI',
  'settings.services.about': 'About',

  'rpc.runtimeUnavailable': 'chrome.runtime is unavailable in this environment',
  'rpc.bridgeDisconnected': 'The dsh-api bridge disconnected',
  'rpc.timeout': 'The dsh-api RPC timed out',

  'workspace.pickerUnsupported': 'This browser cannot pick a local folder',
}
