/**
 * js/services/walletApi.js — Đọc số dư ví nội bộ & tạo đơn nạp tiền payOS
 */
import { SUPABASE_CONFIG, isSupabaseConfigured } from '../config/config.js';
import { readSession, isTokenExpiringSoon, refreshAccessToken } from './authRefresh.js';
import { getTrafficSource } from './trafficSource.js';
import { normalizeOrder } from './supabaseMappers.js';

function getSupabaseOrigin() {
  return SUPABASE_CONFIG.restUrl.replace(/\/rest\/v1\/?$/, '');
}

async function getValidSession() {
  let session = readSession();
  if (!session?.userId || !session?.accessToken) return null;
  if (isTokenExpiringSoon(session) && session.refreshToken) {
    try {
      session = await refreshAccessToken();
    } catch {
      return null;
    }
  }
  return session;
}

export async function fetchWalletBalance() {
  if (!isSupabaseConfigured()) return 0;
  const session = await getValidSession();
  if (!session) return 0;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(
      `${SUPABASE_CONFIG.restUrl.replace(/\/$/, '')}/user_wallets?user_id=eq.${encodeURIComponent(session.userId)}&select=balance&limit=1`,
      {
        signal: controller.signal,
        headers: {
          apikey: SUPABASE_CONFIG.publishableKey.trim(),
          Authorization: `Bearer ${session.accessToken}`,
        },
      }
    );
    if (!res.ok) return 0;
    const rows = await res.json().catch(() => []);
    return Array.isArray(rows) && rows[0] ? Math.max(0, Number(rows[0].balance) || 0) : 0;
  } catch {
    return 0;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchWalletTopupHistory(limit = 10) {
  if (!isSupabaseConfigured()) return [];
  const session = await getValidSession();
  if (!session) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const cap = Math.max(1, Math.min(20, Number(limit) || 10));
    const res = await fetch(
      `${SUPABASE_CONFIG.restUrl.replace(/\/$/, '')}/wallet_transactions?user_id=eq.${encodeURIComponent(session.userId)}&type=eq.topup&order=created_at.desc&limit=${cap}`,
      {
        signal: controller.signal,
        headers: {
          apikey: SUPABASE_CONFIG.publishableKey.trim(),
          Authorization: `Bearer ${session.accessToken}`,
        },
      }
    );
    if (!res.ok) return [];
    const rows = await res.json().catch(() => []);
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function createWalletTopupOrder(amount) {
  if (!isSupabaseConfigured()) throw new Error('Chưa cấu hình Supabase.');
  const num = Number(amount);
  if (!Number.isInteger(num) || num < 10000 || num > 50000000) {
    throw new Error('Số tiền nạp phải là số nguyên từ 10.000đ đến 50.000.000đ.');
  }
  const session = await getValidSession();
  if (!session) throw new Error('Vui lòng đăng nhập để nạp tiền vào ví.');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${getSupabaseOrigin()}/functions/v1/create-order`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        apikey: SUPABASE_CONFIG.publishableKey.trim(),
        Authorization: `Bearer ${session.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        orderType: 'wallet_topup',
        amount: num,
        trafficSource: getTrafficSource(),
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body?.ok || !body?.data) {
      throw new Error(body?.error || `Không thể tạo mã nạp tiền (${res.status}).`);
    }
    return normalizeOrder(body.data);
  } finally {
    clearTimeout(timer);
  }
}

export async function purchaseWithWallet(payload) {
  if (!isSupabaseConfigured()) throw new Error('Chưa cấu hình Supabase.');
  const session = await getValidSession();
  if (!session) throw new Error('Vui lòng đăng nhập để thanh toán bằng ví.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(`${getSupabaseOrigin()}/functions/v1/purchase-with-wallet`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        apikey: SUPABASE_CONFIG.publishableKey.trim(),
        Authorization: `Bearer ${session.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        productId: payload.productId,
        quantity: Math.max(1, Number(payload.quantity) || 1),
        duration: payload.customDuration || '1 Tháng',
        accountType: payload.accountType || 'TK cấp sẵn',
        contact: String(payload.contact || '').trim(),
        network: payload.network || '',
        voucherCode: payload.voucherCode || '',
        trafficSource: getTrafficSource(),
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body?.ok === false || !body?.data) {
      const err = new Error(body?.error || `Thanh toán ví thất bại (${res.status}).`);
      err.balance = body?.balance;
      throw err;
    }
    return { order: normalizeOrder(body.data), balance: body.balance };
  } finally {
    clearTimeout(timer);
  }
}

