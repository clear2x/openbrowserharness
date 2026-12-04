/**
 * Copy of the game agent's live operation log dock: the run header, the
 * per-round rows, and the stop reasons the engine reports.
 *
 * @module extension-shell-locales-game-log
 */

export const gameLogZh = {
  'gameLog.title': '游戏对局',
  'gameLog.running': '运行中',
  'gameLog.finished': '已结束',
  'gameLog.roundProgress': '第 {done}/{total} 轮',
  'gameLog.roundTotal': '共 {count} 轮',
  'gameLog.goal': '目标：{goal}',
  'gameLog.inProgress': '第 {round} 轮进行中…',
  'gameLog.saw': '看到「{text}」',
  'gameLog.click': '点击「{action}」',
  'gameLog.clickCanvas': '点击画面',
  'gameLog.then': '之后「{text}」',
  'gameLog.confidence': '置信 {value}',
  'gameLog.engine.decision': 'Laya 决策',
  'gameLog.engine.chat': 'Qwen3-0.6B',
  'gameLog.stop.rounds-exhausted': '本段轮次打完',
  'gameLog.stop.no-actions': '页面已无可交互元素',
  'gameLog.stop.stuck': '连续多轮无变化，卡住',
  'gameLog.stop.low-confidence': '本地质信不足',
  'gameLog.stop.model-missing': '本地决策模型未安装',
  'gameLog.stop.error': '执行出错',
  'gameLog.stop.aborted': '已中止',
  'gameLog.collapse': '收起对局日志',
  'gameLog.expand': '展开对局日志',
  'gameLog.dismiss': '关闭对局日志',
} as const

export type GameLogLocaleKey = keyof typeof gameLogZh

export const gameLogEn: Record<GameLogLocaleKey, string> = {
  'gameLog.title': 'Game session',
  'gameLog.running': 'Running',
  'gameLog.finished': 'Finished',
  'gameLog.roundProgress': 'Round {done}/{total}',
  'gameLog.roundTotal': '{count} rounds',
  'gameLog.goal': 'Goal: {goal}',
  'gameLog.inProgress': 'Round {round} in progress…',
  'gameLog.saw': 'saw "{text}"',
  'gameLog.click': 'clicked "{action}"',
  'gameLog.clickCanvas': 'clicked the canvas',
  'gameLog.then': 'then "{text}"',
  'gameLog.confidence': 'confidence {value}',
  'gameLog.engine.decision': 'Laya decision',
  'gameLog.engine.chat': 'Qwen3-0.6B',
  'gameLog.stop.rounds-exhausted': 'Rounds exhausted',
  'gameLog.stop.no-actions': 'No interactive elements left',
  'gameLog.stop.stuck': 'Stuck: no change for several rounds',
  'gameLog.stop.low-confidence': 'Low local confidence',
  'gameLog.stop.model-missing': 'Local decision model not installed',
  'gameLog.stop.error': 'Run error',
  'gameLog.stop.aborted': 'Stopped',
  'gameLog.collapse': 'Collapse game log',
  'gameLog.expand': 'Expand game log',
  'gameLog.dismiss': 'Close game log',
}
