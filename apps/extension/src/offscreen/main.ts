/**
 * Offscreen engine-host entry: boots the dsh harness inside the extension's
 * long-lived offscreen document — the browser twin of the web shell's
 * `boot.tsx`, minus everything file- or yml-backed.
 *
 * Boot chain (mirrors the web kernel's plugin face):
 * 1. patch the `process` global (FIRST import — vendor loader probes it at
 *    construction time);
 * 2. `new Context()` → `ctx.plugin(Loader)` → replace the loader's Node
 *    module-system hook with a STATIC module map (name → namespace import:
 *    no files, no yml, no dynamic fetch in an extension page);
 * 3. await the settings store so the pre-configured `main` agent starts on
 *    the user's current model, then `loader.create({ name, config })` one
 *    entry per composition row (configs copied from the headless/base yml
 *    rows of the same id);
 * 4. `loader.await()` → sweep every entry ACTIVE (fail loud, keep the host
 *    alive) → resume the most recent persisted session through the ui-bridge
 *    handle → mount the user-plugin host (storage-declared plugins evaluated
 *    in the manifest-sandboxed iframe, event names bridged onto ctx) → start
 *    the 20s heartbeat toward the Service Worker.
 *
 * The document itself is owned by the background watchdog: it recreates this
 * page when its liveness probe fails, and this entry re-runs the whole chain
 * on every (re)load. Nothing is exported — the module IS the entry point.
 */

import '../shims/globals.ts'

import { Context } from '@deepseek-ai/cordis'
import type { FiberState } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import * as Timer from '@deepseek-ai/cordis-plugin-timer'
import * as LlmRuntime from '@deepseek-ai/dsh-llm'
import * as llmRetry from '@deepseek-ai/dsh-llm-retry'
import * as BrowserSeam from '@deepseek-ai/dsh-browser'
import * as SessionStore from '@deepseek-ai/dsh-session'
import * as SessionPersistenceIndexedDb from '@deepseek-ai/dsh-session-persistence-indexeddb'
import * as sessionCheckpointPolicy from '@deepseek-ai/dsh-session-checkpoint-policy'
import * as TokenMeter from '@deepseek-ai/dsh-token-meter'
import * as compactionBasic from '@deepseek-ai/dsh-compaction-basic'
import * as ToolRuntime from '@deepseek-ai/dsh-tools'
import * as nativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import * as ptcToolExecutor from '@deepseek-ai/dsh-tool-executor-ptc'
import * as chromePtcRuntime from '../chrome/ptc-runtime-sandbox.ts'
import * as chromeWebServerShim from '../chrome/web-server-shim.ts'
import Authorization from '@deepseek-ai/dsh-authorization/runtime'
import DeepSeekAccount from '@deepseek-ai/dsh-deepseek-account/runtime'
import * as accountAdapter from '@deepseek-ai/dsh-llm-deepseek-account'
import { isCapabilityEnabled } from '../chrome/browser-provider.ts'
import { onStorageChanged } from '../chrome/storage-client.ts'
import { startMcpServer, stopMcpServer } from './mcp-server.ts'
import { MCP_SERVER_CAPABILITY_KEY, PTC_MODE_CAPABILITY_KEY } from '../shared/capability-keys.ts'
import * as SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as AgentRegistry from '@deepseek-ai/dsh-agent'
import * as AgentDefaultModel from '@deepseek-ai/dsh-agent-default-model'
import * as AgentLoop from '@deepseek-ai/dsh-agent-loop'
import * as toolTodo from '@deepseek-ai/dsh-tool-todo'
import * as timeoutPolicy from '@deepseek-ai/dsh-tool-call-timeout-policy'
import * as repeatToolReminder from '@deepseek-ai/dsh-repeat-tool-reminder'
import * as timeContext from '@deepseek-ai/dsh-time-context'
import * as toolBrowser from '@deepseek-ai/dsh-tool-browser'
import * as toolAskUser from '@deepseek-ai/dsh-tool-ask-user'
import * as userApproval from '@deepseek-ai/dsh-user-approval'
import * as WebSeam from '@deepseek-ai/dsh-web'
import * as WebSearchDeepseek from '@deepseek-ai/dsh-web-search-deepseek'
import * as toolWeb from '@deepseek-ai/dsh-tool-web'
import * as mcpManager from '@deepseek-ai/dsh-mcp-manager'
import * as mcpResources from '@deepseek-ai/dsh-mcp-resources'
// Imported through the packages' `./runtime` export subpaths rather than
// their root names: the repo's tsconfig paths remap the root specifiers to
// workspace SOURCE, and the schedule service's source carries a type-only
// import of the desktop API chain (session-controller → gateway) whose types
// conflict with this program's preset surface. The runtime subpath resolves
// through node_modules to the built declarations + bundle, so the composite
// program never sees that source.
import * as scheduleService from '@deepseek-ai/dsh-schedule/runtime'
import * as toolSchedule from '@deepseek-ai/dsh-tool-schedule/runtime'
import * as chromeCredentials from '../chrome/credentials.ts'
import * as chromeLlm from '../chrome/llm.ts'
import * as chromeBrowserProvider from '../chrome/browser-provider.ts'
import * as chromeAttachmentStore from '../chrome/attachment-store.ts'
import * as uiBridgePlugin from '../chrome/ui-bridge.ts'
import { uiBridge } from '../chrome/ui-bridge.ts'
import * as chromeApiBridge from '../chrome/api-bridge.ts'
import * as chromeAskBridge from '../chrome/chrome-ask-bridge.ts'
import * as chromeToolGate from './chrome-tool-gate.ts'
import * as permissionMode from './permission-mode.ts'
import * as userPluginTools from './user-plugin-tools.ts'
import * as siteLearn from './site-learn.ts'
import * as reflectGuard from './reflect-guard.ts'
import * as chromeToolGroups from './chrome-tool-groups.ts'
import * as chromeSkillStorage from '../chrome/skill-storage.ts'
import * as chromeSkillWrite from './chrome-skill-write.ts'
import * as chromeDownloadTool from './chrome-download-tool.ts'
import * as chromeVideoIndexTool from './chrome-video-index-tool.ts'
import * as chromeAiRuntime from './chrome-ai-runtime.ts'
import * as chromeAiLocalAssist from './chrome-ai-local-assist.ts'
import * as chromePageFindTool from './chrome-page-find-tool.ts'
import * as chromePageBatchTool from './chrome-page-batch-tool.ts'
import * as chromeSenseNowTool from './chrome-sense-now-tool.ts'
import * as chromeSentinelTool from './chrome-sentinel-tool.ts'
import * as chromeSentinelHost from './chrome-sentinel-host.ts'
import * as chromeGameTool from './chrome-game-tool.ts'
import * as SkillRegistry from '@deepseek-ai/dsh-skill'
import * as toolSkill from '@deepseek-ai/dsh-tool-skill'
import SessionTitle from '@deepseek-ai/dsh-session-title'
import * as sessionTitleFirstPromptLlm from '@deepseek-ai/dsh-session-title-first-prompt-llm'
import * as userQuestions from '@deepseek-ai/dsh-user-questions'
import * as Commands from '@deepseek-ai/dsh-commands'
import * as commandFeedback from '@deepseek-ai/dsh-command-feedback'
import * as commandCompact from '@deepseek-ai/dsh-command-compact'
import * as planMode from '@deepseek-ai/dsh-plan-mode'
import GoalService from '@deepseek-ai/dsh-goal'
import * as goalRoundDriver from '@deepseek-ai/dsh-goal-round-driver'
import * as commandGoal from '@deepseek-ai/dsh-command-goal'
import * as toolGoal from '@deepseek-ai/dsh-tool-goal'
import * as toolSubagentControl from '@deepseek-ai/dsh-tool-subagent-control'
import AgentTeam from '@deepseek-ai/dsh-agent-team'
import * as toolAgentTeam from '@deepseek-ai/dsh-tool-agent-team'
import JobsLocal from '@deepseek-ai/dsh-jobs-local'
import * as toolJobs from '@deepseek-ai/dsh-tool-jobs'
import * as spillPolicy from '@deepseek-ai/dsh-spill-policy'
import * as compactionImageOffload from '@deepseek-ai/dsh-compaction-image-offload'
import * as compactionToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import OpfsFileSystem from '@deepseek-ai/dsh-fs-opfs'
import * as fsObservationPolicy from '@deepseek-ai/dsh-fs-observation-policy'
import * as toolFs from '@deepseek-ai/dsh-tool-fs'
import * as chromeFsSearch from '../chrome/fs-search.ts'
import * as extensionFsLocal from './extension-fs-local.ts'
import WorkingDirectoryService from '@deepseek-ai/dsh-working-directory'
import * as toolWorkingDirectory from '@deepseek-ai/dsh-tool-working-directory'
import SessionProjection from '@deepseek-ai/dsh-session-projection'
import Subagents from '@deepseek-ai/dsh-subagent'
import * as SubagentSpawnInProcess from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as SubagentForkInProcess from '@deepseek-ai/dsh-subagent-fork-in-process'
import * as toolSubagent from '@deepseek-ai/dsh-tool-subagent'
import * as StorageHub from '@deepseek-ai/dsh-storage'
import * as chromeStorageKv from '../chrome/storage-kv.ts'
import { UserPluginHost, setUserPluginHost } from '../chrome/user-plugins.ts'
import * as storageDomain from '@deepseek-ai/dsh-storage-domain'
import * as messageFeedback from '@deepseek-ai/dsh-message-feedback'
import { DEFAULT_DB_NAME } from '@deepseek-ai/dsh-session-persistence-indexeddb'
import { DEFAULT_MODEL, initSettingsCache, readEngineSettings, resolveActiveProvider, writeEngineSettings } from '../chrome/settings-store'
import { PROVIDER_PRESETS } from '../chrome/llm-providers.ts'
import { readDeclaredProfiles } from '../chrome/custom-providers.ts'
import { AGENT_CHANNEL } from '../shared/protocol'

function log(...args: unknown[]): void {
  console.log('[dsh-offscreen]', ...args)
}

function warn(...args: unknown[]): void {
  console.warn('[dsh-offscreen]', ...args)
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

// ───────────────────────── static module map ─────────────────────────

/**
 * Every loader entry name this host can import, mapped to its statically
 * bundled module namespace. The loader's `unwrapExports` normalizes ESM/CJS
 * shapes; function plugins deliberately ship NAMED exports only (a `default`
 * would be unwrapped to a bare function and lose their `inject`/`Config` —
 * see the agent-spine-demo module comment and docs/postmortem/0001).
 */
const MODULES: Readonly<Record<string, object>> = {
  '@deepseek-ai/cordis-plugin-timer': Timer,
  '@deepseek-ai/dsh-llm': LlmRuntime,
  '@deepseek-ai/dsh-llm-retry': llmRetry,
  '@deepseek-ai/dsh-browser': BrowserSeam,
  '@deepseek-ai/dsh-session': SessionStore,
  '@deepseek-ai/dsh-session-persistence-indexeddb': SessionPersistenceIndexedDb,
  '@deepseek-ai/dsh-session-checkpoint-policy': sessionCheckpointPolicy,
  '@deepseek-ai/dsh-token-meter': TokenMeter,
  '@deepseek-ai/dsh-compaction-basic': compactionBasic,
  '@deepseek-ai/dsh-compaction-image-offload': compactionImageOffload,
  '@deepseek-ai/dsh-compaction-tool-result-pruner': compactionToolResultPruner,
  '@deepseek-ai/dsh-tools': ToolRuntime,
  '@deepseek-ai/dsh-tool-executor-native': nativeToolExecutor,
  '@deepseek-ai/dsh-tool-executor-ptc': ptcToolExecutor,
  'chrome-ptc-runtime': chromePtcRuntime,
  'chrome-web-server-shim': chromeWebServerShim,
  '@deepseek-ai/dsh-authorization': Authorization,
  '@deepseek-ai/dsh-deepseek-account': DeepSeekAccount,
  '@deepseek-ai/dsh-llm-deepseek-account': accountAdapter,
  '@deepseek-ai/dsh-system-prompt': SystemPrompt,
  '@deepseek-ai/dsh-agent': AgentRegistry,
  '@deepseek-ai/dsh-agent-default-model': AgentDefaultModel,
  '@deepseek-ai/dsh-agent-loop': AgentLoop,
  '@deepseek-ai/dsh-tool-todo': toolTodo,
  '@deepseek-ai/dsh-tool-call-timeout-policy': timeoutPolicy,
  '@deepseek-ai/dsh-repeat-tool-reminder': repeatToolReminder,
  '@deepseek-ai/dsh-time-context': timeContext,
  '@deepseek-ai/dsh-tool-browser': toolBrowser,
  '@deepseek-ai/dsh-tool-ask-user': toolAskUser,
  '@deepseek-ai/dsh-user-approval': userApproval,
  '@deepseek-ai/dsh-web': WebSeam,
  '@deepseek-ai/dsh-web-search-deepseek': WebSearchDeepseek,
  '@deepseek-ai/dsh-tool-web': toolWeb,
  '@deepseek-ai/dsh-mcp-manager': mcpManager,
  '@deepseek-ai/dsh-mcp-resources': mcpResources,
  '@deepseek-ai/dsh-schedule': scheduleService,
  '@deepseek-ai/dsh-tool-schedule': toolSchedule,
  'chrome-credentials': chromeCredentials,
  'chrome-llm': chromeLlm,
  'chrome-browser-provider': chromeBrowserProvider,
  'ui-bridge': uiBridgePlugin,
  'chrome-api-bridge': chromeApiBridge,
  'chrome-ask-bridge': chromeAskBridge,
  'chrome-tool-gate': chromeToolGate,
  'permission-mode': permissionMode,
  'chrome-user-plugin-tools': userPluginTools,
  'chrome-site-learn': siteLearn,
  'chrome-reflect-guard': reflectGuard,
  'chrome-tool-groups': chromeToolGroups,
  'chrome-skill-storage': chromeSkillStorage,
  'chrome-skill-write': chromeSkillWrite,
  'chrome-download-tool': chromeDownloadTool,
  'chrome-video-index-tool': chromeVideoIndexTool,
  'chrome-ai-runtime': chromeAiRuntime,
  'chrome-ai-local-assist': chromeAiLocalAssist,
  'chrome-page-find-tool': chromePageFindTool,
  'chrome-page-batch-tool': chromePageBatchTool,
  'chrome-sense-now-tool': chromeSenseNowTool,
  'chrome-sentinel-tool': chromeSentinelTool,
  'chrome-sentinel-host': chromeSentinelHost,
  'chrome-game-tool': chromeGameTool,
  'chrome-attachment-store': chromeAttachmentStore,
  '@deepseek-ai/dsh-skill': SkillRegistry,
  '@deepseek-ai/dsh-tool-skill': toolSkill,
  '@deepseek-ai/dsh-session-title': SessionTitle,
  '@deepseek-ai/dsh-session-title-first-prompt-llm': sessionTitleFirstPromptLlm,
  '@deepseek-ai/dsh-user-questions': userQuestions,
  '@deepseek-ai/dsh-commands': Commands,
  '@deepseek-ai/dsh-command-feedback': commandFeedback,
  '@deepseek-ai/dsh-command-compact': commandCompact,
  '@deepseek-ai/dsh-plan-mode': planMode,
  '@deepseek-ai/dsh-goal': GoalService,
  '@deepseek-ai/dsh-goal-round-driver': goalRoundDriver,
  '@deepseek-ai/dsh-command-goal': commandGoal,
  '@deepseek-ai/dsh-tool-goal': toolGoal,
  '@deepseek-ai/dsh-jobs-local': JobsLocal,
  '@deepseek-ai/dsh-tool-jobs': toolJobs,
  '@deepseek-ai/dsh-fs-opfs': OpfsFileSystem,
  'extension-fs-local': extensionFsLocal,
  '@deepseek-ai/dsh-fs-observation-policy': fsObservationPolicy,
  '@deepseek-ai/dsh-tool-fs': toolFs,
  'chrome-fs-search': chromeFsSearch,
  '@deepseek-ai/dsh-working-directory': WorkingDirectoryService,
  '@deepseek-ai/dsh-tool-working-directory': toolWorkingDirectory,
  '@deepseek-ai/dsh-spill-policy': spillPolicy,
  '@deepseek-ai/dsh-session-projection': SessionProjection,
  '@deepseek-ai/dsh-subagent': Subagents,
  '@deepseek-ai/dsh-subagent-spawn-in-process': SubagentSpawnInProcess,
  '@deepseek-ai/dsh-subagent-fork-in-process': SubagentForkInProcess,
  '@deepseek-ai/dsh-tool-subagent-control': toolSubagentControl,
  '@deepseek-ai/dsh-agent-team': AgentTeam,
  '@deepseek-ai/dsh-tool-agent-team': toolAgentTeam,
  '@deepseek-ai/dsh-tool-subagent': toolSubagent,
  '@deepseek-ai/dsh-storage': StorageHub,
  'chrome-storage-kv': chromeStorageKv,
  '@deepseek-ai/dsh-storage-domain': storageDomain,
  '@deepseek-ai/dsh-message-feedback': messageFeedback,
}

/** One composition row: the loader entry name plus its config (if any). */
interface CompositionRow {
  name: string
  config?: Record<string, unknown>
}

/**
 * The composition line (rows and config shapes copied from the
 * `examples/headless-agent/cordis.yml` / `packages/bundle/base/cordis.patch.yml`
 * rows of the same id, minus the Node-backed plugins this host replaces).
 */
function compositionRows(model: string, provider: string, ptcMode: boolean, defaultReasoningEffort?: string): CompositionRow[] {
  return [
    { name: '@deepseek-ai/cordis-plugin-timer' },
    { name: '@deepseek-ai/dsh-llm' },
    { name: '@deepseek-ai/dsh-llm-retry' },
    // The browser seam (ctx.browser): the CDP provider below and the
    // model-facing tool suite both inject it; omitted config auto-selects
    // the single registered provider.
    { name: '@deepseek-ai/dsh-browser' },
    { name: '@deepseek-ai/dsh-session' },
    {
      name: '@deepseek-ai/dsh-session-persistence-indexeddb',
      config: { dbName: DEFAULT_DB_NAME, legacyUnknownEventRepair: true },
    },
    // ── 调度自动化（schedule）：任务存于 chrome 后端 storage 域，到期投递
    // follow-up 到目标会话（schedule_* 四工具入列）。放 IndexedDB 持久层之后
    // （inject 它与 storageDomain/agents/sessions）。──
    { name: '@deepseek-ai/dsh-schedule' },
    { name: '@deepseek-ai/dsh-session-checkpoint-policy' },
    { name: '@deepseek-ai/dsh-token-meter' },
    {
      name: '@deepseek-ai/dsh-compaction-basic',
      config: {
        thresholdRatio: 0.8,
        retainRatio: 0.16,
        maxTokens: 8192,
        compactionRetries: 1,
      },
    },
    // Compaction enhancers (base yml twins): image-offload repairs provider
    // IMAGE_OFFLOAD_REQUIRED failures in-session; the pruner trims retained
    // tool results during summary so long browser sessions keep token economy.
    { name: '@deepseek-ai/dsh-compaction-image-offload' },
    { name: '@deepseek-ai/dsh-compaction-tool-result-pruner' },
    { name: '@deepseek-ai/dsh-tools' },
    // The base yml's executor rows: the loop refuses to run a turn without a
    // selected executor ("The selected tool executor is unavailable"), so the
    // chosen executor mounts right after ctx.tools. Native direct-tool calls
    // are the default; the PTC 模式 capability flips the composition to the
    // program executor (`run_code`) — the desktop demo:ptc deployment posture,
    // read from chrome.storage at boot (a toggle applies at the next reload).
    ...(ptcMode
      ? [
        { name: 'chrome-ptc-runtime' },
        { name: '@deepseek-ai/dsh-tool-executor-ptc' },
      ]
      : [{ name: '@deepseek-ai/dsh-tool-executor-native' }]),
    { name: '@deepseek-ai/dsh-system-prompt', config: { persona: '' } },
    { name: '@deepseek-ai/dsh-agent' },
    {
      name: '@deepseek-ai/dsh-agent-default-model',
      // The persisted effort posture rides the default selection: a session
      // created without an explicit selection would otherwise bind the route
      // WITHOUT an effort and silently drop the chip's promised thinking.
      config: {
        provider,
        model,
        ...(defaultReasoningEffort === undefined ? {} : { reasoningEffort: defaultReasoningEffort }),
      },
    },
    {
      name: '@deepseek-ai/dsh-agent-loop',
      config: {
        agents: [
          // Stable identity: every engine (re)start restores-or-creates the
          // same durable conversation through the loop's native cold-recovery
          // path (prepare/load + synthetic turn closers).
          { id: 'main', sessionId: 'session-main', provider, model },
        ],
      },
    },
    { name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } },

    // ── web 搜索（base/cordis.patch.yml 同 id 行的浏览器镜像）：web 能力缝 →
    // DeepSeek 搜索提供者（Messages 端点，复用 DEEPSEEK_API_KEY 凭据）→
    // 模型面 web_search 工具。fetch 保持禁用：该提供者推迟 SSRF 防护，扩展
    // 宿主不挂 fetch 提供者，模型不会自行选择请求目标。
    { name: '@deepseek-ai/dsh-web', config: { searchProvider: 'deepseek-official' } },
    { name: '@deepseek-ai/dsh-web-search-deepseek', config: { apiKeyEnv: 'DEEPSEEK_API_KEY' } },
    // web 工具面：扩展只暴露 web_search（页面内容走浏览器工具面的
    // dom-snapshot，超长页面文本由它本地抽取式压缩）。60s 搜索预算对慢源
    // 更宽容。
    { name: '@deepseek-ai/dsh-tool-web', config: { fetch: false, searchTimeoutMs: 60000 } },

    // ── 守卫/上下文（浏览器安全子集）：工具超时、重复调用提醒、时间上下文。
    // 陪看采样器（sense_now）对重复链透明：同参 watch 每次返回新帧（合法的
    // 连续采样被误判成原地打转，日志批278-b 实证），exclude 即不计数不复位。──
    { name: '@deepseek-ai/dsh-tool-call-timeout-policy' },
    { name: '@deepseek-ai/dsh-repeat-tool-reminder', config: { thresholds: [3, 5, 8], argumentsPreviewChars: 500, exclude: ['sense_now'] } },
    { name: '@deepseek-ai/dsh-time-context', config: { refreshIntervalMs: 60000 } },

    // ── dsh 特性保留：skills / plan / goal / jobs / commands / 标题 / 子代理 ──
    { name: '@deepseek-ai/dsh-skill' },
    { name: 'chrome-skill-storage' },
    { name: '@deepseek-ai/dsh-tool-skill' },
    { name: 'chrome-skill-write' },
    // Agent artifact downloads: chrome.downloads routes the tool's data URL
    // into the user's Downloads directory (see chrome-download-tool.ts).
    { name: 'chrome-download-tool' },
    { name: '@deepseek-ai/dsh-session-title', config: { fallbackMaxWords: 5, fallbackMaxBytes: 40, maxTitleBytes: 80 } },
    { name: '@deepseek-ai/dsh-session-title-first-prompt-llm', config: { targetWords: 5, targetCjkCharacters: 10, maxInputBytes: 4096, maxOutputTokens: 64, timeoutMs: 60000 } },
    // ── 交互底座：审批策略服务 → 问题服务 → ask_user_question 工具 ──
    { name: '@deepseek-ai/dsh-user-approval' },
    { name: '@deepseek-ai/dsh-user-questions' },
    { name: '@deepseek-ai/dsh-tool-ask-user', config: { mode: 'timed', timeout: 120 } },
    { name: '@deepseek-ai/dsh-commands' },
    { name: '@deepseek-ai/dsh-command-feedback' },
    { name: '@deepseek-ai/dsh-command-compact' },
    { name: '@deepseek-ai/dsh-plan-mode', config: { section: "You are in plan mode. Stay in plan mode until exit_plan_mode succeeds or the user switches the session mode. Imperative language to implement changes means plan the implementation, not execute it. A user's conversational agreement \u2014 including an answer confirming something you asked \u2014 approves nothing and does not end plan mode; fold the confirmed decision into the plan and submit it through exit_plan_mode." } },
    { name: '@deepseek-ai/dsh-goal' },
    { name: '@deepseek-ai/dsh-goal-round-driver' },
    { name: '@deepseek-ai/dsh-command-goal' },
    { name: '@deepseek-ai/dsh-tool-goal' },
    { name: '@deepseek-ai/dsh-jobs-local' },
    { name: '@deepseek-ai/dsh-tool-jobs' },

    // ── fs 能力缝（base yml fs 行的浏览器镜像）：OPFS 提供者（ctx.fs）→
    // 观测态策略 → 模型面 read/write/edit 工具。OPFS 的 origin 隔离本身就是
    // 约束边界（模型只能触碰本扩展 origin 的私有文件区），因此它替代 Node 侧
    // 的 landlock fs-sandbox 行；ctx.fs.sandboxMode 保持 undefined，工具套件
    // 不宣告升级字段。默认读写（base 行同款无 config），相对路径解析到 OPFS
    // 根 '/'。
    { name: '@deepseek-ai/dsh-fs-opfs' },
    // Decorates the OPFS provider's root with the virtual `local/` child: the
    // user-picked local folder (persisted handle via shared/dir-handles.ts)
    // becomes readable/writable by the model's file tools under /local/....
    // MUST mount after the fs-opfs row (inject `fs` waits for it).
    { name: 'extension-fs-local' },
    { name: '@deepseek-ai/dsh-fs-observation-policy' },
    { name: '@deepseek-ai/dsh-tool-fs' },
    // The base yml's tool-fs-search row, ported to the browser: glob/grep
    // walk the OPFS tree over ctx.fs instead of spawning ripgrep (no
    // subprocess seam). Mounts after the read/write/edit tools it complements.
    { name: 'chrome-fs-search' },

    // 结果内联上限：约 50 KB（≈12.5k tokens，1 token≈4 字节）。超大结果转存
    // 附件并附截断提示——schema 键是 maxInlineTokens，传错键会静默禁用截断。
    { name: '@deepseek-ai/dsh-spill-policy', config: { maxInlineTokens: 12500 } },
    // The base yml's `working-directory` row: Session directories fold through
    // the projection registry, and tool-fs / subagent both inject the service —
    // without this row both fibers stay PENDING. 0.2.2 made `defaultDirectory`
    // required config (upstream falls back to `process.cwd()`, absent in the
    // browser); the OPFS root is the absolute fallback here.
    { name: '@deepseek-ai/dsh-working-directory', config: { defaultDirectory: '/' } },
    // The base yml's `tool-working-directory` row: the model-facing
    // working_directory read/cd tool over the service above.
    { name: '@deepseek-ai/dsh-tool-working-directory' },
    // The projection registry the subagent service's child catalog and the
    // api-bridge's subagent.* RPC face fold through (listChildren rejects a
    // deployment without it).
    { name: '@deepseek-ai/dsh-session-projection' },
    { name: '@deepseek-ai/dsh-subagent' },
    { name: '@deepseek-ai/dsh-subagent-spawn-in-process', config: { providerName: 'spawn' } },
    { name: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'spawn', toolName: 'subagent' } },
    // The base yml's fork pair: the in-process fork provider (children seed
    // from the parent's completed-turn prefix) plus a second tool-subagent
    // fiber exposing it as the subagent_fork delegation tool. fork children
    // inherit the parent conversation, so the tool omits the standalone prompt
    // argument (tool-subagent README).
    { name: '@deepseek-ai/dsh-subagent-fork-in-process', config: { providerName: 'fork' } },
    { name: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'fork', toolName: 'subagent_fork' } },
    // 模型面的子代理编排工具（list/wait/interrupt）：多个子代理并发时由模型自己管理。
    { name: '@deepseek-ai/dsh-tool-subagent-control' },
    // ── Team 任务板（base yml 行）：defaultEnabled 是 fork 的产品选择——扩展没有
    // 上游的 Team 设置面，默认开让每个新面板会话直接获得任务板与编排工具。
    { name: '@deepseek-ai/dsh-agent-team', config: { maxTasks: 256, defaultEnabled: true } },
    { name: '@deepseek-ai/dsh-tool-agent-team' },

    // ── 消息反馈侧车：KV 存储（chrome.storage 后端）+ 域层 + 服务 ──
    { name: '@deepseek-ai/dsh-storage' },
    { name: 'chrome-storage-kv' },
    { name: '@deepseek-ai/dsh-storage-domain', config: { backend: 'chrome' } },
    { name: '@deepseek-ai/dsh-message-feedback', config: { maxNoteBytes: 8192 } },
    // page_extract_text 超长文本走本地抽取式压缩（同 4000 字符预算下保留
    // 标题与高信息密度句，模型少一次「再取后半段」的往返）。
    { name: '@deepseek-ai/dsh-tool-browser', config: { extractTextCompression: true } },
    // 浏览器/文件变更权限闸门（permission/mode 四档矩阵 → ctx.approval）与
    // 面板交互桥（approval/question 帧推送 + respond 结算）。闸门为事件面
    // 插件，放在 dsh-tool-browser 之后保证工具已注册；permission-mode 服务
    // （会话权限旋钮 + plan 同步）供闸门折叠与 api-bridge RPC 读写。
    { name: 'permission-mode' },
    { name: 'chrome-tool-gate' },
    { name: 'chrome-ask-bridge' },
    { name: 'chrome-credentials' },
    // ── DeepSeek 账号族（base yml deepseek-account 行的浏览器镜像）：
    // 授权会话（PKCE）+ 账号 Host（登录/凭据/通知）。浏览器宿主没有
    // HTTP 服务器，`chrome-web-server-shim` 提供 webServer 标记并把中转页
    // 转发来的 OAuth 回调重派到 webserver/request 瀑布——上游监听器的
    // host/path/state 校验原样生效。desktopPlatform: null = web 客户端
    // 身份（base 行同款取值）。回调走回环端口拦截（shared/protocol.ts 的
    // OAUTH_LOOPBACK_PORT：平台 redirect_uri 只收回环 origin，SW 的
    // declarativeNetRequest 规则把跳转重定向到扩展内中转页）。
    { name: '@deepseek-ai/dsh-authorization' },
    { name: 'chrome-web-server-shim' },
    { name: '@deepseek-ai/dsh-deepseek-account', config: { desktopPlatform: null } },
    // The account LLM route: the adapter resolves the account grant token per
    // request through the credentials service (mounted above) and registers
    // the provider on ctx.llm's configurable directory.
    { name: '@deepseek-ai/dsh-llm-deepseek-account' },
    // ── MCP 服务器编队：Settings/插件注册的外部 MCP 服务器统一管理（默认
    // 空集——服务器经 typert remote 面增删），工具挂到 ctx.tools；资源面读
    // 同一编队。放 credentials 之后（模板 ${credential:REF} 经它解析）。──
    { name: '@deepseek-ai/dsh-mcp-manager' },
    { name: '@deepseek-ai/dsh-mcp-resources' },
    // ── 调度工具面（schedule_create/list/view/edit）：服务行上方已挂，
    // 工具行在服务后注册进 ctx.tools + systemPrompt 提示。──
    { name: '@deepseek-ai/dsh-tool-schedule' },
    // ── 附件能力缝（ctx.attachments）：OPFS 内容寻址图片存储。composer 图片
    // 经 session.prompt 晋升为 durable 引用，适配器与 session.attachment 读回。──
    { name: 'chrome-attachment-store' },
    { name: 'chrome-llm' },
    { name: 'chrome-browser-provider' },
    // ── 字幕优先的长视频索引问答（video_index）：B站字幕经 API 双通道拉取
    // 建索引（有 bilibili 标签页走页面通道带登录态，否则直连白名单端点），
    // 检索确定性路由，证据带时间戳与 EVID 引用。需要 fs（OPFS 索引存储）与
    // browser provider（页面通道），故排在两者之后；无审批闸门——请求 URL
    // 硬编码域名白名单，页面通道表达式模板固定（见 chrome-video-index-tool.ts）。
    { name: 'chrome-video-index-tool' },
    // ── 端侧 AI runtime（ctx.aiLocal）：模型目录（单模型 1GB 硬闸）+ 设备
    // 档位探测（WebGPU 真/软件回退/缺失、内置 Gemini Nano）+ 模型生命周期
    // 状态（OPFS）。推理引擎随各能力批落地，本行只挂管理面；需要 fs。──
    { name: 'chrome-ai-runtime' },
    // ── page_find_related（批277）：页面元素语义预筛——按任务对快照元素
    // 本地嵌入排序，大页面免翻截断快照。依赖 browser 缝与 ai-worker 嵌入
    // 管线（模型未装时工具执行报未安装，不阻断注册）。──
    { name: 'chrome-page-find-tool' },
    // ── 本地 AI 通用增强（chrome-ai-local-assist）：按已就绪模型动态注入
    // 系统提示词、注册通用网页 page_ocr / page_describe_image 工具，并在
    // 大页面 page_snapshot 与 page_screenshot 上自动借力本地模型。──
    { name: 'chrome-ai-local-assist', config: {} },
    // ── page_batch_actions（批278）：计划-批量执行——一次调用按序跑完
    // click/type/press/scroll/wait/navigate 计划（先整体校验后运行、失败
    // 即停回报进度、可变步骤间 readyState settle），把多轮 page_* 往返压成
    // 一轮。纯编排复用 provider 动作（人化点击/命中校验），不依赖端侧模型。
    { name: 'chrome-page-batch-tool' },
    // ── 实时陪看（sense_now）：活跃窗口可见页连续采样 → 差分留帧 → 拼图
    // 经附件面进模型（Sense Now 陪看的扩展原生镜像，阻塞 watch 改为有界
    // 轮次+agent 连续调用）。captureVisibleTab 走 SW 的 dsh-sense 通道，
    // 「网页截图」能力闸同一把；附件/路由门禁与 zoom 共用 image-evidence。
    { name: 'chrome-sense-now-tool' },
    // ── 哨兵（sentinel_check + 定时 watch-sentinel 引擎）：模型可单次前台
    // 检查页面异动（本地 Laya 判定）；chrome-sentinel-host 监听 SW 一分钟
    // tick 的转发，按各目标 interval 节拍跑 watch-sentinel 引擎（hash 硬
    // 过滤 → 本地判定 → 冷却 → 升级投递目标会话）。
    { name: 'chrome-sentinel-tool' },
    { name: 'chrome-sentinel-host' },
    // ── 游戏 Agent（game_play）：有界感知→决策→执行循环。引擎按设备档位
    // 自适应（真 GPU 用 Qwen3-0.6B 生成，其余用 Laya choice），低置信或
    // 模型未安装时如实回报下载建议并把状态交回主模型。
    { name: 'chrome-game-tool' },
    { name: 'ui-bridge' },
    // The ApiProxy service surface for the real dsh Web UI in the SidePanel
    // (named Port `dsh-api`): rpc round-trips, mux/host event streams, and
    // the structured-unavailable refusals for everything the extension host
    // cannot serve.
    { name: 'chrome-api-bridge' },
    // Model-facing tools over the user-plugin lane (list/write/remove/toggle).
    // Tool registration only binds definitions; execute resolves the host at
    // call time, so composing before the host singleton is set is safe.
    { name: 'chrome-user-plugin-tools' },
    // `/learn-site`：机械式同源爬取当前站点 → 站点速查表写入用户插件名册
    // （site-<host>，knowledge 记录），并在已学习域名成为活动标签页时经
    // systemPrompt context 注入速查。需要 browser 缝、commands 服务与
    // systemPrompt 服务都已就位，故排在 provider 与 commands 之后。
    { name: 'chrome-site-learn', config: {} },
    // 反思守护：连败反思（tools/post-execute）、goal 回合收尾完整性与零行动
    // 提示（agent/turn-stopping）。必须是静模组合的一等组合行——用户插件通道
    // 跑在沙箱 iframe 里没有注入能力。行序在 chrome-tool-gate、
    // session-projection 与 goal 系列之后：inject 声明的 goals/planMode 等
    // 服务全部就位后本行才激活（缺服务即 pending，被 assertEntriesActive 拦下）。
    { name: 'chrome-reflect-guard', config: { failThresholds: [2, 4] } },
    // ── 工具按需加载（批280）：团队协作/定时任务/文件工作区/后台任务四组工具
    // 默认不出现在模型工具列表（约占请求体一半），由一个极小的 load_tools
    // 按需放开；模型直接调用未加载工具时在 UNKNOWN_TOOL 上自动加载并附提示。
    // 必须排在全部工具行之后（agent/created 时按当前可见工具名施加限制）。
    { name: 'chrome-tool-groups' },
  ]
}

// ───────────────────────── entry sweep ─────────────────────────

/**
 * Runtime mirror of cordis' `const enum FiberState`: the enum is erased from
 * the built cordis lib the bundle resolves, so the values (fixed by the
 * declaration order in vendor/cordis/src/fiber.ts) are restated here and kept
 * honest by the `satisfies` check against the type-only import above.
 */
const FiberStates = {
  PENDING: 0,
  LOADING: 1,
  ACTIVE: 2,
  FAILED: 3,
  DISPOSED: 4,
  UNLOADING: 5,
} as const satisfies Record<string, FiberState>

const FIBER_STATE_LABELS: Readonly<Record<number, string>> = {
  [FiberStates.PENDING]: 'pending（等待未到位的服务）',
  [FiberStates.LOADING]: 'loading',
  [FiberStates.ACTIVE]: 'active',
  [FiberStates.FAILED]: 'failed（apply 抛错，详见控制台）',
  [FiberStates.DISPOSED]: 'disposed',
  [FiberStates.UNLOADING]: 'unloading',
}

/**
 * Sweep every loader entry after the tree quiesced: an entry without a fiber
 * failed its import; a fiber not ACTIVE failed its apply or is still pending
 * on a service that never arrived (cordis inject waiting has no timeout, so
 * this sweep is the fail-loud compensation). Mirrors the web kernel's
 * assertEntriesActive.
 */
function assertEntriesActive(ctx: Context): void {
  const failures: string[] = []
  for (const entry of ctx.loader.entries()) {
    const name = entry.options.name
    if (entry.fiber === undefined) {
      failures.push(`${name}：模块导入失败（详见控制台）`)
      continue
    }
    const state = entry.fiber.state
    if (state === (FiberStates.ACTIVE as FiberState)) continue
    if (state === (FiberStates.PENDING as FiberState)) {
      const missing = Object.keys(entry.fiber.inject).filter(
        service => ctx.get(service) === undefined,
      )
      failures.push(
        `${name}：pending（等待服务：${missing.join('、') || '未知'}）`,
      )
      continue
    }
    failures.push(`${name}：${FIBER_STATE_LABELS[state] ?? String(state)}`)
  }
  if (failures.length > 0) {
    throw new Error(
      `引擎组合行有 ${String(failures.length)} 项未激活：\n${failures.join('\n')}`,
    )
  }
}

// ───────────────────────── heartbeat ─────────────────────────

const HEARTBEAT_INTERVAL_MS = 20_000

/**
 * Liveness heartbeat toward the Service Worker: keeps the SW warm between
 * user interactions and surfaces message-channel breakage (context
 * invalidated during extension reload) in the console. Failures are
 * non-fatal — the SW's own watchdog owns the rebuild decision.
 */
function startHeartbeat(): void {
  const timer = setInterval(() => {
    try {
      chrome.runtime.sendMessage(
        { channel: AGENT_CHANNEL, type: 'ping' },
        () => {
          // Consume lastError explicitly: an asleep-but-waking SW or a closed
          // channel answers with "Receiving end does not exist" here.
          const lastError = chrome.runtime.lastError
          if (lastError !== undefined && lastError !== null) {
            warn('心跳未送达后台服务：', lastError.message ?? '')
          }
        },
      )
    } catch (err) {
      warn('心跳发送失败（扩展上下文可能已失效）：', errText(err))
    }
  }, HEARTBEAT_INTERVAL_MS)
  // Keep the interval off the unload path's teardown list: the offscreen
  // document's lifetime IS the engine's lifetime.
  void timer
}

// ───────────────────────── boot ─────────────────────────

async function boot(): Promise<void> {
  // Prime the synchronous settings cache before the LLM adapter's options
  // thunk can run, then await the committed values so the pre-configured
  // `main` agent starts on the user's current model. A storage failure falls
  // back to defaults — boot must not die on an unreadable settings document.
  initSettingsCache()
  const settings = await readEngineSettings().catch(() => null)
  const model = settings?.model || DEFAULT_MODEL
  // A persisted route whose custom profile was deleted would strand every
  // request with NO_ADAPTER; validate it against the adapter universe
  // (presets + declared custom routes) and self-heal to the stock provider.
  const resolved = resolveActiveProvider(
    settings?.provider,
    PROVIDER_PRESETS.map(preset => preset.id),
    Object.keys(await readDeclaredProfiles().catch(() => ({}))),
  )
  if (resolved.corrected) {
    warn(`引擎持久化路由 "${settings?.provider}" 没有对应的供应商（自定义路由可能已被删除），本次启动回落到 "${resolved.provider}"`)
    await writeEngineSettings({ provider: resolved.provider }).catch((err: unknown) => {
      warn('引擎回落路由持久化失败（下次启动将再次回落）：', errText(err))
    })
  }
  const activeProvider = resolved.provider
  // The executor posture reads per boot: PTC 模式 on composes the program
  // executor (run_code) for every session this offscreen document serves.
  const ptcMode = await isCapabilityEnabled(PTC_MODE_CAPABILITY_KEY, false).catch(() => false)
  if (ptcMode) log('PTC 模式已启用：本次引擎组合挂 run_code 程序执行器')

  const ctx = new Context()
  await ctx.plugin(Loader)
  const loader = ctx.loader

  // The vendored Loader's Node module-system probe resolves to undefined
  // under the browser `process` shim; install the static importer BEFORE any
  // entry exists so tree.import never falls back to a bare dynamic import
  // (a guaranteed loud failure inside an extension page).
  loader.internal = {
    import: (name: string): Promise<unknown> => {
      const mod = MODULES[name]
      if (mod === undefined) {
        throw new Error(`引擎宿主未捆绑插件模块：${name}`)
      }
      return Promise.resolve(mod)
    },
  } as never

  log('开始组装引擎组合行（provider:', activeProvider, 'model:', model, 'settings.provider:', settings?.provider, 'settings.model:', settings?.model, '）')
  for (const row of compositionRows(model, activeProvider, ptcMode, settings?.reasoningEffort)) {
    try {
      const id = await loader.create({
        name: row.name,
        ...(row.config === undefined ? {} : { config: row.config }),
      })
      const entry = loader.resolve(id)
      if (entry.fiber === undefined) {
        // A failed import leaves the entry fiberless (Entry._init logs the
        // cause); collect it here instead of failing the whole create loop.
        warn(`插件 ${row.name} 导入失败`)
      }
    } catch (err: unknown) {
      // A malformed plugin throws inside create; keep assembling so the
      // assert below reports every failing row, not just the first.
      warn(`插件 ${row.name} 挂载抛错：`, errText(err))
    }
  }

  try {
    await loader.await()
  } catch (err) {
    // await only aggregates ("loader fibers failed"); enumerate the per-entry
    // states before surfacing so the report names who and why.
    warn('loader.await 汇报失败，逐条检查组合行：', errText(err))
  }
  try {
    assertEntriesActive(ctx)
  } catch (err: unknown) {
    // Boot-diag to storage: the composition failure list is the one artifact
    // an automated probe can read without an offscreen console.
    void import('../chrome/storage-client').then(m => m.storageSet({
      'boot-diag': { at: Date.now(), failure: errText(err) },
    }).catch(() => {}))
    warn('引擎组合行未全部激活：', errText(err))
  }
  log('引擎组合行已全部激活')

  // Resume the most recent persisted session (or adopt the pre-configured
  // `main` agent on first boot) so the SidePanel continues where it left off.
  await uiBridge()?.restoreLatest()

  // ── MCP 服务器（services 面板的拨片开关）────────────────────────────
  // The capability flag is read once at boot and re-read on every storage
  // change: on = dial the local bridge (ws://127.0.0.1:8766) and serve MCP
  // over it, off = close and stop reconnecting. The engine document owns the
  // connection because it (not the SW) persists for the engine's lifetime.
  // (Storage goes through storage-client: offscreen documents do not receive
  // the chrome.storage bindings, and the client's rebroadcast is the change
  // event here. Statically imported: a dynamic import lands in a lazy chunk,
  // and this wiring must run on every boot without a fetch.)
  {
    const applyMcpCapability = async (): Promise<void> => {
      const on = await isCapabilityEnabled(MCP_SERVER_CAPABILITY_KEY, false).catch(() => false)
      if (on) startMcpServer()
      else stopMcpServer()
    }
    await applyMcpCapability()
    onStorageChanged((area) => {
      if (area !== 'local') return
      void applyMcpCapability()
    })
  }

  // Browser extension patch: AsyncLocalStorage cannot propagate across
  // `await` in the browser, so `requireInitiator()` fails during tool
  // execution (the stored agent is lost after async boundaries). Patch it
  // to fall back to the live root agent — the extension host runs exactly
  // one initiator (session-main), so this is always the correct answer.
  {
    const registry = ctx.agents as unknown as {
      requireInitiator: () => unknown
      currentInitiator: () => unknown
      roots: () => unknown[]
    }
    const original = registry.requireInitiator.bind(registry)
    registry.requireInitiator = (): unknown => {
      try {
        return original()
      } catch {
        const root = registry.roots()[0]
        if (root !== undefined) return root
        throw original()
      }
    }
    log('requireInitiator 浏览器补丁已安装（ALS 回退到根 agent）')
  }

  // User plugins (extension twin of dsh's bundle/self-modification lane):
  // storage-declared plugins are evaluated inside the manifest-sandboxed
  // iframe (MV3 CSP forbids dynamic evaluation in extension pages) and their
  // declared event names bridge back onto this ctx. A failed user-plugin lane
  // degrades to console noise — the engine composition itself must stay up.
  try {
    const plugins = new UserPluginHost(ctx)
    setUserPluginHost(plugins)
    await plugins.start()
    ctx.effect(() => () => { plugins.dispose() }, 'user-plugins host')
    log('用户插件宿主已启动')
  } catch (err) {
    warn('用户插件宿主启动失败（引擎继续运行）：', errText(err))
  }

  startHeartbeat()
  log('offscreen 引擎宿主就绪')
}

void boot().catch((err: unknown) => {
  // Keep the document alive on boot failure: the failure report lives in the
  // console, and the background watchdog decides rebuilds from its own probe.
  console.error('[dsh-offscreen] 引擎启动失败：', errText(err))
})
