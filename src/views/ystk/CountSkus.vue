<script setup>
/** 盤點 · 全部 SKU：每個 SKU 一行（應有 / 實點 / 差異 / 各位置誰點了多少），可篩選、匯出 Excel */
import CountSkuTable from './CountSkuTable.vue'
import SessionBar from './SessionBar.vue'
import { currentSession } from './shared'
</script>

<template>
  <div class="p-4 sm:p-6 lg:px-10 lg:py-8 max-w-[1500px]">
    <SessionBar title="全部 SKU" subtitle="應有 = 期初 − 盤點前出貨（組合裝已拆成單件）。實點 = App 各位置 × 到期日加總。差異只算點過的 SKU。" />
    <CountSkuTable v-if="currentSession" filter="all" :page-size="100" />
  </div>
</template>
