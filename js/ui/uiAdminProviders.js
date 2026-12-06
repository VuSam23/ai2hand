/**
 * js/ui/uiAdminProviders.js — Tab Nguồn API & Đồng bộ trong Admin Kho
 */
import { fetchProducts } from '../services/supabaseApi.js';
import { adminUpdatePrice, adminUpdateVariantPrice, adminUpdateStock } from '../services/adminApi.js';
import { adminSyncProviderServices } from '../services/adminManualApi.js';
import { formatVnd, escapeHtml, showToast } from './uiCommon.js';

export function renderAdminApiProducts(products = []) {
  const container = document.getElementById('admin-api-products-list');
  if (!container) return;

  const apiProducts = (products || []).filter((p) => p.fulfillmentType === 'external_api');
  if (apiProducts.length === 0) {
    container.innerHTML = '<div class="empty-state">Chưa có sản phẩm nào dùng nguồn <code>external_api</code>. Chọn nguồn ở trên và bấm <strong>Đồng bộ ngay</strong>.</div>';
    return;
  }

  const rowsHtml = apiProducts.map((p) => {
    const cost = Math.round(Number(p.providerConfig?.cost_price || 0));
    const sellPrices = Object.values(p.variantPrices || {}).map((v) => Math.round(Number(v) || 0)).filter((v) => v >= 1000);
    const sell = sellPrices.length > 0 ? Math.min(...sellPrices) : Math.round(Number(p.price) || 0);
    const profit = sell - cost;
    const profitColor = profit >= 0 ? 'var(--color-secondary)' : 'var(--color-error)';
    const providerLabel = `${p.providerCode || p.providerConfig?.provider || 'hupsms'} • ${p.providerConfig?.category || 'api'}`;
    const isActive = p.isActive !== false;
    return `
      <tr>
        <td data-label="Dịch vụ">
          <strong>${escapeHtml(p.name)}</strong>
          <div class="acc-order-sub">ID nguồn: ${escapeHtml(String(p.externalServiceId || p.providerConfig?.serviceId || '—'))}</div>
        </td>
        <td data-label="Web nguồn">
          <span class="card-cat">${escapeHtml(providerLabel)}</span>
        </td>
        <td data-label="Giá gốc">${formatVnd(cost)}</td>
        <td data-label="Giá bán">
          <div style="display:flex;align-items:center;gap:0.35rem;flex-wrap:nowrap;">
            <input type="number" class="admin-stock-input" min="1000" step="500" value="${sell}" data-api-price-input="${escapeHtml(p.id)}" aria-label="Giá bán ${escapeHtml(p.name)}" />
            <button type="button" class="copy-btn" data-action="save-api-price" data-id="${escapeHtml(p.id)}">Lưu</button>
          </div>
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

export function bindAdminProviderEvents({ state, refreshCatalogUi }) {
  document.getElementById('admin-sync-provider-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const rawSource = document.getElementById('admin-sync-source')?.value || 'hupsms|otp';
    const [providerCode = 'hupsms', categoryType = 'otp'] = rawSource.split('|');
    const markupFixed = Math.max(0, Number(document.getElementById('admin-sync-markup-fixed')?.value) || 0);
    const markupPercent = Math.max(0, Number(document.getElementById('admin-sync-markup-percent')?.value) || 0);
    const roundTo = Math.max(1, Math.round(Number(document.getElementById('admin-sync-round')?.value) || 1000));

    const btn = document.getElementById('admin-sync-submit-btn');
    const span = btn?.querySelector('span');
    const prev = span?.textContent || 'Đồng bộ ngay';
    if (btn) btn.disabled = true;
    if (span) span.textContent = 'Đang đồng bộ...';

    try {
      const res = await adminSyncProviderServices({ providerCode, categoryType, markupFixed, markupPercent, roundTo });
      state.products = await fetchProducts();
      refreshCatalogUi();
      showToast(`Đồng bộ xong: +${res.added} mới • ${res.updated} cập nhật • ${res.disabled} tạm tắt.`, 'success');
    } catch (err) {
      showToast(err.message || 'Không thể đồng bộ dịch vụ từ nguồn API.', 'error');
    } finally {
      if (span) span.textContent = prev;
      if (btn) btn.disabled = false;
    }
  });

  document.getElementById('admin-api-products-list')?.addEventListener('click', async (e) => {
    const saveBtn = e.target.closest('[data-action="save-api-price"]');
    if (saveBtn) {
      const pid = saveBtn.dataset.id || '';
      const input = saveBtn.closest('tr')?.querySelector('input[data-api-price-input]');
      const nextPrice = Math.round(Number(input?.value) || 0);
      if (nextPrice < 1000) return showToast('Giá bán tối thiểu 1.000đ.', 'error');
      const prod = state.products.find((p) => p.id === pid);
      saveBtn.disabled = true;
      try {
        const vKeys = Object.keys(prod?.variantPrices || {});
        if (vKeys.length > 0) {
          await Promise.all(vKeys.map((k) => adminUpdateVariantPrice(pid, k, nextPrice)));
        } else {
          await adminUpdatePrice(pid, nextPrice);
        }
        state.products = await fetchProducts();
        refreshCatalogUi();
        showToast('Đã cập nhật giá bán thành công!', 'success');
      } catch (err) {
        showToast(err.message || 'Không thể cập nhật giá bán.', 'error');
        saveBtn.disabled = false;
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
