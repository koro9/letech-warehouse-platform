/**
 * 年底盤點系統各页共用：当前场次 + 状态文字
 *
 * 当前场次放在模块级 ref（切子菜单时保持同一个场次），同时写进 URL ?session=
 */
import { computed, ref } from 'vue'
import { ystk } from '@/api'

export const sessions = ref([])
export const sessionId = ref(null)
export const sessionsLoaded = ref(false)
export const canManage = ref(false)

export const currentSession = computed(() => sessions.value.find(s => s.id === sessionId.value) || null)

const ACTIVE = ['handover', 'frozen', 'counting', 'merging']

/** 读场次列表；preferId = URL 里的 ?session=。没有指定就选进行中的，否则最新一个 */
export async function loadSessions(preferId) {
  const r = await ystk.getSessions()
  sessions.value = r.sessions || []
  canManage.value = !!r.can_manage
  sessionsLoaded.value = true
  const want = Number(preferId) || sessionId.value
  if (want && sessions.value.some(s => s.id === want)) sessionId.value = want
  else sessionId.value = (sessions.value.find(s => ACTIVE.includes(s.state)) || sessions.value[0])?.id ?? null
  return sessionId.value
}

export const SESSION_STATES = {
  draft: { label: '未開始', cls: 'bg-gray-100 text-gray-600' },
  handover: { label: '交接中', cls: 'bg-amber-100 text-amber-800' },
  frozen: { label: '凍結中', cls: 'bg-sky-100 text-sky-800' },
  counting: { label: '盤點中', cls: 'bg-violet-100 text-violet-800' },
  merging: { label: '並軌中', cls: 'bg-amber-100 text-amber-800' },
  done: { label: '已完成', cls: 'bg-emerald-100 text-emerald-800' },
}

export const DELIVERY_STATES = {
  waiting: { label: '等貨', cls: 'bg-amber-100 text-amber-800' },
  ready: { label: '可出貨', cls: 'bg-sky-100 text-sky-800' },
  shipped: { label: '已出貨', cls: 'bg-emerald-100 text-emerald-800' },
  cancelled: { label: '已取消', cls: 'bg-gray-100 text-gray-500' },
}

export const PHASES = { s1: 'S₁ 盤點前', s2: 'S₂ 盤點後' }

export function fmtQty(v) {
  if (v === null || v === undefined || v === '') return '—'
  const n = Number(v)
  return Number.isInteger(n) ? n.toLocaleString() : n.toFixed(2)
}

/** 后端错误 → 给主管看的话 */
export function errText(err, fallback = '操作失敗') {
  const d = err?.response?.data || {}
  return d.message || d.error || fallback
}

export { downloadXlsx } from '@/views/zonecount/zoneShared'

/** 關聯數量是同一場次的 SKU 總數，未點和確認為零分開顯示。 */
export function relationSummary(item) {
  const counted = item.counted == null ? '未點' : `已點 ${fmtQty(item.counted)}`
  const counts = item.expected == null ? '本場無記錄' : `應有 ${fmtQty(item.expected)} · ${counted}`
  const locations = item.locations?.length ? `位置 ${item.locations.join('、')}` : '無貨架標記'
  return `${counts} · ${locations}`
}

export function exportRelations(items = []) {
  return items.map(item => `${item.label}：${item.sku}（${relationSummary(item)}）`).join('；')
}
