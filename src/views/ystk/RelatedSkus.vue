<script setup>
import { ref } from 'vue'
import { fmtQty, relationSummary } from './shared'

defineProps({ items: { type: Array, default: () => [] } })

const colors = {
  successor: 'bg-amber-50 border-amber-400 text-amber-900',
  previous: 'bg-blue-50 border-blue-400 text-blue-900',
  pair: 'bg-purple-50 border-purple-400 text-purple-900',
}
const selected = ref(null)
const dialog = ref(null)

function inspect(item) {
  selected.value = item
  dialog.value.showModal()
}
</script>

<template>
  <div v-if="items.length" class="mt-1.5 space-y-1 min-w-[215px] max-w-[340px] text-xs whitespace-normal break-words">
    <div v-for="item in items" :key="item.kind + ':' + item.sku"
         class="border-l-2 rounded-r-md px-2 py-1 leading-5" :class="colors[item.kind]">
      <span class="font-semibold">{{ item.label }}：</span>
      <button v-if="item.lines?.length" type="button" class="font-mono font-bold underline underline-offset-2"
              :aria-label="`查看 ${item.sku} 的盤點明細`" @click="inspect(item)">{{ item.sku }}</button>
      <b v-else class="font-mono">{{ item.sku }}</b>
      <div class="text-gray-700 tabular-nums">{{ relationSummary(item) }}</div>
    </div>
    <dialog ref="dialog" class="m-auto w-[92vw] max-w-md rounded-xl p-5 shadow-xl backdrop:bg-black/40"
            aria-label="關聯 SKU 盤點明細" @close="selected = null">
      <template v-if="selected">
        <div class="flex items-center justify-between gap-2">
          <h3 class="text-base font-bold">{{ selected.sku }} · 盤點明細</h3>
          <button type="button" class="g-btn bg-gray-100" @click="dialog.close()">關閉</button>
        </div>
        <p class="my-3 text-sm">{{ relationSummary(selected) }}</p>
        <table class="w-full text-left text-sm">
          <thead class="bg-gray-50"><tr><th class="p-2">位置</th><th>到期日</th><th class="p-2 text-right">已點</th></tr></thead>
          <tbody>
            <tr v-for="(line, i) in selected.lines" :key="i" class="border-t border-gray-100">
              <td class="p-2">{{ line.location }}</td><td>{{ line.expiry || '—' }}</td>
              <td class="p-2 text-right tabular-nums">{{ fmtQty(line.qty) }}</td>
            </tr>
          </tbody>
        </table>
      </template>
    </dialog>
  </div>
</template>
