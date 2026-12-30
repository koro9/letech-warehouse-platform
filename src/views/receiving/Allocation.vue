<script setup>
/**
 * 收貨分配 (M3b) — 接 Odoo PO 真后端
 *
 * 流程：
 *   1. PO 入口 → 输入 PO 单号 → getAllocation → 拉所有 line + 上次分配数据
 *      错误:
 *        - 404 po_not_found:        toast「找不到 PO」
 *        - 422 po_state_not_allowed: toast「狀態不允許」+ 显示具体 state
 *        - 403 not_authorized:       toast「僅限內部員工」
 *   2. 主表格：员工录入 3PL/WS/额外列/Combo 子行（UI 复刻 demo）
 *      - extra cols 输入框带 autocomplete（搜 Odoo stock.warehouse）
 *      - combo 候选来自每行 combo_options（mrp.bom 反查）
 *   3. 顶部：搜索 / 匯出 / 儲存
 *
 * 多用户协作 — 行级乐观锁：
 *   - dirtyLineIds 跟踪用户改过哪些行
 *   - save 时只送 dirty rows，每行带 _last_modified_at
 *   - 后端冲突 → 207 → 弹 modal 让用户决定 keep/accept
 *
 * Combo 子行（决策已敲定）：
 *   母件 SKU 后缀（A/B/C 等单字母）由后端 combo_options[].suffix 提供
 *   前端不写死 COMBO_OPTIONS，按行的 combo_options 动态展示候选
 *
 * Excel 导出当前 stub 化（demo 用 xlsx CDN，本项目未加 dep）
 */
import { computed, reactive, ref, nextTick, onMounted, onBeforeUnmount, onActivated, watch } from 'vue'
import { useRoute, useRouter, onBeforeRouteLeave } from 'vue-router'
import * as XLSX from 'xlsx'
import { po as poApi } from '@/api'
import { showToast } from '@/composables/useToast'
import { usePageRefresh } from '@/composables/usePageRefresh'
import RefreshButton from '@/components/RefreshButton.vue'

// ============================================================
// 状态
// ============================================================
const entered = ref(false)
const poInput = ref('')
const currentPO = ref('')
const partnerName = ref('')
const datePlanned = ref('')
const poState = ref('')
const search = ref('')
// 筛选：點貨狀態 + 有效期 + 各仓位是否已填(>0)
const filterCount = ref('all')
const filterExpiry = ref('all')
const filter3pl = ref('all')   // all / has(>0) / none(=0)
const filterWs = ref('all')
const filterSd4 = ref('all')
// 额外仓位列(动态后加的)各自的筛选：{ [colIndex]: 'all'|'has'|'none' }
const filterExtra = reactive({})
function extraFilterVal(idx) { return filterExtra[idx] || 'all' }
function setExtraFilter(idx, mode) { filterExtra[idx] = mode }
const anyFilterActive = computed(() =>
  filterCount.value !== 'all' || filterExpiry.value !== 'all'
  || filter3pl.value !== 'all' || filterWs.value !== 'all' || filterSd4.value !== 'all'
  || Object.values(filterExtra).some(v => v && v !== 'all'),
)
const loading = ref(false)
const saving = ref(false)

// ============================================================
// 分貨參考（業務 2026-11-24 Janet《日韓收貨分配 v5》）
//   · 預設原畫面；按「分貨參考：展開」才顯示新增參考欄，再按「收起」切回（分完也一樣）
//   · 切換只顯示/隱藏參考欄，不改 PO 狀態、分配數量、Remarks
//   · 「只看 3PL 在售或近 6 個月有 3PL 銷量」是獨立開關，預設不勾、展開時不自動勾；只改顯示，不改分貨數量
//   · 參考數據只在展開或勾剔除時才向後端拉（不影響原畫面速度）
// ============================================================
const refOpen = ref(false)
const excludeNo3pl = ref(false)
const refData = ref(null)
const refLoading = ref(false)
let refRequest = 0

async function loadRef() {
  if (!currentPO.value || refLoading.value) return
  const req = ++refRequest
  refLoading.value = true
  try {
    const data = await poApi.getAllocationReference(currentPO.value)
    if (req === refRequest) refData.value = data
  } catch (err) {
    if (req !== refRequest) return
    if (!refData.value) excludeNo3pl.value = false
    if (!err.handledByInterceptor) {
      showToast(err.response?.data?.error || '分貨參考載入失敗', 'error')
    }
  } finally {
    if (req === refRequest) refLoading.value = false
  }
}

function toggleRef() {
  refOpen.value = !refOpen.value
  if (refOpen.value && !refData.value) loadRef()
}

watch(excludeNo3pl, (v) => { if (v && !refData.value) loadRef() })

function resetRef() {
  ++refRequest
  refLoading.value = false
  refOpen.value = false
  excludeNo3pl.value = false
  refData.value = null
  hideTip()
}

function formerTitle(stores) {
  return (stores || []).join('、') + ' 店近 6 個月曾經由 3PL 售出，現由 SD4 出貨'
}

function refOf(row) {
  return refData.value?.rows?.[String(row.product_id)] || null
}

// 本次分配（同 SKU 多行先合計）：base = 基礎款自己分去 3PL 的件數；combos = 各組合裝分去 3PL 的組數；
// sd4 = 各行算出的 SD4（已扣組合裝件數）
const allocByProduct = computed(() => {
  const out = {}
  for (const r of rows) {
    const k = String(r.product_id)
    const d = out[k] || (out[k] = { base: 0, combos: {}, sd4: 0 })
    d.base += parseInt(r.tpl) || 0
    for (const c of (r.combos || [])) {
      d.combos[c.sku] = (d.combos[c.sku] || 0) + (parseInt(c.tpl) || 0)
    }
    d.sd4 += calcSD4(r)
  }
  return out
})

function fmtN(v) {
  if (v == null) return '-'
  const n = Math.round(v * 10) / 10
  return Number.isInteger(n) ? String(n) : n.toFixed(1)
}
function fmtDay(s) { return s ? s.replaceAll('-', '/') : '-' }
function fmtRate(r) {
  const v = Math.round(r * 10) / 10
  return `${v > 0 ? '+' : ''}${Number.isInteger(v) ? v : v.toFixed(1)}%`
}
function gapLabel(gap, unit) {
  const n = fmtN(Math.abs(gap))
  return gap < 0 ? `差${n}${unit}` : `多${n}${unit}`
}

// 一個銷售SKU的餘缺（原單位）：餘缺量 = 含待入 + 本次分配 − 需求；本 PO 已完成 TR 送到的先從本次分配扣掉（已在可用庫存）
function evalSource(stock, alloc, demand, mode, unit) {
  const proj = (stock?.total || 0) + Math.max((alloc || 0) - (stock?.self_done || 0), 0)
  if (mode === 'review' || demand == null) return { status: 'review', proj, unit }
  if (!demand) return { status: 'zero', proj, unit }
  const gap = proj - demand
  return { status: gap < 0 ? 'short' : 'ok', proj, gap, rate: gap / demand * 100, demand, unit }
}

function tplSourceAlloc(row, src) {
  const a = allocByProduct.value[String(row.product_id)]
  if (!a) return 0
  return src.is_base ? a.base : (a.combos[src.sku] || 0)
}

function comboSrc(row, c) {
  return (refOf(row)?.tpl?.sources || []).find(s => !s.is_base && s.sku === c.sku) || null
}

function tplSourceEval(row, src) {
  return evalSource(src.stock, tplSourceAlloc(row, src), src.demand, src.mode, src.unit)
}

// 3PL 主表：逐銷售SKU判斷，任一不足即標紅，單品多貨不能抵銷 bundle 不足
function tplSummary(row) {
  const ref_ = refOf(row)
  if (!ref_) return null
  const srcs = ref_.tpl.sources || []
  if (!srcs.length) return { kind: 'none' }
  const ev = srcs.map(s => ({ src: s, ...tplSourceEval(row, s) }))
  const short = ev.filter(e => e.status === 'short')
  const review = ev.filter(e => e.status === 'review')
  const ok = ev.filter(e => e.status === 'ok')
  const minRate = short.length ? Math.min(...short.map(e => e.rate)) : (ok.length ? Math.min(...ok.map(e => e.rate)) : null)
  if (srcs.length === 1) return { kind: 'single', e: ev[0], review: review.length }
  return { kind: 'multi', short: short.length, review: review.length, minRate, total: srcs.length, allZero: ev.every(e => e.status === 'zero') }
}

function sd4Eval(row) {
  const ref_ = refOf(row)
  if (!ref_ || ref_.sd4.mode === 'none') return null
  return evalSource(ref_.sd4.stock, allocByProduct.value[String(row.product_id)]?.sd4 || 0, ref_.sd4.demand, ref_.sd4.mode, '件')
}

function evalTitle(e) {
  if (!e) return ''
  if (e.status === 'review') return `預計庫存 ${fmtN(e.proj)}${e.unit}；需求需覆核（有效有貨日不足）`
  if (e.status === 'zero') return `預計庫存 ${fmtN(e.proj)}${e.unit}；需求 0`
  return `含待入 + 本次分配 − 需求 ＝ ${fmtN(e.proj)} − ${fmtN(e.demand)} ＝ ${gapLabel(e.gap, e.unit)}；${fmtRate(e.rate)}`
}

function stockTitle(st, unit = '件', folded = false) {
  if (!st) return ''
  const lines = [
    `含待入 ${fmtN(st.total)}${unit}${folded ? '（折單件，只作參考）' : ''} ＝ 當前可用 ${fmtN(st.avail)} ＋ 已分倉PO未完成 ${fmtN(st.po)} ＋ 調入未完成 ${fmtN(st.tr)}`,
    ...(st.docs || []).map(d => `　· ${d.doc}：${fmtN(d.qty)}`),
  ]
  if (st.self_done) lines.push(`本PO已完成調貨 ${fmtN(st.self_done)} 已在可用庫存內，本次分配會先扣掉`)
  return lines.join('\n')
}

function sd4DemandTitle(row) {
  const d = refOf(row)?.sd4
  if (!d) return ''
  const per = refData.value?.periods
  const lines = ['SD4 30天需求 ＝ 各來源（店＋銷售SKU）「3個完整月＋當月」實際sales ÷ 有效有貨日 × 30，再按BOM折單件合計'
    + (per?.yesterday ? `（截至 ${fmtDay(per.yesterday)}）` : '')]
  for (const s of d.sources || []) {
    for (const x of s.per_store || []) {
      lines.push(`　· ${s.sku}（店${x.store}）：sales ${fmtN(x.sales)}／有效有貨日 ${x.avail_days}天 → ${x.mode === 'review' ? '需覆核（不足28天）' : x.mode === 'none' ? '無觀察期' : `${fmtN(x.demand)}${s.unit}`}${s.factor !== 1 ? ` ×${fmtN(s.factor)}` : ''}`)
    }
  }
  return lines.join('\n')
}

function tplSalesTitle(row) {
  const d = refOf(row)?.tpl
  const per = refData.value?.periods
  if (!d || !d.sources?.length) return ''
  return `3PL 近28天（${fmtDay(per?.w4_start)}～${fmtDay(per?.cutoff)}）實際 sales，按BOM折單件合計：${fmtN(d.sales_folded)}（只作參考；餘缺逐SKU判斷）`
}

// ---- 浮窗（銷售SKU明細 / 到期日批次）— Teleport 到 body；滑鼠移入可繼續看，點一下固定 ----
const tip = reactive({ kind: '', row: null, top: 0, left: 0, width: 0, tab: 'tpl', pinned: false })
let tipTimer = null
function showTip(kind, row, e, pin = false) {
  clearTimeout(tipTimer)
  if (tip.pinned && !pin) return
  const rect = e.currentTarget.getBoundingClientRect()
  const w = kind === 'detail' ? Math.min(560, window.innerWidth - 24) : 320
  let left = rect.left + rect.width / 2 - w / 2
  left = Math.min(Math.max(12, left), window.innerWidth - 12 - w)
  const n = kind === 'detail' ? Math.max((refOf(row)?.tpl?.sources || []).length, (refOf(row)?.sd4?.sources || []).length) : (refOf(row)?.tpl?.lots || []).length
  const estH = kind === 'detail' ? 130 + 46 * n : 60 + 24 * n
  let top = rect.bottom + 6
  if (top + estH > window.innerHeight - 12) top = Math.max(12, rect.top - 6 - estH)
  const tab = kind === 'detail' && !(refOf(row)?.tpl?.sources || []).length ? 'sd4' : 'tpl'
  Object.assign(tip, { kind, row, top, left, width: w, tab: tip.row === row && tip.kind === kind ? tip.tab : tab, pinned: pin })
}
function hideTipSoon() { if (tip.pinned) return; clearTimeout(tipTimer); tipTimer = setTimeout(hideTip, 200) }
function keepTip() { clearTimeout(tipTimer) }
function hideTip() { clearTimeout(tipTimer); tip.kind = ''; tip.row = null; tip.pinned = false }
const tipSources = computed(() => {
  const ref_ = tip.row && refOf(tip.row)
  if (!ref_) return []
  return (tip.tab === 'sd4' ? ref_.sd4.sources : ref_.tpl.sources) || []
})

// rows 改成空数组，由 API 填充。每行结构跟后端 _serialize_po_line 对齐：
//   { po_line_id, sku, barcode, name, qty, box_qty, remarks, counted,
//     tpl, ws, extra, combos, combo_options,
//     last_modified_at, last_modified_by }
const rows = reactive([])
const extraCols = reactive([
  { name: '', active: false },
  { name: '', active: false },
])

// ============================================================
// 列宽拖动（column resize）
// ============================================================
// 每个固定列宽度存在 colWidths 里 + localStorage（key: COL_WIDTHS_KEY），
// 刷新后保留用户调过的宽度。表格用 table-layout: fixed，每个固定 th 绑 :style width。
const COL_WIDTHS_KEY = 'alloc_col_widths'
const COL_MIN_W = 40
// 數字欄最寬上限（業務 11-24 Janet：欄位間距要合理 —— 以前拖得太寬的數字欄，載入時收回上限）
const COL_MAX_W = { qty: 120, counted: 120, box: 120, totalBox: 120, ws: 140, tpl: 160, sd4: 140 }
// 默认宽度 — Name 给宽一点让长商品名显示全；数字列窄，文本列中等
const DEFAULT_COL_WIDTHS = {
  qty: 60,       // 總數
  counted: 60,   // 現點
  box: 60,       // 箱入
  totalBox: 70,  // 總箱數
  remarks: 140,  // Remarks
  board: 80,     // 板
  barcode: 120,  // Barcode
  sku: 110,      // SKU
  name: 280,     // Name（默认宽一点）
  dates: 110,    // 有效期（點貨錄入，只讀）
  tpl: 70,       // 3PL
  ws: 70,        // WS
  sd4: 70,       // SD4
}
// 非固定列（table-fixed 也需要 width，但不强制 resize handle）
const EXTRA_COL_W = 90    // 动态额外列
// 分貨參考欄（展開時 3PL / SD4 分配欄也用固定寬度，不沿用使用者以前拖過的列寬 —— 業務 11-24 Janet：欄位隔太遠）
const REF_W = { sales: 62, incl: 58, exp: 74, gap3: 100, dem: 58, alloc: 64, gap4: 84 }
// 展開時文字欄默認收窄，讓原有欄位 + 參考欄在 1920 寬螢幕一屏放得下（收起時照用使用者自己的列寬）
//   展開時這幾欄也可拖寬（業務 11-26 Ice：Name 拉不開看不到名字），寬度另存一份，不影響收起時的列寬
const REF_CAP = { remarks: 100, board: 60, barcode: 100, name: 170, dates: 84 }
const REF_COL_WIDTHS_KEY = 'alloc_col_widths_ref'
function cw(key) {
  return refOpen.value && key in REF_CAP ? refColWidths[key] : colWidths[key]
}
const ADDCOL_W = 44       // 加列 + 按钮列
const ACTION_W = 56       // 操作列

function _loadColWidths() {
  const merged = { ...DEFAULT_COL_WIDTHS }
  try {
    const raw = localStorage.getItem(COL_WIDTHS_KEY)
    if (raw) {
      const saved = JSON.parse(raw)
      for (const k in merged) {
        if (typeof saved[k] === 'number' && saved[k] >= COL_MIN_W) merged[k] = Math.min(saved[k], COL_MAX_W[k] || 9999)
      }
    }
  } catch (e) { /* localStorage 不可用或 JSON 坏了 — 用默认值 */ }
  return merged
}

const colWidths = reactive(_loadColWidths())

function _loadRefColWidths() {
  const merged = {}
  for (const k in REF_CAP) merged[k] = Math.min(colWidths[k], REF_CAP[k])
  try {
    const saved = JSON.parse(localStorage.getItem(REF_COL_WIDTHS_KEY) || '{}')
    for (const k in merged) if (typeof saved[k] === 'number' && saved[k] >= COL_MIN_W) merged[k] = saved[k]
  } catch (e) { /* 用默認 */ }
  return merged
}
const refColWidths = reactive(_loadRefColWidths())

function _saveColWidths() {
  try {
    localStorage.setItem(COL_WIDTHS_KEY, JSON.stringify(colWidths))
    localStorage.setItem(REF_COL_WIDTHS_KEY, JSON.stringify(refColWidths))
  } catch (e) { /* 忽略写入失败 */ }
}

// resize 拖动状态（闭包变量，拖动期间持有）
let _resizeKey = null
let _resizeStartX = 0
let _resizeStartW = 0
let _resizeStore = null

function _onColResizeMove(e) {
  if (!_resizeKey) return
  const delta = e.clientX - _resizeStartX
  _resizeStore[_resizeKey] = Math.min(Math.max(COL_MIN_W, _resizeStartW + delta), COL_MAX_W[_resizeKey] || 9999)
}

function _onColResizeUp() {
  _resizeKey = null
  window.removeEventListener('mousemove', _onColResizeMove)
  window.removeEventListener('mouseup', _onColResizeUp)
  document.body.style.userSelect = ''
  document.body.style.cursor = ''
  _saveColWidths()
}

// th 右边缘 handle 的 mousedown — 记录起始 x 和列宽，挂 window 监听
function startColResize(key, e) {
  e.preventDefault()
  e.stopPropagation()
  _resizeKey = key
  _resizeStore = refOpen.value && key in REF_CAP ? refColWidths : colWidths
  _resizeStartX = e.clientX
  _resizeStartW = _resizeStore[key] || DEFAULT_COL_WIDTHS[key] || 80
  document.body.style.userSelect = 'none'
  document.body.style.cursor = 'col-resize'
  window.addEventListener('mousemove', _onColResizeMove)
  window.addEventListener('mouseup', _onColResizeUp)
}

// dirty tracking — 用户改过哪些行（save 时只送这些）
const dirtyLineIds = reactive(new Set())

// 顶部 + 按钮菜单
const openMenuIdx = ref(null)

// combo 下拉菜单 — Teleport 到 body 渲染，按按钮坐标定位（避开表格 overflow 裁切）
// dropdownPos: 视口坐标（用于 position: fixed）
// dropdownPlacement: 'below' / 'above'（下方放不下时翻到上方）
const DROPDOWN_W = 288   // 跟 Tailwind w-72 对齐
const DROPDOWN_H = 240   // 估算高度（标题 + 至多 5 个候选）
const dropdownPos = ref({ top: 0, left: 0 })
const dropdownPlacement = ref('below')

// 当前 open 菜单对应的 row 数据（dropdown 渲染需要 row.combo_options）
const activeRow = computed(() => {
  if (openMenuIdx.value == null) return null
  return filteredRows.value.find(r => rowIndex(r) === openMenuIdx.value) || null
})

// ============================================================
// 表格底部 spacer — 动态高度让 tfoot 贴近 scroll 容器底部
// ============================================================
// 数据少时 thead+rows+tfoot 远小于容器 min-height，会留一大片空白在 tfoot 下面。
// 用一个 spacer 行把"剩余空间"填掉，让合計行视觉上落到底。
//
// 计算约定（粗略估值，跨浏览器/字体允许 ±5px 误差）：
//   thead + tfoot ≈ 70px 固定开销
//   每条主数据行 ≈ 38px
//   combo 子行 ≈ 30px
// 跟下面 scroll 容器的 min-height: 220px 配套调整 — 改这两个值时记得对齐。
const TABLE_MIN_H = 220
const HEAD_FOOT_H = 70
const DATA_ROW_H = 38
const COMBO_ROW_H = 30
const SPACER_MIN = 16

const spacerHeight = computed(() => {
  const rows = filteredRows.value
  if (rows.length === 0) return 0
  let consumed = HEAD_FOOT_H + rows.length * DATA_ROW_H
  for (const r of rows) {
    consumed += (r.combos?.length || 0) * COMBO_ROW_H
  }
  return Math.max(TABLE_MIN_H - consumed, SPACER_MIN)
})

// 仓库 autocomplete suggestions（最近一次搜索结果）
const whSuggestions = ref([])
const whAutocompleteIdx = ref(-1)   // 当前打开 autocomplete 的 extraCols index
let whSearchTimer = null

// 冲突 modal
const conflictModal = reactive({
  open: false,
  conflicts: [],
  // 用户对每个冲突的选择：'keep' | 'accept'
  resolutions: {},
})

// ============================================================
// 计算
// ============================================================
const activeExtraCols = computed(() =>
  extraCols.map((c, i) => ({ ...c, index: i })).filter(c => c.active),
)
const canAddCol = computed(() => extraCols.some(c => !c.active))

// 行级判定：無到期日(dates 空)；點貨狀態用下面的 isMismatch()
//   isMismatch: 'not_counted'(未點) | 'under'(點不足/點一半) | 'over'(超點) | false(已點齊)
function hasNoDate(r) { return !(r.dates && r.dates.length) }

const filteredRows = computed(() => {
  const q = search.value.trim().toLowerCase()
  return rows.filter((r) => {
    if (q && !(
      (r.sku || '').toLowerCase().includes(q)
      || (r.barcode || '').toLowerCase().includes(q)
      || (r.name || '').toLowerCase().includes(q)
    )) return false
    if (filterCount.value !== 'all') {
      const m = isMismatch(r)
      if (filterCount.value === 'uncounted' && m !== 'not_counted') return false
      if (filterCount.value === 'under' && m !== 'under') return false
      if (filterCount.value === 'matched' && m !== false) return false
      if (filterCount.value === 'over' && m !== 'over') return false
    }
    // 只看 3PL 在售或近 6 個月有 3PL 銷量：套用後端的單件及 BOM 家族資格
    if (excludeNo3pl.value && refData.value && !refOf(r)?.has_tpl) return false
    if (filterExpiry.value === 'no_date' && !hasNoDate(r)) return false
    if (filterExpiry.value === 'has_date' && hasNoDate(r)) return false
    // 各仓位是否已填(>0)
    if (!whPass(filter3pl.value, parseInt(r.tpl) || 0)) return false
    if (!whPass(filterWs.value, parseInt(r.ws) || 0)) return false
    if (!whPass(filterSd4.value, calcSD4(r) || 0)) return false
    // 动态额外仓位列
    for (const c of activeExtraCols.value) {
      if (!whPass(extraFilterVal(c.index), parseInt(r.extra?.[c.index]?.qty) || 0)) return false
    }
    return true
  })
})

// 仓位筛选判定：mode = all / has(>0) / none(=0)
function whPass(mode, v) {
  if (mode === 'has') return v > 0
  if (mode === 'none') return !(v > 0)
  return true
}

// chip 上显示的数量（基于全部 rows，不受当前筛选影响）
const filterCounts = computed(() => {
  let uncounted = 0, under = 0, matched = 0, over = 0, noDate = 0, hasDate = 0
  let tplHas = 0, wsHas = 0, sd4Has = 0
  const extraHas = {}
  for (const c of activeExtraCols.value) extraHas[c.index] = 0
  for (const r of rows) {
    const m = isMismatch(r)
    if (m === 'not_counted') uncounted++
    else if (m === 'under') under++
    else if (m === 'over') over++
    else matched++
    if (hasNoDate(r)) noDate++; else hasDate++
    if ((parseInt(r.tpl) || 0) > 0) tplHas++
    if ((parseInt(r.ws) || 0) > 0) wsHas++
    if ((calcSD4(r) || 0) > 0) sd4Has++
    for (const c of activeExtraCols.value) {
      if ((parseInt(r.extra?.[c.index]?.qty) || 0) > 0) extraHas[c.index]++
    }
  }
  const n = rows.length
  return {
    total: n, uncounted, under, matched, over, noDate, hasDate,
    tplHas, tplNone: n - tplHas,
    wsHas, wsNone: n - wsHas,
    sd4Has, sd4None: n - sd4Has,
    extraHas,
  }
})

function calcSD4(r) {
  let used = (parseInt(r.tpl) || 0) + (parseInt(r.ws) || 0)
  extraCols.forEach((c, i) => {
    if (c.active) used += parseInt((r.extra && r.extra[i] && r.extra[i].qty) || 0) || 0
  })
  const comboUsed = (r.combos || []).reduce(
    (s, c) => s + (parseInt(c.tpl) || 0) * (c.multiplier || 1), 0,
  )
  return (r.qty || 0) - used - comboUsed
}

function calcTotalBoxes(r) {
  // 直接读后端 store=True compute 字段（purchase.order.line.wms_total_boxes）
  // 0 表示 box_qty 未填，UI 显示 '—'
  return r.total_boxes && r.total_boxes > 0 ? r.total_boxes : '—'
}

// 员工录入 box_qty 瞬间就显示总箱数（不等 save → 后端 recompute → 重 GET）
// box_qty 还没保存前后端 total_boxes 是旧值，前端 ceil 即时算更准
function liveTotalBoxes(r) {
  const b = parseInt(r.box_qty)
  if (!b || b <= 0) return '—'
  return Math.ceil((r.qty || 0) / b)
}

function calcTplBoxes(r) {
  const t = parseInt(r.tpl) || 0, b = parseInt(r.box_qty) || 0
  if (!t || !b) return ''
  return `(${parseFloat((t / b).toFixed(4))}箱)`
}

function sd4Class(v) {
  if (v < 0)  return 'bg-red-100 text-red-700'
  if (v === 0) return 'bg-green-100 text-green-700'
  return 'bg-gray-100 text-gray-700'
}

// Mismatch: counted 與 qty 不一致（未點/點不足/超點）
function isMismatch(r) {
  if (r.counted == null) return 'not_counted'
  if (r.counted < r.qty) return 'under'
  if (r.counted > r.qty) return 'over'
  return false
}

const mismatchSummary = computed(() => {
  let under = 0, notCounted = 0, over = 0
  rows.forEach(r => {
    const m = isMismatch(r)
    if (m === 'under') under++
    else if (m === 'not_counted') notCounted++
    else if (m === 'over') over++
  })
  return { under, notCounted, over, total: under + notCounted + over }
})

// 合计行
const footerStats = computed(() => {
  let tQ = 0, tCo = 0, tT = 0, tW = 0, tS = 0
  const tE = extraCols.map(() => 0)
  filteredRows.value.forEach(r => {
    tQ += r.qty || 0
    tCo += (r.counted == null ? 0 : r.counted)
    tT += parseInt(r.tpl) || 0
    ;(r.combos || []).forEach(c => { tT += (parseInt(c.tpl) || 0) * (c.multiplier || 1) })
    tW += parseInt(r.ws) || 0
    tS += calcSD4(r)
    extraCols.forEach((c, i) => {
      if (c.active) tE[i] += parseInt((r.extra && r.extra[i] && r.extra[i].qty) || 0) || 0
    })
  })
  return { tQ, tCo, tT, tW, tS, tE }
})

// ============================================================
// 加载 PO
// ============================================================
async function enterPO() {
  const v = poInput.value.trim()
  if (!v) { showToast('請輸入 PO 單號', 'warning'); return }
  loading.value = true
  try {
    const res = await poApi.getAllocation(v)
    // 换了 PO → 分貨參考回到預設（收起、不剔除）；同一張 PO 刷新 → 保留當前模式、重拉參考
    const samePO = res.po_name === currentPO.value && entered.value
    if (!samePO) resetRef()
    // 填充
    currentPO.value = res.po_name
    partnerName.value = res.partner_name || ''
    datePlanned.value = res.date_planned || ''
    poState.value = res.state
    rows.splice(0, rows.length,
      ...(res.rows || []).map(r => ({
        ...r,
        // 保证字段存在，避免 v-model 出错
        tpl:    r.tpl ?? '',
        ws:     r.ws ?? '',
        board:  r.board ?? '',
        extra:  Array.isArray(r.extra) && r.extra.length >= 2
                  ? r.extra
                  : [{ qty: 0 }, { qty: 0 }],
        combos: enrichCombos(r.combos, r.combo_options),
        dates:  Array.isArray(r.dates) ? r.dates : [],
      })),
    )
    const ec = res.extra_cols || []
    extraCols[0] = ec[0] || { name: '', active: false }
    extraCols[1] = ec[1] || { name: '', active: false }
    dirtyLineIds.clear()
    entered.value = true
    if (samePO && refData.value) loadRef()
  } catch (err) {
    if (err.handledByInterceptor) return
    const status = err.response?.status
    const data = err.response?.data || {}
    if (status === 404) {
      showToast(`❌ 找不到 PO「${v}」`, 'error')
    } else if (status === 422) {
      showToast(`⚠️ ${data.detail || `此 PO 狀態（${data.state}）不允許進入分配`}`, 'warning')
    } else if (status === 403) {
      showToast(`⚠️ ${data.detail || '此功能僅限內部員工'}`, 'error')
    } else {
      showToast(data.error || '載入失敗', 'error')
    }
  } finally {
    loading.value = false
  }
}

function backToEntry() {
  if (dirtyLineIds.size > 0
      && !confirm(`有 ${dirtyLineIds.size} 行未儲存的修改，確定離開？`)) {
    return
  }
  entered.value = false
  rows.splice(0, rows.length)
  dirtyLineIds.clear()
  resetRef()
}

// 顶部 🔄 刷新 — 重新拉数据，但保留用户当前的 dirty 输入会有冲突，
// 所以提示一下让用户确认
async function refreshData() {
  if (!entered.value) return
  if (dirtyLineIds.size > 0
      && !confirm(`有 ${dirtyLineIds.size} 行未儲存的修改，刷新會丟失。確定？`)) {
    return
  }
  poInput.value = currentPO.value
  await enterPO()
  showToast('✅ 已刷新', 'success')
}
const { refreshNow } = usePageRefresh(refreshData)

// ============================================================
// Dirty tracking — 把 row 的字段变化映射到 dirtyLineIds
// ============================================================
function markDirty(row) {
  if (row && row.po_line_id) dirtyLineIds.add(row.po_line_id)
}

// ============================================================
// 仓库 autocomplete
// ============================================================
function openWhAutocomplete(idx) {
  whAutocompleteIdx.value = idx
  searchWh(extraCols[idx].name)
}

function closeWhAutocomplete() {
  setTimeout(() => { whAutocompleteIdx.value = -1 }, 150)   // 给 click 留时间
}

function onWhInput(idx) {
  // 输入时 debounced 搜
  whAutocompleteIdx.value = idx
  if (whSearchTimer) clearTimeout(whSearchTimer)
  whSearchTimer = setTimeout(() => {
    searchWh(extraCols[idx].name)
  }, 200)
}

const FIXED_WH_CODES = new Set(['3PL', 'WS', 'SD4'])

async function searchWh(q) {
  try {
    const res = await poApi.searchWarehouses(q || '')
    const usedCodes = new Set(
      extraCols.filter(c => c.active && c.name).map(c => c.name)
    )
    whSuggestions.value = (res.warehouses || []).filter(
      w => !FIXED_WH_CODES.has(w.code) && !usedCodes.has(w.code)
    )
  } catch {
    whSuggestions.value = []
  }
}

function pickWh(idx, suggestion) {
  extraCols[idx].name = suggestion.code || suggestion.name
  whAutocompleteIdx.value = -1
}

// ============================================================
// Combo / extra cols
// ============================================================
function addCol() {
  const i = extraCols.findIndex(c => !c.active)
  if (i !== -1) extraCols[i].active = true
}

function rmCol(i) {
  extraCols[i].active = false
  // 清掉所有 row 的该 extra 列输入
  rows.forEach(r => {
    if (r.extra && r.extra[i]) {
      r.extra[i].qty = 0
      markDirty(r)
    }
  })
}

function toggleMenu(ri, btnEl) {
  if (openMenuIdx.value === ri) {
    openMenuIdx.value = null
    return
  }
  openMenuIdx.value = ri
  // nextTick 等 v-if 的 dropdown DOM 出来后（虽然 fixed 定位不依赖 DOM 已挂载，
  // 但保持惯例统一）。位置用按钮当前 rect 现算。
  if (btnEl) {
    nextTick(() => positionDropdown(btnEl))
  }
}

function positionDropdown(btnEl) {
  const rect = btnEl.getBoundingClientRect()
  const GAP = 4
  const PAD = 8

  // 水平：dropdown 右边缘对齐到按钮右边缘（跟原 right-2 视觉一致）
  // 视口边界夹住，避免超出右边
  let left = rect.right - DROPDOWN_W
  if (left < PAD) left = PAD
  if (left + DROPDOWN_W > window.innerWidth - PAD) {
    left = window.innerWidth - DROPDOWN_W - PAD
  }

  // 垂直：默认按钮下方；下方空间不够就翻到上方
  const spaceBelow = window.innerHeight - rect.bottom - PAD
  let top
  if (spaceBelow >= DROPDOWN_H) {
    top = rect.bottom + GAP
    dropdownPlacement.value = 'below'
  } else if (rect.top - PAD >= DROPDOWN_H) {
    top = rect.top - DROPDOWN_H - GAP
    dropdownPlacement.value = 'above'
  } else {
    // 上下都不够（小窗口）— 取较大那侧 + 让浏览器在 dropdown 内部 scroll
    if (spaceBelow >= rect.top - PAD) {
      top = rect.bottom + GAP
      dropdownPlacement.value = 'below'
    } else {
      top = PAD
      dropdownPlacement.value = 'above'
    }
  }

  dropdownPos.value = { top, left }
}

// ============================================================
// combo 菜单关闭事件 — 仅在 open 时挂监听，避免空跑
// ============================================================
function onMenuScroll() { openMenuIdx.value = null }
function onMenuResize() { openMenuIdx.value = null }
function onMenuEsc(e) { if (e.key === 'Escape') openMenuIdx.value = null }
function onMenuOutsideClick(e) {
  // 点击在按钮自身或 dropdown 内部 → 不关
  const target = e.target
  if (!target || !target.closest) return
  if (target.closest('[data-combo-trigger]') || target.closest('[data-combo-dropdown]')) return
  openMenuIdx.value = null
}

watch(openMenuIdx, (val) => {
  if (val != null) {
    // capture=true 才能监听到内部 scroll 容器（默认 bubbling 不冒泡 scroll 事件）
    window.addEventListener('scroll', onMenuScroll, true)
    window.addEventListener('resize', onMenuResize)
    window.addEventListener('keydown', onMenuEsc)
    window.addEventListener('mousedown', onMenuOutsideClick)
  } else {
    window.removeEventListener('scroll', onMenuScroll, true)
    window.removeEventListener('resize', onMenuResize)
    window.removeEventListener('keydown', onMenuEsc)
    window.removeEventListener('mousedown', onMenuOutsideClick)
  }
})

function addCombo(ri, opt) {
  const r = rows[ri]
  if (r.combos.some(c => c.sku === opt.sku)) return
  r.combos.push({
    suffix: opt.suffix,
    multiplier: opt.multiplier,
    label: opt.label,
    sku: opt.sku,
    name: opt.name,
    tpl: '',
  })
  markDirty(r)
  openMenuIdx.value = null
}

function rmCombo(ri, ci) {
  rows[ri].combos.splice(ci, 1)
  markDirty(rows[ri])
}

function comboHas(ri, sku) {
  return rows[ri].combos.some(c => c.sku === sku)
}

// combo 保存时后端只存 sku/suffix/multiplier/tpl（不含 name/label）——
// 加载回来后按 sku 从该行的 combo_options（mrp.bom 反查，含 name/label）补全显示名，
// 否则子行 Name 列空白。name 始终以 BOM 为准，比持久化更可靠。
function enrichCombos(combos, comboOptions) {
  const opts = comboOptions || []
  return (Array.isArray(combos) ? combos : []).map((cb) => {
    if (cb.name) return cb
    const o = opts.find((x) => x.sku === cb.sku)
    return o ? { ...cb, name: o.name, label: cb.label || o.label, suffix: cb.suffix ?? o.suffix } : cb
  })
}

// 有效期 — 點貨錄入的 8 位字符串（YYYYMMDD），分配頁只讀顯示
function fmtDate(s) {
  s = String(s || '')
  return s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : s
}
function fmtDates(arr) {
  return (Array.isArray(arr) ? arr : []).map(fmtDate).join(', ')
}

// 筛选 chip 样式
function chipCls(active) {
  return active
    ? 'px-2 py-0.5 rounded-md border-0 cursor-pointer font-semibold bg-blue-600 text-white'
    : 'px-2 py-0.5 rounded-md border border-gray-300 cursor-pointer bg-white text-gray-600 hover:bg-gray-50'
}

// ============================================================
// 保存（增量 + 行级乐观锁）
// ============================================================
async function saveData() {
  if (saving.value) return
  if (dirtyLineIds.size === 0) {
    showToast('沒有需要儲存的修改', 'warning')
    return
  }
  saving.value = true
  try {
    // 收集 dirty rows
    const dirtyRows = rows
      .filter(r => dirtyLineIds.has(r.po_line_id))
      .map(r => ({
        po_line_id: r.po_line_id,
        tpl: parseInt(r.tpl) || 0,
        ws:  parseInt(r.ws) || 0,
        extra: (r.extra || []).map(e => ({ qty: parseInt(e.qty) || 0 })),
        combos: (r.combos || []).map(c => ({
          sku: c.sku,
          suffix: c.suffix,
          multiplier: c.multiplier,
          tpl: parseInt(c.tpl) || 0,
        })),
        box_qty: parseInt(r.box_qty) || 0,
        remarks: (r.remarks || '').trim(),
        _last_modified_at: r.last_modified_at,
      }))

    const payload = {
      rows: dirtyRows,
      extra_cols: extraCols.map(c => ({ name: c.name, active: c.active })),
    }

    const res = await poApi.saveAllocation(currentPO.value, payload)

    // 200 ok
    if (res.ok) {
      // 移除已保存的 dirty 标记 + 把行的 last_modified_at 同步到服务器最新
      // （否则员工保存后立即再改同一行 → 第二次 save 会跟"自己刚保存的版本"冲突）
      const newTs = res.server_time
      ;(res.saved || []).forEach(id => {
        dirtyLineIds.delete(id)
        const row = rows.find(r => r.po_line_id === id)
        if (row && newTs) row.last_modified_at = newTs
      })
      const n = (res.saved || []).length
      showToast(`✅ 已儲存 ${n} 行`, 'success')
    } else {
      // 207 冲突会走到这（axios 默认把 207 当 success → resolve，不抛错）：
      // 别人改过同一行导致乐观锁冲突。提示用户刷新。
      showToast('儲存回應異常,可能其他用戶已修改。請刷新畫面', 'error')
    }
  } catch (err) {
    if (err.handledByInterceptor) {
      saving.value = false
      return
    }
    const status = err.response?.status
    const data = err.response?.data || {}
    // 207 — 部分冲突
    if (status === 207) {
      ;(data.saved || []).forEach(id => dirtyLineIds.delete(id))
      conflictModal.conflicts = data.conflicts || []
      conflictModal.resolutions = {}
      data.conflicts.forEach(c => {
        conflictModal.resolutions[c.po_line_id] = 'keep'   // 默认保留我的
      })
      conflictModal.open = true
      showToast(
        `⚠️ ${data.conflicts.length} 行有衝突，已保存 ${(data.saved || []).length} 行`,
        'warning',
      )
    } else if (status === 403) {
      showToast(data.detail || '無權限儲存', 'error')
    } else if (status === 404) {
      showToast('PO 不存在（可能已被刪除）', 'error')
    } else if (status === 422) {
      showToast(data.detail || '此 PO 狀態不允許儲存', 'warning')
    } else {
      showToast(data.error || '儲存失敗', 'error')
    }
  } finally {
    saving.value = false
  }
}

// ============================================================
// 冲突 modal — 用户选 keep/accept 后再次提交
// ============================================================
function pickResolution(poLineId, choice) {
  conflictModal.resolutions[poLineId] = choice
}

async function applyResolutions() {
  if (saving.value) return
  // 把选 'accept' 的：用 server_data 覆盖到 row + 移除 dirty
  // 把选 'keep' 的：保留我的输入，重新更新 row 的 _last_modified_at 为服务器最新时间，再 save
  const acceptIds = []
  const keepRows = []
  for (const c of conflictModal.conflicts) {
    const choice = conflictModal.resolutions[c.po_line_id]
    const row = rows.find(r => r.po_line_id === c.po_line_id)
    if (!row) continue
    if (choice === 'accept') {
      // 接受服务器版本（含 remarks）
      Object.assign(row, {
        tpl:    c.server_data.tpl ?? '',
        ws:     c.server_data.ws ?? '',
        extra:  Array.isArray(c.server_data.extra) && c.server_data.extra.length >= 2
                  ? c.server_data.extra
                  : [{ qty: 0 }, { qty: 0}],
        combos: enrichCombos(c.server_data.combos, row.combo_options),
        remarks: c.server_remarks || '',
        board: c.server_board || '',
        last_modified_at: c.modified_at,
      })
      dirtyLineIds.delete(c.po_line_id)
      acceptIds.push(c.po_line_id)
    } else {
      // 保留我的 — 把 last_modified_at 更新为服务器最新值（让下次提交不再撞）
      row.last_modified_at = c.modified_at
      keepRows.push({
        po_line_id: row.po_line_id,
        tpl: parseInt(row.tpl) || 0,
        ws:  parseInt(row.ws) || 0,
        extra: (row.extra || []).map(e => ({ qty: parseInt(e.qty) || 0 })),
        combos: (row.combos || []).map(cc => ({
          sku: cc.sku, suffix: cc.suffix, multiplier: cc.multiplier,
          tpl: parseInt(cc.tpl) || 0,
        })),
        remarks: (row.remarks || '').trim(),
        _last_modified_at: row.last_modified_at,
      })
    }
  }

  conflictModal.open = false
  conflictModal.conflicts = []
  conflictModal.resolutions = {}

  if (keepRows.length === 0) {
    if (acceptIds.length) showToast(`已採用 ${acceptIds.length} 行的伺服器版本`, 'success')
    return
  }

  // 重新提交"保留我的"那些行
  saving.value = true
  try {
    const res = await poApi.saveAllocation(currentPO.value, { rows: keepRows })
    if (res.ok) {
      const newTs = res.server_time
      ;(res.saved || []).forEach(id => {
        dirtyLineIds.delete(id)
        const row = rows.find(r => r.po_line_id === id)
        if (row && newTs) row.last_modified_at = newTs
      })
      showToast(`✅ 已覆蓋儲存 ${(res.saved || []).length} 行`, 'success')
    }
  } catch (err) {
    if (err.handledByInterceptor) return
    const status = err.response?.status
    if (status === 207) {
      // 又冲突 — 极少见，提示重试
      showToast('⚠️ 數據又被改了，請刷新後重試', 'error')
    } else {
      showToast(err.response?.data?.error || '儲存失敗', 'error')
    }
  } finally {
    saving.value = false
  }
}

function cancelConflictModal() {
  conflictModal.open = false
  conflictModal.conflicts = []
  conflictModal.resolutions = {}
}

// ============================================================
// 导出 Excel — 前端用 xlsx 库即时生成下载
// ============================================================
// 文件结构：
//   顶部 metadata：PO 號 / 供應商 / 計劃日期
//   表头：跟 UI 表格一致（不含"操作"列）
//   数据行：每个商品一主行 + 每个 combo 子行（缩进 ↳ 标记）
//   底部：合計行
function exportExcel() {
  if (!entered.value || rows.length === 0) {
    showToast('沒有資料可匯出', 'warning')
    return
  }

  // 取当前激活的额外列名（按显示顺序）
  const extraColIdxs = activeExtraCols.value.map(c => c.index)
  const extraColNames = extraColIdxs.map(i => extraCols[i].name || '額外仓')

  // 表头
  const header = [
    '總數', '現點', '箱入', '總箱數',
    'Remarks', '板', 'Barcode', 'SKU', 'Name', '有效期',
    'WS', '3PL', 'SD4',
    ...extraColNames,
  ]

  // 数据行
  const dataRows = []
  rows.forEach(r => {
    // 主行
    dataRows.push([
      r.qty || 0,
      r.counted == null ? '' : r.counted,
      r.box_qty || '',
      r.total_boxes || '',
      r.remarks || '',
      r.board || '',
      r.barcode || '',
      r.sku || '',
      r.name || '',
      fmtDates(r.dates),
      parseInt(r.ws) || 0,
      parseInt(r.tpl) || 0,
      calcSD4(r),
      ...extraColIdxs.map(i => parseInt(r.extra?.[i]?.qty) || 0),
    ])
    // combo 子行（缩进 + 只填 3PL）
    ;(r.combos || []).forEach(c => {
      dataRows.push([
        '', '', '', '',                      // 总数/现点/箱入/总箱数 空
        '', '', '',                          // Remarks/板/Barcode 空
        `↳ ${c.sku}`,                        // SKU 缩进
        `${c.name || ''} ${c.label || ''}`.trim(),
        '',                                  // 有效期 空
        '',                                  // WS 空
        parseInt(c.tpl) || 0,                // 3PL
        '',                                  // SD4 空
        ...extraColIdxs.map(() => ''),
      ])
    })
  })

  // 合计行
  const fs = footerStats.value
  const footerRow = [
    fs.tQ, fs.tCo,
    '', '', '', '', '',
    '合計', '', '',
    fs.tW, fs.tT, fs.tS,
    ...extraColIdxs.map(i => fs.tE[i] || 0),
  ]

  // 顶部 metadata
  const sheetData = [
    ['PO 號', currentPO.value],
    ['供應商', partnerName.value || '—'],
    ['計劃日期', datePlanned.value || '—'],
    [],   // 空行分隔
    header,
    ...dataRows,
    [],   // 空行
    footerRow,
  ]

  const ws = XLSX.utils.aoa_to_sheet(sheetData)

  // 列宽（粗略给点空间，让默认显示更友好）
  ws['!cols'] = [
    { wch: 8 },   // 總數
    { wch: 8 },   // 現點
    { wch: 6 },   // 箱入
    { wch: 8 },   // 總箱數
    { wch: 12 },  // Remarks
    { wch: 8 },   // 板
    { wch: 16 },  // Barcode
    { wch: 14 },  // SKU
    { wch: 32 },  // Name
    { wch: 14 },  // 有效期
    { wch: 8 },   // WS
    { wch: 8 },   // 3PL
    { wch: 8 },   // SD4
    ...extraColIdxs.map(() => ({ wch: 10 })),
  ]

  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, '收貨分配')

  // 文件名：分配_PO12345_YYYYMMDD_HHMM.xlsx
  const now = new Date()
  const pad = n => String(n).padStart(2, '0')
  const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`
  const filename = `分配_${currentPO.value}_${ts}.xlsx`

  XLSX.writeFile(wb, filename)
  showToast(`✅ 已匯出 ${rows.length} 行`, 'success')
}

function rowIndex(row) { return rows.indexOf(row) }

// ============================================================
// 路由 / 浏览器离开守卫 — dirty 时拦下让员工确认
// ============================================================
// 3 个层次：
//   1. backToEntry()   — 页面内返回按钮（已经做过 confirm）
//   2. onBeforeRouteLeave  — Vue Router 切别的页面时拦
//   3. window.beforeunload — 关浏览器 tab / 刷新页面时拦
//
// 浏览器 beforeunload 不能自定义文案（出于安全/防钓鱼），只能弹标准
// "確定要離開？資料未儲存可能丟失" 的 native 对话框

function hasDirty() {
  return entered.value && dirtyLineIds.size > 0
}

onBeforeRouteLeave((to, from, next) => {
  if (hasDirty() && !confirm(`有 ${dirtyLineIds.size} 行未儲存的修改，離開將丟失。確定？`)) {
    next(false)
  } else {
    next()
  }
})

function _onBeforeUnload(e) {
  if (!hasDirty()) return
  // 大多数现代浏览器忽略自定义 returnValue 文案，只看是否阻止默认事件
  e.preventDefault()
  e.returnValue = ''
}

onMounted(() => {
  window.addEventListener('beforeunload', _onBeforeUnload)
})
onBeforeUnmount(() => {
  window.removeEventListener('beforeunload', _onBeforeUnload)
  window.removeEventListener('scroll', onMenuScroll, true)
  window.removeEventListener('resize', onMenuResize)
  window.removeEventListener('keydown', onMenuEsc)
  window.removeEventListener('mousedown', onMenuOutsideClick)
  // 列宽拖动可能正在进行 — 兜底清掉监听
  window.removeEventListener('mousemove', _onColResizeMove)
  window.removeEventListener('mouseup', _onColResizeUp)
})

// 深鏈接 — 從 Dashboard 或 Odoo 跳過來時 ?po=P00007 自動載入
const _route = useRoute()
const _router = useRouter()

async function _autoLoadFromQuery() {
  const poName = (_route.query?.po || '').toString().trim()
  if (!poName) return
  if (currentPO.value === poName) return
  poInput.value = poName
  _router.replace({ name: _route.name, query: {} })
  await enterPO()
}

onMounted(_autoLoadFromQuery)
onActivated(_autoLoadFromQuery)
</script>

<template>
  <!-- ===== 入口 ===== -->
  <div v-if="!entered" class="m3b-entry h-full p-4">
    <div class="bg-white rounded-2xl shadow-lg border border-gray-200 w-full max-w-sm overflow-hidden">
      <div class="px-6 sm:px-8 pt-6 sm:pt-8 pb-5 text-center">
        <div class="text-4xl sm:text-5xl mb-3">📦</div>
        <h1 class="text-lg sm:text-xl font-bold">收貨分配系統</h1>
        <p class="text-xs text-slate-400 mt-1">Receiving &amp; Distribution</p>
      </div>
      <div class="px-6 sm:px-8 pb-6 sm:pb-8">
        <label class="block text-xs font-semibold text-slate-500 mb-1.5">PO Number</label>
        <input
          v-model="poInput"
          @keydown.enter="enterPO"
          class="g-input w-full text-center font-semibold font-mono mb-3"
          style="font-size:16px;"
          placeholder="輸入 PO 單號"
          autocomplete="off"
          :disabled="loading"
        />
        <button class="g-btn g-btn-blue w-full" style="padding:12px;"
                :disabled="loading" @click="enterPO">
          {{ loading ? '載入中…' : '進入' }}
        </button>
      </div>
    </div>
  </div>

  <!-- ===== 主表 ===== -->
  <div v-else class="m3b flex flex-col h-full overflow-hidden">
    <!-- 顶部栏 -->
    <div class="bg-white border-b border-gray-200 px-3 sm:px-5 py-3 sm:py-3.5 flex-shrink-0">
      <div class="flex items-center justify-between flex-wrap gap-2.5">
        <div class="flex items-center gap-2 sm:gap-2.5 flex-wrap min-w-0">
          <button class="bg-transparent border-0 cursor-pointer text-slate-400 text-xl flex-shrink-0" @click="backToEntry" aria-label="返回">‹</button>
          <h1 class="text-sm sm:text-base font-bold">收貨分配</h1>
          <span class="text-[11px] font-bold py-0.5 px-2 sm:px-2.5 rounded-md whitespace-nowrap" style="background:#dbeafe;color:#1d4ed8;">
            PO: {{ currentPO }}
          </span>
          <span class="text-xs text-slate-400 whitespace-nowrap">共 {{ rows.length }} 項</span>
          <span v-if="dirtyLineIds.size" class="text-[11px] font-bold px-2 py-0.5 rounded whitespace-nowrap"
                style="background:#fef3c7;color:#92400e;">
            ● {{ dirtyLineIds.size }} 行未儲存
          </span>
        </div>
        <div class="flex items-center gap-2 w-full sm:w-auto">
          <input
            v-model="search"
            class="flex-1 min-w-0 sm:flex-none sm:w-52 px-3 py-1.5 text-xs border border-gray-300 rounded-lg outline-none"
            placeholder="搜尋 SKU / 名稱"
          />
          <RefreshButton :on-refresh="refreshNow" />
          <button class="bg-emerald-600 text-white text-xs font-semibold px-3 sm:px-4 py-1.5 rounded-lg border-0 cursor-pointer flex-shrink-0" @click="exportExcel">
            <span class="sm:hidden">⬇</span><span class="hidden sm:inline">⬇ 匯出</span>
          </button>
          <button class="bg-blue-600 text-white text-xs font-semibold px-3 sm:px-4 py-1.5 rounded-lg border-0 cursor-pointer flex-shrink-0 disabled:opacity-50"
                  :disabled="saving" @click="saveData">
            <span class="sm:hidden">{{ saving ? '⏳' : '💾' }}</span>
            <span class="hidden sm:inline">{{ saving ? '⏳ 儲存中…' : '💾 儲存' }}</span>
          </button>
        </div>
      </div>
    </div>

    <!-- Mismatch banner -->
    <div v-if="mismatchSummary.total > 0" class="mx-3 sm:mx-4 mt-2 px-4 py-2.5 rounded-lg bg-yellow-50 border border-yellow-200 flex items-center gap-3 text-sm flex-shrink-0">
      <span class="text-yellow-600 text-base flex-shrink-0">⚠️</span>
      <div class="text-yellow-800">
        <span class="font-semibold">{{ mismatchSummary.total }} 行點貨差異</span>
        <span class="text-yellow-600 text-xs ml-2">
          <template v-if="mismatchSummary.under > 0">點不足 {{ mismatchSummary.under }}</template>
          <template v-if="mismatchSummary.under > 0 && mismatchSummary.notCounted > 0"> · </template>
          <template v-if="mismatchSummary.notCounted > 0">未點貨 {{ mismatchSummary.notCounted }}</template>
          <template v-if="(mismatchSummary.under > 0 || mismatchSummary.notCounted > 0) && mismatchSummary.over > 0"> · </template>
          <template v-if="mismatchSummary.over > 0">超點 {{ mismatchSummary.over }}</template>
        </span>
        <span class="text-yellow-500 text-xs ml-2">— 生成 TR 時將跳過點不足/未點行</span>
      </div>
    </div>

    <!-- 筛选条：點貨狀態 + 有效期 -->
    <div class="mx-3 sm:mx-4 mt-2 flex items-center gap-x-4 gap-y-1.5 flex-wrap text-[11px] flex-shrink-0">
      <!-- 分貨參考（v5）：預設收起；剔除是獨立開關 -->
      <div class="flex items-center gap-2">
        <button class="px-2.5 py-1 rounded-md border text-[11px] font-semibold cursor-pointer"
                :class="refOpen ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-blue-700 border-blue-300 hover:bg-blue-50'"
                @click="toggleRef">分貨參考：{{ refOpen ? '收起' : '展開' }}</button>
        <label class="flex items-center gap-1 cursor-pointer select-none text-gray-600">
          <input v-model="excludeNo3pl" type="checkbox" class="accent-blue-600 cursor-pointer" />
          只看 3PL 在售或近 6 個月有 3PL 銷量
        </label>
        <span v-if="refLoading" class="text-blue-500">載入參考中…</span>
        <span v-else-if="excludeNo3pl && refData" class="text-gray-500">原PO {{ rows.length }}行｜顯示 {{ filteredRows.length }}行</span>
      </div>
      <div class="flex items-center gap-1.5">
        <span class="text-gray-400 font-semibold">點貨</span>
        <button :class="chipCls(filterCount==='all')" @click="filterCount='all'">全部 {{ filterCounts.total }}</button>
        <button :class="chipCls(filterCount==='uncounted')" @click="filterCount='uncounted'">未點貨 {{ filterCounts.uncounted }}</button>
        <button :class="chipCls(filterCount==='under')" @click="filterCount='under'">點不足 {{ filterCounts.under }}</button>
        <button :class="chipCls(filterCount==='matched')" @click="filterCount='matched'">已點齊 {{ filterCounts.matched }}</button>
        <button v-if="filterCounts.over > 0" :class="chipCls(filterCount==='over')" @click="filterCount='over'">超點 {{ filterCounts.over }}</button>
      </div>
      <div class="flex items-center gap-1.5">
        <span class="text-gray-400 font-semibold">有效期</span>
        <button :class="chipCls(filterExpiry==='all')" @click="filterExpiry='all'">全部</button>
        <button :class="chipCls(filterExpiry==='no_date')" @click="filterExpiry='no_date'">無到期日 {{ filterCounts.noDate }}</button>
        <button :class="chipCls(filterExpiry==='has_date')" @click="filterExpiry='has_date'">有到期日 {{ filterCounts.hasDate }}</button>
      </div>
      <div class="flex items-center gap-1.5">
        <span class="font-semibold" style="color:#065f46;">WS</span>
        <button :class="chipCls(filterWs==='all')" @click="filterWs='all'">全部</button>
        <button :class="chipCls(filterWs==='has')" @click="filterWs='has'">有 {{ filterCounts.wsHas }}</button>
        <button :class="chipCls(filterWs==='none')" @click="filterWs='none'">無 {{ filterCounts.wsNone }}</button>
      </div>
      <div class="flex items-center gap-1.5">
        <span class="font-semibold" style="color:#1d4ed8;">3PL</span>
        <button :class="chipCls(filter3pl==='all')" @click="filter3pl='all'">全部</button>
        <button :class="chipCls(filter3pl==='has')" @click="filter3pl='has'">有 {{ filterCounts.tplHas }}</button>
        <button :class="chipCls(filter3pl==='none')" @click="filter3pl='none'">無 {{ filterCounts.tplNone }}</button>
      </div>
      <div class="flex items-center gap-1.5">
        <span class="font-semibold" style="color:#7c3aed;">SD4</span>
        <button :class="chipCls(filterSd4==='all')" @click="filterSd4='all'">全部</button>
        <button :class="chipCls(filterSd4==='has')" @click="filterSd4='has'">有 {{ filterCounts.sd4Has }}</button>
        <button :class="chipCls(filterSd4==='none')" @click="filterSd4='none'">無 {{ filterCounts.sd4None }}</button>
      </div>
      <!-- 动态额外仓位列：加了哪列就自动出哪列的筛选 -->
      <div v-for="c in activeExtraCols" :key="'f' + c.index" class="flex items-center gap-1.5">
        <span class="font-semibold" style="color:#92400e;">{{ c.name || '額外倉' }}</span>
        <button :class="chipCls(extraFilterVal(c.index)==='all')" @click="setExtraFilter(c.index,'all')">全部</button>
        <button :class="chipCls(extraFilterVal(c.index)==='has')" @click="setExtraFilter(c.index,'has')">有 {{ filterCounts.extraHas[c.index] || 0 }}</button>
        <button :class="chipCls(extraFilterVal(c.index)==='none')" @click="setExtraFilter(c.index,'none')">無 {{ filterCounts.total - (filterCounts.extraHas[c.index] || 0) }}</button>
      </div>
      <span v-if="anyFilterActive" class="text-gray-500">顯示 {{ filteredRows.length }} 行</span>
    </div>

    <!-- 表格 -->
    <div class="flex-1 overflow-auto p-3 sm:p-4">
      <div class="bg-white rounded-xl border border-gray-200 overflow-hidden">
        <div class="overflow-auto" style="max-height: calc(100vh - 220px); min-height: 220px;">
          <table class="w-full text-left text-xs border-collapse" style="table-layout:fixed;">
            <thead class="sticky top-0 z-10">
              <tr class="border-b-2 border-gray-200" style="background:#f9fafb;">
                <th class="px-2.5 py-2 text-center text-[11px] font-semibold text-gray-500 relative" :style="{ width: colWidths.qty + 'px' }">總數<span class="col-resize-handle" @mousedown="startColResize('qty', $event)"></span></th>
                <th class="px-2.5 py-2 text-center text-[11px] relative" :style="{ width: colWidths.counted + 'px' }" style="color:#0d9488;background:#f0fdfa;">現點<span class="col-resize-handle" @mousedown="startColResize('counted', $event)"></span></th>
                <th class="px-2.5 py-2 text-center text-[11px] text-gray-500 relative" :style="{ width: colWidths.box + 'px' }">箱入<span class="col-resize-handle" @mousedown="startColResize('box', $event)"></span></th>
                <th class="px-2.5 py-2 text-center text-[11px] text-gray-500 relative" :style="{ width: colWidths.totalBox + 'px' }">總箱數<span class="col-resize-handle" @mousedown="startColResize('totalBox', $event)"></span></th>
                <th class="px-2.5 py-2 text-[11px] text-gray-500 relative" :style="{ width: cw('remarks') + 'px' }">Remarks<span class="col-resize-handle" @mousedown="startColResize('remarks', $event)"></span></th>
                <th class="px-2.5 py-2 text-[11px] text-gray-500 relative" :style="{ width: cw('board') + 'px' }">板<span class="col-resize-handle" @mousedown="startColResize('board', $event)"></span></th>
                <th class="px-2.5 py-2 text-[11px] text-gray-500 relative" :style="{ width: cw('barcode') + 'px' }">Barcode<span class="col-resize-handle" @mousedown="startColResize('barcode', $event)"></span></th>
                <th class="px-2.5 py-2 text-[11px] text-gray-500 relative" :style="{ width: colWidths.sku + 'px' }">SKU<span class="col-resize-handle" @mousedown="startColResize('sku', $event)"></span></th>
                <th class="px-2.5 py-2 text-[11px] text-gray-500 relative" :style="{ width: cw('name') + 'px' }">Name<span class="col-resize-handle" @mousedown="startColResize('name', $event)"></span></th>
                <th class="px-2.5 py-2 text-[11px] text-gray-500 relative" :style="{ width: cw('dates') + 'px' }">{{ refOpen ? '本批有效期' : '有效期' }}<span class="col-resize-handle" @mousedown="startColResize('dates', $event)"></span></th>
                <th class="px-2.5 py-2 text-center text-[11px] relative" :style="{ width: colWidths.ws + 'px' }" style="color:#065f46;background:#ecfdf5;">WS<span class="col-resize-handle" @mousedown="startColResize('ws', $event)"></span></th>
                <template v-if="refOpen">
                  <th class="px-1.5 py-2 text-center text-[11px]" :style="{ width: REF_W.sales + 'px' }" style="color:#1d4ed8;background:#eff6ff;" title="3PL 近28天（截至昨日）實際 sales，按BOM折單件合計（只作參考）">3PL<br>單件sales<div class="text-[9px] font-normal opacity-70">折單件</div></th>
                  <th class="px-1.5 py-2 text-center text-[11px]" :style="{ width: REF_W.incl + 'px' }" style="color:#1d4ed8;background:#eff6ff;" title="家族合計，按BOM折單件（只作參考）">3PL<br>含待入<div class="text-[9px] font-normal opacity-70">折單件</div></th>
                  <th class="px-1.5 py-2 text-center text-[11px]" :style="{ width: REF_W.exp + 'px' }" style="color:#1d4ed8;background:#eff6ff;" title="3PL 現有庫存最早到期日（不含本批貨／待入貨）">3PL<br>到期日</th>
                </template>
                <th class="px-2.5 py-2 text-center text-[11px] relative" :style="{ width: (refOpen ? REF_W.alloc : colWidths.tpl) + 'px' }" style="color:#1d4ed8;background:#eff6ff;"><template v-if="refOpen">3PL<br>分配</template><template v-else>3PL<span class="col-resize-handle" @mousedown="startColResize('tpl', $event)"></span></template></th>
                <template v-if="refOpen">
                  <th class="px-1.5 py-2 text-center text-[11px]" :style="{ width: REF_W.gap3 + 'px' }" style="color:#1d4ed8;background:#eff6ff;" title="每個在 3PL 售賣的單個 / bundle 各自判斷（原單位）：含待入 + 本次分配 − 需求；任一不足即標紅">3PL 餘缺<br>(逐SKU)</th>
                  <th class="px-1.5 py-2 text-center text-[11px]" :style="{ width: REF_W.dem + 'px' }" style="color:#5b21b6;background:#f5f3ff;" title="各來源「3個完整月＋當月」實際sales ÷ 有效有貨日 × 30，按BOM折單件合計">SD4<br>需求</th>
                  <th class="px-1.5 py-2 text-center text-[11px]" :style="{ width: REF_W.incl + 'px' }" style="color:#5b21b6;background:#f5f3ff;">SD4<br>含待入</th>
                </template>
                <th class="px-2.5 py-2 text-center text-[11px] relative" :style="{ width: (refOpen ? REF_W.alloc : colWidths.sd4) + 'px' }" style="color:#5b21b6;background:#f5f3ff;"><template v-if="refOpen">SD4<br>分配</template><template v-else>SD4<span class="col-resize-handle" @mousedown="startColResize('sd4', $event)"></span></template></th>
                <th v-if="refOpen" class="px-1.5 py-2 text-center text-[11px]" :style="{ width: REF_W.gap4 + 'px' }" style="color:#5b21b6;background:#f5f3ff;" title="含待入 + 本次分配 − 需求（折單件合計）">SD4 餘缺<br>(合計)</th>
                <th v-for="c in activeExtraCols" :key="c.index" class="px-1.5 py-2 text-center relative" :style="{ width: EXTRA_COL_W + 'px' }" style="background:#fffbeb;">
                  <input
                    v-model="extraCols[c.index].name"
                    placeholder="倉位名"
                    class="w-20 px-1 py-px text-[10px] text-center border rounded font-bold"
                    style="border-color:#fbbf24;color:#92400e;"
                    @focus="openWhAutocomplete(c.index)"
                    @input="onWhInput(c.index)"
                    @blur="closeWhAutocomplete"
                  />
                  <button class="border-0 cursor-pointer text-gray-400 text-xs ml-0.5 bg-transparent" @click="rmCol(c.index)">✕</button>
                  <!-- Autocomplete 下拉建议 -->
                  <div v-if="whAutocompleteIdx === c.index && whSuggestions.length"
                       class="absolute top-full left-1/2 -translate-x-1/2 z-20 bg-white border border-gray-200 rounded-lg shadow-xl w-44 mt-1 max-h-60 overflow-auto">
                    <button v-for="w in whSuggestions" :key="w.id"
                            class="block w-full px-3 py-1.5 text-left text-[11px] border-0 cursor-pointer bg-white hover:bg-amber-50"
                            @mousedown.prevent="pickWh(c.index, w)">
                      <span class="font-bold text-amber-800">{{ w.code }}</span>
                      <span class="text-gray-500 ml-1.5">{{ w.name }}</span>
                    </button>
                  </div>
                </th>
                <th v-if="canAddCol" class="px-1.5 py-2 text-center" :style="{ width: ADDCOL_W + 'px' }">
                  <button class="w-6 h-6 rounded-md text-white border-0 cursor-pointer text-sm" style="background:#f59e0b;" @click="addCol">+</button>
                </th>
                <th class="px-2.5 py-2 text-center text-[11px] text-gray-500" :style="{ width: ACTION_W + 'px' }">操作</th>
              </tr>
            </thead>
            <tbody>
              <template v-for="row in filteredRows" :key="row.po_line_id">
                <tr class="border-b border-gray-100"
                    :class="isMismatch(row) ? 'bg-yellow-50' : dirtyLineIds.has(row.po_line_id) ? 'bg-amber-50/40' : ''">
                  <td class="px-2.5 py-2 text-center font-semibold">{{ row.qty }}</td>
                  <td class="px-2.5 py-2 text-center" style="background:rgba(240,253,250,.4);">
                    <span v-if="row.counted == null" class="text-gray-300 text-xs">—</span>
                    <span v-else class="text-xs font-bold" :class="row.counted === row.qty ? 'text-gray-800' : 'text-red-600'">
                      {{ row.counted }}
                    </span>
                  </td>
                  <td class="px-2.5 py-2 text-center">
                    <input
                      :value="row.box_qty || ''"
                      @input="(e) => { row.box_qty = parseInt(e.target.value) || 0; markDirty(row); }"
                      type="number"
                      min="0"
                      placeholder="—"
                      class="w-12 p-1 border rounded text-center text-xs"
                      style="border-color:#e5e7eb;"
                    />
                  </td>
                  <!-- 总箱数：前端只读显示 — 后端 store=True compute 字段（=ceil(qty/box_qty)）
                       但 box_qty 改了之后后端字段还没刷新（要 save 后才刷），所以前端在
                       display 时 fallback 用前端 ceil 即时计算，让员工录入瞬间就看到 -->
                  <td class="px-2.5 py-2 text-center text-xs font-semibold" :class="liveTotalBoxes(row) === '—' ? 'text-gray-300' : 'text-gray-700'">{{ liveTotalBoxes(row) }}</td>
                  <td class="px-2.5 py-2">
                    <!-- Remarks 可编辑 — 分配人员手填，M3a 点货员只读看到 -->
                    <input
                      v-model="row.remarks"
                      @input="markDirty(row)"
                      type="text"
                      maxlength="200"
                      placeholder="—"
                      class="w-full min-w-[120px] px-2 py-1 border rounded text-xs"
                      style="border-color:#e5e7eb;"
                    />
                  </td>
                  <td class="px-2.5 py-2 text-xs" style="color:#92400e;">
                    <!-- 板 只读 — 由 M3a 点货人填写,分货人只看(提醒货在哪) -->
                    <span v-if="row.board" class="font-semibold">{{ row.board }}</span>
                    <span v-else class="text-gray-300">—</span>
                  </td>
                  <td class="px-2.5 py-2 font-mono text-[11px] text-gray-500">{{ row.barcode }}</td>
                  <td class="px-2.5 py-2 font-mono text-[11px] font-bold">{{ row.sku }}
                    <span v-if="refOf(row)?.former_tpl?.length" class="past-tpl" :title="formerTitle(refOf(row).former_tpl)">曾售 3PL · {{ refOf(row).former_tpl.join('、') }}</span>
                    <span v-if="Object.keys(refOf(row)?.former_kits || {}).length" class="past-tpl"
                          :title="Object.entries(refOf(row).former_kits).map(([sku, stores]) => sku + ' · ' + formerTitle(stores)).join('；')">組合裝曾售 3PL</span>
                  </td>
                  <td class="px-2.5 py-2 text-xs truncate" :title="row.name">{{ row.name }}</td>
                  <!-- 有效期 — 點貨錄入，分配只讀 -->
                  <td class="px-2.5 py-2 text-[11px]" :class="(row.dates && row.dates.length) ? 'text-gray-600' : 'text-gray-300'" :title="fmtDates(row.dates)">
                    <span v-if="row.dates && row.dates.length">{{ fmtDates(row.dates) }}</span>
                    <span v-else>—</span>
                  </td>

                  <!-- WS — 显示空 + 内部 0:值为 0 时框内留空免得员工删,save/export 走 row.ws (仍是数字 0) -->
                  <td class="px-1.5 py-2 text-center" style="background:rgba(236,253,245,.4);">
                    <input
                      :value="row.ws || ''"
                      @input="(e) => { row.ws = parseInt(e.target.value) || 0; markDirty(row); }"
                      type="number"
                      min="0"
                      placeholder="0"
                      class="w-14 p-1 border rounded text-center text-xs font-semibold"
                      style="border-color:#a7f3d0;"
                    />
                  </td>

                  <!-- 分貨參考：3PL 單件sales / 含待入 / 到期日 -->
                  <template v-if="refOpen">
                    <td class="px-1.5 py-2 text-center text-xs" style="background:rgba(239,246,255,.4);">
                      <span v-if="!refOf(row)" class="text-gray-300">{{ refLoading ? '…' : '' }}</span>
                      <span v-else-if="!refOf(row).tpl.sources.length" class="text-gray-300">-</span>
                      <span v-else class="cursor-help" :class="refOf(row).has_bundle ? 'font-bold text-blue-600' : 'font-semibold text-gray-700'"
                            :title="tplSalesTitle(row)">{{ fmtN(refOf(row).tpl.sales_folded) }}</span>
                    </td>
                    <td class="px-1.5 py-2 text-center text-xs cursor-help" style="background:rgba(239,246,255,.4);" :title="refOf(row) ? stockTitle(refOf(row).tpl.stock_folded, '件', true) : ''">
                      <span v-if="refOf(row) && refOf(row).tpl.sources.length" class="text-gray-700">{{ fmtN(refOf(row).tpl.stock_folded.total) }}</span>
                      <span v-else-if="refOf(row)" class="text-gray-300">-</span>
                    </td>
                    <td class="px-1.5 py-2 text-center text-[11px]" style="background:rgba(239,246,255,.4);">
                      <template v-if="refOf(row)">
                        <span v-if="refOf(row).tpl.expiry"
                              class="text-sky-600 cursor-pointer underline decoration-dotted"
                              @mouseenter="showTip('lots', row, $event)" @mouseleave="hideTipSoon">{{ fmtDay(refOf(row).tpl.expiry) }}</span>
                        <span v-else class="text-gray-300">-</span>
                      </template>
                    </td>
                  </template>

                  <!-- 3PL -->
                  <td class="px-1.5 py-2 text-center" style="background:rgba(239,246,255,.4);">
                    <div class="flex items-center justify-center gap-0.5">
                      <input
                        :value="row.tpl || ''"
                        @input="(e) => { row.tpl = parseInt(e.target.value) || 0; markDirty(row); }"
                        type="number"
                        min="0"
                        placeholder="0"
                        class="w-14 p-1 border rounded text-center text-xs font-semibold"
                        style="border-color:#bfdbfe;"
                      />
                      <span class="text-[10px] whitespace-nowrap" style="color:#93c5fd;">{{ calcTplBoxes(row) }}</span>
                    </div>
                  </td>

                  <!-- 分貨參考：3PL 餘缺率 / SD4 需求 / SD4 含待入 -->
                  <template v-if="refOpen">
                    <td class="px-1 py-1.5 text-center text-[11px] leading-tight" style="background:rgba(239,246,255,.4);">
                      <template v-if="tplSummary(row)">
                        <span v-if="tplSummary(row).kind === 'none'" class="text-gray-300">-</span>
                        <div v-else class="inline-block px-1.5 py-1 rounded cursor-pointer"
                             :class="(tplSummary(row).kind === 'single' ? tplSummary(row).e.status === 'short' : tplSummary(row).short) ? 'border border-red-300 bg-red-50' : ''"
                             @mouseenter="showTip('detail', row, $event)" @mouseleave="hideTipSoon" @click="showTip('detail', row, $event, true)">
                          <template v-if="tplSummary(row).kind === 'single'">
                            <template v-if="tplSummary(row).e.status === 'review'"><div class="text-orange-600 font-semibold">需覆核</div></template>
                            <template v-else-if="tplSummary(row).e.status === 'zero'"><div class="text-gray-400">-／無銷量</div></template>
                            <template v-else>
                              <div class="font-bold" :class="tplSummary(row).e.status === 'short' ? 'text-red-600' : 'text-emerald-700'">{{ gapLabel(tplSummary(row).e.gap, tplSummary(row).e.unit) }}</div>
                              <div :class="tplSummary(row).e.status === 'short' ? 'text-red-600' : 'text-emerald-700'">{{ fmtRate(tplSummary(row).e.rate) }}</div>
                            </template>
                          </template>
                          <template v-else>
                            <template v-if="tplSummary(row).short">
                              <div class="text-red-600 font-bold">{{ tplSummary(row).short }}款不足</div>
                              <div class="text-red-600">最缺 {{ fmtRate(tplSummary(row).minRate) }}</div>
                            </template>
                            <div v-else-if="tplSummary(row).review === tplSummary(row).total" class="text-orange-600 font-semibold">需覆核</div>
                            <div v-else-if="tplSummary(row).allZero" class="text-gray-400">-／無銷量</div>
                            <template v-else>
                              <div class="text-emerald-700 font-bold">{{ tplSummary(row).review ? '其餘足夠' : '全數足夠' }}</div>
                              <div v-if="tplSummary(row).minRate != null" class="text-emerald-700">最少 {{ fmtRate(tplSummary(row).minRate) }}</div>
                            </template>
                            <div v-if="tplSummary(row).review && tplSummary(row).review !== tplSummary(row).total" class="text-orange-600">{{ tplSummary(row).review }}款需覆核</div>
                          </template>
                          <div class="text-[10px] text-blue-600 underline decoration-dotted">明細</div>
                        </div>
                      </template>
                    </td>
                    <td class="px-1.5 py-2 text-center text-xs cursor-help" style="background:rgba(245,243,255,.4);" :title="sd4DemandTitle(row)">
                      <template v-if="refOf(row)">
                        <span v-if="refOf(row).sd4.mode === 'none'" class="text-gray-300">-</span>
                        <span v-else-if="refOf(row).sd4.mode === 'review'" class="text-orange-600 text-[11px] font-semibold">需覆核</span>
                        <span v-else class="font-semibold text-gray-700">{{ fmtN(refOf(row).sd4.demand) }}</span>
                      </template>
                    </td>
                    <td class="px-1.5 py-2 text-center text-xs cursor-help" style="background:rgba(245,243,255,.4);" :title="refOf(row) ? stockTitle(refOf(row).sd4.stock, '件', true) : ''">
                      <span v-if="refOf(row)" class="text-gray-700">{{ fmtN(refOf(row).sd4.stock.total) }}</span>
                    </td>
                  </template>

                  <!-- SD4 (computed) -->
                  <td class="px-1.5 py-2 text-center" style="background:rgba(245,243,255,.4);">
                    <span class="inline-block min-w-[2rem] px-2 py-0.5 rounded-full text-xs font-bold" :class="sd4Class(calcSD4(row))">
                      {{ calcSD4(row) }}
                    </span>
                  </td>
                  <td v-if="refOpen" class="px-1 py-1.5 text-center text-[11px] leading-tight" style="background:rgba(245,243,255,.4);" :title="evalTitle(sd4Eval(row))">
                    <template v-if="sd4Eval(row)">
                      <div v-if="sd4Eval(row).status === 'review'" class="text-orange-600 font-semibold">需覆核</div>
                      <div v-else-if="sd4Eval(row).status === 'zero'" class="text-gray-400">-／無銷量</div>
                      <template v-else>
                        <div class="font-bold" :class="sd4Eval(row).status === 'short' ? 'text-red-600' : 'text-emerald-700'">{{ gapLabel(sd4Eval(row).gap, '件') }}</div>
                        <div :class="sd4Eval(row).status === 'short' ? 'text-red-600' : 'text-emerald-700'">{{ fmtRate(sd4Eval(row).rate) }}</div>
                      </template>
                    </template>
                    <span v-else-if="refOf(row)" class="text-gray-300">-</span>
                  </td>

                  <!-- 额外列 -->
                  <td v-for="c in activeExtraCols" :key="c.index" class="px-1 py-2 text-center" style="background:rgba(255,251,235,.4);">
                    <input
                      :value="row.extra && row.extra[c.index] && row.extra[c.index].qty"
                      @input="(e) => { if (!row.extra[c.index]) row.extra[c.index] = { qty: 0 }; row.extra[c.index].qty = parseInt(e.target.value) || 0; markDirty(row); }"
                      type="number"
                      min="0"
                      placeholder="0"
                      class="w-14 p-1 border rounded text-center text-xs font-semibold"
                      style="border-color:#fcd34d;"
                    />
                  </td>
                  <td v-if="canAddCol"></td>

                  <!-- 操作 — combo 下拉用 Teleport 渲染到 body，避开表格 overflow 裁切；详见模板末尾 -->
                  <td class="px-2.5 py-2 text-center">
                    <button data-combo-trigger
                            class="w-6 h-6 rounded-md text-white border-0 cursor-pointer text-xs disabled:opacity-30"
                            style="background:#2563eb;"
                            :disabled="!row.combo_options || row.combo_options.length === 0"
                            :title="row.combo_options && row.combo_options.length ? '加組合裝' : '此商品無 BOM 母件'"
                            @click="(e) => toggleMenu(rowIndex(row), e.currentTarget)">+</button>
                  </td>
                </tr>

                <!-- combo 子行 — 前导 7 个占位格对应 總數/現點/箱入/總箱數/Remarks/板/Barcode，
                     之后 SKU 列才与主行 SKU 对齐；少一个会整行左移（SKU 落到 Barcode 列） -->
                <tr v-for="(c, ci) in row.combos" :key="c.sku" class="border-b border-gray-50" style="background:linear-gradient(90deg,#eff6ff,transparent);">
                  <td class="px-2.5 py-1.5 text-gray-300">—</td>
                  <td class="px-2.5 py-1.5 text-gray-300">—</td>
                  <td class="px-2.5 py-1.5 text-gray-300">—</td>
                  <td class="px-2.5 py-1.5 text-gray-300">—</td>
                  <td class="px-2.5 py-1.5 text-gray-300">—</td>
                  <td class="px-2.5 py-1.5 text-gray-300">—</td>
                  <td class="px-2.5 py-1.5 text-gray-300">—</td>
                  <td class="px-2.5 py-1.5">
                    <span class="text-[11px] text-blue-500">↳</span>
                    <span class="font-mono text-[11px] font-bold ml-1" style="color:#2563eb;">{{ c.sku }}</span>
                    <span v-if="refOf(row)?.former_kits?.[c.sku]?.length" class="past-tpl" :title="formerTitle(refOf(row).former_kits[c.sku])">曾售 3PL · {{ refOf(row).former_kits[c.sku].join('、') }}</span>
                  </td>
                  <td class="px-2.5 py-1.5 text-[11px] text-gray-500">{{ c.name }} {{ c.label }}</td>
                  <td class="px-2.5 py-1.5 text-gray-300 text-center">—</td>
                  <!-- WS 位:combo 只走 3PL,WS 恒空 -->
                  <td class="px-1.5 py-1.5 text-gray-300 text-center">—</td>
                  <template v-if="refOpen"><td></td><td></td><td></td></template>
                  <!-- 3PL 位:combo 的实际录入 -->
                  <td class="px-1.5 py-1.5 text-center" style="background:rgba(239,246,255,.4);">
                    <input
                      :value="c.tpl || ''"
                      @input="(e) => { c.tpl = parseInt(e.target.value) || 0; markDirty(row); }"
                      type="number"
                      min="0"
                      placeholder="0"
                      class="w-14 p-1 border rounded text-center text-xs font-semibold"
                      style="border-color:#bfdbfe;"
                    />
                    <div v-if="refOpen && (parseInt(c.tpl) || 0) > 0" class="text-[10px] text-blue-400 leading-tight">折{{ fmtN((parseInt(c.tpl) || 0) * (c.multiplier || 1)) }}件</div>
                  </td>
                  <template v-if="refOpen">
                    <!-- 這個 bundle 自己的多／差（原單位） -->
                    <td class="px-1 py-1.5 text-center text-[11px] leading-tight" style="background:rgba(239,246,255,.4);" :title="comboSrc(row, c) ? evalTitle(tplSourceEval(row, comboSrc(row, c))) : '此組合裝目前沒有在 3PL 售賣'">
                      <template v-if="comboSrc(row, c)">
                        <div v-if="tplSourceEval(row, comboSrc(row, c)).status === 'review'" class="text-orange-600 font-semibold">需覆核</div>
                        <div v-else-if="tplSourceEval(row, comboSrc(row, c)).status === 'zero'" class="text-gray-400">-／無銷量</div>
                        <template v-else>
                          <div class="font-bold" :class="tplSourceEval(row, comboSrc(row, c)).status === 'short' ? 'text-red-600' : 'text-emerald-700'">{{ gapLabel(tplSourceEval(row, comboSrc(row, c)).gap, comboSrc(row, c).unit) }}</div>
                          <div :class="tplSourceEval(row, comboSrc(row, c)).status === 'short' ? 'text-red-600' : 'text-emerald-700'">{{ fmtRate(tplSourceEval(row, comboSrc(row, c)).rate) }}</div>
                        </template>
                      </template>
                      <span v-else class="text-gray-300">-</span>
                    </td>
                    <td></td><td></td>
                  </template>
                  <!-- SD4 位 -->
                  <td class="px-1.5 py-1.5 text-gray-300 text-center">—</td>
                  <td v-if="refOpen"></td>
                  <td v-for="ec in activeExtraCols" :key="ec.index" class="px-1 py-1.5 text-gray-300 text-center">—</td>
                  <td v-if="canAddCol"></td>
                  <td class="px-2.5 py-1.5 text-center">
                    <button class="border-0 cursor-pointer text-red-400 text-sm bg-transparent" @click="rmCombo(rowIndex(row), ci)">✕</button>
                  </td>
                </tr>
              </template>
              <!-- 透明 spacer 行：动态高度填满容器剩余空间，让 tfoot 贴近底部 -->
              <!-- 高度由 spacerHeight computed 算出（见 script），跟容器 min-height 配套 -->
              <tr v-if="filteredRows.length > 0" aria-hidden="true">
                <td colspan="99"
                    :style="{
                      height: spacerHeight + 'px',
                      border: 'none',
                      padding: 0,
                      background: 'transparent',
                    }"
                ></td>
              </tr>
            </tbody>
            <tfoot class="sticky bottom-0 z-10">
              <tr class="font-semibold text-xs" style="background:#f3f4f6;border-top:2px solid #d1d5db;">
                <td class="px-2.5 py-2 text-center">{{ footerStats.tQ }}</td>
                <td class="px-2.5 py-2 text-center" style="background:#f0fdfa;">
                  <span class="font-bold" :class="footerStats.tCo === footerStats.tQ ? 'text-gray-800' : 'text-red-600'">{{ footerStats.tCo }}</span>
                </td>
                <td></td><td></td><!-- 箱入/總箱數 -->
                <td></td><!-- Remarks -->
                <td></td><td></td><!-- 板/Barcode -->
                <td class="px-2.5 py-2">{{ refOpen ? '本頁合計' : '合計' }}</td><!-- SKU -->
                <td></td><!-- Name -->
                <td></td><!-- 有效期 -->
                <td class="px-2.5 py-2 text-center" style="color:#065f46;background:#ecfdf5;">{{ footerStats.tW }}</td>
                <template v-if="refOpen"><td style="background:#eff6ff;"></td><td style="background:#eff6ff;"></td><td style="background:#eff6ff;"></td></template>
                <td class="px-2.5 py-2 text-center" style="color:#1d4ed8;background:#eff6ff;">{{ footerStats.tT }}</td>
                <template v-if="refOpen"><td style="background:#eff6ff;"></td><td style="background:#f5f3ff;"></td><td style="background:#f5f3ff;"></td></template>
                <td class="px-2.5 py-2 text-center" style="background:#f5f3ff;">
                  <span class="inline-block min-w-[2rem] px-2 py-0.5 rounded-full text-xs font-bold" :class="sd4Class(footerStats.tS)">{{ footerStats.tS }}</span>
                </td>
                <td v-if="refOpen" style="background:#f5f3ff;"></td>
                <td v-for="c in activeExtraCols" :key="c.index" class="px-1 py-2 text-center" style="background:#fffbeb;color:#92400e;">{{ footerStats.tE[c.index] }}</td>
                <td v-if="canAddCol"></td>
                <td></td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    </div>

    <!-- ============================================================ -->
    <!-- 冲突 Modal — 207 响应触发                                    -->
    <!-- ============================================================ -->
    <div v-if="conflictModal.open"
         class="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div class="bg-white rounded-xl shadow-2xl max-w-3xl w-full max-h-[90vh] flex flex-col overflow-hidden">
        <div class="px-5 py-4 border-b border-gray-200 flex items-center gap-2">
          <span class="text-2xl">⚠️</span>
          <div>
            <h2 class="text-base font-bold text-gray-800">資料衝突 — {{ conflictModal.conflicts.length }} 行被其他用戶更新</h2>
            <p class="text-xs text-gray-500 mt-0.5">請逐行選擇：保留我的修改 / 接受伺服器最新版本</p>
          </div>
        </div>

        <div class="flex-1 overflow-auto p-4 space-y-3">
          <div v-for="c in conflictModal.conflicts" :key="c.po_line_id"
               class="border border-amber-200 bg-amber-50/40 rounded-lg p-3">
            <div class="flex items-center justify-between mb-2 flex-wrap gap-2">
              <div>
                <span class="font-mono font-bold text-sm">{{ c.sku }}</span>
                <span class="text-xs text-gray-500 ml-2">
                  {{ c.modified_by }} · {{ c.modified_at }} 修改
                </span>
              </div>
              <div class="flex gap-1">
                <button class="px-3 py-1 text-xs font-semibold rounded border"
                        :class="conflictModal.resolutions[c.po_line_id] === 'keep'
                          ? 'bg-blue-600 text-white border-blue-600'
                          : 'bg-white text-gray-600 border-gray-300 hover:border-blue-400'"
                        @click="pickResolution(c.po_line_id, 'keep')">
                  保留我的
                </button>
                <button class="px-3 py-1 text-xs font-semibold rounded border"
                        :class="conflictModal.resolutions[c.po_line_id] === 'accept'
                          ? 'bg-emerald-600 text-white border-emerald-600'
                          : 'bg-white text-gray-600 border-gray-300 hover:border-emerald-400'"
                        @click="pickResolution(c.po_line_id, 'accept')">
                  接受伺服器
                </button>
              </div>
            </div>
            <div class="grid grid-cols-2 gap-3 text-xs">
              <div class="bg-white rounded border border-gray-200 p-2">
                <div class="text-[11px] font-bold text-gray-500 mb-1">我的修改</div>
                <div>WS: <span class="font-mono">{{ c.your_data.ws }}</span></div>
                <div>3PL: <span class="font-mono">{{ c.your_data.tpl }}</span></div>
                <div v-if="(c.your_data.combos || []).length">
                  Combos: <span class="font-mono">{{ (c.your_data.combos || []).length }}</span> 行
                </div>
                <div v-if="c.your_remarks" class="mt-1 text-gray-600 break-all">
                  Remarks: <span class="font-mono">{{ c.your_remarks }}</span>
                </div>
                <div v-if="c.your_board" class="mt-1 text-gray-600 break-all">
                  板: <span class="font-mono">{{ c.your_board }}</span>
                </div>
              </div>
              <div class="bg-white rounded border border-gray-200 p-2">
                <div class="text-[11px] font-bold text-emerald-700 mb-1">伺服器最新</div>
                <div>WS: <span class="font-mono">{{ c.server_data.ws ?? 0 }}</span></div>
                <div>3PL: <span class="font-mono">{{ c.server_data.tpl ?? 0 }}</span></div>
                <div v-if="(c.server_data.combos || []).length">
                  Combos: <span class="font-mono">{{ (c.server_data.combos || []).length }}</span> 行
                </div>
                <div v-if="c.server_remarks" class="mt-1 text-gray-600 break-all">
                  Remarks: <span class="font-mono">{{ c.server_remarks }}</span>
                </div>
                <div v-if="c.server_board" class="mt-1 text-gray-600 break-all">
                  板: <span class="font-mono">{{ c.server_board }}</span>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div class="px-5 py-3 border-t border-gray-200 flex items-center justify-end gap-2 flex-shrink-0">
          <button class="px-4 py-2 text-xs font-semibold text-gray-600 border border-gray-300 rounded hover:bg-gray-50"
                  @click="cancelConflictModal">取消</button>
          <button class="px-4 py-2 text-xs font-semibold text-white bg-blue-600 rounded hover:bg-blue-700 disabled:opacity-50"
                  :disabled="saving" @click="applyResolutions">
            {{ saving ? '處理中…' : '確認' }}
          </button>
        </div>
      </div>
    </div>

    <!-- ========================================================== -->
    <!-- combo 下拉菜单 — Teleport 到 body 渲染                       -->
    <!-- 用 position:fixed + 按钮坐标定位，跳出表格 overflow 容器    -->
    <!-- 滚动 / 缩放 / Esc / 外部点击均关闭（见 watch(openMenuIdx))  -->
    <!-- ========================================================== -->
    <Teleport to="body">
      <div
        v-if="activeRow"
        data-combo-dropdown
        class="bg-white border border-gray-200 rounded-lg shadow-xl overflow-hidden"
        :style="{
          position: 'fixed',
          top: dropdownPos.top + 'px',
          left: dropdownPos.left + 'px',
          width: '288px',
          zIndex: 60,
        }"
      >
        <div class="px-3 py-2 text-[11px] font-bold text-gray-400"
             style="background:#f9fafb;border-bottom:1px solid #f3f4f6;">
          選擇組合裝（來自 BOM）
        </div>
        <div v-if="!activeRow.combo_options || activeRow.combo_options.length === 0"
             class="px-3 py-3 text-[11px] text-gray-400 text-center">
          此商品無關聯 BOM 母件
        </div>
        <button
          v-for="opt in (activeRow.combo_options || [])"
          :key="opt.sku"
          class="flex justify-between items-center w-full px-3 py-2 text-left text-xs border-0 cursor-pointer bg-white hover:bg-gray-50 disabled:cursor-not-allowed"
          :disabled="comboHas(rowIndex(activeRow), opt.sku)"
          :class="comboHas(rowIndex(activeRow), opt.sku) ? 'opacity-40' : ''"
          @click="addCombo(rowIndex(activeRow), opt)"
        >
          <span>
            <span class="font-mono font-bold">{{ opt.sku }}</span>
            <span class="text-gray-500 ml-1">{{ opt.label }}</span>
          </span>
          <span v-if="comboHas(rowIndex(activeRow), opt.sku)" class="text-emerald-600">✓</span>
        </button>
      </div>
    </Teleport>

    <!-- 分貨參考浮窗：銷量明細（含 bundle／原箱）／3PL 現有批次 -->
    <Teleport to="body">
      <div v-if="tip.kind && tip.row && refOf(tip.row)"
           class="bg-white border border-gray-200 rounded-lg shadow-xl text-[11px] overflow-hidden"
           :style="{ position: 'fixed', top: tip.top + 'px', left: tip.left + 'px', width: tip.width + 'px', zIndex: 70 }"
           @mouseenter="keepTip" @mouseleave="hideTipSoon">
        <template v-if="tip.kind === 'detail'">
          <div class="px-3 pt-2.5 pb-1.5 flex items-center gap-2">
            <span class="font-bold text-gray-800 text-[12px]">{{ tip.row.sku }}｜各銷售SKU</span>
            <span class="flex-1"></span>
            <button class="border-0 bg-transparent cursor-pointer text-[12px] px-1" :class="tip.pinned ? 'text-blue-600' : 'text-gray-400'"
                    :title="tip.pinned ? '已固定（按 ✕ 關閉）' : '固定浮窗'" @click="tip.pinned = !tip.pinned">📌</button>
            <button class="border-0 bg-transparent cursor-pointer text-gray-400 text-[13px] px-1" title="關閉" @click="hideTip">✕</button>
          </div>
          <div class="px-3 pb-1.5 flex items-center gap-1.5">
            <button class="px-3 py-0.5 rounded border text-[11px] font-semibold cursor-pointer"
                    :class="tip.tab === 'tpl' ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-blue-600 border-blue-300'"
                    @click="tip.tab = 'tpl'">3PL</button>
            <button class="px-3 py-0.5 rounded border text-[11px] font-semibold cursor-pointer"
                    :class="tip.tab === 'sd4' ? 'bg-violet-600 text-white border-violet-600' : 'bg-white text-violet-600 border-violet-300'"
                    @click="tip.tab = 'sd4'">SD4</button>
            <span class="text-gray-400 ml-1">{{ tip.tab === 'tpl' ? '各SKU獨立計算，不能互相抵扣' : 'SD4 按BOM折單件後合計' }}</span>
          </div>
          <div class="px-3 pb-1 text-gray-500">
            <span class="font-semibold text-gray-700">月sales／缺貨天數</span>
            <span class="ml-1">3個完整月＋當月｜截至 {{ fmtDay(refData.periods.yesterday) }}</span>
          </div>
          <div v-if="tip.tab === 'tpl'" class="px-3 pb-1 text-gray-500">
            表格「3PL sales」＝近28天（{{ fmtDay(refData.periods.w4_start) }}～{{ fmtDay(refData.periods.cutoff) }}），已包含當月欄的日子。
          </div>
          <div class="px-2 pb-1 overflow-x-auto">
            <table v-if="tipSources.length" class="w-full border-collapse">
              <thead>
                <tr class="text-gray-500" style="background:#f9fafb;">
                  <th class="px-2 py-1 text-left font-semibold">銷售SKU</th>
                  <th class="px-2 py-1 text-center font-semibold">含待入庫存</th>
                  <th v-for="m in refData.periods.months" :key="m.key" class="px-1.5 py-1 text-center font-semibold">{{ Number(m.key.slice(5)) }}月{{ m.current ? '＊' : '' }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="src in tipSources" :key="src.product_id" class="border-t border-gray-100">
                  <td class="px-2 py-1">
                    <div class="font-mono font-bold" :class="src.is_base ? 'text-gray-800' : 'text-blue-600'">{{ src.sku }}
                      <span v-if="(src.is_base ? refOf(tip.row)?.former_tpl : refOf(tip.row)?.former_kits?.[src.sku])?.length" class="past-tpl">曾售 3PL</span>
                    </div>
                    <div class="text-gray-400">{{ src.is_base ? `單個／${src.unit}` : `×${fmtN(src.factor)}／${src.unit}` }}</div>
                  </td>
                  <td class="px-2 py-1 text-center" :title="stockTitle(src.stock, src.unit)">
                    <div class="font-semibold">{{ fmtN(src.stock.total) }}{{ src.unit }}</div>
                    <div class="text-gray-400 text-[10px]">可用{{ fmtN(src.stock.avail) }}+待入{{ fmtN((src.stock.po || 0) + (src.stock.tr || 0)) }}</div>
                  </td>
                  <td v-for="m in src.months" :key="m.key" class="px-1.5 py-1 text-center">
                    <div class="font-semibold">{{ fmtN(m.sales) }}</div>
                    <div v-if="m.oos" class="text-red-600 text-[10px]">缺{{ m.oos }}天</div>
                  </td>
                </tr>
              </tbody>
            </table>
            <div v-else class="px-2 py-3 text-gray-400 text-center">目前沒有在 {{ tip.tab === 'tpl' ? '3PL' : 'SD4' }} 售賣的銷售SKU</div>
          </div>
          <div class="px-3 py-1.5 text-gray-400" style="border-top:1px solid #f3f4f6;">
            ＊當月截至資料更新日；sales及庫存均按各SKU原單位。缺貨天數只計 {{ fmtDay(refData.periods.oos_since) }} 起有記錄的日子。
          </div>
        </template>
        <template v-else-if="tip.kind === 'lots'">
          <div class="px-3 py-2 font-bold text-gray-600" style="background:#f0f9ff;border-bottom:1px solid #e0f2fe;">
            {{ tip.row.sku }} · 3PL 現有庫存批次
          </div>
          <div v-for="(l, i) in refOf(tip.row).tpl.lots" :key="i" class="px-3 py-1 flex justify-between border-t border-gray-50">
            <span class="font-mono text-gray-600">{{ l.lot || '（無批次）' }}</span>
            <span :class="l.expiry ? 'text-gray-800' : 'text-gray-300'">{{ fmtDay(l.expiry) }}</span>
            <span class="font-semibold">{{ fmtN(l.qty) }} 件</span>
          </div>
          <div class="px-3 py-1.5 text-gray-400" style="border-top:1px solid #f3f4f6;">
            <template v-if="refOf(tip.row).tpl.stock_folded">
              只列已在 3PL 的現有庫存；待入貨不列。含待入（折單件）{{ fmtN(refOf(tip.row).tpl.stock_folded.total) }} ＝ 現有可用 {{ fmtN(refOf(tip.row).tpl.stock_folded.avail) }} ＋ 待入 {{ fmtN((refOf(tip.row).tpl.stock_folded.total || 0) - (refOf(tip.row).tpl.stock_folded.avail || 0)) }}
            </template>
            <template v-else>只列已在 3PL 的現有庫存；待入貨不列。</template>
          </div>
        </template>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
/* 列宽拖动 handle — 贴在 th 右边缘的竖条，hover 高亮 */
.col-resize-handle {
  position: absolute;
  top: 0;
  right: 0;
  width: 6px;
  height: 100%;
  cursor: col-resize;
  user-select: none;
  z-index: 5;
}
.col-resize-handle:hover {
  background: #93c5fd;
}
.col-resize-handle:active {
  background: #2563eb;
}
</style>

<style scoped>
.past-tpl { display:inline-block; background:#ffedd5; color:#9a3412; border-radius:5px; font:600 11px/1.6 system-ui,sans-serif; padding:1px 5px; white-space:nowrap; }
</style>
