/**
 * js/ui/uiWallet.js — Header Ví nội bộ & Trang Nạp tiền 2 cột (#view-topup)
 */
import { isUserLoggedIn } from '../services/adminApi.js';
import { pollOrderStatus, stopOrderPolling, fetchOwnOrderByCode } from '../services/supabaseApi.js';
import { fetchWalletBalance, createWalletTopupOrder, fetchWalletTopupHistory } from '../services/walletApi.js';
import { renderPaymentQrCard, bindQrCopyDelegation } from './uiPaymentQr.js';
import { formatVnd, formatDateTime, escapeHtml, showToast } from './uiCommon.js';

let topupCountdownTimer = null;
let topupPollingActive = false;
let activeTopupOrderCode = '';
let hasPendingPrefill = false;

export function stopTopupWatchers() {
  if (topupCountdownTimer) {
    clearInterval(topupCountdownTimer);
    topupCountdownTimer = null;
  }
  if (topupPollingActive) {
    stopOrderPolling();
    topupPollingActive = false;
  }
}

export function syncWalletUi(state) {
  const loggedIn = isUserLoggedIn();
  const balText = formatVnd(state?.walletBalance || 0);
  const bar = document.getElementById('header-wallet-bar');
  const balEl = document.getElementById('header-wallet-balance');
  const viewBalEl = document.getElementById('topup-current-balance');
  if (bar) bar.hidden = !loggedIn;
  if (balEl) balEl.textContent = balText;
  if (viewBalEl) viewBalEl.textContent = balText;
}

const parseTopupDigits = (raw) => Number(String(raw || '').replace(/\D/g, '')) || 0;
const formatDots = (num) => (num > 0 ? Math.round(num).toLocaleString('vi-VN') : '');

function syncPresetHighlight(amount) {
  document.querySelectorAll('#view-topup .topup-preset-btn[data-topup-amount]').forEach((btn) => {
    btn.classList.toggle('is-selected', Number(btn.dataset.topupAmount) === amount);
  });
}

function setTopupAmount(amount, reason = '') {
  const input = document.getElementById('topup-amount-input');
  const note = document.getElementById('topup-prefill-note');
  if (input) input.value = formatDots(amount);
  syncPresetHighlight(amount);
  if (note) {
    note.textContent = reason;
    note.hidden = !reason;
  }
}

function setTopupStep(step) {
  const selectEl = document.getElementById('topup-step-select');
  const qrEl = document.getElementById('topup-step-qr');
  if (selectEl) selectEl.hidden = step !== 'select';
  if (qrEl) qrEl.hidden = step !== 'qr';
  if (step === 'select') {
    stopTopupWatchers();
    activeTopupOrderCode = '';
  }
}

async function loadTopupHistory() {
  const listEl = document.getElementById('topup-history-list');
  const countEl = document.getElementById('topup-history-count');
  if (!listEl) return;
  if (!isUserLoggedIn()) {
    if (countEl) countEl.textContent = '0 giao dịch';
    listEl.innerHTML = '<div class="empty-state">Đăng nhập để xem lịch sử nạp tiền.</div>';
    return;
  }
  const rows = await fetchWalletTopupHistory(10);
  if (countEl) countEl.textContent = `${rows.length} giao dịch`;
  if (rows.length === 0) {
    listEl.innerHTML = '<div class="empty-state">Bạn chưa có giao dịch nạp tiền nào gần đây.</div>';
    return;
  }
  listEl.innerHTML = rows.map((tx) => {
    const amt = Math.max(0, Number(tx.amount) || 0);
    const after = Math.max(0, Number(tx.balance_after) || 0);
    const ref = tx.note || tx.reference_id || 'Nạp tiền VietQR payOS';
    return `
      <div class="topup-history-item">
        <div class="topup-history-main">
          <strong class="topup-history-amt">+${formatVnd(amt)}</strong>
          <span class="topup-history-sub">${escapeHtml(ref)}</span>
          <span class="topup-history-sub">${escapeHtml(formatDateTime(tx.created_at))}</span>
        </div>
        <div class="topup-history-right">
          <span class="topup-status-badge">Thành công</span>
          <span class="topup-history-sub">Dư: ${formatVnd(after)}</span>
        </div>
      </div>`;
  }).join('');
}

export function renderTopupView(state) {
  syncWalletUi(state);
  const input = document.getElementById('topup-amount-input');
  const note = document.getElementById('topup-prefill-note');
  if (!hasPendingPrefill && note) { note.hidden = true; note.textContent = ''; }
  hasPendingPrefill = false;
  if (input && !parseTopupDigits(input.value)) setTopupAmount(50000);
  if (!activeTopupOrderCode) setTopupStep('select');
  loadTopupHistory();
}

function startTopupCountdown(seconds = 900) {
  if (topupCountdownTimer) clearInterval(topupCountdownTimer);
  const timerEl = document.getElementById('topup-qr-countdown');
  const checkBtn = document.getElementById('topup-check-status-btn');
  const recreateBtn = document.getElementById('topup-recreate-btn');
  if (recreateBtn) recreateBtn.hidden = true;
  if (checkBtn) checkBtn.disabled = false;
  let remaining = seconds;
  const draw = () => {
    if (timerEl) timerEl.textContent = `${String(Math.floor(remaining / 60)).padStart(2, '0')}:${String(remaining % 60).padStart(2, '0')}`;
  };
  draw();
  topupCountdownTimer = setInterval(() => {
    remaining = Math.max(0, remaining - 1);
    draw();
    if (remaining === 0) {
      stopTopupWatchers();
      if (checkBtn) checkBtn.disabled = true;
      if (recreateBtn) recreateBtn.hidden = false;
      showToast('Mã QR nạp tiền đã hết hạn 15 phút. Vui lòng tạo lại mã mới.', 'error');
    }
  }, 1000);
}

async function handleTopupCompleted(state, completedOrder, refreshAccountData) {
  stopTopupWatchers();
  activeTopupOrderCode = '';
  state.walletBalance = await fetchWalletBalance();
  syncWalletUi(state);
  setTopupStep('select');
  const note = document.getElementById('topup-prefill-note');
  if (note) { note.hidden = true; note.textContent = ''; }
  await loadTopupHistory();
  if (refreshAccountData) await refreshAccountData();
  showToast(`Nạp thành công ${formatVnd(completedOrder.totalAmount)} vào ví!`, 'success');
}

export function bindWalletEvents({ state, refreshAccountData, switchView }) {
  bindQrCopyDelegation(document.getElementById('topup-qr-card'));

  document.getElementById('header-topup-btn')?.addEventListener('click', () => {
    if (!isUserLoggedIn()) {
      showToast('Vui lòng đăng nhập để nạp tiền vào ví.', 'info');
      return switchView('admin-login');
    }
    switchView('topup');
  });

  document.getElementById('topup-amount-input')?.addEventListener('input', (e) => {
    const val = Math.min(50000000, parseTopupDigits(e.target.value));
    e.target.value = formatDots(val);
    syncPresetHighlight(val);
  });

  document.getElementById('topup-form')?.addEventListener('click', (e) => {
    const presetBtn = e.target.closest('[data-topup-amount]');
    if (!presetBtn) return;
    setTopupAmount(Number(presetBtn.dataset.topupAmount) || 50000);
  });

  document.getElementById('topup-change-amount-btn')?.addEventListener('click', () => setTopupStep('select'));
  document.getElementById('topup-recreate-btn')?.addEventListener('click', () => {
    setTopupStep('select');
    document.getElementById('topup-form')?.requestSubmit();
  });

  document.getElementById('topup-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const amount = parseTopupDigits(document.getElementById('topup-amount-input')?.value);
    if (!Number.isInteger(amount) || amount < 10000 || amount > 50000000) {
      return showToast('Số tiền nạp phải từ 10.000đ đến 50.000.000đ.', 'error');
    }
    const btn = document.getElementById('topup-submit-btn');
    if (btn) btn.disabled = true;
    try {
      const topupOrder = await createWalletTopupOrder(amount);
      state.pendingOrder = topupOrder;
      activeTopupOrderCode = topupOrder.orderCode;
      const codeEl = document.getElementById('topup-order-code');
      const linkEl = document.getElementById('topup-payos-link');
      if (codeEl) codeEl.textContent = topupOrder.orderCode;
      if (linkEl) { linkEl.href = topupOrder.checkoutUrl || '#'; linkEl.hidden = !topupOrder.checkoutUrl; }
      renderPaymentQrCard(document.getElementById('topup-qr-card'), topupOrder);
      setTopupStep('qr');
      startTopupCountdown(900);
      topupPollingActive = true;
      pollOrderStatus(topupOrder.orderCode, (done) => handleTopupCompleted(state, done, refreshAccountData), 3000);
    } catch (err) {
      showToast(err.message || 'Không thể tạo mã QR nạp tiền.', 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  document.getElementById('topup-check-status-btn')?.addEventListener('click', async (e) => {
    if (!activeTopupOrderCode) return;
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const ord = await fetchOwnOrderByCode(activeTopupOrderCode);
      if (ord?.status === 'PAID') await handleTopupCompleted(state, ord, refreshAccountData);
      else showToast('Hệ thống chưa ghi nhận giao dịch. Vui lòng đợi 3–5 giây rồi thử lại.', 'info');
    } catch (err) {
      showToast(err.message || 'Không thể kiểm tra giao dịch.', 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.addEventListener('wallet:topup-open', (e) => {
    if (!isUserLoggedIn()) {
      showToast('Vui lòng đăng nhập để nạp tiền vào ví.', 'info');
      return switchView('admin-login');
    }
    const need = Number(e?.detail?.amount || 0);
    const reason = String(e?.detail?.reason || '').trim();
    hasPendingPrefill = need > 0;
    if (need > 0) setTopupAmount(Math.max(10000, Math.round(need)), reason);
    setTopupStep('select');
    switchView('topup');
  });
}
