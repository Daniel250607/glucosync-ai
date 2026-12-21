import { afterEach, describe, expect, it } from 'vitest'
import { applyCustomConfig } from '../presets.js'
import { buildReport } from '../report.js'

afterEach(() => applyCustomConfig({}))

describe('buildReport lab rows', () => {
  it('has no delta without a baseline, and a delta with one', () => {
    applyCustomConfig({ labBaseline: { date: '2026-01-01', values: { ldl: 120 } } })
    const { labRows } = buildReport({ days: {}, labs: [{ date: '2026-12-01', ldl: 88, tg: 160 }] })
    const row = (key) => labRows.find((r) => r.key === key)
    expect(row('tg').latest).toBe(160)
    expect(row('tg').delta).toBeNull()
    expect(row('ldl').delta).toBe(-32)
  })
})
