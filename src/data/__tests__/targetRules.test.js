import { describe, expect, it } from 'vitest'
import { computeProteinLevels, computeRuleTargets, estimateEnergy, proteinReached, proteinStatus, ruleTargetLines } from '../targetRules.js'

const row = (key, latest, extra = {}) => ({ key, latest, latestDate: '2026-11-01', ...extra })

describe('estimateEnergy', () => {
  it('uses the current weight x 25 kcal without a height', () => {
    expect(estimateEnergy(70, 0).kcal).toBe(1750)
  })
  it('uses ideal weight x 30 kcal for a normal BMI', () => {
    // 170 cm -> ideal 63.6 kg; 65 kg -> BMI 22.5
    expect(estimateEnergy(65, 170).kcal).toBe(1910)
  })
  it('uses ideal weight x 25 kcal when BMI >= 24', () => {
    // 170 cm, 80 kg -> BMI 27.7
    expect(estimateEnergy(80, 170).kcal).toBe(1590)
  })
})

describe('protein levels', () => {
  it('gives three levels from the body weight', () => {
    const p = computeProteinLevels({ snapshot: [row('uacr', 10), row('egfr', 85)], weight: 70 })
    expect(p.levels.map((l) => l.grams)).toEqual([56, 84, 112])
    expect(p.kidney).toEqual([])
    expect([55, 56, 84, 112].map((g) => proteinReached(g, p))).toEqual([0, 1, 2, 3])
    expect(proteinStatus(55, p)).toBe('低於一般標準')
    expect(proteinStatus(100, p)).toBe('達重訓標準')
  })
  it('keeps only 0.8 g/kg, as a limit, once UAcr >= 30 or eGFR < 60', () => {
    for (const r of [row('uacr', 30), row('egfr', 59)]) {
      const p = computeProteinLevels({ snapshot: [r], weight: 70 })
      expect(p.levels.map((l) => l.grams)).toEqual([56])
      expect(p.kidney).toHaveLength(1)
      expect(proteinStatus(56, p)).toBe('腎臟建議量內')
      expect(proteinStatus(60, p)).toContain('超過')
    }
  })
})

describe('computeRuleTargets', () => {
  it('uses the fixed carbohydrate range', () => {
    const r = computeRuleTargets({ snapshot: [], weight: 70, height: 0 })
    expect(r.targets.carbsMin).toBe(130)
    expect(r.targets.carbsMax).toBe(180)
  })
  it('treats missing LDL-C as not met (6% / 7% of energy)', () => {
    const r = computeRuleTargets({ snapshot: [], weight: 70, height: 0 }) // 1750 kcal
    expect(r.targets.satFatMin).toBe(12)
    expect(r.targets.satFatMax).toBe(14)
    expect(r.reasons.find((x) => x.key === 'satFat').text).toContain('尚無 LDL-C')
  })
  it('uses 6% / 7% while LDL-C is above target and 7% / 10% once met', () => {
    const notMet = computeRuleTargets({ snapshot: [row('ldl', 130)], weight: 65, height: 170 }) // 1910 kcal
    expect(notMet.targets).toMatchObject({ satFatMin: 13, satFatMax: 15 })
    const met = computeRuleTargets({ snapshot: [row('ldl', 95)], weight: 65, height: 170 })
    expect(met.targets).toMatchObject({ satFatMin: 15, satFatMax: 21 })
  })
  it('uses 2300 mg sodium normally and 2000 mg once UAcr >= 30 or eGFR < 60', () => {
    const base = { weight: 70, height: 0 }
    expect(computeRuleTargets({ ...base, snapshot: [] }).targets.sodiumMax).toBe(2300)
    expect(computeRuleTargets({ ...base, snapshot: [row('uacr', 10), row('egfr', 85)] }).targets.sodiumMax).toBe(2300)
    const uacr = computeRuleTargets({ ...base, snapshot: [row('uacr', 30)] })
    expect(uacr.targets.sodiumMax).toBe(2000)
    expect(uacr.reasons.find((x) => x.key === 'sodium').text).toContain('UAcr 30')
    const egfr = computeRuleTargets({ ...base, snapshot: [row('egfr', 55)] })
    expect(egfr.targets.sodiumMax).toBe(2000)
    expect(egfr.reasons.find((x) => x.key === 'sodium').text).toContain('鹽 5.1 g')
  })
  it('adds reminders for positive ketones, high TG, high UAcr and high urine specific gravity', () => {
    const r = computeRuleTargets({
      snapshot: [row('u_ketones', '++', { status: 'positive' }), row('tg', 160), row('uacr', 31), row('u_sg', 1.035)],
      weight: 70,
      height: 0,
    })
    expect(r.notices).toHaveLength(4)
  })
  it('adds no reminders when values are fine', () => {
    const r = computeRuleTargets({
      snapshot: [row('u_ketones', '-', { status: 'negative' }), row('tg', 120), row('uacr', 10), row('u_sg', 1.02)],
      weight: 70,
      height: 0,
    })
    expect(r.notices).toEqual([])
  })
  it('gives the same result for the same input', () => {
    const input = { snapshot: [row('ldl', 130)], weight: 70, height: 172 }
    expect(computeRuleTargets(input)).toEqual(computeRuleTargets(input))
  })
  it('prompt lines carry the numbers and forbid other proposals', () => {
    const lines = ruleTargetLines(computeRuleTargets({ snapshot: [], weight: 70, height: 0 }))
    expect(lines[0]).toContain('130-180 g')
    expect(lines[0]).toContain('sodium < 2300 mg')
    expect(lines[0]).toContain('must NOT propose')
  })
})
