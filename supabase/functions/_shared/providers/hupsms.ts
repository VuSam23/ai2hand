import type {
  AvailabilityResult,
  CancelResult,
  NormalizedService,
  OrderStatusResult,
  ProviderAdapter,
  ProviderConfig,
  PurchaseParams,
  PurchaseResult,
} from "./types.ts";

const HUPSMS_BASE_URL = "https://hupsms.com/api/v1";

const getApiKey = (): string => (Deno.env.get("HUPSMS_API_KEY") ?? "").trim();

const redactSecret = (msg: unknown, secret: string): string => {
  const text = String(msg ?? "");
  return secret ? text.replaceAll(secret, "[REDACTED]") : text;
};

async function fetchHupsmsJson(
  pathWithQuery: string,
  apiKey: string,
  timeoutMs = 10000
): Promise<{ status: number; ok: boolean; rawText: string; json: Record<string, unknown> | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${HUPSMS_BASE_URL}${pathWithQuery}`, { method: "GET", signal: controller.signal });
    const rawText = await res.text();
    let json: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(rawText);
      if (parsed && typeof parsed === "object") json = parsed as Record<string, unknown>;
    } catch {
      json = null;
    }
    return { status: res.status, ok: res.ok, rawText, json };
  } catch (err) {
    throw new Error(redactSecret(err, apiKey));
  } finally {
    clearTimeout(timer);
  }
}

function parseStockCountField(s: Record<string, unknown>): number | null {
  const raw = s.count ?? s.quantity ?? s.available ?? s.total;
  if (raw === undefined || raw === null || raw === "") return null;
  const num = Number(raw);
  return Number.isFinite(num) ? Math.max(0, Math.round(num)) : null;
}

const INVALID_OTP_CODES = new Set([
  "CANCEL_NOT_SUPPORTED", "NO_SMS", "WAITING", "PENDING", "EXPIRED", "TIMEOUT",
  "CANCELLED", "CANCELED", "ERROR", "FAILED", "SUCCESS", "NULL", "UNDEFINED",
]);

function sanitizeOtpCode(raw: unknown): string {
  const val = String(raw ?? "").trim();
  if (!val) return "";
  const upper = val.toUpperCase();
  return INVALID_OTP_CODES.has(upper) || upper.includes("NOT_SUPPORTED") || upper.includes("ERROR") ? "" : val;
}

function isOutOfStockText(msg: unknown): boolean {
  return /(hết\s*số|hết\s*sim|không\s*có\s*số|no\s*number|out\s*of\s*stock|no\s*available|available\s*[:=]?\s*0)/i.test(String(msg ?? ""));
}

function isDealerAuthOrBalanceText(msg: unknown): boolean {
  return /(balance|không\s*đủ\s*tiền|số\s*dư|hạn\s*mức|insufficient|unauthorized|forbidden|api[\s_-]*key|invalid\s*key|token|bảo\s*trì)/i.test(String(msg ?? ""));
}

function mapServiceRows(rows: unknown, category: string): NormalizedService[] {
  if (!Array.isArray(rows)) return [];
  return rows.map((item) => {
    const s = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    return {
      providerCode: "hupsms",
      serviceId: String(s.id ?? s.serviceId ?? "").trim(),
      name: String(s.name ?? s.serviceName ?? `Service ${s.id ?? ""}`).trim(),
      category,
      costPrice: Math.round(Number(s.price ?? 0)),
      server: s.server !== undefined && s.server !== null ? String(s.server) : undefined,
      stockCount: parseStockCountField(s),
      raw: s,
    };
  }).filter((s) => s.serviceId !== "");
}

function normalizeVnPhone(raw = ""): string {
  const digits = String(raw || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("84") && digits.length >= 11) return `0${digits.slice(2)}`;
  if (!digits.startsWith("0") && digits.length === 9) return `0${digits}`;
  return digits;
}

export const hupsmsAdapter: ProviderAdapter = {
  code: "hupsms",

  async fetchCatalog(): Promise<NormalizedService[]> {
    const apiKey = getApiKey();
    if (!apiKey) throw new Error("Hệ thống chưa cấu hình HUPSMS_API_KEY.");
    const encKey = encodeURIComponent(apiKey);
    const [otpRes, vipRes] = await Promise.allSettled([
      fetchHupsmsJson(`/services?api_key=${encKey}`, apiKey, 10000),
      fetchHupsmsJson(`/vip-proxy/services?api_key=${encKey}`, apiKey, 10000),
    ]);
    const list: NormalizedService[] = [];
    if (otpRes.status === "fulfilled" && otpRes.value.ok && otpRes.value.json?.success !== false) {
      list.push(...mapServiceRows(otpRes.value.json?.data, "otp"));
    }
    if (vipRes.status === "fulfilled" && vipRes.value.ok && vipRes.value.json?.success !== false) {
      list.push(...mapServiceRows(vipRes.value.json?.data, "vip-proxy"));
    }
    return list;
  },

  async checkAvailability(config: ProviderConfig, quantity = 1): Promise<AvailabilityResult> {
    const apiKey = getApiKey();
    if (!apiKey) return { available: false, reason: "Hệ thống chưa cấu hình HUPSMS_API_KEY." };
    const category = String(config?.category || "otp").trim();
    const serviceId = config?.serviceId;
    if ((category !== "otp" && category !== "vip-proxy") || serviceId === undefined || serviceId === null || String(serviceId).trim() === "") {
      return { available: false, reason: "Cấu hình dịch vụ đối tác không hợp lệ." };
    }
    const encKey = encodeURIComponent(apiKey);
    const svcPath = category === "vip-proxy" ? `/vip-proxy/services?api_key=${encKey}` : `/services?api_key=${encKey}`;

    try {
      const [balRes, svcRes] = await Promise.all([
        fetchHupsmsJson(`/balance?api_key=${encKey}`, apiKey, 8000),
        fetchHupsmsJson(svcPath, apiKey, 8000),
      ]);
      if (!balRes.ok || balRes.json?.success === false || !svcRes.ok || svcRes.json?.success === false) {
        console.error("[hupsms checkAvailability error]", JSON.stringify({ balStatus: balRes.status, balJson: balRes.json, svcStatus: svcRes.status, svcJson: svcRes.json }));
        return { available: false, outOfStock: false, reason: "Hệ thống đối tác đang bảo trì hoặc tạm gián đoạn cấp số, vui lòng thử lại sau ít phút." };
      }
      const balData = (balRes.json?.data && typeof balRes.json.data === "object" ? balRes.json.data : balRes.json) as Record<string, unknown>;
      const balance = Number(balData?.balance ?? NaN);
      const services = Array.isArray(svcRes.json?.data) ? (svcRes.json.data as Record<string, unknown>[]) : [];
      const matched = services.find((s) => String(s.id ?? s.serviceId ?? "").trim() === String(serviceId).trim());
      if (!matched) {
        console.error("[hupsms checkAvailability] serviceId not matched:", String(serviceId), "totalServices:", services.length);
        return { available: false, outOfStock: false, reason: "Dịch vụ tạm gián đoạn hoặc chưa đồng bộ với đối tác, vui lòng chọn server khác." };
      }
      const stockCount = parseStockCountField(matched);
      if (stockCount === 0) return { available: false, outOfStock: true, reason: "Dịch vụ này tạm hết số, vui lòng chọn server khác." };

      const currentCost = Math.round(Number(config.cost_price || matched.price || 0));
      const neededBalance = currentCost * Math.max(1, Math.round(Number(quantity) || 1));
      if (!Number.isFinite(balance) || balance < neededBalance) {
        console.error("[hupsms checkAvailability] insufficient dealer balance:", { balance, neededBalance, serviceId });
        return { available: false, outOfStock: false, reason: "Hệ thống đối tác đang bảo trì hoặc tạm gián đoạn cấp số, vui lòng thử lại sau ít phút.", currentCost };
      }
      return { available: true, currentCost };
    } catch (err) {
      console.error("[hupsms checkAvailability exception]", redactSecret(err, apiKey));
      return { available: false, outOfStock: false, reason: "Không thể kết nối máy chủ đối tác, vui lòng thử lại sau." };
    }
  },

  async createOrder(config: ProviderConfig, params: PurchaseParams = {}): Promise<PurchaseResult> {
    const apiKey = getApiKey();
    if (!apiKey) return { success: false, rawResponse: { error: "Missing HUPSMS_API_KEY" }, error: "Chưa cấu hình HUPSMS_API_KEY." };

    const category = String(config?.category || "otp").trim();
    const serviceId = config?.serviceId;
    if (category !== "otp" || serviceId === undefined || serviceId === null || String(serviceId).trim() === "") {
      return { success: false, rawResponse: { error: "Invalid OTP config", category, serviceId }, error: "Cấu hình OTP không hợp lệ." };
    }

    const encKey = encodeURIComponent(apiKey);
    const rawNet = String(params.network ?? config.network ?? "").trim();
    const net = /^(ngẫu\s*nhiên|random|all)$/i.test(rawNet) ? "" : rawNet;
    const prefix = String(params.prefix ?? config.prefix ?? "").trim();
    const reRentPhone = normalizeVnPhone(params.reRentPhone || "");
    const netParam = net ? `&network=${encodeURIComponent(net)}` : "";
    const prefixParam = prefix ? `&prefix=${encodeURIComponent(prefix)}` : "";
    const phoneParam = reRentPhone ? `&phone=${encodeURIComponent(reRentPhone)}` : "";
    const rentPath = `/rent?api_key=${encKey}&serviceId=${encodeURIComponent(String(serviceId).trim())}${netParam}${prefixParam}${phoneParam}`;

    try {
      const res = await fetchHupsmsJson(rentPath, apiKey, 15000);
      const rawResponse = res.json ?? { status: res.status, rawText: res.rawText.slice(0, 500) };

      if (res.status === 500 || res.json?.code === "INTERNAL_ERROR") {
        return {
          success: false,
          ambiguousError: true,
          rawResponse,
          error: String(res.json?.message || "HupSMS trả HTTP 500/INTERNAL_ERROR (tiền có thể đã trừ, tuyệt đối không retry)."),
        };
      }
      const bodyObj = (res.json && typeof res.json === "object" ? res.json : {}) as Record<string, unknown>;
      const dataObj = (bodyObj.data && typeof bodyObj.data === "object" ? bodyObj.data : bodyObj) as Record<string, unknown>;
      const phoneVal = String(dataObj.phone ?? dataObj.phone_number ?? dataObj.number ?? dataObj.sdt ?? dataObj.mobile ?? "").trim();
      const orderIdVal = String(dataObj.orderId ?? dataObj.order_id ?? dataObj.id ?? dataObj.request_id ?? "").trim();

      if (res.ok && bodyObj.success !== false && (phoneVal || orderIdVal)) {
        return {
          success: true,
          phone: phoneVal || undefined,
          providerOrderId: orderIdVal || undefined,
          credential: `SĐT: ${phoneVal || "Đang cấp"} (Đang chờ mã OTP...)`,
          rawResponse: res.json ?? rawResponse,
        };
      }

      const rawErr = String(bodyObj.message || bodyObj.error || bodyObj.code || res.rawText.slice(0, 200) || `HTTP ${res.status}`);
      const isOfflinePhone = Boolean(
        reRentPhone && /offline|online|unavail|available|busy|in use|not found|khả dụng|trực tuyến|không hoạt động/i.test(rawErr)
      );
      if (isOfflinePhone) {
        const msg = "Số điện thoại này hiện không còn trực tuyến để thuê lại.";
        return { success: false, ambiguousError: false, outOfStock: false, rawResponse: { ok: false, message: msg, raw: rawResponse }, error: msg };
      }
      const isDealerIssue = res.status === 401 || res.status === 403 || isDealerAuthOrBalanceText(rawErr);
      const availVal = bodyObj.available ?? dataObj.available;
      const outOfStock = !reRentPhone && !isDealerIssue && (availVal === 0 || String(availVal) === "0" || isOutOfStockText(rawErr));
      return { success: false, ambiguousError: false, outOfStock, rawResponse, error: rawErr };
    } catch (err) {
      const safeErr = redactSecret(err, apiKey);
      return { success: false, ambiguousError: false, rawResponse: { error: safeErr }, error: safeErr };
    }
  },

  async checkOrderStatus(providerOrderId: string): Promise<OrderStatusResult> {
    const apiKey = getApiKey();
    if (!apiKey) return { ok: false, status: "pending", rawResponse: null, error: "Chưa cấu hình HUPSMS_API_KEY." };
    const cleanId = String(providerOrderId || "").trim();
    if (!cleanId) return { ok: false, status: "pending", rawResponse: null, error: "Thiếu mã đơn đối tác." };

    try {
      const res = await fetchHupsmsJson(`/check/${encodeURIComponent(cleanId)}?api_key=${encodeURIComponent(apiKey)}`, apiKey, 10000);
      const rawResponse = res.json ?? { status: res.status, rawText: res.rawText.slice(0, 500) };
      if (!res.ok || res.json?.success === false || !res.json?.data) {
        return { ok: false, status: "pending", rawResponse, error: String(res.json?.message || res.rawText.slice(0, 200) || `HTTP ${res.status}`) };
      }
      const data = res.json.data as Record<string, unknown>;
      const rawStatus = String(data.status || "pending").toLowerCase();
      const otpVal = sanitizeOtpCode(data.otp) || sanitizeOtpCode(data.code);
      const rawSms = String(data.smsContent ?? data.sms ?? data.message ?? data.content ?? "").trim();
      const smsVal = INVALID_OTP_CODES.has(rawSms.toUpperCase()) ? "" : rawSms;
      const status = rawStatus === "success" ? (otpVal || smsVal ? "success" : "pending")
        : rawStatus === "cancelled" || rawStatus === "canceled" || rawStatus === "refunded" ? "cancelled"
        : rawStatus === "expired" || rawStatus === "timeout" ? "expired"
        : "pending";
      const phoneVal = data.phone ?? data.phone_number ?? data.number ?? data.sdt;
      return {
        ok: true,
        status,
        phone: phoneVal ? String(phoneVal) : undefined,
        otp: otpVal || null,
        smsContent: smsVal || null,
        expiration: (data.expiration as number | string | null) ?? null,
        rawResponse: res.json,
      };
    } catch (err) {
      return { ok: false, status: "pending", rawResponse: null, error: redactSecret(err, apiKey) };
    }
  },

  async cancelOrder(providerOrderId: string): Promise<CancelResult> {
    const apiKey = getApiKey();
    if (!apiKey) return { success: false, rawResponse: null, error: "Chưa cấu hình HUPSMS_API_KEY." };
    const cleanId = String(providerOrderId || "").trim();
    if (!cleanId) return { success: false, rawResponse: null, error: "Thiếu mã đơn đối tác." };

    try {
      const res = await fetchHupsmsJson(`/cancel/${encodeURIComponent(cleanId)}?api_key=${encodeURIComponent(apiKey)}`, apiKey, 10000);
      const rawResponse = res.json ?? { status: res.status, rawText: res.rawText.slice(0, 500) };
      if (!res.ok || res.json?.success === false) {
        return {
          success: false,
          code: res.json?.code ? String(res.json.code) : undefined,
          error: String(res.json?.message || res.json?.code || res.rawText.slice(0, 200) || `HTTP ${res.status}`),
          rawResponse,
        };
      }
      const data = (res.json?.data && typeof res.json.data === "object" ? res.json.data : {}) as Record<string, unknown>;
      return { success: true, refund: data.refund !== undefined ? Number(data.refund) : undefined, rawResponse: res.json };
    } catch (err) {
      return { success: false, rawResponse: null, error: redactSecret(err, apiKey) };
    }
  },
};
