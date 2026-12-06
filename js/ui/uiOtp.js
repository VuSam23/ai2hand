/**
 * js/ui/uiOtp.js — Trang Thuê SIM Nhận Mã OTP (#view-otp)
 */
import { isUserLoggedIn } from '../services/adminApi.js';
import { callOtpAction, rentOtpViaWallet, isOtpProduct, parseOtpOrderState, applyOtpResultToOrder } from '../services/otpApi.js';
import { getCheapestVariant } from './uiStoreVariants.js';
import { syncWalletUi } from './uiWallet.js';
import { formatVnd, escapeHtml, formatDateTime, showToast, copyText } from './uiCommon.js';
import { openConfirmDialog } from './uiDialog.js';

const DAY_MS = 24 * 60 * 60 * 1000;
let pageCountdownTimer = null;
let pagePollTimer = null;
let isPagePolling = false;

function stopOtpPageWatchers() {
  if (pageCountdownTimer) { clearInterval(pageCountdownTimer); pageCountdownTimer = null; }
  if (pagePollTimer) { clearInterval(pagePollTimer); pagePollTimer = null; }
}

function getOtpProducts(state) {
  return (state.products || []).filter((p) => p.isActive === true && isOtpProduct(p));
}

function getSelectedOtpProduct(state, otpProducts) {
  return otpProducts.find((p) => p.id === state.selectedOtpProductId) || otpProducts[0] || null;
}

function renderServiceList(state, otpProducts) {
  const listEl = document.getElementById('otp-service-list');
  const sumEl = document.getElementById('otp-selected-summary');
  const rentBtn = document.getElementById('otp-rent-btn');
  if (!listEl) return;

  const q = (document.getElementById('otp-service-search')?.value || '').trim().toLowerCase();
  const filtered = otpProducts.filter((p) => {
    const srv = String(p.providerConfig?.server ?? '');
    return !q || p.name.toLowerCase().includes(q) || srv.includes(q);
  });

  const selected = getSelectedOtpProduct(state, otpProducts);
  if (selected && !state.selectedOtpProductId) state.selectedOtpProductId = selected.id;

  if (filtered.length === 0) {
    listEl.innerHTML = '<div class="empty-state">Chưa có dịch vụ thuê OTP phù hợp.</div>';
  } else {
    listEl.innerHTML = filtered.map((p) => {
      const price = getCheapestVariant(p).price || p.price;
      const srv = p.providerConfig?.server ? `Server ${escapeHtml(String(p.providerConfig.server))}` : 'Server mặc định';
      const isSel = selected?.id === p.id;
      return `
        <button type="button" class="otp-service-item ${isSel ? 'is-selected' : ''}" data-otp-product-id="${escapeHtml(p.id)}" role="option" aria-selected="${isSel}">
          <span class="otp-service-meta">
            <span class="otp-service-name">${escapeHtml(p.name)}</span>
            <span class="otp-service-sub">${srv} • ID ${escapeHtml(String(p.providerConfig?.serviceId ?? '—'))}</span>
          </span>
          <strong class="otp-service-price">${formatVnd(price)}</strong>
        </button>`;
    }).join('');
  }

  if (sumEl && rentBtn) {
    if (!selected) {
      sumEl.hidden = true;
      rentBtn.disabled = true;
    } else {
      const price = getCheapestVariant(selected).price || selected.price;
      const netText = state.selectedOtpNetwork || 'Ngẫu nhiên';
      sumEl.hidden = false;
      sumEl.innerHTML = `<span>Đã chọn: <strong>${escapeHtml(selected.name)}</strong> (${escapeHtml(netText)})</span><strong>${formatVnd(price)}</strong>`;
      rentBtn.disabled = price < 1000;
    }
  }
}

function renderSessionCard(order, otp) {
  const statusPill = otp.isCancelled
    ? '<span class="otp-status-pill is-cancelled">Đã hủy số</span>'
    : otp.otp
      ? '<span class="otp-status-pill is-received">Đã nhận OTP</span>'
      : otp.isExpired
        ? '<span class="otp-status-pill is-expired">Hết hạn</span>'
        : '<span class="otp-status-pill is-waiting"><span class="pulse-dot" aria-hidden="true"></span>Đang chờ OTP</span>';

  const phoneRow = otp.phone
    ? `<div class="otp-phone-row">
         <div><div class="acc-order-sub">Số điện thoại nhận mã</div><span class="otp-phone-big">${escapeHtml(otp.phone)}</span></div>
         <button type="button" class="copy-btn" data-copy-raw="${escapeHtml(otp.phone)}" title="Sao chép SĐT"><svg class="icon" aria-hidden="true"><use href="#icon-copy" /></svg><span>Copy SĐT</span></button>
       </div>`
    : '';

  const otpBox = otp.otp
    ? `<div class="otp-code-box">
         <div class="otp-code-row">
           <div><div class="acc-order-sub">Mã OTP</div><span class="otp-code-big">${escapeHtml(otp.otp)}</span></div>
           <button type="button" class="copy-btn" data-copy-raw="${escapeHtml(otp.otp)}" title="Sao chép OTP"><svg class="icon" aria-hidden="true"><use href="#icon-copy" /></svg><span>Copy OTP</span></button>
         </div>
         ${otp.smsContent ? `<div class="acc-order-sub">Tin nhắn: ${escapeHtml(otp.smsContent)}</div>` : ''}
       </div>`
    : `<div class="otp-code-box">
         <div class="acc-order-sub">${otp.isCancelled ? 'Phiên thuê số đã hủy.' : otp.isExpired ? 'Đã hết thời gian chờ tin nhắn OTP.' : 'Đang chờ SMS đổ về (tự kiểm tra mỗi 5s)...'}</div>
       </div>`;

  const countdownHtml = otp.isPending && otp.expireMs > 0
    ? `<span class="acc-order-sub">Còn lại: <strong class="otp-page-countdown" data-otp-expire="${otp.expireMs}">--:--</strong></span>`
    : `<span class="acc-order-sub">#${escapeHtml(order.orderCode)} • ${escapeHtml(formatDateTime(order.createdAt))}</span>`;

  const actionBtns = otp.isPending
    ? `<div style="display:flex;gap:0.45rem;flex-wrap:wrap;">
         <button type="button" class="btn btn-primary" data-otp-action="check" data-order-code="${escapeHtml(order.orderCode)}">Lấy mã OTP</button>
         <button type="button" class="btn btn-ghost text-error" data-otp-action="cancel" data-order-code="${escapeHtml(order.orderCode)}">Hủy số</button>
       </div>`
    : !otp.otp && !otp.isCancelled
      ? `<button type="button" class="btn btn-ghost" data-otp-action="check" data-order-code="${escapeHtml(order.orderCode)}">Kiểm tra lại</button>`
      : '';

  return `
    <article class="otp-session-card">
      <div class="otp-session-top">
        <strong>${escapeHtml(order.productName)}</strong>
        ${statusPill}
      </div>
      ${phoneRow}
      ${otpBox}
      <div class="otp-session-actions">${countdownHtml}${actionBtns}</div>
    </article>`;
}

function renderSessionsList(state) {
  const wrap = document.getElementById('otp-sessions-list');
  if (!wrap) return;
  if (!isUserLoggedIn()) {
    wrap.innerHTML = `<div class="empty-state"><p>Đăng nhập tài khoản để thuê số và xem mã OTP trực tiếp tại đây.</p><button type="button" class="btn btn-primary" data-tab="admin-login">Đăng nhập ngay</button></div>`;
    return;
  }
  const now = Date.now();
  const list = (state.orders || [])
    .map((o) => ({ order: o, otp: parseOtpOrderState(o) }))
    .filter(({ order, otp }) => otp.isOtp && (otp.isPending || now - (Date.parse(order.createdAt) || 0) <= DAY_MS));

  wrap.innerHTML = list.length === 0
    ? '<div class="empty-state">Bạn chưa có phiên thuê OTP nào trong 24 giờ qua. Chọn dịch vụ bên trái để bắt đầu!</div>'
    : list.map(({ order, otp }) => renderSessionCard(order, otp)).join('');
}

function syncOtpPageWatchers(state) {
  const sec = document.getElementById('view-otp');
  const pending = (state.orders || []).filter((o) => parseOtpOrderState(o).isPending);
  if (!sec || sec.hidden || pending.length === 0) return stopOtpPageWatchers();

  const tickCountdowns = () => {
    const view = document.getElementById('view-otp');
    if (!view || view.hidden) return stopOtpPageWatchers();
    const els = view.querySelectorAll('.otp-page-countdown[data-otp-expire]');
    if (els.length === 0) return;
    const now = Date.now();
    let expiredNow = false;
    els.forEach((el) => {
      const secLeft = Math.max(0, Math.floor((Number(el.dataset.otpExpire || 0) - now) / 1000));
      el.textContent = `${String(Math.floor(secLeft / 60)).padStart(2, '0')}:${String(secLeft % 60).padStart(2, '0')}`;
      if (secLeft === 0) expiredNow = true;
    });
    if (expiredNow) renderOtpView(state);
  };

  tickCountdowns();
  if (!pageCountdownTimer) pageCountdownTimer = setInterval(tickCountdowns, 1000);
  if (!pagePollTimer) {
    pagePollTimer = setInterval(async () => {
      if (isPagePolling) return;
      const view = document.getElementById('view-otp');
      const active = (state.orders || []).filter((o) => parseOtpOrderState(o).isPending);
      if (!view || view.hidden || active.length === 0) return stopOtpPageWatchers();
      isPagePolling = true;
      try {
        let dirty = false;
        for (const ord of active) {
          const res = await callOtpAction(ord.orderCode, 'check').catch(() => null);
          if (!res) continue;
          if (applyOtpResultToOrder(ord, res)) dirty = true;
          if (res.status === 'success' && res.otp) showToast(`Đã nhận OTP #${ord.orderCode}: ${res.otp}`, 'success');
        }
        if (dirty) renderOtpView(state);
      } finally {
        isPagePolling = false;
      }
    }, 5000);
  }
}

export function renderOtpView(state) {
  const otpProducts = getOtpProducts(state);
  renderServiceList(state, otpProducts);
  renderSessionsList(state);
  syncOtpPageWatchers(state);
}

export function bindOtpEvents({ state, switchView }) {
  document.getElementById('otp-service-search')?.addEventListener('input', () => renderServiceList(state, getOtpProducts(state)));

  document.getElementById('otp-service-list')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-otp-product-id]');
    if (!btn) return;
    state.selectedOtpProductId = btn.dataset.otpProductId;
    renderServiceList(state, getOtpProducts(state));
  });

  document.getElementById('otp-network-options')?.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-network]');
    if (!chip) return;
    state.selectedOtpNetwork = chip.dataset.network || '';
    document.querySelectorAll('#otp-network-options [data-network]').forEach((el) => {
      el.classList.toggle('is-active', el === chip);
    });
    renderServiceList(state, getOtpProducts(state));
  });

  document.getElementById('otp-rent-btn')?.addEventListener('click', async () => {
    if (!isUserLoggedIn()) {
      showToast('Vui lòng đăng nhập để thuê số OTP.', 'info');
      return switchView('admin-login');
    }
    const selected = getSelectedOtpProduct(state, getOtpProducts(state));
    if (!selected) return showToast('Vui lòng chọn dịch vụ OTP.', 'error');
    const price = getCheapestVariant(selected).price || selected.price || 0;
    const promptTopup = async (balNow) => {
      const need = Math.max(10000, Math.round(price - balNow));
      const ok = await openConfirmDialog({
        title: 'Số dư ví không đủ',
        message: `Số dư hiện tại (${formatVnd(balNow)}) chưa đủ để thuê ${selected.name} (${formatVnd(price)}). Nạp thêm ${formatVnd(need)} vào ví?`,
        confirmLabel: `Nạp ${formatVnd(need)}`,
      });
      if (ok) document.dispatchEvent(new CustomEvent('wallet:topup-open', { detail: { amount: need, reason: `Nạp thêm để thuê OTP ${selected.name} (${formatVnd(price)}).` } }));
    };
    if (price >= 1000 && Number(state.walletBalance || 0) < price) return promptTopup(Number(state.walletBalance || 0));

    const rentBtn = document.getElementById('otp-rent-btn');
    const span = rentBtn?.querySelector('span');
    const prevLabel = span?.textContent || 'Thuê số ngay (Trừ ví)';
    if (rentBtn) rentBtn.disabled = true;
    if (span) span.textContent = 'Đang lấy số...';
    try {
      const res = await rentOtpViaWallet({ productId: selected.id, network: state.selectedOtpNetwork || '' });
      if (typeof res.balance === 'number') state.walletBalance = res.balance;
      syncWalletUi(state);
      state.orders = [res.order, ...(state.orders || [])];
      renderOtpView(state);
      showToast('Thuê số thành công! Đang chờ mã OTP...', 'success');
    } catch (err) {
      if (typeof err?.balance === 'number') { state.walletBalance = err.balance; syncWalletUi(state); }
      showToast(err.message || 'Không thể thuê số OTP.', 'error');
      if (/không đủ/i.test(String(err?.message || ''))) await promptTopup(Number(state.walletBalance || 0));
    } finally {
      if (span) span.textContent = prevLabel;
      if (rentBtn) rentBtn.disabled = false;
    }
  });

  document.getElementById('otp-sessions-list')?.addEventListener('click', async (e) => {
    const copyBtn = e.target.closest('[data-copy-raw]');
    if (copyBtn) return copyText(copyBtn.dataset.copyRaw, 'mã', copyBtn);
    const actBtn = e.target.closest('[data-otp-action]');
    if (!actBtn) return;
    const action = actBtn.dataset.otpAction;
    const code = actBtn.dataset.orderCode || '';
    const ord = state.orders.find((o) => o.orderCode === code);
    if (action === 'cancel') {
      const ok = await openConfirmDialog({
        title: 'Hủy số thuê OTP',
        message: `Xác nhận hủy số của đơn #${code} và hoàn tiền về ví?`,
        confirmLabel: 'Hủy số & Hoàn tiền',
        isDanger: true,
      });
      if (!ok) return;
    }
    actBtn.disabled = true;
    try {
      const res = await callOtpAction(code, action);
      applyOtpResultToOrder(ord, res);
      if (typeof res.balance === 'number') { state.walletBalance = res.balance; syncWalletUi(state); }
      renderOtpView(state);
      if (action === 'cancel') showToast('Đã hủy số & hoàn tiền vào ví thành công.', 'success');
      else if (res.status === 'success' && res.otp) showToast(`Mã OTP: ${res.otp}`, 'success');
      else if (res.status === 'expired') showToast('Số thuê OTP đã hết hạn.', 'info');
      else showToast('Chưa có tin nhắn OTP, đang tiếp tục chờ...', 'info');
    } catch (err) {
      showToast(err.message || 'Thao tác OTP thất bại.', 'error');
      actBtn.disabled = false;
    }
  });

  document.addEventListener('otp:orders-updated', () => {
    if (state.activeView === 'otp') renderOtpView(state);
  });
}
