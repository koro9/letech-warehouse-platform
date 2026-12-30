<script setup>
/** 盤點 · 操作記錄（App 點數、標！、主管處理；只加不改） */
import { ref, watch } from 'vue'
import { ystk } from '@/api'
import { showToast } from '@/composables/useToast'
import Pager from './Pager.vue'
import RelatedSkus from './RelatedSkus.vue'
import SessionBar from './SessionBar.vue'
import { currentSession, downloadXlsx, errText, exportRelations, fmtQty, sessionId } from './shared'

const PAGE_SIZE = 100
const ACTIONS = [['', '全部'], ['count', '點數'], ['flag', '標記！'], ['unflag', '取消！'], ['clash', '兩人不同'], ['unknown', '系統沒有此條碼'], ['review', '主管處理']]
const q = ref('')
const action = ref('')
const page = ref(1)
const result = ref(null)
const loading = ref(false)
const exporting = ref(false)

const params = (p, size) => ({ session_id: sessionId.value, q: q.value.trim() || undefined, action: action.value || undefined, page: p, page_size: size })

async function load() {
  if (!sessionId.value) { result.value = null; return }
  loading.value = true
  try {
    result.value = await ystk.getCountLogs(params(page.value, PAGE_SIZE))
  } catch (err) {
    if (!err.handledByInterceptor) showToast(errText(err, '載入失敗'), 'error')
  } finally {
    loading.value = false
  }
}
function search() { page.value = 1; load() }
function goPage(p) { page.value = p; load() }
watch(sessionId, search, { immediate: true })
watch(action, search)

async function exportXlsx() {
  exporting.value = true
  try {
    const r = await ystk.getCountLogs(params(1, 20000))
    const rows = [['時間', '同事', '動作', 'SKU', '品名', '位置', '到期日', '原數', '新數', '說明', '設備', '關聯 SKU（本場總數）']]
    for (const x of r.rows) rows.push([x.at, x.employee, x.action_label, x.sku, x.name, x.location, x.expiry, x.before, x.after, x.note, x.device, exportRelations(x.related_skus)])
    await downloadXlsx(`${currentSession.value.name}_盤點操作記錄.xlsx`, rows, '操作記錄')
  } catch (err) {
    if (!err.handledByInterceptor) showToast(errText(err, '匯出失敗'), 'error')
  } finally {
    exporting.value = false
  }
}
</script>

<template>
  <div class="p-4 sm:p-6 lg:px-10 lg:py-8 max-w-[1400px]">
    <SessionBar title="操作記錄" subtitle="App 每一次點數（原數 → 新數）、標記！、主管要求覆點 / 已處理。只加不改。" />
    <template v-if="currentSession">
      <form class="flex gap-2 flex-wrap items-center mb-3" @submit.prevent="search">
        <select v-model="action" class="border border-gray-200 rounded-lg px-3 py-1.5 bg-white text-gray-700 text-sm">
          <option v-for="a in ACTIONS" :key="a[0]" :value="a[0]">{{ a[1] }}</option>
        </select>
        <input v-model="q" class="g-input flex-1 min-w-[200px] max-w-[320px]" placeholder="SKU / 條碼 / 同事 / 貨架" />
        <button type="submit" class="g-btn g-btn-teal !px-5">搜尋</button>
        <button type="button" class="g-btn bg-white border border-gray-200 text-gray-700 !px-5 ml-auto"
                :disabled="exporting || !result?.total" @click="exportXlsx">{{ exporting ? '匯出中…' : '匯出 Excel' }}</button>
      </form>
      <div class="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden" :class="{ 'opacity-60': loading }">
        <div class="overflow-x-auto">
          <table class="w-full text-sm border-collapse min-w-[900px]">
            <thead>
              <tr class="bg-[#EAF4F1] text-[#2F6B5F] text-xs">
                <th class="text-left font-bold px-4 py-2.5">時間</th>
                <th class="text-left font-bold px-4 py-2.5">同事</th>
                <th class="text-left font-bold px-4 py-2.5">動作</th>
                <th class="text-left font-bold px-4 py-2.5">SKU</th>
                <th class="text-left font-bold px-4 py-2.5">位置 · 到期日</th>
                <th class="text-right font-bold px-4 py-2.5">原數 → 新數</th>
                <th class="text-left font-bold px-4 py-2.5">說明</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(r, i) in result?.rows || []" :key="i" class="border-t border-gray-100">
                <td class="px-4 py-2 text-xs text-gray-500 whitespace-nowrap">{{ r.at?.slice(5, 16) }}</td>
                <td class="px-4 py-2 whitespace-nowrap">{{ r.employee || '—' }}</td>
                <td class="px-4 py-2 whitespace-nowrap" :class="['flag', 'clash', 'unknown'].includes(r.action) ? 'text-red-600 font-semibold' : ''">{{ r.action_label }}</td>
                <td class="px-4 py-2">
                  <div class="font-mono text-xs">{{ r.sku }}</div>
                  <div class="text-xs text-gray-400 truncate max-w-[260px]">{{ r.name }}</div>
                  <RelatedSkus :items="r.related_skus" />
                </td>
                <td class="px-4 py-2 text-xs whitespace-nowrap">{{ r.location || '' }}<span v-if="r.expiry" class="font-mono"> · {{ r.expiry }}</span></td>
                <td class="px-4 py-2 text-right tabular-nums whitespace-nowrap">
                  <template v-if="r.action === 'count' || r.action === 'unknown'">{{ fmtQty(r.before) }} → <b>{{ r.note === '刪除' ? '刪除' : fmtQty(r.after) }}</b></template>
                </td>
                <td class="px-4 py-2 text-xs text-gray-600">{{ r.note === '刪除' ? '' : r.note }}</td>
              </tr>
              <tr v-if="result && !result.rows.length">
                <td colspan="7" class="px-4 py-8 text-center text-gray-400">沒有記錄。</td>
              </tr>
            </tbody>
          </table>
        </div>
        <Pager v-if="result" :total="result.total" :page="result.page" :page-size="result.page_size" @go="goPage" />
      </div>
    </template>
  </div>
</template>
