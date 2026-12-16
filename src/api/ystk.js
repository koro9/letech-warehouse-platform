import http from './http'

/**
 * 年底盤點系統（Odoo 模組 le_stocktake）— 電腦版（主管看帳 + 按流程按鈕）
 * 后端：le_stocktake/controllers/wms.py，路径前缀 /api/warehouse/ystk/
 *
 * 讀：WMS 登入的人都能看；寫（建場次 / 交接 / 盤點 / 校正 / 並軌）：Odoo 庫存管理員
 */

/** 場次列表 → { sessions: [{ id, name, state, state_label, location, create_date }], can_manage } */
export function getSessions() {
  return http.get('/warehouse/ystk/sessions')
}

/** 新場次（草稿，不影響任何庫存） → { session } */
export function createSession({ name, note } = {}) {
  return http.post('/warehouse/ystk/session', { name, note })
}

/** 總覽 → { session, steps, stats, job, messages, zone_batches, can_manage } */
export function getOverview(sessionId) {
  return http.get('/warehouse/ystk/overview', { params: { session_id: sessionId } })
}

/**
 * 流程按鈕：op = start_handover | continue | start_counting | set_batch | collect_counts | rebase | start_merge | note
 * start_handover / start_merge 要帶 { confirm: 場次名稱 }
 */
export function sessionOp(sessionId, op, body = {}) {
  return http.post(`/warehouse/ystk/session/${sessionId}/${op}`, body, { timeout: 300000 })
}

/** 盤點出貨單 → { total, page, page_size, deliveries: [...] } */
export function getDeliveries(params) {
  return http.get('/warehouse/ystk/deliveries', { params })
}

/** 盤點出貨單明細 → { delivery, lines: [{ ..., allocations }], moves } */
export function getDelivery(id) {
  return http.get(`/warehouse/ystk/delivery/${id}`)
}

/** 盤點流水 → { total, page, page_size, moves: [...] } */
export function getMoves(params) {
  return http.get('/warehouse/ystk/moves', { params })
}

/** 實盤差額（產品 × 到期日）→ { total, page, page_size, sum, rows: [{ product, expiry, A, S, expected, C, D }] } */
export function getDiff(params) {
  return http.get('/warehouse/ystk/diff', { params, timeout: 120000 })
}
