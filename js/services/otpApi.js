/**
 * js/services/otpApi.js — Gọi Edge Function otp-action & phân tích trạng thái đơn thuê số OTP
 */
import { SUPABASE_CONFIG, isSupabaseConfigured } from '../config/config.js';
import { readSession, isTokenExpiringSoon, refreshAccessToken } from './authRefresh.js';
import { normalizeOrder } from './supabaseMappers.js';

function getSupabaseOrigin() {
  return SUPABASE_CONFIG.restUrl.replace(/\/rest\/v1\/?$/, '');
}

async function getValidAccessToken() {
  let session = readSession();
  if (!session?.accessToken) throw new Error('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.');
  if (isTokenExpiringSoon(session) && session.refreshToken) {
    session = await refreshAccessToken();
  }
  return session.accessToken;
}

export async function callOtpAction(orderId, action) {
  if (!isSupabaseConfigured()) throw new Error('Chưa cấu hình Supabase.');
  const token = await getValidAccessToken();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(`${getSupabaseOrigin()}/functions/v1/otp-action`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        apikey: SUPABASE_CONFIG.publishableKey.trim(),
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ orderId, action }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body?.ok === false) {
      throw new Error(body?.error || `Lỗi xử lý OTP (${res.status}).`);
    }
    return body;
  } finally {
    clearTimeout(timer);
  }
}

export async function rentOtpViaWallet({ productId, network = '', prefix = '', reRentPhone = '', userNote = '' }) {
  if (!isSupabaseConfigured()) throw new Error('Chưa cấu hình Supabase.');
  const token = await getValidAccessToken();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const cleanPhone = String(reRentPhone || '').trim();
    const cleanNote = String(userNote || '').trim().slice(0, 200);
    const res = await fetch(`${getSupabaseOrigin()}/functions/v1/rent-otp-wallet`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        apikey: SUPABASE_CONFIG.publishableKey.trim(),
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        productId,
        network,
        prefix,
        ...(cleanPhone ? { reRentPhone: cleanPhone } : {}),
        ...(cleanNote ? { userNote: cleanNote } : {}),
      }),
    });
    const body = await res.json().catch(() => ({}));
    const orderPayload = body?.order || body?.data;
    if (body?.orderInsertFailed && orderPayload) {
      return { order: normalizeOrder(orderPayload), phone: body.phone || '', balance: body.balance, warning: body.error || body.message || '' };
    }
    if (!res.ok || body?.ok === false || !orderPayload) {
      const err = new Error(body?.message || body?.error || `Thuê số OTP thất bại (${res.status}).`);
      err.balance = body?.balance; err.refunded = Boolean(body?.refunded);
      err.outOfStock = Boolean(body?.outOfStock); err.outOfStockUntil = body?.outOfStockUntil || null;
      throw err;
    }
    return { order: normalizeOrder(orderPayload), phone: body?.phone || '', balance: body.balance };
  } finally {
    clearTimeout(timer);
  }
}

export const rentOtpWithWallet = rentOtpViaWallet;

export async function updateOrderNote(orderId, note) {
  if (!isSupabaseConfigured()) throw new Error('Chưa cấu hình Supabase.');
  const cleanId = String(orderId || '').trim();
  if (!cleanId) throw new Error('Thiếu mã đơn hàng.');
  const cleanNote = String(note || '').trim().slice(0, 200);
  const token = await getValidAccessToken();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(`${SUPABASE_CONFIG.restUrl.replace(/\/$/, '')}/rpc/update_order_note`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        apikey: SUPABASE_CONFIG.publishableKey.trim(),
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ p_order_id: cleanId, p_note: cleanNote }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(body?.message || body?.error || `Không thể lưu ghi chú (${res.status}).`);
    }
    return typeof body === 'string' ? body : cleanNote;
  } finally {
    clearTimeout(timer);
  }
}

export function isOtpProduct(product) {
  return (
    product?.uiTemplate === 'otp_session' ||
    (product?.fulfillmentType === 'external_api' && String(product?.providerConfig?.category || '').trim() === 'otp')
  );
}

export function parseOtpExpirationMs(rawExpiration, createdAt) {
  if (rawExpiration === undefined || rawExpiration === null || rawExpiration === '') return 0;
  const num = Number(rawExpiration);
  if (Number.isFinite(num) && num > 0) {
    if (num > 1e12) return num;
    if (num > 1e9) return num * 1000;
    const baseMs = Date.parse(createdAt || '') || Date.now();
    return baseMs + num * 1000;
  }
  const parsed = Date.parse(String(rawExpiration));
  return Number.isFinite(parsed) ? parsed : 0;
}

export function applyOtpResultToOrder(order, res) {
  if (!order || !res) return false;
  let changed = false;
  if (res.delivered_credential) { order.credentials = [res.delivered_credential]; changed = true; }
  if (res.raw_provider_response) { order.rawProviderResponse = res.raw_provider_response; changed = true; }
  if (res.status === 'cancelled' && order.status !== 'CANCELLED') { order.status = 'CANCELLED'; changed = true; }
  return changed;
}

export function parseOtpOrderState(order) {
  const rawData = (order?.rawProviderResponse?.data && typeof order.rawProviderResponse.data === 'object')
    ? order.rawProviderResponse.data
    : (order?.rawProviderResponse || {});
  const credJoined = (order?.credentials || []).join(' ');
  const phoneMatch = credJoined.match(/SĐT:\s*([^\s|(]+)/i);
  const otpMatch = credJoined.match(/Mã OTP:\s*([^\s|]+)/i);
  const smsMatch = credJoined.match(/Nội dung:\s*(.+)$/i);

  const phone = String(rawData.phone || rawData.phone_number || rawData.number || rawData.sdt || rawData.mobile || phoneMatch?.[1] || '').trim();
  const isOtpOrd = Boolean(
    order?.providerOrderId || String(order?.duration || '').toUpperCase() === 'OTP'
    || String(order?.orderCode || order?.order_code || '').toUpperCase().startsWith('OTP')
    || String(order?.orderType || order?.order_type || '').toLowerCase() === 'otp'
    || phone || /SĐT:/i.test(credJoined)
  );
  if (!isOtpOrd) return { isOtp: false };
  const otp = String(rawData.otp || rawData.code || otpMatch?.[1] || '').trim();
  const smsContent = String(rawData.smsContent || rawData.sms || rawData.message || rawData.content || smsMatch?.[1] || '').trim();
  const createdMs = Date.parse(order.createdAt || '');
  const expireMs = parseOtpExpirationMs(rawData.expiration, order.createdAt) || ((Number.isFinite(createdMs) ? createdMs : Date.now()) + 15 * 60 * 1000);

  const rawStatus = String(rawData.status || '').toLowerCase();
  const isCancelled = order.status === 'CANCELLED' || rawStatus === 'cancelled' || /Đã hủy số|Quá hạn nhận OTP/i.test(credJoined);
  const isExpired = !isCancelled && !otp && (rawStatus === 'expired' || /Hết hạn nhận OTP/i.test(credJoined) || (expireMs > 0 && Date.now() >= expireMs));
  const needsRefundCheck = !isCancelled && !otp && (order.status === 'PAID' || order.status === 'PROCESSING');
  const isPending = !isExpired && needsRefundCheck;

  return { isOtp: true, phone, otp, smsContent, expireMs, isCancelled, isExpired, isPending, needsRefundCheck };
}

export const POPULAR_OTP_KEYWORDS = [
  'shopee', 'facebook', 'telegram', 'google', 'gmail', 'tiktok', 'zalo', 'discord',
  'instagram', 'whatsapp', 'apple', 'lazada', 'grab', 'momo', 'openai', 'chatgpt',
];

let cachedPopularityMap = null;
let popularityPromise = null;

export function getCachedOtpPopularity() {
  return cachedPopularityMap || {};
}

export async function fetchOtpServicePopularity(forceRefresh = false) {
  if (!forceRefresh && cachedPopularityMap) return cachedPopularityMap;
  if (!forceRefresh && popularityPromise) return popularityPromise;
  if (!isSupabaseConfigured()) return {};
  popularityPromise = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const res = await fetch(`${SUPABASE_CONFIG.restUrl.replace(/\/$/, '')}/rpc/get_otp_service_popularity`, {
        method: 'POST', signal: controller.signal,
        headers: { apikey: SUPABASE_CONFIG.publishableKey.trim(), 'Content-Type': 'application/json' }, body: '{}',
      });
      if (!res.ok) return {};
      const rows = await res.json().catch(() => []);
      if (!Array.isArray(rows)) return {};
      const map = {};
      rows.forEach((r) => { const pid = String(r?.product_id || '').trim(); if (pid) map[pid] = Math.max(0, Number(r?.rent_count) || 0); });
      cachedPopularityMap = map;
      return map;
    } catch { return {}; } finally { clearTimeout(timer); popularityPromise = null; }
  })();
  return popularityPromise;
}

export function extractOtpAppKey(name = '') {
  const lower = String(name || '').toLowerCase();
  const kwIdx = POPULAR_OTP_KEYWORDS.findIndex((kw) => lower.includes(kw));
  if (kwIdx !== -1) return `kw:${POPULAR_OTP_KEYWORDS[kwIdx]}`;
  return lower
    .replace(/\(\s*call\s*only\s*\)/gi, '')
    .replace(/[-–•|]*\s*(?:server|sv)\s*\d+\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim() || 'other';
}

export function buildOtpAppStats(products = [], popularityMap = {}, getPrice = (p) => Number(p?.price) || 0) {
  const stats = new Map();
  for (const p of products) {
    const key = extractOtpAppKey(p?.name);
    const rent = Math.max(0, Number(popularityMap?.[p?.id] || 0));
    const price = Math.max(0, Number(getPrice(p)) || 0);
    const prev = stats.get(key) || { count: 0, totalRent: 0, minPrice: Infinity, maxPrice: 0, kwScore: 0 };
    if (!prev.kwScore && key.startsWith('kw:')) {
      const kwIdx = POPULAR_OTP_KEYWORDS.indexOf(key.slice(3));
      if (kwIdx !== -1) prev.kwScore = (POPULAR_OTP_KEYWORDS.length - kwIdx) * 10;
    }
    prev.count += 1;
    prev.totalRent += rent;
    if (price > 0) {
      prev.minPrice = Math.min(prev.minPrice, price);
      prev.maxPrice = Math.max(prev.maxPrice, price);
    }
    stats.set(key, prev);
  }
  stats.forEach((s) => { s.appScore = s.totalRent * 1000 + s.kwScore; });
  return stats;
}

export function isOtpOutOfStock(product, nowMs = Date.now()) {
  if (!product) return false;
  const rawCount = product.stockCount ?? product.stock_count;
  if (rawCount !== undefined && rawCount !== null && rawCount !== '' && Number.isFinite(Number(rawCount)) && Number(rawCount) <= 0) {
    return true;
  }
  const untilRaw = product.outOfStockUntil ?? product.out_of_stock_until;
  if (untilRaw) {
    const untilMs = Date.parse(untilRaw);
    if (Number.isFinite(untilMs) && untilMs > nowMs) return true;
  }
  return false;
}

export function sortOtpProductsByPopularity(
  products = [],
  popularityMap = {},
  mode = 'anchor',
  getPrice = (p) => Number(p?.price) || 0
) {
  const nowMs = Date.now();
  const appStats = buildOtpAppStats(products, popularityMap, getPrice);
  return [...products].sort((a, b) => {
    const oosA = isOtpOutOfStock(a, nowMs) ? 1 : 0;
    const oosB = isOtpOutOfStock(b, nowMs) ? 1 : 0;
    const priceA = Math.max(0, Number(getPrice(a)) || 0);
    const priceB = Math.max(0, Number(getPrice(b)) || 0);
    const keyA = extractOtpAppKey(a?.name);
    const keyB = extractOtpAppKey(b?.name);
    const scoreA = appStats.get(keyA)?.appScore || 0;
    const scoreB = appStats.get(keyB)?.appScore || 0;

    if (mode === 'cheapest') {
      if (oosA !== oosB) return oosA - oosB;
      if (priceA !== priceB) return priceA - priceB;
      if (scoreB !== scoreA) return scoreB - scoreA;
      return String(a?.name || '').localeCompare(String(b?.name || ''), 'vi');
    }

    if (scoreB !== scoreA) return scoreB - scoreA;
    if (keyA !== keyB) return keyA.localeCompare(keyB, 'vi');
    if (oosA !== oosB) return oosA - oosB;
    if (priceB !== priceA) return priceB - priceA;
    return String(a?.name || '').localeCompare(String(b?.name || ''), 'vi');
  });
}
