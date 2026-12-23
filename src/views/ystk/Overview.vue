<script setup>
/**
 * 盤點 · 盤點總覽（年底盤點系統 le_stocktake）
 *
 * 一個場次從頭到尾：交接 → 凍結出貨 → 盤點 → 校正到實盤數 → 繼續出貨 → 並軌 → 解凍。
 * 上面是進度條和「下一步」按鈕（只有庫存管理員看得到按鈕），下面是數字和記錄。
 * 交接 / 並軌跑的時候每 8 秒自動刷新。
 */
import { computed, onUnmounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { ystk } from '@/api'
import { showToast } from '@/composables/useToast'
import ShelfStatCards from '@/views/shelf/ShelfStatCards.vue'
import SessionBar from './SessionBar.vue'
import { canManage, currentSession, errText, fmtQty, loadSessions, sessionId } from './shared'

const router = useRouter()
const data = ref(null)
const loading = ref(false)
const busy = ref(false)
let timer = null

async function load() {
  if (!sessionId.value) { data.value = null; return }
  loading.value = true
  try {
    const id = sessionId.value
    const result = await ystk.getOverview(id)
    if (id !== sessionId.value) return
    data.value = result
    if (currentSession.value?.id === id) Object.assign(currentSession.value, result.session)
  } catch (err) {
    if (!err.handledByInterceptor) showToast(errText(err, '載入總覽失敗'), 'error')
  } finally {
    loading.value = false
  }
}
watch(sessionId, load, { immediate: true })

const s = computed(() => data.value?.session)
const st = computed(() => data.value?.stats)
const running = computed(() => ['handover', 'merging'].includes(s.value?.state))

watch(running, (on) => {
  clearInterval(timer)
  if (on) timer = setInterval(load, 8000)
}, { immediate: true })
onUnmounted(() => clearInterval(timer))

// ---------------- 進度條 ----------------
const STAGES = [
  { key: 'draft', label: '未開始', time: null },
  { key: 'handover', label: '交接', time: 'handover_at' },
  { key: 'frozen1', label: '凍結出貨（S₁）', time: 'freeze_at' },
  { key: 'counting', label: '盤點', time: 'count_started_at' },
  { key: 'frozen2', label: '按實盤出貨（S₂）', time: 'rebased_at' },
  { key: 'merging', label: '並軌', time: 'merge_started_at' },
  { key: 'done', label: '解凍', time: 'unfreeze_at' },
]
const visibleStages = computed(() => s.value?.aborted ? [
  STAGES[0], STAGES[1],
  { key: 'merging', label: '恢復預留與交貨單', time: 'merge_started_at' },
  { key: 'done', label: '交回 Odoo', time: 'unfreeze_at' },
] : STAGES)
const stageIdx = computed(() => {
  const x = s.value
  if (!x) return 0
  if (x.aborted) return x.state === 'done' ? 3 : 2
  if (x.state === 'frozen') return x.times.rebased_at ? 4 : 2
  return { draft: 0, handover: 1, counting: 3, merging: 5, done: 6 }[x.state] ?? 0
})

// ---------------- 數字 ----------------
const mv = (k) => st.value?.moves?.[k] || { rows: 0, qty: 0, deliveries: 0, restored: 0 }
const cards = computed(() => {
  if (!st.value) return []
  const d = st.value.deliveries
  return [
    { label: '盤點出貨單 · 可出貨', value: d.ready, unit: '張' },
    { label: '等貨（缺料）', value: d.waiting, unit: '張', tone: d.waiting ? 'warn' : 'muted' },
    { label: '已出貨', value: d.shipped, unit: '張' },
    { label: '已取消', value: d.cancelled, unit: '張', tone: 'muted' },
  ]
})
const cards2 = computed(() => {
  if (!st.value) return []
  const o = st.value.opening
  const c = st.value.count
  return [
    { label: '期初（交接時 Odoo 定格）', value: o.rows ? `${fmtQty(o.qty)}` : '—', unit: o.rows ? `件 · ${o.sku} SKU` : '' },
    { label: 'S₁ 盤點前出貨', value: mv('s1_out').qty, unit: `件 · ${mv('s1_out').deliveries} 單` },
    { label: '實盤', value: c.rows ? fmtQty(c.qty) : '—', unit: c.rows ? `件 · ${c.sku} SKU · ${c.locations} 貨架` : '' },
    { label: 'S₂ 盤點後出貨', value: mv('s2_out').qty, unit: `件 · ${mv('s2_out').deliveries} 單` },
  ]
})
const diffCards = computed(() => {
  const d = st.value?.diff
  if (!d) return []
  return [
    { label: '有差額的 產品×到期日', value: d.diff_rows, unit: `/ ${d.rows}`, tone: d.diff_rows ? 'warn' : 'muted' },
    { label: '盤盈（實盤比應有多）', value: d.over_qty, unit: '件', tone: 'amber' },
    { label: '盤虧（實盤比應有少）', value: d.short_qty, unit: '件', tone: d.short_qty ? 'warn' : 'muted' },
    { label: '應有數為負（要先查）', value: d.neg_expected, unit: '行', tone: d.neg_expected ? 'warn' : 'muted' },
  ]
})

// ---------------- 按鈕 ----------------
async function op(name, body = {}, ok = '已完成') {
  if (busy.value || s.value?.id !== sessionId.value) return
  busy.value = true
  try {
    await ystk.sessionOp(sessionId.value, name, body)
    showToast(ok, 'success')
    await loadSessions(sessionId.value)
    await load()
  } catch (err) {
    if (!err.handledByInterceptor) showToast(errText(err), 'error')
  } finally {
    busy.value = false
  }
}

function confirmByName(text) {
  const name = s.value.name
  const typed = window.prompt(`${text}\n\n確認請輸入場次名稱：${name}`)
  if (typed === null) return null
  if (typed.trim() !== name) { showToast('名稱不符，沒有執行', 'error'); return null }
  return typed.trim()
}

function startHandover() {
  const c = confirmByName(
    '【開始交接】\n' +
    '按下後開始交接，請暫停 SD4 出貨：\n' +
    '・有效的 SD4 運單會取消原交貨單，改由盤點系統發「盤點出貨單」\n' +
    '・帳面套裝拆回散件，拍期初快照\n' +
    '・之後 SD4 不能收貨、調撥，直到並軌解凍\n' +
    '只在正式盤點開始那一刻按（例如 01-01 00:00）。')
  if (c) op('start_handover', { confirm: c }, '交接已開始，後台分段執行中')
}
function startCounting() {
  if (window.confirm('開始盤點？\n盤點中當天不出貨；盤完匯總實盤數、校正後才恢復出貨。')) op('start_counting', {}, '已進入盤點中')
}
function collect() { op('collect_counts', {}, '已匯總實盤數') }
function rebase() {
  if (window.confirm('校正到實盤數？\n之後可賣數、挑批次都按實盤數；未出貨的盤點出貨單會重新佔貨、HKTV 可賣數全部重推。')) {
    op('rebase', {}, '已校正到實盤數，恢復出貨')
  }
}
function startMerge() {
  const c = confirmByName(
    '【開始並軌】\n' +
    '按下後盤點出貨單停止出貨，後台把兩條帳合回 Odoo：\n' +
    '還原 S₁ → 寫實盤（同時上貨架）→ 還原 S₂ → 驗收 → 未出的單轉回 Odoo → 解凍。\n' +
    '倉庫當天出完貨後才按。')
  if (c) op('start_merge', { confirm: c }, '並軌已開始，後台分段執行中')
}
// 不盤點直接並軌：任何場次在校正到實盤數之前都可以這樣結束（試跑一天、或這次決定不盤）
function startMergeSkipCount() {
  const c = confirmByName(
    '【不盤點直接並軌】\n' +
    '不寫任何盤點差額。按下後盤點出貨單停止出貨，後台把凍結期間的出貨還原回 Odoo（組合裝照樣建 MO），\n' +
    '驗收 → 未出的單轉回 Odoo → 解凍。Odoo 庫存 = 期初 − 凍結期間出貨。\n' +
    '已錄入的盤點數不會寫回。倉庫當天出完貨後才按。')
  if (c) op('start_merge_skip_count', { confirm: c }, '不盤點並軌已開始，後台分段執行中')
}
function abortHandover() {
  if (busy.value || s.value?.state !== 'handover') return
  const c = confirmByName(
    '取消本次交接？系統會在批次之間停止，恢復預留，將未出的有效運單轉回 Odoo。\n' +
    '已取消的交貨單會有新單號。已拆的套裝按出貨需要重新組裝，不寫入盤點差額。\n' +
    '請等「已交回 Odoo」後再出貨。'
  )
  if (c) op('abort_handover', { confirm: c }, '正在恢復，請等候交回 Odoo')
}
function cont() { op('continue', {}, '已核對續跑任務，請查看下方進度') }

const batchPick = ref('')
watch(() => s.value?.zone_batch?.id, (v) => { batchPick.value = v || '' }, { immediate: true })
function setBatch() { op('set_batch', { batch_id: Number(batchPick.value) || null }, '已設定盤點批次') }

const runSteps = computed(() => {
  if (s.value?.state === 'handover') return data.value.steps.handover
  const steps = data.value?.steps.merge || []
  return s.value?.aborted ? steps.filter(x => ['reservations', 'return_open', 'assign', 'done'].includes(x.key)) : steps
})
const runIdx = computed(() => {
  const cur = s.value?.state === 'handover' ? s.value.handover_step : s.value?.merge_step
  return runSteps.value.findIndex(y => y.key === cur)
})

const jobFailed = computed(() => data.value?.job && ['failed', 'cancelled'].includes(data.value.job.state))
const stuck = computed(() => running.value && s.value?.has_more && (!data.value?.job || jobFailed.value))

function go(name, query = {}) {
  router.push({ name, query: { session: String(sessionId.value), ...query } })
}
</script>

<template>
  <div class="p-4 sm:p-6 lg:px-10 lg:py-8 max-w-[1400px]">
    <SessionBar title="盤點總覽"
                subtitle="年底盤點從頭到尾：交接凍結 → 盤點出貨單照常出貨 → 盤點 → 校正到實盤數 → 繼續出貨 → 並軌解凍。" />

    <template v-if="currentSession && data">
      <!-- 進度條 -->
      <div class="bg-white rounded-xl border border-gray-200 shadow-sm px-4 py-4 mb-4 overflow-x-auto" :class="{ 'opacity-60': loading && !running }">
        <ol class="flex items-start min-w-[760px]">
          <li v-for="(g, i) in visibleStages" :key="g.key" class="flex-1 relative">
            <div class="flex items-center">
              <span class="w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold shrink-0"
                    :class="i < stageIdx ? 'bg-teal text-white' : i === stageIdx ? 'bg-[#2F6B5F] text-white ring-4 ring-[#EAF4F1]' : 'bg-gray-100 text-gray-400'">
                {{ i < stageIdx ? '✓' : i + 1 }}
              </span>
              <span v-if="i < visibleStages.length - 1" class="h-0.5 flex-1 mx-1" :class="i < stageIdx ? 'bg-teal' : 'bg-gray-200'"></span>
            </div>
            <div class="mt-2 pr-2">
              <div class="text-sm font-semibold" :class="i === stageIdx ? 'text-[#2F6B5F]' : i < stageIdx ? 'text-gray-700' : 'text-gray-400'">{{ g.label }}</div>
              <div v-if="g.time && s.times[g.time]" class="text-xs text-gray-400 mt-0.5 tabular-nums">{{ s.times[g.time] }}</div>
            </div>
          </li>
        </ol>
      </div>

      <!-- 下一步 -->
      <div class="bg-white rounded-xl border shadow-sm px-5 py-4 mb-5"
           :class="['draft', 'merging', 'handover'].includes(s.state) ? 'border-amber-200' : 'border-gray-200'">
        <div class="flex items-center justify-between gap-3 flex-wrap">
          <div class="font-bold text-gray-800">
            下一步
            <span v-if="!canManage" class="ml-2 text-xs font-normal text-gray-400">（按鈕只有庫存管理員看得到）</span>
          </div>
          <span v-if="running" class="text-xs text-gray-400">後台執行中，每 8 秒自動刷新</span>
        </div>

        <!-- 未開始 -->
        <div v-if="s.state === 'draft'" class="mt-3 text-sm text-gray-600 leading-relaxed">
          場次已建好，<b>現在不影響任何庫存</b>。正式盤點開始那一刻（例如 01-01 00:00）按「開始交接」：
          接手未完成的 SD4 交貨單、拆帳面套裝、拍期初、凍結 SD4。
          <div v-if="canManage" class="mt-3">
            <button type="button" class="g-btn !bg-red-600 text-white !px-5" :disabled="busy" @click="startHandover">開始交接（凍結 SD4）</button>
          </div>
        </div>

        <!-- 交接中 / 並軌中：分段進度 -->
        <div v-else-if="running" class="mt-3">
          <p v-if="s.aborted" class="mb-3 text-amber-800">正在取消交接並恢復預留，暫勿出貨。</p>
          <ol class="flex flex-wrap gap-2">
            <li v-for="(x, i) in runSteps" :key="x.key"
                class="text-xs rounded-full px-3 py-1 font-semibold"
                :class="i < runIdx ? 'bg-[#EAF4F1] text-[#2F6B5F]' : i === runIdx ? 'bg-amber-100 text-amber-800' : 'bg-gray-100 text-gray-400'">
              {{ x.label }}
            </li>
          </ol>
          <div class="mt-3 text-sm text-gray-600">
            後台任務：
            <template v-if="data.job">
              <span class="font-mono text-xs">{{ data.job.state }}</span>
              <span v-if="data.job.exc" class="ml-2 text-red-600">{{ data.job.exc }}</span>
            </template>
            <span v-else class="text-gray-400">（沒有在跑）</span>
          </div>
          <div v-if="s.state === 'handover' && canManage" class="mt-3">
            <button type="button" class="g-btn border border-red-300 bg-white text-red-700" :disabled="busy" @click="abortHandover">取消交接並恢復 Odoo</button>
          </div>
          <div v-if="stuck && canManage" class="mt-3 flex items-center gap-3">
            <button type="button" class="g-btn g-btn-teal !px-5" :disabled="busy" @click="cont">從斷點繼續</button>
            <span class="text-xs text-gray-500">後台任務停了。看下面記錄 / 錯誤修好後按這個，已做完的不會重做。</span>
          </div>
        </div>

        <!-- 凍結中（盤點前） -->
        <div v-else-if="s.state === 'frozen' && !s.times.rebased_at" class="mt-3 text-sm text-gray-600 leading-relaxed">
          SD4 已凍結，倉庫用 WMS 出庫頁照常掃<b>盤點出貨單</b>出貨。盤點當天開工前按「開始盤點」。
          <div v-if="canManage" class="mt-3">
            <button type="button" class="g-btn g-btn-teal !px-5" :disabled="busy" @click="startCounting">開始盤點（當天不出貨）</button>
            <button type="button" class="g-btn bg-white border border-red-300 text-red-700 !px-5 ml-2" :disabled="busy"
                    @click="startMergeSkipCount">不盤點直接並軌</button>
          </div>
          <div class="mt-2 text-xs text-gray-400">不盤點直接並軌：這次不盤（例如只試跑出貨），出完貨後按它結束場次並解凍，不寫盤點差額。</div>
        </div>

        <!-- 盤點中 -->
        <div v-else-if="s.state === 'counting' && data.count_app" class="mt-3 text-sm text-gray-600 leading-relaxed space-y-3">
          <div>
            ① 同事用 App「盤點」掃商品點數：已完成
            <b class="text-gray-800">{{ data.count_app.done.toLocaleString() }} / {{ data.count_app.total.toLocaleString() }}</b> SKU，
            未點齊 <b class="text-gray-800">{{ data.count_app.uncounted.toLocaleString() }}</b>，
            ！待處理 <b :class="data.count_app.flags ? 'text-red-600' : 'text-gray-800'">{{ data.count_app.flags.toLocaleString() }}</b>。
            <button type="button" class="g-btn bg-white border border-gray-200 text-gray-600 !px-4 !py-1.5 ml-2" @click="go('ystk-count')">看點數進度</button>
          </div>
          <div>
            ② 首輪點完，在「點數進度」把未點的 SKU 列入「！」，同事逐個確認為 0 或覆點；有差異的在「實盤差額」核對。
            <button type="button" class="g-btn bg-white border border-gray-200 text-gray-600 !px-4 !py-1.5 ml-2" @click="go('ystk-diff')">看實盤差額</button>
          </div>
          <div>
            ③ 「！」和未點的都清完後按「校正到實盤數」，之後按實盤數賣貨、挑批次，恢復出貨。
            <button v-if="canManage" type="button" class="g-btn g-btn-teal !px-5 ml-2"
                    :disabled="busy || !st.count.rows || data.count_app.flags > 0 || data.count_app.uncounted > 0" @click="rebase">校正到實盤數</button>
            <span v-if="data.count_app.flags || data.count_app.uncounted" class="text-xs text-amber-700 ml-2">還有！或未點的 SKU，不能校正</span>
          </div>
          <div v-if="canManage" class="text-xs text-gray-400">
            決定這次不用盤點數？
            <button type="button" class="underline text-red-700 ml-1" :disabled="busy" @click="startMergeSkipCount">不盤點直接並軌</button>
          </div>
        </div>

        <!-- 盤點中（舊：區域盤點錄入；場次指定了區域盤點批次才走這裡） -->
        <div v-else-if="s.state === 'counting'" class="mt-3 text-sm text-gray-600 leading-relaxed space-y-3">
          <div>
            ① 用「任務單」把貨架分給員工，PDA 盤點錄入。盤點批次：
            <template v-if="canManage">
              <select v-model="batchPick" class="border border-gray-200 rounded-lg px-3 py-1.5 bg-white text-gray-700 ml-1">
                <option value="">（未選）</option>
                <option v-for="b in data.zone_batches" :key="b.id" :value="b.id">{{ b.name }}{{ b.state === 'closed' ? '（已結束）' : '' }}</option>
              </select>
              <button type="button" class="g-btn bg-white border border-gray-200 text-gray-700 !px-4 !py-1.5 ml-2"
                      :disabled="busy || String(batchPick) === String(s.zone_batch?.id || '')" @click="setBatch">設定</button>
            </template>
            <b v-else>{{ s.zone_batch?.name || '（未選）' }}</b>
            <button type="button" class="g-btn bg-white border border-gray-200 text-gray-600 !px-4 !py-1.5 ml-2" @click="go('zone-tasks')">去任務單</button>
          </div>
          <div>
            ② 全部任務單提交後按「匯總實盤」，到「實盤差額」看差異（可再派人複盤後重新匯總）。
            <button v-if="canManage" type="button" class="g-btn g-btn-teal !px-5 ml-2" :disabled="busy || !s.zone_batch" @click="collect">匯總實盤</button>
            <button type="button" class="g-btn bg-white border border-gray-200 text-gray-600 !px-4 !py-1.5 ml-2" @click="go('ystk-diff')">看實盤差額</button>
          </div>
          <div>
            ③ 差額確認後按「校正到實盤數」，之後按實盤數賣貨、挑批次，恢復出貨。
            <button v-if="canManage" type="button" class="g-btn g-btn-teal !px-5 ml-2" :disabled="busy || !st.count.rows" @click="rebase">校正到實盤數</button>
          </div>
          <div v-if="canManage" class="text-xs text-gray-400">
            決定這次不用盤點數？
            <button type="button" class="underline text-red-700 ml-1" :disabled="busy" @click="startMergeSkipCount">不盤點直接並軌</button>
          </div>
        </div>

        <!-- 凍結中（已校正） -->
        <div v-else-if="s.state === 'frozen'" class="mt-3 text-sm text-gray-600 leading-relaxed">
          已按實盤數出貨中（S₂）。並軌那天倉庫出完貨後按「開始並軌」，後台合帳、上貨架、解凍，Odoo 接手出貨。
          <div v-if="canManage" class="mt-3">
            <button type="button" class="g-btn !bg-red-600 text-white !px-5" :disabled="busy" @click="startMerge">開始並軌</button>
          </div>
        </div>

        <!-- 完成 -->
        <div v-else-if="s.state === 'done'" class="mt-3 text-sm text-gray-600">
          <span v-if="s.aborted">交接已取消，已交回 Odoo。未出貨轉回 {{ fmtQty(st.returned_deliveries) }} 張，請查看下方預留記錄。</span>
          <span v-else>已解凍，Odoo 接手出貨。還原交貨單 {{ fmtQty(st.restored_deliveries) }} 張，未出的單轉回 Odoo {{ fmtQty(st.returned_deliveries) }} 張。驗收結果見下面記錄。</span>
        </div>
      </div>

      <ShelfStatCards :stats="cards" />
      <ShelfStatCards :stats="cards2" />
      <ShelfStatCards v-if="diffCards.length" :stats="diffCards" />

      <div class="flex gap-2 flex-wrap mb-5">
        <button type="button" class="g-btn g-btn-teal !px-5" @click="go('ystk-deliveries')">盤點出貨單</button>
        <button type="button" class="g-btn bg-white border border-gray-200 text-gray-700 !px-5" @click="go('ystk-deliveries', { state: 'waiting' })">看等貨的單</button>
        <button type="button" class="g-btn bg-white border border-gray-200 text-gray-700 !px-5" @click="go('ystk-moves')">盤點流水</button>
        <button type="button" class="g-btn bg-white border border-gray-200 text-gray-700 !px-5" @click="go('ystk-diff')">實盤差額</button>
      </div>

      <div class="grid gap-5 xl:grid-cols-[1.4fr_1fr]">
        <div class="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
          <div class="px-4 py-3 font-bold text-gray-800 border-b border-gray-100">場次記錄</div>
          <ul class="divide-y divide-gray-100 max-h-[520px] overflow-y-auto">
            <li v-for="(m, i) in data.messages" :key="i" class="px-4 py-2.5 text-sm">
              <div class="text-xs text-gray-400 tabular-nums">{{ m.date }} · {{ m.author }}</div>
              <div v-if="m.body" class="whitespace-pre-line text-gray-700 mt-0.5">{{ m.body }}</div>
              <div v-for="t in m.tracking" :key="t" class="text-gray-500 text-xs mt-0.5">{{ t }}</div>
            </li>
            <li v-if="!data.messages.length" class="px-4 py-8 text-center text-gray-400">還沒有記錄。</li>
          </ul>
        </div>
        <div class="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
          <div class="px-4 py-3 font-bold text-gray-800 border-b border-gray-100">交接明細</div>
          <pre v-if="s.handover_log" class="px-4 py-3 text-xs text-gray-600 whitespace-pre-wrap max-h-[520px] overflow-y-auto">{{ s.handover_log }}</pre>
          <div v-else class="px-4 py-8 text-center text-gray-400 text-sm">還沒交接。</div>
        </div>
      </div>
    </template>
  </div>
</template>
