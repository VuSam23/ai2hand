/**
 * js/ui/uiOtpSessionsRender.js — Render danh sách phiên thuê số & ô ghi chú OTP
 */
import { hasUserAuthSession } from '../services/authRefresh.js';
import { parseOtpOrderState } from '../services/otpApi.js';
import { escapeHtml, formatDateTime } from './uiCommon.js';

const DAY_MS = 24 * 60 * 60 * 1000;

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
    ? `<span class="acc-order-sub">Còn <strong class="otp-page-countdown" data-otp-expire="${otp.expireMs}">--:--</strong> • Tự động hoàn tiền nếu không có mã</span>`
    : otp.needsRefundCheck && otp.isExpired
    ? `<span class="acc-order-sub">Đã hết 15 phút • Đang đối soát hoàn tiền ví...</span>`
    : `<span class="acc-order-sub">#${escapeHtml(order.orderCode)} • ${escapeHtml(formatDateTime(order.createdAt))}</span>`;

  const actionBtns = otp.needsRefundCheck
    ? `<div style="display:flex;gap:0.45rem;flex-wrap:wrap;"><button type="button" class="btn btn-primary" data-otp-action="check" data-order-code="${escapeHtml(order.orderCode)}">${otp.isExpired ? 'Hoàn tiền ngay' : 'Lấy mã OTP'}</button><button type="button" class="btn btn-ghost text-error" data-otp-action="cancel" data-order-code="${escapeHtml(order.orderCode)}">Hủy số</button></div>`
    : !otp.otp && !otp.isCancelled ? `<button type="button" class="btn btn-ghost" data-otp-action="check" data-order-code="${escapeHtml(order.orderCode)}">Kiểm tra lại</button>` : '';

  return `<article class="otp-session-card"><div class="otp-session-top"><strong>${escapeHtml(order.productName)}</strong>${statusPill}</div>${phoneRow}${renderNoteSlotHtml(order, noteDrafts)}${otpBox}<div class="otp-session-actions">${countdownHtml}${actionBtns}</div></article>`;
}

export function renderOtpSessionsList(state, noteDrafts = new Map()) {
  const wrap = document.getElementById('otp-sessions-list');
  if (!wrap) return;
  if (!hasUserAuthSession(state)) {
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
  const activeStatuses = new Set(['PAID', 'PROCESSING', 'COMPLETED']);
  const list = (state.orders || [])
    .map((o) => ({ order: o, otp: parseOtpOrderState(o) }))
    .filter(({ order, otp }) => {
      if (!otp.isOtp) return false;
      const createdMs = Date.parse(order.createdAt);
      const isRecent = !Number.isFinite(createdMs) || now - createdMs <= DAY_MS;
      const inWindow = otp.isPending || (isRecent && activeStatuses.has(order.status)) || isRecent;
      if (!inWindow) return false;
      return !q || String(otp.phone || '').toLowerCase().includes(q) || String(order.userNote || '').toLowerCase().includes(q);
    });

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

