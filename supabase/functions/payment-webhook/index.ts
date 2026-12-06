import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { verifyPayosWebhookSignature } from "../_shared/payos.ts";
import { getProviderAdapter } from "../_shared/providers/registry.ts";
import { adjustWalletBalance, formatVnd, safeErrorMessage, sanitizeTelegramText, sendTelegramAlert } from "../_shared/wallet.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const PAYOS_CHECKSUM_KEY = Deno.env.get("PAYOS_CHECKSUM_KEY") ?? "";
const TELEGRAM_BOT_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const TELEGRAM_CHAT_ID = Deno.env.get("TELEGRAM_CHAT_ID") ?? "";

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const alertAdmin = (text: string) => sendTelegramAlert(TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, text);

serve(async (req) => {
  if (req.method !== "POST") return jsonRes({ ok: false, error: "Method not allowed" }, 405);

  try {
    const body = await req.json().catch(() => ({}));
    const data = body?.data && typeof body.data === "object" ? (body.data as Record<string, unknown>) : null;

    // 1. Hỗ trợ ping kiểm tra kết nối từ Dashboard payOS
    if (data && Number(data.orderCode) === 123 && !body?.signature) {
      return jsonRes({ success: true }, 200);
    }
    if (!data) {
      return jsonRes({ ok: false, error: "Invalid webhook payload" }, 400);
    }

    // 2. Xác thực chữ ký HMAC-SHA256 từ payOS trước mọi xử lý giao dịch
    const validSig = await verifyPayosWebhookSignature(data, String(body?.signature || ""), PAYOS_CHECKSUM_KEY);
    if (!validSig) {
      return jsonRes({ ok: false, error: "Invalid payOS signature" }, 401);
    }

    if (String(body?.code || "") !== "00" || String(data.code || "") !== "00") {
      return jsonRes({ success: true, skipped: "Transaction not completed" }, 200);
    }

    const payosOrderCode = Number(data.orderCode);
    const amount = Number(data.amount || 0);
    if (!Number.isFinite(payosOrderCode) || payosOrderCode <= 1000 || amount <= 0) {
      return jsonRes({ success: true, skipped: "Invalid orderCode or amount" }, 200);
    }

    const headers = {
      "Content-Type": "application/json",
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
    };

    // 3. Tra cứu đơn theo payos_order_code
    const orderRes = await fetch(
      `${SUPABASE_URL}/rest/v1/orders?payos_order_code=eq.${encodeURIComponent(String(payosOrderCode))}&select=*&limit=1`,
      { headers }
    );
    const orders = await orderRes.json();
    const order = Array.isArray(orders) ? orders[0] : null;

    if (!order) return jsonRes({ success: true, skipped: "Order not found" }, 200);
    if (order.status === "paid") return jsonRes({ success: true, status: "already_paid" }, 200);
    if (order.status !== "pending") return jsonRes({ success: true, skipped: "Order not pending" }, 200);
    if (Math.round(amount) < Math.round(Number(order.amount))) return jsonRes({ success: true, skipped: "Insufficient amount" }, 200);

    // 4. Atomic lock: chuyển pending -> processing để chống mua đúp khi webhook gửi trùng
    const encOrderCode = encodeURIComponent(String(order.order_code));
    const lockRes = await fetch(`${SUPABASE_URL}/rest/v1/orders?order_code=eq.${encOrderCode}&status=eq.pending`, {
      method: "PATCH",
      headers: { ...headers, Prefer: "return=representation" },
      body: JSON.stringify({ status: "processing" }),
    });
    if (!lockRes.ok) {
      console.error("[payment-webhook lock error]", await lockRes.text().catch(() => ""));
      return jsonRes({ ok: false, error: "Unable to lock order" }, 500);
    }
    const lockedRows = await lockRes.json().catch(() => []);
    if (!Array.isArray(lockedRows) || lockedRows.length === 0) {
      return jsonRes({ success: true, skipped: "Order already locked or processed" }, 200);
    }

    const safeCode = sanitizeTelegramText(order.order_code, 40);
    const safeProd = sanitizeTelegramText(order.product_name || order.product_id, 120);
    const safeDur = sanitizeTelegramText(order.duration || "1 Tháng", 40);
    const safeType = sanitizeTelegramText(order.account_type || "TK cấp sẵn", 50);
    const safeSrc = sanitizeTelegramText(order.traffic_source || "Direct", 64);
    const safeContact = sanitizeTelegramText(order.contact, 120);

    // 4B. Đơn nạp tiền vào ví (wallet_topup)
    if (order.order_type === "wallet_topup") {
      if (!order.user_id) {
        await fetch(`${SUPABASE_URL}/rest/v1/orders?order_code=eq.${encOrderCode}`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ status: "pending_manual" }),
        });
        return jsonRes({ success: true, status: "pending_manual", orderCode: order.order_code }, 200);
      }
      const creditDelta = Math.round(Number(order.amount) || 0);
      const payosRef = sanitizeTelegramText(data.reference || "", 64);
      const topup = await adjustWalletBalance(SUPABASE_URL, headers, {
        userId: String(order.user_id),
        delta: creditDelta,
        type: "topup",
        ref: String(order.order_code),
        note: `Nạp tiền ví qua payOS (#${order.order_code}${payosRef && payosRef !== "Không rõ" ? ` • ${payosRef}` : ""})`,
      });
      if (topup.ok || topup.duplicate) {
        await fetch(`${SUPABASE_URL}/rest/v1/orders?order_code=eq.${encOrderCode}`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ status: "paid", delivered_credential: `Đã nạp ${formatVnd(creditDelta)} vào ví` }),
        });
        if (topup.ok) {
          await alertAdmin(`[NẠP VÍ THÀNH CÔNG]\nMã đơn: #${safeCode}\nUser: ${safeContact}\nSố tiền nạp: ${formatVnd(creditDelta)}\nSố dư mới: ${formatVnd(topup.balance || 0)}`);
        }
        return jsonRes({ success: true, orderCode: order.order_code, topup: true, balance: topup.balance }, 200);
      }
      await fetch(`${SUPABASE_URL}/rest/v1/orders?order_code=eq.${encOrderCode}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ status: "pending_manual" }),
      });
      await alertAdmin(`[KHẨN CẤP - LỖI NẠP VÍ]\nMã đơn: #${safeCode}\nUser: ${safeContact}\nSố tiền: ${formatVnd(creditDelta)}\nLỗi: ${sanitizeTelegramText(topup.error, 220)}`);
      return jsonRes({ success: true, status: "pending_manual", orderCode: order.order_code }, 200);
    }

    // 5. Đơn cấp thủ công: chuyển pending_manual, trừ manual_stocks & báo Telegram Admin
    if (order.is_manual) {
      const manualRes = await fetch(`${SUPABASE_URL}/rest/v1/rpc/fulfill_manual_order`, {
        method: "POST",
        headers,
        body: JSON.stringify({ p_order_code: order.order_code }),
      });
      if (!manualRes.ok) {
        return jsonRes({ ok: false, error: await manualRes.text() }, 500);
      }
      const newlyMarked = await manualRes.json().catch(() => false);
      if (newlyMarked === true) {
        const isShared = String(order.account_type || "").toLowerCase().includes("dùng chung");
        const headerTitle = isShared
          ? "[ĐƠN DÙNG CHUNG (ADD FAMILY) - ĐÃ THANH TOÁN]"
          : "[ĐƠN CẤP THỦ CÔNG - ĐÃ THANH TOÁN]";
        const contactLine = isShared
          ? `Gmail khách cần add vào Family: ${safeContact}`
          : `Email / Zalo khách nhận: ${safeContact}`;
        await alertAdmin(
          `${headerTitle}\n` +
            `Mã đơn: #${safeCode}\n` +
            `Sản phẩm: ${safeProd}\n` +
            `Biến thể: ${safeDur} • ${safeType} (x${order.quantity || 1})\n` +
            `Đã nhận: ${formatVnd(amount)}\n` +
            `Nguồn: ${safeSrc}\n` +
            contactLine
        );
      }
      return jsonRes({ success: true, status: "pending_manual", orderCode: order.order_code }, 200);
    }

    // 6. Kiểm tra nguồn giao hàng của sản phẩm (local_stock vs external_api)
    const prodRes = await fetch(
      `${SUPABASE_URL}/rest/v1/products?id=eq.${encodeURIComponent(String(order.product_id))}&select=fulfillment_type,provider_code,provider_config&limit=1`,
      { headers }
    );
    const prodRows = prodRes.ok ? await prodRes.json().catch(() => []) : [];
    const product = Array.isArray(prodRows) ? prodRows[0] : null;

    if (product?.fulfillment_type === "external_api") {
      const reqNet = String((order.raw_provider_response as Record<string, unknown> | null)?.requested_network || "").trim();
      const baseCfg = (product.provider_config && typeof product.provider_config === "object" ? product.provider_config : {}) as Record<string, unknown>;
      const adapter = getProviderAdapter(String(product.provider_code || baseCfg.provider || "hupsms"));
      const buyRes = await adapter.createOrder(reqNet ? { ...baseCfg, network: reqNet } : baseCfg, {
        quantity: Math.max(1, Number(order.quantity) || 1),
        network: reqNet || undefined,
      });

      if (buyRes.success) {
        const updRes = await fetch(`${SUPABASE_URL}/rest/v1/orders?order_code=eq.${encOrderCode}`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({
            status: "paid",
            delivered_credential: buyRes.credential ?? "",
            provider_order_id: buyRes.providerOrderId ?? null,
            raw_provider_response: buyRes.rawResponse ?? null,
          }),
        });
        if (updRes.ok) {
          await alertAdmin(
            `[ĐƠN HÀNG API ĐỐI TÁC THÀNH CÔNG]\n` +
              `Mã đơn: #${safeCode}\n` +
              `Sản phẩm: ${safeProd}\n` +
              `Biến thể: ${safeDur} • ${safeType} (x${order.quantity || 1})\n` +
              `Đã nhận: ${formatVnd(amount)}\n` +
              `Mã ĐT: ${sanitizeTelegramText(buyRes.providerOrderId || "N/A", 60)}\n` +
              `Khách nhận: ${safeContact}`
          );
          return jsonRes({ success: true, orderCode: order.order_code, delivered: true, providerOrderId: buyRes.providerOrderId }, 200);
        }
        buyRes.error = `Lưu đơn thất bại sau khi mua đối tác: ${await updRes.text()}`;
      }

      await fetch(`${SUPABASE_URL}/rest/v1/orders?order_code=eq.${encOrderCode}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          status: "pending_manual",
          provider_order_id: buyRes.providerOrderId ?? null,
          raw_provider_response: buyRes.rawResponse ?? { error: buyRes.error || "Unknown provider error" },
        }),
      });
      const warnLine = buyRes.ambiguousError
        ? "CẢNH BÁO: Lỗi 500/INTERNAL_ERROR — tiền nguồn có thể đã bị trừ, KHÔNG tự động mua lại!\n"
        : "";
      await alertAdmin(
        `[KHẨN CẤP - LỖI MUA API ĐỐI TÁC]\n` +
          warnLine +
          `Mã đơn: #${safeCode}\n` +
          `Sản phẩm: ${safeProd}\n` +
          `Khách đã chuyển: ${formatVnd(amount)}\n` +
          `Liên hệ: ${safeContact}\n` +
          `Trạng thái đã chuyển: pending_manual\n` +
          `Chi tiết lỗi: ${sanitizeTelegramText(buyRes.error, 220)}`
      );
      return jsonRes({ success: true, status: "pending_manual", orderCode: order.order_code }, 200);
    }

    // 7. Nguồn kho nội bộ (local_stock): rút key tự động & hoàn tất đơn hàng
    const rpcRes = await fetch(`${SUPABASE_URL}/rest/v1/rpc/fulfill_order`, {
      method: "POST",
      headers,
      body: JSON.stringify({ p_order_code: order.order_code }),
    });

    if (!rpcRes.ok) {
      const errText = sanitizeTelegramText(await rpcRes.text(), 220);
      const markRes = await fetch(
        `${SUPABASE_URL}/rest/v1/orders?order_code=eq.${encOrderCode}&status=in.(pending,processing)`,
        {
          method: "PATCH",
          headers: { ...headers, Prefer: "return=representation" },
          body: JSON.stringify({ status: "pending_manual" }),
        }
      );
      const markedRows = markRes.ok ? await markRes.json().catch(() => []) : [];
      if (Array.isArray(markedRows) && markedRows.length > 0) {
        await alertAdmin(
          `[KHẨN CẤP - LỖI CẤP KEY]\n` +
            `Mã đơn: #${safeCode}\n` +
            `Sản phẩm: ${safeProd}\n` +
            `Khách đã chuyển: ${formatVnd(amount)}\n` +
            `Liên hệ: ${safeContact}\n` +
            `Trạng thái đã chuyển: pending_manual\n` +
            `Chi tiết lỗi: ${errText}`
        );
      }
      return jsonRes({ success: true, status: "pending_manual", orderCode: order.order_code }, 200);
    }

    const credential = await rpcRes.json();
    await alertAdmin(
      `[ĐƠN HÀNG MỚI THÀNH CÔNG]\n` +
        `Mã đơn: #${safeCode}\n` +
        `Sản phẩm: ${safeProd}\n` +
        `Biến thể: ${safeDur} • ${safeType} (x${order.quantity || 1})\n` +
        `Đã nhận: ${formatVnd(amount)}\n` +
        `Nguồn: ${safeSrc}\n` +
        `Khách nhận: ${safeContact}`
    );
    return jsonRes({ success: true, orderCode: order.order_code, delivered: Boolean(credential) }, 200);
  } catch (err) {
    console.error("[payment-webhook error]", err);
    return jsonRes({ ok: false, error: safeErrorMessage(err) }, 400);
  }
});
