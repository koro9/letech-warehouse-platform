<script setup>
/**
 * 盤點 · 實盤差額（逐 產品 × 到期日）
 *
 *   A 期初（交接時 Odoo 定格）  S₁ 盤點前淨出  應有 = A − S₁  C 實盤（各貨架加總）  D = C − 應有
 * 不追蹤批次的產品只按產品對（到期日留空）。
 * 盤點中按「匯總實盤」後才有 C；匯總可以重做（複盤後再匯總）。
 * URL 状态：?session= &filter= &q= &page=
 */
import { ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ystk } from '@/api'
import { showToast } from '@/composables/useToast'
import Pager from './Pager.vue'
import RelatedSkus from './RelatedSkus.vue'
import SessionBar from './SessionBar.vue'
import { currentSession, downloadXlsx, errText, exportRelations, fmtQty, sessionId } from './shared'

const route = useRoute()
const router = useRouter()
const PAGE_SIZE = 100
const FILTERS = [['diff', '有差額'], ['short', '盤虧'], ['over', '盤盈'], ['neg', '應有為負'], ['all', '全部']]

const filter = ref(route.query.filter || 'diff')
const q = ref(route.query.q || '')
const page = ref(Math.max(1, parseInt(route.query.page, 10) || 1))
const result = ref(null)
const loading = ref(false)
const exporting = ref(false)

const params = (p, size) => ({ session_id: sessionId.value, filter: filter.value, q: q.value.trim() || undefined, page: p, page_size: size })

async function load() {
  if (!sessionId.value) { result.value = null; return }
  loading.value = true
  try {
    result.value = await ystk.getDiff(params(page.value, PAGE_SIZE))
  } catch (err) {
    if (!err.handledByInterceptor) showToast(errText(err, '載入差額失敗'), 'error')
  } finally {
    loading.value = false
  }
}
function syncUrl() {
  router.replace({ query: { ...route.query, filter: filter.value, q: q.value.trim() || undefined,
                            page: page.value > 1 ? String(page.value) : undefined } })
}
function search() { page.value = 1; syncUrl(); load() }
function goPage(p) { page.value = p; syncUrl(); load() }
watch(sessionId, () => { page.value = 1; load() }, { immediate: true })
watch(filter, search)

async function exportXlsx() {
  exporting.value = true
  try {
    const r = await ystk.getDiff(params(1, 20000))
    const rows = [['SKU', '品名', '到期日', '期初A', '盤前淨出S1', '應有A-S1', '實盤C', '差額D', '關聯 SKU（本場總數）']]
    for (const x of r.rows) rows.push([x.product.sku, x.product.name, x.expiry, x.A, x.S, x.expected, x.C, x.D, exportRelations(x.related_skus)])
    const label = FILTERS.find(f => f[0] === filter.value)?.[1] || ''
    await downloadXlsx(`${currentSession.value.name}_實盤差額_${label}.xlsx`, rows, '實盤差額')
  } catch (err) {
    if (!err.handledByInterceptor) showToast(errText(err, '匯出失敗'), 'error')
  } finally {
    exporting.value = false
  }
}

const dCls = (d) => (d > 0 ? 'text-emerald-700' : d < 0 ? 'text-red-600' : 'text-gray-300')
</script>

<template>
  <div class="p-4 sm:p-6 lg:px-10 lg:py-8 max-w-[1400px]">
    <SessionBar title="實盤差額" subtitle="逐「產品 × 到期日」：差額 D = 實盤 C −（期初 A − 盤點前淨出 S₁）。盤點中「匯總實盤」後才有實盤數。" />

    <template v-if="currentSession">
      <form class="flex gap-2 flex-wrap items-center mb-4" @submit.prevent="search">
        <div class="flex rounded-lg border border-gray-200 overflow-hidden bg-white text-sm">
          <button v-for="f in FILTERS" :key="f[0]" type="button" class="px-3 py-1.5"
                  :class="filter === f[0] ? 'bg-[#2F6B5F] text-white' : 'text-gray-600 hover:bg-gray-50'"
                  @click="filter = f[0]">{{ f[1] }}</button>
        </div>
        <input v-model="q" class="g-input flex-1 min-w-[220px] max-w-[360px]" placeholder="SKU / 品名" />
        <button type="submit" class="g-btn g-btn-teal !px-5">搜尋</button>
        <button type="button" class="g-btn bg-white border border-gray-200 text-gray-700 !px-5 ml-auto"
                :disabled="exporting || !result?.total" @click="exportXlsx">{{ exporting ? '匯出中…' : '匯出 Excel' }}</button>
      </form>

      <div class="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden" :class="{ 'opacity-60': loading }">
        <div class="overflow-x-auto">
          <table class="w-full text-sm border-collapse min-w-[900px]">
            <thead>
              <tr class="bg-[#EAF4F1] text-[#2F6B5F] text-xs">
                <th class="text-left font-bold px-4 py-2.5">SKU</th>
                <th class="text-left font-bold px-4 py-2.5">到期日</th>
                <th class="text-right font-bold px-4 py-2.5">期初 A</th>
                <th class="text-right font-bold px-4 py-2.5">盤前淨出 S₁</th>
                <th class="text-right font-bold px-4 py-2.5">應有</th>
                <th class="text-right font-bold px-4 py-2.5">實盤 C</th>
                <th class="text-right font-bold px-4 py-2.5">差額 D</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="result && result.total" class="bg-slate-50 font-semibold text-xs">
                <td class="px-4 py-2" colspan="2">合計（{{ result.total.toLocaleString() }} 行）</td>
                <td class="px-4 py-2 text-right tabular-nums">{{ fmtQty(result.sum.A) }}</td>
                <td class="px-4 py-2 text-right tabular-nums">{{ fmtQty(result.sum.S) }}</td>
                <td class="px-4 py-2 text-right tabular-nums">{{ fmtQty(result.sum.expected) }}</td>
                <td class="px-4 py-2 text-right tabular-nums">{{ fmtQty(result.sum.C) }}</td>
                <td class="px-4 py-2 text-right tabular-nums" :class="dCls(result.sum.D)">{{ fmtQty(result.sum.D) }}</td>
              </tr>
              <tr v-for="(r, i) in result?.rows || []" :key="i" class="border-t border-gray-100">
                <td class="px-4 py-2">
                  <div class="font-mono text-xs">{{ r.product.sku }}</div>
                  <div class="text-xs text-gray-400 truncate max-w-[320px]">{{ r.product.name }}</div>
                  <RelatedSkus :items="r.related_skus" />
                </td>
                <td class="px-4 py-2 font-mono text-xs whitespace-nowrap">{{ r.expiry || '—' }}</td>
                <td class="px-4 py-2 text-right tabular-nums">{{ fmtQty(r.A) }}</td>
                <td class="px-4 py-2 text-right tabular-nums text-gray-500">{{ fmtQty(r.S) }}</td>
                <td class="px-4 py-2 text-right tabular-nums" :class="r.expected < 0 ? 'text-red-600 font-semibold' : ''">{{ fmtQty(r.expected) }}</td>
                <td class="px-4 py-2 text-right tabular-nums">{{ fmtQty(r.C) }}</td>
                <td class="px-4 py-2 text-right tabular-nums font-semibold" :class="dCls(r.D)">{{ r.D > 0 ? '+' : '' }}{{ fmtQty(r.D) }}</td>
              </tr>
              <tr v-if="result && !result.rows.length">
                <td colspan="7" class="px-4 py-8 text-center text-gray-400">
                  {{ filter === 'all' ? '還沒有期初 / 實盤數據。' : '沒有符合的行。' }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <Pager v-if="result" :total="result.total" :page="result.page" :page-size="result.page_size" @go="goPage" />
      </div>
    </template>
  </div>
</template>
