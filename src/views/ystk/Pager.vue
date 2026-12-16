<script setup>
/** 簡單分頁：共 N 筆 · 上一頁 / 下一頁 */
import { computed } from 'vue'

const props = defineProps({
  total: { type: Number, default: 0 },
  page: { type: Number, default: 1 },
  pageSize: { type: Number, default: 50 },
})
const emit = defineEmits(['go'])
const pages = computed(() => Math.max(1, Math.ceil(props.total / props.pageSize)))
</script>

<template>
  <div class="flex items-center justify-between gap-3 px-4 py-3 border-t border-gray-100 text-sm text-gray-500">
    <span>共 {{ total.toLocaleString() }} 筆</span>
    <div class="flex items-center gap-2">
      <button type="button" class="g-btn bg-white border border-gray-200 text-gray-600 !px-3 !py-1" :disabled="page <= 1" @click="emit('go', page - 1)">上一頁</button>
      <span class="tabular-nums">{{ page }} / {{ pages }}</span>
      <button type="button" class="g-btn bg-white border border-gray-200 text-gray-600 !px-3 !py-1" :disabled="page >= pages" @click="emit('go', page + 1)">下一頁</button>
    </div>
  </div>
</template>
