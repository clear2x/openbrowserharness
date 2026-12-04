// @vitest-environment jsdom
/**
 * settings-root spec: which surface the settings trigger opens is decided by
 * its mount point — the full-page rail's labeled row opens a full-bleed page
 * in the plugin / automation panels' overlay material, the docked header's
 * icon opens the centered phone-style sheet. Both close from their own
 * button, and the standalone settings page starts open.
 *
 * @module @deepseek-ai/dsh-extension/tests/settings-root
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SettingsMenuRoot } from '../src/sidepanel-dsh/settings-root.tsx'
import type { SlotRenderer } from '../src/sidepanel-dsh/settings-root.tsx'

vi.mock('../src/sidepanel-dsh/rpc-client.ts', () => ({ rpc: vi.fn() }))

/** A stand-in for the slot renderer: the sections ledger is empty in a unit test. */
const renderSlot: SlotRenderer = () => null

afterEach(() => { cleanup() })

describe('settings root surface by posture', () => {
  it('opens the full-bleed page from the full-page rail row', () => {
    render(<SettingsMenuRoot renderSlot={renderSlot} labeled />)
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    const page = document.querySelector('.dshx-setfull')
    expect(page).not.toBeNull()
    // The plugin / automation overlay material, not the centered sheet.
    expect(page?.classList.contains('dshx-up-overlay')).toBe(true)
    expect(document.querySelector('.dshx-setpage')).toBeNull()
    expect(page?.getAttribute('role')).toBe('dialog')
    fireEvent.click(screen.getByRole('button', { name: '关闭设置' }))
    expect(document.querySelector('.dshx-setfull')).toBeNull()
  })

  it('opens the centered sheet from the docked header icon', () => {
    render(<SettingsMenuRoot renderSlot={renderSlot} />)
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    expect(document.querySelector('.dshx-setpage')).not.toBeNull()
    expect(document.querySelector('.dshx-setfull')).toBeNull()
  })

  it('closes the full-bleed page on Escape', () => {
    render(<SettingsMenuRoot renderSlot={renderSlot} labeled />)
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(document.querySelector('.dshx-setfull')).toBeNull()
  })
})
