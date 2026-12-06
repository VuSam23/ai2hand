import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createPayosPaymentLink } from "../_shared/payos.ts";
import { getProviderAdapter } from "../_shared/providers/registry.ts";
import { buildCorsHeaders, isOriginAllowed, jsonCorsResponse } from "../_shared/cors.ts";
import { verifySupabaseUser, generateRandomCode, safeErrorMessage } from "../_shared/wallet.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const PAYOS_CLIENT_ID = Deno.env.get("PAYOS_CLIENT_ID") ?? "";
const PAYOS_API_KEY = Deno.env.get("PAYOS_API_KEY") ?? "";
const PAYOS_CHECKSUM_KEY = Deno.env.get("PAYOS_CHECKSUM_KEY") ?? "";
const PAYOS_RETURN_URL = Deno.env.get("PAYOS_RETURN_URL") ?? "https://ai2hand.id.vn";
const PAYOS_CANCEL_URL = Deno.env.get("PAYOS_CANCEL_URL") ?? "https://ai2hand.id.vn";

const generateOrderCode = () => generateRandomCode("ACC");
const generatePayosOrderCode = () => Number(`${Date.now()}${Math.floor(100 + Math.random() * 900)}`);

function normalizeDurationLabel(raw = "1 Tháng"): string {
  const cleaned = String(raw || "1 Tháng").replace(/\|/g, "-").trim().replace(/\s+/g, " ");
  if (!cleaned) return "1 Tháng";
  return cleaned.split(" ").map((w) => (w ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : "")).join(" ");
}

function calcDiscount(promo: Record<string, unknown> | null, subTotal: number): number {
  if (!promo || subTotal <= 0) return 0;
  const val = Number(promo.discount_value) || 0;
  if (promo.discount_type === "percent") return Math.round((subTotal * Math.min(100, Math.max(0, val))) / 100);
  return Math.min(subTotal, Math.max(0, Math.round(val)));
}

async function createPayosAndInsertOrder(
  req: Request,
  svcHeaders: Record<string, string>,
  orderBody: Record<string, unknown>,
  jsonRes: (body: unknown, status?: number) => Response
) {
  const orderCode = String(orderBody.order_code);
  const payosOrderCode = Number(orderBody.payos_order_code);
  const totalAmount = Number(orderBody.amount);
  const rawOrigin = (req.headers.get("origin") || "").trim().replace(/\/+$/, "");
  const allowedOrigin = isOriginAllowed(req);
  const returnBase = (allowedOrigin ? rawOrigin : PAYOS_RETURN_URL).replace(/\/$/, "");
  const cancelBase = (allowedOrigin ? rawOrigin : PAYOS_CANCEL_URL).replace(/\/$/, "");

  const payosData = await createPayosPaymentLink({
    clientId: PAYOS_CLIENT_ID,
    apiKey: PAYOS_API_KEY,
    checksumKey: PAYOS_CHECKSUM_KEY,
    orderCode: payosOrderCode,
    amount: totalAmount,
    description: orderCode,
    returnUrl: `${returnBase}/?payment=success&order=${orderCode}`,
    cancelUrl: `${cancelBase}/?payment=cancel&order=${orderCode}`,
  });

  const insRes = await fetch(`${SUPABASE_URL}/rest/v1/orders`, {
    method: "POST",
    headers: { ...svcHeaders, Prefer: "return=representation" },
    body: JSON.stringify(orderBody),
  });
  if (!insRes.ok) {
    console.error("[create-order insert error]", await insRes.text().catch(() => ""));
    return jsonRes({ ok: false, error: "Không thể lưu đơn hàng lúc này." }, 400);
  }
  const created = await insRes.json();
  const row = Array.isArray(created) && created[0] ? created[0] : orderBody;
  return jsonRes({
    ok: true,
    data: {
      ...row,
      qrCode: String(payosData.qrCode || ""),
      checkoutUrl: String(payosData.checkoutUrl || ""),
      bin: String(payosData.bin || ""),
      accountNumber: String(payosData.accountNumber || ""),
      accountName: String(payosData.accountName || ""),
      payosDescription: String(payosData.description || orderCode),
    },
  });
}

serve(async (req) => {
  const jsonRes = (body: unknown, status = 200) => jsonCorsResponse(req, body, status);
  if (req.method === "OPTIONS") return new Response("ok", { headers: buildCorsHeaders(req) });
  if (req.method !== "POST") return jsonRes({ ok: false, error: "Method not allowed" }, 405);

  const user = await verifySupabaseUser(SUPABASE_URL, SERVICE_KEY, req.headers.get("authorization") || "");
  if (!user) return jsonRes({ ok: false, error: "Vui lòng đăng nhập lại để tạo đơn hàng." }, 401);
  if (!PAYOS_CLIENT_ID || !PAYOS_API_KEY || !PAYOS_CHECKSUM_KEY) {
    return jsonRes({ ok: false, error: "Hệ thống chưa cấu hình cổng thanh toán payOS." }, 500);
  }

  const svcHeaders = {
    "Content-Type": "application/json",
    apikey: SERVICE_KEY,
    Authorization: `Bearer ${SERVICE_KEY}`,
  };

  try {
    const body = await req.json();
    const orderType = body.orderType === "wallet_topup" ? "wallet_topup" : "product";
    const trafficSource = String(body.trafficSource || "Direct").trim().slice(0, 64);

    const sinceIso = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    const pendingRes = await fetch(
      `${SUPABASE_URL}/rest/v1/orders?user_id=eq.${encodeURIComponent(user.id)}&status=eq.pending&created_at=gte.${encodeURIComponent(sinceIso)}&select=order_code&limit=3`,
      { headers: svcHeaders }
    );
    const pendingRows = pendingRes.ok ? await pendingRes.json().catch(() => []) : [];
    if (Array.isArray(pendingRows) && pendingRows.length >= 3) {
      return jsonRes(
        {
          ok: false,
          error: "Bạn đang có 3 đơn hàng chưa thanh toán. Vui lòng hoàn tất hoặc đợi 15 phút trước khi tạo đơn mới.",
        },
        429
      );
    }

    if (orderType === "wallet_topup") {
      const topupAmount = Number(body.amount);
      if (!Number.isInteger(topupAmount) || topupAmount < 10000 || topupAmount > 50000000) {
        return jsonRes({ ok: false, error: "Số tiền nạp phải là số nguyên từ 10.000đ đến 50.000.000đ." }, 400);
      }
      return await createPayosAndInsertOrder(
        req,
        svcHeaders,
        {
          order_code: generateOrderCode(),
          payos_order_code: generatePayosOrderCode(),
          user_id: user.id,
          product_id: null,
          product_name: `Nạp tiền vào ví (${topupAmount.toLocaleString("vi-VN")}đ)`,
          quantity: 1,
          duration: "Ví nội bộ",
          account_type: "Nạp ví",
          contact: user.email,
          amount: topupAmount,
          traffic_source: trafficSource || "Direct",
          is_manual: false,
          order_type: "wallet_topup",
          status: "pending",
        },
        jsonRes
      );
    }

    const productId = typeof body.productId === "string" ? body.productId.trim().slice(0, 100) : "";
    const rawQty = body.quantity === undefined ? 1 : Number(body.quantity);
    if (!Number.isInteger(rawQty) || rawQty < 1 || rawQty > 50) {
      return jsonRes({ ok: false, error: "Số lượng mua phải là số nguyên từ 1 đến 50." }, 400);
    }
    let qty = rawQty;
    const duration = normalizeDurationLabel(String(body.duration || "1 Tháng").slice(0, 48));
    const accountType = String(body.accountType || "TK cấp sẵn").trim().slice(0, 48);
    const contact = typeof body.contact === "string" ? body.contact.trim().slice(0, 160) : "";
    const network = typeof body.network === "string" ? body.network.trim().slice(0, 32) : "";
    const voucherCode = typeof body.voucherCode === "string" ? body.voucherCode.trim().toUpperCase().slice(0, 32) : "";

    if (!productId || !contact) {
      return jsonRes({ ok: false, error: "Thiếu thông tin gói sản phẩm hoặc liên hệ." }, 400);
    }

    const prodRes = await fetch(
      `${SUPABASE_URL}/rest/v1/products?id=eq.${encodeURIComponent(productId)}&select=*&limit=1`,
      { headers: svcHeaders }
    );
    const prodRows = await prodRes.json();
    const product = Array.isArray(prodRows) ? prodRows[0] : null;
    if (!product || product.is_active === false) {
      return jsonRes({ ok: false, error: "Gói sản phẩm không tồn tại hoặc đang tạm ẩn." }, 404);
    }

    const variantKey = `${duration}|${accountType}`;
    const vpRaw = product.variant_prices && typeof product.variant_prices === "object" ? product.variant_prices : {};
    const vp: Record<string, number> = {};
    for (const [k, v] of Object.entries(vpRaw as Record<string, unknown>)) {
      const [d = "1 Tháng", t = "TK cấp sẵn"] = k.split("|");
      const p = Number(v) || 0;
      if (p >= 1000) vp[`${normalizeDurationLabel(d)}|${t.trim()}`] = p;
    }
    const variantPrice = Number(vp[variantKey] || 0);
    const unitPrice = variantPrice >= 1000 ? variantPrice : Math.round(Number(product.price) || 0);
    if (unitPrice < 1000) {
      return jsonRes({ ok: false, error: "Biến thể sản phẩm chưa được cấu hình giá hợp lệ." }, 400);
    }

    const isExternalApi = product.fulfillment_type === "external_api";
    const providerConfig =
      product.provider_config && typeof product.provider_config === "object" ? product.provider_config : {};
    if (isExternalApi && String(providerConfig.category || "").trim() === "otp") {
      qty = 1;
    }
    let isManual = false;
    let externalUnitCost = 0;

    if (isExternalApi) {
      const providerCode = String(product.provider_code || providerConfig.provider || "hupsms");
      const adapter = getProviderAdapter(providerCode);
      const avail = await adapter.checkAvailability(providerConfig, qty);
      if (!avail.available) {
        return jsonRes({ ok: false, error: avail.reason || "Dịch vụ tạm hết hàng hoặc đang bảo trì." }, 400);
      }
      externalUnitCost = Math.max(0, Math.round(Number(avail.currentCost ?? providerConfig.cost_price ?? 0)));
    } else {
      const manualRaw = product.manual_stocks && typeof product.manual_stocks === "object" ? product.manual_stocks : {};
      const manualMap: Record<string, number> = {};
      for (const [k, v] of Object.entries(manualRaw as Record<string, unknown>)) {
        const [d = "1 Tháng", t = "TK cấp sẵn"] = k.split("|");
        const q = Math.max(0, Math.round(Number(v) || 0));
        const nk = `${normalizeDurationLabel(d)}|${t.trim()}`;
        if (q > 0) manualMap[nk] = (manualMap[nk] || 0) + q;
      }
      const manualStock = Math.max(0, Math.round(Number(manualMap[variantKey]) || 0));
      let availStock = 0;
      if (accountType === "TK cấp sẵn" || manualStock === 0) {
        const keyRes = await fetch(
          `${SUPABASE_URL}/rest/v1/inventory_keys?product_id=eq.${encodeURIComponent(productId)}&is_sold=eq.false&select=duration,account_type`,
          { headers: svcHeaders }
        );
        const keyRows = await keyRes.json();
        availStock = Array.isArray(keyRows)
          ? keyRows.filter(
              (k) =>
                (normalizeDurationLabel(k.duration || "1 Tháng") === duration && (k.account_type || "TK cấp sẵn") === accountType) ||
                k.duration == null ||
                k.account_type == null
            ).length
          : 0;
      }

      const useAutoKeys = accountType === "TK cấp sẵn" && availStock > 0;
      isManual = !useAutoKeys && (manualStock > 0 || accountType === "Dùng chung" || accountType === "Nâng cấp chính chủ");
      if (useAutoKeys && availStock < qty) {
        return jsonRes({ ok: false, error: `Số lượng vượt quá tồn kho (${availStock}).` }, 400);
      }
      if (!useAutoKeys && manualStock > 0 && manualStock < qty) {
        return jsonRes({ ok: false, error: `Số lượng vượt quá suất mở bán (${manualStock}).` }, 400);
      }
      if (!useAutoKeys && manualStock === 0 && availStock < qty) {
        return jsonRes({ ok: false, error: `Số lượng vượt quá tồn kho (${availStock}).` }, 400);
      }
    }

    let promo: Record<string, unknown> | null = null;
    if (voucherCode) {
      const pmRes = await fetch(
        `${SUPABASE_URL}/rest/v1/promo_codes?code=eq.${encodeURIComponent(voucherCode)}&is_active=eq.true&select=*&limit=1`,
        { headers: svcHeaders }
      );
      const pmRows = await pmRes.json();
      promo = Array.isArray(pmRows) ? pmRows[0] : null;
      if (!promo) return jsonRes({ ok: false, error: "Mã giảm giá không tồn tại hoặc đã tắt." }, 400);
      if (promo.product_id && promo.product_id !== productId) {
        return jsonRes({ ok: false, error: "Mã giảm giá không áp dụng cho gói sản phẩm này." }, 400);
      }
      if (promo.duration && normalizeDurationLabel(String(promo.duration)) !== duration) {
        return jsonRes({ ok: false, error: `Mã giảm giá chỉ áp dụng cho thời hạn ${normalizeDurationLabel(String(promo.duration))}.` }, 400);
      }
    }

    const subTotal = unitPrice * qty;
    const totalAmount = Math.max(1000, subTotal - calcDiscount(promo, subTotal));
    if (isExternalApi && externalUnitCost > 0 && totalAmount < externalUnitCost * qty) {
      return jsonRes({ ok: false, error: "Giá bán đơn hàng đang thấp hơn giá vốn dịch vụ đối tác." }, 400);
    }
    return await createPayosAndInsertOrder(
      req,
      svcHeaders,
      {
        order_code: generateOrderCode(),
        payos_order_code: generatePayosOrderCode(),
        user_id: user.id,
        product_id: product.id,
        product_name: qty > 1 ? `${product.name} (x${qty})` : product.name,
        quantity: qty,
        duration,
        account_type: accountType,
        contact,
        amount: totalAmount,
        traffic_source: trafficSource || "Direct",
        is_manual: isManual,
        order_type: "product",
        raw_provider_response: isExternalApi && network ? { requested_network: network } : null,
        status: "pending",
      },
      jsonRes
    );
  } catch (err) {
    console.error("[create-order error]", err);
    return jsonRes({ ok: false, error: safeErrorMessage(err) }, 400);
  }
});
