/**
 * js/ui/uiCheckout.js — Tầng 3: Gắn sự kiện Modal VietQR, Voucher & Polling Supabase
 */
import { CONTACT_REGEX } from '../config/config.js';
import { validatePromoCode } from '../services/promoApi.js';
import {
  createOrder, confirmPaymentAndDeliver, fetchProducts, fetchOwnOrderByCode, pollOrderStatus, stopOrderPolling,
} from '../services/supabaseApi.js';
import { fetchWalletBalance, purchaseWithWallet } from '../services/walletApi.js';
import { syncWalletUi } from './uiWallet.js';
import { showToast, formatVnd } from './uiCommon.js';
import { bindQrCopyDelegation } from './uiPaymentQr.js';
import { bindDeliveredActionEvents } from './uiPrebuiltGuide.js';
import {
  calculateCheckoutTotal, updateCheckoutPriceUi, openCheckoutModal, closeCheckoutModal, switchModalStep,
  renderVietQrStep, renderDeliveredStep, syncQtyControls, syncCheckoutVariantUi, resolveCheckoutVariant, syncCheckoutAccountTypeOptions,
} from './uiCheckoutSteps.js';

export {
  calculateCheckoutTotal, updateCheckoutPriceUi, openCheckoutModal, closeCheckoutModal, switchModalStep, renderVietQrStep, renderDeliveredStep,
};

export function bindCheckoutEvents({ state, refreshCatalogUi, refreshAccountData }) {
  document.getElementById('modal-close-btn')?.addEventListener('click', closeCheckoutModal);
  document.getElementById('success-done-btn')?.addEventListener('click', closeCheckoutModal);
  document.getElementById('checkout-modal')?.addEventListener('click', (e) => {
    const isQrStep = document.getElementById('checkout-qr-step')?.hidden === false;
    if (e.target.id === 'checkout-modal' && !isQrStep) closeCheckoutModal();
  });
  document.getElementById('qr-recreate-btn')?.addEventListener('click', () => {
    stopOrderPolling();
    const isTopup = state.pendingOrder?.orderType === 'wallet_topup';
    state.pendingOrder = null;
    if (isTopup) {
      closeCheckoutModal();
      return document.dispatchEvent(new CustomEvent('wallet:topup-open'));
    }
    switchModalStep('form');
  });

  bindQrCopyDelegation(document.getElementById('checkout-qr-card'));

  const qtyInput = document.getElementById('checkout-qty');
  const adjustQty = (nextQty) => {
    if (!state.checkoutProduct || !qtyInput) return;
    const availStock = Number(state.checkoutVariant?.stock ?? state.checkoutProduct.stock ?? 0);
    if (availStock <= 0) {
      qtyInput.value = '0';
      return syncQtyControls(0, 0);
    }
    if (nextQty > availStock) showToast(`Chỉ còn tối đa ${availStock} tài khoản trong kho.`, 'info');
    const clamped = Math.max(1, Math.min(availStock, nextQty));
    qtyInput.value = String(clamped);
    syncQtyControls(clamped, availStock);
    updateCheckoutPriceUi(state);
  };
  document.getElementById('checkout-qty-minus')?.addEventListener('click', () => adjustQty((Number.parseInt(qtyInput?.value, 10) || 1) - 1));
  document.getElementById('checkout-qty-plus')?.addEventListener('click', () => adjustQty((Number.parseInt(qtyInput?.value, 10) || 1) + 1));

  const setVoucherNote = (text = '', isError = false, hidden = false) => {
    const noteEl = document.getElementById('checkout-discount-note');
    if (!noteEl) return;
    noteEl.hidden = hidden;
    noteEl.textContent = text;
    noteEl.classList.toggle('is-error', isError);
  };

  const handleVariantChange = async (e) => {
    if (!state.checkoutProduct) return;
    const dur = document.getElementById('checkout-duration-select')?.value || '1 Tháng';
    const typeSelect = document.getElementById('checkout-account-type-select');
    if (e?.target?.id === 'checkout-duration-select') syncCheckoutAccountTypeOptions(state, dur, typeSelect?.value || '');
    const chosen = resolveCheckoutVariant(state.checkoutProduct, dur, typeSelect?.value || 'TK cấp sẵn');
    if (state.checkoutVariant?.network) chosen.network = state.checkoutVariant.network;
    syncCheckoutVariantUi(state, chosen);
    if (state.activeVoucher) {
      try {
        await validatePromoCode(state.activeVoucher.code, state.checkoutProduct?.id, chosen.label);
        setVoucherNote(`Đã áp dụng ${state.activeVoucher.code}: ${state.activeVoucher.label}!`, false, false);
      } catch (err) {
        state.activeVoucher = null;
        setVoucherNote(err.message || 'Mã giảm giá không áp dụng cho gói vừa chọn.', true, false);
      }
      updateCheckoutPriceUi(state);
    }
  };
  document.getElementById('checkout-duration-select')?.addEventListener('change', handleVariantChange);
  document.getElementById('checkout-account-type-select')?.addEventListener('change', handleVariantChange);

  document.getElementById('checkout-voucher-btn')?.addEventListener('click', async () => {
    const code = document.getElementById('checkout-voucher-input')?.value.trim().toUpperCase() || '';
    if (!code) {
      state.activeVoucher = null;
      setVoucherNote('', false, true);
      return updateCheckoutPriceUi(state);
    }
    try {
      const duration = state.checkoutVariant?.label || state.checkoutProduct?.duration || '1 Tháng';
      const promo = await validatePromoCode(code, state.checkoutProduct?.id, duration);
      state.activeVoucher = promo;
      setVoucherNote(`Đã áp dụng ${promo.code}: ${promo.label}!`, false, false);
      updateCheckoutPriceUi(state);
      showToast(`Áp dụng thành công mã ${promo.code}!`, 'success');
    } catch (err) {
      state.activeVoucher = null;
      setVoucherNote(err.message || 'Mã giảm giá không hợp lệ.', true, false);
      updateCheckoutPriceUi(state);
      showToast(err.message || 'Mã giảm giá không hợp lệ.', 'error');
    }
  });

  const handleOrderPaid = async (completedOrder) => {
    state.products = await fetchProducts();
    refreshCatalogUi();
    state.walletBalance = await fetchWalletBalance();
    syncWalletUi(state);
    await refreshAccountData();
    document.dispatchEvent(new CustomEvent('otp:orders-updated'));
    renderDeliveredStep(completedOrder);
    if (completedOrder.status === 'PENDING_MANUAL') {
      return showToast(`Đơn ${completedOrder.orderCode} đã thanh toán! Admin sẽ liên hệ qua Email/Zalo để cấp key.`, 'info');
    }
    showToast(
      completedOrder.orderType === 'wallet_topup'
        ? `Nạp thành công ${completedOrder.totalAmount?.toLocaleString('vi-VN')}đ vào ví!`
        : `Đơn ${completedOrder.orderCode} đã thanh toán thành công!`,
      'success'
    );
  };

  const getValidatedContact = () => {
    const contact = document.getElementById('checkout-contact').value.trim();
    const errorEl = document.getElementById('checkout-contact-error');
    const isSharedFamily = state.checkoutVariant?.accountType === 'Dùng chung';
    if (isSharedFamily && !CONTACT_REGEX.EMAIL.test(contact)) {
      errorEl.textContent = 'Với gói Dùng chung, vui lòng nhập đúng địa chỉ Email / Gmail cần thêm vào nhóm Family.';
      errorEl.hidden = false;
      showToast('Vui lòng nhập địa chỉ Gmail hợp lệ để thêm vào Family.', 'error');
      return null;
    }
    if (!CONTACT_REGEX.EMAIL.test(contact) && !CONTACT_REGEX.VN_PHONE.test(contact)) {
      errorEl.textContent = 'Vui lòng nhập Email hợp lệ hoặc SĐT Zalo Việt Nam (10 số).';
      errorEl.hidden = false;
      showToast('Email hoặc SĐT Zalo chưa đúng định dạng.', 'error');
      return null;
    }
    errorEl.hidden = true;
    return contact;
  };

  document.getElementById('checkout-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.checkoutProduct) return;
    const contact = getValidatedContact();
    if (!contact) return;
    const submitBtn = document.getElementById('checkout-create-btn');
    submitBtn.disabled = true;
    try {
      state.pendingOrder = await createOrder({
        productId: state.checkoutProduct.id,
        productSnapshot: state.checkoutProduct,
        quantity: Number.parseInt(qtyInput?.value, 10) || 1,
        contact,
        customUnitPrice: state.checkoutVariant?.price,
        customDuration: state.checkoutVariant?.label,
        accountType: state.checkoutVariant?.accountType,
        network: state.checkoutVariant?.network || '',
        voucherCode: state.activeVoucher?.code || '',
      });
      renderVietQrStep(state.pendingOrder);
      pollOrderStatus(state.pendingOrder.orderCode, handleOrderPaid, 3000);
    } catch (err) {
      showToast(err.message || 'Không thể tạo đơn hàng.', 'error');
    } finally {
      submitBtn.disabled = false;
    }
  });

  document.getElementById('checkout-wallet-pay-btn')?.addEventListener('click', async () => {
    if (!state.checkoutProduct) return;
    const contact = getValidatedContact();
    if (!contact) return;
    const walletBtn = document.getElementById('checkout-wallet-pay-btn');
    const createBtn = document.getElementById('checkout-create-btn');
    const span = walletBtn?.querySelector('span');
    const prev = span?.textContent || '';
    if (walletBtn) walletBtn.disabled = true;
    if (createBtn) createBtn.disabled = true;
    if (span) span.textContent = 'Đang trừ ví & giao hàng...';
    try {
      const res = await purchaseWithWallet({
        productId: state.checkoutProduct.id,
        quantity: Number.parseInt(qtyInput?.value, 10) || 1,
        contact,
        customDuration: state.checkoutVariant?.label,
        accountType: state.checkoutVariant?.accountType,
        network: state.checkoutVariant?.network || '',
        voucherCode: state.activeVoucher?.code || '',
      });
      if (typeof res.balance === 'number') { state.walletBalance = res.balance; syncWalletUi(state); }
      await handleOrderPaid(res.order);
    } catch (err) {
      if (typeof err?.balance === 'number') { state.walletBalance = err.balance; syncWalletUi(state); }
      showToast(err.message || 'Thanh toán ví thất bại.', 'error');
    } finally {
      if (span && span.textContent === 'Đang trừ ví & giao hàng...') span.textContent = prev;
      if (walletBtn) walletBtn.disabled = false;
      if (createBtn) createBtn.disabled = false;
    }
  });

  document.getElementById('checkout-topup-shortfall-btn')?.addEventListener('click', (e) => {
    const need = Math.max(10000, Number(e.currentTarget.dataset.shortfall || 10000));
    const name = state.checkoutProduct?.name || 'đơn hàng';
    closeCheckoutModal();
    document.dispatchEvent(new CustomEvent('wallet:topup-open', {
      detail: { amount: need, reason: `Nạp thêm ${formatVnd(need)} để mua ${name} bằng Ví.` },
    }));
  });

  document.getElementById('check-order-status-btn')?.addEventListener('click', async (e) => {
    if (!state.pendingOrder) return;
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const order = await fetchOwnOrderByCode(state.pendingOrder.orderCode);
      if ((order?.status === 'PAID' && order.credentials.length > 0) || order?.status === 'PENDING_MANUAL') {
        await handleOrderPaid(order);
      } else {
        showToast('Hệ thống chưa ghi nhận giao dịch. Vui lòng đợi vài giây rồi thử lại.', 'info');
      }
    } catch (err) {
      showToast(err.message || 'Không thể kiểm tra trạng thái đơn.', 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('simulate-paid-btn')?.addEventListener('click', async (e) => {
    if (!state.pendingOrder) return;
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await handleOrderPaid(await confirmPaymentAndDeliver(state.pendingOrder.orderCode));
    } catch (err) {
      showToast(err.message || 'Lỗi xác nhận thanh toán.', 'error');
    } finally {
      btn.disabled = false;
    }
  });

  bindDeliveredActionEvents();
}

export async function handlePaymentReturnUrl({ switchView, refreshAccountData }) {
  const params = new URLSearchParams(window.location.search || '');
  const payment = params.get('payment');
  const orderCode = (params.get('order') || '').trim();
  if (!payment && !orderCode) return;
  window.history.replaceState({}, document.title, window.location.pathname + window.location.hash);
  if (payment === 'cancel') {
    return showToast(orderCode ? `Bạn đã hủy thanh toán đơn #${orderCode}.` : 'Bạn đã hủy thanh toán.', 'info');
  }
  if (payment === 'success' && orderCode) {
    try {
      const order = await fetchOwnOrderByCode(orderCode);
      if ((order?.status === 'PAID' && order.credentials.length > 0) || order?.status === 'PENDING_MANUAL') {
        await refreshAccountData();
        const modal = document.getElementById('checkout-modal');
        if (modal) { modal.hidden = false; document.body.style.overflow = 'hidden'; }
        renderDeliveredStep(order);
        if (order.status === 'PENDING_MANUAL') {
          return showToast(`Đơn #${orderCode} đã thanh toán! Admin sẽ liên hệ qua Email/Zalo để cấp key.`, 'info');
        }
        return showToast(`Đơn #${orderCode} đã thanh toán thành công!`, 'success');
      }
    } catch {
      // Chờ webhook cập nhật
    }
    switchView('my-orders');
    showToast(`Đơn #${orderCode} đang được xác nhận. Vui lòng kiểm tra lại sau vài giây.`, 'info');
  }
}
