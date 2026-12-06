/**
 * js/ui/uiOtpWatchers.js — Vòng lặp đếm ngược & Auto-polling 5s kiểm tra OTP
 */
import { callOtpAction, parseOtpOrderState, applyOtpResultToOrder } from '../services/otpApi.js';
import { syncWalletUi } from './uiWallet.js';
import { showToast } from './uiCommon.js';

let pageCountdownTimer = null;
let pagePollTimer = null;
let isPagePolling = false;

export function stopOtpPageWatchers() {
  if (pageCountdownTimer) { clearInterval(pageCountdownTimer); pageCountdownTimer = null; }
  if (pagePollTimer) { clearInterval(pagePollTimer); pagePollTimer = null; }
}

export function syncOtpPageWatchers(state, onRefresh) {
  const sec = document.getElementById('view-otp');
  const pending = (state.orders || []).filter((o) => { const p = parseOtpOrderState(o); return p.isPending || p.needsRefundCheck; });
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
    if (expiredNow) onRefresh();
  };

  tickCountdowns();
  if (!pageCountdownTimer) pageCountdownTimer = setInterval(tickCountdowns, 1000);
  if (!pagePollTimer) {
    pagePollTimer = setInterval(async () => {
      if (isPagePolling || document.hidden) return;
      const view = document.getElementById('view-otp');
      const active = (state.orders || []).filter((o) => { const p = parseOtpOrderState(o); return p.isPending || p.needsRefundCheck; });
      if (!view || view.hidden || active.length === 0) return stopOtpPageWatchers();
      isPagePolling = true;
      try {
        let dirty = false;
        for (const ord of active) {
          const res = await callOtpAction(ord.orderCode, 'check').catch(() => null);
          if (!res) continue;
          if (res.balance !== undefined && Number.isFinite(Number(res.balance))) {
            state.walletBalance = Number(res.balance);
            syncWalletUi(state);
          }
          if (applyOtpResultToOrder(ord, res)) dirty = true;
          if (res.autoRefunded) { showToast(res.message || 'Hết thời gian chờ OTP, hệ thống đã tự động hoàn tiền vào ví.', 'success'); dirty = true; }
          else if (res.status === 'success' && res.otp) showToast(`Đã nhận OTP #${ord.orderCode}: ${res.otp}`, 'success');
        }
        if (dirty) onRefresh();
      } finally {
        isPagePolling = false;
      }
    }, 5000);
  }
}

export function startOtpAutoPolling(state, onRefresh) {
  return syncOtpPageWatchers(state, onRefresh);
}

