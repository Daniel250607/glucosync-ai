<script setup>
import { computed, inject, reactive, ref, watch } from 'vue'
import { LAB_FIELDS, URINE_QUALITATIVE, WEIGHT_LIMITS, getBaselineDate, labMeets, labName, labZh, hydrationRangeFromWeight, live, recordWeight, sanitizeWeight, takesSglt2Inhibitor, updateCustom, resetCustom, weightEntries } from '../data/presets.js'
import { averageIntake, evaluateLabs, summarizeDay } from '../services/gemini.js'
import { getAiKey, todayKey } from '../firebase.js'
import { sanitizeLabNumber, sanitizeQualitative } from '../data/labContext.js'
import { DAILY_TRACKING } from '../data/features.js'
import { RULES, ruleTargetsFor } from '../data/targetRules.js'
import { parseBaselineLabs } from '../data/healthContextImport.js'
import LabTrendChart from './LabTrendChart.vue'
import ClinicReport from './ClinicReport.vue'

const props = defineProps({
  labs: { type: Array, required: true }, // follow-up labs, chronological
  days: { type: Object, required: true },
  patientName: { type: String, default: '' },
})
const emit = defineEmits(['add-lab', 'open-settings', 'apply-targets'])
const showToast = inject('showToast', () => {})

const reportOpen = ref(false)
// Computed (not inline in the template) so typing in the forms does not re-create the trend charts.
const weightList = computed(() => weightEntries(live.weightLog))

const latest = computed(() => (props.labs.length ? props.labs[props.labs.length - 1] : null))
/** Most recent value per field (a follow-up may cover only some fields), same as the report and AI prompts. */
const latestByField = computed(() => {
  const out = {}
  for (const l of props.labs) {
    for (const f of [...LAB_FIELDS, ...URINE_QUALITATIVE]) {
      const v = l[f.key]
      if (v !== '' && v != null) out[f.key] = { value: v, date: l.date }
    }
  }
  return out
})

function statusOf(field, value) {
  const met = labMeets(field, value)
  return met == null ? 'none' : met ? 'met' : 'unmet'
}
const STATUS_STYLE = {
  met: 'bg-emerald-100 text-emerald-800',
  unmet: 'bg-amber-100 text-amber-800',
  none: 'bg-slate-100 text-slate-500',
}
const STATUS_TEXT = { met: '達標', unmet: '未達標', none: '—' }

/** U-Sugar on an SGLT-2 inhibitor: glucose in the urine is the drug effect, so it is not judged. */
function urineExpected(u) {
  return u.key === 'u_sugar' && takesSglt2Inhibitor()
}
/** Urine dipstick status: negative = met, anything else = not met; none without a value or when not judged. */
function urineStatus(u) {
  const v = sanitizeQualitative(latestByField.value[u.key]?.value ?? '')
  if (v == null || urineExpected(u)) return 'none'
  return v === '-' ? 'met' : 'unmet'
}

function delta(field, value) {
  if (value == null || value === '' || field.baseline == null) return ''
  const d = Number(value) - field.baseline
  const sign = d > 0 ? '+' : ''
  return `${sign}${Math.round(d * 100) / 100}`
}

/** Labels of filled numeric fields outside the plausible range (typos would otherwise be dropped silently from AI / report). */
function implausibleFields(values) {
  return LAB_FIELDS.filter((f) => {
    const v = values[f.key]
    return v !== '' && v != null && sanitizeLabNumber(f.key, v) == null
  }).map(labName)
}

// ---------- form ----------
const today = todayKey()
const form = reactive({ date: today, u_sugar: '', u_ketones: '', note: '', weight: '' })
for (const f of LAB_FIELDS) form[f.key] = ''
const formError = ref('')

function submit() {
  formError.value = ''
  if (!form.date) {
    formError.value = '請選擇檢驗日期。'
    return
  }
  // Urine dipstick values: normalize to the fixed scale (-, ±, + … ++++); reject anything else.
  const qual = {}
  for (const k of ['u_sugar', 'u_ketones']) {
    const raw = String(form[k] ?? '').trim()
    if (!raw) continue
    const v = sanitizeQualitative(raw)
    if (v == null) {
      formError.value = '尿糖 / 尿酮請填 -、±、+、++、+++、++++（或 陰性、微量）。'
      return
    }
    qual[k] = v
  }
  const bad = implausibleFields(form)
  if (bad.length) {
    formError.value = `數值超出合理範圍，請確認：${bad.join('、')}`
    return
  }
  const weightRaw = String(form.weight ?? '').trim()
  if (weightRaw && sanitizeWeight(weightRaw) == null) {
    formError.value = `體重請輸入 ${WEIGHT_LIMITS[0]}–${WEIGHT_LIMITS[1]} kg 之間的數字。`
    return
  }
  const lab = { date: form.date, note: form.note || '', u_sugar: qual.u_sugar || '', u_ketones: qual.u_ketones || '' }
  let count = 0
  for (const f of LAB_FIELDS) {
    if (form[f.key] !== '' && !Number.isNaN(Number(form[f.key]))) {
      lab[f.key] = Number(form[f.key])
      count++
    }
  }
  const hasLab = count || qual.u_sugar || qual.u_ketones
  if (!hasLab && !weightRaw) {
    formError.value = '請至少填寫一項檢驗數值或體重。'
    return
  }
  // Weight goes into the shared weight log (same as the daily tracker), dated on the lab date.
  if (weightRaw) recordWeight(form.date, weightRaw)
  if (hasLab) emit('add-lab', lab)
  else showToast(`已記錄 ${form.date} 的體重`)
  for (const f of LAB_FIELDS) form[f.key] = ''
  form.u_sugar = form.u_ketones = form.note = form.weight = ''
  labFormOpen.value = false
}
// The 16-field entry form stays folded until "新增檢驗 / 體重" is pressed.
const labFormOpen = ref(false)

/** Delete one weight entry (e.g. typed on the wrong date); the latest remaining one becomes the current weight. */
function removeWeight(date) {
  if (!window.confirm(`確定要刪除 ${date} 的體重紀錄？`)) return
  recordWeight(date, '')
  showToast(`已刪除 ${date} 的體重`)
}

/** One lab record as short "name value" items for the history list. */
function labRecordItems(l) {
  const items = LAB_FIELDS.filter((f) => l[f.key] != null && l[f.key] !== '').map((f) => ({ key: f.key, name: f.label, zh: labZh(f), value: l[f.key], unit: f.unit }))
  for (const u of URINE_QUALITATIVE) if (l[u.key]) items.push({ key: u.key, name: u.label, zh: labZh(u), value: l[u.key], unit: '' })
  return items
}

// ---------- baseline (personal values live in the custom config, never in the code) ----------
const baselineForm = reactive({ date: '', values: {} })
const baselineMsg = ref('')
function loadBaselineForm() {
  baselineForm.date = live.labBaseline.date || ''
  baselineForm.values = {}
  for (const f of [...LAB_FIELDS, ...URINE_QUALITATIVE]) baselineForm.values[f.key] = live.labBaseline.values[f.key] ?? ''
  baselineMsg.value = ''
}
loadBaselineForm()

/** Fill the baseline form from a local health_context.md (read in the browser, review, then press save). */
async function importBaselineFile(event) {
  const file = event.target.files?.[0]
  event.target.value = ''
  if (!file) return
  const { date, values } = parseBaselineLabs(await file.text())
  if (!Object.keys(values).length) {
    baselineMsg.value = '檔案裡找不到可辨識的檢驗數值（Glycemic / Lipids / Renal & Urine 區段）。'
    return
  }
  if (date) baselineForm.date = date
  for (const [k, v] of Object.entries(values)) baselineForm.values[k] = v
  baselineMsg.value = `已載入 ${Object.keys(values).length} 項，請檢查後按「儲存基準值」。`
}

function saveBaseline() {
  baselineMsg.value = ''
  if (!baselineForm.date) {
    baselineMsg.value = '請選擇基準檢驗日期。'
    return
  }
  const bad = implausibleFields(baselineForm.values)
  if (bad.length) {
    baselineMsg.value = `數值超出合理範圍，請確認：${bad.join('、')}`
    return
  }
  const values = {}
  for (const f of LAB_FIELDS) {
    const raw = baselineForm.values[f.key]
    if (raw !== '' && raw != null && !Number.isNaN(Number(raw))) values[f.key] = Number(raw)
  }
  for (const u of URINE_QUALITATIVE) {
    const raw = String(baselineForm.values[u.key] ?? '').trim()
    if (!raw) continue
    const v = sanitizeQualitative(raw)
    if (v == null) {
      baselineMsg.value = '尿糖 / 尿酮請填 -、±、+、++、+++、++++（或 陰性、微量）。'
      return
    }
    values[u.key] = v
  }
  updateCustom('labBaseline', { date: baselineForm.date, values })
  loadBaselineForm()
  baselineMsg.value = '基準檢驗已儲存。'
}

function clearBaseline() {
  resetCustom('labBaseline')
  loadBaselineForm()
  baselineMsg.value = '已清除基準檢驗。'
}

// ---------- AI evaluation ----------
const evaluating = ref(false)
const evalError = ref('')
const evaluation = ref(null)
const intakeStats = ref(null)
const STATUS_DOT = { green: 'bg-emerald-500', yellow: 'bg-amber-400', red: 'bg-rose-500' }

function recentIntakeDays(days) {
  const start = new Date()
  start.setDate(start.getDate() - 29)
  const startKey = todayKey(start)
  const endKey = todayKey()
  return Object.keys(days)
    .filter((k) => k >= startKey && k <= endKey)
    .sort()
    .map((k) => summarizeDay(days[k]))
}

// ---------- rule-based targets (src/data/targetRules.js; AI never decides these numbers) ----------
const hydrationBand = computed(() => hydrationRangeFromWeight(live.targets.userWeight))
const ruleResult = computed(() => ruleTargetsFor(props.labs))
const RULE_ROWS = [
  { label: '碳水 (g)', min: 'carbsMin', max: 'carbsMax' },
  { label: '飽和脂肪 警示 / 上限 (g)', min: 'satFatMin', max: 'satFatMax' },
  { label: '鈉 上限 (mg)', max: 'sodiumMax' },
]
/** "a–b" for a range row, "≤ b" for a limit-only row. */
function ruleRange(r, t) {
  return r.min ? `${t[r.min]}–${t[r.max]}` : `≤ ${t[r.max]}`
}
const targetsMatch = computed(() =>
  Object.entries(ruleResult.value.targets).every(([k, v]) => Number(live.targets[k]) === Number(v)),
)

function applyRuleTargets() {
  if (targetsMatch.value) return
  emit('apply-targets', { ...ruleResult.value.targets })
}

async function runEvaluation() {
  evalError.value = ''
  const apiKey = getAiKey()
  if (!apiKey) {
    evalError.value = '尚未設定 AI 的 API Key。'
    emit('open-settings')
    return
  }
  if (!props.labs.length) {
    evalError.value = '請先新增至少一筆追蹤檢驗結果。'
    return
  }
  evaluating.value = true
  try {
    // Without daily tracking old day records are left out: the evaluation uses the labs only.
    const recentDays = DAILY_TRACKING ? recentIntakeDays(props.days) : []
    intakeStats.value = recentDays.length ? averageIntake(recentDays) : null
    evaluation.value = await evaluateLabs({ apiKey, labs: props.labs, recentDays })
  } catch (err) {
    evalError.value = err.message || String(err)
    showToast(evalError.value)
  } finally {
    evaluating.value = false
  }
}

// ---------- sub-tabs: one group of cards at a time (same pattern as the daily tracker) ----------
const SUB_TAB_KEY = 'glucosync_labs_subtab'
const SUB_TAB_IDS = ['overview', 'trend', 'records', 'targets']
function loadSubTab() {
  try {
    const v = localStorage.getItem(SUB_TAB_KEY)
    return SUB_TAB_IDS.includes(v) ? v : 'overview'
  } catch {
    return 'overview'
  }
}
const subTab = ref(loadSubTab())
watch(subTab, (v) => {
  try {
    localStorage.setItem(SUB_TAB_KEY, v)
  } catch {
    // Remembering the tab is optional.
  }
})
/** Met / judged count over the latest value of each item, for the overview tab badge. */
const metCount = computed(() => {
  const statuses = [
    ...LAB_FIELDS.map((f) => statusOf(f, latestByField.value[f.key]?.value)),
    ...URINE_QUALITATIVE.map((u) => urineStatus(u)),
  ].filter((s) => s !== 'none')
  return { met: statuses.filter((s) => s === 'met').length, total: statuses.length }
})
const subTabs = computed(() => [
  {
    id: 'overview',
    label: '🧪 總覽',
    badge: metCount.value.total ? `達標 ${metCount.value.met}/${metCount.value.total}` : '—',
    done: metCount.value.total > 0 && metCount.value.met === metCount.value.total,
  },
  { id: 'trend', label: '📉 趨勢', badge: props.labs.length ? `${props.labs.length} 次追蹤` : '—', done: false },
  { id: 'records', label: '🧾 紀錄', badge: latest.value ? latest.value.date.slice(5) : '—', done: false },
  { id: 'targets', label: '📏 目標/AI', badge: targetsMatch.value ? '已符合' : '可套用', done: targetsMatch.value },
])
/** Cards outside the chosen sub-tab are hidden (kept mounted, so half-typed input survives a switch). */
function subTabClass(id) {
  return subTab.value === id ? '' : 'hidden'
}
</script>

<template>
  <!-- Sub-tabs: phone a row on top; desktop (md+) a column on the left. -->
  <div class="space-y-4 md:flex md:items-start md:gap-4 md:space-y-0">
    <nav
      class="grid grid-cols-4 gap-1 rounded-2xl bg-white p-1 shadow-sm ring-1 ring-slate-200 md:sticky md:w-36 md:shrink-0 md:grid-cols-1"
      :class="DAILY_TRACKING ? 'md:top-32' : 'md:top-20'"
      data-testid="lab-subtabs"
    >
      <button
        v-for="t in subTabs"
        :key="t.id"
        type="button"
        class="rounded-xl px-0.5 py-1.5 text-center md:px-3 md:py-2.5 md:text-left"
        :class="subTab === t.id ? 'bg-teal-600 text-white' : 'text-slate-600 active:bg-slate-100'"
        :aria-pressed="subTab === t.id"
        @click="subTab = t.id"
      >
        <span class="block whitespace-nowrap text-xs font-semibold md:text-base">{{ t.label }}</span>
        <span
          class="block whitespace-nowrap text-[11px] md:text-xs"
          :class="subTab === t.id ? 'text-teal-50' : t.done ? 'text-teal-600' : 'text-slate-400'"
        >{{ t.done ? '✓ ' : '' }}{{ t.badge }}</span>
      </button>
    </nav>
    <div class="gs-lab-content min-w-0 space-y-4 md:flex-1">
    <!-- Overview: baseline vs targets -->
    <section class="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200" :class="subTabClass('overview')">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2 class="font-semibold text-slate-800">🧪 檢驗里程碑</h2>
        <button
          type="button"
          class="min-h-11 rounded-xl bg-teal-600 px-4 py-2 text-sm font-semibold text-white active:bg-teal-700"
          data-testid="open-report"
          @click="reportOpen = true"
        >
          🩺 回診報告匯出
        </button>
      </div>
      <p class="text-xs text-slate-500">
        基準日 {{ getBaselineDate() || '尚未設定' }} · 追蹤目標：11-12 個月後
        <span v-if="latest"> · 最新追蹤 {{ latest.date }}</span>
      </p>

      <!-- Phones: one row per item with the latest value and status on the right (the table would be cut off). -->
      <ul class="mt-3 divide-y divide-slate-100 sm:hidden" data-testid="lab-cards">
        <li v-for="f in LAB_FIELDS" :key="f.key" class="flex items-center gap-2 py-2">
          <div class="min-w-0 flex-1">
            <p class="text-sm text-slate-800">{{ f.label }} <span class="text-xs text-slate-400">{{ labZh(f) }}</span></p>
            <p class="text-xs text-slate-500">基準 {{ f.baseline ?? '—' }} · 標準 {{ f.targetLabel }}</p>
          </div>
          <div class="shrink-0 text-right">
            <p class="font-semibold tabular-nums text-slate-800">
              <span :title="latestByField[f.key]?.date">{{ latestByField[f.key]?.value ?? '—' }}</span>
              <span v-if="latestByField[f.key]" class="text-xs font-normal text-slate-400"> {{ f.unit }}</span>
            </p>
            <p v-if="latestByField[f.key] && delta(f, latestByField[f.key].value)" class="text-[11px] tabular-nums text-slate-400">
              {{ delta(f, latestByField[f.key].value) }}
            </p>
          </div>
          <span class="w-14 shrink-0 rounded-full px-2 py-0.5 text-center text-xs" :class="STATUS_STYLE[statusOf(f, latestByField[f.key]?.value)]">
            {{ STATUS_TEXT[statusOf(f, latestByField[f.key]?.value)] }}
          </span>
        </li>
        <li v-for="u in URINE_QUALITATIVE" :key="u.key" class="flex items-center gap-2 py-2">
          <div class="min-w-0 flex-1">
            <p class="text-sm text-slate-800">{{ u.label }} <span class="text-xs text-slate-400">{{ labZh(u) }}</span></p>
            <p class="text-xs text-slate-500">基準 {{ u.baseline ?? '—' }} · 標準 {{ urineExpected(u) ? '預期陽性（藥物作用）' : '陰性' }}</p>
          </div>
          <p class="shrink-0 font-semibold text-slate-800">{{ latestByField[u.key]?.value || '—' }}</p>
          <span class="w-14 shrink-0 rounded-full px-2 py-0.5 text-center text-xs" :class="STATUS_STYLE[urineStatus(u)]">{{ STATUS_TEXT[urineStatus(u)] }}</span>
        </li>
      </ul>

      <div class="-mx-4 mt-3 hidden overflow-x-auto px-4 sm:block">
        <table class="w-full min-w-[420px] text-sm">
          <thead>
            <tr class="text-left text-xs text-slate-400">
              <th class="py-1 pr-2 font-medium">項目</th>
              <th class="py-1 pr-2 text-right font-medium">基準</th>
              <th class="py-1 pr-2 text-right font-medium">目標 / 標準</th>
              <th class="py-1 pr-2 text-right font-medium">最新</th>
              <th class="py-1 text-right font-medium">狀態</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100">
            <tr v-for="f in LAB_FIELDS" :key="f.key">
              <td class="py-2 pr-2 text-slate-700">{{ f.label }}<span class="block text-xs text-slate-400">{{ labZh(f) }}</span></td>
              <td class="py-2 pr-2 text-right text-slate-600">{{ f.baseline ?? '—' }} <span class="text-xs text-slate-400">{{ f.unit }}</span></td>
              <td class="py-2 pr-2 text-right text-slate-600">{{ f.targetLabel }}</td>
              <td class="py-2 pr-2 text-right font-medium text-slate-800">
                <template v-if="latestByField[f.key]">
                  <span :title="latestByField[f.key].date">{{ latestByField[f.key].value }}</span>
                  <span class="text-xs text-slate-400">({{ delta(f, latestByField[f.key].value) }})</span>
                </template>
                <template v-else>—</template>
              </td>
              <td class="py-2 text-right">
                <span class="rounded-full px-2 py-0.5 text-xs" :class="STATUS_STYLE[statusOf(f, latestByField[f.key]?.value)]">
                  {{ STATUS_TEXT[statusOf(f, latestByField[f.key]?.value)] }}
                </span>
              </td>
            </tr>
            <tr v-for="u in URINE_QUALITATIVE" :key="u.key">
              <td class="py-2 pr-2 text-slate-700">{{ u.label }}<span class="block text-xs text-slate-400">{{ labZh(u) }}</span></td>
              <td class="py-2 pr-2 text-right text-slate-600">{{ u.baseline ?? '—' }}</td>
              <td class="py-2 pr-2 text-right text-slate-600">{{ urineExpected(u) ? '預期陽性（藥物作用）' : '陰性' }}</td>
              <td class="py-2 pr-2 text-right font-medium text-slate-800">{{ latestByField[u.key]?.value || '—' }}</td>
              <td class="py-2 text-right">
                <span class="rounded-full px-2 py-0.5 text-xs" :class="STATUS_STYLE[urineStatus(u)]">{{ STATUS_TEXT[urineStatus(u)] }}</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p class="mt-2 text-xs text-slate-400" data-testid="lab-standard-note">
        HbA1c、空腹血糖、LDL-C、TG、UAcr 是追蹤目標；其他項目是一般成人參考值，各醫院的參考範圍可能略有不同，以檢驗單為準。
        <template v-if="LAB_FIELDS.some((f) => f.needsSex)">HDL-C、肌酸酐、尿酸的標準男女不同，請在設定頁選擇性別後才會判斷。</template>
        <template v-if="takesSglt2Inhibitor()">用藥清單有 SGLT-2 抑制劑：這類藥物會把糖從尿液排出，尿糖陽性是預期的藥物作用，所以不判斷達標。</template>
      </p>
      <div v-if="ruleResult.notices.length" class="mt-3 rounded-lg bg-amber-50 p-2.5 text-xs text-amber-800 ring-1 ring-amber-200" role="alert" data-testid="lab-notices">
        <p class="font-semibold">⚠️ 依檢驗的提醒</p>
        <p v-for="n in ruleResult.notices" :key="n" class="mt-1">• {{ n }}</p>
      </div>
    </section>

    <!-- Lab trend charts -->
    <LabTrendChart :class="subTabClass('trend')" :labs="labs" :weights="weightList" :height-cm="Number(live.targets.userHeight) || 0" />

    <!-- Entry form -->
    <section class="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200" :class="subTabClass('records')">
      <div class="flex items-center justify-between gap-2">
        <h2 class="font-semibold text-slate-800">🧾 追蹤檢驗結果</h2>
        <button
          type="button"
          class="shrink-0 rounded-lg px-3 py-1.5 text-xs font-medium"
          :class="labFormOpen ? 'bg-slate-100 text-slate-700' : 'bg-teal-600 text-white active:bg-teal-700'"
          data-testid="lab-form-toggle"
          @click="labFormOpen = !labFormOpen"
        >
          {{ labFormOpen ? '收起' : '➕ 新增檢驗 / 體重' }}
        </button>
      </div>
      <template v-if="labFormOpen">
      <div class="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
        <label class="col-span-2 text-xs text-slate-500 sm:col-span-3">
          檢驗日期
          <input
            v-model="form.date"
            type="date"
            class="mt-1 w-full rounded-lg border border-slate-300 p-2.5 text-base text-slate-800"
          />
        </label>
        <label v-for="f in LAB_FIELDS" :key="f.key" class="text-xs text-slate-500">
          {{ labName(f) }} {{ f.unit }}
          <input
            v-model="form[f.key]"
            type="number"
            step="any"
            inputmode="decimal"
            class="mt-1 w-full rounded-lg border border-slate-300 p-2.5 text-base text-slate-800"
          />
        </label>
        <label class="text-xs text-slate-500">
          U-Sugar 尿液葡萄糖（尿糖）
          <input v-model="form.u_sugar" placeholder="例如 +" class="mt-1 w-full rounded-lg border border-slate-300 p-2.5 text-base text-slate-800" />
        </label>
        <label class="text-xs text-slate-500">
          U-Ketones 尿液酮體（尿酮）
          <input v-model="form.u_ketones" placeholder="例如 -" class="mt-1 w-full rounded-lg border border-slate-300 p-2.5 text-base text-slate-800" />
        </label>
        <label class="text-xs text-slate-500">
          體重 kg（選填）
          <input v-model="form.weight" type="number" step="0.1" inputmode="decimal" data-testid="lab-form-weight" class="mt-1 w-full rounded-lg border border-slate-300 p-2.5 text-base text-slate-800" />
        </label>
        <label class="col-span-2 text-xs text-slate-500 sm:col-span-3">
          備註
          <input v-model="form.note" class="mt-1 w-full rounded-lg border border-slate-300 p-2.5 text-base text-slate-800" />
        </label>
      </div>
      <p v-if="formError" class="mt-2 text-sm text-rose-600">{{ formError }}</p>
      <button class="mt-3 w-full rounded-xl bg-teal-700 py-3.5 font-semibold text-white active:bg-teal-800" @click="submit">
        儲存
      </button>
      </template>

      <!-- History: newest record open, older ones one line each with details folded. -->
      <p v-if="!labs.length" class="mt-2 text-xs text-slate-400">還沒有追蹤檢驗紀錄。</p>
      <ul v-else class="mt-3 divide-y divide-slate-100 text-sm" data-testid="lab-history">
        <li v-for="(l, i) in [...labs].reverse()" :key="l.date" class="py-1.5">
          <details :open="i === 0">
            <summary class="cursor-pointer text-slate-700">
              <span class="font-medium text-slate-800">{{ l.date }}</span>
              <span class="ml-2 text-xs text-slate-500">{{ labRecordItems(l).length }} 項</span>
              <span v-if="l.note" class="ml-2 text-xs text-slate-400">— {{ l.note }}</span>
            </summary>
            <dl class="mt-1.5 grid grid-cols-1 gap-x-4 gap-y-1 pl-4 text-xs sm:grid-cols-2">
              <div v-for="it in labRecordItems(l)" :key="it.key" class="flex justify-between gap-2">
                <dt class="min-w-0 truncate text-slate-500">{{ it.name }} <span class="text-slate-400">{{ it.zh }}</span></dt>
                <dd class="shrink-0 font-medium tabular-nums text-slate-800">{{ it.value }} <span class="font-normal text-slate-400">{{ it.unit }}</span></dd>
              </div>
            </dl>
          </details>
        </li>
      </ul>
    </section>

    <!-- Weight history (entered with the form above or in settings) -->
    <section v-if="weightList.length" class="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200" :class="subTabClass('records')" data-testid="weight-history">
      <details>
        <summary class="cursor-pointer text-sm font-semibold text-slate-800">
          ⚖️ 體重紀錄（{{ weightList.length }} 筆，最新 {{ weightList[weightList.length - 1].kg }} kg）
        </summary>
        <ul class="mt-2 divide-y divide-slate-100 text-sm">
          <li v-for="w in [...weightList].reverse()" :key="w.date" class="flex items-center gap-3 py-1.5">
            <span class="flex-1 text-slate-700">{{ w.date }}</span>
            <span class="font-medium tabular-nums text-slate-800">{{ w.kg }} kg</span>
            <button type="button" class="rounded-lg px-3 py-2 text-xs text-rose-600 active:bg-rose-50" :aria-label="`刪除 ${w.date} 的體重`" @click="removeWeight(w.date)">刪除</button>
          </li>
        </ul>
      </details>
    </section>

    <!-- Baseline entry (rarely changed, so below the follow-up records) -->
    <section class="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200" :class="subTabClass('records')">
      <details :open="!getBaselineDate()">
        <summary class="cursor-pointer text-sm font-semibold text-slate-800">📌 基準檢驗值（{{ getBaselineDate() || '尚未設定' }}）</summary>
        <p class="mt-1 text-xs text-slate-500">個人健康資料只存在你的瀏覽器與私人 Firestore，不會放進程式碼或公開網頁。</p>
        <label class="mt-3 inline-block cursor-pointer rounded-lg bg-slate-100 px-3 py-2 text-xs text-slate-700 active:bg-slate-200">
          📂 從檔案匯入（health_context.md）
          <input type="file" accept=".md,.txt,text/plain,text/markdown" class="hidden" @change="importBaselineFile" />
        </label>
        <div class="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
          <label class="col-span-2 text-xs text-slate-500 sm:col-span-3">
            基準檢驗日期
            <input v-model="baselineForm.date" type="date" class="mt-1 w-full rounded-lg border border-slate-300 p-2.5 text-base text-slate-800" />
          </label>
          <label v-for="f in LAB_FIELDS" :key="f.key" class="text-xs text-slate-500">
            {{ labName(f) }} {{ f.unit }}
            <input v-model="baselineForm.values[f.key]" type="number" step="any" inputmode="decimal" class="mt-1 w-full rounded-lg border border-slate-300 p-2.5 text-base text-slate-800" />
          </label>
          <label v-for="u in URINE_QUALITATIVE" :key="u.key" class="text-xs text-slate-500">
            {{ labName(u) }}
            <input v-model="baselineForm.values[u.key]" placeholder="例如 +" class="mt-1 w-full rounded-lg border border-slate-300 p-2.5 text-base text-slate-800" />
          </label>
        </div>
        <p v-if="baselineMsg" class="mt-2 text-sm text-slate-600">{{ baselineMsg }}</p>
        <div class="mt-3 flex gap-2">
          <button type="button" class="flex-1 rounded-xl bg-teal-700 py-3 font-semibold text-white active:bg-teal-800" @click="saveBaseline">儲存基準值</button>
          <button type="button" class="rounded-xl bg-slate-100 px-4 py-3 text-sm text-slate-700" @click="clearBaseline">清除</button>
        </div>
      </details>
    </section>

    <!-- Rule-based daily targets -->
    <section class="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200" :class="subTabClass('targets')" data-testid="rule-targets">
      <h2 class="font-semibold text-slate-800">📏 依檢驗規則的每日目標</h2>
      <p class="text-xs text-slate-500">依最新檢驗、體重與身高，用固定的指引規則計算；同樣的資料每次結果都相同。規則最後核對：{{ RULES.reviewed }}。</p>
      <dl class="mt-3 grid grid-cols-2 gap-2 text-xs">
        <div v-for="r in RULE_ROWS" :key="r.max" class="rounded-lg bg-slate-50 p-2">
          <dt class="text-slate-500">{{ r.label }}</dt>
          <dd class="font-medium text-slate-800">
            目前 {{ ruleRange(r, live.targets) }} → 建議 {{ ruleRange(r, ruleResult.targets) }}
          </dd>
        </div>
      </dl>
      <ul class="mt-3 space-y-1 text-xs text-slate-600">
        <li v-for="r in ruleResult.reasons" :key="r.key"><b>{{ r.label }}</b>：{{ r.text }}</li>
        <li>
          <b>飲水</b>：依體重 {{ hydrationBand.userWeight }} kg 自動計算 {{ hydrationBand.hydrationMin }}–{{ hydrationBand.hydrationMax }} cc（每公斤 30–38 cc，下限不低於 2000 cc）。
        </li>
        <li>
          <b>運動</b>：每天餐後活動合計 {{ live.targets.exerciseTarget }} 分，不用每餐都做（{{ RULES.exercise.postMealSource }}）；每週中等以上有氧 {{ live.targets.aerobicWeekTarget }} 分、肌力訓練 {{ live.targets.strengthWeekTarget }} 天。依據：{{ RULES.exercise.source }}。不隨檢驗變動，可在設定頁修改。
        </li>
      </ul>
      <p v-if="ruleResult.notices.length" class="mt-3 text-xs text-amber-700">⚠️ 依檢驗的提醒在「🧪 總覽」分頁的檢驗里程碑表格下面。</p>
      <button
        type="button"
        class="mt-3 w-full rounded-xl bg-amber-600 py-3 font-semibold text-white disabled:opacity-60 active:bg-amber-700"
        data-testid="apply-rule-targets"
        :disabled="targetsMatch"
        @click="applyRuleTargets"
      >
        {{ targetsMatch ? '目前目標已符合規則' : '套用建議目標至設定' }}
      </button>
      <p class="mt-2 text-[11px] text-slate-400">醫師另有指示時，可以在設定頁自行修改；按下套用才會寫入。</p>
    </section>

    <!-- AI evaluation -->
    <section class="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200" :class="subTabClass('targets')">
      <h2 class="font-semibold text-slate-800">🤖 AI 飲食階段評估</h2>
      <p class="text-xs text-slate-500">{{ DAILY_TRACKING ? '根據最新檢驗與近 30 天飲食紀錄' : '根據最新檢驗與歷次變化' }}，調整下一階段飲食方向。</p>
      <button
        class="mt-3 w-full rounded-xl bg-indigo-600 py-3.5 font-semibold text-white disabled:opacity-50 active:bg-indigo-700"
        :disabled="evaluating"
        @click="runEvaluation"
      >
        {{ evaluating ? 'AI 評估中…' : '✨ 以 AI 評估並調整飲食階段' }}
      </button>
      <p v-if="evalError" class="mt-2 rounded-lg bg-rose-50 p-2 text-sm text-rose-700">{{ evalError }}</p>

      <div v-if="evaluation" class="mt-4 space-y-3 text-sm text-slate-700">
        <div class="rounded-2xl bg-amber-50 p-4 ring-1 ring-amber-200">
          <h3 class="text-base font-semibold text-amber-950">動態飲食解封與階段調整建議</h3>
          <p v-if="intakeStats" class="mt-1 text-xs text-amber-800">
            近 30 天平均（{{ intakeStats.logged_days }} 天有紀錄；各項只算有記錄該項的天數）：碳水 {{ intakeStats.avg_carbs_g }} g · 飽和脂肪
            {{ intakeStats.avg_saturated_fat_g }} g（{{ intakeStats.macro_days }} 天）· 飲水 {{ intakeStats.avg_hydration_cc }} cc（{{ intakeStats.hydration_days }} 天）· 運動
            {{ intakeStats.avg_exercise_min }} 分
          </p>
          <p class="mt-2 text-amber-950">{{ evaluation.unlocking_summary || '尚無解封說明。' }}</p>
          <p class="mt-2 text-[11px] text-amber-800">每日目標數字由上方「依檢驗規則的每日目標」決定，AI 只負責解釋與飲食建議。</p>
        </div>
        <div class="rounded-xl bg-indigo-50 p-3">
          <p class="font-semibold text-indigo-900">{{ evaluation.phase_name }}</p>
          <p class="mt-1">{{ evaluation.overall_assessment }}</p>
        </div>
        <ul class="space-y-1">
          <li v-for="m in evaluation.metric_progress" :key="m.metric" class="flex items-start gap-2">
            <span class="mt-1.5 size-2.5 shrink-0 rounded-full" :class="STATUS_DOT[m.status]" />
            <span><b>{{ m.metric }}</b>：{{ m.comment }}</span>
          </li>
        </ul>
        <div>
          <p class="font-medium text-slate-800">飲食調整</p>
          <ul class="ml-5 list-disc">
            <li v-for="(a, i) in evaluation.dietary_adjustments" :key="i">{{ a }}</li>
          </ul>
        </div>
        <p><b>碳水：</b>{{ evaluation.carb_guidance }}</p>
        <p><b>飽和脂肪：</b>{{ evaluation.saturated_fat_guidance }}</p>
        <p><b>水分 / 鈉：</b>{{ evaluation.hydration_sodium_guidance }}</p>
        <div v-if="evaluation.safety_flags?.length" class="rounded-xl bg-rose-50 p-3 text-rose-800">
          <p class="font-medium">⚠️ 安全提醒</p>
          <ul class="ml-5 list-disc">
            <li v-for="(s, i) in evaluation.safety_flags" :key="i">{{ s }}</li>
          </ul>
        </div>
        <p class="text-xs text-slate-400">AI 建議僅供參考，不能取代醫師診斷；用藥調整請與醫師討論。</p>
      </div>
    </section>
    </div>
    <ClinicReport v-if="reportOpen" :days="days" :labs="labs" :patient-name="patientName" @close="reportOpen = false" />
  </div>
</template>
