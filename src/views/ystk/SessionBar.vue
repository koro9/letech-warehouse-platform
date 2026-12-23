<script setup>
/**
 * 盤點系統各页顶部：标题 + 当前场次选择 + 新场次（只有库存管理员看得到）
 * 场次 = 一次年底盘点（例如「2027 年底盤點」），选中的场次写进 URL ?session=
 */
import { onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ystk } from '@/api'
import { showToast } from '@/composables/useToast'
import { SESSION_STATES, canManage, currentSession, errText, loadSessions, sessionId, sessions, sessionsLoaded } from './shared'

defineProps({
  title: { type: String, required: true },
  subtitle: { type: String, default: '' },
})

const route = useRoute()
const router = useRouter()
const creating = ref(false)
const newName = ref('')
const saving = ref(false)

onMounted(async () => {
  try {
    await loadSessions(route.query.session)
  } catch (err) {
    if (!err.handledByInterceptor) showToast(errText(err, '載入盤點場次失敗'), 'error')
  }
})

watch(sessionId, (id) => {
  if (!id || String(route.query.session || '') === String(id)) return
  router.replace({ query: { ...route.query, session: String(id), page: undefined } })
})

function pick(e) {
  sessionId.value = Number(e.target.value) || null
}

function startCreate() {
  newName.value = `${new Date().getFullYear() + (new Date().getMonth() >= 9 ? 1 : 0)} 年底盤點`
  creating.value = true
}

async function create() {
  const name = newName.value.trim()
  if (!name) return
  saving.value = true
  try {
    const r = await ystk.createSession({ name })
    await loadSessions(r.session.id)
    creating.value = false
    showToast(`已建立場次「${name}」（未開始，不影響庫存）`, 'success')
  } catch (err) {
    if (!err.handledByInterceptor) showToast(errText(err, '建立場次失敗'), 'error')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div class="mb-4 lg:mb-5">
    <div class="flex items-start justify-between gap-3 flex-wrap">
      <div class="min-w-0">
        <h2 class="text-lg sm:text-xl lg:text-2xl font-bold text-gray-800">{{ title }}</h2>
        <p v-if="subtitle" class="text-sm text-gray-500 mt-1 leading-relaxed">{{ subtitle }}</p>
      </div>
      <div class="flex items-center gap-2 flex-wrap">
        <label v-if="sessions.length" class="flex items-center gap-2 text-sm text-gray-500">
          場次
          <select :value="sessionId" class="border border-gray-200 rounded-lg px-3 py-1.5 bg-white text-gray-700" @change="pick">
            <option v-for="s in sessions" :key="s.id" :value="s.id">{{ s.name }}</option>
          </select>
        </label>
        <span v-if="currentSession" class="text-xs font-bold rounded-lg px-3 py-1"
              :class="SESSION_STATES[currentSession.state]?.cls">
          {{ currentSession.aborted ? (currentSession.state === 'done' ? '已取消交接' : '恢復中') : SESSION_STATES[currentSession.state]?.label }}
        </span>
        <button v-if="canManage && !creating" type="button"
                class="g-btn bg-white border border-gray-200 text-gray-600 !px-4 !py-1.5 text-sm"
                @click="startCreate">＋ 新場次</button>
      </div>
    </div>
    <form v-if="creating" class="mt-3 flex gap-2 flex-wrap items-center bg-white border border-gray-200 rounded-xl p-3"
          @submit.prevent="create">
      <span class="text-sm text-gray-500">新場次名稱</span>
      <input v-model="newName" class="g-input flex-1 min-w-[200px]" maxlength="60" />
      <span class="text-xs text-gray-400">凍結範圍：HSD4/庫存（含所有貨架）。建立後是「未開始」，不影響任何庫存。</span>
      <button type="submit" class="g-btn g-btn-teal !px-5" :disabled="saving || !newName.trim()">建立</button>
      <button type="button" class="g-btn bg-white border border-gray-200 text-gray-600 !px-4" @click="creating = false">取消</button>
    </form>
    <div v-if="sessionsLoaded && !sessions.length && !creating"
         class="mt-3 rounded-xl border border-dashed border-gray-300 bg-white px-5 py-6 text-center text-gray-500">
      還沒有盤點場次。{{ canManage ? '按右上「＋ 新場次」建立（例如「2027 年底盤點」）。' : '請庫存管理員建立。' }}
    </div>
  </div>
</template>
