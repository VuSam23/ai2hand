/**
 * js/ui/uiPaymentQr.js — Component dùng chung hiển thị mã VietQR & 4 dòng Copy 1 chạm
 */
import { VIETQR_CONFIG } from '../config/config.js';
import { formatVnd, escapeHtml, copyText } from './uiCommon.js';

const BANK_BIN_MAP = {
  '970422': 'MB Bank',
  '970415': 'VietinBank',
  '970436': 'Vietcombank',
  '970418': 'BIDV',
  '970407': 'Techcombank',
  '970416': 'ACB',
  '970423': 'TPBank',
  '970432': 'VPBank',
  '970405': 'Agribank',
  '970403': 'Sacombank',
  '970448': 'OCB',
  '970441': 'VIB',
  '970437': 'HDBank',
  '970454': 'BVBank',
  '970426': 'MSB',
};

function cleanFallback(val, fallback) {
  const s = String(val || '').trim();
  return !s || s.startsWith('[') ? fallback : s;
}

function resolveBankLabel(order) {
  const bin = String(order?.bankBin || '').trim();
  if (bin && BANK_BIN_MAP[bin]) return `${BANK_BIN_MAP[bin]} (${bin})`;
  return cleanFallback(VIETQR_CONFIG.BANK_NAME, 'Ngân hàng VietQR (payOS)');
}

function buildCopyRow(label, displayValue, copyValue, { mono = false, highlight = false, valueClass = '' } = {}) {
  const safeDisplay = escapeHtml(displayValue);
  const safeCopy = escapeHtml(copyValue);
  const safeLabel = escapeHtml(label);
  const valCls = [mono ? 'mono-text' : '', valueClass].filter(Boolean).join(' ');
  return `
    <div class="copy-row${highlight ? ' is-highlight' : ''}">
      <div class="copy-row-meta">
        <span class="copy-label">${safeLabel}</span>
        <strong class="${valCls}">${safeDisplay}</strong>
      </div>
      <button type="button" class="copy-btn" data-copy-value="${safeCopy}" data-copy-label="${safeLabel}">
        <svg class="icon" aria-hidden="true"><use href="#icon-copy" /></svg>
        <span>Copy</span>
      </button>
    </div>`;
}

export function renderPaymentQrCard(container, order) {
  if (!container || !order) return;
  const bankLabel = resolveBankLabel(order);
  const accountNo = order.bankAccountNo || cleanFallback(VIETQR_CONFIG.ACCOUNT_NO, '---');
  const accountName = order.bankAccountName || cleanFallback(VIETQR_CONFIG.ACCOUNT_NAME, 'Chủ tài khoản VietQR');
  const amountNum = Math.round(Number(order.totalAmount) || 0);
  const transferContent = order.transferContent || order.orderCode || '';

  container.innerHTML = `
    <div class="qr-layout">
      <div class="qr-image-box">
        <img class="qr-card-img" src="${escapeHtml(order.qrUrl || '')}" alt="Mã QR thanh toán VietQR" loading="eager" />
        <div class="qr-fallback-msg" hidden>
          Không tải được ảnh QR tự động. Vui lòng dùng nút <strong>Copy</strong> thông tin chuyển khoản bên cạnh.
        </div>
        <p class="qr-caption">Mở App Ngân hàng bất kỳ để quét mã</p>
      </div>
      <div class="bank-details">
        <div class="qr-bank-pill">Ngân hàng: <strong>${escapeHtml(bankLabel)}</strong></div>
        ${buildCopyRow('Số tài khoản', accountNo, accountNo, { mono: true })}
        ${buildCopyRow('Chủ tài khoản', accountName, accountName)}
        ${buildCopyRow('Số tiền', formatVnd(amountNum), String(amountNum), { valueClass: 'text-primary' })}
        ${buildCopyRow('Nội dung chuyển khoản (Bắt buộc)', transferContent, transferContent, { mono: true, highlight: true, valueClass: 'text-error' })}
      </div>
    </div>`;

  const img = container.querySelector('.qr-card-img');
  const fallback = container.querySelector('.qr-fallback-msg');
  img?.addEventListener('error', () => {
    img.hidden = true;
    if (fallback) fallback.hidden = false;
  });
}

export function bindQrCopyDelegation(container) {
  container?.addEventListener('click', (e) => {
    const btn = e.target.closest('.copy-btn[data-copy-value]');
    if (!btn) return;
    copyText(btn.dataset.copyValue || '', btn.dataset.copyLabel || 'Thông tin', btn);
  });
}

