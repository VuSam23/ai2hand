import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { buildCorsHeaders, jsonCorsResponse } from "../_shared/cors.ts";
import { getProviderAdapter } from "../_shared/providers/registry.ts";
import {
  adjustWalletBalance,
  refundWalletSafe,
  formatVnd,
  safeErrorMessage,
  sanitizeTelegramText,
  sendTelegramAlert,
  verifySupabaseUser,
} from "../_shared/wallet.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const TELEGRAM_BOT_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const TELEGRAM_CHAT_ID = Deno.env.get("TELEGRAM_CHAT_ID") ?? "";
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function generateOrderCode(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let suffix = "";
  for (let i = 0; i < bytes.length; i += 1) suffix += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return `OTP${suffix}`;
}

const isDealerBalanceOrAuthText = (msg: unknown): boolean =>
  /(balance|không\s*đủ\s*tiền|số\s*dư|hạn\s*mức|insufficient|unauthorized|forbidden|api[\s_-]*key|invalid\s*key|bảo\s*trì)/i.test(String(msg ?? ""));

const isOutOfStockErrorText = (msg: unknown): boolean =>
  /(hết\s*số|hết\s*sim|không\s*có\s*số|no\s*number|out\s*of\s*stock|no\s*available|available\s*[:=]?\s*0)/i.test(String(msg ?? ""));

async function markProductOutOfStock(svcHeaders: Record<string, string>, productId: string): Promise<string> {
  const until = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  try {
    await fetch(`${SUPABASE_URL}/rest/v1/products?id=eq.${encodeURIComponent(productId)}`, {
      method: "PATCH",
      headers: svcHeaders,
      body: JSON.stringify({ out_of_stock_until: until }),
    });
  } catch (err) {
    console.warn("[rent-otp-wallet markProductOutOfStock]", err);
  }
  return until;
}

function resolveOtpUnitPrice(product: Record<string, unknown>): number {
  const vpRaw = product.variant_prices && typeof product.variant_prices === "object"
    ? (product.variant_prices as Record<string, unknown>)
    : {};
  const validPrices = Object.values(vpRaw).map((v) => Math.round(Number(v) || 0)).filter((p) => p >= 1000);
  return validPrices.length > 0 ? Math.min(...validPrices) : Math.round(Number(product.price) || 0);
}

serve(async (req) => {
  const jsonRes = (body: unknown, status = 200) => jsonCorsResponse(req, body, status);
  if (req.method === "OPTIONS") return new Response("ok", { headers: buildCorsHeaders(req) });
  if (req.method !== "POST") return jsonRes({ ok: false, error: "Method not allowed" }, 405);

  const user = await verifySupabaseUser(SUPABASE_URL, SERVICE_KEY, req.headers.get("authorization") || "");
  if (!user) return jsonRes({ ok: false, error: "Vui lòng đăng nhập để thuê số OTP." }, 401);

  const svcHeaders = {
    "Content-Type": "application/json",
    apikey: SERVICE_KEY,
    Authorization: `Bearer ${SERVICE_KEY}`,
  };

  try {
    const body = await req.json().catch(() => ({}));
    const productId = typeof body.productId === "string" ? body.productId.trim().slice(0, 100) : "";
    const network = typeof body.network === "string" ? body.network.trim().slice(0, 32) : "";
    const prefix = typeof body.prefix === "string" ? body.prefix.trim().slice(0, 16) : "";
    const rawReRent = body.reRentPhone === undefined || body.reRentPhone === null ? "" : (typeof body.reRentPhone === "string" ? body.reRentPhone.trim() : "INVALID");
    const userNote = typeof body.userNote === "string" ? body.userNote.trim().slice(0, 200) : "";
    const reRentDigits = rawReRent.replace(/\D/g, "");
    if (rawReRent && (/[a-zA-Z]/.test(rawReRent) || reRentDigits.length < 9 || reRentDigits.length > 11)) {
      return jsonRes({ ok: false, error: "Số điện thoại thuê lại phải gồm 9–11 chữ số hợp lệ." }, 400);
    }
    if (!productId) return jsonRes({ ok: false, error: "Thiếu productId dịch vụ OTP." }, 400);

    const prodRes = await fetch(
      `${SUPABASE_URL}/rest/v1/products?id=eq.${encodeURIComponent(productId)}&select=*&limit=1`,
      { headers: svcHeaders }
    );
    const prodRows = prodRes.ok ? await prodRes.json().catch(() => []) : [];
    const product = Array.isArray(prodRows) ? (prodRows[0] as Record<string, unknown> | undefined) : undefined;
    if (!product || product.is_active === false) {
      return jsonRes({ ok: false, error: "Dịch vụ OTP không tồn tại hoặc đang tạm ẩn." }, 404);
    }

    const baseCfg = (product.provider_config && typeof product.provider_config === "object"
      ? product.provider_config
      : {}) as Record<string, unknown>;
    if (product.fulfillment_type !== "external_api" || String(baseCfg.category || "").trim() !== "otp") {
      return jsonRes({ ok: false, error: "Sản phẩm này không thuộc loại thuê số OTP." }, 400);
    }

    const unitPrice = resolveOtpUnitPrice(product);
    if (unitPrice < 1000) return jsonRes({ ok: false, error: "Dịch vụ chưa cấu hình giá bán hợp lệ." }, 400);

    const resolvedServiceId = baseCfg.serviceId ?? product.external_service_id;
    const cfg = {
      ...baseCfg,
      ...(resolvedServiceId !== undefined && resolvedServiceId !== null && String(resolvedServiceId).trim() !== "" ? { serviceId: resolvedServiceId } : {}),
      ...(network ? { network } : {}),
      ...(prefix ? { prefix } : {}),
    };
    const adapter = getProviderAdapter(String(product.provider_code || baseCfg.provider || "hupsms"));

    const avail = await adapter.checkAvailability(cfg, 1);
    if (!avail.available) {
      console.error("[rent-otp-wallet] HupSMS raw response (availability):", JSON.stringify({ productId: product.id, serviceId: cfg.serviceId, reason: avail.reason, outOfStock: avail.outOfStock }));
      const dealerErr = isDealerBalanceOrAuthText(avail.reason);
      const isOos = !reRentDigits && !dealerErr && Boolean(avail.outOfStock || isOutOfStockErrorText(avail.reason));
      const outOfStockUntil = isOos ? await markProductOutOfStock(svcHeaders, String(product.id)) : undefined;
      const errMsg = dealerErr
        ? "Hệ thống đối tác đang bảo trì hoặc tạm gián đoạn cấp số, vui lòng thử lại sau ít phút."
        : (avail.reason || "Dịch vụ tạm hết số, vui lòng thử lại sau.");
      return jsonRes(
        {
          ok: false,
          outOfStock: isOos,
          ...(isOos ? { outOfStockUntil } : {}),
          message: errMsg,
          error: errMsg,
        },
        400
      );
    }
    const cost = Math.max(0, Math.round(Number(avail.currentCost ?? baseCfg.cost_price ?? 0)));
    if (cost > 0 && unitPrice < cost) {
      return jsonRes({ ok: false, error: "Giá bán hiện thấp hơn giá vốn dịch vụ đối tác." }, 400);
    }

    const orderCode = generateOrderCode();
    const deduct = await adjustWalletBalance(SUPABASE_URL, svcHeaders, {
      userId: user.id,
      delta: -unitPrice,
      type: "purchase",
      ref: `rent:${orderCode}`,
      note: `${reRentDigits ? "Thuê lại OTP" : "Thuê OTP"}: ${String(product.name || productId)}`,
    });
    if (!deduct.ok) {
      return jsonRes({ ok: false, error: deduct.error || "Số dư ví không đủ. Vui lòng nạp thêm tiền." }, 400);
    }

    const buyRes = await adapter.createOrder(cfg, {
      quantity: 1,
      network,
      prefix,
      ...(reRentDigits ? { reRentPhone: reRentDigits } : {}),
    });
    if (buyRes.success) {
      const phone = String(buyRes.phone || "").trim();
      const orderBody: Record<string, unknown> = {
        order_code: orderCode,
        user_id: user.id,
        product_id: product.id,
        product_name: String(product.name || "Thuê SIM OTP"),
        quantity: 1,
        duration: "OTP",
        account_type: network || "Ngẫu nhiên",
        contact: user.email,
        amount: unitPrice,
        traffic_source: "Wallet",
        is_manual: false,
        order_type: "product",
        status: "paid",
        provider_order_id: buyRes.providerOrderId ?? null,
        delivered_credential: buyRes.credential ?? (phone ? `SĐT: ${phone} (Đang chờ mã OTP...)` : ""),
        raw_provider_response: buyRes.rawResponse ?? null,
        ...(userNote ? { user_note: userNote } : {}),
      };
      const tryInsert = (payload: Record<string, unknown>) =>
        fetch(`${SUPABASE_URL}/rest/v1/orders`, { method: "POST", headers: { ...svcHeaders, Prefer: "return=representation" }, body: JSON.stringify(payload) });

      let insRes = await tryInsert(orderBody);
      if (!insRes.ok) {
        const firstErr = await insRes.text().catch(() => "");
        console.error("[rent-otp-wallet insert error 1]", firstErr);
        const fallbackBody = { ...orderBody };
        if (/user_note/i.test(firstErr)) delete fallbackBody.user_note;
        insRes = await tryInsert(fallbackBody);
      }
      if (!insRes.ok) {
        const secondErr = await insRes.text().catch(() => "");
        console.error("[CRITICAL rent-otp-wallet insert failed after retry]", secondErr);
        await sendTelegramAlert(TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, `[LỖI LƯU ĐƠN OTP]\nMã: #${orderCode}\nSĐT: ${phone}\nProvider ID: ${buyRes.providerOrderId ?? "—"}`);
        return jsonRes({
          ok: true,
          orderInsertFailed: true,
          order: { ...orderBody, created_at: new Date().toISOString() },
          data: { ...orderBody, created_at: new Date().toISOString() },
          phone,
          providerOrderId: buyRes.providerOrderId ?? null,
          balance: deduct.balance,
          warning: `Đã cấp SĐT ${phone || orderCode} nhưng lưu DB chậm, hệ thống vẫn hiển thị phiên này.`,
        });
      }
      const created = await insRes.json().catch(() => []);
      const finalOrder = Array.isArray(created) && created[0] ? created[0] : { ...orderBody, created_at: new Date().toISOString() };
      return jsonRes({ ok: true, order: finalOrder, data: finalOrder, phone, balance: deduct.balance });
    }

    if (!buyRes.ambiguousError) {
      console.error("[rent-otp-wallet] HupSMS raw response:", JSON.stringify({ productId: product.id, serviceId: cfg.serviceId, network, rawResponse: buyRes.rawResponse, error: buyRes.error }));
      const refund = await refundWalletSafe(SUPABASE_URL, svcHeaders, {
        userId: user.id,
        amount: unitPrice,
        ref: `refund:${orderCode}`,
        note: `Hoàn tiền thuê OTP lỗi (#${orderCode})`,
      });
      if (!refund.ok) {
        await sendTelegramAlert(TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, `[KHẨN CẤP - LỖI HOÀN TIỀN VÍ]\nMã: #${orderCode}\nUser: ${sanitizeTelegramText(user.email, 120)}\nSố tiền: ${formatVnd(unitPrice)}`);
      }
      const dealerErr = isDealerBalanceOrAuthText(buyRes.error) || isDealerBalanceOrAuthText(JSON.stringify(buyRes.rawResponse ?? ""));
      const isOos = !reRentDigits && !dealerErr && Boolean(buyRes.outOfStock || isOutOfStockErrorText(buyRes.error));
      const outOfStockUntil = isOos ? await markProductOutOfStock(svcHeaders, String(product.id)) : undefined;
      const errMsg = dealerErr
        ? "Hệ thống đối tác đang bảo trì hoặc tạm gián đoạn cấp số, vui lòng thử lại sau ít phút (đã hoàn tiền ví)."
        : isOos
        ? "Dịch vụ này tạm hết số, vui lòng chọn server khác (hệ thống đã hoàn tiền vào ví)."
        : (buyRes.error || "Không thể thuê số lúc này, hệ thống đã hoàn tiền vào ví.");
      return jsonRes(
        {
          ok: false,
          refunded: refund.ok,
          balance: refund.ok ? refund.balance : deduct.balance,
          outOfStock: isOos,
          ...(isOos ? { outOfStockUntil } : {}),
          message: errMsg,
          error: errMsg,
        },
        400
      );
    }

    await fetch(`${SUPABASE_URL}/rest/v1/orders`, {
      method: "POST",
      headers: svcHeaders,
      body: JSON.stringify({
        order_code: orderCode,
        user_id: user.id,
        product_id: product.id,
        product_name: String(product.name || "Thuê SIM OTP"),
        quantity: 1,
        duration: "OTP",
        account_type: network || "Ngẫu nhiên",
        contact: user.email,
        amount: unitPrice,
        traffic_source: "Wallet",
        is_manual: true,
        order_type: "product",
        status: "pending_manual",
        delivered_credential: "Đang đối soát lỗi từ nhà cung cấp",
        raw_provider_response: buyRes.rawResponse ?? { error: buyRes.error },
        ...(userNote ? { user_note: userNote } : {}),
      }),
    });
    await sendTelegramAlert(
      TELEGRAM_BOT_TOKEN,
      TELEGRAM_CHAT_ID,
      `[KHẨN CẤP - LỖI THUÊ OTP VÍ 500/INTERNAL]\nMã đơn: #${orderCode}\nUser: ${sanitizeTelegramText(user.email, 120)}\nSố tiền đã trừ ví: ${formatVnd(unitPrice)}\nLỗi: ${sanitizeTelegramText(buyRes.error, 220)}`
    );
    return jsonRes(
      {
        ok: false,
        ambiguousError: true,
        orderCode,
        balance: deduct.balance,
        error: "Máy chủ đối tác phản hồi không rõ ràng. Đơn đã được chuyển Admin kiểm tra và hoàn tiền nếu cần.",
      },
      502
    );
  } catch (err) {
    console.error("[rent-otp-wallet error]", err);
    return jsonRes({ ok: false, error: safeErrorMessage(err) }, 400);
  }
});

