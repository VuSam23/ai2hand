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
    if (!res.ok || body?.ok === false || !body?.data) {
      const err = new Error(body?.message || body?.error || `Thuê số OTP thất bại (${res.status}).`);
      err.balance = body?.balance;
      err.refunded = Boolean(body?.refunded);
      throw err;
    }
    return { order: normalizeOrder(body.data), balance: body.balance };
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
  if (!order?.providerOrderId) return { isOtp: false };
  const rawData = order.rawProviderResponse?.data || {};
  const credJoined = (order.credentials || []).join(' ');
  const phoneMatch = credJoined.match(/SĐT:\s*([^\s|(]+)/i);
  const otpMatch = credJoined.match(/Mã OTP:\s*([^\s|]+)/i);
  const smsMatch = credJoined.match(/Nội dung:\s*(.+)$/i);

  const phone = String(rawData.phone || phoneMatch?.[1] || '').trim();
  const otp = String(rawData.otp || otpMatch?.[1] || '').trim();
  const smsContent = String(rawData.smsContent || smsMatch?.[1] || '').trim();
  const expireMs = parseOtpExpirationMs(rawData.expiration, order.createdAt);

  const rawStatus = String(rawData.status || '').toLowerCase();
  const isCancelled = order.status === 'CANCELLED' || rawStatus === 'cancelled' || /Đã hủy số/i.test(credJoined);
  const isExpired =
    !isCancelled &&
    !otp &&
    (rawStatus === 'expired' || /Hết hạn nhận OTP/i.test(credJoined) || (expireMs > 0 && Date.now() >= expireMs));
  const isPending = !isCancelled && !isExpired && !otp && order.status === 'PAID';

  return { isOtp: true, phone, otp, smsContent, expireMs, isCancelled, isExpired, isPending };
}
