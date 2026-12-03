import { describe, expect, it } from 'vitest'
import { routeAgentPreset } from '../src/offscreen/preset-auto-router.ts'
import { SHIPPED_AGENT_PRESETS } from '../src/shared/shipped-agent-presets.ts'

describe('preset-auto-router', () => {
  it('routes stock / finance UP prompts to stock-watcher', async () => {
    const decision = await routeAgentPreset({
      userText: '帮我看下这几个财经UP主对今天A股大盘的看法，有视频必须逐帧看',
      presets: SHIPPED_AGENT_PRESETS,
      currentPresetId: 'standard',
    })
    expect(decision?.presetId).toBe('stock-watcher')
    expect(decision?.source).toBe('rule')
  })

  it('routes Bilibili browsing prompts to bilibili-assistant', async () => {
    const decision = await routeAgentPreset({
      userText: '帮我在B站搜一下最新的科技测评视频并看下热评',
      presets: SHIPPED_AGENT_PRESETS,
      currentPresetId: 'standard',
    })
    expect(decision?.presetId).toBe('bilibili-assistant')
  })

  it('routes active bilibili tab video questions to bilibili-assistant', async () => {
    const decision = await routeAgentPreset({
      userText: '帮我逐帧总结这个视频讲了什么',
      activeTabUrl: 'https://www.bilibili.com/video/BV1xx411c7mD',
      presets: SHIPPED_AGENT_PRESETS,
      currentPresetId: 'standard',
    })
    expect(decision?.presetId).toBe('bilibili-assistant')
  })

  it('returns undefined when already on the matched preset', async () => {
    const decision = await routeAgentPreset({
      userText: '看看今天股市行情复盘',
      presets: SHIPPED_AGENT_PRESETS,
      currentPresetId: 'stock-watcher',
    })
    expect(decision).toBeUndefined()
  })

  it('falls back to on-device embedding similarity for custom presets', async () => {
    const customPresets = [
      ...SHIPPED_AGENT_PRESETS,
      { id: 'recipe-chef', name: '菜谱助手', description: '整理菜谱食材与烹饪步骤' },
    ]
    const decision = await routeAgentPreset({
      userText: '红烧肉怎么做最嫩',
      presets: customPresets,
      currentPresetId: 'standard',
      embed: async (_query, passages) => ({
        query: [1, 0],
        passages: passages.map(p => (p.includes('菜谱助手') ? [0.95, 0.05] : [0.2, 0.8])),
      }),
    })
    expect(decision?.presetId).toBe('recipe-chef')
    expect(decision?.source).toBe('embedding')
  })
})
