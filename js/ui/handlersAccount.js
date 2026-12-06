import { CONTACT_REGEX } from '../config/config.js';
import { updateUserProfile } from '../services/supabaseApi.js';
import { adminLogout } from '../services/adminApi.js';
import { callOtpAction, parseOtpOrderState, applyOtpResultToOrder } from '../services/otpApi.js';
import { showToast, copyText } from './uiCommon.js';
import { openConfirmDialog } from './uiDialog.js';
import { syncAuthNavUi, renderAccountView } from './uiAccount.js';
import { syncWalletUi } from './uiWallet.js';
import { openPrebuiltGuideModal } from './uiPrebuiltGuide.js';
import { switchAdminTab } from './uiAdminRender.js';
import { bindAuthEvents, handlePasswordRecoveryHash } from './handlersAuth.js';

export { handlePasswordRecoveryHash };

export function bindAccountAndAdminEvents({ state, startCheckout, openProductDetail, switchView }) {
  const switchAccountTab = (tabName) => {
    const isProfile = tabName === 'profile';
    const card = document.getElementById('acc-profile-card');
    const tabOrders = document.getElementById('acc-tab-orders');
    if (card) card.hidden = !isProfile;
    if (tabOrders) tabOrders.hidden = isProfile;
    document.getElementById('acc-nav-orders')?.classList.toggle('is-active', !isProfile);
    document.getElementById('acc-nav-profile')?.classList.toggle('is-active', isProfile);
    if (isProfile) document.getElementById('acc-input-name')?.focus();
  };

  let otpCountdownTimer = null;
  let otpPollTimer = null;
  let isPollingOtp = false;

  const stopOtpWatchers = () => {
    if (otpCountdownTimer) { clearInterval(otpCountdownTimer); otpCountdownTimer = null; }
    if (otpPollTimer) { clearInterval(otpPollTimer); otpPollTimer = null; }
  };

  const refreshOtpCountdowns = () => {
    const accountSec = document.getElementById('view-account');
    if (!accountSec || accountSec.hidden) return stopOtpWatchers();
    const els = document.querySelectorAll('.otp-countdown[data-otp-expire]');
    if (els.length === 0) return false;
    const now = Date.now();
    let anyExpiredNow = false;
    els.forEach((el) => {
      const expireMs = Number(el.dataset.otpExpire || 0);
      const sec = Math.max(0, Math.floor((expireMs - now) / 1000));
      const mm = String(Math.floor(sec / 60)).padStart(2, '0');
      const ss = String(sec % 60).padStart(2, '0');
      el.textContent = `${mm}:${ss}`;
      if (sec === 0) anyExpiredNow = true;
    });
    if (anyExpiredNow) renderAccountView(state.userProfile, state.orders, 'orders');
    return true;
  };

  const syncOtpWatchers = () => {
    const accountSec = document.getElementById('view-account');
    const pendingOtps = (state.orders || []).filter((o) => parseOtpOrderState(o).isPending);
    if (!accountSec || accountSec.hidden || pendingOtps.length === 0) {
      stopOtpWatchers();
      return;
    }
    refreshOtpCountdowns();
    if (!otpCountdownTimer) otpCountdownTimer = setInterval(refreshOtpCountdowns, 1000);
    if (!otpPollTimer) {
      otpPollTimer = setInterval(async () => {
        if (isPollingOtp) return;
        const sec = document.getElementById('view-account');
        const active = (state.orders || []).filter((o) => parseOtpOrderState(o).isPending);
        if (!sec || sec.hidden || active.length === 0) return stopOtpWatchers();
        isPollingOtp = true;
        try {
          let dirty = false;
          for (const ord of active) {
            const res = await callOtpAction(ord.orderCode, 'check').catch(() => null);
            if (!res) continue;
            if (applyOtpResultToOrder(ord, res)) dirty = true;
            if (res.status === 'success' && res.otp) showToast(`Đơn #${ord.orderCode} đã nhận OTP: ${res.otp}`, 'success');
          }
          if (dirty) renderAccountView(state.userProfile, state.orders, 'orders');
        } finally {
          isPollingOtp = false;
        }
      }, 5000);
    }
  };

  document.addEventListener('acc:orders-rendered', syncOtpWatchers);

  const handleLogout = () => {
    stopOtpWatchers();
    adminLogout();
    state.walletBalance = 0;
    syncWalletUi(state);
    switchAdminTab('stats');
    switchAccountTab('orders');
    syncAuthNavUi();
    showToast('Đã đăng xuất tài khoản.', 'info');
    switchView('admin-login');
  };

  document.getElementById('acc-cancel-edit-btn')?.addEventListener('click', () => switchAccountTab('orders'));
  document.getElementById('acc-nav-orders')?.addEventListener('click', () => {
    switchAccountTab('orders');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
  document.getElementById('acc-nav-profile')?.addEventListener('click', () => {
    switchAccountTab('profile');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  document.getElementById('acc-profile-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const name = document.getElementById('acc-input-name')?.value.trim() || '';
      const email = document.getElementById('acc-input-email')?.value.trim() || '';
      const phone = document.getElementById('acc-input-phone')?.value.trim() || '';
      if (!CONTACT_REGEX.EMAIL.test(email)) return showToast('Email không đúng định dạng.', 'error');
      if (phone && !CONTACT_REGEX.VN_PHONE.test(phone)) return showToast('SĐT Zalo phải gồm 10 số.', 'error');
      state.userProfile = await updateUserProfile({ name, email, phone });
      renderAccountView(state.userProfile, state.orders, 'orders');
      showToast('Đã lưu thông tin tài khoản!', 'success');
    } catch (err) {
      showToast(err.message || 'Không thể lưu thông tin.', 'error');
    }
  });

  document.getElementById('account-orders-tbody')?.addEventListener('click', async (e) => {
    const copyBtn = e.target.closest('[data-copy-raw]');
    if (copyBtn) return copyText(copyBtn.dataset.copyRaw, 'tài khoản', copyBtn);
    const maskBtn = e.target.closest('[data-action="toggle-cred-mask"]');
    if (maskBtn) {
      const codeEl = maskBtn.closest('.acc-cred-pill')?.querySelector('code[data-raw]');
      if (!codeEl) return;
      const nextMask = codeEl.dataset.masked !== 'true';
      codeEl.dataset.masked = String(nextMask);
      codeEl.textContent = nextMask ? codeEl.dataset.mask : codeEl.dataset.raw;
      maskBtn.innerHTML = `<span>${nextMask ? '👁️ Hiện' : '🙈 Ẩn'}</span>`;
      return;
    }
    const guideBtn = e.target.closest('[data-action="open-prebuilt-guide"]');
    if (guideBtn) return openPrebuiltGuideModal(guideBtn.dataset.duration || '');
    const otpCheckBtn = e.target.closest('[data-action="check-otp"]');
    if (otpCheckBtn) {
      const code = otpCheckBtn.dataset.orderCode || '';
      const ord = state.orders.find((o) => o.orderCode === code);
      otpCheckBtn.disabled = true;
      try {
        const res = await callOtpAction(code, 'check');
        applyOtpResultToOrder(ord, res);
        renderAccountView(state.userProfile, state.orders, 'orders');
        if (res.status === 'success' && res.otp) showToast(`Mã OTP: ${res.otp}`, 'success');
        else if (res.status === 'expired') showToast('Số thuê OTP đã hết hạn.', 'info');
        else if (res.status === 'cancelled') showToast('Số thuê OTP đã bị hủy.', 'info');
        else showToast('Chưa có tin nhắn OTP, hệ thống đang tiếp tục chờ...', 'info');
      } catch (err) {
        showToast(err.message || 'Không thể kiểm tra mã OTP.', 'error');
        otpCheckBtn.disabled = false;
      }
      return;
    }
    const otpCancelBtn = e.target.closest('[data-action="cancel-otp"]');
    if (otpCancelBtn) {
      const code = otpCancelBtn.dataset.orderCode || '';
      const ok = await openConfirmDialog({
        title: 'Hủy số thuê OTP',
        message: `Xác nhận hủy số của đơn #${code} và hoàn tiền về ví?`,
        confirmLabel: 'Hủy số & Hoàn tiền',
        isDanger: true,
      });
      if (!ok) return;
      const ord = state.orders.find((o) => o.orderCode === code);
      otpCancelBtn.disabled = true;
      try {
        const res = await callOtpAction(code, 'cancel');
        applyOtpResultToOrder(ord, res);
        if (typeof res.balance === 'number') {
          state.walletBalance = res.balance;
          syncWalletUi(state);
        }
        renderAccountView(state.userProfile, state.orders, 'orders');
        showToast('Đã hủy số & hoàn tiền vào ví thành công.', 'success');
      } catch (err) {
        showToast(err.message || 'Không thể hủy số lúc này.', 'error');
        otpCancelBtn.disabled = false;
      }
      return;
    }
    const buyAgainBtn = e.target.closest('[data-action="buy-again"]');
    if (buyAgainBtn) {
      const target = state.products.find((p) => p.id === buyAgainBtn.dataset.productId);
      if (target && target.stock > 0) startCheckout(target.id);
      else if (target) openProductDetail(target.id);
      else switchView('home');
    }
  });

  document.getElementById('admin-logout-btn')?.addEventListener('click', handleLogout);
  document.getElementById('user-logout-btn')?.addEventListener('click', handleLogout);

  const filterOrders = () => renderAccountView(state.userProfile, state.orders, 'orders');
  document.getElementById('account-order-search')?.addEventListener('input', filterOrders);
  document.getElementById('account-order-status-filter')?.addEventListener('change', filterOrders);
  document.getElementById('account-order-type-tabs')?.addEventListener('click', (e) => {
    const tab = e.target.closest('[data-order-type-tab]');
    if (!tab) return;
    document.querySelectorAll('#account-order-type-tabs [data-order-type-tab]').forEach((btn) => {
      const isSel = btn === tab;
      btn.classList.toggle('is-active', isSel);
      btn.setAttribute('aria-selected', String(isSel));
    });
    filterOrders();
  });

  bindAuthEvents({ state, switchView });
}
