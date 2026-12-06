/**
 * js/ui/uiOtp.js — Trang Thuê SIM Nhận Mã OTP (#view-otp)
 */
import { hasUserAuthSession } from '../services/authRefresh.js';
import { lookupOrders } from '../services/supabaseApi.js';
import { callOtpAction, rentOtpViaWallet, updateOrderNote, fetchOtpServicePopularity, applyOtpResultToOrder, isOtpOutOfStock } from '../services/otpApi.js';
import { normalizeAppGroupName } from '../services/otpGrouping.js';
import { getCheapestVariant } from './uiStoreVariants.js';
import { syncWalletUi } from './uiWallet.js';
import { formatVnd, showToast, copyText } from './uiCommon.js';
import { openConfirmDialog } from './uiDialog.js';
import { syncOtpPageWatchers, stopOtpPageWatchers, startOtpAutoPolling } from './uiOtpWatchers.js';
export { stopOtpPageWatchers };
import { getOtpProducts, getSelectedOtpProduct, renderOtpServiceList, renderOtpSessionsList, buildRentedPhoneDirectory, findMatchingHistoryService, renderRentedDirectory, invalidateOtpSortCache } from './uiOtpRender.js';

let selectedHistoryService = 'all';
let hasLoadedPopularity = false;
let hasLoadedOtpOrders = false;
const noteDrafts = new Map();

export function renderOtpView(state) {
  const otpProducts = getOtpProducts(state);
  renderOtpServiceList(state, otpProducts);
  renderOtpSessionsList(state, noteDrafts);
  syncOtpPageWatchers(state, () => renderOtpView(state));
  try { selectedHistoryService = renderRentedDirectory(state, selectedHistoryService); } catch (e) { console.warn('[OTP history render]', e); }
  if (!hasLoadedPopularity) {
    hasLoadedPopularity = true;
    fetchOtpServicePopularity().then((map) => { state.otpPopularity = map; if (state.activeView === 'otp') renderOtpServiceList(state, getOtpProducts(state)); });
  }
  if (hasUserAuthSession(state) && !hasLoadedOtpOrders) {
    hasLoadedOtpOrders = true;
    lookupOrders().then((remote) => {
      if (!Array.isArray(remote) || remote.length === 0) return;
      const seen = new Set(remote.map((o) => o.orderCode));
      state.orders = [...(state.orders || []).filter((o) => !seen.has(o.orderCode)), ...remote];
      if (state.activeView === 'otp') renderOtpView(state);
    }).catch(() => {});
  }
}

export function bindOtpEvents({ state, switchView }) {
  const promptShortfallTopup = async (prod, balNow, price) => {
    const need = Math.max(10000, Math.round(price - balNow));
    const ok = await openConfirmDialog({ title: 'Số dư ví không đủ', message: `Số dư hiện tại (${formatVnd(balNow)}) chưa đủ để thuê ${prod.name} (${formatVnd(price)}). Nạp thêm ${formatVnd(need)} vào ví?`, confirmLabel: `Nạp ${formatVnd(need)}` });
    if (ok) {
      document.dispatchEvent(new CustomEvent('wallet:topup-open', {
        detail: { amount: need, reason: `Nạp thêm để thuê OTP ${prod.name} (${formatVnd(price)}).` },
      }));
    }
  };

  const executeOtpRent = async (prod, reRentPhone = '', noteOverride = null) => {
    if (!hasUserAuthSession(state)) {
      showToast('Vui lòng đăng nhập để thuê số OTP.', 'info');
      return switchView('admin-login');
    }
    if (!prod) return showToast('Vui lòng chọn dịch vụ OTP.', 'error');
    const price = getCheapestVariant(prod).price || prod.price || 0;
    if (price >= 1000 && Number(state.walletBalance || 0) < price) {
      return promptShortfallTopup(prod, Number(state.walletBalance || 0), price);
    }

    const noteInput = document.getElementById('otp-new-note');
    const rawNote = noteOverride !== null ? noteOverride : (noteInput?.value || '');
    const userNote = String(rawNote || '').trim().slice(0, 200);

    const rentBtn = document.getElementById('otp-rent-btn');
    const rerentBtn = document.getElementById('otp-rerent-btn');
    const rentSpan = rentBtn?.querySelector('span');
    const prevLabel = rentSpan?.textContent || 'Thuê số ngay (Trừ ví)';
    if (rentBtn) rentBtn.disabled = true;
    if (rerentBtn) rerentBtn.disabled = true;
    if (rentSpan) rentSpan.textContent = 'Đang lấy số...';
    if (rerentBtn && reRentPhone) rerentBtn.textContent = 'Đang thuê lại...';
    let synced = false;
    try {
      const res = await rentOtpViaWallet({ productId: prod.id, network: state.selectedOtpNetwork || '', reRentPhone, userNote });
      if (res.balance !== undefined && Number.isFinite(Number(res.balance))) state.walletBalance = Number(res.balance);
      syncWalletUi(state);
      const ordObj = res.order || { orderCode: `OTP${Date.now()}`, productId: prod.id, productName: prod.name, status: 'PAID', createdAt: new Date().toISOString(), providerOrderId: res.phone || 'pending', credentials: res.phone ? [`SĐT: ${res.phone} (Đang chờ mã OTP...)`] : [], rawProviderResponse: { data: { phone: res.phone || '' } }, userNote };
      state.orders = [ordObj, ...(state.orders || []).filter((o) => o.orderCode !== ordObj.orderCode)];
      const sessSearch = document.getElementById('otp-session-search');
      if (sessSearch) sessSearch.value = '';
      if (reRentPhone && document.getElementById('otp-rerent-phone')) document.getElementById('otp-rerent-phone').value = '';
      if (noteOverride === null && noteInput) noteInput.value = '';
      renderOtpSessionsList(state, noteDrafts);
      startOtpAutoPolling(state, () => renderOtpView(state));
      try { syncServiceAndHistory(false); } catch (e) { console.warn('[OTP syncServiceAndHistory]', e); }
      synced = true;
      showToast(res.warning || (reRentPhone ? 'Thuê lại số thành công! Đang chờ mã OTP...' : 'Thuê số thành công! Đang chờ mã OTP...'), res.warning ? 'info' : 'success');
    } catch (err) {
      if (typeof err?.balance === 'number') { state.walletBalance = err.balance; syncWalletUi(state); }
      const errMsg = String(err?.message || '');
      const isOos = err?.outOfStock === true;
      if (isOos) {
        prod.outOfStockUntil = prod.out_of_stock_until = err?.outOfStockUntil || new Date(Date.now() + 10 * 60 * 1000).toISOString();
        invalidateOtpSortCache();
        const grp = normalizeAppGroupName(prod.name);
        state.expandedOtpGroup = grp;
        const nextProd = getOtpProducts(state).find((p) => p.id !== prod.id && normalizeAppGroupName(p.name) === grp && !isOtpOutOfStock(p) && (!state.otpSmsOnly || !/call\s*only/i.test(String(p.name || ''))));
        state.selectedOtpProductId = nextProd ? nextProd.id : null;
        state.otpAllowSelectOos = false;
        syncServiceAndHistory(false);
        synced = true;
        showToast(nextProd ? `${prod.name} đã hết số (đã hoàn tiền). Vui lòng thuê số khác — đã chọn sẵn ${nextProd.name}.` : `${prod.name} hiện đã hết số (đã hoàn tiền về ví). Vui lòng chọn dịch vụ khác.`, nextProd ? 'info' : 'error');
      } else {
        showToast(errMsg || 'Không thể thuê số OTP.', 'error');
        if (/không đủ/i.test(errMsg)) await promptShortfallTopup(prod, Number(state.walletBalance || 0), price);
      }
    } finally {
      if (rerentBtn) { rerentBtn.textContent = 'Thuê lại số này'; rerentBtn.disabled = false; }
      if (!synced) {
        if (rentSpan) rentSpan.textContent = prevLabel;
        renderOtpServiceList(state, getOtpProducts(state));
      }
    }
  };

  const confirmAndReRent = async ({ phone, productId, orderCode }) => {
    const otpProducts = getOtpProducts(state);
    const targetProd = otpProducts.find((p) => p.id === productId) || getSelectedOtpProduct(state, otpProducts);
    if (!targetProd) return showToast('Dịch vụ OTP của phiên này hiện không khả dụng.', 'error');
    state.expandedOtpGroup = normalizeAppGroupName(targetProd.name);
    state.selectedOtpProductId = targetProd.id;
    renderOtpServiceList(state, otpProducts);
    const ord = (state.orders || []).find((o) => o.orderCode === orderCode);
    const inheritedNote = String(ord?.userNote || '').trim();
    const price = getCheapestVariant(targetProd).price || targetProd.price || 0;
    const ok = await openConfirmDialog({ title: 'Xác nhận thuê lại số cũ', message: `Thuê lại số ${phone} cho dịch vụ ${targetProd.name} với giá ${formatVnd(price)} (trừ ví)${inheritedNote ? ` • Ghi chú: "${inheritedNote}"` : ''}?`, confirmLabel: `Thuê lại (${formatVnd(price)})` });
    if (ok) executeOtpRent(targetProd, phone, inheritedNote);
  };

  const saveOrderNote = async (orderCode) => {
    const ord = state.orders.find((o) => o.orderCode === orderCode);
    if (!ord) return;
    const draft = String(noteDrafts.get(orderCode) ?? '').trim().slice(0, 200);
    const saveBtn = [...document.querySelectorAll('[data-otp-action="save-note"]')].find((b) => b.dataset.orderCode === orderCode);
    if (saveBtn) saveBtn.disabled = true;
    try {
      const savedNote = await updateOrderNote(orderCode, draft);
      ord.userNote = ord.user_note = savedNote;
      noteDrafts.delete(orderCode);
      renderOtpView(state);
      showToast(savedNote ? 'Đã lưu ghi chú!' : 'Đã xóa ghi chú.', 'success');
    } catch (err) {
      showToast(err.message || 'Không thể lưu ghi chú.', 'error');
      if (saveBtn) saveBtn.disabled = false;
    }
  };

  const syncServiceAndHistory = (autoSelectFirst = false, { autoExpandSearch = false } = {}) => {
    const otpProducts = getOtpProducts(state);
    renderOtpServiceList(state, otpProducts, { autoSelectFirst, autoExpandSearch });
    const match = findMatchingHistoryService(buildRentedPhoneDirectory(state.orders || []), getSelectedOtpProduct(state, otpProducts));
    selectedHistoryService = match || 'all';
    renderRentedDirectory(state, selectedHistoryService);
  };

  let serviceSearchTimer = null;
  document.getElementById('otp-service-search')?.addEventListener('input', () => {
    clearTimeout(serviceSearchTimer);
    serviceSearchTimer = setTimeout(() => {
      state.otpServiceRenderLimit = 40;
      syncServiceAndHistory(true, { autoExpandSearch: true });
    }, 180);
  });
  document.getElementById('otp-session-search')?.addEventListener('input', () => renderOtpSessionsList(state, noteDrafts));

  document.getElementById('otp-filter-bar')?.addEventListener('click', (e) => {
    const hasSearch = Boolean((document.getElementById('otp-service-search')?.value || '').trim());
    const sortChip = e.target.closest('[data-otp-sort]');
    if (sortChip) {
      state.otpSortMode = sortChip.dataset.otpSort === 'cheapest' ? 'cheapest' : 'anchor';
      state.otpServiceRenderLimit = 40;
      document.querySelectorAll('#otp-filter-bar [data-otp-sort]').forEach((b) => {
        const active = b.dataset.otpSort === state.otpSortMode;
        b.classList.toggle('is-active', active); b.setAttribute('aria-pressed', String(active));
      });
      return syncServiceAndHistory(true, { autoExpandSearch: hasSearch });
    }
    const toggleKey = e.target.closest('#otp-sms-only-toggle') ? 'otpSmsOnly' : e.target.closest('#otp-in-stock-only-toggle') ? 'otpInStockOnly' : '';
    if (toggleKey) {
      const chip = e.target.closest('.otp-filter-chip');
      state[toggleKey] = !state[toggleKey]; state.otpServiceRenderLimit = 40;
      chip.classList.toggle('is-active', state[toggleKey]); chip.setAttribute('aria-pressed', String(state[toggleKey]));
      syncServiceAndHistory(true, { autoExpandSearch: hasSearch });
    }
  });

  document.getElementById('otp-service-list')?.addEventListener('click', (e) => {
    if (e.target.closest('[data-otp-show-more]')) {
      state.otpServiceRenderLimit = (Number(state.otpServiceRenderLimit) || 40) + 40;
      return syncServiceAndHistory(false);
    }
    const groupBtn = e.target.closest('[data-otp-group]');
    if (groupBtn) {
      const gName = groupBtn.dataset.otpGroup || '';
      const isOpening = state.expandedOtpGroup !== gName;
      state.expandedOtpGroup = isOpening ? gName : null; state.selectedOtpProductId = null;
      return syncServiceAndHistory(isOpening);
    }
    const btn = e.target.closest('[data-otp-product-id]');
    if (!btn) return;
    state.selectedOtpProductId = btn.dataset.otpProductId; state.otpAllowSelectOos = true;
    syncServiceAndHistory(false);
  });

  document.getElementById('otp-network-options')?.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-network]');
    if (!chip) return;
    state.selectedOtpNetwork = chip.dataset.network || '';
    document.querySelectorAll('#otp-network-options [data-network]').forEach((el) => el.classList.toggle('is-active', el === chip));
    renderOtpServiceList(state, getOtpProducts(state));
  });

  document.getElementById('otp-rent-btn')?.addEventListener('click', () => executeOtpRent(getSelectedOtpProduct(state, getOtpProducts(state))));

  document.getElementById('otp-manual-rerent-toggle')?.addEventListener('click', (e) => {
    const wrap = document.getElementById('otp-manual-rerent-wrap');
    if (!wrap) return;
    const open = wrap.hidden; wrap.hidden = !open;
    e.currentTarget.setAttribute('aria-expanded', String(open));
    e.currentTarget.textContent = open ? 'Ẩn nhập tay' : 'Nhập số tay';
    if (open) document.getElementById('otp-rerent-phone')?.focus();
  });

  document.getElementById('otp-rerent-btn')?.addEventListener('click', () => {
    const input = document.getElementById('otp-rerent-phone');
    const digits = String(input?.value || '').replace(/\D/g, '');
    if (digits.length < 9 || digits.length > 11) { showToast('Vui lòng nhập SĐT hợp lệ (9–11 chữ số) để thuê lại.', 'error'); return input?.focus(); }
    executeOtpRent(getSelectedOtpProduct(state, getOtpProducts(state)), digits);
  });

  document.getElementById('otp-history-service-tabs')?.addEventListener('click', (e) => {
    const tab = e.target.closest('[data-history-service]');
    if (!tab) return;
    selectedHistoryService = tab.dataset.historyService || 'all'; renderRentedDirectory(state, selectedHistoryService);
  });

  document.getElementById('otp-rented-numbers-list')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.btn-rerent-item');
    if (btn) confirmAndReRent({ phone: btn.dataset.phone || '', productId: btn.dataset.productId || '', orderCode: btn.dataset.orderCode || '' });
  });

  const sessionsWrap = document.getElementById('otp-sessions-list');
  sessionsWrap?.addEventListener('input', (e) => { const inp = e.target.closest('[data-note-input]'); if (inp) noteDrafts.set(inp.dataset.noteInput, inp.value); });
  sessionsWrap?.addEventListener('keydown', (e) => {
    const inp = e.target.closest('[data-note-input]');
    if (!inp) return;
    const code = inp.dataset.noteInput;
    if (e.key === 'Enter') { e.preventDefault(); saveOrderNote(code); }
    else if (e.key === 'Escape') { e.preventDefault(); noteDrafts.delete(code); renderOtpSessionsList(state, noteDrafts); }
  });

  sessionsWrap?.addEventListener('click', async (e) => {
    if (e.target.closest('[data-otp-history-toggle]')) { state.isOtpHistoryExpanded = !state.isOtpHistoryExpanded; return renderOtpSessionsList(state, noteDrafts); }
    if (e.target.closest('[data-otp-history-more]')) { state.otpHistoryRenderCap = (Number(state.otpHistoryRenderCap) || 20) + 20; return renderOtpSessionsList(state, noteDrafts); }
    const copyBtn = e.target.closest('[data-copy-raw]');
    if (copyBtn) return copyText(copyBtn.dataset.copyRaw, 'mã', copyBtn);
    const actBtn = e.target.closest('[data-otp-action]');
    if (!actBtn) return;

    const action = actBtn.dataset.otpAction;
    const code = actBtn.dataset.orderCode || '';
    const ord = state.orders.find((o) => o.orderCode === code);

    if (action === 'edit-note') {
      noteDrafts.set(code, ord?.userNote || '');
      renderOtpSessionsList(state, noteDrafts);
      const input = [...sessionsWrap.querySelectorAll('[data-note-input]')].find((el) => el.dataset.noteInput === code);
      if (input) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
      return;
    }
    if (action === 'cancel-note') { noteDrafts.delete(code); return renderOtpSessionsList(state, noteDrafts); }
    if (action === 'save-note') return saveOrderNote(code);
    if (action === 'rerent') return confirmAndReRent({ phone: actBtn.dataset.phone || '', productId: actBtn.dataset.productId || '', orderCode: code });

    if (action === 'cancel') {
      const ok = await openConfirmDialog({ title: 'Hủy số thuê OTP', message: `Xác nhận hủy số của đơn #${code} và hoàn tiền về ví?`, confirmLabel: 'Hủy số & Hoàn tiền', isDanger: true });
      if (!ok) return;
    }
    actBtn.disabled = true;
    try {
      const res = await callOtpAction(code, action);
      applyOtpResultToOrder(ord, res);
      if (res.balance !== undefined && Number.isFinite(Number(res.balance))) { state.walletBalance = Number(res.balance); syncWalletUi(state); }
      renderOtpView(state);
      if (action === 'cancel' || res.autoRefunded) showToast(res.message || 'Đã hủy số & hoàn tiền vào ví thành công.', 'success');
      else if (res.status === 'success' && res.otp) showToast(`Mã OTP: ${res.otp}`, 'success');
      else if (res.status === 'expired') showToast('Số thuê OTP đã hết hạn.', 'info');
      else showToast('Chưa có tin nhắn OTP, đang tiếp tục chờ...', 'info');
    } catch (err) { showToast(err.message || 'Thao tác OTP thất bại.', 'error'); actBtn.disabled = false; }
  });

  document.addEventListener('otp:orders-updated', () => { hasLoadedOtpOrders = false; if (state.activeView === 'otp') renderOtpView(state); });
}
