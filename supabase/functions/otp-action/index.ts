import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { buildCorsHeaders, jsonCorsResponse } from "../_shared/cors.ts";
import { formatVnd, refundWalletSafe, safeErrorMessage, verifySupabaseUser } from "../_shared/wallet.ts";
import { extractPhone, hasOrderOtp, processOtpAutoRefund, resolveOrderAdapter, sanitizeOtpCode, sweepExpiredOtpOrders } from "./refund.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const OTP_TIMEOUT_MS = 15 * 60 * 1000;

function mapCancelError(code?: string, fallback?: string): string {
  const raw = `${String(code || "")} ${String(fallback || "")}`;
  if (code === "OTP_ALREADY_RECEIVED" || /OTP_ALREADY_RECEIVED/i.test(raw)) return "Số này đã nhận được mã OTP nên không thể hủy.";
  if (code === "CANCEL_NOT_SUPPORTED" || /CANCEL_NOT_SUPPORTED|NOT_SUPPORTED/i.test(raw)) {
    return "Server này không hỗ trợ hủy sớm — hệ thống sẽ tiếp tục chờ mã và tự động hoàn tiền sau 15 phút nếu không có SMS.";
  }
  return fallback || "Không thể hủy số lúc này.";
}

serve(async (req) => {
  const jsonRes = (body: unknown, status = 200) => jsonCorsResponse(req, body, status);
  if (req.method === "OPTIONS") return new Response("ok", { headers: buildCorsHeaders(req) });
  if (req.method !== "POST") return jsonRes({ ok: false, error: "Method not allowed" }, 405);

  const svcHeaders = { "Content-Type": "application/json", apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` };
  const authHeader = req.headers.get("authorization") || "";
  const bearer = authHeader.replace(/^Bearer\s+/i, "").trim();
  const isServiceRole = Boolean(SERVICE_KEY && bearer && bearer === SERVICE_KEY);

  try {
    const body = await req.json().catch(() => ({}));
    const action = typeof body.action === "string" ? body.action.trim().toLowerCase() : "";

    if (action === "sweep_expired") {
      if (!isServiceRole) return jsonRes({ ok: false, error: "Forbidden: service_role required." }, 403);
      return jsonRes(await sweepExpiredOtpOrders(SUPABASE_URL, svcHeaders));
    }

    const user = await verifySupabaseUser(SUPABASE_URL, SERVICE_KEY, authHeader);
    if (!user) return jsonRes({ ok: false, error: "Vui lòng đăng nhập lại." }, 401);

    const orderCode = typeof body.orderId === "string" || typeof body.orderCode === "string"
      ? String(body.orderId || body.orderCode || "").trim().slice(0, 64) : "";
    const isNoteAction = action === "update_note" || action === "note";
    if (!orderCode || (action !== "check" && action !== "cancel" && !isNoteAction)) {
      return jsonRes({ ok: false, error: "Thiếu orderCode hoặc action không hợp lệ ('check' | 'cancel' | 'update_note' | 'sweep_expired')." }, 400);
    }

    const encCode = encodeURIComponent(orderCode);
    const encUser = encodeURIComponent(user.id);
    if (isNoteAction) {
      const cleanNote = String(body.note ?? body.userNote ?? "").trim().slice(0, 200);
      const patchRes = await fetch(
        `${SUPABASE_URL}/rest/v1/orders?order_code=eq.${encCode}&user_id=eq.${encUser}&select=order_code,user_note`,
        {
          method: "PATCH",
          headers: { ...svcHeaders, Prefer: "return=representation" },
          body: JSON.stringify({ user_note: cleanNote || null }),
        }
      );
      if (!patchRes.ok) {
        const errTxt = await patchRes.text().catch(() => "");
        return jsonRes({ ok: false, error: errTxt || "Không thể lưu ghi chú đơn hàng." }, 400);
      }
      const updated = await patchRes.json().catch(() => []);
      if (!Array.isArray(updated) || updated.length === 0) {
        return jsonRes({ ok: false, error: "Không tìm thấy đơn hàng thuộc tài khoản của bạn." }, 404);
      }
      const saved = String(updated[0]?.user_note ?? "").trim();
      return jsonRes({ ok: true, order_code: updated[0].order_code, user_note: saved, userNote: saved });
    }

    const orderRes = await fetch(`${SUPABASE_URL}/rest/v1/orders?order_code=eq.${encCode}&user_id=eq.${encUser}&select=*&limit=1`, { headers: svcHeaders });
    if (!orderRes.ok) return jsonRes({ ok: false, error: "Không thể truy vấn đơn hàng." }, 400);
    const rows = await orderRes.json().catch(() => []);
    const order = Array.isArray(rows) ? (rows[0] as Record<string, unknown> | undefined) : undefined;
    if (!order || String(order.user_id || "") !== user.id) {
      return jsonRes({ ok: false, error: "Không tìm thấy đơn hàng thuộc tài khoản của bạn." }, 404);
    }

    const providerOrderId = String(order.provider_order_id || "").trim();
    const adapter = await resolveOrderAdapter(SUPABASE_URL, svcHeaders, order);

    if (action === "check") {
      if (order.status === "cancelled") {
        return jsonRes({ ok: true, status: "cancelled", phone: extractPhone(order), delivered_credential: order.delivered_credential, raw_provider_response: order.raw_provider_response });
      }

      const createdMs = Date.parse(String(order.created_at || ""));
      const isOver15Min = Number.isFinite(createdMs) && Date.now() - createdMs >= OTP_TIMEOUT_MS;
      const checkRes = providerOrderId && adapter.checkOrderStatus
        ? await adapter.checkOrderStatus(providerOrderId).catch(() => null)
        : null;

      const phone = checkRes?.phone || extractPhone(order);
      const cleanOtp = sanitizeOtpCode(checkRes?.otp);
      if (checkRes?.ok && checkRes.status === "success" && (cleanOtp || checkRes.smsContent)) {
        const deliveredCred = `SĐT: ${phone} | Mã OTP: ${cleanOtp} | Nội dung: ${checkRes.smsContent || ""}`;
        await fetch(`${SUPABASE_URL}/rest/v1/orders?order_code=eq.${encCode}&user_id=eq.${encUser}`, {
          method: "PATCH", headers: svcHeaders, body: JSON.stringify({ delivered_credential: deliveredCred, raw_provider_response: checkRes.rawResponse }),
        });
        return jsonRes({ ok: true, status: "success", phone, otp: cleanOtp || null, smsContent: checkRes.smsContent, expiration: checkRes.expiration, delivered_credential: deliveredCred, raw_provider_response: checkRes.rawResponse });
      }

      const partnerExpired = checkRes?.status === "expired" || checkRes?.status === "cancelled";
      if (!hasOrderOtp(order) && (partnerExpired || isOver15Min)) {
        const refundOut = await processOtpAutoRefund(SUPABASE_URL, svcHeaders, {
          order, adapter, providerOrderId, rawResponse: checkRes?.rawResponse, userFilter: user.id,
        });
        if (refundOut.ok) return jsonRes(refundOut);
        if (!refundOut.alreadyHandled) return jsonRes({ ok: false, error: refundOut.error || "Hoàn tiền tự động thất bại." }, 500);
      }

      if (checkRes && !checkRes.ok) {
        return jsonRes({ ok: false, error: checkRes.error || "Không thể kiểm tra mã OTP." }, 400);
      }
      return jsonRes({ ok: true, status: "pending", phone, otp: null, smsContent: null, expiration: checkRes?.expiration ?? null });
    }

    if (!providerOrderId) return jsonRes({ ok: false, error: "Đơn hàng này không có mã thuê OTP đối tác." }, 400);
    if (order.status === "cancelled") {
      return jsonRes({ ok: true, status: "cancelled", delivered_credential: order.delivered_credential, raw_provider_response: order.raw_provider_response });
    }
    if ((order.status !== "paid" && order.status !== "processing") || hasOrderOtp(order)) {
      return jsonRes({ ok: false, error: "Chỉ được hủy đơn đang hoạt động và chưa nhận mã OTP." }, 400);
    }
    if (!adapter.cancelOrder) return jsonRes({ ok: false, error: `Nguồn ${adapter.code} chưa hỗ trợ hủy đơn.` }, 400);

    const lockRes = await fetch(`${SUPABASE_URL}/rest/v1/orders?order_code=eq.${encCode}&user_id=eq.${encUser}&status=in.(paid,processing)`, {
      method: "PATCH", headers: { ...svcHeaders, Prefer: "return=representation" }, body: JSON.stringify({ status: "processing" }),
    });
    const lockedRows = lockRes.ok ? await lockRes.json().catch(() => []) : [];
    if (!Array.isArray(lockedRows) || lockedRows.length === 0) {
      return jsonRes({ ok: false, error: "Đơn hàng đang được xử lý hoặc đã hủy trước đó." }, 400);
    }

    const cancelRes = await adapter.cancelOrder(providerOrderId);
    if (!cancelRes.success) {
      await fetch(`${SUPABASE_URL}/rest/v1/orders?order_code=eq.${encCode}&user_id=eq.${encUser}&status=eq.processing`, {
        method: "PATCH", headers: svcHeaders, body: JSON.stringify({ status: "paid" }),
      });
      const cancelNotSupported = cancelRes.code === "CANCEL_NOT_SUPPORTED" || /CANCEL_NOT_SUPPORTED|NOT_SUPPORTED/i.test(String(cancelRes.error || ""));
      return jsonRes({ ok: false, cancelNotSupported, error: mapCancelError(cancelRes.code, cancelRes.error) }, 400);
    }

    const refundAmount = Math.max(0, Math.round(Number(order.amount) || 0));
    const refRes = refundAmount > 0
      ? await refundWalletSafe(SUPABASE_URL, svcHeaders, { userId: user.id, amount: refundAmount, ref: `refund:${orderCode}`, note: `Hoàn tiền hủy số OTP (#${orderCode})` })
      : { ok: true, balance: undefined };
    if (!refRes.ok) {
      await fetch(`${SUPABASE_URL}/rest/v1/orders?order_code=eq.${encCode}&user_id=eq.${encUser}&status=eq.processing`, {
        method: "PATCH", headers: svcHeaders, body: JSON.stringify({ status: "pending_manual", raw_provider_response: cancelRes.rawResponse }),
      });
      return jsonRes({ ok: false, error: "Đã hủy số nhưng hoàn tiền tạm lỗi, đơn đã chuyển Admin đối soát." }, 500);
    }

    const phone = extractPhone(order);
    const deliveredCred = `SĐT: ${phone} (Đã hủy & hoàn ${formatVnd(refundAmount)} vào ví)`;
    await fetch(`${SUPABASE_URL}/rest/v1/orders?order_code=eq.${encCode}&user_id=eq.${encUser}&status=eq.processing`, {
      method: "PATCH",
      headers: svcHeaders,
      body: JSON.stringify({ status: "cancelled", delivered_credential: deliveredCred, raw_provider_response: cancelRes.rawResponse }),
    });

    return jsonRes({ ok: true, status: "cancelled", refund: cancelRes.refund, refundedAmount: refundAmount, balance: refRes.balance, delivered_credential: deliveredCred, raw_provider_response: cancelRes.rawResponse });
  } catch (err) {
    console.error("[otp-action error]", err);
    return jsonRes({ ok: false, error: safeErrorMessage(err) }, 400);
  }
});
