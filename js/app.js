import { fetchProducts, lookupOrders, getUserProfile } from './services/supabaseApi.js';
import { captureTrafficSource } from './services/trafficSource.js';
import { startAppVersionWatcher } from './services/versionWatcher.js';
import { adminListOrders, adminListPromos, getAdminSession, isUserLoggedIn, isAdminLoggedIn } from './services/adminApi.js';
import { fetchWalletBalance } from './services/walletApi.js';
import { isOtpProduct } from './services/otpApi.js';
import { showToast } from './ui/uiCommon.js';
import { renderProductDetail, renderProductGrid, getCheapestVariant } from './ui/uiStore.js';
import { renderCategories, closeFilterDropdowns, syncFilterToolbarUi, bindStoreFilterEvents } from './ui/uiStoreFilters.js';
import { openCheckoutModal, closeCheckoutModal, bindCheckoutEvents, handlePaymentReturnUrl } from './ui/uiCheckout.js';
import { syncAuthNavUi, renderAccountView, closeProfileDropdown, toggleProfileDropdown } from './ui/uiAccount.js';
import { syncWalletUi, bindWalletEvents, renderTopupView, stopTopupWatchers } from './ui/uiWallet.js';
import { renderOtpView, bindOtpEvents, stopOtpPageWatchers } from './ui/uiOtp.js';
import { renderAdminView, bindAdminEvents, switchAdminTab } from './ui/uiAdmin.js';
import { bindAccountAndAdminEvents, handlePasswordRecoveryHash } from './ui/handlersAccount.js';

const state = {
  products: [], userProfile: null, orders: [], activeCategory: 'Tất cả', priceRange: 'all', sortBy: 'default',
  searchQuery: '', activeView: 'home', selectedProductId: null, selectedVariantIndex: 0,
  selectedAccountTypeId: 'private', checkoutProduct: null, checkoutVariant: null,
  selectedOtpProductId: null, selectedOtpNetwork: '', otpInStockOnly: false, walletBalance: 0, activeVoucher: null, pendingOrder: null,
};

const getStoreProducts = () =>
  state.products.filter((p) => p.isActive === true && p.uiTemplate === 'instant_card' && !isOtpProduct(p));

function matchPriceRange(price, range) {
  if (range === 'under_50') return price < 50000;
  if (range === '50_100') return price >= 50000 && price <= 100000;
  if (range === '100_200') return price > 100000 && price <= 200000;
  return range === 'above_200' ? price > 200000 : true;
}

function getFilteredProducts() {
  const query = state.searchQuery.trim().toLowerCase();
  const displayPrice = (item) => getCheapestVariant(item).price || item.price;
  const filtered = getStoreProducts().filter((item) => {
    const matchCat = state.activeCategory === 'Tất cả' || item.category === state.activeCategory;
    const matchQ = !query || item.name.toLowerCase().includes(query) || item.category.toLowerCase().includes(query);
    return matchCat && matchQ && matchPriceRange(displayPrice(item), state.priceRange);
  });
  if (state.sortBy === 'price_asc') return [...filtered].sort((a, b) => displayPrice(a) - displayPrice(b));
  if (state.sortBy === 'price_desc') return [...filtered].sort((a, b) => displayPrice(b) - displayPrice(a));
  return filtered;
}

function refreshCatalogUi() {
  renderCategories(state.activeCategory, getStoreProducts());
  syncFilterToolbarUi(state);
  renderProductGrid(getFilteredProducts());
  if (state.activeView === 'otp') renderOtpView(state);
  if (isAdminLoggedIn()) renderAdminView(state.products);
  if (state.selectedProductId) {
    const detailProd = state.products.find((p) => p.id === state.selectedProductId);
    if (detailProd) renderProductDetail(detailProd, state.selectedVariantIndex, state.selectedAccountTypeId);
  }
}

function resetAllFilters() {
  state.activeCategory = 'Tất cả';
  state.priceRange = 'all';
  state.sortBy = 'default';
  state.searchQuery = '';
  ['global-search', 'mobile-search'].forEach((id) => { const el = document.getElementById(id); if (el) el.value = ''; });
  const sortSelect = document.getElementById('catalog-sort');
  if (sortSelect) sortSelect.value = 'default';
  closeFilterDropdowns();
  refreshCatalogUi();
}

async function refreshAccountData(defaultTab = 'orders') {
  const session = getAdminSession();
  const filterEmail = session && !session.isDemo ? session.email : '';
  const [profile, orders, balance] = await Promise.all([
    getUserProfile(),
    lookupOrders(filterEmail),
    fetchWalletBalance(),
  ]);
  state.userProfile = profile;
  state.orders = orders;
  state.walletBalance = balance;
  syncWalletUi(state);
  renderAccountView(state.userProfile, state.orders, defaultTab);
}

function switchView(requestedView) {
  syncAuthNavUi();
  syncWalletUi(state);
  let viewName = requestedView || 'home';
  let accountTab = 'orders';
  if (viewName === 'my-orders') {
    viewName = 'account';
    accountTab = 'orders';
  }

  if ((viewName === 'account' || viewName === 'topup') && !isUserLoggedIn()) {
    if (viewName === 'topup') showToast('Vui lòng đăng nhập để nạp tiền vào ví.', 'info');
    viewName = 'admin-login';
  } else if (viewName === 'admin') {
    if (!isUserLoggedIn()) {
      showToast('Vui lòng đăng nhập tài khoản Admin.', 'info');
      viewName = 'admin-login';
    } else if (!isAdminLoggedIn()) {
      showToast('Tài khoản của bạn không có quyền truy cập Admin Kho.', 'error');
      viewName = 'account';
    }
  }

  state.activeView = viewName;
  if (viewName !== 'topup') stopTopupWatchers();
  document.body.classList.toggle('is-detail-view', viewName === 'product-detail');
  document.querySelectorAll('.tab-view').forEach((sec) => {
    sec.hidden = sec.id !== `view-${viewName}`;
  });
  const activeTabs = viewName === 'product-detail' ? ['home'] : viewName === 'admin-login' ? ['account'] : viewName === 'account' ? ['account', 'my-orders'] : [viewName];
  document.querySelectorAll('[data-tab], [data-view]').forEach((btn) => {
    btn.classList.toggle('is-active', activeTabs.includes(btn.dataset.tab || btn.dataset.view));
  });

  if (viewName === 'home') renderProductGrid(getFilteredProducts());
  if (viewName === 'otp') renderOtpView(state);
  else stopOtpPageWatchers();
  if (viewName === 'topup') renderTopupView(state);
  if (viewName === 'account') refreshAccountData(accountTab);
  if (viewName === 'admin' && isAdminLoggedIn()) {
    renderAdminView(state.products);
    Promise.all([adminListOrders(), adminListPromos()])
      .then(([orders, promos]) => renderAdminView(state.products, orders, promos))
      .catch((err) => showToast(err.message || 'Không thể tải dữ liệu Admin.', 'error'));
  }
}

function openProductDetail(productId) {
  const target = state.products.find((p) => p.id === productId);
  if (!target) return;
  const cheapest = getCheapestVariant(target);
  state.selectedProductId = target.id;
  state.selectedVariantIndex = cheapest.variantIndex;
  state.selectedAccountTypeId = cheapest.accountTypeId;
  renderProductDetail(target, cheapest.variantIndex, cheapest.accountTypeId);
  switchView('product-detail');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function startCheckout(productId, variantOverride = null) {
  if (!isUserLoggedIn()) {
    showToast('Vui lòng đăng nhập hoặc tạo tài khoản để mua hàng và lưu trữ key vĩnh viễn.', 'info');
    return switchView('admin-login');
  }
  const product = state.products.find((p) => p.id === productId);
  if (!product) return showToast('Không tìm thấy gói sản phẩm.', 'error');
  const chosen = variantOverride || getCheapestVariant(product);
  const availStock = chosen.stock !== undefined ? Number(chosen.stock) : product.stock || 0;
  if (availStock === 0) return showToast('Biến thể hoặc gói này hiện đã hết hàng.', 'error');
  openCheckoutModal(state, product, chosen);
}

function bindEvents() {
  document.addEventListener('click', (e) => {
    if (e.target.closest('#header-avatar-btn')) {
      if (!isUserLoggedIn()) { closeProfileDropdown(); return switchView('admin-login'); }
      return toggleProfileDropdown();
    }
    if (!e.target.closest('#header-user-menu')) closeProfileDropdown();
    const adminTabBtn = e.target.closest('#header-admin-menu [data-admin-tab]');
    if (adminTabBtn) {
      closeProfileDropdown();
      switchAdminTab(adminTabBtn.dataset.adminTab);
      return switchView('admin');
    }
    const tabTrigger = e.target.closest('[data-tab], [data-view]');
    if (!tabTrigger) return;
    if (tabTrigger.tagName === 'A') e.preventDefault();
    closeProfileDropdown();
    switchView(tabTrigger.dataset.tab || tabTrigger.dataset.view);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    closeProfileDropdown();
    document.querySelector('.site-header')?.classList.remove('is-search-open');
    if (document.getElementById('checkout-qr-step')?.hidden !== false) closeCheckoutModal();
  });

  document.getElementById('back-to-home-btn')?.addEventListener('click', () => { switchView('home'); window.scrollTo({ top: 0, behavior: 'smooth' }); });

  const toggleMobileSidebar = () => {
    if (state.activeView !== 'home') switchView('home');
    const sidebar = document.getElementById('home-sidebar');
    if (!sidebar) return;
    const isOpen = sidebar.classList.toggle('is-open');
    ['header-filter-toggle', 'mobile-filter-toggle'].forEach((id) => {
      const btn = document.getElementById(id);
      if (btn) { btn.classList.toggle('is-active', isOpen); btn.setAttribute('aria-expanded', String(isOpen)); }
    });
    if (isOpen) sidebar.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  ['header-filter-toggle', 'mobile-filter-toggle'].forEach((id) => document.getElementById(id)?.addEventListener('click', toggleMobileSidebar));
  document.getElementById('header-search-toggle')?.addEventListener('click', (e) => {
    const open = Boolean(document.querySelector('.site-header')?.classList.toggle('is-search-open'));
    e.currentTarget.setAttribute('aria-expanded', String(open));
    if (open) document.getElementById('global-search')?.focus();
  });

  const globalSearch = document.getElementById('global-search');
  const mobileSearch = document.getElementById('mobile-search');
  [globalSearch, mobileSearch].forEach((input) => {
    input?.addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      if (globalSearch && input !== globalSearch) globalSearch.value = state.searchQuery;
      if (mobileSearch && input !== mobileSearch) mobileSearch.value = state.searchQuery;
      if (state.activeView !== 'home') switchView('home');
      syncFilterToolbarUi(state);
      renderProductGrid(getFilteredProducts());
    });
  });

  bindStoreFilterEvents({ state, refreshCatalogUi, renderGrid: () => renderProductGrid(getFilteredProducts()), resetAllFilters });

  document.getElementById('product-grid')?.addEventListener('click', (e) => {
    if (e.target.closest('[data-action="reset-filters"]')) return resetAllFilters();
    const buyBtn = e.target.closest('.btn-buy-now');
    if (buyBtn) {
      e.stopPropagation();
      const { id, variantLabel, accountType, variantPrice, variantStock } = buyBtn.dataset;
      return startCheckout(id, variantLabel ? { label: variantLabel, accountType, price: Number(variantPrice) || 0, stock: Number(variantStock) || 0 } : null);
    }
    const card = e.target.closest('.product-card');
    if (card?.dataset.productId) openProductDetail(card.dataset.productId);
  });

  const reRenderDetail = () => {
    const prod = state.products.find((p) => p.id === state.selectedProductId);
    if (prod) renderProductDetail(prod, state.selectedVariantIndex, state.selectedAccountTypeId);
  };
  document.getElementById('detail-duration-options')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-variant-index]');
    if (!btn || btn.disabled || btn.classList.contains('is-disabled') || !state.selectedProductId) return;
    state.selectedVariantIndex = Number(btn.dataset.variantIndex) || 0;
    reRenderDetail();
  });
  document.getElementById('detail-account-types')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-type-id]');
    if (!btn || btn.disabled || btn.classList.contains('is-disabled') || !state.selectedProductId) return;
    state.selectedAccountTypeId = btn.dataset.typeId;
    reRenderDetail();
  });
  document.getElementById('hero-buy-btn')?.addEventListener('click', (e) => {
    const { productId, variantPrice, variantLabel, accountType, variantStock } = e.currentTarget.dataset;
    if (productId) {
      startCheckout(productId, { price: Number(variantPrice) || 0, label: variantLabel || '', accountType: accountType || '', stock: variantStock !== undefined ? Number(variantStock) : undefined });
    }
  });

  bindCheckoutEvents({ state, refreshCatalogUi, refreshAccountData });
  bindAccountAndAdminEvents({ state, refreshAccountData, startCheckout, openProductDetail, switchView });
  bindAdminEvents({ state, refreshCatalogUi, refreshAccountData });
}

function initWalletUI() {
  try { syncWalletUi(state); bindWalletEvents({ state, refreshAccountData, switchView }); } catch (err) { console.warn('[initWalletUI]', err); }
}

function initOtpUI() {
  try { bindOtpEvents({ state, switchView }); if (state.activeView === 'otp') renderOtpView(state); } catch (err) { console.warn('[initOtpUI]', err); }
}

async function loadProducts() {
  try {
    state.products = await fetchProducts();
    refreshCatalogUi();
  } catch (err) {
    const countEl = document.getElementById('catalog-count');
    const grid = document.getElementById('product-grid');
    if (countEl) countEl.textContent = 'Lỗi tải dữ liệu';
    if (grid) grid.innerHTML = '<div class="empty-state"><p>Không thể tải danh sách sản phẩm. Vui lòng tải lại trang.</p></div>';
    showToast(err?.message || 'Không thể tải dữ liệu cửa hàng.', 'error');
  }
}

async function initApp() {
  captureTrafficSource(); syncAuthNavUi(); bindEvents(); initWalletUI(); initOtpUI(); startAppVersionWatcher();
  await loadProducts();
  try {
    if (isUserLoggedIn()) await refreshAccountData();
    const hash = window.location.hash.replace(/^#/, '');
    if (hash === 'admin' || hash === 'admin-login' || hash === 'account' || hash === 'otp' || hash === 'topup') switchView(hash);
    await handlePaymentReturnUrl({ switchView, refreshAccountData });
    handlePasswordRecoveryHash();
  } catch (err) {
    console.warn('[initApp auth/route]', err);
  }
}

document.addEventListener('DOMContentLoaded', initApp);
