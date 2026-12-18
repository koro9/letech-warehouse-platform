<script setup>
/**
 * 盤點 · 盤點流水
 *
 * 凍結期間每一筆實際出庫（含組合裝耗子件 / 產出成品），只增不改。
 * S₁ = 盤點前、S₂ = 校正到實盤數之後；並軌時逐筆還原成 Odoo 交貨單 / MO。
 * URL 状态：?session= &phase= &kind= &q= &page=
 */
import { ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ystk } from '@/api'
import { showToast } from '@/composables/useToast'
import Pager from './Pager.vue'
import SessionBar from './SessionBar.vue'
import { PHASES, currentSession, errText, fmtQty, sessionId } from './shared'

const route = useRoute()
const router = useRouter()
const PAGE_SIZE = 100
const KINDS = { out: '出貨', assemble_consume: '裝套耗子件', assemble_produce: '裝套產出' }

const phase = ref(route.query.phase || '')
const kind = ref(route.query.kind || '')
const q = ref(route.query.q || '')
const page = ref(Math.max(1, parseInt(route.query.page, 10) || 1))
const result = ref(null)
const loading = ref(false)

async function load() {
  if (!sessionId.value) { result.value = null; return }
  loading.value = true
  try {
    result.value = await ystk.getMoves({
      session_id: sessionId.value, phase: phase.value || undefined, kind: kind.value || undefined,
      q: q.value.trim() || undefined, page: page.value, page_size: PAGE_SIZE,
    })
  } catch (err) {
    if (!err.handledByInterceptor) showToast(errText(err, '載入流水失敗'), 'error')
  } finally {
    loading.value = false
  }
}
function syncUrl() {
  router.replace({ query: { ...route.query, phase: phase.value || undefined, kind: kind.value || undefined,
                            q: q.value.trim() || undefined, page: page.value > 1 ? String(page.value) : undefined } })
}
function search() { page.value = 1; syncUrl(); load() }
function goPage(p) { page.value = p; syncUrl(); load() }
watch(sessionId, () => { page.value = 1; load() }, { immediate: true })
watch([phase, kind], search)
</script>

<template>
  <div class="p-4 sm:p-6 lg:px-10 lg:py-8 max-w-[1400px]">
    <SessionBar title="盤點流水" subtitle="凍結期間每一筆出庫（組合裝記子件實耗）。S₁ 盤點前、S₂ 校正後；並軌時逐筆還原到 Odoo。" />

    <template v-if="currentSession">
      <form class="flex gap-2 flex-wrap items-center mb-4" @submit.prevent="search">
        <select v-model="phase" class="border border-gray-200 rounded-lg px-3 py-1.5 bg-white text-gray-700 text-sm">
          <option value="">全部階段</option>
          <option v-for="(l, k) in PHASES" :key="k" :value="k">{{ l }}</option>
        </select>
        <select v-model="kind" class="border border-gray-200 rounded-lg px-3 py-1.5 bg-white text-gray-700 text-sm">
          <option value="">全部類型</option>
          <option v-for="(l, k) in KINDS" :key="k" :value="k">{{ l }}</option>
        </select>
        <input v-model="q" class="g-input flex-1 min-w-[220px] max-w-[420px]" placeholder="SKU / 盤點出貨單號 / 批次" />
        <button type="submit" class="g-btn g-btn-teal !px-5">搜尋</button>
      </form>

      <div class="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden" :class="{ 'opacity-60': loading }">
        <div class="overflow-x-auto">
          <table class="w-full text-sm border-collapse min-w-[900px]">
            <thead>
              <tr class="bg-[#EAF4F1] text-[#2F6B5F] text-xs">
                <th class="text-left font-bold px-4 py-2.5">時間</th>
                <th class="text-left font-bold px-4 py-2.5">階段</th>
                <th class="text-left font-bold px-4 py-2.5">類型</th>
                <th class="text-left font-bold px-4 py-2.5">盤點出貨單</th>
                <th class="text-left font-bold px-4 py-2.5">SKU</th>
                <th class="text-left font-bold px-4 py-2.5">批次 / 到期日</th>
                <th class="text-right font-bold px-4 py-2.5">數量</th>
                <th class="text-left font-bold px-4 py-2.5">操作人</th>
                <th class="text-left font-bold px-4 py-2.5">已還原</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="m in result?.moves || []" :key="m.id" class="border-t border-gray-100">
                <td class="px-4 py-2 tabular-nums whitespace-nowrap text-xs">{{ m.occurred_at }}</td>
                <td class="px-4 py-2 whitespace-nowrap text-xs">{{ PHASES[m.phase] }}</td>
                <td class="px-4 py-2 whitespace-nowrap text-xs" :class="m.kind === 'out' ? '' : 'text-violet-700'">{{ m.kind_label }}</td>
                <td class="px-4 py-2 whitespace-nowrap font-mono text-xs">{{ m.delivery?.name }}</td>
                <td class="px-4 py-2"><div class="font-mono text-xs">{{ m.product.sku }}</div><div class="text-xs text-gray-400 truncate max-w-[260px]">{{ m.product.name }}</div></td>
                <td class="px-4 py-2 font-mono text-xs whitespace-nowrap">{{ m.lot || '—' }}<div class="text-gray-400">{{ m.expiry || '無到期日' }}</div></td>
                <td class="px-4 py-2 text-right tabular-nums" :class="m.kind === 'assemble_produce' ? 'text-emerald-700' : ''">
                  {{ m.kind === 'assemble_produce' ? '+' : '−' }}{{ fmtQty(m.qty) }}
                </td>
                <td class="px-4 py-2 text-xs whitespace-nowrap">{{ m.who }}</td>
                <td class="px-4 py-2 text-xs text-gray-400 whitespace-nowrap">{{ m.restored }}</td>
              </tr>
              <tr v-if="result && !result.moves.length">
                <td colspan="9" class="px-4 py-8 text-center text-gray-400">沒有流水。</td>
              </tr>
            </tbody>
          </table>
        </div>
        <Pager v-if="result" :total="result.total" :page="result.page" :page-size="result.page_size" @go="goPage" />
      </div>
    </template>
  </div>
</template>
