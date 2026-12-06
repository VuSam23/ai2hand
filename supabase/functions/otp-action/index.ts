import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { buildCorsHeaders, jsonCorsResponse } from "../_shared/cors.ts";
import { getProviderAdapter } from "../_shared/providers/registry.ts";
import { adjustWalletBalance, formatVnd, safeErrorMessage, verifySupabaseUser } from "../_shared/wallet.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

function extractPhone(order: Record<string, unknown>, fallback = ""): string {
  const rawData = (order.raw_provider_response as Record<string, unknown> | null)?.data as Record<string, unknown> | undefined;
  if (rawData?.phone) return String(rawData.phone).trim();
  const m = String(order.delivered_credential || "").match(/SĐT:\s*([^\s|(]+)/i);
  return m?.[1] || fallback || "";
}

function mapCancelError(code?: string, fallback?: string): string {
  if (code === "OTP_ALREADY_RECEIVED") return "Số này đã nhận được mã OTP nên không thể hủy.";
  if (code === "CANCEL_NOT_SUPPORTED") return "Server hiện tại không hỗ trợ hủy số.";
  return fallback || "Không thể hủy số lúc này.";
}

serve(async (req) => {
  const jsonRes = (body: unknown, status = 200) => jsonCorsResponse(req, body, status);
  if (req.method === "OPTIONS") return new Response("ok", { headers: buildCorsHeaders(req) });
  if (req.method !== "POST") return jsonRes({ ok: false, error: "Method not allowed" }, 405);

  const user = await verifySupabaseUser(SUPABASE_URL, SERVICE_KEY, req.headers.get("authorization") || "");
  if (!user) return jsonRes({ ok: false, error: "Vui lòng đăng nhập lại." }, 401);

  const svcHeaders = {
    "Content-Type": "application/json",
    apikey: SERVICE_KEY,
    Authorization: `Bearer ${SERVICE_KEY}`,
  };

  try {
    const body = await req.json().catch(() => ({}));
    const orderCode = typeof body.orderId === "string" || typeof body.orderCode === "string"
      ? String(body.orderId || body.orderCode || "").trim().slice(0, 64)
      : "";
    const action = typeof body.action === "string" ? body.action.trim().toLowerCase() : "";
    if (!orderCode || (action !== "check" && action !== "cancel")) {
      return jsonRes({ ok: false, error: "Thiếu orderId hoặc action không hợp lệ ('check' | 'cancel')." }, 400);
    }

    const encCode = encodeURIComponent(orderCode);
    const encUser = encodeURIComponent(user.id);
    const orderRes = await fetch(
      `${SUPABASE_URL}/rest/v1/orders?order_code=eq.${encCode}&user_id=eq.${encUser}&select=*&limit=1`,
      { headers: svcHeaders }
    );
    if (!orderRes.ok) return jsonRes({ ok: false, error: "Không thể truy vấn đơn hàng." }, 400);
    const rows = await orderRes.json().catch(() => []);
    const order = Array.isArray(rows) ? (rows[0] as Record<string, unknown> | undefined) : undefined;
    if (!order || String(order.user_id || "") !== user.id) {
      return jsonRes({ ok: false, error: "Không tìm thấy đơn hàng thuộc tài khoản của bạn." }, 404);
    }

    const providerOrderId = String(order.provider_order_id || "").trim();
    if (!providerOrderId) return jsonRes({ ok: false, error: "Đơn hàng này không có mã thuê OTP đối tác." }, 400);

    let providerCode = "hupsms";
    if (order.product_id) {
      const prodRes = await fetch(
        `${SUPABASE_URL}/rest/v1/products?id=eq.${encodeURIComponent(String(order.product_id))}&select=provider_code,provider_config&limit=1`,
        { headers: svcHeaders }
      );
      const prodRows = prodRes.ok ? await prodRes.json().catch(() => []) : [];
      const prod = Array.isArray(prodRows) ? (prodRows[0] as Record<string, unknown> | undefined) : undefined;
      const pCfg = (prod?.provider_config && typeof prod.provider_config === "object" ? prod.provider_config : {}) as Record<string, unknown>;
      providerCode = String(prod?.provider_code || pCfg.provider || "hupsms").trim() || "hupsms";
    }
    const adapter = getProviderAdapter(providerCode);

    if (action === "check") {
      if (order.status === "cancelled") {
        return jsonRes({
          ok: true,
          status: "cancelled",
          phone: extractPhone(order),
          delivered_credential: order.delivered_credential,
          raw_provider_response: order.raw_provider_response,
        });
      }
      if (!adapter.checkOrderStatus) {
        return jsonRes({ ok: false, error: `Nguồn ${adapter.code} chưa hỗ trợ kiểm tra trạng thái.` }, 400);
      }

      const checkRes = await adapter.checkOrderStatus(providerOrderId);
      if (!checkRes.ok) return jsonRes({ ok: false, error: checkRes.error || "Không thể kiểm tra mã OTP." }, 400);

      const phone = checkRes.phone || extractPhone(order);
      if (checkRes.status === "success" && checkRes.otp) {
        const deliveredCred = `SĐT: ${phone} | Mã OTP: ${checkRes.otp} | Nội dung: ${checkRes.smsContent || ""}`;
        await fetch(`${SUPABASE_URL}/rest/v1/orders?order_code=eq.${encCode}&user_id=eq.${encUser}`, {
          method: "PATCH",
          headers: svcHeaders,
          body: JSON.stringify({
            delivered_credential: deliveredCred,
            raw_provider_response: checkRes.rawResponse,
          }),
        });
        return jsonRes({
          ok: true,
          status: "success",
          phone,
          otp: checkRes.otp,
          smsContent: checkRes.smsContent,
          expiration: checkRes.expiration,
          delivered_credential: deliveredCred,
          raw_provider_response: checkRes.rawResponse,
        });
      }

      if (checkRes.status === "expired" || checkRes.status === "cancelled") {
        const note = checkRes.status === "cancelled" ? "Đã hủy số" : "Hết hạn nhận OTP";
        const deliveredCred = `SĐT: ${phone} (${note})`;
        const patchBody: Record<string, unknown> = {
          delivered_credential: deliveredCred,
          raw_provider_response: checkRes.rawResponse,
        };
        if (checkRes.status === "cancelled") patchBody.status = "cancelled";
        await fetch(`${SUPABASE_URL}/rest/v1/orders?order_code=eq.${encCode}&user_id=eq.${encUser}`, {
          method: "PATCH",
          headers: svcHeaders,
          body: JSON.stringify(patchBody),
        });
        return jsonRes({
          ok: true,
          status: checkRes.status,
          phone,
          otp: null,
          smsContent: null,
          expiration: checkRes.expiration,
          delivered_credential: deliveredCred,
          raw_provider_response: checkRes.rawResponse,
        });
      }

      return jsonRes({
        ok: true,
        status: "pending",
        phone,
        otp: null,
        smsContent: null,
        expiration: checkRes.expiration,
      });
    }

    if (order.status === "cancelled") {
      return jsonRes({
        ok: true,
        status: "cancelled",
        delivered_credential: order.delivered_credential,
        raw_provider_response: order.raw_provider_response,
      });
    }
    const rawOtp = (order.raw_provider_response as Record<string, unknown> | null)?.data as Record<string, unknown> | undefined;
    if (order.status !== "paid" || rawOtp?.otp || /Mã OTP:/i.test(String(order.delivered_credential || ""))) {
      return jsonRes({ ok: false, error: "Chỉ được hủy đơn đang hoạt động và chưa nhận mã OTP." }, 400);
    }

    if (!adapter.cancelOrder) {
      return jsonRes({ ok: false, error: `Nguồn ${adapter.code} chưa hỗ trợ hủy đơn.` }, 400);
    }

    const lockRes = await fetch(
      `${SUPABASE_URL}/rest/v1/orders?order_code=eq.${encCode}&user_id=eq.${encUser}&status=eq.paid`,
      {
        method: "PATCH",
        headers: { ...svcHeaders, Prefer: "return=representation" },
        body: JSON.stringify({ status: "processing" }),
      }
    );
    const lockedRows = lockRes.ok ? await lockRes.json().catch(() => []) : [];
    if (!Array.isArray(lockedRows) || lockedRows.length === 0) {
      return jsonRes({ ok: false, error: "Đơn hàng đang được xử lý hoặc đã hủy trước đó." }, 400);
    }

    const cancelRes = await adapter.cancelOrder(providerOrderId);
    if (!cancelRes.success) {
      await fetch(`${SUPABASE_URL}/rest/v1/orders?order_code=eq.${encCode}&user_id=eq.${encUser}&status=eq.processing`, {
        method: "PATCH",
        headers: svcHeaders,
        body: JSON.stringify({ status: "paid" }),
      });
      return jsonRes({ ok: false, error: mapCancelError(cancelRes.code, cancelRes.error) }, 400);
    }

    const refundAmount = Math.max(0, Math.round(Number(order.amount) || 0));
    let nextBalance: number | undefined;
    if (refundAmount > 0) {
      const refRes = await adjustWalletBalance(SUPABASE_URL, svcHeaders, {
        userId: user.id,
        delta: refundAmount,
        type: "refund",
        ref: orderCode,
        note: `Hoàn tiền hủy số OTP (#${orderCode})`,
      });
      if (!refRes.ok && !refRes.duplicate) {
        await fetch(`${SUPABASE_URL}/rest/v1/orders?order_code=eq.${encCode}&user_id=eq.${encUser}&status=eq.processing`, {
          method: "PATCH",
          headers: svcHeaders,
          body: JSON.stringify({ status: "pending_manual", raw_provider_response: cancelRes.rawResponse }),
        });
        return jsonRes({ ok: false, error: "Đã hủy số nhưng hoàn tiền tạm lỗi, đơn đã chuyển Admin đối soát." }, 500);
      }
      if (refRes.ok) nextBalance = refRes.balance;
    }

    const phone = extractPhone(order);
    const deliveredCred = `SĐT: ${phone} (Đã hủy & hoàn ${formatVnd(refundAmount)} vào ví)`;
    await fetch(`${SUPABASE_URL}/rest/v1/orders?order_code=eq.${encCode}&user_id=eq.${encUser}&status=eq.processing`, {
      method: "PATCH",
      headers: svcHeaders,
      body: JSON.stringify({
        status: "cancelled",
        delivered_credential: deliveredCred,
        raw_provider_response: cancelRes.rawResponse,
      }),
    });

    return jsonRes({
      ok: true,
      status: "cancelled",
      refund: cancelRes.refund,
      refundedAmount: refundAmount,
      balance: nextBalance,
      delivered_credential: deliveredCred,
      raw_provider_response: cancelRes.rawResponse,
    });
  } catch (err) {
    console.error("[otp-action error]", err);
    return jsonRes({ ok: false, error: safeErrorMessage(err) }, 400);
  }
});
