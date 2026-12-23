<script setup>
/**
 * 出库扫码 — 方案 B（前端累加 + 一次性 validate）
 *
 * 业务流：
 *   1. 扫运单号 → GET /api/warehouse/outbound/<code>（tracking_id 优先 + origin 兜底）
 *   2. 显示该单 SKU 清单 + 需求数量
 *   3. 逐件扫商品条码 → 纯前端累加（无 API）
 *      前端实时校验：找不到 SKU / 超量 → toast 拦截
 *   4. 扫满 totalScanned === totalRequired → 自动调 validate(force=false)
 *      → 后端写 stock.move.quantity + button_validate
 *      → Odoo 现有 hook 推 hktv.order.item.fulfillment_stage='pack'
 *      → 前端 toast「✅ 出庫完成」+ reset + focus 运单号 input（等下一单）
 *   5. 强制出库 → validate(force=true) — 少扫的走 Odoo backorder
 *   6. 重置 → 纯前端清空（方案 B：后端本来没记录 quantity，不用清）
 *
 * 响应式：
 *   - 桌面：横向输入栏 + 大表格
 *   - 平板：输入栏 wrap，表格部分列保留
 *   - 手机：输入框纵向堆叠 + 卡片视图（每个 SKU 一张卡，进度条 + 数字）
 */
import { ref, computed, nextTick, onActivated, onDeactivated, onMounted } from 'vue'
import { outbound, labels as labelsApi } from '@/api'
import { showToast } from '@/composables/useToast'
import { usePageRefresh } from '@/composables/usePageRefresh'
import RefreshButton from '@/components/RefreshButton.vue'
import { printLabels } from '@/utils/labelRenderers'
import { enableScanSound, scanSound } from '@/utils/outboundSound'

// 強制出庫開關 — Koro 2026-09-30「暫時不用」。
// 關掉之後:按鈕唔顯示, 未掃滿嘅錯誤提示亦都唔會再叫員工去撳一個唔存在嘅掣。
// 後端 validateOutbound(force=true) 同 forceComplete() 都原封不動留住,
// 改返 true 就即刻恢復, 唔使重新寫。
const SHOW_FORCE_SHIP = false

// ============================================================
// 状态
// ============================================================
const orderInput = ref('')
const skuInput = ref('')
const printAfterScan = ref(false)   // 是否列印 toggle — 开启时扫一件自动 print
const items = ref([])
const orderNumber = ref('')      // 显示用：tracking_id（员工扫的运单号）
const pickingId = ref(null)      // 关键：validate 时用
const subOrderNumber = ref('')   // 显示用：HKTV 子订单号
const loading = ref(false)
const validating = ref(false)    // 防 validate 期间重复触发

const orderInputEl = ref(null)
const skuInputEl = ref(null)

// 列印缓存 — 跟旧系统一致：员工手动点 [🖨️] 列印按钮
// 关键设计：scanSku 时背景预热 lookup（不打印），员工后续点按钮时 cache 已命中，
// 同步 window.open() → user gesture 链完整，浏览器不会拦 popup
//
// key = 商品 barcode (le_barcode)
// value = 'loading' | { product, master_data } | undefined (未预热)
const labelCache = new Map()

// 錯誤執貨（2026-12-08 仓库要求）：这张单扫到不在单上的条码 / 多扫 → 记下来，
// 有记录才显示「錯誤執貨」按钮。按一下后端记一笔，清空去扫下一张（这张单不出库）。
// 每项 { code, type: 'barcode' | 'qty' }
const scanErrors = ref([])
const mispicking = ref(false)
const mispickStats = ref(null)   // { today, avg_per_day, rate, days } —— 页面顶部小字

async function loadMispickStats() {
  try {
    mispickStats.value = await outbound.getMispickStats(30)
  } catch {
    // 统计拿不到不影响出库，静默
  }
}

// 拿少货（例：要 3 件只拿了 1 件）也算錯誤執貨（仓库 2026-12-08 补充）：
// 已经扫了至少一件、但还没扫满 → 也显示按钮，原因记「數量不符」
const isShort = computed(() => totalScanned.value > 0 && totalScanned.value < totalRequired.value)
const canMispick = computed(() => !!pickingId.value && (scanErrors.value.length > 0 || isShort.value))

async function markMispick() {
  if (!canMispick.value || mispicking.value) return
  const types = new Set(scanErrors.value.map((e) => e.type))
  if (isShort.value) types.add('qty')
  const reason = types.size > 1 ? 'both' : [...types][0]
  mispicking.value = true
  try {
    await outbound.recordMispick(pickingId.value, {
      reason,
      wrongCodes: scanErrors.value.map((e) => e.code),
      lines: items.value.map((it) => ({ sku: it.sku, scanned: it.scanned, required: it.required })),
      trackingId: orderNumber.value,
      subOrderNumber: subOrderNumber.value,
    })
    showToast('已記錄錯誤執貨，請掃下一張', 'warning')
    reset()
    loadMispickStats()
  } catch (err) {
    if (!err.handledByInterceptor) {
      showToast(err.response?.data?.error || '記錄失敗，請再按一次', 'error')
    }
  } finally {
    mispicking.value = false
  }
}

const totalRequired = computed(() => items.value.reduce((s, i) => s + i.required, 0))
const totalScanned  = computed(() => items.value.reduce((s, i) => s + i.scanned,  0))

// ============================================================
// 加载订单 — 扫运单号触发
// ============================================================
async function loadOrder() {
  const code = orderInput.value.trim()
  if (!code) return
  enableScanSound()
  loading.value = true
  try {
    const data = await outbound.getOutboundOrder(code)
    pickingId.value      = data.picking_id
    orderNumber.value    = data.tracking_id || data.code || code
    subOrderNumber.value = data.sub_order_number || ''
    // 方案 B：scanned 永远从 0 开始（前端控制进度，后端没累加）
    // BOM 母件带 components 子件清单 —— 扫成品母件 1 次 = 1 件；
    // 或扫子件凑套（扫满 qtyPer 次 = 1 件）。两者都让母件 scanned +1。
    items.value = data.items.map((it) => ({
      sku: it.sku,
      skuHints: it.sku_hints || [],
      name: it.name,
      barcode: it.barcode,
      barcode2: it.barcode2 || '',
      // 全量条码（主 + 附加）—— 一个 SKU 可能挂 4 个，barcode2 只装得下第一个
      barcodes: it.barcodes && it.barcodes.length
        ? it.barcodes
        : [it.barcode, it.barcode2].filter(Boolean),
      required: it.required_qty,
      systemExpiry: it.system_expiry || '',   // 系统预留批次有效期
      scanned: 0,
      // 触屏 −／＋／全數 要先扫到这一行一件才解锁（确认拿对货，AsaYau 2026-12-14 规格）
      unlocked: false,
      printed: 0,   // 这一行实际送去打印机的张数（「已印 N」）
      cartonBarcode: '', // ＋／全數沿用该行最后一次成功扫码的贴标单位
      isBom: it.is_bom || false,
      components: (it.components || []).map((c) => ({
        sku: c.sku,
        skuHints: c.sku_hints || [],
        name: c.name,
        barcode: c.barcode,
        barcodes: c.barcodes && c.barcodes.length
          ? c.barcodes
          : [c.barcode, c.barcode2].filter(Boolean),
        // 组件到期日 = 库存里最早那批(FEFO 会拣到的)，是推测不是承诺，
        // 所以带个 * 跟母件那格(已预留的确定批次)区分开
        systemExpiry: c.system_expiry || '',
        expiryIsEstimate: c.expiry_is_estimate || false,
        qtyPer: c.qty_per,
        requiredQty: c.required_qty,
        scanned: 0,   // 当前凑套已扫数（满 qtyPer → 母件 +1 并归零）
      })),
    }))
    scanCache.clear()   // 换单 → 上一单的解析结果作废
    scanErrors.value = []
    focusSku()
  } catch (err) {
    scanSound(false)
    if (!err.handledByInterceptor) {
      showToast(`${code}：${err.response?.data?.error || '訂單不存在或不可出庫'}`, 'error')
    }
    items.value = []
    pickingId.value = null
    // 扫错 / 已出库 → 清空运单号框并聚焦，员工直接扫下一张（仓库 2026-12-08 要求）。
    // 不清的话下一枪会接在旧号码后面。
    orderInput.value = ''
    focusOrder()
  } finally {
    loading.value = false
  }
}

// 注册到全局刷新 slot：手动 🔄、409 冲突、focus 回页都触发
async function refreshOrder() {
  if (!pickingId.value) return  // 没载入订单时刷新无意义
  // 重新加载会清掉已扫进度（方案 B）—— 用户主动点刷新就是想要最新数据
  if (orderInput.value.trim()) {
    await loadOrder()
  }
}
const { refreshNow } = usePageRefresh(refreshOrder)

// ============================================================
// 扫商品条码 — 纯前端累加（方案 B）
// ============================================================
// 把焦点拉回扫码框，方便连续扫货。打印(iframe/对话框)会抢焦点，
// 所以 nextTick 即时聚焦后，再延时补两次，扛住打印之后的焦点丢失。
function focusSku() {
  const f = () => { if (pickingId.value) skuInputEl.value?.focus() }
  nextTick(f)
  setTimeout(f, 200)
  setTimeout(f, 500)
}

// 清空之後把焦點拉回「掃描運單號」，員工可以直接掃下一單，唔使攞滑鼠撳。
// 同 focusSku 一樣補兩次延時 —— 出完貨通常啱啱印完面單，打印對話框會搶焦點。
// 守衛 !pickingId：有單載入緊就唔好搶走掃貨框嘅焦點（同 focusSku 啱啱相反）。
function focusOrder() {
  const f = () => { if (!pickingId.value) orderInputEl.value?.focus() }
  nextTick(f)
  setTimeout(f, 200)
  setTimeout(f, 500)
}

// 后端解析结果缓存 — key = 扫的原始码，value = { sku, matchedSku, isComponent } | null
// 同一个附加条码扫 6 件只查一次库；null 也缓存，免得员工反复扫错码反复打后端。
// loadOrder 换单时清空。
const scanCache = new Map()
const resolving = ref(false)   // 后端解析中 — 挡住这期间的重复扫码

/** 本地匹配 — 后端两道表的子集，命中就不用发请求 */
function matchLocal(code) {
  // 收集所有匹配此码的候选：顶层行(comp=null) 在前、BOM 子件在后，保留「先扫满单件再凑套」的优先级。
  const candidates = []
  for (const i of items.value) {
    if (i.sku === code || (i.barcodes || []).includes(code) || i.barcode === code || i.barcode2 === code) {
      candidates.push({ item: i, comp: null })
    }
  }
  // BOM 子件（仓库的货可能还没组装成成品，扫子件凑套）
  for (const it of items.value) {
    for (const c of (it.components || [])) {
      if ((c.barcodes || []).includes(code) || c.barcode === code || c.sku === code) {
        candidates.push({ item: it, comp: c })
      }
    }
  }
  if (!candidates.length) return null
  // 同一条码可能既是某单件、又是另一组合的子件（如 AMI-101270 单件 + AMI-101270B 套装的组件，
  // 实物条码同为 8809294856285）。只返回第一个「母件还没扫满」的候选，别让已扫满的单件行
  // 挡住后面要凑套的子件 —— 否则套装的组件永远扫不到，只能靠「全部出庫」硬出。
  return candidates.find((cd) => cd.item.scanned < cd.item.required) || candidates[0]
}

/** 把后端返回的 {sku, matched_sku, is_component} 落到本地行上 */
function hitToRows(hit) {
  const item = items.value.find((i) => i.sku === hit.sku)
  if (!item) return null
  if (!hit.is_component) return { item, comp: null }
  const comp = (item.components || []).find((c) => c.sku === hit.matched_sku)
  return comp ? { item, comp } : null
}

async function scanSku() {
  const code = skuInput.value.trim()
  if (!code || !pickingId.value) return
  enableScanSound()
  // 防 validate 进行中 / 后端解析中的双触发。
  // 一定要出声 —— 静默吞掉一枪就是少扫一件，员工看不出来，比慢一下严重得多。
  // (这个窗口只在扫到本地比不到的码时才有，实测 <0.3% 的行，一般碰不上)
  if (validating.value) {
    scanSound(false)
    showToast('⏳ 正在提交出庫，請稍候再掃', 'warning')
    skuInput.value = ''
    return
  }
  if (resolving.value) {
    scanSound(false)
    showToast(`⏳ 正在查 ${code}，請重掃這一件`, 'warning')
    skuInput.value = ''
    return
  }

  // ① 本地快速匹配（主条码 / 附加条码 / SKU，母件和子件都试）
  let hit = matchLocal(code)
  let viaBackend = false

  // ② 本地落空 → 问后端。后端查两道表（主表 + le.product.barcode 附表），
  //    认的码比前端手上这份多 —— 前端没有的附加条码、别的编码字段都在那边。
  if (!hit) {
    const cached = scanCache.get(code)
    if (cached !== undefined) {
      hit = cached && hitToRows(cached)
      viaBackend = !!cached
    } else {
      resolving.value = true
      try {
        const r = await outbound.resolveScan(pickingId.value, code)
        scanCache.set(code, r)
        hit = hitToRows(r)
        viaBackend = true
      } catch (err) {
        // 404 = 此单确实没这个码；其它错（断网/500）不进缓存，下次还能重试
        if (err.response?.status !== 404) {
          scanSound(false)
          if (!err.handledByInterceptor) showToast('條碼查詢失敗，請重掃這一件', 'error')
          skuInput.value = ''
          focusSku()
          return
        }
        scanCache.set(code, null)
        hit = null
      } finally {
        resolving.value = false
      }
    }
  }

  const item = hit && hit.item
  const comp = hit && hit.comp
  if (!item) {
    scanSound(false)
    scanErrors.value.push({ code, type: 'barcode' })
    showToast(`❌ 此訂單無 ${code}`, 'error')
    skuInput.value = ''
    skuInputEl.value?.focus()
    return
  }
  if (item.scanned >= item.required) {
    scanSound(false)
    scanErrors.value.push({ code, type: 'qty' })
    showToast(`⚠️ ${item.sku} 已經齊數`, 'warning')
    skuInput.value = ''
    return
  }
  if (viaBackend) showToast(`附加條碼 ${code} → ${comp ? comp.sku : item.sku}`, 'success')
  scanSound(true)
  item.unlocked = true   // 扫到这一行（母件或子件）→ 解锁触屏按钮
  item.cartonBarcode = !comp && isCartonScan(item, code) ? code : ''

  const copies = comp ? 1 : labelsForSets(item, 1)
  // 纯前端累加 — 不调 API，反应即时
  if (comp) {
    // 扫子件 — 凑套：满 qtyPer 个 = 1 个母件
    comp.scanned += 1
    if (item.components.every((c) => c.scanned >= c.qtyPer)) {
      item.scanned += 1
      item.components.forEach((c) => { c.scanned -= c.qtyPer })  // 留零头（一般恰好归零）
    }
  } else {
    // 扫母件 / 普通商品 — 直接 +1；BOM 母件直接扫满则清掉半套子件零头
    item.scanned += 1
    if (item.isBom) item.components.forEach((c) => { c.scanned = 0 })
  }
  skuInput.value = ''
  skuInputEl.value?.focus()

  // 背景预热标签数据（不打印，不阻塞）— 员工后续点 [🖨️] 时 cache 命中
  preloadLabel(item)

  if (printAfterScan.value) queuePrint(item, copies)
  focusSku()   // 打印后焦点会被抢走 → 拉回扫码框，方便连续扫

  await validateIfComplete()
}

// 扫满整单 → 自动 validate（force=false 严格扫满）。扫码、＋、全數补齐都走这里（Koro 2026-12-14 定：都自动出库）
async function validateIfComplete() {
  if (totalScanned.value === totalRequired.value && totalRequired.value > 0) {
    await doValidate(false)
  }
}

// ============================================================
// 触屏改数量 — −／＋／全數（Kiosk 触屏出库规格，AsaYau 2026-12-14）
//   先扫一件解锁；数量 0 ~ 订单数；开「是否列印」时每加 1 件印 1 张，减不印。
// ============================================================
function qtyPlus(item) {
  if (!item.unlocked || validating.value) return
  if (item.scanned >= item.required) {
    showToast(`⚠️ ${item.sku} 已經齊數`, 'warning')
    return
  }
  addQty(item, 1)
}

function qtyMinus(item) {
  if (!item.unlocked || validating.value || item.scanned <= 0) return
  item.scanned -= 1   // 减不印、也不提示撕标签（规格已定）
  focusSku()
}

function qtyFill(item) {
  if (!item.unlocked || validating.value) return
  const add = item.required - item.scanned
  if (add <= 0) {
    showToast(`⚠️ ${item.sku} 已經齊數`, 'warning')
    return
  }
  addQty(item, add)
}

async function addQty(item, n) {
  const copies = labelsForSets(item, n)
  item.scanned += n
  // 按钮加的是整件母件 → BOM 半套子件零头清掉（同扫母件）
  if (item.isBom) item.components.forEach((c) => { c.scanned = 0 })
  preloadLabel(item)
  if (printAfterScan.value) queuePrint(item, copies)
  focusSku()
  await validateIfComplete()
}

// 同款多件装按单件贴标。不同商品的混合套装不能共用一款标签，保留原来的列印规则。
function packComponent(item) {
  const [c] = item.components
  return item.components.length === 1 && Number.isInteger(c.qtyPer) && c.qtyPer > 1 ? c : null
}

// 单件码加倍数字母（如 4902777237268C）是系统生成的组合码，仍要展开贴标。
// 只认扫中的独立母件条码，SKU、母子共用码都不作为原箱码。
function isCartonScan(item, code) {
  const c = packComponent(item)
  if (!c || code === item.sku || code === c.sku) return false
  return !c.barcodes.some(b => code === b ||
    (code.startsWith(b) && /^[a-z]{1,2}$/i.test(code.slice(b.length))))
}

// 先扫 1 件再补齐 3 套 × 4 件，只追加 11 份。清空零头前计算，
// 不依赖还在异步排队的 printed。扫码和提交给 Odoo 的数量仍按套计算。
function labelsForSets(item, sets) {
  if (item.cartonBarcode) return sets
  const c = packComponent(item)
  return c ? sets * c.qtyPer - c.scanned : sets
}

// 打印队列：背景跑，不挡员工继续扫下一行。
// 加 n 件 = 一个打印任务里放 n 份（n 页）。不能连发 n 次 print()：
// 大屏 Chrome 静默打印时，上一个任务还没交给打印机就来下一个会被丢掉，
// 现场「全數」5 件只出了 1 张就是这个原因（2026-12-16）。
// 每个任务之后再隔一下，避免逐件扫印时两次 print() 挨得太近。
const PRINT_GAP_MS = 1500
let printChain = Promise.resolve()
function queuePrint(item, n) {
  // 排队期间可能从原箱切回散件，当前任务必须保留扫码当时的标签。
  const candidates = labelCandidates(item)
  if (!candidates.length || n <= 0) return
  printChain = printChain.then(async () => {
    const labels = await resolveItemLabels(candidates)
    // 用戶 spec 2026-06-18: 出库只打 Label Master 标签,不打条码标签。冇 master → 唔打 + tips。
    if (!labels.length) {
      showToast(`${item.sku} 冇 Label Master 標籤資料,未列印`, 'warning')
      return
    }
    await printLabels(labels, n)
    item.printed += n
    await new Promise((r) => setTimeout(r, PRINT_GAP_MS))
  }).catch((e) => console.error('列印失敗', e))
}

/**
 * Label Master 查找（自动列印 / 手动 🖨 共用 cache，避免重复请求）
 */
// ── Label Master 候选条码 ──────────────────────────────────────
// 重包装母件(如 ASA-114423A / FRIT-113427B)自己常无 master，真 master 在
// 子件真条码上(如 4946842541454)。所以查 master 时按候选条码依次试，
// 第一个查到的就用 —— 等于"按你扫的子件真条码也能查到"。
function labelCandidates(item) {
  const out = []
  const seen = new Set()
  // 同款多件装优先用单件标签，只有母件有资料时仍可回退。
  const pack = packComponent(item)
  const candidates = item.cartonBarcode ? [item.cartonBarcode, item.barcode, pack.barcode]
    : pack ? [pack.barcode, item.barcode] : [item.barcode, ...item.components.map(c => c.barcode)]
  for (let b of candidates) {
    b = (b || '').trim()
    if (b && !seen.has(b)) { seen.add(b); out.push(b) }
  }
  return out
}

// 查单个条码的 master（命中 cache 直接用；loading 则等；否则现查）。永不抛。
async function lookupOne(bc) {
  let cached = labelCache.get(bc)
  if (cached === 'loading') {
    for (let i = 0; i < 50; i++) {
      await new Promise(r => setTimeout(r, 50))
      cached = labelCache.get(bc)
      if (cached !== 'loading') break
    }
  }
  if (cached && cached !== 'loading') return cached
  labelCache.set(bc, 'loading')
  try {
    const res = await labelsApi.lookupByBarcode(bc)
    const val = { product: res.product, labels: res.labels || [] }
    labelCache.set(bc, val)
    return val
  } catch (err) {
    const val = { product: null, labels: [] }
    if (err.handledByInterceptor) { labelCache.delete(bc); return val }
    if (err.response?.data?.error === 'product_not_found') labelCache.set(bc, val)
    else labelCache.delete(bc)
    return val
  }
}

// 按候选条码依次查，返回第一个有 master 的 labels；都没有则 []。
async function resolveItemLabels(candidates) {
  for (const bc of candidates) {
    const r = await lookupOne(bc)
    if (r.labels && r.labels.length) return r.labels
  }
  return []
}

// ============================================================
// 列印 — A 方案：手动按钮触发（跟旧系统一致）
// ============================================================
// 关键时序：
//   1. scanSku 累加成功 → preloadLabel(item) 背景 lookup（fire-and-forget）
//   2. 员工想打标签 → 点表格行的 [🖨️] 按钮 → click 是 user gesture
//   3. printLabelForItem 同步从 cache 读 → 同步调 window.open + print()
//   → user gesture 链完整，浏览器不拦 popup
//
// 罕见 race：员工扫完立刻点按钮，lookup 还没回来 → toast 提示稍后重试

/** 背景预热（不打印）— scanSku 调，预热所有候选条码（母件 + 子件） */
function preloadLabel(item) {
  for (const bc of labelCandidates(item)) {
    if (!labelCache.has(bc)) lookupOne(bc)  // fire-and-forget，结果塞 cache
  }
}

/** 员工手动点 [🖨️] 按钮 — 补印 1 张，不动出库数量；不管「是否列印」开关 */
function printLabelForItem(item) {
  if (!labelCandidates(item).length) {
    showToast(`此商品無條碼`, 'warning')
    return
  }
  queuePrint(item, 1)
  focusSku()   // 手动打印后也把焦点拉回扫码框
}

// ============================================================
// Validate — 一次性提交所有 quantity 触发 button_validate
// ============================================================
async function doValidate(force) {
  if (!pickingId.value || validating.value) return
  validating.value = true
  try {
    const quantities = items.value
      .filter(it => it.sku)
      .map(it => ({ sku: it.sku, qty: it.scanned }))

    const res = await outbound.validateOutbound(pickingId.value, quantities, force)
    // 用戶 spec 2026-06-18: 强制出库 0 件 → 后端取消发货单,提示「已取消」(库存未动)
    if (res && res.cancelled) {
      showToast('🚫 已取消該發貨單(0 件,庫存未動)', 'warning')
    } else {
      showToast('✅ 出庫完成', 'success')
    }
    reset()   // reset 自己會聚焦運單號框
  } catch (err) {
    scanSound(false)
    if (!err.handledByInterceptor) {
      const code = err.response?.data?.error
      let msg = err.response?.data?.detail || err.response?.data?.error || '出庫失敗'
      if (code === 'over_quantity') {
        msg = `⚠️ 超量：${err.response.data.sku} 需求 ${err.response.data.required}，提交 ${err.response.data.received}`
      } else if (code === 'not_complete') {
        // 強制出庫收起咗之後唔可以再叫員工去撳佢(見 SHOW_FORCE_SHIP)
        msg = SHOW_FORCE_SHIP
          ? `⚠️ 未掃滿：剩 ${err.response.data.unscanned} 件，可點「強制出庫」`
          : `⚠️ 未掃滿：剩 ${err.response.data.unscanned} 件`
      } else if (code === 'picking_already_done') {
        msg = '此單已完成出庫'
      }
      showToast(msg, 'error')
    }
  } finally {
    validating.value = false
  }
}

// 强制出库（不加 confirm — 决策：加快操作）
function forceComplete() {
  if (!pickingId.value) return
  doValidate(true)
}

// ============================================================
// 全部出庫 — 掃貨員偷懶工具按鈕（用戶 spec 2026-06-18）
//   貨其實都齊,只係懶得逐件掃 → 一鍵把每個商品「出庫數量」補到「訂單數量」,
//   再走【正常出庫】(force=false,因為補滿後 scanned===required,數量啱晒)。
//   例:出 24 個,只掃咗 2 個 → 點呢個 → 補上剩下 22 個一齊出。
//   ⚠ 偷懶按鈕:永遠唔打印標籤(無視「是否列印」勾選)。
// ============================================================
async function shipAll() {
  if (!pickingId.value || validating.value || !items.value.length) return
  // 把每項出庫數量補滿到訂單數量
  for (const it of items.value) {
    if (it.required > it.scanned) it.scanned = it.required
  }
  // 全部出庫永不打印標籤 —— 直接正常出庫(已補滿,唔使 force)
  await doValidate(false)
}

// ============================================================
// 重置 — 纯前端清空（方案 B：后端没记录扫码进度，不用清）
// ============================================================
// focus=false 淨係畀 onDeactivated 用 —— 離開呢一頁嗰陣唔好搶焦點。
function reset({ focus = true } = {}) {
  orderInput.value = ''
  skuInput.value = ''
  items.value = []
  orderNumber.value = ''
  subOrderNumber.value = ''
  pickingId.value = null
  scanErrors.value = []
  labelCache.clear()
  if (focus) focusOrder()
}

// KeepAlive：离开出庫页（切到其他菜单）即自动重置，
// 回来时是干净空白页，不残留上一手没扫完的订单/进度。
onDeactivated(() => {
  stopFocusGuard()
  reset({ focus: false })
})

// 焦点守卫（触屏大屏 2026-12-17）：扫码枪是键盘输入，焦点不在框里就扫不进去。
// 打印标签的隐藏 iframe 会抢焦点（print 前 iframe.focus()，打完 iframe 删掉后焦点落到 body），
// 触屏上点表格空白处也会让焦点落到 body；固定延时补焦点赶不上异步打印。
// 所以在本页期间每 400ms 看一下：焦点不在任何文字输入框里（body / iframe / 按钮 / 「是否列印」开关）
// 就拉回对应的扫码框。焦点在文字输入框里（员工正在点着打字）时不动，不跟员工抢。
const TEXT_INPUT_TYPES = ['text', 'search', 'number', 'tel', '']
let focusGuardTimer = null
function startFocusGuard() {
  stopFocusGuard()
  focusGuardTimer = setInterval(() => {
    const a = document.activeElement
    const typing = a && (a.tagName === 'TEXTAREA' || a.tagName === 'SELECT'
      || (a.tagName === 'INPUT' && TEXT_INPUT_TYPES.includes(a.type)))
    if (typing) return
    if (pickingId.value) skuInputEl.value?.focus()
    else orderInputEl.value?.focus()
  }, 400)
}
function stopFocusGuard() {
  if (focusGuardTimer) clearInterval(focusGuardTimer)
  focusGuardTimer = null
}

// 一入呢一頁就聚焦運單號框,員工切過嚟可以即刻掃,唔使攞滑鼠撳。
// onMounted = 第一次開;onActivated = KeepAlive 切返轉頭(onDeactivated
// 已經清空咗,所以返到嚟一定係空白頁,聚焦運單號框啱晒)。
onMounted(focusOrder)
onActivated(() => {
  focusOrder()
  startFocusGuard()
  loadMispickStats()   // 第一次开也会触发 onActivated（KeepAlive）
})
</script>

<template>
  <div class="p-4 sm:p-6 lg:p-10">
    <!-- 顶部输入栏 + 操作按钮 -->
    <!-- 手机：纵向堆叠；md+ 横向并排 -->
    <div class="space-y-3 md:space-y-0 md:flex md:items-center md:gap-4 md:flex-wrap mb-5 sm:mb-7">
      <!-- 输入框组 -->
      <input
        ref="orderInputEl"
        v-model="orderInput"
        @keydown.enter="loadOrder"
        class="g-input w-full md:w-[280px]"
        style="height: 46px;"
        placeholder="掃描運單號"
        autocomplete="off"
        :disabled="!!pickingId"
        :title="pickingId ? '已載入訂單，按「重置」才能掃下一單' : ''"
      />
      <input
        ref="skuInputEl"
        v-model="skuInput"
        @keydown.enter="scanSku"
        class="g-input w-full md:w-[280px]"
        style="height: 46px;"
        placeholder="掃描商品條碼"
        autocomplete="off"
        :disabled="!pickingId"
      />

      <!-- 是否列印 toggle + 操作按钮组 — 手机一行装下，md+ 流式 -->
      <!-- toggle 开启：扫一件自动弹列印（iframe 方案）；关闭：员工手动点行内 [🖨️] -->
      <div class="flex items-center gap-2.5 md:gap-2.5 flex-wrap md:flex-nowrap md:ml-auto">
        <div class="g-toggle-wrap">
          <button
            class="g-toggle"
            :class="{ on: printAfterScan }"
            :title="printAfterScan ? '掃一件自動彈列印對話框' : '只能手動點 [🖨️] 列印'"
            @click="printAfterScan = !printAfterScan"
          />
          <span class="text-sm text-gray-500">是否列印</span>
        </div>
        <RefreshButton v-if="pickingId" :on-refresh="refreshNow" />
        <!-- 錯誤執貨：这张单扫过错条码 / 多扫 / 拿少了（扫了但没扫满）才出现，按一下记录并清空去扫下一张 -->
        <button
          v-if="canMispick"
          class="g-btn g-btn-pink"
          :disabled="mispicking"
          title="拿錯貨：記錄一筆錯誤執貨，此單不出庫，清空後掃下一張"
          @click="markMispick"
        >
          {{ mispicking ? '記錄中…' : '錯誤執貨' }}
        </button>
        <button class="g-btn g-btn-teal" @click="reset()">重置</button>
        <button
          class="g-btn g-btn-blue"
          :disabled="!pickingId || validating"
          title="把所有商品補到訂單數量並正常出庫（貨已齊、懶得逐件掃時用）"
          @click="shipAll"
        >
          {{ validating ? '處理中…' : '全部出庫' }}
        </button>
        <!-- 強制出庫:Koro 2026-09-30「暫時不用」→ 先收起, 唔刪。
             要恢復:SHOW_FORCE_SHIP 改返 true(提示文案會一齊跟住回來)。 -->
        <button
          v-if="SHOW_FORCE_SHIP"
          class="g-btn g-btn-pink"
          :disabled="!pickingId || validating"
          @click="forceComplete"
        >
          {{ validating ? '處理中…' : '強制出庫' }}
        </button>
      </div>
    </div>

    <!-- 錯誤執貨統計（近 30 日，平均只算有出貨的日子） -->
    <div v-if="mispickStats" class="text-xs text-gray-500 mb-3 flex items-center gap-3 flex-wrap">
      <span>今日錯誤執貨：<span class="font-semibold" :class="mispickStats.today ? 'text-red-600' : 'text-gray-700'">{{ mispickStats.today }}</span> 單</span>
      <span class="text-gray-300">·</span>
      <span :title="`近 ${mispickStats.days} 日共 ${mispickStats.total} 單，按 ${mispickStats.active_days} 個有出貨的日子平均`">
        近 {{ mispickStats.days }} 日平均：<span class="font-semibold text-gray-700">{{ mispickStats.avg_per_day }}</span> 單/日
      </span>
      <span class="text-gray-300">·</span>
      <span :title="`錯誤執貨 ÷（WMS 出庫單 ${mispickStats.outbound_orders} + 錯誤執貨）`">
        拿錯率：<span class="font-semibold text-gray-700">{{ (mispickStats.rate * 100).toFixed(2) }}%</span>
      </span>
    </div>

    <!-- 当前订单元信息（小行字，方便员工核对） -->
    <div v-if="orderNumber" class="text-xs text-gray-500 mb-3 flex items-center gap-3 flex-wrap">
      <span>運單號：<span class="font-mono font-semibold text-gray-800">{{ orderNumber }}</span></span>
      <span v-if="subOrderNumber" class="text-gray-300">·</span>
      <span v-if="subOrderNumber">訂單號：<span class="font-mono">{{ subOrderNumber }}</span></span>
    </div>

    <!-- 桌面/平板：表格 -->
    <div class="hidden md:block g-card overflow-hidden">
      <table class="g-table">
        <thead>
          <tr>
            <th>SKU</th>
            <th>中文名</th>
            <th class="hidden lg:table-cell">barcode</th>
            <th class="hidden lg:table-cell">其他條碼</th>
            <th class="text-center" title="母件=系統已預留的批次；子件標 * = 庫存最早批次（FEFO 推測）">系統有效期</th>
            <th class="text-center">訂單數量</th>
            <th class="text-center">出庫數量</th>
            <th class="text-center">列印</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="items.length === 0">
            <td :colspan="8" class="text-center py-16 text-gray-300">
              掃描運單號開始出庫核驗
            </td>
          </tr>
          <template v-for="it in items" :key="it.sku">
            <!-- 行高 ≥ 76px 方便手指点；齐数整行转浅绿 -->
            <tr class="h-[76px]" :class="it.scanned >= it.required ? 'bg-green-50' : ''">
              <td class="font-mono font-semibold">{{ it.sku }}</td>
              <td>{{ it.name }}<div v-for="hint in it.skuHints" :key="hint" class="text-sm font-semibold text-blue-800 break-words">{{ hint }}</div></td>
              <td class="hidden lg:table-cell font-mono text-base font-semibold text-gray-700">{{ it.barcode }}</td>
              <td class="hidden lg:table-cell font-mono text-sm text-gray-500">
                <div v-for="b in it.barcodes.filter((x) => x !== it.barcode)" :key="b" class="break-all">{{ b }}</div>
              </td>
              <td class="text-center font-mono text-sm" :class="it.systemExpiry ? 'text-gray-700' : 'text-gray-300'">
                {{ it.systemExpiry || '—' }}
              </td>
              <td class="text-center font-semibold">{{ it.required }}</td>
              <!-- 出库数量：− / 数量 / ＋ / 全數（触屏，先扫一件解锁）。
                   mousedown.prevent：按按钮不抢走扫码框焦点，扫码枪照常能打进去 -->
              <td class="text-center">
                <div class="inline-flex items-center gap-2">
                  <button
                    type="button"
                    class="w-14 h-14 rounded-lg border text-2xl font-bold select-none transition-colors"
                    :class="it.unlocked && it.scanned > 0 && !validating
                      ? 'bg-white border-gray-300 text-gray-700 active:bg-gray-100'
                      : 'bg-gray-100 border-gray-200 text-gray-300 cursor-not-allowed'"
                    :disabled="!it.unlocked || it.scanned <= 0 || validating"
                    @mousedown.prevent
                    @click="qtyMinus(it)"
                  >−</button>
                  <div class="w-16 text-center leading-tight">
                    <div class="text-lg font-bold" :class="it.scanned >= it.required ? 'text-green-600' : 'text-amber-600'">
                      {{ it.scanned }}<span class="text-gray-300 mx-0.5">/</span><span class="text-gray-500">{{ it.required }}</span>
                    </div>
                    <div v-if="!it.unlocked" class="text-[11px] text-gray-400 whitespace-nowrap">先掃一件解鎖</div>
                  </div>
                  <button
                    type="button"
                    class="w-14 h-14 rounded-lg border text-2xl font-bold select-none transition-colors"
                    :class="it.unlocked && !validating
                      ? 'bg-white border-gray-300 text-gray-700 active:bg-gray-100'
                      : 'bg-gray-100 border-gray-200 text-gray-300 cursor-not-allowed'"
                    :disabled="!it.unlocked || validating"
                    @mousedown.prevent
                    @click="qtyPlus(it)"
                  >＋</button>
                  <button
                    type="button"
                    class="h-14 px-4 rounded-lg text-base font-semibold select-none whitespace-nowrap transition-colors"
                    :class="it.scanned >= it.required
                      ? 'bg-gray-200 text-gray-500 cursor-default'
                      : it.unlocked && !validating
                        ? 'bg-green-600 text-white active:bg-green-700'
                        : 'bg-gray-100 text-gray-300 cursor-not-allowed'"
                    :disabled="!it.unlocked || it.scanned >= it.required || validating"
                    @mousedown.prevent
                    @click="qtyFill(it)"
                  >{{ it.scanned >= it.required ? '✓ 已齊' : '全數' }}</button>
                </div>
              </td>
              <td class="text-center">
                <button
                  class="g-btn g-btn-teal"
                  style="padding:10px 16px;font-size:16px;"
                  :disabled="it.scanned === 0"
                  :title="it.scanned === 0 ? '請先掃描此商品' : '補印 1 張標籤'"
                  @mousedown.prevent
                  @click="printLabelForItem(it)"
                >🖨️</button>
                <div class="text-[11px] text-gray-400 mt-1">已印 {{ it.printed }}</div>
              </td>
            </tr>
            <!-- BOM 子件：仓库未组装时拣货员可改扫子件（凑套）。
                 整行加深琥珀色 + 左侧色条，让母子单一眼可辨 -->
            <tr v-for="c in it.components" :key="it.sku + '-' + c.sku" class="bg-amber-100/80 border-l-4 border-amber-400">
              <td class="font-mono text-xs text-amber-800 pl-6">└ {{ c.sku }}</td>
              <td class="text-sm text-amber-900">{{ c.name }}<div v-for="hint in c.skuHints" :key="hint" class="text-sm font-semibold text-blue-800 break-words">{{ hint }}</div></td>
              <td class="hidden lg:table-cell font-mono text-sm font-semibold text-amber-700">{{ c.barcode }}</td>
              <td class="hidden lg:table-cell"></td>
              <td class="text-center font-mono text-xs"
                  :class="c.systemExpiry ? 'text-amber-800' : 'text-amber-300'"
                  :title="c.systemExpiry ? '庫存最早批次（FEFO 推測，非系統預留）' : '此組件無可用批次或未錄有效期'">
                {{ c.systemExpiry ? c.systemExpiry + ' *' : '—' }}
              </td>
              <td class="text-center text-xs text-amber-700">{{ c.requiredQty }}</td>
              <td class="text-center text-xs font-semibold"
                  :class="(it.scanned * c.qtyPer + c.scanned) >= c.requiredQty ? 'text-green-600' : 'text-amber-700'">
                {{ it.scanned * c.qtyPer + c.scanned }}
              </td>
              <td></td>
            </tr>
          </template>
          <tr v-if="pickingId" class="bg-gray-50 font-bold">
            <td :colspan="5" class="text-right hidden lg:table-cell">合計</td>
            <td colspan="3" class="text-right lg:hidden">合計</td>
            <td class="text-center">{{ totalRequired }}</td>
            <td class="text-center">{{ totalScanned }}</td>
            <td></td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- 手机：卡片列表 -->
    <div class="md:hidden">
      <div v-if="items.length === 0" class="g-card p-10 text-center text-gray-300 text-sm">
        掃描運單號開始出庫核驗
      </div>
      <div v-else class="space-y-2">
        <div
          v-for="it in items" :key="it.sku"
          class="g-card p-3"
          :class="it.scanned >= it.required ? 'border-green-200 bg-green-50/30' : ''"
        >
          <div class="flex items-start justify-between gap-3 mb-2">
            <div class="flex-1 min-w-0">
              <div class="font-mono font-semibold text-sm text-gray-800 truncate">{{ it.sku }}</div>
              <div class="text-xs text-gray-600 mt-0.5 line-clamp-2">{{ it.name }}</div>
              <div v-for="hint in it.skuHints" :key="hint" class="text-sm font-semibold text-blue-800 break-words">{{ hint }}</div>
            </div>
            <div class="text-right flex-shrink-0">
              <div class="text-xs text-gray-400">已掃 / 需求</div>
              <div class="text-lg font-bold leading-tight" :class="it.scanned >= it.required ? 'text-green-600' : 'text-amber-600'">
                {{ it.scanned }}<span class="text-gray-300 mx-0.5">/</span><span class="text-gray-500">{{ it.required }}</span>
              </div>
            </div>
          </div>
          <!-- 进度条 -->
          <div class="h-1.5 bg-gray-100 rounded-full overflow-hidden">
            <div
              class="h-full transition-all duration-200"
              :class="it.scanned >= it.required ? 'bg-green-500' : 'bg-amber-500'"
              :style="{ width: Math.min(100, (it.scanned / it.required) * 100) + '%' }"
            ></div>
          </div>
          <!-- 系統有效期(系统预留批次)-->
          <div class="mt-1.5 text-xs flex items-center gap-1">
            <span class="text-gray-400">系統有效期</span>
            <span class="font-mono" :class="it.systemExpiry ? 'text-gray-700' : 'text-gray-300'">
              {{ it.systemExpiry || '—' }}
            </span>
          </div>
          <!-- BOM 子件：未组装时可改扫子件凑套 — 加深琥珀色高亮，母子单一眼可辨 -->
          <div v-if="it.components && it.components.length" class="mt-2 space-y-1">
            <div
              v-for="c in it.components" :key="it.sku + '-' + c.sku"
              class="flex items-center justify-between gap-2 text-xs text-amber-900 px-2 py-1 rounded border-l-4 border-amber-400 bg-amber-100/80"
            >
              <div class="min-w-0 flex-1"><div class="truncate">└ {{ c.name }}</div><div v-for="hint in c.skuHints" :key="hint" class="text-sm font-semibold text-blue-800 break-words">{{ hint }}</div></div>
              <span v-if="c.systemExpiry" class="font-mono flex-shrink-0 text-amber-700/80"
                    title="庫存最早批次（FEFO 推測，非系統預留）">
                {{ c.systemExpiry }} *
              </span>
              <span class="font-mono flex-shrink-0 font-semibold"
                    :class="(it.scanned * c.qtyPer + c.scanned) >= c.requiredQty ? 'text-green-600' : 'text-amber-700'">
                {{ it.scanned * c.qtyPer + c.scanned }}/{{ c.requiredQty }}
              </span>
            </div>
          </div>
          <!-- 底部：barcode 折叠 + 列印按钮 -->
          <div class="mt-2 flex items-center justify-between gap-2 flex-wrap">
            <details v-if="it.barcodes.length" class="text-xs text-gray-500 flex-1 min-w-0">
              <summary class="cursor-pointer">條碼</summary>
              <div class="mt-1 space-y-0.5 font-mono">
                <div v-for="(b, bi) in it.barcodes" :key="b" class="break-all" :class="bi ? 'opacity-70' : ''">{{ b }}</div>
              </div>
            </details>
            <button
              class="g-btn g-btn-teal flex-shrink-0"
              style="padding:5px 14px;font-size:12px;"
              :disabled="it.scanned === 0"
              @click="printLabelForItem(it)"
            >🖨️ 列印</button>
          </div>
        </div>
        <!-- 合计 -->
        <div v-if="pickingId" class="g-card p-3 bg-gray-50 font-bold flex items-center justify-between">
          <span class="text-sm text-gray-700">合計</span>
          <span class="text-base">
            {{ totalScanned }}<span class="text-gray-300 mx-0.5">/</span><span class="text-gray-500">{{ totalRequired }}</span>
          </span>
        </div>
      </div>
    </div>
  </div>
</template>
