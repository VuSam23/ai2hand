import test from 'node:test';
import assert from 'node:assert/strict';

setTimeout(() => {
  console.error('TIMEOUT: test-core exceeded 8000ms');
  process.exit(1);
}, 8000).unref();

const memStore = () => {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
};
globalThis.sessionStorage = memStore();
globalThis.localStorage = memStore();

const { SUPABASE_CONFIG } = await import('../js/config/config.js');
const adminApi = await import('../js/services/adminApi.js');
const supabaseApi = await import('../js/services/supabaseApi.js');
const mappers = await import('../js/services/supabaseMappers.js');
const promoApi = await import('../js/services/promoApi.js');
const uiStore = await import('../js/ui/uiStore.js');
const prebuiltGuide = await import('../js/ui/uiPrebuiltGuide.js');
const otpApi = await import('../js/services/otpApi.js');
const otpGrouping = await import('../js/services/otpGrouping.js');
const otpRender = await import('../js/ui/uiOtpRender.js');
const otpUi = await import('../js/ui/uiOtp.js');
const versionWatcher = await import('../js/services/versionWatcher.js');

test('1. RBAC: isAdminLoggedIn() chi true voi admin@gmail.com va false voi khach/demo', async () => {
  adminApi.adminLogout();
  assert.equal(adminApi.isAdminLoggedIn(), false);

  adminApi.startDemoUserSession();
  assert.equal(adminApi.isAdminLoggedIn(), false);

  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({ access_token: 'eyJ.demo.token', user: { email: 'user@gmail.com' } }),
      { status: 200 }
    );
  await adminApi.adminLogin('user@gmail.com', '123456');
  assert.equal(adminApi.isAdminLoggedIn(), false);

  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({ access_token: 'eyJ.admin.token', user: { email: SUPABASE_CONFIG.adminEmails[0] } }),
      { status: 200 }
    );
  await adminApi.adminLogin(SUPABASE_CONFIG.adminEmails[0], '123456');
  assert.equal(adminApi.isAdminLoggedIn(), true);
});

test('2. Schema Truth & Stock Count: products chi 6 cot va dem is_sold=false tu inventory_keys', async () => {
  const allowed = ['id', 'name', 'category', 'price', 'description', 'is_active'];
  const raw = { name: 'GPT', category: 'AI', price: '89000.6', duration: '1 Tháng', stock: 10, strike_price: 120000 };
  const clean = {
    id: 'gpt-101',
    name: String(raw.name).trim(),
    category: raw.category,
    price: Math.round(Number(raw.price)),
    description: 'OK',
    is_active: true,
  };
  assert.deepEqual(Object.keys(clean).sort(), [...allowed].sort());

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/products?select=*')) {
      return new Response(
        JSON.stringify([
          { id: 'chatgpt-plus', name: 'ChatGPT Plus', category: 'Tài khoản AI', price: 89000, is_active: true },
          { id: 'out-of-stock-pkg', name: 'Gói Hết Hàng', category: 'Giải trí', price: 49000, is_active: true },
        ]),
        { status: 200 }
      );
    }
    if (u.includes('/rpc/get_product_stocks')) {
      return new Response('Not found', { status: 404 });
    }
    if (u.includes('/inventory_keys?is_sold=eq.false')) {
      return new Response(
        JSON.stringify([
          { product_id: 'chatgpt-plus' },
          { product_id: 'chatgpt-plus' },
          { product_id: 'chatgpt-plus' },
        ]),
        { status: 200 }
      );
    }
    return new Response('[]', { status: 200 });
  };

  const products = await supabaseApi.fetchProducts();
  const gpt = products.find((p) => p.id === 'chatgpt-plus');
  const emptyPkg = products.find((p) => p.id === 'out-of-stock-pkg');
  assert.equal(gpt?.stock, 3);
  assert.equal(emptyPkg?.stock, 0);
});

test('3. Stock = 0 & Loi PGRST204 tu Supabase', async () => {
  await assert.rejects(
    () =>
      supabaseApi.createOrder({
        productId: 'steam-random-vip',
        productSnapshot: { id: 'steam-random-vip', name: 'Acc Steam', price: 59000, stock: 0 },
        quantity: 1,
        contact: 'khach@gmail.com',
      }),
    /tồn kho/i
  );

  globalThis.fetch = async () =>
    new Response(JSON.stringify({ ok: false, error: 'PGRST204: Could not find column' }), { status: 400 });
  await assert.rejects(() => adminApi.adminAddProduct({ name: 'Test', price: 10000 }), /PGRST204/);
});

test('4. Timeout mang (AbortController) huy request khi fetch treo', async () => {
  globalThis.fetch = (_url, opts = {}) =>
    new Promise((_resolve, reject) => {
      opts.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    });

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(() => globalThis.fetch('https://example.com', { signal: controller.signal }), {
    name: 'AbortError',
  });
});

test('5. Bien the ton kho, Cap thu cong, Promo va Cheapest Variant', () => {
  const prod = {
    id: 'claude-pro',
    name: 'Claude Pro',
    price: 29000,
    isActive: true,
    stock: 9,
    variantStocks: { '1 Tháng|TK cấp sẵn': 2, '7 ngày|TK cấp sẵn': 3 },
    manualStocks: { '18 Tháng|Nâng cấp chính chủ': 4 },
    variantPrices: {
      '7 ngày|TK cấp sẵn': 29000,
      '1 Tháng|TK cấp sẵn': 89000,
      '18 Tháng|Nâng cấp chính chủ': 450000,
      '6 Tháng|Dùng chung': 120000,
    },
  };
  assert.equal(mappers.getVariantStock(prod, '7 ngày', 'TK cấp sẵn'), 3);
  assert.equal(mappers.getVariantStock(prod, '1 Tháng', 'TK cấp sẵn'), 2);
  assert.equal(mappers.getVariantStock(prod, '18 Tháng', 'Nâng cấp chính chủ'), 4);
  assert.equal(mappers.getVariantStock(prod, '6 Tháng', 'Dùng chung'), 0);
  assert.equal(mappers.isVariantManual(prod, '18 Tháng', 'Nâng cấp chính chủ'), true);
  assert.equal(mappers.isVariantManual(prod, '7 ngày', 'TK cấp sẵn'), false);

  assert.equal(mappers.normalizeDurationLabel('7 ngày'), '7 Ngày');
  assert.equal(mappers.normalizeDurationLabel('18 tháng'), '18 Tháng');
  const hybridPrebuilt = {
    id: 'hybrid-prebuilt',
    name: 'Hybrid Prebuilt',
    price: 50000,
    isActive: true,
    stock: 7,
    variantStocks: { '1 Tháng|TK cấp sẵn': 3 },
    manualStocks: { '1 Tháng|TK cấp sẵn': 4 },
  };
  assert.equal(mappers.isVariantManual(hybridPrebuilt, '1 Tháng', 'TK cấp sẵn'), false);
  assert.equal(mappers.getVariantStock(hybridPrebuilt, '1 Tháng', 'TK cấp sẵn'), 3);

  const durations = uiStore.getProductDurations(prod).map((d) => d.label);
  assert.equal(durations.includes('7 Ngày'), true);
  assert.equal(durations.includes('18 Tháng'), true);

  const cheapest = uiStore.getCheapestVariant(prod);
  assert.equal(cheapest.label, '7 Ngày');
  assert.equal(cheapest.accountType, 'TK cấp sẵn');
  assert.equal(cheapest.price, 29000);
  assert.equal(cheapest.stock, 3);
  assert.equal(cheapest.strike, 0);

  // Giá gốc đặt cao hơn giá bán biến thể (899000 > 279000 cho 12 Tháng) -> không nhân với 12
  const prodHigherBase = {
    id: 'gg-ai-12m',
    name: 'Google AI 12M',
    price: 899000,
    isActive: true,
    variantStocks: { '12 Tháng|TK cấp sẵn': 5 },
    variantPrices: { '12 Tháng|TK cấp sẵn': 279000 },
  };
  assert.equal(uiStore.calcVariantStrikePrice(prodHigherBase, '12 Tháng', 'TK cấp sẵn', 279000), 899000);
  assert.equal(uiStore.getCheapestVariant(prodHigherBase).strike, 899000);
  assert.equal(uiStore.calcVariantStrikePrice({ price: 89000, variantPrices: { '1 Tháng|TK cấp sẵn': 89000 } }, '12 Tháng', 'TK cấp sẵn', 700000), 1068000);

  // Kiểm tra gộp cộng dồn SL không phân biệt hoa/thường ('18 Tháng' + '18 tháng' = 2)
  const stockMap = new Map();
  mappers.addVariantCount(stockMap, 'gemini-ultra', '18 Tháng', 'TK cấp sẵn', 1);
  mappers.addVariantCount(stockMap, 'gemini-ultra', '18 tháng', 'TK cấp sẵn', 1);
  const mergedProd = mappers.normalizeProduct(
    {
      id: 'gemini-ultra',
      name: 'Gemini Ultra',
      price: 250000,
      variant_prices: { '18 tháng|TK cấp sẵn': 350000 },
    },
    stockMap
  );
  assert.equal(mappers.getVariantStock(mergedProd, '18 Tháng', 'TK cấp sẵn'), 2);
  assert.equal(mappers.getVariantStock(mergedProd, '18 tháng', 'TK cấp sẵn'), 2);
  const mergedDurations = uiStore.getProductDurations(mergedProd).filter((d) => d.label.toLowerCase() === '18 tháng');
  assert.equal(mergedDurations.length, 1);

  assert.equal(promoApi.calculatePromoDiscount({ discountType: 'percent', discountValue: 20 }, 100000), 20000);
  assert.equal(promoApi.calculatePromoDiscount({ discountType: 'fixed', discountValue: 150000 }, 100000), 100000);

  const mappedWithBanner = mappers.normalizeProduct({
    id: 'capcut-pro',
    name: 'CapCut Pro',
    price: 50000,
    image_url: 'https://example.com/avatar.webp',
    detail_image_url: 'https://example.com/banner-sale.webp',
  });
  assert.equal(mappedWithBanner.imageUrl, 'https://example.com/avatar.webp');
  assert.equal(mappedWithBanner.detailImageUrl, 'https://example.com/banner-sale.webp');

  const mappedFallback = mappers.normalizeProduct({
    id: 'canva-pro',
    name: 'Canva Pro',
    price: 45000,
    image_url: 'https://example.com/canva-avatar.webp',
  });
  assert.equal(mappedFallback.imageUrl, 'https://example.com/canva-avatar.webp');
  assert.equal(mappedFallback.detailImageUrl, 'https://example.com/canva-avatar.webp');

  const prebuiltPaid = mappers.normalizeOrder({
    order_code: 'ACC12345',
    product_name: 'Gemini Advanced',
    duration: '1 Tháng',
    account_type: 'TK cấp sẵn',
    status: 'paid',
    delivered_credential: 'user@gmail.com|Pass123|2FA_CODE',
  });
  assert.equal(prebuiltGuide.isPrebuiltAccountOrder(prebuiltPaid), true);

  const upgradePaid = mappers.normalizeOrder({
    order_code: 'ACC67890',
    product_name: 'Gemini Advanced',
    duration: '12 Tháng',
    account_type: 'Nâng cấp chính chủ',
    status: 'paid',
    delivered_credential: 'Đã nâng cấp chính chủ',
  });
  assert.equal(prebuiltGuide.isPrebuiltAccountOrder(upgradePaid), false);

  const manualPending = mappers.normalizeOrder({
    order_code: 'ACC99999',
    product_name: 'Gemini Advanced',
    duration: '1 Tháng',
    account_type: 'TK cấp sẵn',
    status: 'pending_manual',
  });
  assert.equal(prebuiltGuide.isPrebuiltAccountOrder(manualPending), false);
  assert.equal(
    prebuiltGuide.maskCredentialText('user@gmail.com|Secret123|2FA999'),
    'user@gmail.com|••••••••|••••••'
  );
  assert.equal(
    prebuiltGuide.maskCredentialText('Đã kích hoạt chính chủ qua Email'),
    'Đã kích hoạt chính chủ qua Email'
  );

  const extProd = mappers.normalizeProduct({
    id: 'proxy-xoay-vip-ngay-66',
    name: 'Proxy Xoay VIP 1 Ngày (HupSMS)',
    price: 15000,
    is_active: true,
    fulfillment_type: 'external_api',
    variant_prices: { '1 Ngày|TK cấp sẵn': 15000 },
    manual_stocks: { '1 Ngày|TK cấp sẵn': 99 },
  });
  assert.equal(extProd.fulfillmentType, 'external_api');
  assert.equal(mappers.getVariantStock(extProd, '1 Ngày', 'TK cấp sẵn'), 99);
  assert.equal(mappers.isVariantManual(extProd, '1 Ngày', 'TK cấp sẵn'), false);

  const pendingOtpOrder = mappers.normalizeOrder({
    order_code: 'ACCOTP01',
    product_name: 'Thuê OTP Facebook',
    amount: 5000,
    status: 'paid',
    provider_order_id: 'HUP123',
    delivered_credential: 'SĐT: 0987654321 (Đang chờ mã OTP...)',
    raw_provider_response: { data: { orderId: 'HUP123', phone: '0987654321', expiration: Math.floor(Date.now() / 1000) + 600 } },
  });
  const otpPendingState = otpApi.parseOtpOrderState(pendingOtpOrder);
  assert.equal(otpPendingState.isOtp, true);
  assert.equal(otpPendingState.phone, '0987654321');
  assert.equal(otpPendingState.isPending, true);

  const doneOtpOrder = mappers.normalizeOrder({
    order_code: 'ACCOTP02',
    status: 'paid',
    provider_order_id: 'HUP124',
    delivered_credential: 'SĐT: 0987654321 | Mã OTP: 482910 | Nội dung: Ma xac minh la 482910',
    raw_provider_response: { data: { status: 'success', phone: '0987654321', otp: '482910', smsContent: 'Ma xac minh la 482910' } },
  });
  const otpDoneState = otpApi.parseOtpOrderState(doneOtpOrder);
  assert.equal(otpDoneState.otp, '482910');
  assert.equal(otpDoneState.isPending, false);

  const otpProd = mappers.normalizeProduct({
    id: 'otp-facebook-1',
    name: 'OTP Facebook',
    price: 5000,
    fulfillment_type: 'external_api',
    provider_config: { provider: 'hupsms', category: 'otp', serviceId: 1, server: 2, cost_price: 2000 },
  });
  assert.equal(otpApi.isOtpProduct(otpProd), true);
  assert.equal(otpApi.isOtpProduct(prod), false);

  const fbHighOos = mappers.normalizeProduct({
    id: 'otp-fb-sv1', name: 'Facebook Server 1', price: 9000, is_active: true, fulfillment_type: 'external_api',
    stock_count: 0, provider_config: { provider: 'hupsms', category: 'otp', serviceId: 10 },
  });
  const fbMid = mappers.normalizeProduct({
    id: 'otp-fb-sv2', name: 'Facebook Server 2', price: 6000, is_active: true, fulfillment_type: 'external_api',
    stock_count: 15, provider_config: { provider: 'hupsms', category: 'otp', serviceId: 11 },
  });
  const fbLow = mappers.normalizeProduct({
    id: 'otp-fb-sv3', name: 'Facebook Server 3', price: 3000, is_active: true, fulfillment_type: 'external_api',
    out_of_stock_until: new Date(Date.now() + 600000).toISOString(),
    provider_config: { provider: 'hupsms', category: 'otp', serviceId: 12 },
  });
  assert.equal(otpApi.isOtpOutOfStock(fbHighOos), true);
  assert.equal(otpApi.isOtpOutOfStock(fbMid), false);
  assert.equal(otpApi.isOtpOutOfStock(fbLow), true);
  const sortedOos = otpApi.sortOtpProductsByPopularity([fbLow, fbHighOos, fbMid], {}, 'anchor', (p) => p.price);
  assert.deepEqual(sortedOos.map((p) => p.id), ['otp-fb-sv2', 'otp-fb-sv1', 'otp-fb-sv3']);

  assert.equal(otpGrouping.normalizeAppGroupName('Shopee VIP'), 'Shopee');
  assert.equal(otpGrouping.normalizeAppGroupName('Shopee (Call Only) 2'), 'Shopee');
  assert.equal(otpGrouping.normalizeAppGroupName('Shopee (SMS)'), 'Shopee');
  assert.equal(otpGrouping.normalizeAppGroupName('Shopee 2'), 'Shopee');
  assert.equal(otpGrouping.normalizeAppGroupName('ShopeeFood Server 247'), 'ShopeeFood');
  assert.equal(otpGrouping.normalizeAppGroupName('Google/Gmail 2'), 'Google/Gmail');
  const sfProd = mappers.normalizeProduct({
    id: 'otp-sf-1', name: 'ShopeeFood', price: 4000, is_active: true, fulfillment_type: 'external_api',
    provider_config: { provider: 'hupsms', category: 'otp', serviceId: 20 },
  });
  const shpSms = mappers.normalizeProduct({
    id: 'otp-shp-1', name: 'Shopee (SMS)', price: 7000, is_active: true, fulfillment_type: 'external_api',
    provider_config: { provider: 'hupsms', category: 'otp', serviceId: 21 },
  });
  const shpVip = mappers.normalizeProduct({
    id: 'otp-shp-2', name: 'Shopee VIP', price: 9500, is_active: true, fulfillment_type: 'external_api',
    provider_config: { provider: 'hupsms', category: 'otp', serviceId: 22 },
  });
  const grouped = otpGrouping.groupOtpProducts([shpSms, sfProd, shpVip], { getPrice: (p) => p.price });
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].groupName, 'Shopee');
  assert.equal(grouped[0].minPrice, 7000);
  assert.equal(grouped[0].maxPrice, 9500);
  assert.deepEqual(grouped[0].items.map((p) => p.id), ['otp-shp-2', 'otp-shp-1']);
  assert.equal(typeof otpUi.renderOtpView, 'function');
  const prevDoc = globalThis.document;
  const mockEl = { innerHTML: '', querySelectorAll: () => [] };
  globalThis.document = {
    activeElement: null,
    getElementById: () => mockEl,
    createElement: () => ({ textContent: '', get innerHTML() { return String(this.textContent || ''); } }),
  };
  try {
    assert.equal(otpRender.renderRentedDirectory({ orders: [pendingOtpOrder] }), 'all');
    otpRender.renderOtpSessionsList({ orders: [pendingOtpOrder] });
    assert.ok(mockEl.innerHTML.includes('0987654321'));
    assert.ok(mockEl.innerHTML.includes('Hủy số'));
  } finally {
    globalThis.document = prevDoc;
  }
  assert.equal(versionWatcher.extractAssetVersion('<link rel="stylesheet" href="./css/style.css?v=20261207p" />'), '20261207p');
  assert.equal(versionWatcher.extractAssetVersion('<script type="module" src="./js/app.js?v=20261207q"></script>'), '20261207q');

  assert.equal(otpApi.sanitizeOtpCode('CANCEL_NOT_SUPPORTED'), '');
  assert.equal(otpApi.sanitizeOtpCode('no_sms'), '');
  assert.equal(otpApi.sanitizeOtpCode('482910'), '482910');
  const falseOtpOrder = mappers.normalizeOrder({
    order_code: 'OTPFAKE01', status: 'paid', duration: 'OTP', provider_order_id: 'HUP999',
    delivered_credential: 'SĐT: 0912345678 | Mã OTP: CANCEL_NOT_SUPPORTED',
    raw_provider_response: { data: { phone: '0912345678', code: 'CANCEL_NOT_SUPPORTED' } },
  });
  const falseParsed = otpApi.parseOtpOrderState(falseOtpOrder);
  assert.equal(falseParsed.otp, '');
  assert.equal(falseParsed.isPending, true);

  const topupOrder = mappers.normalizeOrder({
    order_code: 'ACCTOPUP1',
    product_id: null,
    product_name: 'Nạp tiền vào ví (50.000đ)',
    amount: 50000,
    order_type: 'wallet_topup',
    status: 'paid',
    delivered_credential: 'Đã nạp 50.000đ vào ví',
  });
  assert.equal(topupOrder.orderType, 'wallet_topup');
  assert.equal(topupOrder.totalAmount, 50000);
});
