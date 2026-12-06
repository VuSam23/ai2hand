import type { ProviderAdapter } from "../_shared/providers/types.ts";
import { getProviderAdapter } from "../_shared/providers/registry.ts";
import { formatVnd, refundWalletSafe } from "../_shared/wallet.ts";

const INVALID_OTP_CODES = new Set([
  "CANCEL_NOT_SUPPORTED", "NO_SMS", "WAITING", "PENDING", "EXPIRED", "TIMEOUT",
  "CANCELLED", "CANCELED", "ERROR", "FAILED", "SUCCESS", "NULL", "UNDEFINED",
]);

export function sanitizeOtpCode(raw: unknown): string {
  const val = String(raw ?? "").trim();
  if (!val) return "";
  const upper = val.toUpperCase();
  return INVALID_OTP_CODES.has(upper) || upper.includes("NOT_SUPPORTED") || upper.includes("ERROR") ? "" : val;
}

export function extractPhone(order: Record<string, unknown>, fallback = ""): string {
  const raw = order.raw_provider_response as Record<string, unknown> | null;
  const rawData = (raw?.data && typeof raw.data === "object" ? raw.data : raw) as Record<string, unknown> | undefined;
  const val = rawData?.phone ?? rawData?.phone_number ?? rawData?.number ?? rawData?.sdt ?? rawData?.mobile;
  if (val) return String(val).trim();
  const m = String(order.delivered_credential || "").match(/SĐT:\s*([^\s|(]+)/i);
  return m?.[1] || fallback || "";
}

export function hasOrderOtp(order: Record<string, unknown>): boolean {
  const cred = String(order.delivered_credential || "");
  const credMatch = cred.match(/Mã OTP:\s*([^\s|]+)/i);
  if (credMatch && sanitizeOtpCode(credMatch[1])) return true;
  const raw = order.raw_provider_response as Record<string, unknown> | null;
  const rawData = (raw?.data && typeof raw.data === "object" ? raw.data : raw) as Record<string, unknown> | undefined;
  return Boolean(sanitizeOtpCode(rawData?.otp) || sanitizeOtpCode(rawData?.code));
}

export async function resolveOrderAdapter(supabaseUrl: string, svcHeaders: Record<string, string>, order: Record<string, unknown>): Promise<ProviderAdapter> {
  let providerCode = "hupsms";
  if (order.product_id) {
    const prodRes = await fetch(`${supabaseUrl}/rest/v1/products?id=eq.${encodeURIComponent(String(order.product_id))}&select=provider_code,provider_config&limit=1`, { headers: svcHeaders });
    const prodRows = prodRes.ok ? await prodRes.json().catch(() => []) : [];
    const prod = Array.isArray(prodRows) ? (prodRows[0] as Record<string, unknown> | undefined) : undefined;
    const pCfg = (prod?.provider_config && typeof prod.provider_config === "object" ? prod.provider_config : {}) as Record<string, unknown>;
    providerCode = String(prod?.provider_code || pCfg.provider || "hupsms").trim() || "hupsms";
  }
  return getProviderAdapter(providerCode);
}

export async function processOtpAutoRefund(
  supabaseUrl: string,
  svcHeaders: Record<string, string>,
  params: { order: Record<string, unknown>; adapter: ProviderAdapter; providerOrderId: string; rawResponse?: unknown; userFilter?: string }
) {
  const { order, adapter, providerOrderId, rawResponse, userFilter = "" } = params;
  const orderCode = String(order.order_code || "");
  const encCode = encodeURIComponent(orderCode);
  const userQ = userFilter ? `&user_id=eq.${encodeURIComponent(userFilter)}` : "";

  try { if (providerOrderId && adapter.cancelOrder) await adapter.cancelOrder(providerOrderId); } catch { /* ignore cancel error on timeout/expired */ }

  const lockRes = await fetch(`${supabaseUrl}/rest/v1/orders?order_code=eq.${encCode}${userQ}&status=in.(paid,processing)`, {
    method: "PATCH",
    headers: { ...svcHeaders, Prefer: "return=representation" },
    body: JSON.stringify({ status: "processing" }),
  });
  const locked = lockRes.ok ? await lockRes.json().catch(() => []) : [];
  if (!Array.isArray(locked) || locked.length === 0) {
    return { ok: false, alreadyHandled: true, error: "Đơn đã được xử lý hoặc hoàn tiền trước đó." };
  }

  const refundAmount = Math.max(0, Math.round(Number(order.amount) || 0));
  const userId = String(order.user_id || "");
  const refRes = refundAmount > 0 && userId
    ? await refundWalletSafe(supabaseUrl, svcHeaders, { userId, amount: refundAmount, ref: `refund:${orderCode}`, note: `Hoàn tiền tự động OTP quá hạn (#${orderCode})` })
    : { ok: true, balance: undefined };

  if (!refRes.ok) {
    await fetch(`${supabaseUrl}/rest/v1/orders?order_code=eq.${encCode}&status=eq.processing`, {
      method: "PATCH", headers: svcHeaders, body: JSON.stringify({ status: "pending_manual", raw_provider_response: rawResponse ?? order.raw_provider_response }),
    });
    return { ok: false, error: refRes.error || "Hoàn tiền ví tự động thất bại." };
  }

  const phone = extractPhone(order);
  const deliveredCred = `SĐT: ${phone} (Quá hạn nhận OTP — đã tự hoàn ${formatVnd(refundAmount)} vào ví)`;
  await fetch(`${supabaseUrl}/rest/v1/orders?order_code=eq.${encCode}&status=eq.processing`, {
    method: "PATCH",
    headers: svcHeaders,
    body: JSON.stringify({ status: "cancelled", delivered_credential: deliveredCred, raw_provider_response: rawResponse ?? order.raw_provider_response }),
  });

  return {
    ok: true, status: "cancelled", autoRefunded: true, phone, balance: refRes.balance, refundedAmount: refundAmount,
    delivered_credential: deliveredCred, raw_provider_response: rawResponse ?? order.raw_provider_response,
    message: "Hết thời gian chờ OTP, hệ thống đã tự động hoàn tiền vào ví.",
  };
}

export async function sweepExpiredOtpOrders(supabaseUrl: string, svcHeaders: Record<string, string>) {
  const cutoffIso = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const listRes = await fetch(
    `${supabaseUrl}/rest/v1/orders?duration=eq.OTP&status=in.(paid,processing)&created_at=lt.${encodeURIComponent(cutoffIso)}&select=*&limit=50`,
    { headers: svcHeaders }
  );
  const rows = listRes.ok ? await listRes.json().catch(() => []) : [];
  const orders = Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
  let refunded = 0; let recovered = 0;
  const details: Record<string, unknown>[] = [];

  for (const ord of orders) {
    if (hasOrderOtp(ord)) continue;
    const orderCode = String(ord.order_code || "");
    const providerOrderId = String(ord.provider_order_id || "").trim();
    const adapter = await resolveOrderAdapter(supabaseUrl, svcHeaders, ord);
    const checkRes = providerOrderId && adapter.checkOrderStatus ? await adapter.checkOrderStatus(providerOrderId).catch(() => null) : null;
    const cleanOtp = sanitizeOtpCode(checkRes?.otp);
    if (checkRes?.status === "success" && (cleanOtp || checkRes.smsContent)) {
      const phone = checkRes.phone || extractPhone(ord);
      const deliveredCred = `SĐT: ${phone} | Mã OTP: ${cleanOtp} | Nội dung: ${checkRes.smsContent || ""}`;
      await fetch(`${supabaseUrl}/rest/v1/orders?order_code=eq.${encodeURIComponent(orderCode)}`, {
        method: "PATCH", headers: svcHeaders, body: JSON.stringify({ delivered_credential: deliveredCred, raw_provider_response: checkRes.rawResponse }),
      });
      recovered += 1; details.push({ orderCode, result: "recovered_otp" });
      continue;
    }
    const res = await processOtpAutoRefund(supabaseUrl, svcHeaders, { order: ord, adapter, providerOrderId, rawResponse: checkRes?.rawResponse });
    if (res.ok) refunded += 1;
    details.push({ orderCode, result: res.ok ? "refunded" : "failed", error: res.error });
  }
  return { ok: true, swept: orders.length, refunded, recovered, details };
}

