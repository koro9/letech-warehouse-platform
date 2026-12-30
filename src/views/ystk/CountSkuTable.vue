<script setup>
/**
 * App 盤點：每個 SKU 一行（點數進度的「需覆查」和「全部 SKU」共用）
 *   應有 = 期初 − 盤點前出貨；實點 = 各位置 × 到期日加總；位置一欄列出誰在哪格點了多少
 *   主管按「要求覆點」→ 同事 App 待處理裡打開時重新輸入（取代原數）；「已處理」→ 取消！
 */
import { ref, watch } from 'vue'
import { ystk } from '@/api'
import { showToast } from '@/composables/useToast'
import Pager from './Pager.vue'
import RelatedSkus from './RelatedSkus.vue'
import { canManage, currentSession, downloadXlsx, errText, exportRelations, fmtQty, sessionId } from './shared'

const props = defineProps({
  filter: { type: String, default: 'review' },
  showFilters: { type: Boolean, default: true },
  pageSize: { type: Number, default: 50 },
})
const emit = defineEmits(['changed'])

const FILTERS = [['review', '！需覆查'], ['diff', '有差異'], ['uncounted', '未點齊'], ['done', '已完成'], ['all', '全部']]
const STATUS = {
  none: { label: '未點', cls: 'bg-gray-100 text-gray-500' },
  part: { label: '部分已點', cls: 'bg-amber-100 text-amber-800' },
  done: { label: '完成', cls: 'bg-emerald-100 text-emerald-800' },
  unknown: { label: '系統沒有', cls: 'bg-red-100 text-red-700' },
}
const KIND = { manual: '同事標記', clash: '兩人不同', unknown: '系統沒有此條碼', uncounted: '未點到', review: '主管要求覆點' }

const flt = ref(props.filter)
const q = ref('')
const page = ref(1)
const result = ref(null)
const loading = ref(false)
const exporting = ref(false)
const acting = ref(null)

const params = (p, size) => ({ session_id: sessionId.value, filter: flt.value, q: q.value.trim() || undefined, page: p, page_size: size })

async function load() {
  if (!sessionId.value) { result.value = null; return }
  loading.value = true
  try {
    result.value = await ystk.getCountSkus(params(page.value, props.pageSize))
  } catch (err) {
    if (!err.handledByInterceptor) showToast(errText(err, '載入失敗'), 'error')
  } finally {
    loading.value = false
  }
}
function search() { page.value = 1; load() }
function goPage(p) { page.value = p; load() }
watch(sessionId, search, { immediate: true })
watch(flt, search)
defineExpose({ reload: load })

async function flagOp(row, op) {
  let note = ''
  if (op === 'recount') {
    note = window.prompt(`要求覆點 ${row.sku}？\n同事在 App「！待處理」打開它時，輸入的數會取代原數。\n\n說明（可不填）：`, '')
    if (note === null) return
  }
  acting.value = row.sku
  try {
    await ystk.flagOp(row.flag.id, op, note)
    showToast(op === 'recount' ? `已要求覆點 ${row.sku}` : `${row.sku} 已處理`, 'success')
    await load()
    emit('changed')
  } catch (err) {
    if (!err.handledByInterceptor) showToast(errText(err), 'error')
  } finally {
    acting.value = null
  }
}

async function exportXlsx() {
  exporting.value = true
  try {
    const r = await ystk.getCountSkus(params(1, 20000))
    const rows = [['SKU', '品名', '狀態', '應有', '實點', '差異', '標記貨架', '位置 · 到期日 · 數量 · 同事', '！', '！原因', '關聯 SKU（本場總數）']]
    for (const x of r.rows) {
      rows.push([x.sku, x.name, STATUS[x.status]?.label || x.status, x.expected, x.counted ?? '', x.diff ?? '',
        x.marks.join('、'), x.lines.map(l => `${l.location}${l.expiry ? ' · ' + l.expiry : ''}：${l.qty}（${l.employee}）`).join('；'),
        x.flag ? ({ open: '待處理', recount: '要求覆點', done: '已處理' }[x.flag.state]) : '', x.flag?.reason || '', exportRelations(x.related_skus)])
    }
    const label = FILTERS.find(f => f[0] === flt.value)?.[1].replace('！', '') || ''
    await downloadXlsx(`${currentSession.value.name}_盤點_${label}.xlsx`, rows, '盤點')
  } catch (err) {
    if (!err.handledByInterceptor) showToast(errText(err, '匯出失敗'), 'error')
  } finally {
    exporting.value = false
  }
}

/** 「未點到：應有 52 件」這種原因本身已帶類別，不再重複 */
function flagText(f) {
  const label = f.state === 'recount' ? '主管要求覆點' : KIND[f.kind] || ''
  if (!f.reason || f.reason === label) return label
  return f.reason.startsWith(label) ? f.reason : `${label}：${f.reason}`
}

const dCls = (d) => (d > 0 ? 'text-emerald-700' : d < 0 ? 'text-red-600' : 'text-gray-300')
</script>

<template>
  <div>
    <form class="flex gap-2 flex-wrap items-center mb-3" @submit.prevent="search">
      <div v-if="showFilters" class="flex rounded-lg border border-gray-200 overflow-hidden bg-white text-sm">
        <button v-for="f in FILTERS" :key="f[0]" type="button" class="px-3 py-1.5"
                :class="flt === f[0] ? 'bg-[#2F6B5F] text-white' : 'text-gray-600 hover:bg-gray-50'"
                @click="flt = f[0]">{{ f[1] }}</button>
      </div>
      <input v-model="q" class="g-input flex-1 min-w-[200px] max-w-[320px]" placeholder="SKU / 品名 / 貨架" />
      <button type="submit" class="g-btn g-btn-teal !px-5">搜尋</button>
      <button type="button" class="g-btn bg-white border border-gray-200 text-gray-700 !px-5 ml-auto"
              :disabled="exporting || !result?.total" @click="exportXlsx">{{ exporting ? '匯出中…' : '匯出 Excel' }}</button>
    </form>

    <div class="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden" :class="{ 'opacity-60': loading }">
      <div class="overflow-x-auto">
        <table class="w-full text-sm border-collapse min-w-[960px]">
          <thead>
            <tr class="bg-[#EAF4F1] text-[#2F6B5F] text-xs">
              <th class="text-left font-bold px-4 py-2.5">SKU</th>
              <th class="text-right font-bold px-3 py-2.5">應有</th>
              <th class="text-right font-bold px-3 py-2.5">實點</th>
              <th class="text-right font-bold px-3 py-2.5">差異</th>
              <th class="text-left font-bold px-4 py-2.5">位置 · 到期日 · 數量（同事 時間）</th>
              <th class="text-left font-bold px-4 py-2.5 w-[180px]"></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in result?.rows || []" :key="r.sku" class="border-t border-gray-100 align-top">
              <td class="px-4 py-2.5">
                <div class="flex items-center gap-2">
                  <span class="font-mono text-xs font-semibold">{{ r.sku }}</span>
                  <span class="text-[11px] font-bold rounded px-1.5 py-0.5" :class="STATUS[r.status]?.cls">{{ STATUS[r.status]?.label }}</span>
                </div>
                <div v-if="r.known" class="text-xs text-gray-500 max-w-[300px]">{{ r.name }}</div>
                <RelatedSkus :items="r.related_skus" />
                <div v-if="r.flag && r.flag.open" class="text-xs text-red-600 font-semibold mt-0.5">
                  ！{{ flagText(r.flag) }}
                  <span class="text-gray-400 font-normal">（{{ r.flag.by || '—' }} {{ r.flag.at?.slice(5, 16) }}）</span>
                </div>
              </td>
              <td class="px-3 py-2.5 text-right tabular-nums">{{ fmtQty(r.expected) }}</td>
              <td class="px-3 py-2.5 text-right tabular-nums">{{ fmtQty(r.counted) }}</td>
              <td class="px-3 py-2.5 text-right tabular-nums font-semibold" :class="dCls(r.diff)">
                {{ r.diff > 0 ? '+' : '' }}{{ fmtQty(r.diff) }}
              </td>
              <td class="px-4 py-2.5 text-xs">
                <div v-for="(l, i) in r.lines" :key="i" class="whitespace-nowrap">
                  <b>{{ l.location }}</b><span v-if="l.expiry" class="font-mono"> · {{ l.expiry }}</span>：<b>{{ fmtQty(l.qty) }}</b>
                  <span class="text-gray-400">（{{ l.employee || '—' }} {{ l.at?.slice(11, 16) }}）</span>
                </div>
                <div v-if="r.marks.length && r.status !== 'done'" class="text-gray-400 mt-0.5">標記貨架：{{ r.marks.join('、') }}</div>
                <div v-if="!r.lines.length && !r.marks.length && r.known" class="text-gray-400">沒有貨架標記（未上架）</div>
              </td>
              <td class="px-4 py-2.5 text-right whitespace-nowrap">
                <template v-if="canManage && r.flag && r.flag.open">
                  <button v-if="r.flag.state !== 'recount' && r.known" type="button"
                          class="g-btn bg-white border border-gray-200 text-gray-700 !px-3 !py-1 text-xs"
                          :disabled="acting === r.sku" @click="flagOp(r, 'recount')">要求覆點</button>
                  <button type="button" class="g-btn g-btn-teal !px-3 !py-1 text-xs ml-1"
                          :disabled="acting === r.sku" @click="flagOp(r, 'done')">已處理</button>
                </template>
              </td>
            </tr>
            <tr v-if="result && !result.rows.length">
              <td colspan="6" class="px-4 py-8 text-center text-gray-400">沒有符合的 SKU。</td>
            </tr>
          </tbody>
        </table>
      </div>
      <Pager v-if="result" :total="result.total" :page="result.page" :page-size="result.page_size" @go="goPage" />
    </div>
  </div>
</template>
