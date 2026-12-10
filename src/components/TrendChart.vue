<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  Chart,
  BarController,
  LineController,
  BarElement,
  LineElement,
  PointElement,
  CategoryScale,
  LinearScale,
  Legend,
  Tooltip,
  Filler,
} from 'chart.js'
import { INTENSITIES, EXERCISE_CATEGORIES, live } from '../data/presets.js'
import { compliance, complianceDefs, dayFlags, windowKeys } from '../data/report.js'
import { RULES, proteinLevelsFor, proteinReached, proteinStatus } from '../data/targetRules.js'
import { exerciseWeek, isPostMealLog, logCredit, logSets } from '../data/exercise.js'

Chart.register(
  BarController,
  LineController,
  BarElement,
  LineElement,
  PointElement,
  CategoryScale,
  LinearScale,
  Legend,
  Tooltip,
  Filler,
)

const props = defineProps({
  days: { type: Object, required: true }, // { 'YYYY-MM-DD': day }
  labs: { type: Array, default: () => [] }, // kidney labs decide the protein levels
})

const range = ref(14)
// One canvas per chart: carbs + saturated fat, protein, water, exercise.
const macroCanvas = ref(null)
const proteinCanvas = ref(null)
const waterCanvas = ref(null)
const exerciseCanvas = ref(null)
// Chart section wrappers (scorecard click scrolls to the related chart).
const macroSection = ref(null)
const waterSection = ref(null)
const exerciseSection = ref(null)
const charts = { macro: null, protein: null, water: null, exercise: null }

/** Recorded days inside a calendar window (not "the last N records": a week without logs must not pull in older days). */
function daysIn(keys) {
  return keys.filter((k) => Object.prototype.hasOwnProperty.call(props.days, k)).map((k) => dayFlags({ ...props.days[k], date: k }))
}

const series = computed(() => daysIn(windowKeys(range.value)))

// Per-day logged flags are shared with the clinic report (src/data/report.js).

// ---------- Colors (single source for bars, legend and footnote) ----------
const COLORS = {
  carbsOk: 'rgba(251,146,60,0.85)', // orange: inside carbsMin–carbsMax
  carbsHigh: 'rgba(244,63,94,0.8)', // red: > carbsMax
  carbsLow: 'rgba(234,179,8,0.9)', // yellow: < carbsMin (ketoacidosis risk on an SGLT-2 inhibitor)
  proteinBars: ['#cbd5e1', '#c7d2fe', '#818cf8', '#4338ca'], // by levels reached: below general, general, training, muscle
  proteinLines: ['#64748b', '#6366f1', '#312e81'],
  proteinOver: 'rgba(244,63,94,0.8)', // red: above the kidney limit
  exAerobic: '#0d9488', // dark teal: moderate-or-higher aerobic (moderate-equivalent minutes)
  exUnrated: 'rgba(100,116,139,0.55)', // slate: aerobic without an intensity rating (old logs), counted as moderate
  exLight: 'rgba(13,148,136,0.3)', // light teal: light activity
  exStrength: 'rgba(99,102,241,0.75)', // indigo: strength training
  exWeek: '#b45309', // amber line: rolling 7-day aerobic total
}

// Per-chart "has data" flags for empty-data notes.
const hasMacroData = computed(() => series.value.some((d) => d.meals_analyzed > 0))
const hasWaterData = computed(() => series.value.some((d) => d.has_water))
const hasExerciseData = computed(() => series.value.some((d) => d.has_exercise))

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六']
function fullDateLabel(date) {
  const d = new Date(`${date}T00:00:00`)
  return Number.isNaN(d.getTime()) ? date : `${date}（週${WEEKDAYS[d.getDay()]}）`
}
const fmtNum = (v) => (Math.round((Number(v) || 0) * 10) / 10).toLocaleString('zh-TW')

function carbStatus(d, t) {
  if (!d.meals_analyzed) return '未記錄'
  if (d.carbs_g > t.carbsMax) return `超標 > ${t.carbsMax} g`
  if (d.carbs_g < t.carbsMin) return `過低 < ${t.carbsMin} g`
  return '範圍內'
}
function satStatus(d, t) {
  if (!d.meals_analyzed) return '未記錄'
  if (d.saturated_fat_g > t.satFatMax) return `超過上限 ${t.satFatMax} g`
  if (d.saturated_fat_g > t.satFatMin) return `超過建議 ${t.satFatMin} g`
  return '建議範圍內'
}
function waterStatus(d, t) {
  if (!d.has_water) return '未記錄'
  if (d.hydration_cc < t.hydrationMin) return `低於下限（差 ${t.hydrationMin - d.hydration_cc} cc）`
  if (d.hydration_cc > t.hydrationMax) return '高於上限'
  return '安全區內'
}
const proteinInfo = computed(() => proteinLevelsFor(props.labs))
/** Rolling 7-day exercise totals ending at each charted day (days before the window are included). */
const weekSeries = computed(() => series.value.map((d) => exerciseWeek(props.days, d.date)))
/** Strength training over the shown window: days with strength logs and total sets. */
const strengthPeriod = computed(() => {
  const ex = series.value.filter((d) => d.has_exercise).map((d) => d.ex)
  return { days: ex.filter((e) => e.strengthDone).length, sets: ex.reduce((a, e) => a + e.strengthSets, 0) }
})

const scorecards = computed(() => {
  const curr = series.value
  // Previous period = the `range` calendar days right before the current window.
  const prev = daysIn(windowKeys(range.value * 2).slice(0, range.value))
  return complianceDefs(live.targets).map((def) => {
    const now = compliance(curr, def.test, def.has)
    const before = compliance(prev, def.test, def.has)
    // Compare whenever the previous period has at least one recorded day (day counts may differ).
    const delta = before.total > 0 && now.pct != null && before.pct != null ? now.pct - before.pct : null
    let badge = '尚無對照'
    let badgeClass = 'bg-slate-100 text-slate-500'
    if (delta != null) {
      if (delta > 0) {
        badge = `▲ +${delta}`
        badgeClass = 'bg-emerald-100 text-emerald-800'
      } else if (delta < 0) {
        badge = `▼ ${delta}`
        badgeClass = 'bg-rose-100 text-rose-800'
      } else {
        badge = '持平'
        badgeClass = 'bg-slate-100 text-slate-600'
      }
    }
    return { id: def.id, label: def.label, hint: def.hint, ...now, badge, badgeClass }
  })
})

// Scorecard id -> chart section to scroll to.
const SECTION_FOR_CARD = { carbs: macroSection, sat: macroSection, water: waterSection, ex: exerciseSection }

function scrollToChart(id) {
  const el = SECTION_FOR_CARD[id]?.value
  if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

const CATEGORY_LABEL = Object.fromEntries(EXERCISE_CATEGORIES.map((c) => [c.value, c.label]))
const INTENSITY_LABEL = Object.fromEntries(INTENSITIES.map((i) => [i.value, i.label]))
function exerciseExtras(day, index) {
  const lines = []
  const rawLogs = day.raw?.exercise_logs || day.exercise_logs || []
  const logs = rawLogs.filter((e) => e && (e.type || Number(e.duration_min) || Number(e.reps)))
  for (const e of logs) {
    const reps = Number(e.reps) || 0
    const sets = logSets(e)
    const amount = e.mode === 'reps' || reps > 0
      ? `${reps}下×${Number(e.sets) || 1}組 ${e.time_entered ? '' : '約'}${logCredit(e).actual}分`
      : `${logCredit(e).actual}分${sets ? ` ${sets}組` : ''}`
    const kind = e.category ? `${CATEGORY_LABEL[e.category] || ''}${e.intensity ? `·${INTENSITY_LABEL[e.intensity] || ''}` : ''}` : '未分類'
    lines.push(`🏃 ${e.time ? `${e.time} ` : ''}${e.type || '運動'} ${amount}（${kind}${isPostMealLog(e) ? '·餐後' : ''}）`)
  }
  if (!logs.length && day.exercise_min > 0) lines.push(`🏃 運動 ${day.exercise_min}m（舊版 exercise_min 欄位，無明細）`)
  const w = weekSeries.value[index]
  if (w) lines.push(`近 7 天有氧 ${fmtNum(w.aerobic)} / ${live.targets.aerobicWeekTarget} 分 · 肌力 ${w.strengthDays} / ${live.targets.strengthWeekTarget} 天、${w.strengthSets} 組`)
  return lines
}

function drinkExtras(day) {
  const drinks = (day.drinks || []).filter((d) => d && d.name)
  return drinks.length ? [`🍵 ${drinks.map((d) => `${d.name} ${Number(d.volume_cc) || 0}cc`).join(', ')}`] : []
}

/** Tooltip extra lines. kind: 'exercise' | 'drinks' | undefined (both). */
function tooltipExtras(day, kind, index) {
  if (!day) return []
  const lines = []
  if (!kind || kind === 'exercise') lines.push(...exerciseExtras(day, index))
  if (!kind || kind === 'drinks') lines.push(...drinkExtras(day))
  return lines
}

function labels() {
  return series.value.map((d) => d.date.slice(5))
}

function flat(v) {
  return series.value.map(() => v)
}

// ---------- Chart 1: carbs (bars, left) + saturated fat (line, right) ----------
function buildMacroData() {
  const TARGETS = live.targets // user-configurable (Settings), read fresh on every render
  const s = series.value
  return {
    labels: labels(),
    datasets: [
      {
        type: 'bar',
        label: '碳水 (g)',
        tipName: '碳水',
        unit: 'g',
        tipStatus: s.map((d) => carbStatus(d, TARGETS)),
        data: s.map((d) => (d.meals_analyzed ? d.carbs_g : null)), // null = not logged (no bar)
        yAxisID: 'yG',
        backgroundColor: s.map((d) =>
          !d.meals_analyzed ? COLORS.carbsOk : d.carbs_g > TARGETS.carbsMax ? COLORS.carbsHigh : d.carbs_g < TARGETS.carbsMin ? COLORS.carbsLow : COLORS.carbsOk,
        ),
        // One legend entry per conditional color (all toggle this same dataset).
        legendItems: [
          { text: `碳水 (範圍內 ${TARGETS.carbsMin}–${TARGETS.carbsMax} g)`, color: COLORS.carbsOk },
          { text: `碳水超標 (> ${TARGETS.carbsMax} g)`, color: COLORS.carbsHigh },
          { text: `碳水過低 (< ${TARGETS.carbsMin} g)`, color: COLORS.carbsLow },
        ],
        borderRadius: 4,
        order: 5,
      },
      {
        type: 'line',
        label: `碳水上限 ${TARGETS.carbsMax} g`,
        isThreshold: true,
        data: flat(TARGETS.carbsMax),
        yAxisID: 'yG',
        borderColor: 'rgba(234,88,12,0.9)',
        borderDash: [6, 4],
        borderWidth: 1.5,
        pointRadius: 0,
        order: 2,
      },
      {
        type: 'line',
        label: `碳水下限 ${TARGETS.carbsMin} g (防酮酸)`,
        isThreshold: true,
        data: flat(TARGETS.carbsMin),
        yAxisID: 'yG',
        borderColor: 'rgba(161,98,7,0.9)',
        borderDash: [6, 4],
        borderWidth: 1.5,
        pointRadius: 0,
        order: 2,
      },
      {
        type: 'line',
        label: '飽和脂肪 (g)',
        tipName: '飽和脂肪',
        unit: 'g',
        tipStatus: s.map((d) => satStatus(d, TARGETS)),
        data: s.map((d) => (d.meals_analyzed ? d.saturated_fat_g : null)),
        spanGaps: false, // do not draw a line through unlogged days
        yAxisID: 'ySat',
        borderColor: '#7c3aed',
        backgroundColor: '#7c3aed',
        tension: 0.25,
        pointRadius: 4,
        borderWidth: 2.5,
        order: 1,
      },
      {
        type: 'line',
        label: `飽和脂肪上限 ${TARGETS.satFatMax} g`,
        isThreshold: true,
        data: flat(TARGETS.satFatMax),
        yAxisID: 'ySat',
        borderColor: 'rgba(220,38,38,0.9)',
        borderDash: [3, 3],
        borderWidth: 1.5,
        pointRadius: 0,
        order: 1,
      },
      {
        type: 'line',
        label: `飽和脂肪建議 ≤ ${TARGETS.satFatMin} g`,
        isThreshold: true,
        data: flat(TARGETS.satFatMin),
        yAxisID: 'ySat',
        borderColor: 'rgba(124,58,237,0.5)',
        borderDash: [3, 3],
        borderWidth: 1,
        pointRadius: 0,
        order: 1,
      },
    ],
  }
}

// ---------- Protein: daily bars + one line per reference level (current body weight) ----------
function buildProteinData() {
  const info = proteinInfo.value
  const s = series.value
  const kidney = info.kidney.length > 0
  const color = (g) =>
    kidney ? (g > info.levels[0].grams ? COLORS.proteinOver : COLORS.proteinBars[2]) : COLORS.proteinBars[proteinReached(g, info)]
  return {
    labels: labels(),
    datasets: [
      {
        type: 'bar',
        label: '蛋白質 (g)',
        tipName: '蛋白質',
        unit: 'g',
        tipStatus: s.map((d) => (d.meals_analyzed ? proteinStatus(d.protein_g, info) : '未記錄')),
        data: s.map((d) => (d.meals_analyzed ? d.protein_g : null)),
        yAxisID: 'yProtein',
        backgroundColor: s.map((d) => color(d.protein_g)),
        legendItems: [{ text: '蛋白質', color: COLORS.proteinBars[2] }],
        borderRadius: 4,
        order: 2,
      },
      ...info.levels.map((l, i) => ({
        type: 'line',
        label: `${kidney ? '腎臟建議量' : l.label} ${l.grams} g`,
        isThreshold: true,
        data: flat(l.grams),
        yAxisID: 'yProtein',
        borderColor: COLORS.proteinLines[i],
        borderDash: [6, 4],
        borderWidth: 1.5,
        pointRadius: 0,
        order: 1,
      })),
    ],
  }
}

// ---------- Chart 2: water area + safe band ----------
function buildWaterData() {
  const TARGETS = live.targets
  const s = series.value
  return {
    labels: labels(),
    datasets: [
      {
        type: 'line',
        label: '飲水 (cc)',
        tipName: '飲水',
        unit: 'cc',
        tipStatus: s.map((d) => waterStatus(d, TARGETS)),
        data: s.map((d) => (d.has_water ? d.hydration_cc : null)),
        spanGaps: false,
        yAxisID: 'yWater',
        borderColor: 'rgba(14,165,233,0.8)',
        backgroundColor: 'rgba(14,165,233,0.15)',
        fill: 'origin',
        tension: 0.3,
        pointRadius: 3,
        pointBackgroundColor: 'rgba(14,165,233,0.9)',
        borderWidth: 2,
        order: 1,
      },
      {
        type: 'line',
        label: `飲水下限 ${TARGETS.hydrationMin} cc`,
        isThreshold: true,
        data: flat(TARGETS.hydrationMin),
        yAxisID: 'yWater',
        borderColor: 'rgba(14,165,233,0.35)',
        borderDash: [2, 4],
        pointRadius: 0,
        borderWidth: 1,
        fill: false,
        order: 2,
      },
      {
        type: 'line',
        label: `飲水上限 ${TARGETS.hydrationMax} cc（淺藍帶＝安全區）`,
        isThreshold: true,
        data: flat(TARGETS.hydrationMax),
        yAxisID: 'yWater',
        borderColor: 'rgba(14,165,233,0.35)',
        backgroundColor: 'rgba(14,165,233,0.08)',
        fill: '-1', // shades the hydrationMin–hydrationMax safe zone
        borderDash: [2, 4],
        pointRadius: 0,
        borderWidth: 1,
        order: 2,
      },
    ],
  }
}

// ---------- Chart 3: daily minutes by category (stacked) + rolling 7-day aerobic total ----------
function buildExerciseData() {
  const TARGETS = live.targets
  const s = series.value
  // null = not logged (no bar); 0 parts of a logged day are drawn as nothing.
  const part = (key) => s.map((d) => (d.has_exercise ? d.ex[key] : null))
  const bar = (label, data, color) => ({
    type: 'bar', label, tipName: label, unit: '分', data, yAxisID: 'yEx', stack: 'ex',
    backgroundColor: color, borderRadius: 2, order: 2,
  })
  const aerobicRated = s.map((d) => (d.has_exercise ? Math.round((d.ex.aerobic - d.ex.unrated) * 10) / 10 : null))
  return {
    labels: labels(),
    datasets: [
      bar('有氧（中等以上）', aerobicRated, COLORS.exAerobic),
      bar('有氧（未分強度）', part('unrated'), COLORS.exUnrated),
      bar('輕度活動', part('light'), COLORS.exLight),
      // Strength minutes include the rest between sets; the sets are shown in the tooltip.
      {
        ...bar('肌力', part('strength'), COLORS.exStrength),
        tipStatus: s.map((d) => (d.has_exercise && d.ex.strengthSets ? `${d.ex.strengthSets} 組` : '')),
      },
      {
        type: 'line',
        label: '近 7 天有氧累計 (分)',
        tipName: '近 7 天有氧',
        unit: '分',
        data: weekSeries.value.map((w) => w.aerobic),
        yAxisID: 'yWeek',
        borderColor: COLORS.exWeek,
        backgroundColor: COLORS.exWeek,
        tension: 0.25,
        pointRadius: 3,
        borderWidth: 2,
        order: 1,
      },
      {
        type: 'line',
        label: `每週有氧目標 ${TARGETS.aerobicWeekTarget} 分（右軸）`,
        isThreshold: true,
        data: flat(TARGETS.aerobicWeekTarget),
        yAxisID: 'yWeek',
        borderColor: 'rgba(180,83,9,0.6)',
        borderDash: [6, 4],
        borderWidth: 1.5,
        pointRadius: 0,
        order: 1,
      },
    ],
  }
}

/** Legend: expand datasets that declare `legendItems` into one entry per conditional color. */
function legendLabels(chart) {
  // Chart.js orders legend entries by draw `order`; list them by dataset instead (main series first, then its limits).
  const base = Chart.defaults.plugins.legend.labels
    .generateLabels(chart)
    .sort((x, y) => x.datasetIndex - y.datasetIndex)
  return base.flatMap((item) => {
    const ds = chart.data.datasets[item.datasetIndex]
    if (!ds || !Array.isArray(ds.legendItems)) return [item]
    return ds.legendItems.map((li) => ({ ...item, text: li.text, fillStyle: li.color, strokeStyle: li.color, lineWidth: 0 }))
  })
}

function baseOptions(extraKind, scales) {
  return {
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: {
        position: 'bottom',
        labels: { boxWidth: 10, padding: 8, font: { size: 11 }, generateLabels: legendLabels },
        // Default onClick toggles legendItem.datasetIndex, so every color entry of a bar dataset toggles that dataset.
      },
      tooltip: {
        // Threshold lines are constant and already named in the legend; keep the tooltip to real values.
        filter: (item) => !item.dataset.isThreshold,
        itemSort: (a, b) => a.datasetIndex - b.datasetIndex, // carbs first, then sat fat
        callbacks: {
          title(items) {
            const d = items && items[0] ? series.value[items[0].dataIndex] : null
            return d ? fullDateLabel(d.date) : ''
          },
          label(ctx) {
            const ds = ctx.dataset
            const status = Array.isArray(ds.tipStatus) ? ds.tipStatus[ctx.dataIndex] : ''
            if (status === '未記錄' || ctx.raw == null) return `${ds.tipName || ds.label}：未記錄`
            return `${ds.tipName || ds.label}：${fmtNum(ctx.raw)} ${ds.unit || ''}${status ? `（${status}）` : ''}`
          },
          afterBody(items) {
            if (!extraKind) return []
            const index = items && items[0] ? items[0].dataIndex : -1
            return tooltipExtras(series.value[index], extraKind, index)
          },
        },
      },
    },
    scales: { x: { grid: { display: false }, title: { display: true, text: '日期 (月-日)', font: { size: 10 } } }, ...scales },
  }
}

function buildMacroOptions() {
  return baseOptions(null, {
    yG: {
      type: 'linear',
      position: 'left',
      beginAtZero: true,
      suggestedMax: 220,
      title: { display: true, text: '碳水 (g)' },
    },
    ySat: {
      type: 'linear',
      position: 'right',
      beginAtZero: true,
      suggestedMax: 30,
      grid: { drawOnChartArea: false },
      title: { display: true, text: '飽和脂肪 (g)' },
    },
  })
}

function buildProteinOptions() {
  const top = proteinInfo.value.levels[proteinInfo.value.levels.length - 1].grams
  return baseOptions(null, {
    yProtein: {
      type: 'linear',
      position: 'left',
      beginAtZero: true,
      suggestedMax: Math.round(top * 1.15),
      title: { display: true, text: '蛋白質 (g)' },
    },
  })
}

function buildWaterOptions() {
  return baseOptions('drinks', {
    yWater: {
      type: 'linear',
      position: 'left',
      beginAtZero: true,
      suggestedMax: 3000,
      title: { display: true, text: '飲水 (cc)' },
    },
  })
}

function buildExerciseOptions() {
  const opts = baseOptions('exercise', {
    yEx: {
      type: 'linear',
      position: 'left',
      beginAtZero: true,
      stacked: true,
      suggestedMax: 60,
      title: { display: true, text: '每日 (分鐘)' },
    },
    yWeek: {
      type: 'linear',
      position: 'right',
      beginAtZero: true,
      suggestedMax: Math.max(200, Number(live.targets.aerobicWeekTarget) + 50),
      grid: { drawOnChartArea: false },
      title: { display: true, text: '近 7 天有氧 (分鐘)' },
    },
  })
  opts.scales.x.stacked = true
  // Hide the empty category parts of a day in the tooltip (a day with only walking shows one bar line).
  const filter = opts.plugins.tooltip.filter
  opts.plugins.tooltip.filter = (item) => filter(item) && !(item.dataset.stack === 'ex' && !item.raw)
  return opts
}

function destroyCharts() {
  for (const key of Object.keys(charts)) {
    if (charts[key]) charts[key].destroy()
    charts[key] = null
  }
}

function render() {
  destroyCharts()
  if (macroCanvas.value) {
    charts.macro = new Chart(macroCanvas.value, { type: 'bar', data: buildMacroData(), options: buildMacroOptions() })
  }
  if (proteinCanvas.value) {
    charts.protein = new Chart(proteinCanvas.value, { type: 'bar', data: buildProteinData(), options: buildProteinOptions() })
  }
  if (waterCanvas.value) {
    charts.water = new Chart(waterCanvas.value, { type: 'line', data: buildWaterData(), options: buildWaterOptions() })
  }
  if (exerciseCanvas.value) {
    charts.exercise = new Chart(exerciseCanvas.value, {
      type: 'bar',
      data: buildExerciseData(),
      options: buildExerciseOptions(),
    })
  }
}

// Mobile: Chart.js keeps the tooltip open after a tap; hide it when tapping anywhere outside that chart.
function hideTooltipOnOutsideTap(e) {
  for (const chart of Object.values(charts)) {
    if (!chart || (chart.canvas && chart.canvas.contains(e.target))) continue
    if (!chart.getActiveElements().length && !chart.tooltip?.getActiveElements().length) continue
    chart.setActiveElements([])
    chart.tooltip?.setActiveElements([], { x: 0, y: 0 })
    chart.update('none')
  }
}

onMounted(() => {
  render()
  document.addEventListener('pointerdown', hideTooltipOnOutsideTap)
  document.addEventListener('touchstart', hideTooltipOnOutsideTap, { passive: true })
})
// Re-render when data or the user-configured targets change.
watch([series, proteinInfo, () => ({ ...live.targets })], render)
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', hideTooltipOnOutsideTap)
  document.removeEventListener('touchstart', hideTooltipOnOutsideTap, { passive: true })
  destroyCharts()
})
</script>

<template>
  <!-- One card for the scorecards, then one card per chart (each with its own legend notes). -->
  <div class="space-y-4">
  <section class="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
    <div class="flex items-center justify-between">
      <h2 class="font-semibold text-slate-800">📈 達成率</h2>
      <div class="flex gap-1">
        <button
          v-for="r in [7, 14, 30]"
          :key="r"
          class="rounded-md px-3 py-1.5 text-sm"
          :class="range === r ? 'bg-teal-600 text-white' : 'bg-slate-100 text-slate-600'"
          @click="range = r"
        >
          {{ r }}天
        </button>
      </div>
    </div>
    <div v-if="series.length" class="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
      <article
        v-for="card in scorecards"
        :key="card.id"
        class="cursor-pointer rounded-xl bg-slate-50 p-3 ring-1 ring-slate-200 active:bg-slate-100"
        role="button"
        tabindex="0"
        :aria-label="card.label + ' 圖表'"
        @click="scrollToChart(card.id)"
        @keydown.enter.prevent="scrollToChart(card.id)"
        @keydown.space.prevent="scrollToChart(card.id)"
      >
        <p class="text-xs text-slate-500">{{ card.label }}</p>
        <div class="mt-1 flex items-end justify-between gap-1">
          <p class="text-2xl font-semibold tabular-nums text-slate-800">{{ card.pct == null ? '—' : card.pct + '%' }}</p>
          <span class="rounded-full px-2 py-0.5 text-[11px] font-medium" :class="card.badgeClass" :title="'較前一段 ' + range + ' 天（百分點）'">
            {{ card.badge }}
          </span>
        </div>
        <p class="mt-1 text-[11px] text-slate-400">{{ card.hint }} · {{ card.hit }}/{{ card.total }} 天</p>
      </article>
    </div>
    <p v-if="!series.length" class="mt-6 text-center text-sm text-slate-400">
      尚無資料。請先在「今日記錄」分頁記錄飲食、飲水與運動。
    </p>
    <details v-if="series.length" class="mt-3 space-y-1 text-xs text-slate-500" data-legend-notes>
      <summary class="cursor-pointer font-medium text-slate-600">ⓘ 達成率怎麼算</summary>
      <p>達成率只計算「有記錄該項目」的天數；無資料的日子不算 0，也不計入。徽章 ▲/▼＝與前一段 {{ range }} 天相比的變化（百分點）。點卡片可以跳到對應的圖。</p>
      <p>「餐後活動」看每天飯後 2 小時內的活動是否 ≥ {{ live.targets.exerciseTarget }} 分（任何強度都算）。</p>
    </details>
  </section>

  <!-- Charts stay mounted when there is no data (hidden), so the canvases keep their refs. -->
  <section
    ref="macroSection"
    class="scroll-mt-24 rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200 sm:scroll-mt-32"
    :class="{ hidden: !series.length }"
    data-chart="macro"
  >
    <h2 class="font-semibold text-slate-800">🍚 碳水與飽和脂肪 <span class="text-xs font-normal text-slate-400">(g/日)</span></h2>
    <p v-if="!hasMacroData" class="mt-1 text-xs text-slate-400">此期間尚無已分析的餐點，碳水與飽和脂肪無資料。</p>
    <div class="mt-2 h-[26rem] sm:h-96"><canvas ref="macroCanvas" role="img" aria-label="碳水與飽和脂肪趨勢圖" /></div>
    <details class="mt-3 space-y-1 text-xs text-slate-500">
      <summary class="cursor-pointer font-medium text-slate-600">ⓘ 圖例說明</summary>
      <p>
        碳水長條：<span class="legend-dot" :style="{ background: COLORS.carbsOk }"></span>橘＝範圍內 {{ live.targets.carbsMin }}–{{ live.targets.carbsMax }} g、
        <span class="legend-dot" :style="{ background: COLORS.carbsHigh }"></span>紅＝超標（&gt; {{ live.targets.carbsMax }} g）、
        <span class="legend-dot" :style="{ background: COLORS.carbsLow }"></span>黃＝過低（&lt; {{ live.targets.carbsMin }} g，SGLT-2 酮酸風險）；無長條／斷線＝當天未記錄。
      </p>
      <p>飽和脂肪紫線（右軸）：淡紫虛線＝建議 ≤ {{ live.targets.satFatMin }} g、紅虛線＝上限 {{ live.targets.satFatMax }} g。點圖例可隱藏/顯示該資料。</p>
    </details>
  </section>

  <section
    class="scroll-mt-24 rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200 sm:scroll-mt-32"
    :class="{ hidden: !series.length }"
    data-chart="protein"
  >
    <h2 class="font-semibold text-slate-800">💪 蛋白質 <span class="text-xs font-normal text-slate-400">(g/日)</span></h2>
    <p v-if="!hasMacroData" class="mt-1 text-xs text-slate-400">此期間尚無已分析的餐點，蛋白質無資料。</p>
    <div class="mt-2 h-72"><canvas ref="proteinCanvas" role="img" aria-label="蛋白質趨勢圖" /></div>
    <details class="mt-3 space-y-1 text-xs text-slate-500">
      <summary class="cursor-pointer font-medium text-slate-600">ⓘ 圖例說明</summary>
      <p v-if="proteinInfo.kidney.length">
        {{ proteinInfo.kidney.join('、') }}，所以只顯示建議量 {{ proteinInfo.levels[0].grams }} g，超過時長條變紅。依據：{{ RULES.protein.kidneySource }}。
      </p>
      <p v-else>
        長條顏色＝達到哪一級：<template v-for="(name, i) in ['低於一般', ...proteinInfo.levels.map((l) => l.label)]" :key="name"
          ><span class="legend-dot" :style="{ background: COLORS.proteinBars[i] }"></span>{{ name }} </template
        >。虛線＝三個標準：{{ RULES.protein.source }}。
      </p>
      <p>標準用目前體重 {{ proteinInfo.weight }} kg 計算。攝取量是 AI 估算，只包含有分析的餐點；無長條＝當天沒有已分析的餐點。</p>
    </details>
  </section>

  <section
    ref="waterSection"
    class="scroll-mt-24 rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200 sm:scroll-mt-32"
    :class="{ hidden: !series.length }"
    data-chart="water"
  >
    <h2 class="font-semibold text-slate-800">💧 飲水 <span class="text-xs font-normal text-slate-400">(cc/日)</span></h2>
    <p v-if="!hasWaterData" class="mt-1 text-xs text-slate-400">此期間尚無飲水紀錄。</p>
    <div class="mt-2 h-72 sm:h-72"><canvas ref="waterCanvas" role="img" aria-label="飲水趨勢圖" /></div>
    <details class="mt-3 space-y-1 text-xs text-slate-500">
      <summary class="cursor-pointer font-medium text-slate-600">ⓘ 圖例說明</summary>
      <p>藍色面積＝當日飲水量；淺藍帶＝安全區 {{ live.targets.hydrationMin }}–{{ live.targets.hydrationMax }} cc（依體重 {{ live.targets.userWeight }} kg，下限不低於 2000 cc）。</p>
    </details>
  </section>

  <section
    ref="exerciseSection"
    class="scroll-mt-24 rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200 sm:scroll-mt-32"
    :class="{ hidden: !series.length }"
    data-chart="exercise"
  >
    <h2 class="font-semibold text-slate-800">🏃 運動 <span class="text-xs font-normal text-slate-400">(分鐘/日，依類別；折線為近 7 天有氧累計)</span></h2>
    <p v-if="!hasExerciseData" class="mt-1 text-xs text-slate-400">此期間尚無運動紀錄。</p>
    <p v-else class="mt-1 text-xs text-slate-600" data-testid="trend-strength">
      💪 肌力：此期間 {{ strengthPeriod.days }} 天、共 {{ strengthPeriod.sets }} 組（每週目標 {{ live.targets.strengthWeekTarget }} 天）
    </p>
    <div class="mt-2 h-72 sm:h-72"><canvas ref="exerciseCanvas" role="img" aria-label="運動趨勢圖" /></div>
    <details class="mt-3 space-y-1 text-xs text-slate-500">
      <summary class="cursor-pointer font-medium text-slate-600">ⓘ 圖例說明</summary>
      <p>
        長條（當日分鐘，依類別堆疊）：<span class="legend-dot" :style="{ background: COLORS.exAerobic }"></span>深綠＝中等以上有氧（費力 1 分鐘算 2 分鐘）、
        <span class="legend-dot" :style="{ background: COLORS.exUnrated }"></span>灰＝沒有選強度的有氧（舊紀錄，以中等計算）、
        <span class="legend-dot" :style="{ background: COLORS.exLight }"></span>淺綠＝輕度活動、
        <span class="legend-dot" :style="{ background: COLORS.exStrength }"></span>紫＝肌力。
      </p>
      <p>
        肌力的分鐘含組間休息（記錄時填的實際時間，或依動作速度加上每組休息 {{ live.targets.strengthRestSec }} 秒估算），點長條可看組數。肌力的效果看天數和組數，不換算成有氧分鐘。
      </p>
      <p>
        <span class="legend-dot" :style="{ background: COLORS.exWeek }"></span>橘線（右軸）＝往回 7 天的有氧累計，虛線＝每週目標 {{ live.targets.aerobicWeekTarget }} 分。點圖例可隱藏/顯示該資料。
      </p>
    </details>
  </section>
  </div>
</template>

<style scoped>
.legend-dot {
  display: inline-block;
  width: 0.6rem;
  height: 0.6rem;
  margin: 0 0.2rem 0 0.1rem;
  border-radius: 2px;
  vertical-align: -0.05rem;
}
</style>
