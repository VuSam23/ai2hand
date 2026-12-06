/**
 * js/ui/uiOtpSessionsRender.js — Render danh sách phiên thuê số 2–3 dòng & ngăn Lịch sử Lazy-render
 */
import { hasUserAuthSession } from '../services/authRefresh.js';
import { parseOtpOrderState } from '../services/otpApi.js';
import { escapeHtml } from './uiCommon.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const HISTORY_STEP = 20;

function renderNoteEditorHtml(order, noteDrafts) {
  const codeAttr = escapeHtml(order.orderCode);
  if (!noteDrafts.has(order.orderCode)) return '';
  const draftVal = escapeHtml(noteDrafts.get(order.orderCode) ?? '');
  return `
    <div class="otp-note-slot" data-note-slot="${codeAttr}">
      <div class="otp-note-editor" data-note-editor="${codeAttr}">
        <input type="text" class="form-input otp-note-input" maxlength="200" data-note-input="${codeAttr}" value="${draftVal}" placeholder="VD: Acc Shopee 01..." autocomplete="off" />
        <button type="button" class="btn btn-primary otp-note-save-btn" data-otp-action="save-note" data-order-code="${codeAttr}">Lưu</button>
        <button type="button" class="btn btn-ghost otp-note-cancel-btn" data-otp-action="cancel-note" data-order-code="${codeAttr}">Hủy</button>
      </div>
    </div>`;
}

function renderSessionCard(order, otp, noteDrafts) {
  const codeAttr = escapeHtml(order.orderCode);
  const statusPill = otp.isPending && otp.expireMs > 0
    ? `<span class="otp-status-pill is-waiting"><span class="pulse-dot" aria-hidden="true"></span><span>⏳ <strong class="otp-page-countdown" data-otp-expire="${otp.expireMs}">--:--</strong></span></span>`
    : otp.needsRefundCheck && otp.isExpired ? '<span class="otp-status-pill is-expired">Quá 15p</span>'
    : otp.otp ? '<span class="otp-status-pill is-received">Đã nhận OTP</span>'
    : otp.isCancelled ? '<span class="otp-status-pill is-cancelled">Đã hủy / Hoàn tiền</span>'
    : '<span class="otp-status-pill is-expired">Hết hạn</span>';

  const noteVal = String(order.userNote ?? order.user_note ?? '').trim();
  const noteBtn = noteDrafts.has(order.orderCode) ? ''
    : `<button type="button" class="otp-note-inline-btn" data-otp-action="edit-note" data-order-code="${codeAttr}" title="${noteVal ? escapeHtml(noteVal) : 'Thêm ghi chú'}">✏️ ${noteVal ? escapeHtml(noteVal) : 'Ghi chú'}</button>`;

  const canReRent = Boolean(otp.phone && (otp.otp || otp.isExpired || otp.isCancelled));
  const midLeft = `<span class="otp-mid-phone"><strong class="otp-phone-big">${escapeHtml(otp.phone || 'Đang cấp...')}</strong>${otp.phone ? `<button type="button" class="copy-btn otp-mini-btn" data-copy-raw="${escapeHtml(otp.phone)}" title="Sao chép SĐT">Copy</button>` : ''}${canReRent ? `<button type="button" class="copy-btn otp-mini-btn otp-rerent-inline-btn" data-otp-action="rerent" data-order-code="${codeAttr}" data-product-id="${escapeHtml(order.productId || '')}" data-phone="${escapeHtml(otp.phone)}">Thuê lại</button>` : ''}</span>`;
  const midRight = otp.otp
    ? `<span class="otp-mid-code"><strong class="otp-code-big">${escapeHtml(otp.otp)}</strong><button type="button" class="copy-btn otp-mini-btn" data-copy-raw="${escapeHtml(otp.otp)}" title="Sao chép OTP">Copy mã</button></span>`
    : `<span class="otp-mid-hint">${otp.isCancelled ? 'Đã hoàn tiền ví' : otp.isExpired ? 'Hết hạn' : 'Đang chờ SMS...'}</span>`;

  const row3 = otp.needsRefundCheck
    ? `<div class="otp-session-actions"><span class="otp-row3-hint">${otp.isExpired ? 'Hết 15p • Chờ đối soát' : 'Tự hoàn tiền nếu không có mã'}</span>${otp.isExpired ? `<button type="button" class="btn btn-primary otp-row3-btn" data-otp-action="check" data-order-code="${codeAttr}">Hoàn tiền ngay</button>` : `<button type="button" class="btn btn-ghost text-error otp-row3-btn" data-otp-action="cancel" data-order-code="${codeAttr}">Hủy số</button>`}</div>`
    : '';

  return `<article class="otp-session-card"><div class="otp-session-top"><div class="otp-session-title-left"><strong>${escapeHtml(order.productName)}</strong>${noteBtn}</div>${statusPill}</div>${renderNoteEditorHtml(order, noteDrafts)}<div class="otp-session-mid">${midLeft}${midRight}</div>${row3}</article>`;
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
  const recentStatuses = new Set(['PAID', 'PROCESSING', 'COMPLETED']);
  const filtered = (state.orders || [])
    .map((o) => ({ order: o, otp: parseOtpOrderState(o) }))
    .filter(({ order, otp }) => {
      if (!otp.isOtp) return false;
      const createdMs = Date.parse(order.createdAt);
      const isRecent = !Number.isFinite(createdMs) || now - createdMs <= DAY_MS;
      if (!otp.isPending && !otp.needsRefundCheck && !(isRecent && (recentStatuses.has(order.status) || true))) return false;
      if (!otp.isPending && !otp.needsRefundCheck && !isRecent) return false;
      return !q || String(otp.phone || '').toLowerCase().includes(q) || String(order.userNote || '').toLowerCase().includes(q);
    });

  const activeSessions = filtered.filter(({ otp }) => otp.isPending || otp.needsRefundCheck || Boolean(otp.otp));
  const historySessions = filtered.filter(({ otp }) => !otp.isPending && !otp.needsRefundCheck && !otp.otp);

  const activeHtml = activeSessions.length > 0
    ? activeSessions.map(({ order, otp }) => renderSessionCard(order, otp, noteDrafts)).join('')
    : `<div class="empty-state otp-active-empty">${q ? 'Không tìm thấy phiên đang chờ hoặc đã nhận mã khớp từ khóa.' : 'Chưa có phiên nào đang chờ hoặc đã nhận mã.'}</div>`;

  let historyHtml = '';
  if (historySessions.length > 0) {
    const isExpanded = Boolean(state.isOtpHistoryExpanded) || Boolean(q);
    const cap = Math.max(HISTORY_STEP, Number(state.otpHistoryRenderCap) || HISTORY_STEP);
    const visibleHist = isExpanded ? historySessions.slice(0, cap) : [];
    const rem = Math.max(0, historySessions.length - visibleHist.length);
    const bodyHtml = isExpanded
      ? `<div class="otp-history-accordion-body">${visibleHist.map(({ order, otp }) => renderSessionCard(order, otp, noteDrafts)).join('')}${rem > 0 ? `<button type="button" class="btn btn-ghost otp-history-more-btn" data-otp-history-more="1">Xem thêm (+${Math.min(HISTORY_STEP, rem)})</button>` : ''}</div>`
      : '';
    historyHtml = `<div class="otp-history-accordion ${isExpanded ? 'is-open' : ''}"><button type="button" class="otp-history-accordion-header" data-otp-history-toggle="1" aria-expanded="${isExpanded}"><span>📜 Lịch sử thuê số đã hủy / hết hạn (${historySessions.length})</span><span class="otp-history-arrow" aria-hidden="true">▾</span></button>${bodyHtml}</div>`;
  }

  wrap.innerHTML = `${activeHtml}${historyHtml}`;

  liveEditors.forEach((liveEd, code) => {
    const slot = [...wrap.querySelectorAll('[data-note-slot]')].find((el) => el.dataset.noteSlot === code);
    if (slot) {
      slot.replaceChildren(liveEd);
      if (focusedCode === code) liveEd.querySelector('input')?.focus();
    }
  });
}
