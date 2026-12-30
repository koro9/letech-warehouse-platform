<script setup>
/**
 * 智能查詢中心
 *
 * 三个核心能力：
 *   1. 商品搜索：调 Odoo 后端 /api/warehouse/inventory/search，按 SKU、主附條碼或中英文名搜尋
 *   2. 庫存查詢：调 Odoo 后端 /api/warehouse/inventory/stock，直连 stock.quant 实时数据
 *      → 替代了之前的 DEAR API 直连方案，凭据/CORS 代理/设置弹窗都不再需要
 *   3. SKU 家族查詢：调 /api/warehouse/inventory/family，把散裝 + 所有組合裝一次攤開
 *      → 仓务问「这个 SKU 还有没有货」，真正要知道的是整个家族合起来等于多少散装。
 *        只看单个 SKU 会误判：组合装没货但散装有，其实砌得出。
 */
import { ref, nextTick } from 'vue'
import QueryChoices from './QueryChoices.vue'
import { inventory } from '@/api'
import { useGlobalLoading } from '@/composables/useGlobalLoading'
import { showToast } from '@/composables/useToast'

// ===== 商品搜索 =====
const searchQuery = ref('')
const searchResults = ref(null)   // null = 未搜过；[] = 没结果；[...] = 结果
const searchHasMore = ref(false)  // 后端结果是否被截断（命中 > SEARCH_LIMIT）
const searching = ref(false)

// 按 ✕ / 清除 后把光标放回输入框，员工可以直接扫下一个（仓库 2026-12-08 要求）
const searchInputEl = ref(null)
const invInputEl = ref(null)
const famInputEl = ref(null)
function focusEl(el) {
  nextTick(() => el.value?.focus())
}

// ===== 庫存查詢 =====
const invQuery = ref('')
const invLoading = ref(false)
const invError = ref(null)        // { msg, suggestions }
const invResult = ref(null)       // { product, summary, by_warehouse, sd4_shelves }

// ===== SKU 家族查詢 =====
const famQuery = ref('')
const famWarehouse = ref('')      // 空 = 跟使用者所在仓（后端决定）
const famLoading = ref(false)
const famError = ref(null)        // { msg, suggestions }
const famResult = ref(null)

// ============================================================
// 商品搜索
// ============================================================
function clearSearch() {
  searchQuery.value = ''
  searchResults.value = null
  searchHasMore.value = false
  focusEl(searchInputEl)
}

async function doSearch() {
  const q = searchQuery.value.trim()
  if (!q) return
  searching.value = true
  try {
    const res = await inventory.searchProducts(q)
    if (Array.isArray(res)) {
      searchResults.value = res
      searchHasMore.value = false
    } else {
      searchResults.value = res.products || []
      searchHasMore.value = !!res.has_more
    }
  } catch (err) {
    if (!err.handledByInterceptor) {
      showToast(err.response?.data?.error || '搜尋失敗', 'error')
    }
    searchResults.value = []
    searchHasMore.value = false
  } finally {
    searching.value = false
  }
}

// ===== 商品「詳情」图片展开 =====
// 取代旧的「商城」外链：点「詳情」在该行下方展开主图+其他图，再点收起。
const openKey = ref(null)             // 当前展开的商品 key；同时只展开一个
function keyOf(item) {
  return (item.sku || '') + '|' + (item.barcode || '')
}
function imagesOf(item) {
  return Array.isArray(item.images) ? item.images : []
}
function isOpen(item) {
  return openKey.value === keyOf(item)
}
function toggleDetail(item) {
  openKey.value = isOpen(item) ? null : keyOf(item)
}

function fillInvAndSearch(sku) {
  invQuery.value = sku
  doInventory()
}

// ============================================================
// 庫存查詢 — 直连 Odoo
// ============================================================
function queryError(err, q) {
  const { error, suggestions = [] } = err.response?.data || {}
  const ambiguous = error === 'ambiguous_product'
  let msg = error || err.message || '查詢失敗'
  if (ambiguous) msg = `「${q}」對應多個商品，請選擇 SKU`
  else if (error === 'product_not_found') msg = `找不到「${q}」對應的商品`
  else if (error === 'missing_sku' || error === 'missing_query') msg = '請輸入 SKU 或完整條碼'
  else if (error === 'warehouse_not_found') msg = '找不到指定的倉庫'
  return { msg, ambiguous, suggestions }
}

function clearInv() {
  invQuery.value = ''
  invResult.value = null
  invError.value = null
  focusEl(invInputEl)
}

async function doInventory() {
  const q = invQuery.value.trim()
  if (!q) return
  invLoading.value = true
  invError.value = null
  invResult.value = null
  try {
    await useGlobalLoading().run(async () => {
      invResult.value = await inventory.getStock(q)
    }, '查詢庫存中...')
  } catch (err) {
    if (err.handledByInterceptor) {
      // 拦截器已经弹 toast（403 / 409），UI 不再叠红框提示
    } else {
      invError.value = queryError(err, q)
    }
  } finally {
    invLoading.value = false
  }
}

// ============================================================
// SKU 家族查詢
// ============================================================
function clearFam() {
  famQuery.value = ''
  famResult.value = null
  famError.value = null
  focusEl(famInputEl)
}

async function doFamily() {
  const q = famQuery.value.trim()
  if (!q) return
  famLoading.value = true
  famError.value = null
  famResult.value = null
  try {
    await useGlobalLoading().run(async () => {
      famResult.value = await inventory.getFamily(q, famWarehouse.value.trim())
    }, '查詢家族庫存中...')
  } catch (err) {
    if (!err.handledByInterceptor) {
      famError.value = queryError(err, q)
    }
  } finally {
    famLoading.value = false
  }
}

// 日期只顯示到分鐘 —— 倉務睇「邊張單幾時落、幾時要出」,秒數冇用。
function fmtDateTime(iso) {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

// 家族角色 → 配色。散裝係基準所以用藍，冇 BOM 要跳出嚟所以用黃。
function roleClass(row) {
  if (row.no_bom) return 'bg-amber-100 text-amber-800'
  if (row.role.includes('查詢 SKU')) return 'bg-indigo-100 text-indigo-700'
  if (row.role.includes('散裝')) return 'bg-sky-100 text-sky-700'
  return 'bg-slate-100 text-slate-600'
}

// 数字格式化：库存通常是整数，但 Odoo Float 可能带 .0；超过 1k 加千分位
function fmtQty(n) {
  if (n == null) return '-'
  const v = Number(n)
  if (!Number.isFinite(v)) return '-'
  // 整数直接显示，否则保留 2 位小数（如 0.5 / 1.25 这种少见但可能）
  return Number.isInteger(v) ? v.toLocaleString() : v.toFixed(2)
}
</script>

<template>
  <div class="max-w-5xl mx-auto px-4 sm:px-5 py-6 sm:py-10">
    <!-- 顶部 -->
    <div class="text-center mb-6 sm:mb-8">
      <h2 class="text-xl sm:text-2xl lg:text-3xl font-extrabold text-slate-900">🔍 智能查詢中心</h2>
      <p class="text-slate-500 text-sm sm:text-base mt-2">直連 Odoo 庫存</p>
    </div>

    <div class="flex flex-col gap-6 sm:gap-9">
      <!-- 商品搜索 -->
      <div class="g-card p-4 sm:p-6">
        <div class="flex items-center gap-3 mb-4 sm:mb-5">
          <div class="bg-blue-50 p-2 sm:p-2.5 rounded-xl flex items-center justify-center text-lg sm:text-xl">📚</div>
          <h3 class="text-slate-800 text-base sm:text-xl font-bold">商品搜尋</h3>
        </div>

        <form class="flex gap-3 flex-wrap mb-5" @submit.prevent="doSearch">
          <div class="relative flex-1 min-w-[220px]">
            <input
              ref="searchInputEl"
              v-model="searchQuery"
              type="text"
              placeholder="輸入 SKU、主條碼、附屬條碼或中英文名稱"
              class="w-full py-3.5 px-4 text-base rounded-2xl border-2 border-slate-300 outline-none transition-colors focus:border-blue-500 box-border"
            />
            <button
              v-if="searchQuery"
              type="button"
              class="absolute right-3 top-1/2 -translate-y-1/2 bg-transparent border-0 text-slate-400 text-lg p-1 cursor-pointer hover:text-slate-600"
              @click="clearSearch"
            >✕</button>
          </div>
          <button
            type="submit"
            class="bg-blue-500 text-white py-3.5 px-6 text-base rounded-2xl border-0 font-bold cursor-pointer whitespace-nowrap shrink-0 transition-colors hover:bg-blue-600 disabled:bg-slate-400"
            :disabled="searching"
          >{{ searching ? '⏳ 搜尋中...' : '🔍 搜尋商品' }}</button>
        </form>

        <div v-if="searchResults !== null">
          <div
            v-if="searchResults.length === 0"
            class="font-bold p-3 rounded-xl bg-amber-50 text-amber-600 border border-amber-200"
          >⚠️ 找不到相符的商品資料</div>

          <!-- 命中超过上限的截断提示 -->
          <div
            v-if="searchHasMore"
            class="font-medium p-3 rounded-xl bg-blue-50 text-blue-700 border border-blue-200 mb-3 text-sm"
          >
            ℹ️ 結果超過 {{ searchResults.length }} 條，僅顯示前 {{ searchResults.length }} 條。請輸入更精確的關鍵字（完整 SKU / Barcode 或更具體的名稱）。
          </div>

          <div
            v-if="searchResults.length"
            class="max-h-[350px] overflow-y-auto pr-1 flex flex-col gap-3"
          >
            <div
              v-for="item in searchResults"
              :key="item.sku + item.barcode"
              class="flex flex-wrap items-center justify-between bg-slate-50 border border-slate-200 rounded-2xl p-4 gap-4"
            >
              <div class="flex-1 min-w-[200px]">
                <div class="text-base font-extrabold text-slate-900 mb-2 leading-snug">{{ item.name }}</div>
                <div class="flex gap-3 flex-wrap text-[13px]">
                  <div class="bg-white py-1 px-2.5 rounded-md border border-slate-200">
                    <span class="text-slate-500">SKU:</span>
                    <span class="font-mono font-bold text-blue-500 ml-1">{{ item.sku }}</span>
                  </div>
                  <div class="bg-white py-1 px-2.5 rounded-md border border-slate-200">
                    <span class="text-slate-500">主條碼</span>
                    <span class="font-mono font-bold text-emerald-500 ml-1">{{ item.barcode }}</span>
                  </div>
                </div>
              </div>
              <div class="flex gap-2.5 shrink-0 w-full sm:w-auto justify-end">
                <button
                  type="button"
                  class="bg-white text-slate-600 border border-slate-300 py-2.5 px-4 rounded-xl text-sm font-bold cursor-pointer flex items-center justify-center gap-1.5 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed"
                  :disabled="!imagesOf(item).length"
                  @click="toggleDetail(item)"
                >{{ isOpen(item) ? '🔼 收起' : (imagesOf(item).length ? '📷 詳情' : '📷 無圖片') }}</button>
                <button
                  class="bg-emerald-500 text-white border-0 py-2.5 px-4 rounded-xl text-sm font-bold cursor-pointer flex items-center gap-1.5 shadow hover:bg-emerald-600"
                  @click="fillInvAndSearch(item.sku)"
                >📦 查庫存</button>
              </div>

              <!-- 「詳情」展开：商品图片（主图 + 其他图），点图可在新分页看大图 -->
              <div
                v-if="isOpen(item)"
                class="w-full mt-1 pt-3 border-t border-slate-200"
              >
                <div class="flex flex-wrap gap-2.5">
                  <a
                    v-for="(url, i) in imagesOf(item)"
                    :key="i"
                    :href="url"
                    target="_blank"
                    class="block"
                  >
                    <img
                      :src="url"
                      alt="商品圖片"
                      loading="lazy"
                      class="w-24 h-24 sm:w-28 sm:h-28 object-cover rounded-xl border border-slate-200 bg-white"
                      onerror="this.style.opacity=0.25;this.alt='圖片載入失敗'"
                    />
                  </a>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Odoo 即時庫存查詢 -->
      <div class="g-card p-4 sm:p-6">
        <div class="flex items-center gap-3 mb-4 sm:mb-5">
          <div class="bg-emerald-50 p-2 sm:p-2.5 rounded-xl flex items-center justify-center text-lg sm:text-xl">📦</div>
          <h3 class="text-emerald-900 text-base sm:text-xl font-bold">Odoo 即時庫存查詢</h3>
        </div>

        <form class="flex gap-3 flex-wrap mb-5" @submit.prevent="doInventory">
          <div class="relative flex-1 min-w-[220px]">
            <input
              ref="invInputEl"
              v-model="invQuery"
              type="text"
              placeholder="輸入 SKU 或掃描完整主條碼、附屬條碼"
              class="w-full py-3.5 px-4 text-base rounded-2xl border-2 border-slate-300 outline-none transition-colors focus:border-emerald-500 box-border"
            />
            <button
              v-if="invQuery"
              type="button"
              class="absolute right-3 top-1/2 -translate-y-1/2 bg-transparent border-0 text-slate-400 text-lg p-1 cursor-pointer hover:text-slate-600"
              @click="clearInv"
            >✕</button>
          </div>
          <button
            type="submit"
            class="bg-emerald-500 text-white py-3.5 px-6 text-base rounded-2xl border-0 font-bold cursor-pointer whitespace-nowrap shrink-0 transition-colors hover:bg-emerald-600 disabled:bg-slate-400"
            :disabled="invLoading"
          >{{ invLoading ? '⏳ 查詢中...' : '📦 查詢庫存' }}</button>
        </form>

        <!-- 占位 / 错误 / 结果 三选一 -->
        <div
          v-if="!invResult && !invError"
          class="text-center text-slate-400 p-5 bg-slate-50 rounded-2xl border border-dashed border-slate-300"
        >查看單一 SKU 的總庫存、已分配、可用量及各倉庫分佈。也可從上方點擊「查庫存」。</div>

        <QueryChoices v-if="invError" :error="invError" @select="fillInvAndSearch" />

        <div v-if="invResult" class="mt-5">
          <!-- 商品信息 -->
          <div class="bg-slate-50 p-4 rounded-2xl border border-slate-200 mb-5 flex flex-wrap gap-4 items-center">
            <div class="flex-1 min-w-[200px]">
              <div class="text-lg font-black text-slate-900 mb-1.5 leading-snug">{{ invResult.product.name }}</div>
              <div v-if="invResult.product.name_en" class="text-sm text-slate-500">{{ invResult.product.name_en }}</div>
            </div>
            <div class="flex gap-2.5 flex-wrap">
              <div class="bg-white py-2 px-3 rounded-xl border border-slate-200">
                <div class="text-[11px] text-slate-500 font-bold">SKU</div>
                <div class="text-sm font-bold text-blue-500 font-mono">{{ invResult.product.sku }}</div>
              </div>
              <div class="bg-white py-2 px-3 rounded-xl border border-slate-200">
                <div class="text-[11px] text-slate-500 font-bold">主條碼</div>
                <div class="text-sm font-bold text-emerald-500 font-mono">{{ invResult.product.barcode || '—' }}</div>
              </div>
            </div>
          </div>

          <!-- 总览 — 跟 Inventory > Inventory Health > All Products 列定义对齐 -->
          <!-- 手机字号缩小、padding 减半，保持 3 列 -->
          <div class="rounded-2xl border border-slate-200 overflow-hidden mb-5 shadow-sm">
            <div class="grid grid-cols-3">
              <div class="p-3 sm:p-5 text-center border-r border-slate-200">
                <div class="text-[10px] sm:text-[11px] text-slate-500 font-bold mb-1 leading-tight">On Hand<br class="sm:hidden"/><span class="sm:ml-1">總庫存</span></div>
                <div class="text-lg sm:text-2xl font-black text-slate-700">{{ fmtQty(invResult.summary.on_hand) }}</div>
              </div>
              <div class="p-3 sm:p-5 text-center border-r border-slate-200">
                <div class="text-[10px] sm:text-[11px] text-slate-500 font-bold mb-1 leading-tight">Allocated<br class="sm:hidden"/><span class="sm:ml-1">已分配</span></div>
                <div class="text-lg sm:text-2xl font-black text-amber-600">{{ fmtQty(invResult.summary.allocated) }}</div>
              </div>
              <div class="p-3 sm:p-5 text-center">
                <div class="text-[10px] sm:text-[11px] text-slate-500 font-bold mb-1 leading-tight">Available<br class="sm:hidden"/><span class="sm:ml-1">可用</span></div>
                <div
                  class="text-lg sm:text-2xl font-black"
                  :class="invResult.summary.available > 0 ? 'text-emerald-600' : 'text-red-600'"
                >{{ fmtQty(invResult.summary.available) }}</div>
              </div>
            </div>
          </div>

          <!-- 各仓库分布 -->
          <div v-if="invResult.by_warehouse?.length" class="rounded-2xl border border-slate-200 overflow-hidden shadow-sm">
            <div class="px-4 py-3 bg-slate-50 border-b border-slate-200 font-bold text-sm text-slate-700">
              📍 各倉庫分佈
            </div>
            <div class="overflow-x-auto">
              <table class="w-full border-collapse text-sm">
                <thead>
                  <tr class="bg-white text-slate-600 border-b border-slate-200 text-[12px]">
                    <th class="p-3 text-left font-semibold">倉庫</th>
                    <th class="p-3 text-right font-semibold">On Hand</th>
                    <th class="p-3 text-right font-semibold">Reserved</th>
                    <th class="p-3 text-right font-semibold">Available</th>
                  </tr>
                </thead>
                <tbody>
                  <tr
                    v-for="(wh, idx) in invResult.by_warehouse"
                    :key="(wh.warehouse_code || '') + wh.warehouse_name"
                    :class="idx % 2 === 0 ? 'bg-white' : 'bg-slate-50'"
                  >
                    <td class="p-3 font-semibold text-slate-800">
                      {{ wh.warehouse_name }}
                      <span v-if="wh.warehouse_code" class="text-xs text-slate-400 ml-1 font-mono">({{ wh.warehouse_code }})</span>
                    </td>
                    <td class="p-3 text-right font-semibold text-slate-700">{{ fmtQty(wh.on_hand) }}</td>
                    <td class="p-3 text-right font-semibold text-amber-600">{{ fmtQty(wh.reserved) }}</td>
                    <td
                      class="p-3 text-right font-bold"
                      :class="wh.available > 0 ? 'text-emerald-600' : 'text-red-600'"
                    >{{ fmtQty(wh.available) }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          <!-- 没库存的提示 -->
          <div
            v-else
            class="text-center text-slate-400 p-5 bg-slate-50 rounded-2xl border border-dashed border-slate-300 text-sm"
          >此商品在所有倉庫均無庫存記錄</div>

          <div
            v-if="Array.isArray(invResult.sd4_shelves)"
            class="mt-4 flex flex-wrap items-center gap-3 rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm"
          >
            <span class="font-bold text-slate-700">📍 SD4 貨架位置</span>
            <span v-if="!invResult.sd4_shelves.length" class="font-semibold text-amber-700">未分貨架</span>
            <span
              v-for="(shelf, index) in invResult.sd4_shelves"
              :key="shelf.id"
              class="inline-flex max-w-full items-center gap-2 rounded-lg border border-emerald-200 bg-white px-3 py-1.5 text-emerald-900"
            >
              <span class="font-mono font-bold break-all">{{ shelf.path }}</span>
              <span
                v-if="index === 0 && invResult.sd4_shelves.length > 1"
                class="shrink-0 rounded bg-emerald-700 px-1.5 py-0.5 text-xs font-semibold text-white"
              >預設</span>
            </span>
          </div>
        </div>
      </div>

      <!-- SKU 家族查詢 -->
      <div class="g-card p-4 sm:p-6">
        <div class="flex items-center gap-3 mb-2">
          <div class="bg-violet-50 p-2 sm:p-2.5 rounded-xl flex items-center justify-center text-lg sm:text-xl">🧩</div>
          <h3 class="text-violet-900 text-base sm:text-xl font-bold">SKU 家族查詢</h3>
        </div>
        <p class="text-xs sm:text-sm text-slate-500 mb-4 sm:mb-5 leading-relaxed">
          散裝 + 所有組合裝一次攤開,折合散裝睇真實可發能力。組合裝冇貨唔代表發唔到 —— 散裝夠就砌得出。
        </p>

        <form class="flex gap-3 flex-wrap mb-5" @submit.prevent="doFamily">
          <div class="relative flex-1 min-w-[220px]">
            <input
              ref="famInputEl"
              v-model="famQuery"
              type="text"
              placeholder="輸入 SKU 或掃描完整主條碼、附屬條碼"
              class="g-input w-full"
              :disabled="famLoading"
            />
          </div>
          <input
            v-model="famWarehouse"
            type="text"
            placeholder="倉 (預設跟你所在倉)"
            class="g-input w-[170px]"
            :disabled="famLoading"
          />
          <button type="submit" class="g-btn g-btn-purple" :disabled="famLoading || !famQuery.trim()">
            🧩 查家族
          </button>
          <button v-if="famResult || famError" type="button" class="g-btn g-btn-ghost" @click="clearFam">清除</button>
        </form>

        <QueryChoices v-if="famError" :error="famError" @select="famQuery = $event; doFamily()" />

        <div v-else-if="famResult" class="space-y-5">
          <!-- 警告:冇 BOM / 估計欠貨 -->
          <div
            v-for="(w, i) in famResult.warnings"
            :key="i"
            class="rounded-2xl border border-amber-300 bg-amber-50 p-3 sm:p-4 text-sm text-amber-900 leading-relaxed"
          >{{ w }}</div>

          <!-- 折合散裝匯總 -->
          <div v-if="famResult.summary.convertible" class="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div class="bg-slate-50 rounded-2xl p-3 sm:p-4 text-center">
              <p class="text-xs text-slate-500 mb-1">在庫(折合散裝)</p>
              <p class="text-lg sm:text-2xl font-extrabold text-slate-700">{{ fmtQty(famResult.summary.on_hand_base) }}</p>
            </div>
            <div class="bg-emerald-50 rounded-2xl p-3 sm:p-4 text-center">
              <p class="text-xs text-emerald-600 mb-1">可用(折合散裝)</p>
              <p class="text-lg sm:text-2xl font-extrabold text-emerald-700">{{ fmtQty(famResult.summary.free_base) }}</p>
            </div>
            <div class="bg-amber-50 rounded-2xl p-3 sm:p-4 text-center">
              <p class="text-xs text-amber-600 mb-1">未預留需求</p>
              <p class="text-lg sm:text-2xl font-extrabold text-amber-700">{{ fmtQty(famResult.summary.need_base) }}</p>
            </div>
            <div class="rounded-2xl p-3 sm:p-4 text-center" :class="famResult.summary.short_base > 0 ? 'bg-red-50' : 'bg-slate-50'">
              <p class="text-xs mb-1" :class="famResult.summary.short_base > 0 ? 'text-red-600' : 'text-slate-500'">估計欠</p>
              <p class="text-lg sm:text-2xl font-extrabold" :class="famResult.summary.short_base > 0 ? 'text-red-700' : 'text-slate-400'">
                {{ fmtQty(famResult.summary.short_base) }}
              </p>
            </div>
          </div>
          <div v-else class="text-xs text-slate-500 bg-slate-50 rounded-xl p-3">
            呢個 SKU 有多過一種子件(禮盒 / 混合裝),折合散裝冇意義,所以淨係列出各自庫存。
          </div>

          <!-- 家族庫存表 -->
          <div class="overflow-x-auto">
            <table class="w-full text-sm">
              <thead>
                <tr class="bg-slate-50 text-slate-500 text-xs">
                  <th class="p-3 text-left">SKU</th>
                  <th class="p-3 text-left">類別</th>
                  <th class="p-3 text-right">1 件 = 散裝</th>
                  <th class="p-3 text-right">在庫</th>
                  <th class="p-3 text-right">已預留</th>
                  <th class="p-3 text-right">可用</th>
                  <th class="p-3 text-right">未出貨</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100">
                <tr v-for="row in famResult.family" :key="row.sku" :class="row.no_bom ? 'bg-amber-50/60' : ''">
                  <td class="p-3">
                    <span class="font-mono font-semibold text-slate-800">{{ row.sku }}</span>
                    <span
                      v-if="row.is_kit"
                      class="ml-1.5 px-1.5 py-0.5 rounded bg-purple-100 text-purple-700 text-[10px] font-bold align-middle"
                      title="套件 kit:出貨即扣子件,唔會真係入成品庫存"
                    >KIT</span>
                    <p class="text-xs text-slate-400 mt-0.5 max-w-[22rem] truncate">{{ row.name }}</p>
                  </td>
                  <td class="p-3">
                    <span class="px-2 py-0.5 rounded-lg text-xs font-semibold" :class="roleClass(row)">{{ row.role }}</span>
                  </td>
                  <td class="p-3 text-right text-slate-500">{{ row.ratio ? fmtQty(row.ratio) : '—' }}</td>
                  <td class="p-3 text-right font-semibold text-slate-700">{{ fmtQty(row.on_hand) }}</td>
                  <td class="p-3 text-right font-semibold text-amber-600">{{ fmtQty(row.reserved) }}</td>
                  <td class="p-3 text-right font-bold" :class="row.available > 0 ? 'text-emerald-600' : 'text-slate-400'">
                    {{ fmtQty(row.available) }}
                  </td>
                  <td class="p-3 text-right text-slate-600">{{ fmtQty(row.pending) }}</td>
                </tr>
              </tbody>
            </table>
          </div>

          <!-- 未出貨銷售單 -->
          <div v-if="famResult.pending_orders.length">
            <h4 class="text-sm font-bold text-slate-700 mb-2">
              {{ famResult.warehouse.code }} 未出貨銷售單 ({{ famResult.summary.order_count }})
            </h4>
            <div class="overflow-x-auto">
              <table class="w-full text-sm">
                <thead>
                  <tr class="bg-slate-50 text-slate-500 text-xs">
                    <th class="p-3 text-left">訂單</th>
                    <th class="p-3 text-left">店舖 / 客戶</th>
                    <th class="p-3 text-left">落單時間</th>
                    <th class="p-3 text-left">SKU</th>
                    <th class="p-3 text-right">落單</th>
                    <th class="p-3 text-right">已交</th>
                    <th class="p-3 text-right">未交</th>
                    <th class="p-3 text-right">已預留</th>
                    <th class="p-3 text-left">交貨單</th>
                    <th class="p-3 text-left">預計出貨</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-slate-100">
                  <tr v-for="(o, i) in famResult.pending_orders" :key="o.order_name + '-' + o.sku + '-' + i">
                    <td class="p-3 font-mono text-xs text-slate-700">{{ o.order_name }}</td>
                    <td class="p-3 text-slate-600">{{ o.shop }}</td>
                    <td class="p-3 text-xs text-slate-500 whitespace-nowrap">{{ fmtDateTime(o.date_order) }}</td>
                    <td class="p-3 font-mono text-xs text-slate-600">{{ o.sku }}</td>
                    <td class="p-3 text-right text-slate-600">{{ fmtQty(o.qty) }}</td>
                    <td class="p-3 text-right text-slate-500">{{ fmtQty(o.delivered) }}</td>
                    <td class="p-3 text-right font-semibold text-slate-700">{{ fmtQty(o.pending) }}</td>
                    <td class="p-3 text-right" :class="o.reserved >= o.pending ? 'text-emerald-600 font-semibold' : 'text-red-600 font-semibold'">
                      {{ fmtQty(o.reserved) }}
                    </td>
                    <td class="p-3 text-xs">
                      <span v-if="o.no_picking" class="text-red-600 font-semibold">冇未完成交貨單</span>
                      <template v-else>
                        <span class="text-slate-700">{{ o.picking_names }}</span>
                        <span class="text-slate-400 ml-1">· {{ o.picking_state }}</span>
                      </template>
                    </td>
                    <td class="p-3 text-xs text-slate-500 whitespace-nowrap">{{ fmtDateTime(o.scheduled_date) }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
          <div v-else class="text-center text-slate-400 p-4 bg-slate-50 rounded-2xl border border-dashed border-slate-300 text-sm">
            {{ famResult.warehouse.code }} 冇未出貨銷售單
          </div>
        </div>

        <div v-else class="text-center text-slate-400 p-5 bg-slate-50 rounded-2xl border border-dashed border-slate-300 text-sm">
          輸入 SKU 或條碼,查成個家族嘅庫存同未出貨單。
        </div>
      </div>
    </div>
  </div>
</template>
