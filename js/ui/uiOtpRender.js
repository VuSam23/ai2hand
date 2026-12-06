/**
 * js/ui/uiOtpRender.js — Render danh sách dịch vụ OTP, danh bạ số đã thuê & phiên thuê số
 */
import { isUserLoggedIn } from '../services/adminApi.js';
import { isOtpProduct, isOtpOutOfStock, parseOtpOrderState, getCachedOtpPopularity, sortOtpProductsByPopularity, extractOtpAppKey, buildOtpAppStats } from '../services/otpApi.js';
import { getCheapestVariant } from './uiStoreVariants.js';
import { formatVnd, escapeHtml, formatDateTime } from './uiCommon.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const OTP_SERVICE_RENDER_CAP = 50;
let sortCache = { products: null, len: -1, popMap: null, mode: '', expAt: 0, list: [] };

const getOtpPrice = (p) => getCheapestVariant(p).price || Number(p?.price) || 0;

export function invalidateOtpSortCache() { sortCache.products = null; }

function formatServerLabel(rawServer) {
  const s = String(rawServer ?? '').trim().replace(/^server\s+/i, '').trim();
  return s ? `Server ${s}` : 'Server mặc định';
}

export function getOtpProducts(state) {
  const products = state.products || [];
  const popMap = state.otpPopularity || getCachedOtpPopularity();
  const mode = state.otpSortMode || 'anchor';
  const nowMs = Date.now();
  const expired = sortCache.expAt > 0 && nowMs >= sortCache.expAt;
  if (!expired && sortCache.products === products && sortCache.len === products.length && sortCache.popMap === popMap && sortCache.mode === mode) {
    return sortCache.list;
  }
  const list = products.filter((p) => p.isActive === true && isOtpProduct(p));
  const sorted = sortOtpProductsByPopularity(list, popMap, mode, getOtpPrice);
  let nextExp = 0;
  for (const p of sorted) {
    const ms = Date.parse(p.outOfStockUntil || p.out_of_stock_until || '');
    if (Number.isFinite(ms) && ms > nowMs && (!nextExp || ms < nextExp)) nextExp = ms;
  }
  sortCache = { products, len: products.length, popMap, mode, expAt: nextExp, list: sorted };
  return sorted;
}

export function getSelectedOtpProduct(state, otpProducts) {
  return otpProducts.find((p) => p.id === state.selectedOtpProductId) || otpProducts.find((p) => !isOtpOutOfStock(p)) || null;
}

const cleanServiceName = (raw = '') => String(raw || 'Dịch vụ OTP').split('•')[0].trim() || 'Dịch vụ OTP';

function formatRelativeTime(isoStr) {
  const ts = Date.parse(isoStr || '');
  if (!Number.isFinite(ts)) return '';
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60000));
  if (diffMin < 1) return 'Vừa xong';
  if (diffMin < 60) return `${diffMin} phút trước`;
  if (diffMin < 1440) return `${Math.floor(diffMin / 60)} giờ trước`;
  if (diffMin < 7 * 1440) return `${Math.floor(diffMin / 1440)} ngày trước`;
  return formatDateTime(isoStr);
}

export function buildRentedPhoneDirectory(orders = []) {
  const sorted = [...orders].sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
  const byPhone = new Map();
  for (const order of sorted) {
    const otp = parseOtpOrderState(order);
    const digits = String(otp.phone || '').replace(/\D/g, '');
    if (!otp.isOtp || otp.isCancelled || digits.length < 9) continue;
    const normKey = digits.startsWith('84') && digits.length >= 11 ? `0${digits.slice(2)}` : digits;
    const note = String(order.userNote || '').trim();
    if (!byPhone.has(normKey)) {
      byPhone.set(normKey, {
        phone: otp.phone,
        serviceName: cleanServiceName(order.productName),
        productId: String(order.productId || ''),
        userNote: note,
        createdAt: order.createdAt,
        orderCode: order.orderCode,
      });
    } else if (!byPhone.get(normKey).userNote && note) {
      byPhone.get(normKey).userNote = note;
    }
  }
  return [...byPhone.values()];
}

export function findMatchingHistoryService(directory = [], selectedProduct = null) {
  if (!selectedProduct || directory.length === 0) return '';
  const cleanSel = cleanServiceName(selectedProduct.name).toLowerCase();
  const matched = directory.find(
    (entry) => (selectedProduct.id && entry.productId === selectedProduct.id) || entry.serviceName.toLowerCase() === cleanSel
  );
  return matched ? matched.serviceName : '';
}

export function renderRentedDirectory(state, activeService = 'all') {
  const tabsEl = document.getElementById('otp-history-service-tabs');
  const listEl = document.getElementById('otp-rented-numbers-list');
  if (!tabsEl || !listEl) return 'all';
  if (!isUserLoggedIn()) {
    tabsEl.innerHTML = '';
    listEl.innerHTML = '<div class="empty-state" style="padding:1rem;">Đăng nhập để xem danh bạ số đã thuê theo từng dịch vụ.</div>';
    return 'all';
  }

  const entries = buildRentedPhoneDirectory(state.orders || []);
  const counts = new Map();
  entries.forEach((e) => counts.set(e.serviceName, (counts.get(e.serviceName) || 0) + 1));
  const currentTab = activeService !== 'all' && counts.has(activeService) ? activeService : 'all';

  tabsEl.innerHTML = [
    `<button type="button" class="otp-history-tab ${currentTab === 'all' ? 'is-active' : ''}" data-history-service="all" role="tab" aria-selected="${currentTab === 'all'}"><span>Tất cả</span><span class="otp-history-tab-count">${entries.length}</span></button>`,
    ...[...counts.entries()].map(([svc, cnt]) => {
      const active = currentTab === svc;
      return `<button type="button" class="otp-history-tab ${active ? 'is-active' : ''}" data-history-service="${escapeHtml(svc)}" role="tab" aria-selected="${active}"><span>${escapeHtml(svc)}</span><span class="otp-history-tab-count">${cnt}</span></button>`;
    }),
  ].join('');

  const visible = currentTab === 'all' ? entries : entries.filter((e) => e.serviceName === currentTab);
  if (visible.length === 0) {
    listEl.innerHTML = '<div class="empty-state" style="padding:1rem;">Chưa có số nào từng thuê thành công.</div>';
    return currentTab;
  }

  listEl.innerHTML = visible.map((e) => {
    const head = e.phone.length > 3 ? e.phone.slice(0, -3) : '';
    const tail = e.phone.slice(-3);
    const relTime = formatRelativeTime(e.createdAt);
    return `<div class="otp-rented-item"><div class="otp-rented-left"><div class="otp-rented-top"><span class="otp-rented-phone">${escapeHtml(head)}<strong class="otp-phone-tail">${escapeHtml(tail)}</strong></span><span class="otp-rented-svc-badge">${escapeHtml(e.serviceName)}</span></div><div class="otp-rented-meta">${e.userNote ? `<span class="otp-rented-note">📝 ${escapeHtml(e.userNote)}</span>` : ''}${relTime ? `<span>${escapeHtml(relTime)}</span>` : ''}</div></div><button type="button" class="btn-rerent-item" data-phone="${escapeHtml(e.phone)}" data-product-id="${escapeHtml(e.productId)}" data-order-code="${escapeHtml(e.orderCode)}">Thuê lại</button></div>`;
  }).join('');
  return currentTab;
}

export function renderOtpServiceList(state, otpProducts, { autoSelectFirst = false } = {}) {
  const listEl = document.getElementById('otp-service-list');
  const sumEl = document.getElementById('otp-selected-summary');
  const rentBtn = document.getElementById('otp-rent-btn');
  const rerentBtn = document.getElementById('otp-rerent-btn');
  if (!listEl) return;

  const nowMs = Date.now();
  const q = (document.getElementById('otp-service-search')?.value || '').trim().toLowerCase();
  const popMap = state.otpPopularity || getCachedOtpPopularity();
  const rankById = new Map(otpProducts.map((p, idx) => [p.id, idx]));
  const filtered = otpProducts.filter((p) => {
    if (state.otpSmsOnly && /call\s*only/i.test(String(p.name || ''))) return false;
    if (state.otpInStockOnly && isOtpOutOfStock(p, nowMs)) return false;
    return !q || p.name.toLowerCase().includes(q) || String(p.providerConfig?.server ?? '').toLowerCase().includes(q);
  });
  const appStats = buildOtpAppStats(filtered, popMap, getOtpPrice);
  const prevSel = filtered.find((p) => p.id === state.selectedOtpProductId) || null;
  const firstAvail = filtered.find((p) => !isOtpOutOfStock(p, nowMs)) || null;
  if (autoSelectFirst || !prevSel || (!state.otpAllowSelectOos && isOtpOutOfStock(prevSel, nowMs) && firstAvail)) {
    state.selectedOtpProductId = firstAvail?.id || null;
  }
  state.otpAllowSelectOos = false;
  const selected = filtered.find((p) => p.id === state.selectedOtpProductId) || null;
  const limit = Math.max(OTP_SERVICE_RENDER_CAP, Number(state.otpServiceRenderLimit) || OTP_SERVICE_RENDER_CAP);
  const visible = filtered.slice(0, limit);
  const remaining = Math.max(0, filtered.length - visible.length);
  const limitNoteHtml = remaining > 0
    ? `<div class="otp-list-limit-note"><span>Đang hiển thị <strong>${visible.length}</strong> / <strong>${filtered.length}</strong> dịch vụ — gõ tên ứng dụng để lọc chính xác hơn.</span><button type="button" class="btn btn-ghost otp-show-more-btn" data-otp-show-more="1">Xem thêm (+${Math.min(OTP_SERVICE_RENDER_CAP, remaining)})</button></div>`
    : '';

  listEl.innerHTML = filtered.length === 0
    ? '<div class="empty-state">Chưa có dịch vụ thuê OTP phù hợp.</div>'
    : `${visible.map((p) => {
        const price = getOtpPrice(p);
        const srv = formatServerLabel(p.providerConfig?.server);
        const isSel = selected?.id === p.id;
        const oos = isOtpOutOfStock(p, nowMs);
        const rankIdx = rankById.get(p.id) ?? 999;
        const rentCount = Math.max(0, Number(popMap?.[p.id] || 0));
        const stat = appStats.get(extractOtpAppKey(p.name));
        const hasRange = Boolean(stat && stat.count >= 2 && stat.maxPrice > stat.minPrice);
        const badges = [
          oos ? '<span class="otp-pos-badge is-oos">Hết số</span>' : '',
          hasRange && price === stat.maxPrice ? '<span class="otp-pos-badge is-anchor">👑 Tỷ lệ cao</span>' : '',
          hasRange && price === stat.minPrice ? '<span class="otp-pos-badge is-saving">Tiết kiệm</span>' : '',
          /call\s*only/i.test(String(p.name || '')) ? '<span class="otp-pos-badge is-call">Call Only</span>' : '',
          rankIdx < 8 && rentCount >= 5 ? `<span class="otp-pop-badge is-count">Đã thuê ${rentCount} lượt</span>` : '',
        ].join('');
        return `<button type="button" class="otp-service-item ${isSel ? 'is-selected' : ''} ${oos ? 'is-out-of-stock' : ''}" data-otp-product-id="${escapeHtml(p.id)}" role="option" aria-selected="${isSel}"><span class="otp-service-meta"><span class="otp-service-title-row"><span class="otp-service-name">${escapeHtml(p.name)}</span>${badges}</span><span class="otp-service-sub">${escapeHtml(srv)} • ID ${escapeHtml(String(p.providerConfig?.serviceId ?? '—'))}</span></span><strong class="otp-service-price">${formatVnd(price)}</strong></button>`;
      }).join('')}${limitNoteHtml}`;

  if (sumEl && rentBtn) {
    const rentSpan = rentBtn.querySelector('span');
    const selOos = Boolean(selected && isOtpOutOfStock(selected, nowMs));
    if (!selected) {
      sumEl.hidden = true;
      rentBtn.disabled = true;
      if (rentSpan) rentSpan.textContent = filtered.length > 0 ? 'Tạm hết số' : 'Thuê số ngay (Trừ ví)';
      if (rerentBtn) rerentBtn.disabled = true;
    } else {
      const price = getCheapestVariant(selected).price || selected.price;
      const appKey = extractOtpAppKey(selected.name);
      const hasAltInStock = selOos && otpProducts.some((p) => p.id !== selected.id && extractOtpAppKey(p.name) === appKey && !isOtpOutOfStock(p, nowMs));
      sumEl.hidden = false;
      sumEl.innerHTML = `<span>Đã chọn: <strong>${escapeHtml(selected.name)}</strong> (${escapeHtml(state.selectedOtpNetwork || 'Ngẫu nhiên')})${selOos ? ' • <strong style="color:#b91c1c;">Tạm hết số</strong>' : ''}</span><strong>${formatVnd(price)}</strong>`;
      rentBtn.disabled = selOos || price < 1000;
      if (rentSpan) rentSpan.textContent = selOos ? (hasAltInStock ? 'Tạm hết số (Chọn server khác)' : 'Tạm hết số') : 'Thuê số ngay (Trừ ví)';
      if (rerentBtn) rerentBtn.disabled = selOos || price < 1000;
    }
  }
}

function renderNoteSlotHtml(order, noteDrafts) {
  const codeAttr = escapeHtml(order.orderCode);
  if (noteDrafts.has(order.orderCode)) {
    const draftVal = escapeHtml(noteDrafts.get(order.orderCode) ?? '');
    return `
      <div class="otp-note-slot" data-note-slot="${codeAttr}">
        <div class="otp-note-editor" data-note-editor="${codeAttr}">
          <input type="text" class="form-input otp-note-input" maxlength="200" data-note-input="${codeAttr}" value="${draftVal}" placeholder="VD: Acc Shopee 01, Gmail chính..." autocomplete="off" />
          <button type="button" class="btn btn-primary otp-note-save-btn" data-otp-action="save-note" data-order-code="${codeAttr}">Lưu</button>
          <button type="button" class="btn btn-ghost otp-note-cancel-btn" data-otp-action="cancel-note" data-order-code="${codeAttr}">Hủy</button>
        </div>
      </div>`;
  }
  return `
    <div class="otp-note-slot" data-note-slot="${codeAttr}">
      <div class="otp-note-bar">
        ${order.userNote ? `<span class="otp-note-display">📝 ${escapeHtml(order.userNote)}</span>` : '<span class="acc-order-sub">Chưa có ghi chú</span>'}
        <button type="button" class="copy-btn otp-note-edit-btn" data-otp-action="edit-note" data-order-code="${codeAttr}">✏️ ${order.userNote ? 'Sửa ghi chú' : 'Ghi chú'}</button>
      </div>
    </div>`;
}

function renderSessionCard(order, otp, noteDrafts) {
  const statusPill = otp.isCancelled ? '<span class="otp-status-pill is-cancelled">Đã hủy số</span>'
    : otp.otp ? '<span class="otp-status-pill is-received">Đã nhận OTP</span>'
    : otp.isExpired ? '<span class="otp-status-pill is-expired">Hết hạn</span>'
    : '<span class="otp-status-pill is-waiting"><span class="pulse-dot" aria-hidden="true"></span>Đang chờ OTP</span>';

  const canReRent = Boolean(otp.phone && (otp.otp || otp.isExpired));
  const phoneRow = otp.phone
    ? `<div class="otp-phone-row"><div><div class="acc-order-sub">Số điện thoại nhận mã</div><span class="otp-phone-big">${escapeHtml(otp.phone)}</span></div><div style="display:flex;align-items:center;gap:0.35rem;flex-wrap:wrap;"><button type="button" class="copy-btn" data-copy-raw="${escapeHtml(otp.phone)}" title="Sao chép SĐT"><svg class="icon" aria-hidden="true"><use href="#icon-copy" /></svg><span>Copy SĐT</span></button>${canReRent ? `<button type="button" class="copy-btn otp-rerent-inline-btn" data-otp-action="rerent" data-order-code="${escapeHtml(order.orderCode)}" data-product-id="${escapeHtml(order.productId || '')}" data-phone="${escapeHtml(otp.phone)}" title="Thuê lại số này">Thuê lại</button>` : ''}</div></div>` : '';

  const otpBox = otp.otp
    ? `<div class="otp-code-box"><div class="otp-code-row"><div><div class="acc-order-sub">Mã OTP</div><span class="otp-code-big">${escapeHtml(otp.otp)}</span></div><button type="button" class="copy-btn" data-copy-raw="${escapeHtml(otp.otp)}" title="Sao chép OTP"><svg class="icon" aria-hidden="true"><use href="#icon-copy" /></svg><span>Copy OTP</span></button></div>${otp.smsContent ? `<div class="acc-order-sub">Tin nhắn: ${escapeHtml(otp.smsContent)}</div>` : ''}</div>`
    : `<div class="otp-code-box"><div class="acc-order-sub">${otp.isCancelled ? 'Phiên thuê số đã hủy.' : otp.isExpired ? 'Đã hết thời gian chờ tin nhắn OTP.' : 'Đang chờ SMS đổ về (tự kiểm tra mỗi 5s)...'}</div></div>`;

  const countdownHtml = otp.isPending && otp.expireMs > 0
    ? `<span class="acc-order-sub">Còn lại: <strong class="otp-page-countdown" data-otp-expire="${otp.expireMs}">--:--</strong></span>`
    : `<span class="acc-order-sub">#${escapeHtml(order.orderCode)} • ${escapeHtml(formatDateTime(order.createdAt))}</span>`;

  const actionBtns = otp.isPending
    ? `<div style="display:flex;gap:0.45rem;flex-wrap:wrap;"><button type="button" class="btn btn-primary" data-otp-action="check" data-order-code="${escapeHtml(order.orderCode)}">Lấy mã OTP</button><button type="button" class="btn btn-ghost text-error" data-otp-action="cancel" data-order-code="${escapeHtml(order.orderCode)}">Hủy số</button></div>`
    : !otp.otp && !otp.isCancelled ? `<button type="button" class="btn btn-ghost" data-otp-action="check" data-order-code="${escapeHtml(order.orderCode)}">Kiểm tra lại</button>` : '';

  return `<article class="otp-session-card"><div class="otp-session-top"><strong>${escapeHtml(order.productName)}</strong>${statusPill}</div>${phoneRow}${renderNoteSlotHtml(order, noteDrafts)}${otpBox}<div class="otp-session-actions">${countdownHtml}${actionBtns}</div></article>`;
}

export function renderOtpSessionsList(state, noteDrafts = new Map()) {
  const wrap = document.getElementById('otp-sessions-list');
  if (!wrap) return;
  if (!isUserLoggedIn()) {
    wrap.innerHTML = `<div class="empty-state"><p>Đăng nhập tài khoản để thuê số và xem mã OTP trực tiếp tại đây.</p><button type="button" class="btn btn-primary" data-tab="admin-login">Đăng nhập ngay</button></div>`;
    return;
  }

  const focusedCode = document.activeElement?.dataset?.noteInput || '';
  const liveEditors = new Map();
  wrap.querySelectorAll('[data-note-editor]').forEach((ed) => {
    const code = ed.dataset.noteEditor;
    if (code && noteDrafts.has(code)) liveEditors.set(code, ed);
  });

  const q = (document.getElementById('otp-session-search')?.value || '').trim().toLowerCase();
  const now = Date.now();
  const list = (state.orders || [])
    .map((o) => ({ order: o, otp: parseOtpOrderState(o) }))
    .filter(({ order, otp }) => otp.isOtp && (otp.isPending || now - (Date.parse(order.createdAt) || 0) <= DAY_MS) && (!q || String(otp.phone || '').toLowerCase().includes(q) || String(order.userNote || '').toLowerCase().includes(q)));

  wrap.innerHTML = list.length === 0
    ? `<div class="empty-state">${q ? 'Không tìm thấy phiên thuê phù hợp với SĐT hoặc ghi chú này.' : 'Bạn chưa có phiên thuê OTP nào trong 24 giờ qua. Chọn dịch vụ bên trái để bắt đầu!'}</div>`
    : list.map(({ order, otp }) => renderSessionCard(order, otp, noteDrafts)).join('');

  liveEditors.forEach((liveEd, code) => {
    const slot = [...wrap.querySelectorAll('[data-note-slot]')].find((el) => el.dataset.noteSlot === code);
    if (slot) {
      slot.replaceChildren(liveEd);
      if (focusedCode === code) liveEd.querySelector('input')?.focus();
    }
  });
}
