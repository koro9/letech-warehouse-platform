<script setup>
defineProps({ error: { type: Object, required: true } })
defineEmits(['select'])
</script>

<template>
  <div
    role="status"
    class="rounded-2xl border p-4 text-sm"
    :class="error.ambiguous ? 'border-amber-200 bg-amber-50 text-amber-900' : 'border-red-200 bg-red-50 text-red-700'"
  >
    <p class="font-semibold">{{ error.msg }}</p>
    <div v-if="error.suggestions.length" class="mt-2 space-y-2">
      <p v-if="!error.ambiguous" class="text-slate-600">你是否在找以下商品？</p>
      <button
        v-for="(item, i) in error.suggestions"
        :key="i"
        type="button"
        class="block w-full text-left rounded-xl border border-slate-200 bg-white p-3 text-slate-700 hover:border-indigo-400 disabled:opacity-60"
        :disabled="!item.sku"
        @click="$emit('select', item.sku)"
      >
        <span class="font-mono font-bold text-indigo-700 mr-2">{{ item.sku || '未設定 SKU' }}</span>
        {{ item.name }}
      </button>
    </div>
  </div>
</template>
