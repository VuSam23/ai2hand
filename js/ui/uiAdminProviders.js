/**
 * js/ui/uiAdminProviders.js — Tab Nguồn API & Đồng bộ trong Admin Kho
 */
import { fetchProducts } from '../services/supabaseApi.js';
import { adminUpdateStock } from '../services/adminApi.js';
import { adminSyncProviderServices, adminSetApiProductPrice } from '../services/adminManualApi.js';
import { fetchOtpServicePopularity, getCachedOtpPopularity, sortOtpProductsByPopularity, extractOtpAppKey, buildOtpAppStats } from '../services/otpApi.js';
import { formatVnd, escapeHtml, showToast } from './uiCommon.js';

let latestAdminProducts = [];
let adminPopularityLoaded = false;

function getSyncPricingConfig() {
  const mode = document.getElementById('admin-sync-pricing-mode')?.value === 'flat' ? 'flat' : 'tiered';
  return {
    pricingMode: mode,
    markupFixed: Math.max(0, Number(document.getElementById('admin-sync-markup-fixed')?.value) || 0),
    markupPercent: Math.max(0, Number(document.getElementById('admin-sync-markup-percent')?.value) || 0),
    roundTo: Math.max(1, Math.round(Number(document.getElementById('admin-sync-round')?.value) || 1000)),
  };
}

function syncPricingModeUi() {
  const mode = document.getElementById('admin-sync-pricing-mode')?.value === 'flat' ? 'flat' : 'tiered';
  const tierSummary = document.getElementById('admin-sync-tier-summary');
  const flatFields = document.getElementById('admin-sync-flat-fields');
  if (tierSummary) tierSummary.hidden = mode !== 'tiered';
  if (flatFields) flatFields.hidden = mode !== 'flat';
}

const getApiSellPrice = (p) => {
  const vals = Object.values(p?.variantPrices || {}).map((v) => Math.round(Number(v) || 0)).filter((v) => v >= 1000);
  return vals.length > 0 ? Math.min(...vals) : Math.round(Number(p?.price) || 0);
};

export function renderAdminApiProducts(products = []) {
  const container = document.getElementById('admin-api-products-list');
  if (!container) return;
  latestAdminProducts = products || [];

  const allApi = latestAdminProducts.filter((p) => p.fulfillmentType === 'external_api');
  if (allApi.length === 0) {
    container.innerHTML = '<div class="empty-state">Chưa có sản phẩm nào dùng nguồn <code>external_api</code>. Chọn nguồn ở trên và bấm <strong>Đồng bộ ngay</strong>.</div>';
    return;
  }

  const q = (document.getElementById('admin-provider-search')?.value || '').trim().toLowerCase();
  const popMap = getCachedOtpPopularity();
  const filtered = allApi.filter((p) => {
    const extId = String(p.externalServiceId || p.providerConfig?.serviceId || '').toLowerCase();
    return !q || String(p.name || '').toLowerCase().includes(q) || extId.includes(q);
  });
  if (filtered.length === 0) {
    container.innerHTML = '<div class="empty-state">Không tìm thấy dịch vụ nào khớp với từ khóa tìm kiếm.</div>';
    return;
  }
  const apiProducts = sortOtpProductsByPopularity(filtered, popMap, 'anchor', getApiSellPrice);
  const appStats = buildOtpAppStats(apiProducts, popMap, getApiSellPrice);

  const rowsHtml = apiProducts.map((p) => {
    const cost = Math.round(Number(p.providerConfig?.cost_price || 0));
    const sell = getApiSellPrice(p);
    const profit = sell - cost;
    const profitColor = profit >= 0 ? 'var(--color-secondary)' : 'var(--color-error)';
    const providerLabel = `${p.providerCode || p.providerConfig?.provider || 'hupsms'} • ${p.providerConfig?.category || 'api'}`;
    const isActive = p.isActive !== false;
    const isLocked = p.providerConfig?.custom_price === true;
    const rentCount = Math.max(0, Number(popMap?.[p.id] || 0));
    const stat = appStats.get(extractOtpAppKey(p.name));
    const hasRange = Boolean(stat && stat.count >= 2 && stat.maxPrice > stat.minPrice);
    const anchorTag = hasRange && sell === stat.maxPrice ? '<span class="otp-pos-badge is-anchor">👑 Tỷ lệ cao</span>' : '';
    const savingTag = hasRange && sell === stat.minPrice ? '<span class="otp-pos-badge is-saving">Tiết kiệm</span>' : '';
    const countTag = rentCount >= 5 ? `<span class="otp-pop-badge is-count">Đã thuê ${rentCount} lượt</span>` : '';
    return `
      <tr>
        <td data-label="Dịch vụ">
          <div class="otp-service-title-row"><strong>${escapeHtml(p.name)}</strong>${anchorTag}${savingTag}${countTag}</div>
          <div class="acc-order-sub">ID nguồn: ${escapeHtml(String(p.externalServiceId || p.providerConfig?.serviceId || '—'))}</div>
        </td>
        <td data-label="Web nguồn"><span class="card-cat">${escapeHtml(providerLabel)}</span></td>
        <td data-label="Giá gốc">${formatVnd(cost)}</td>
        <td data-label="Giá bán">
          <div style="display:flex;align-items:center;gap:0.35rem;flex-wrap:nowrap;">
            <input type="number" class="admin-stock-input" min="1000" step="500" value="${sell}" data-api-price-input="${escapeHtml(p.id)}" aria-label="Giá bán ${escapeHtml(p.name)}" />
            <button type="button" class="copy-btn" data-action="save-api-price" data-id="${escapeHtml(p.id)}">Lưu</button>
          </div>
          ${isLocked ? `
            <div class="api-price-lock-meta">
              <span class="api-lock-badge">🔒 Giá cố định</span>
              <button type="button" class="copy-btn api-unlock-btn" data-action="unlock-api-price" data-id="${escapeHtml(p.id)}">Mở khóa</button>
            </div>` : ''}
        </td>
        <td data-label="Lãi ròng"><strong style="color:${profitColor};">${profit >= 0 ? '+' : ''}${formatVnd(profit)}</strong></td>
        <td data-label="Trạng thái" class="text-right">
          <button type="button" class="btn ${isActive ? 'btn-secondary' : 'btn-ghost'}" data-action="toggle-api-active" data-id="${escapeHtml(p.id)}" data-active="${isActive}">
            ${isActive ? 'Đang bật' : 'Đã tắt'}
          </button>
        </td>
      </tr>`;
  }).join('');

  container.innerHTML = `
    <table class="acc-order-table" aria-label="Bảng sản phẩm nguồn API">
      <thead>
        <tr>
          <th>Tên dịch vụ</th>
          <th>Web nguồn</th>
          <th>Giá gốc</th>
          <th>Giá bán</th>
          <th>Lãi ròng/đơn</th>
          <th class="text-right">Trạng thái</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>`;
}

function setSyncResultBox(type, message) {
  const box = document.getElementById('sync-provider-result');
  if (!box) return;
  box.hidden = false;
  box.className = `sync-provider-result is-${type}`;
  box.textContent = message;
}

let isSyncingProvider = false;

export function bindAdminProviderEvents({ state, refreshCatalogUi }) {
  syncPricingModeUi();

  const runProviderSync = async () => {
    if (isSyncingProvider) return;
    isSyncingProvider = true;
    const rawSource = document.getElementById('admin-sync-source')?.value || 'hupsms|otp';
    const [providerCode = 'hupsms', categoryType = 'otp'] = rawSource.split('|');
    const pricing = getSyncPricingConfig();

    const btn = document.getElementById('admin-sync-submit-btn');
    const span = btn?.querySelector('span');
    const prev = span?.textContent || 'Đồng bộ ngay';
    if (btn) btn.disabled = true;
    if (span) span.textContent = 'Đang đồng bộ...';
    setSyncResultBox('loading', 'Đang kết nối HupSMS và tải danh sách dịch vụ...');

    try {
      const res = await adminSyncProviderServices({ providerCode, categoryType, ...pricing });
      state.products = await fetchProducts();
      refreshCatalogUi();
      const lockNote = res.locked > 0 ? `, ${res.locked} giữ giá cố định` : '';
      const msg = `Đồng bộ thành công: +${res.added} dịch vụ mới, ${res.updated} đã cập nhật, ${res.disabled} tạm tắt${lockNote}.`;
      setSyncResultBox('success', msg);
      showToast(msg, 'success');
    } catch (err) {
      const rawMsg = err?.message || 'Không thể đồng bộ dịch vụ từ nguồn API.';
      const errMsg = `Lỗi đồng bộ: ${rawMsg} (Kiểm tra HUPSMS_API_KEY trong Supabase Secrets hoặc trạng thái deploy Edge Function sync-provider-services).`;
      setSyncResultBox('error', errMsg);
      showToast(rawMsg, 'error');
    } finally {
      isSyncingProvider = false;
      if (span) span.textContent = prev;
      if (btn) btn.disabled = false;
    }
  };

  const adminView = document.getElementById('view-admin');
  if (!adminPopularityLoaded) {
    adminPopularityLoaded = true;
    fetchOtpServicePopularity().then(() => {
      if (latestAdminProducts.length > 0) renderAdminApiProducts(latestAdminProducts);
    });
  }
  adminView?.addEventListener('change', (e) => {
    if (e.target.id === 'admin-sync-pricing-mode') syncPricingModeUi();
  });
  adminView?.addEventListener('input', (e) => {
    if (e.target.id === 'admin-provider-search') {
      renderAdminApiProducts(latestAdminProducts.length > 0 ? latestAdminProducts : state.products);
    }
  });
  adminView?.addEventListener('submit', (e) => {
    if (e.target.id !== 'admin-sync-provider-form') return;
    e.preventDefault();
    runProviderSync();
  });
  adminView?.addEventListener('click', (e) => {
    if (e.target.closest('#admin-sync-submit-btn')) return runProviderSync();
  });

  document.getElementById('admin-api-products-list')?.addEventListener('click', async (e) => {
    const saveBtn = e.target.closest('[data-action="save-api-price"]');
    if (saveBtn) {
      const pid = saveBtn.dataset.id || '';
      const nextPrice = Math.round(Number(saveBtn.closest('tr')?.querySelector('input[data-api-price-input]')?.value) || 0);
      if (nextPrice < 1000) return showToast('Giá bán tối thiểu 1.000đ.', 'error');
      saveBtn.disabled = true;
      try {
        await adminSetApiProductPrice(pid, { customPrice: true, price: nextPrice });
        state.products = await fetchProducts();
        refreshCatalogUi();
        showToast('Đã lưu giá cố định (không bị ghi đè khi đồng bộ)!', 'success');
      } catch (err) {
        showToast(err.message || 'Không thể cập nhật giá bán.', 'error');
        saveBtn.disabled = false;
      }
      return;
    }

    const unlockBtn = e.target.closest('[data-action="unlock-api-price"]');
    if (unlockBtn) {
      const pid = unlockBtn.dataset.id || '';
      unlockBtn.disabled = true;
      try {
        await adminSetApiProductPrice(pid, { customPrice: false, ...getSyncPricingConfig() });
        state.products = await fetchProducts();
        refreshCatalogUi();
        showToast('Đã mở khóa và tính lại giá theo công thức chung!', 'success');
      } catch (err) {
        showToast(err.message || 'Không thể mở khóa giá bán.', 'error');
        unlockBtn.disabled = false;
      }
      return;
    }

    const toggleBtn = e.target.closest('[data-action="toggle-api-active"]');
    if (toggleBtn) {
      const pid = toggleBtn.dataset.id || '';
      const nextActive = toggleBtn.dataset.active !== 'true';
      toggleBtn.disabled = true;
      try {
        await adminUpdateStock(pid, nextActive);
        state.products = await fetchProducts();
        refreshCatalogUi();
        showToast(`Đã chuyển dịch vụ sang: ${nextActive ? 'Đang bật' : 'Đã tắt'}.`, 'success');
      } catch (err) {
        showToast(err.message || 'Không thể đổi trạng thái.', 'error');
        toggleBtn.disabled = false;
      }
    }
  });
}
