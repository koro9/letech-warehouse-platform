<script setup>
/**
 * 倉庫作業中心 · 綁定清單（SKU 綁貨架 = le.product.bin，SD4 only）
 *
 * 直接把多对多表读出来：一行 = 一个 SKU 绑一个货架。一个 SKU 绑两格就是两行，同理货架。
 * 新绑的排最上面；一页 50 行。搜索同时搜 SKU / 条码 和 货架名 / 条码（双向），
 * 没绑货架的 SKU 搜不出来。
 * 右上角「SKU 綁貨架」打开扫码绑定弹窗，绑完回到第 1 页（新的一行就在最上面）。
 * URL 状态：?q= &page=
 */
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { shelf } from '@/api'
import { showToast } from '@/composables/useToast'
import BindDialog from './BindDialog.vue'

const PAGE_SIZE = 50

const route = useRoute()
const router = useRouter()

const query = ref('')
const loading = ref(false)
const result = ref(null)
const dialogOpen = ref(false)
const fresh = ref(new Set())     // 这次在弹窗里刚绑的行，高亮

const cond = computed(() => ({
  q: (route.query.q || '').toString(),
  page: Math.max(1, parseInt(route.query.page, 10) || 1),
}))

const totalPages = computed(() => {
  const r = result.value
  return r ? Math.max(1, Math.ceil(r.total / r.page_size)) : 1
})

const rangeText = computed(() => {
  const r = result.value
  if (!r?.total) return ''
  const from = (r.page - 1) * r.page_size + 1
  return `第 ${from}–${from + r.rows.length - 1} 筆，共 ${r.total} 筆`
})

async function load() {
  loading.value = true
  try {
    const c = cond.value
    result.value = await shelf.getBindList({ q: c.q, page: c.page, pageSize: PAGE_SIZE })
    query.value = c.q
  } catch (err) {
    if (!err.handledByInterceptor) showToast('載入綁定清單失敗', 'error')
  } finally {
    loading.value = false
  }
}

function setCond(patch) {
  const next = { ...cond.value, page: 1, ...patch }
  const q = {}
  if (next.q) q.q = next.q
  if (next.page > 1) q.page = String(next.page)
  router.replace({ query: q })
}

function submitSearch() {
  setCond({ q: query.value.trim() })
}

function clearSearch() {
  query.value = ''
  setCond({ q: '' })
}

function goPage(p) {
  if (p < 1 || p > totalPages.value || p === cond.value.page) return
  setCond({ page: p })
}

// 弹窗里每绑 / 解绑一次：回到第 1 页刷新（新绑的在最上面）
function onBound(row) {
  if (row) fresh.value = new Set([...fresh.value, row.id])
  if (cond.value.page !== 1) setCond({ page: 1 })
  else load()
}

async function unbind(r) {
  if (!window.confirm(`解綁 ${r.sku} → ${r.location.name}？`)) return
  try {
    await shelf.unbindBin(r.id)
    showToast(`已解綁 ${r.sku} → ${r.location.name}`, 'success')
    load()
  } catch (err) {
    if (!err.handledByInterceptor) showToast('解綁失敗，請重試', 'error')
  }
}

function openProduct(sku) {
  router.push({ name: 'shelf-product', query: { q: sku } })
}

function openLocation(loc) {
  router.push({ name: 'shelf-location', query: { location_id: loc.id } })
}

watch(() => route.fullPath, () => {
  if (route.name === 'shelf-bindings') load()
}, { immediate: true })
</script>

<template>
  <div class="p-4 sm:p-6 lg:px-10 lg:py-8 max-w-[1400px]">
    <div class="flex items-center justify-between gap-3 mb-4 lg:mb-5">
      <div class="flex items-center gap-3">
        <h2 class="text-lg sm:text-xl lg:text-2xl font-bold text-gray-800">綁定清單</h2>
        <span class="bg-[#EAF4F1] text-[#2F6B5F] text-xs lg:text-sm font-bold rounded-lg px-3 py-1">HSD4</span>
      </div>
      <button type="button" class="g-btn g-btn-teal !px-5" @click="dialogOpen = true">🔗 SKU 綁貨架</button>
    </div>

    <form class="flex gap-2 sm:gap-3 mb-4" @submit.prevent="submitSearch">
      <input
        v-model="query"
        type="text"
        class="g-input flex-1 min-w-0 lg:!py-3"
        placeholder="搜尋 SKU、條碼、商品名稱，或貨架（例如 A01、A01-1-1），按 Enter 查詢"
        autocomplete="off"
      />
      <button type="submit" class="g-btn g-btn-teal !px-6 lg:!px-10" :disabled="loading">查詢</button>
      <button v-if="cond.q" type="button" class="g-btn bg-white border border-gray-200 text-gray-600 !px-5" @click="clearSearch">清除</button>
    </form>

    <div class="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden" :class="{ 'opacity-60': loading }">
      <div class="overflow-x-auto">
        <table class="w-full text-sm lg:text-[15px] border-collapse">
          <thead>
            <tr class="bg-[#EAF4F1] text-[#2F6B5F] text-xs lg:text-[13px]">
              <th class="text-left font-bold px-4 py-3">SKU / 商品</th>
              <th class="text-left font-bold px-4 py-3">貨架</th>
              <th class="text-left font-bold px-4 py-3 w-28 hidden sm:table-cell">綁定人</th>
              <th class="text-left font-bold px-4 py-3 w-40 hidden md:table-cell">綁定時間</th>
              <th class="px-4 py-3 w-24"></th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="r in result?.rows || []" :key="r.id"
              class="border-t border-gray-100 hover:bg-slate-50"
              :class="{ 'bg-emerald-50/60': fresh.has(r.id) }"
            >
              <td class="px-4 py-2.5">
                <button type="button" class="font-mono text-gray-800 hover:text-[#2F6B5F] hover:underline" @click="openProduct(r.sku)">{{ r.sku }}</button>
                <div class="text-xs lg:text-sm text-gray-500 mt-0.5">{{ r.name }}</div>
              </td>
              <td class="px-4 py-2.5">
                <button type="button" class="font-semibold text-gray-800 hover:text-[#2F6B5F] hover:underline" @click="openLocation(r.location)">{{ r.location.name }}</button>
                <span v-if="r.is_default" class="ml-1.5 text-xs font-bold rounded px-1.5 py-0.5 bg-[#2F6B5F] text-white">預設</span>
                <div class="text-xs text-gray-400 mt-0.5">{{ r.location.full_name }}</div>
              </td>
              <td class="px-4 py-2.5 text-gray-600 hidden sm:table-cell">{{ r.bound_by || '—' }}</td>
              <td class="px-4 py-2.5 font-mono text-xs lg:text-[13px] text-gray-500 hidden md:table-cell">{{ r.bound_at }}</td>
              <td class="px-4 py-2 text-right whitespace-nowrap">
                <button type="button" class="g-row-btn g-row-btn-amber" @click="unbind(r)">解綁</button>
              </td>
            </tr>
            <tr v-if="result && !result.rows.length">
              <td colspan="5" class="px-4 py-10 text-center text-gray-400">
                {{ cond.q ? '沒有符合條件的綁定（沒綁貨架的 SKU 搜不出來）。' : '還沒有綁定。按右上角「SKU 綁貨架」開始。' }}
              </td>
            </tr>
            <tr v-if="!result && loading">
              <td colspan="5" class="px-4 py-10 text-center text-gray-400">載入中…</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div v-if="result?.total" class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mt-4 text-sm">
      <div class="text-gray-500">
        {{ rangeText }} · 第 <span class="text-gray-700 font-medium">{{ result.page }}</span> / {{ totalPages }} 頁
      </div>
      <div class="flex items-center gap-2">
        <button type="button" class="px-3 py-1.5 rounded-lg border border-gray-200 bg-white disabled:opacity-40"
                :disabled="loading || result.page <= 1" @click="goPage(1)">第一頁</button>
        <button type="button" class="px-3 py-1.5 rounded-lg border border-gray-200 bg-white disabled:opacity-40"
                :disabled="loading || result.page <= 1" @click="goPage(result.page - 1)">‹ 上一頁</button>
        <button type="button" class="px-3 py-1.5 rounded-lg border border-gray-200 bg-white disabled:opacity-40"
                :disabled="loading || result.page >= totalPages" @click="goPage(result.page + 1)">下一頁 ›</button>
        <button type="button" class="px-3 py-1.5 rounded-lg border border-gray-200 bg-white disabled:opacity-40"
                :disabled="loading || result.page >= totalPages" @click="goPage(totalPages)">最後一頁</button>
      </div>
    </div>

    <p class="text-xs lg:text-sm text-gray-400 mt-3 leading-relaxed">
      一行 = 一個 SKU 綁一個貨架。綁定只記「這貨放在哪」，不動庫存。「預設」= 該 SKU 最早綁的那一格。
      解綁會留記錄（Odoo「庫存 → WMS → SKU 綁貨架」可查已解綁）。
    </p>

    <BindDialog :open="dialogOpen" @close="dialogOpen = false" @bound="onBound" />
  </div>
</template>
