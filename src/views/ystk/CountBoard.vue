<script setup>
/**
 * 盤點 · 點數進度（主管看板；照業務 SD4 盤點程式的 Dashboard）
 *   頂部：已完成 / 未點 / ！需覆查 / 有差異 / 件數差異
 *   左：！需覆查（要求覆點 / 已處理）；首輪點完按「把未點 SKU 列入！」
 *   右：同事點了多少
 * 同事用 App「盤點」點數（le_stocktake/controllers/count_app.py）
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ystk } from '@/api'
import { showToast } from '@/composables/useToast'
import CountSkuTable from './CountSkuTable.vue'
import SessionBar from './SessionBar.vue'
import { canManage, currentSession, errText, fmtQty, sessionId } from './shared'

const data = ref(null)
const busy = ref(false)
const table = ref(null)
let timer = null

async function load() {
  if (!sessionId.value) { data.value = null; return }
  try {
    data.value = await ystk.getCountBoard(sessionId.value)
  } catch (err) {
    if (!err.handledByInterceptor) showToast(errText(err, '載入失敗'), 'error')
  }
}
watch(sessionId, load, { immediate: true })
// 每 30 秒刷新數字（列表不自動刷，免得主管正在看時跳動）
onMounted(() => { timer = setInterval(load, 30000) })
onBeforeUnmount(() => clearInterval(timer))

async function flagUncounted(on) {
  const s = data.value.summary
  const msg = on
    ? `把 ${s.uncounted.toLocaleString()} 個未點齊的 SKU 列入「！待處理」？\n同事 App 主頁會按貨架次序列出，逐個找：沒有貨按「確認為 0」，有貨輸入數量。\n首輪點完才按；按早了可以收回。`
    : '收回還沒處理的「未點到」！？（已處理的不變）'
  if (!window.confirm(msg)) return
  busy.value = true
  try {
    const r = await ystk.flagUncounted(on)
    showToast(on ? `已列入 ${r.count} 個 SKU` : `已收回 ${r.count} 個`, 'success')
    await Promise.all([load(), table.value?.reload()])
  } catch (err) {
    if (!err.handledByInterceptor) showToast(errText(err), 'error')
  } finally {
    busy.value = false
  }
}

const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0)
const agoCls = (at) => {
  if (!at) return 'text-gray-400'
  const mins = (Date.now() - new Date(at.replace(' ', 'T') + '+08:00').getTime()) / 60000
  return mins > 30 ? 'text-amber-600' : 'text-gray-500'
}
</script>

<template>
  <div class="p-4 sm:p-6 lg:px-10 lg:py-8 max-w-[1500px]">
    <SessionBar title="點數進度" subtitle="同事用 App「盤點」掃商品點數。應有 = 期初 − 盤點前出貨；每個 SKU 點到總數等於應有、或標記的貨架都點過，就算完成。" />

    <template v-if="currentSession">
      <div v-if="data && data.session && data.session.state !== 'counting'"
           class="mb-4 rounded-xl border border-dashed border-gray-300 bg-white px-5 py-4 text-sm text-gray-500">
        場次現在不在「盤點中」{{ data.session.rebased ? '（已校正到實盤數）' : '' }}：只能看，App 不能錄入。
      </div>

      <div v-if="data?.summary" class="grid grid-cols-2 lg:grid-cols-5 gap-3 mb-4">
        <div class="col-span-2 lg:col-span-1 bg-white rounded-xl border border-gray-200 p-4">
          <div class="text-xs text-gray-500">已完成 SKU</div>
          <div class="text-2xl font-bold tabular-nums">{{ data.summary.done.toLocaleString() }}
            <span class="text-sm font-normal text-gray-400">/ {{ data.summary.total.toLocaleString() }}（{{ pct(data.summary.done, data.summary.total) }}%）</span>
          </div>
          <div class="h-2 rounded bg-gray-100 mt-2 overflow-hidden"><div class="h-2 bg-[#2F6B5F]" :style="{ width: pct(data.summary.done, data.summary.total) + '%' }"></div></div>
        </div>
        <div class="bg-white rounded-xl border border-gray-200 p-4">
          <div class="text-xs text-gray-500">未點齊 SKU</div>
          <div class="text-2xl font-bold tabular-nums">{{ data.summary.uncounted.toLocaleString() }}</div>
        </div>
        <div class="bg-white rounded-xl border border-gray-200 p-4">
          <div class="text-xs text-gray-500">！需覆查</div>
          <div class="text-2xl font-bold tabular-nums" :class="data.summary.flags ? 'text-red-600' : ''">{{ data.summary.flags.toLocaleString() }}</div>
          <div v-if="data.summary.unknown" class="text-xs text-gray-400">含系統沒有的條碼 {{ data.summary.unknown }} 個</div>
        </div>
        <div class="bg-white rounded-xl border border-gray-200 p-4">
          <div class="text-xs text-gray-500">有差異 SKU</div>
          <div class="text-2xl font-bold tabular-nums">{{ data.summary.diff_skus.toLocaleString() }}</div>
        </div>
        <div class="bg-white rounded-xl border border-gray-200 p-4">
          <div class="text-xs text-gray-500">已點件數差異</div>
          <div class="text-2xl font-bold tabular-nums" :class="data.summary.diff_units < 0 ? 'text-red-600' : data.summary.diff_units > 0 ? 'text-emerald-700' : ''">
            {{ data.summary.diff_units > 0 ? '+' : '' }}{{ fmtQty(data.summary.diff_units) }}
          </div>
          <div class="text-xs text-gray-400">應有 {{ fmtQty(data.summary.expected_units) }}，實點 {{ fmtQty(data.summary.counted_units) }}</div>
        </div>
      </div>

      <div class="grid lg:grid-cols-[1fr_300px] gap-4 items-start">
        <div>
          <div class="flex items-center gap-3 flex-wrap mb-3">
            <h3 class="text-base font-bold text-gray-800">！需覆查</h3>
            <template v-if="canManage && data?.session?.state === 'counting'">
              <button type="button" class="g-btn g-btn-teal !px-4 !py-1.5 text-sm" :disabled="busy || !data.summary.uncounted"
                      @click="flagUncounted(true)">把 {{ (data.summary.uncounted || 0).toLocaleString() }} 個未點 SKU 列入「！」</button>
              <button type="button" class="text-xs text-gray-500 underline" :disabled="busy" @click="flagUncounted(false)">收回未點的「！」</button>
            </template>
            <span class="text-xs text-gray-400">首輪點完才列入；同事在 App 逐個「確認為 0」或覆點。還有！或未點的 SKU 不能校正。</span>
          </div>
          <CountSkuTable ref="table" filter="review" :show-filters="false" @changed="load" />
        </div>

        <div class="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
          <div class="px-4 py-3 font-bold text-gray-800 border-b border-gray-100">同事</div>
          <div v-for="p in data?.staff || []" :key="p.name" class="px-4 py-2.5 border-t border-gray-50 flex items-center gap-3">
            <div class="flex-1 min-w-0">
              <div class="font-semibold text-sm truncate">{{ p.name }}</div>
              <div class="text-xs" :class="agoCls(p.last)">最後點數 {{ p.last?.slice(5, 16) || '—' }}</div>
            </div>
            <div class="text-right text-sm tabular-nums">
              <div>{{ p.skus.toLocaleString() }} SKU</div>
              <div class="text-xs text-gray-500">{{ fmtQty(p.units) }} 件</div>
            </div>
          </div>
          <div v-if="data && !data.staff.length" class="px-4 py-6 text-center text-sm text-gray-400">還沒有人點數</div>
        </div>
      </div>
    </template>
  </div>
</template>
