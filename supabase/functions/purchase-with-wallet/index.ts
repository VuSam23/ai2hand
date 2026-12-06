import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { buildCorsHeaders, jsonCorsResponse } from "../_shared/cors.ts";
import { getProviderAdapter } from "../_shared/providers/registry.ts";
import {
  adjustWalletBalance,
  formatVnd,
  generateRandomCode,
  safeErrorMessage,
  sanitizeTelegramText,
  sendTelegramAlert,
  verifySupabaseUser,
} from "../_shared/wallet.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const TELEGRAM_BOT_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const TELEGRAM_CHAT_ID = Deno.env.get("TELEGRAM_CHAT_ID") ?? "";

const alertAdmin = (text: string) => sendTelegramAlert(TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, text);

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
    const trafficSource = String(body.trafficSource || "Wallet").trim().slice(0, 64);

    if (!productId || !contact) return jsonRes({ ok: false, error: "Thiếu thông tin sản phẩm hoặc liên hệ." }, 400);

    const prodRes = await fetch(`${SUPABASE_URL}/rest/v1/products?id=eq.${encodeURIComponent(productId)}&select=*&limit=1`, { headers: svcHeaders });
    const prodRows = prodRes.ok ? await prodRes.json().catch(() => []) : [];
    const product = Array.isArray(prodRows) ? (prodRows[0] as Record<string, unknown> | undefined) : undefined;
    if (!product || product.is_active === false) {
      return jsonRes({ ok: false, error: "Gói sản phẩm không tồn tại hoặc đang tạm ẩn." }, 404);
    }

    const variantKey = `${duration}|${accountType}`;
    const vpRaw = (product.variant_prices && typeof product.variant_prices === "object" ? product.variant_prices : {}) as Record<string, unknown>;
    const vp: Record<string, number> = {};
    for (const [k, v] of Object.entries(vpRaw)) {
      const [d = "1 Tháng", t = "TK cấp sẵn"] = k.split("|");
      const p = Number(v) || 0;
      if (p >= 1000) vp[`${normalizeDurationLabel(d)}|${t.trim()}`] = p;
    }
    const unitPrice = (vp[variantKey] || 0) >= 1000 ? vp[variantKey] : Math.round(Number(product.price) || 0);
    if (unitPrice < 1000) return jsonRes({ ok: false, error: "Biến thể chưa được cấu hình giá hợp lệ." }, 400);

    const isExternalApi = product.fulfillment_type === "external_api";
    const providerConfig = (product.provider_config && typeof product.provider_config === "object" ? product.provider_config : {}) as Record<string, unknown>;
    if (isExternalApi && String(providerConfig.category || "").trim() === "otp") qty = 1;

    let isManual = false;
    let externalUnitCost = 0;
    const providerCode = String(product.provider_code || providerConfig.provider || "hupsms");

    if (isExternalApi) {
      const adapter = getProviderAdapter(providerCode);
      const avail = await adapter.checkAvailability(providerConfig, qty);
      if (!avail.available) return jsonRes({ ok: false, error: avail.reason || "Dịch vụ tạm hết hàng." }, 400);
      externalUnitCost = Math.max(0, Math.round(Number(avail.currentCost ?? providerConfig.cost_price ?? 0)));
    } else {
      const manualRaw = (product.manual_stocks && typeof product.manual_stocks === "object" ? product.manual_stocks : {}) as Record<string, unknown>;
      const manualMap: Record<string, number> = {};
      for (const [k, v] of Object.entries(manualRaw)) {
        const [d = "1 Tháng", t = "TK cấp sẵn"] = k.split("|");
        const q = Math.max(0, Math.round(Number(v) || 0));
        const nk = `${normalizeDurationLabel(d)}|${t.trim()}`;
        if (q > 0) manualMap[nk] = (manualMap[nk] || 0) + q;
      }
      const manualStock = Math.max(0, Math.round(Number(manualMap[variantKey]) || 0));
      let availStock = 0;
      if (accountType === "TK cấp sẵn" || manualStock === 0) {
        const keyRes = await fetch(`${SUPABASE_URL}/rest/v1/inventory_keys?product_id=eq.${encodeURIComponent(productId)}&is_sold=eq.false&select=duration,account_type`, { headers: svcHeaders });
        const keyRows = keyRes.ok ? await keyRes.json() : [];
        availStock = Array.isArray(keyRows)
          ? keyRows.filter((k) => (normalizeDurationLabel(k.duration || "1 Tháng") === duration && (k.account_type || "TK cấp sẵn") === accountType) || k.duration == null || k.account_type == null).length
          : 0;
      }
      const useAutoKeys = accountType === "TK cấp sẵn" && availStock > 0;
      isManual = !useAutoKeys && (manualStock > 0 || accountType === "Dùng chung" || accountType === "Nâng cấp chính chủ");
      if (useAutoKeys && availStock < qty) return jsonRes({ ok: false, error: `Số lượng vượt quá tồn kho (${availStock}).` }, 400);
      if (!useAutoKeys && manualStock > 0 && manualStock < qty) return jsonRes({ ok: false, error: `Số lượng vượt quá suất mở bán (${manualStock}).` }, 400);
      if (!useAutoKeys && manualStock === 0 && availStock < qty) return jsonRes({ ok: false, error: `Số lượng vượt quá tồn kho (${availStock}).` }, 400);
    }

    let promo: Record<string, unknown> | null = null;
    if (voucherCode) {
      const pmRes = await fetch(`${SUPABASE_URL}/rest/v1/promo_codes?code=eq.${encodeURIComponent(voucherCode)}&is_active=eq.true&select=*&limit=1`, { headers: svcHeaders });
      const pmRows = pmRes.ok ? await pmRes.json() : [];
      promo = Array.isArray(pmRows) ? pmRows[0] : null;
      if (!promo) return jsonRes({ ok: false, error: "Mã giảm giá không tồn tại hoặc đã tắt." }, 400);
      if (promo.product_id && promo.product_id !== productId) return jsonRes({ ok: false, error: "Mã giảm giá không áp dụng cho gói này." }, 400);
      if (promo.duration && normalizeDurationLabel(String(promo.duration)) !== duration) return jsonRes({ ok: false, error: "Mã giảm giá không khớp thời hạn." }, 400);
    }

    const totalAmount = Math.max(1000, unitPrice * qty - calcDiscount(promo, unitPrice * qty));
    if (isExternalApi && externalUnitCost > 0 && totalAmount < externalUnitCost * qty) {
      return jsonRes({ ok: false, error: "Giá bán sau giảm thấp hơn giá vốn dịch vụ." }, 400);
    }

    const orderCode = generateRandomCode("ACC");
    const deduct = await adjustWalletBalance(SUPABASE_URL, svcHeaders, {
      userId: user.id,
      delta: -totalAmount,
      type: "purchase",
      ref: orderCode,
      note: `Thanh toán ví: ${String(product.name)}`,
    });
    if (!deduct.ok) return jsonRes({ ok: false, error: deduct.error || "Số dư ví không đủ." }, 400);

    const baseOrder = {
      order_code: orderCode,
      user_id: user.id,
      product_id: product.id,
      product_name: qty > 1 ? `${product.name} (x${qty})` : String(product.name),
      quantity: qty,
      duration,
      account_type: accountType,
      contact,
      amount: totalAmount,
      traffic_source: trafficSource,
      is_manual: isManual,
      order_type: "product",
    };

    if (isExternalApi) {
      const adapter = getProviderAdapter(providerCode);
      const buyRes = await adapter.createOrder(network ? { ...providerConfig, network } : providerConfig, { quantity: qty, network: network || undefined });
      if (buyRes.success) {
        const ins = await fetch(`${SUPABASE_URL}/rest/v1/orders`, {
          method: "POST",
          headers: { ...svcHeaders, Prefer: "return=representation" },
          body: JSON.stringify({ ...baseOrder, status: "paid", provider_order_id: buyRes.providerOrderId ?? null, delivered_credential: buyRes.credential ?? "", raw_provider_response: buyRes.rawResponse ?? null }),
        });
        const rows = ins.ok ? await ins.json() : [];
        await alertAdmin(`[ĐƠN VÍ API THÀNH CÔNG]\nMã đơn: #${orderCode}\nSản phẩm: ${sanitizeTelegramText(product.name, 100)}\nGiá: ${formatVnd(totalAmount)}\nKhách: ${sanitizeTelegramText(contact, 120)}`);
        return jsonRes({ ok: true, data: rows[0] ?? { ...baseOrder, status: "paid", delivered_credential: buyRes.credential }, balance: deduct.balance });
      }
      if (!buyRes.ambiguousError) {
        const refund = await adjustWalletBalance(SUPABASE_URL, svcHeaders, { userId: user.id, delta: totalAmount, type: "refund", ref: orderCode, note: `Hoàn tiền lỗi API (#${orderCode})` });
        return jsonRes({ ok: false, refunded: refund.ok, balance: refund.ok ? refund.balance : deduct.balance, error: buyRes.error || "Lỗi đặt hàng đối tác, đã hoàn tiền về ví." }, 400);
      }
      await fetch(`${SUPABASE_URL}/rest/v1/orders`, { method: "POST", headers: svcHeaders, body: JSON.stringify({ ...baseOrder, is_manual: true, status: "pending_manual", raw_provider_response: buyRes.rawResponse }) });
      await alertAdmin(`[KHẨN CẤP - LỖI VÍ API 500]\nMã đơn: #${orderCode}\nKhách: ${sanitizeTelegramText(contact, 120)}\nTiền ví: ${formatVnd(totalAmount)}`);
      return jsonRes({ ok: false, ambiguousError: true, balance: deduct.balance, error: "Đối tác phản hồi không rõ ràng, đơn đã chuyển Admin kiểm tra." }, 502);
    }

    const insRes = await fetch(`${SUPABASE_URL}/rest/v1/orders`, { method: "POST", headers: svcHeaders, body: JSON.stringify({ ...baseOrder, status: "pending" }) });
    if (!insRes.ok) {
      console.error("[purchase-with-wallet insert error]", await insRes.text().catch(() => ""));
      const refund = await adjustWalletBalance(SUPABASE_URL, svcHeaders, { userId: user.id, delta: totalAmount, type: "refund", ref: orderCode, note: `Hoàn tiền lỗi tạo đơn (#${orderCode})` });
      return jsonRes({ ok: false, balance: refund.ok ? refund.balance : deduct.balance, error: "Không thể tạo đơn hàng lúc này, đã hoàn tiền về ví." }, 400);
    }

    const rpcName = isManual ? "fulfill_manual_order" : "fulfill_order";
    const rpcRes = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${rpcName}`, { method: "POST", headers: svcHeaders, body: JSON.stringify({ p_order_code: orderCode }) });
    if (!rpcRes.ok) {
      await fetch(`${SUPABASE_URL}/rest/v1/orders?order_code=eq.${encodeURIComponent(orderCode)}`, { method: "PATCH", headers: svcHeaders, body: JSON.stringify({ status: "failed" }) });
      const refund = await adjustWalletBalance(SUPABASE_URL, svcHeaders, { userId: user.id, delta: totalAmount, type: "refund", ref: orderCode, note: `Hoàn tiền hết key (#${orderCode})` });
      return jsonRes({ ok: false, refunded: refund.ok, balance: refund.ok ? refund.balance : deduct.balance, error: "Kho vừa hết key, hệ thống đã hoàn tiền vào ví của bạn." }, 400);
    }

    const finalRes = await fetch(`${SUPABASE_URL}/rest/v1/orders?order_code=eq.${encodeURIComponent(orderCode)}&select=*&limit=1`, { headers: svcHeaders });
    const finalRows = finalRes.ok ? await finalRes.json() : [];
    const finalOrder = Array.isArray(finalRows) && finalRows[0] ? finalRows[0] : { ...baseOrder, status: isManual ? "pending_manual" : "paid" };
    await alertAdmin(`[ĐƠN THANH TOÁN VÍ]\nMã đơn: #${orderCode}\nSản phẩm: ${sanitizeTelegramText(baseOrder.product_name, 100)}\nTrạng thái: ${finalOrder.status}\nGiá: ${formatVnd(totalAmount)}\nKhách: ${sanitizeTelegramText(contact, 120)}`);
    return jsonRes({ ok: true, data: finalOrder, balance: deduct.balance });
  } catch (err) {
    console.error("[purchase-with-wallet error]", err);
    return jsonRes({ ok: false, error: safeErrorMessage(err) }, 400);
  }
});

