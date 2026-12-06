/**
 * js/ui/uiStoreFilters.js — Filter Toolbar dropdowns (Danh mục, Khoảng giá, Đặt lại, Sắp xếp)
 */
import { CATEGORIES } from '../config/config.js';
import { escapeHtml } from './uiCommon.js';

const PRICE_RANGE_LABELS = {
  all: 'Tất cả',
  under_50: 'Dưới 50.000₫',
  '50_100': '50.000₫ – 100.000₫',
  '100_200': '100.000₫ – 200.000₫',
  above_200: 'Trên 200.000₫',
};

export function closeFilterDropdowns() {
  document.querySelectorAll('.filter-dropdown').forEach((wrap) => {
    wrap.classList.remove('is-open');
    wrap.querySelector('.filter-dropdown-btn')?.setAttribute('aria-expanded', 'false');
    const menu = wrap.querySelector('.filter-dropdown-menu');
    if (menu) menu.hidden = true;
  });
}

function toggleFilterDropdown(triggerBtn) {
  const wrap = triggerBtn?.closest('.filter-dropdown');
  if (!wrap) return;
  const shouldOpen = !wrap.classList.contains('is-open');
  closeFilterDropdowns();
  if (!shouldOpen) return;
  wrap.classList.add('is-open');
  triggerBtn.setAttribute('aria-expanded', 'true');
  const menu = wrap.querySelector('.filter-dropdown-menu');
  if (menu) menu.hidden = false;
}

export function syncFilterToolbarUi({ activeCategory = 'Tất cả', priceRange = 'all', sortBy = 'default', searchQuery = '' } = {}) {
  const catVal = document.getElementById('category-dropdown-value');
  if (catVal) catVal.textContent = activeCategory || 'Tất cả';
  document.getElementById('category-dropdown')?.classList.toggle('is-active', Boolean(activeCategory && activeCategory !== 'Tất cả'));

  const priceVal = document.getElementById('price-dropdown-value');
  if (priceVal) priceVal.textContent = PRICE_RANGE_LABELS[priceRange] || PRICE_RANGE_LABELS.all;
  document.getElementById('price-dropdown')?.classList.toggle('is-active', Boolean(priceRange && priceRange !== 'all'));

  document.querySelectorAll('#price-filters [data-price-range]').forEach((item) => {
    const selected = item.dataset.priceRange === priceRange;
    item.classList.toggle('is-selected', selected);
    item.setAttribute('aria-selected', String(selected));
  });

  const resetBtn = document.getElementById('filter-reset-btn');
  if (resetBtn) {
    resetBtn.hidden = !(activeCategory !== 'Tất cả' || priceRange !== 'all' || sortBy !== 'default' || Boolean(String(searchQuery).trim()));
  }
}

export function renderCategories(activeCategory, allProducts = []) {
  const container = document.getElementById('category-filters');
  if (!container) return;
  container.innerHTML = CATEGORIES.map((cat) => {
    const count = cat === 'Tất cả' ? allProducts.length : allProducts.filter((p) => p.category === cat).length;
    const selected = cat === activeCategory;
    return `
      <button type="button" class="filter-dropdown-item ${selected ? 'is-selected' : ''}" data-category="${escapeHtml(cat)}" role="option" aria-selected="${selected}">
        <span class="filter-item-check" aria-hidden="true">✓</span>
        <span class="filter-item-text">${escapeHtml(cat)}</span>
        <span class="filter-item-count">${count}</span>
      </button>`;
  }).join('');
}

export function bindStoreFilterEvents({ state, refreshCatalogUi, renderGrid, resetAllFilters }) {
  document.addEventListener('click', (e) => {
    const dropdownBtn = e.target.closest('.filter-dropdown-btn');
    if (dropdownBtn) return toggleFilterDropdown(dropdownBtn);
    if (!e.target.closest('.filter-dropdown')) closeFilterDropdowns();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeFilterDropdowns();
  });

  document.getElementById('category-filters')?.addEventListener('click', (e) => {
    const item = e.target.closest('[data-category]');
    if (!item) return;
    state.activeCategory = item.dataset.category;
    closeFilterDropdowns();
    refreshCatalogUi();
  });

  document.getElementById('price-filters')?.addEventListener('click', (e) => {
    const item = e.target.closest('[data-price-range]');
    if (!item) return;
    state.priceRange = item.dataset.priceRange;
    closeFilterDropdowns();
    refreshCatalogUi();
  });

  document.getElementById('filter-reset-btn')?.addEventListener('click', resetAllFilters);

  document.getElementById('catalog-sort')?.addEventListener('change', (e) => {
    state.sortBy = e.target.value;
    syncFilterToolbarUi(state);
    renderGrid();
  });
}
