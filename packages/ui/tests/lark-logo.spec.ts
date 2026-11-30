import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { ReactElement } from 'react'
import { describe, expect, it } from 'vitest'
import {
  PluginUpdateIcon,
  RobotTabIcon,
  ShieldAuthIcon,
} from '../src/components/LarkLogo.js'

describe('WorkMate brand & monochrome action icons', () => {
  it('defines plugin icon.svg with the WorkMate obsidian-amber partner palette and mask-free geometry', () => {
    const iconSvg = readFileSync(resolve(import.meta.dirname, '../../../icon.svg'), 'utf8')
    expect(iconSvg).toContain('viewBox="0 0 64 64"')
    expect(iconSvg).toContain('stop-color="#1E293B"')
    expect(iconSvg).toContain('stop-color="#EA580C"')
    expect(iconSvg).toContain('fill="#FDE68A"')
    expect(iconSvg).not.toContain('<mask')
  })

  it('renders RobotTabIcon, ShieldAuthIcon, and PluginUpdateIcon as monochrome currentColor outline SVGs', () => {
    for (const Icon of [RobotTabIcon, ShieldAuthIcon, PluginUpdateIcon]) {
      const svg = Icon({ size: 16, className: 'icon-test' }) as ReactElement<{
        width: number
        height: number
        viewBox: string
        stroke: string
        strokeWidth: number
        className: string
      }>
      expect(svg.type).toBe('svg')
      expect(svg.props.width).toBe(16)
      expect(svg.props.height).toBe(16)
      expect(svg.props.viewBox).toBe('0 0 16 16')
      expect(svg.props.stroke).toBe('currentColor')
      expect(svg.props.strokeWidth).toBe(1.15)
      expect(svg.props.className).toBe('icon-test')
    }
  })
})
