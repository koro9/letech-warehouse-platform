<script setup>
/**
 * 盤點 · 盤點出貨單（ST/OUT）
 *
 * 凍結期間 SD4 每張運單一張盤點出貨單，倉庫用 WMS 出庫頁照常掃。
 * 點一行看明細：每行佔了哪個批次 / 到期日（組合裝按子件）、出貨流水、並軌時還原成哪張交貨單。
 * URL 状态：?session= &state= &q= &page=
 */
import { ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ystk } from '@/api'
import { showToast } from '@/composables/useToast'
import Pager from './Pager.vue'
import SessionBar from './SessionBar.vue'
import { DELIVERY_STATES, PHASES, currentSession, errText, fmtQty, sessionId } from './shared'

const route = useRoute()
const router = useRouter()
const PAGE_SIZE = 50

const state = ref(route.query.state || '')
const q = ref(route.query.q || '')
const page = ref(Math.max(1, parseInt(route.query.page, 10) || 1))
const result = ref(null)
const loading = ref(false)

async function load() {
  if (!sessionId.value) { result.value = null; return }
  loading.value = true
  try {
    result.value = await ystk.getDeliveries({
      session_id: sessionId.value, state: state.value || undefined, q: q.value.trim() || undefined,
      page: page.value, page_size: PAGE_SIZE,
    })
  } catch (err) {
    if (!err.handledByInterceptor) showToast(errText(err, '載入盤點出貨單失敗'), 'error')
  } finally {
    loading.value = false
  }
}

function syncUrl() {
  router.replace({ query: { ...route.query, state: state.value || undefined, q: q.value.trim() || undefined,
                            page: page.value > 1 ? String(page.value) : undefined } })
}
function search() { page.value = 1; syncUrl(); load() }
function goPage(p) { page.value = p; syncUrl(); load() }
watch(sessionId, () => { page.value = 1; load() }, { immediate: true })
watch(state, search)

// 明细
const openId = ref(null)
const detail = ref(null)
async function toggle(d) {
  if (openId.value === d.id) { openId.value = null; return }
  openId.value = d.id
  detail.value = null
  try {
    detail.value = await ystk.getDelivery(d.id)
  } catch (err) {
    if (!err.handledByInterceptor) showToast(errText(err, '載入明細失敗'), 'error')
  }
}
</script>

<template>
  <div class="p-4 sm:p-6 lg:px-10 lg:py-8 max-w-[1400px]">
    <SessionBar title="盤點出貨單" subtitle="凍結期間 SD4 的出貨單。倉庫在 WMS 出庫頁掃運單號照常出貨；點一行看批次佔用和出貨流水。" />

    <template v-if="currentSession">
      <form class="flex gap-2 flex-wrap items-center mb-4" @submit.prevent="search">
        <div class="flex rounded-lg border border-gray-200 overflow-hidden bg-white text-sm">
          <button v-for="opt in [['', '全部'], ...Object.entries(DELIVERY_STATES).map(([k, v]) => [k, v.label])]" :key="opt[0]"
                  type="button" class="px-3 py-1.5" :class="state === opt[0] ? 'bg-[#2F6B5F] text-white' : 'text-gray-600 hover:bg-gray-50'"
                  @click="state = opt[0]">{{ opt[1] }}</button>
        </div>
        <input v-model="q" class="g-input flex-1 min-w-[220px] max-w-[420px]" placeholder="單號 / 運單號 / 銷售單 / Consignment" />
        <button type="submit" class="g-btn g-btn-teal !px-5">搜尋</button>
      </form>

      <div class="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden" :class="{ 'opacity-60': loading }">
        <div class="overflow-x-auto">
          <table class="w-full text-sm border-collapse min-w-[900px]">
            <thead>
              <tr class="bg-[#EAF4F1] text-[#2F6B5F] text-xs">
                <th class="text-left font-bold px-4 py-2.5">單號</th>
                <th class="text-left font-bold px-4 py-2.5">運單號</th>
                <th class="text-left font-bold px-4 py-2.5">銷售單</th>
                <th class="text-left font-bold px-4 py-2.5">狀態</th>
                <th class="text-left font-bold px-4 py-2.5">明細（已掃 / 需求）</th>
                <th class="text-left font-bold px-4 py-2.5">出貨</th>
                <th class="text-left font-bold px-4 py-2.5">還原</th>
              </tr>
            </thead>
            <tbody>
              <template v-for="d in result?.deliveries || []" :key="d.id">
                <tr class="border-t border-gray-100 hover:bg-slate-50 cursor-pointer" @click="toggle(d)">
                  <td class="px-4 py-2.5 font-bold whitespace-nowrap">{{ d.name }}</td>
                  <td class="px-4 py-2.5 font-mono">{{ d.tracking_id }}</td>
                  <td class="px-4 py-2.5 whitespace-nowrap">{{ d.sale_order }}<div v-if="d.origin_picking" class="text-xs text-gray-400">原 {{ d.origin_picking }}</div></td>
                  <td class="px-4 py-2.5"><span class="text-xs font-bold rounded-full px-2.5 py-1 whitespace-nowrap" :class="DELIVERY_STATES[d.state]?.cls">{{ d.state_label }}</span></td>
                  <td class="px-4 py-2.5">
                    <div v-for="(l, i) in d.lines" :key="i" class="font-mono text-xs whitespace-nowrap">
                      {{ l.sku }}<span v-if="l.is_combo" class="ml-1 text-violet-700">套</span>
                      <span class="ml-1 text-gray-500">{{ fmtQty(l.qty_done) }} / {{ fmtQty(l.qty_demand) }}</span>
                    </div>
                  </td>
                  <td class="px-4 py-2.5 text-xs text-gray-500 whitespace-nowrap">
                    {{ d.shipped_at || (d.cancelled_at ? `取消 ${d.cancelled_at}` : '') }}<div v-if="d.shipper">{{ d.shipper }}</div>
                  </td>
                  <td class="px-4 py-2.5 text-xs text-gray-500 whitespace-nowrap">{{ d.restored_picking }}</td>
                </tr>
                <tr v-if="openId === d.id" class="bg-slate-50">
                  <td colspan="7" class="px-4 py-3">
                    <div v-if="!detail" class="text-gray-400 text-sm">載入中…</div>
                    <div v-else class="grid gap-4 lg:grid-cols-2 text-xs">
                      <div>
                        <div class="font-bold text-gray-700 mb-1">批次佔用</div>
                        <div v-for="l in detail.lines" :key="l.id" class="mb-2">
                          <div class="font-semibold text-gray-700">{{ l.product.sku }} {{ l.product.name }}
                            <span class="text-gray-400 font-normal">需求 {{ fmtQty(l.qty_demand) }}{{ l.is_combo ? '（組合裝，按子件佔）' : '' }}</span></div>
                          <div v-for="(a, i) in l.allocations" :key="i" class="pl-3 text-gray-600 font-mono"
                               :class="{ 'line-through text-gray-300': a.state === 'released' }">
                            {{ a.kind === 'component' ? `└ ${a.product.sku} ×${fmtQty(a.qty_per_kit)}/套 ` : '' }}{{ a.lot || '—' }} · 到期 {{ a.expiry || '無' }} · {{ fmtQty(a.qty) }} 件 · {{ a.state }}{{ a.phase ? ` · ${a.phase}` : '' }}
                          </div>
                          <div v-if="!l.allocations.length" class="pl-3 text-amber-700">未佔到貨（等貨）</div>
                        </div>
                      </div>
                      <div>
                        <div class="font-bold text-gray-700 mb-1">出貨流水</div>
                        <div v-for="(m, i) in detail.moves" :key="i" class="text-gray-600 font-mono">
                          {{ m.occurred_at }} · {{ m.kind_label }} · {{ PHASES[m.phase] }} · {{ m.product.sku }} {{ m.lot }} {{ m.expiry }} · {{ fmtQty(m.qty) }}{{ m.restored ? ' · 已還原' : '' }}
                        </div>
                        <div v-if="!detail.moves.length" class="text-gray-400">還沒出貨。</div>
                        <div v-if="detail.delivery.restored_mos.length" class="mt-2 text-gray-500">還原 MO：{{ detail.delivery.restored_mos.join('、') }}</div>
                      </div>
                    </div>
                  </td>
                </tr>
              </template>
              <tr v-if="result && !result.deliveries.length">
                <td colspan="7" class="px-4 py-8 text-center text-gray-400">沒有盤點出貨單。</td>
              </tr>
            </tbody>
          </table>
        </div>
        <Pager v-if="result" :total="result.total" :page="result.page" :page-size="result.page_size" @go="goPage" />
      </div>
    </template>
  </div>
</template>
