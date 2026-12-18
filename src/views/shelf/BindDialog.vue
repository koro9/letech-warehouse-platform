<script setup>
/**
 * SKU 綁貨架（綁定清單頁的弹窗）—— 只记「这货放在哪」，不动库存
 *
 * 第一下扫什么就以它为主：
 *   先扫 SKU   → 接着连扫几个货架，这个 SKU 就绑上这几格
 *   先扫货架   → 接着连扫几个 SKU，都绑到这一格
 *   中途扫到同一类的码 → 切换成以新扫的为主
 * 预设货架 = 该 SKU 最早绑的那一格（列表第一行）。
 * 只管 SD4：货架必须在 HSD4/库存 下面（后端判断）。
 */
import { computed, defineAsyncComponent, nextTick, ref, watch } from 'vue'
import { shelf } from '@/api'
import { showToast } from '@/composables/useToast'
import { fmtQty } from './shelfRows'

const BarcodeScanner = defineAsyncComponent(() => import('@/components/BarcodeScanner.vue'))

const props = defineProps({ open: { type: Boolean, default: false } })
const emit = defineEmits(['close', 'bound'])

const anchor = ref(null)        // scanForBind 的返回：{ type: 'product' | 'location', ... }
const scanText = ref('')
const scanInput = ref(null)
const scannerOpen = ref(false)
const busy = ref(false)
const error = ref('')
const suggestions = ref([])
const last = ref(null)          // 刚绑的那一笔 { id, sku, bin }

const hint = computed(() => {
  if (!anchor.value) return '掃 SKU 或貨架條碼開始'
  return anchor.value.type === 'product' ? '掃貨架 → 綁到這個 SKU' : '掃 SKU → 綁到這個貨架'
})

watch(() => props.open, (v) => {
  if (!v) return
  anchor.value = null
  last.value = null
  error.value = ''
  suggestions.value = []
  focusScan()
})

function focusScan() {
  nextTick(() => scanInput.value?.focus())
}

function onSubmit() {
  const code = scanText.value.trim()
  scanText.value = ''
  if (code) handleCode(code)
}

function onCameraHit(code) {
  scannerOpen.value = false
  if (code) handleCode(code)
  focusScan()
}

async function scan(code) {
  try {
    return await shelf.scanForBind(code)
  } catch (err) {
    if (err.handledByInterceptor) return null
    const data = err.response?.data || {}
    suggestions.value = data.suggestions || []
    error.value = suggestions.value.length
      ? `找不到「${code}」，是不是以下商品？`
      : `找不到「${code}」：不是 SD4 的貨架，也不是商品`
    return null
  }
}

async function handleCode(code) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  suggestions.value = []
  try {
    const res = await scan(code)
    if (!res) return
    const a = anchor.value
    // 还没有主角，或者扫到同一类的码 → 换主角
    if (!a || a.type === res.type) {
      anchor.value = res
      last.value = null
      return
    }
    const sku = a.type === 'product' ? a.product.sku : res.product.sku
    const loc = a.type === 'location' ? a.location : res.location
    await bind(sku, loc)
  } finally {
    busy.value = false
    focusScan()
  }
}

async function bind(sku, loc) {
  try {
    const r = await shelf.bindBin({ sku, locationId: loc.id, source: 'wms' })
    if (r.created) {
      last.value = { id: r.row.id, sku, bin: loc.name }
      showToast(`綁定成功：${sku} → ${loc.name}`, 'success')
      try { navigator.vibrate && navigator.vibrate(60) } catch { /* noop */ }
      emit('bound', r.row)
    } else {
      last.value = null
      showToast(`${sku} 早已綁定 ${loc.name}`, 'info')
    }
    await refreshAnchor()
  } catch (err) {
    if (err.handledByInterceptor) return
    const data = err.response?.data || {}
    error.value = data.error === 'invalid_location'
      ? `「${loc.name}」不能綁：只能綁 SD4 庫存下面的貨架（不能綁本層）`
      : '綁定失敗，請重試'
  }
}

async function refreshAnchor() {
  const a = anchor.value
  if (!a) return
  const res = await scan(a.type === 'product' ? a.product.sku : (a.location.barcode || a.location.name))
  if (res && res.type === a.type) anchor.value = res
}

async function unbind(id, label) {
  if (!window.confirm(`解綁 ${label}？`)) return
  try {
    await shelf.unbindBin(id)
    showToast(`已解綁 ${label}`, 'success')
    if (last.value?.id === id) last.value = null
    emit('bound', null)
    await refreshAnchor()
  } catch (err) {
    if (!err.handledByInterceptor) showToast('解綁失敗，請重試', 'error')
  } finally {
    focusScan()
  }
}

function reset() {
  anchor.value = null
  last.value = null
  error.value = ''
  suggestions.value = []
  focusScan()
}
</script>

<template>
  <div v-if="open" class="fixed inset-0 z-[200] bg-black/40 flex items-start sm:items-center justify-center p-3 sm:p-4" @click.self="emit('close')">
    <div class="bg-white rounded-2xl shadow-2xl w-full max-w-lg overflow-hidden max-h-[92vh] flex flex-col" role="dialog" aria-label="SKU 綁貨架">
      <div class="px-5 py-4 border-b border-gray-100 flex items-center justify-between">
        <div>
          <div class="text-lg font-bold text-gray-800">SKU 綁貨架</div>
          <div class="text-sm text-gray-500">只記這貨放在哪個貨架，不動庫存</div>
        </div>
        <button type="button" class="g-icon-btn" aria-label="關閉" @click="emit('close')">✕</button>
      </div>

      <div class="px-5 py-4 space-y-3 overflow-y-auto">
        <form class="flex gap-2" @submit.prevent="onSubmit">
          <input
            ref="scanInput"
            v-model="scanText"
            type="text"
            class="g-input flex-1 min-w-0 w-0 !text-base !py-3"
            :placeholder="hint"
            autocomplete="off"
            autocapitalize="characters"
            enterkeyhint="search"
          />
          <button type="button" class="g-btn g-btn-teal !px-4 !py-3 text-lg" aria-label="相機掃碼" @click="scannerOpen = true">📷</button>
          <button type="submit" class="g-btn bg-white border border-gray-200 text-gray-700 !px-4 !py-3" :disabled="busy">{{ busy ? '…' : '確定' }}</button>
        </form>

        <p v-if="error" class="text-sm text-red-600 px-1">{{ error }}</p>
        <div v-if="suggestions.length" class="border border-gray-100 rounded-lg divide-y divide-gray-100 overflow-hidden">
          <button
            v-for="s in suggestions" :key="s.sku" type="button"
            class="w-full text-left px-3 py-2 hover:bg-[#EEF4F2]"
            @click="handleCode(s.sku)"
          >
            <span class="font-mono text-sm text-gray-800">{{ s.sku }}</span>
            <span class="text-xs text-gray-500 ml-2">{{ s.name }}</span>
          </button>
        </div>

        <div v-if="last" class="rounded-lg bg-emerald-50 text-emerald-800 px-3 py-2 text-sm flex items-center justify-between gap-2">
          <span>✔ 已綁定 <b class="font-mono">{{ last.sku }}</b> → <b>{{ last.bin }}</b></span>
          <button type="button" class="underline text-emerald-700" @click="unbind(last.id, `${last.sku} → ${last.bin}`)">撤回</button>
        </div>

        <!-- 主角：SKU -->
        <div v-if="anchor?.type === 'product'" class="border border-gray-200 rounded-xl overflow-hidden">
          <div class="px-4 py-3 bg-[#EAF4F1]">
            <div class="font-mono text-base font-bold text-[#2F6B5F]">{{ anchor.product.sku }}</div>
            <div class="text-sm text-gray-700 leading-snug">{{ anchor.product.name }}</div>
            <div class="text-xs text-gray-500 mt-1">未上架 {{ fmtQty(anchor.product.unshelved) }} 件 · 已綁 {{ anchor.bindings.length }} 個貨架</div>
          </div>
          <div v-if="!anchor.bindings.length" class="px-4 py-3 text-sm text-gray-400">還沒綁貨架，掃貨架條碼綁上</div>
          <div v-for="b in anchor.bindings" :key="b.id" class="px-4 py-2.5 border-t border-gray-100 flex items-center gap-3">
            <div class="min-w-0 flex-1">
              <div class="text-gray-800 font-semibold">
                {{ b.location.name }}
                <span v-if="b.is_default" class="ml-1 text-xs font-bold rounded px-1.5 py-0.5 bg-[#2F6B5F] text-white">預設</span>
              </div>
              <div class="text-xs text-gray-400 truncate">{{ b.location.full_name }} · {{ b.bound_by }} {{ b.bound_at }}</div>
            </div>
            <span class="text-sm text-gray-500 whitespace-nowrap">有貨 {{ fmtQty(b.on_hand) }}</span>
            <button type="button" class="g-icon-btn" :aria-label="`解綁 ${b.location.name}`" @click="unbind(b.id, `${anchor.product.sku} → ${b.location.name}`)">✕</button>
          </div>
        </div>

        <!-- 主角：货架 -->
        <div v-if="anchor?.type === 'location'" class="border border-gray-200 rounded-xl overflow-hidden">
          <div class="px-4 py-3 bg-[#EAF4F1]">
            <div class="text-base font-bold text-[#2F6B5F]">🗄️ {{ anchor.location.name }}</div>
            <div class="text-xs text-gray-500">{{ anchor.location.full_name }} · 已綁 {{ anchor.bindings.length }} 個 SKU</div>
          </div>
          <div v-if="!anchor.bindings.length" class="px-4 py-3 text-sm text-gray-400">還沒綁 SKU，掃商品條碼綁上</div>
          <div v-for="b in anchor.bindings" :key="b.id" class="px-4 py-2.5 border-t border-gray-100 flex items-center gap-3">
            <div class="min-w-0 flex-1">
              <div class="font-mono text-sm text-gray-800">
                {{ b.sku }}
                <span v-if="b.is_default" class="ml-1 text-xs font-sans font-bold rounded px-1.5 py-0.5 bg-[#2F6B5F] text-white">預設</span>
                <span v-else class="ml-1 text-xs font-sans rounded px-1.5 py-0.5 bg-gray-100 text-gray-500">非預設</span>
              </div>
              <div class="text-xs text-gray-400 truncate">{{ b.name }}</div>
            </div>
            <button type="button" class="g-icon-btn" :aria-label="`解綁 ${b.sku}`" @click="unbind(b.id, `${b.sku} → ${anchor.location.name}`)">✕</button>
          </div>
        </div>

        <div v-if="anchor" class="flex justify-end">
          <button type="button" class="g-btn bg-white border border-gray-200 text-gray-600 !px-4" @click="reset">換一個</button>
        </div>
      </div>
    </div>

    <BarcodeScanner v-if="scannerOpen" @detected="onCameraHit" @close="scannerOpen = false; focusScan()" />
  </div>
</template>
