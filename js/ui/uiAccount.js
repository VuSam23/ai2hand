/**
 * js/ui/uiAccount.js — Render Trang Tài khoản (#view-account)
 */
import { getAdminSession, isAdminLoggedIn, isUserLoggedIn } from '../services/adminApi.js';
import { parseOtpOrderState } from '../services/otpApi.js';
import { formatVnd, escapeHtml, formatDateTime, getInitials } from './uiCommon.js';
import { isPrebuiltAccountOrder, renderPrebuiltAccountGuideHtml, maskCredentialText } from './uiPrebuiltGuide.js';

export function closeProfileDropdown() {
  const wrap = document.getElementById('header-user-menu');
  const btn = document.getElementById('header-avatar-btn');
  const menu = document.getElementById('user-profile-dropdown');
  wrap?.classList.remove('is-open');
  btn?.setAttribute('aria-expanded', 'false');
  if (menu) menu.hidden = true;
}

export function toggleProfileDropdown() {
  const wrap = document.getElementById('header-user-menu');
  const btn = document.getElementById('header-avatar-btn');
  const menu = document.getElementById('user-profile-dropdown');
  if (!menu) return;
  const open = menu.hidden;
  wrap?.classList.toggle('is-open', open);
  btn?.setAttribute('aria-expanded', String(open));
  menu.hidden = !open;
}

export function syncAuthNavUi() {
  const isAdmin = isAdminLoggedIn();
  const isLoggedIn = isUserLoggedIn();
  const session = getAdminSession();
  const adminGrp = document.getElementById('sidebar-admin-group');
  if (adminGrp) adminGrp.hidden = !isAdmin;
  const headerAdminMenu = document.getElementById('header-admin-menu');
  if (headerAdminMenu) headerAdminMenu.hidden = !isAdmin;
  document.querySelectorAll('[data-tab="admin"]').forEach((btn) => {
    btn.hidden = !isAdmin;
  });
  document.querySelectorAll('[data-tab="my-orders"]').forEach((btn) => {
    btn.hidden = !isLoggedIn;
  });

  const guestEl = document.getElementById('header-user-guest');
  const profileEl = document.getElementById('header-user-profile');
  const initialEl = document.getElementById('header-user-initial');
  const nameEl = document.getElementById('header-user-name');
  const dropAvatar = document.getElementById('dropdown-user-avatar');
  const dropName = document.getElementById('dropdown-user-name');
  const dropEmail = document.getElementById('dropdown-user-email');
  const accountBtn = document.querySelector('.header-avatar-btn');
  if (accountBtn) accountBtn.classList.toggle('is-logged-in', isLoggedIn);
  if (guestEl) guestEl.hidden = isLoggedIn;
  if (profileEl) profileEl.hidden = !isLoggedIn;
  if (!isLoggedIn) closeProfileDropdown();
  if (isLoggedIn) {
    const email = String(session?.email || '').trim();
    const shortName = email.includes('@') ? email.split('@')[0] : String(session?.name || 'User').trim();
    const initialSource = shortName || email || session?.name || 'U';
    const initialChar = initialSource.charAt(0).toUpperCase();
    if (initialEl) initialEl.textContent = initialChar;
    if (nameEl) nameEl.textContent = shortName;
    if (dropAvatar) dropAvatar.textContent = initialChar;
    if (dropName) dropName.textContent = isAdmin ? 'Quản trị viên' : (session?.name || shortName);
    if (dropEmail) dropEmail.textContent = email || 'Đã đăng nhập';
  }
}

function renderOtpOrderCells(order, otpState) {
  const copyBtn = (val, label = 'Copy') =>
    `<button type="button" class="copy-btn" data-copy-raw="${escapeHtml(val)}" title="Sao chép ${escapeHtml(label)}"><svg class="icon" aria-hidden="true"><use href="#icon-copy" /></svg><span>${escapeHtml(label)}</span></button>`;
  const buyMore = `<button type="button" class="btn btn-ghost btn-detail" data-action="buy-again" data-product-id="${escapeHtml(order.productId)}">Mua thêm</button>`;
  const phoneLine = otpState.phone
    ? `<div class="acc-cred-pill"><code>SĐT: <strong>${escapeHtml(otpState.phone)}</strong></code>${copyBtn(otpState.phone, 'Copy SĐT')}</div>`
    : '';

  if (otpState.isCancelled) {
    return {
      statusBadge: '<span class="acc-status-badge" style="background:var(--color-error-soft);color:var(--color-error);">Đã hủy số</span>',
      credCell: `${phoneLine}<div class="acc-order-sub" style="margin-top:0.3rem;">Số thuê OTP đã được hủy.</div>`,
      actionsHtml: buyMore,
    };
  }
  if (otpState.otp) {
    const smsNote = otpState.smsContent ? `<div class="acc-order-sub" style="margin-top:0.3rem;">Tin nhắn: ${escapeHtml(otpState.smsContent)}</div>` : '';
    return {
      statusBadge: '<span class="acc-status-badge"><span class="pulse-dot" aria-hidden="true"></span>Đã nhận OTP</span>',
      credCell: `<div class="acc-cred-pill"><code>SĐT: ${escapeHtml(otpState.phone || '—')} | OTP: <strong>${escapeHtml(otpState.otp)}</strong></code><div style="display:flex;gap:0.35rem;flex-shrink:0;">${copyBtn(otpState.otp, 'Copy OTP')}${otpState.phone ? copyBtn(otpState.phone, 'SĐT') : ''}</div></div>${smsNote}`,
      actionsHtml: buyMore,
    };
  }
  const countdownHtml = otpState.expireMs > 0
    ? `<div class="acc-order-sub" style="margin-top:0.3rem;">Hết hạn sau: <strong class="otp-countdown" data-otp-expire="${otpState.expireMs}">--:--</strong></div>`
    : '';
  const checkBtn = `<button type="button" class="btn btn-primary" data-action="check-otp" data-order-code="${escapeHtml(order.orderCode)}">Lấy mã OTP</button>`;
  const cancelBtn = `<button type="button" class="btn btn-ghost text-error" data-action="cancel-otp" data-order-code="${escapeHtml(order.orderCode)}">Hủy số</button>`;
  return {
    statusBadge: otpState.isExpired
      ? '<span class="acc-status-badge" style="background:var(--color-surface-high);color:var(--color-ink-muted);">Hết hạn nhận OTP</span>'
      : '<span class="acc-status-badge"><span class="pulse-dot" aria-hidden="true"></span>Đang chờ mã OTP</span>',
    credCell: `${phoneLine}${otpState.isExpired ? '<div class="acc-order-sub" style="margin-top:0.3rem;">Đã hết thời gian chờ OTP.</div>' : countdownHtml}`,
    actionsHtml: `${checkBtn}${cancelBtn}${buyMore}`,
  };
}

export function renderAccountView(profile, orders = [], defaultTab = 'orders') {
  if (!profile) return;

  const session = getAdminSession();
  const displayName = session?.name || profile.name || 'Khách hàng';
  const displayEmail = session?.email || profile.email || '';

  const avatarEl = document.getElementById('acc-sidebar-avatar');
  const sideName = document.getElementById('acc-sidebar-name');
  const sideEmail = document.getElementById('acc-sidebar-email');
  const sideCount = document.getElementById('acc-sidebar-order-count');
  const profileCard = document.getElementById('acc-profile-card');

  if (avatarEl) avatarEl.textContent = getInitials(displayName);
  if (sideName) sideName.textContent = displayName;
  if (sideEmail) sideEmail.textContent = displayEmail;
  if (sideCount) sideCount.textContent = `${orders.length} đơn`;

  const inputName = document.getElementById('acc-input-name');
  const inputEmail = document.getElementById('acc-input-email');
  const inputPhone = document.getElementById('acc-input-phone');
  if (inputName) inputName.value = displayName;
  if (inputEmail) inputEmail.value = displayEmail;
  if (inputPhone) inputPhone.value = profile.phone || '';

  const tabOrders = document.getElementById('acc-tab-orders');
  const showProfile = defaultTab === 'profile';
  if (profileCard) profileCard.hidden = !showProfile;
  if (tabOrders) tabOrders.hidden = showProfile;
  document.getElementById('acc-nav-orders')?.classList.toggle('is-active', !showProfile);
  document.getElementById('acc-nav-profile')?.classList.toggle('is-active', showProfile);

  const paidOrders = orders.filter((o) => {
    const st = String(o.status || 'PAID').toUpperCase();
    return o.orderType !== 'wallet_topup' && (st === 'PAID' || st === 'PENDING_MANUAL');
  });
  const totalPaidAmount = paidOrders.reduce((sum, item) => sum + (Number(item.totalAmount) || 0), 0);
  const totalKeys = paidOrders.reduce(
    (sum, item) =>
      sum +
      (Array.isArray(item.credentials) && item.credentials.length > 0
        ? item.credentials.length
        : Number(item.quantity) || 1),
    0
  );
  const statOrdersEl = document.getElementById('acc-stat-orders');
  const statKeysEl = document.getElementById('acc-stat-keys');
  if (statOrdersEl) statOrdersEl.textContent = formatVnd(totalPaidAmount);
  if (statKeysEl) statKeysEl.textContent = `${String(totalKeys).padStart(2, '0')} tài khoản`;

  const tbody = document.getElementById('account-orders-tbody');
  if (!tbody) return;

  const searchQ = (document.getElementById('account-order-search')?.value || '').trim().toLowerCase();
  const statusFilter = document.getElementById('account-order-status-filter')?.value || 'all';
  const activeTypeTab = document.querySelector('#account-order-type-tabs [data-order-type-tab].is-active')?.dataset.orderTypeTab || 'all';
  const getOrderKind = (o) => (o.orderType === 'wallet_topup' ? 'topup' : parseOtpOrderState(o).isOtp ? 'otp' : 'accounts');
  const filteredOrders = orders.filter((o) => {
    const st = String(o.status || 'PAID').toUpperCase();
    const matchType = activeTypeTab === 'all' || getOrderKind(o) === activeTypeTab;
    const matchStatus = statusFilter === 'all' || st === statusFilter;
    const matchQ =
      !searchQ ||
      String(o.orderCode || '').toLowerCase().includes(searchQ) ||
      String(o.productName || '').toLowerCase().includes(searchQ) ||
      String(o.contact || '').toLowerCase().includes(searchQ);
    return matchType && matchStatus && matchQ;
  });

  if (filteredOrders.length === 0) {
    tbody.innerHTML = `
      <tr class="acc-empty-row">
        <td colspan="5" class="acc-empty-cell" style="text-align:center;padding:32px 16px;">
          <div class="empty-state">
            ${orders.length === 0 ? 'Tài khoản của bạn chưa có đơn hàng nào. Hãy chọn một gói ngoài Cửa hàng để nhận tài khoản tức thì!' : 'Không tìm thấy đơn hàng phù hợp với bộ lọc.'}
          </div>
        </td>
      </tr>
    `;
    document.dispatchEvent(new CustomEvent('acc:orders-rendered'));
    return;
  }

  tbody.innerHTML = filteredOrders
    .map((order) => {
      const otpState = parseOtpOrderState(order);
      let statusBadge;
      let credCell;
      let actionsHtml;
      if (order.orderType === 'wallet_topup') {
        const credText = Array.isArray(order.credentials) ? order.credentials.join(' ') : `Đã nạp ${formatVnd(order.totalAmount)} vào ví`;
        statusBadge = '<span class="acc-status-badge"><span class="pulse-dot" aria-hidden="true"></span>Đã nạp ví</span>';
        credCell = `<div class="acc-cred-pill"><code>${escapeHtml(credText)}</code></div>`;
        actionsHtml = '';
      } else if (otpState.isOtp) {
        ({ statusBadge, credCell, actionsHtml } = renderOtpOrderCells(order, otpState));
      } else {
        const credText = Array.isArray(order.credentials) ? order.credentials.join('\n') : '';
        const isManual = String(order.status || '').toUpperCase() === 'PENDING_MANUAL';
        statusBadge = isManual
          ? '<span class="acc-status-badge">Đang chờ cấp key</span>'
          : '<span class="acc-status-badge"><span class="pulse-dot" aria-hidden="true"></span>Đã bàn giao</span>';
        const showPrebuiltGuide = isPrebuiltAccountOrder(order);
        const guideHtml = showPrebuiltGuide
          ? renderPrebuiltAccountGuideHtml({ compact: true, durationLabel: order.duration || '' })
          : '';
        const hasMask = credText.includes('|');
        const maskedText = hasMask ? maskCredentialText(credText) : credText;
        const toggleMaskBtn = hasMask
          ? `<button type="button" class="copy-btn" data-action="toggle-cred-mask" title="Hiện hoặc ẩn mật khẩu"><span>👁️ Hiện</span></button>`
          : '';
        credCell = isManual
          ? `<div class="acc-order-sub">Đã nhận tiền • Liên hệ <a href="https://zalo.me/0373786203" target="_blank" rel="noopener noreferrer">Zalo 0373786203</a> / <a href="https://t.me/Acc2Hand" target="_blank" rel="noopener noreferrer">Telegram @Acc2Hand</a> kèm mã <strong>#${escapeHtml(order.orderCode)}</strong> để kích hoạt ngay.</div>`
          : `<div class="acc-cred-pill">
                <code data-masked="${hasMask ? 'true' : 'false'}" data-raw="${escapeHtml(credText)}" data-mask="${escapeHtml(maskedText)}">${escapeHtml(maskedText)}</code>
                <div style="display:flex;align-items:center;gap:0.35rem;flex-shrink:0;">
                  ${toggleMaskBtn}
                  <button type="button" class="copy-btn" data-copy-raw="${escapeHtml(credText)}" title="Sao chép tài khoản">
                    <svg class="icon" aria-hidden="true"><use href="#icon-copy" /></svg>
                    <span>Copy</span>
                  </button>
                </div>
              </div>${guideHtml}`;
        actionsHtml = `<button type="button" class="btn btn-ghost btn-detail" data-action="buy-again" data-product-id="${escapeHtml(order.productId)}">Mua thêm</button>`;
      }
      return `
        <tr>
          <td data-label="Mã đơn & Ngày">
            <span class="acc-order-code">#${escapeHtml(order.orderCode)}</span>
            <span class="acc-order-date">${escapeHtml(formatDateTime(order.paidAt || order.createdAt))}</span>
          </td>
          <td data-label="Sản phẩm & Gói">
            <div class="acc-order-product">${escapeHtml(order.productName)}</div>
            <div class="acc-order-sub">SL: ${order.quantity} • ${formatVnd(order.totalAmount)} • Nhận: ${escapeHtml(order.contact)}</div>
          </td>
          <td data-label="Trạng thái">
            ${statusBadge}
          </td>
          <td data-label="Tài khoản / Mã kích hoạt">
            ${credCell}
          </td>
          <td data-label="Thao tác">
            <div class="acc-row-actions">${actionsHtml}</div>
          </td>
        </tr>
      `;
    })
    .join('');
  document.dispatchEvent(new CustomEvent('acc:orders-rendered'));
}
