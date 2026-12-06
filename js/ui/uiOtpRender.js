/**
 * js/ui/uiOtpRender.js — Render danh sách dịch vụ OTP, danh bạ số đã thuê & phiên thuê số
 */
import { hasUserAuthSession } from '../services/authRefresh.js';
import { isOtpProduct, isOtpOutOfStock, parseOtpOrderState, getCachedOtpPopularity, sortOtpProductsByPopularity } from '../services/otpApi.js';
import { normalizeAppGroupName, getTopPopularGroupKeys, groupOtpProducts } from '../services/otpGrouping.js';
import { getCheapestVariant } from './uiStoreVariants.js';
import { formatVnd, escapeHtml, formatDateTime } from './uiCommon.js';
export { renderOtpSessionsList } from './uiOtpSessionsRender.js';

const OTP_GROUP_RENDER_CAP = 40;
let sortCache = { products: null, len: -1, popMap: null, mode: '', expAt: 0, list: [], popularKeys: new Set() };
let groupCache = { ref: null, popMap: null, mode: '', q: '', sms: false, oos: false, expAt: 0, groups: [] };

const getOtpPrice = (p) => getCheapestVariant(p).price || Number(p?.price) || 0;

export function invalidateOtpSortCache() { sortCache.products = null; groupCache.ref = null; }

function formatServerLabel(rawServer) {
  const s = String(rawServer ?? '').trim().replace(/^server\s+/i, '').trim();
  return s ? `Server ${s}` : 'Server mặc định';
}

function getNextCooldownExpiry(list, nowMs) {
  let nextExp = 0;
  for (const p of list) {
    const ms = Date.parse(p.outOfStockUntil || p.out_of_stock_until || '');
    if (Number.isFinite(ms) && ms > nowMs && (!nextExp || ms < nextExp)) nextExp = ms;
  }
  return nextExp;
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
  const popularKeys = getTopPopularGroupKeys(sorted, popMap, 8);
  sortCache = { products, len: products.length, popMap, mode, expAt: getNextCooldownExpiry(sorted, nowMs), list: sorted, popularKeys };
  groupCache.ref = null;
  return sorted;
}

function getFilteredOtpGroups(state, otpProducts, q) {
  const popMap = state.otpPopularity || getCachedOtpPopularity();
  const mode = state.otpSortMode || 'anchor';
  const sms = Boolean(state.otpSmsOnly);
  const oosOnly = Boolean(state.otpInStockOnly);
  const nowMs = Date.now();
  const expired = groupCache.expAt > 0 && nowMs >= groupCache.expAt;
  if (!expired && groupCache.ref === otpProducts && groupCache.popMap === popMap && groupCache.mode === mode && groupCache.q === q && groupCache.sms === sms && groupCache.oos === oosOnly) {
    return groupCache.groups;
  }
  const filtered = otpProducts.filter((p) => {
    if (sms && /call\s*only/i.test(String(p.name || ''))) return false;
    if (oosOnly && isOtpOutOfStock(p, nowMs)) return false;
    if (!q) return true;
    const grp = normalizeAppGroupName(p.name).toLowerCase();
    return p.name.toLowerCase().includes(q) || grp.includes(q) || String(p.providerConfig?.server ?? '').toLowerCase().includes(q);
  });
  const popularKeys = sortCache.products ? sortCache.popularKeys : getTopPopularGroupKeys(otpProducts, popMap, 8);
  const groups = groupOtpProducts(filtered, { popularityMap: popMap, sortMode: mode, getPrice: getOtpPrice, nowMs, popularKeys });
  groupCache = { ref: otpProducts, popMap, mode, q, sms, oos: oosOnly, expAt: getNextCooldownExpiry(filtered, nowMs), groups };
  return groups;
}

export function getSelectedOtpProduct(state, otpProducts) {
  return otpProducts.find((p) => p.id === state.selectedOtpProductId) || null;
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
  if (!hasUserAuthSession(state)) {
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

function renderChildServiceHtml(p, group, selected, popMap, rankById, nowMs) {
  const price = getOtpPrice(p);
  const srv = formatServerLabel(p.providerConfig?.server);
  const isSel = selected?.id === p.id;
  const oos = isOtpOutOfStock(p, nowMs);
  const rankIdx = rankById.get(p.id) ?? 999;
  const rentCount = Math.max(0, Number(popMap?.[p.id] || 0));
  const hasRange = group.items.length >= 2 && group.maxPrice > group.minPrice;
  const badges = [
    oos ? '<span class="otp-pos-badge is-oos">Hết số</span>' : '',
    hasRange && price === group.maxPrice ? '<span class="otp-pos-badge is-anchor">👑 Tỷ lệ cao</span>' : '',
    hasRange && price === group.minPrice ? '<span class="otp-pos-badge is-saving">Tiết kiệm</span>' : '',
    /call\s*only/i.test(String(p.name || '')) ? '<span class="otp-pos-badge is-call">Call Only</span>' : '',
    rankIdx < 8 && rentCount >= 5 ? `<span class="otp-pop-badge is-count">Đã thuê ${rentCount} lượt</span>` : '',
  ].join('');
  return `<button type="button" class="otp-service-item ${isSel ? 'is-selected' : ''} ${oos ? 'is-out-of-stock' : ''}" data-otp-product-id="${escapeHtml(p.id)}" role="option" aria-selected="${isSel}"><span class="otp-service-main"><span class="otp-service-name" title="${escapeHtml(p.name)}">${escapeHtml(p.name)}</span>${badges}</span><span class="otp-service-sub">${escapeHtml(srv)} • ID ${escapeHtml(String(p.providerConfig?.serviceId ?? '—'))}</span><strong class="otp-service-price">${formatVnd(price)}</strong></button>`;
}

export function renderOtpServiceList(state, otpProducts, { autoSelectFirst = false, autoExpandSearch = false } = {}) {
  const listEl = document.getElementById('otp-service-list');
  const inlineEl = document.getElementById('otp-selected-inline');
  const rentBtn = document.getElementById('otp-rent-btn');
  const rerentBtn = document.getElementById('otp-rerent-btn');
  if (!listEl) return;

  const nowMs = Date.now();
  const q = (document.getElementById('otp-service-search')?.value || '').trim().toLowerCase();
  const popMap = state.otpPopularity || getCachedOtpPopularity();
  const rankById = new Map(otpProducts.map((p, idx) => [p.id, idx]));
  const groups = getFilteredOtpGroups(state, otpProducts, q);

  if (autoExpandSearch) state.expandedOtpGroup = q ? (groups[0]?.groupName || null) : null;
  const openKey = String(state.expandedOtpGroup || '').toLowerCase();
  let openGroup = openKey ? (groups.find((g) => g.groupName.toLowerCase() === openKey) || null) : null;
  if (!openGroup) state.expandedOtpGroup = null;
  else state.expandedOtpGroup = openGroup.groupName;

  if (openGroup) {
    const prevSel = openGroup.items.find((p) => p.id === state.selectedOtpProductId) || null;
    const firstAvail = openGroup.items.find((p) => !isOtpOutOfStock(p, nowMs)) || null;
    if (autoSelectFirst || autoExpandSearch || !prevSel || (!state.otpAllowSelectOos && isOtpOutOfStock(prevSel, nowMs) && firstAvail)) {
      state.selectedOtpProductId = firstAvail?.id || null;
    }
  } else {
    state.selectedOtpProductId = null;
  }
  state.otpAllowSelectOos = false;
  const selected = openGroup?.items.find((p) => p.id === state.selectedOtpProductId) || null;

  const limit = Math.max(OTP_GROUP_RENDER_CAP, Number(state.otpServiceRenderLimit) || OTP_GROUP_RENDER_CAP);
  const visibleGroups = groups.slice(0, limit);
  const remaining = Math.max(0, groups.length - visibleGroups.length);
  const limitNoteHtml = remaining > 0
    ? `<div class="otp-list-limit-note"><span>Đang hiển thị <strong>${visibleGroups.length}</strong> / <strong>${groups.length}</strong> ứng dụng — gõ tên ứng dụng để lọc chính xác hơn.</span><button type="button" class="btn btn-ghost otp-show-more-btn" data-otp-show-more="1">Xem thêm (+${Math.min(OTP_GROUP_RENDER_CAP, remaining)})</button></div>`
    : '';

  listEl.innerHTML = groups.length === 0
    ? '<div class="empty-state">Chưa có dịch vụ thuê OTP phù hợp.</div>'
    : `${visibleGroups.map((g) => {
        const isOpen = g.groupName === state.expandedOtpGroup;
        const priceRange = g.minPrice === g.maxPrice ? formatVnd(g.minPrice) : `${formatVnd(g.minPrice)} – ${formatVnd(g.maxPrice)}`;
        const childrenHtml = isOpen ? `<div class="otp-group-children" role="listbox">${g.items.map((p) => renderChildServiceHtml(p, g, selected, popMap, rankById, nowMs)).join('')}</div>` : '';
        return `<div class="otp-group-wrap ${isOpen ? 'is-open' : ''}"><button type="button" class="otp-group-card ${isOpen ? 'is-open' : ''} ${g.activeCount === 0 ? 'is-out-of-stock' : ''}" data-otp-group="${escapeHtml(g.groupName)}" aria-expanded="${isOpen}"><span class="otp-group-left"><strong class="otp-group-name">${escapeHtml(g.groupName)}</strong>${g.isPopular ? '<span class="otp-pop-badge">🔥 Phổ biến</span>' : ''}</span><span class="otp-group-right"><span class="otp-group-count">${g.items.length} gói</span>${g.activeCount === 0 ? '<span class="otp-pos-badge is-oos">Hết số</span>' : ''}<strong class="otp-group-price">• ${escapeHtml(priceRange)}</strong><span class="otp-group-arrow" aria-hidden="true">▾</span></span></button>${childrenHtml}</div>`;
      }).join('')}${limitNoteHtml}`;

  if (rentBtn) {
    const rentSpan = rentBtn.querySelector('span');
    const selOos = Boolean(selected && isOtpOutOfStock(selected, nowMs));
    if (!selected) {
      if (inlineEl) { inlineEl.hidden = true; inlineEl.textContent = ''; }
      rentBtn.disabled = true;
      rentBtn.title = openGroup && openGroup.activeCount === 0 ? 'Tất cả gói của ứng dụng này đang tạm hết số' : 'Chọn ứng dụng và gói dịch vụ để thuê số';
      if (rentSpan) rentSpan.textContent = openGroup && openGroup.activeCount === 0 ? 'Tạm hết số' : 'Thuê ngay';
      if (rerentBtn) rerentBtn.disabled = true;
    } else {
      const price = getCheapestVariant(selected).price || selected.price;
      const hasAltInStock = selOos && openGroup.items.some((p) => p.id !== selected.id && !isOtpOutOfStock(p, nowMs));
      if (inlineEl) {
        inlineEl.hidden = false;
        inlineEl.innerHTML = `<strong>${escapeHtml(selected.name)}</strong>${selOos ? ' • <span style="color:#b91c1c;">Hết số</span>' : ''}`;
      }
      rentBtn.disabled = selOos || price < 1000;
      rentBtn.title = selOos ? 'Gói này tạm hết số' : `Thuê ${selected.name} (${state.selectedOtpNetwork || 'Ngẫu nhiên'}) — ${formatVnd(price)}`;
      if (rentSpan) rentSpan.textContent = selOos ? (hasAltInStock ? 'Tạm hết số (Chọn server khác)' : 'Tạm hết số') : `Thuê ngay • ${formatVnd(price)}`;
      if (rerentBtn) rerentBtn.disabled = selOos || price < 1000;
    }
  }
}
