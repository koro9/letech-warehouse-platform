<script setup>
import { ref, onMounted, nextTick } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import { useAuthStore } from '@/stores/auth'
import { useGlobalLoading } from '@/composables/useGlobalLoading'
import TouchKeypad from '@/components/TouchKeypad.vue'

const auth = useAuthStore()
const router = useRouter()
const route = useRoute()

const barcode = ref('')
const error = ref('')
const loading = ref(false)
const inputEl = ref(null)
// 构建时注入（vite.config.js define），生产 = 构建时间，本地开发 = dev
const appVersion = __APP_VERSION__

// 触屏大屏（类似点餐机）没有实体键盘，Windows 桌面模式也不会自动弹软键盘 →
// 有触屏就默认显示屏幕数字键盘；没触屏可手动点「屏幕鍵盤」打开
const isTouch = typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0
const showKeypad = ref(isTouch)

// 胸牌编号固定 WMS + 4 位数字（后端 hr_employee.py），按满 4 位自动登入
const BADGE_RE = /^WMS\d{4}$/i
function onKeypadInput(v) {
  barcode.value = v
  if (BADGE_RE.test(v)) onSubmit()
}

onMounted(async () => {
  await nextTick()
  inputEl.value?.focus()
})

// 兼职员工：扫胸牌条码
async function onSubmit() {
  if (!barcode.value.trim()) return
  loading.value = true
  error.value = ''
  try {
    await useGlobalLoading().run(
      () => auth.loginByBadge(barcode.value.trim()),
      '登入中…',
    )
    const redirect = route.query.redirect || { name: 'home' }
    router.replace(redirect)
  } catch (err) {
    // 401/403/409 已被 http.js 拦截器以 toast 显示了，本地不再重复提示
    if (!err.handledByInterceptor) {
      error.value = err.response?.data?.error || '員工編號無效，請聯絡主管'
    }
    barcode.value = ''
    inputEl.value?.focus()
  } finally {
    loading.value = false
  }
}

// 内部 Odoo 用户：
//   - 浏览器已有 Odoo cookie → 直接 claim 进系统
//   - 没 cookie → loginByOdoo 内部跳到 Odoo /web/login（页面会卸载，遮罩自然消失）
async function onOdooLogin() {
  await useGlobalLoading().run(() => auth.loginByOdoo(), '登入中…')
  if (auth.isLoggedIn) {
    const redirect = route.query.redirect || { name: 'home' }
    router.replace(redirect)
  }
}
</script>

<template>
  <!-- 全屏居中：safe-pt/safe-pb 让 iOS 全面屏不被刘海/底栏压到 -->
  <div class="h-full flex flex-col items-center justify-center bg-gray-50 px-5 py-8 safe-pt safe-pb safe-px">
    <div class="w-full max-w-sm">
      <div class="text-center mb-6 sm:mb-8">
        <div class="text-3xl sm:text-4xl mb-2">📦</div>
        <h1 class="text-xl sm:text-2xl font-light text-gray-800">LeTech Warehouse</h1>
        <p class="text-xs sm:text-sm text-gray-400 mt-1">兼職員工掃胸牌登入</p>
      </div>

      <!-- 兼职员工：扫胸牌 -->
      <form @submit.prevent="onSubmit" class="g-card p-5 sm:p-6 space-y-4">
        <input
          ref="inputEl"
          v-model="barcode"
          type="text"
          class="g-input w-full text-center text-lg font-mono tracking-wider"
          placeholder="WMSXXXX"
          autocomplete="off"
          autocapitalize="characters"
          autocorrect="off"
          spellcheck="false"
          inputmode="text"
          maxlength="7"
          :disabled="loading"
        />
        <TouchKeypad
          v-if="showKeypad"
          :model-value="barcode"
          prefix="WMS"
          :maxlength="7"
          :disabled="loading"
          @update:model-value="onKeypadInput"
          @enter="onSubmit"
        >
          <template #enter>{{ loading ? '登入中…' : '登 入' }}</template>
        </TouchKeypad>
        <button v-else type="submit" class="g-btn g-btn-teal w-full py-3 text-base" :disabled="loading">
          <span v-if="loading">登入中…</span>
          <span v-else>登 入</span>
        </button>
        <p v-if="error" class="text-sm text-red-500 text-center">{{ error }}</p>
        <button
          type="button"
          class="w-full text-xs text-gray-400 hover:text-gray-600"
          @click="showKeypad = !showKeypad; inputEl?.focus()"
        >
          {{ showKeypad ? '收起屏幕鍵盤' : '⌨ 屏幕鍵盤（觸屏用）' }}
        </button>
      </form>

      <!-- 分隔 -->
      <div class="flex items-center gap-3 my-5 text-xs text-gray-400">
        <div class="flex-1 h-px bg-gray-200"></div>
        <span>或</span>
        <div class="flex-1 h-px bg-gray-200"></div>
      </div>

      <!-- 内部 Odoo 用户：claim 当前 Odoo session，没有就跳 Odoo 登录 -->
      <button
        type="button"
        class="w-full py-3 rounded-lg bg-white border border-gray-300 text-gray-700 text-sm font-semibold hover:bg-gray-50 transition-colors flex items-center justify-center gap-2"
        @click="onOdooLogin"
      >
        🏢 使用 Odoo 帳號登入
      </button>
      <p class="text-center text-[11px] text-gray-400 mt-2 px-2 leading-relaxed">
        通常內部員工從 Odoo 菜單進入此系統，不需要走這裡
      </p>

      <p class="text-center text-xs text-gray-400 mt-6">
        版本 {{ appVersion }} · 不知道編號？聯絡主管
      </p>
    </div>
  </div>
</template>
