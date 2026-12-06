import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { buildCorsHeaders, jsonCorsResponse } from "../_shared/cors.ts";
import { getProviderAdapter } from "../_shared/providers/registry.ts";
import { calcApiSalePrice, type PricingMode } from "../_shared/pricing.ts";
import { safeErrorMessage, verifyAdminUser } from "../_shared/wallet.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const ADMIN_EMAILS_RAW = Deno.env.get("ADMIN_EMAILS") ?? "";

function buildProductSlug(providerCode: string, category: string, name: string, serviceId: string): string {
  const base = String(name || "svc")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "")
    .slice(0, 36);
  const cleanSvc = String(serviceId).replace(/[^a-zA-Z0-9_-]/g, "");
  return `${providerCode}-${category}-${base || "svc"}-${cleanSvc}`;
}

serve(async (req) => {
  const jsonRes = (body: unknown, status = 200) => jsonCorsResponse(req, body, status);
  if (req.method === "OPTIONS") return new Response("ok", { headers: buildCorsHeaders(req) });
  if (req.method !== "POST") return jsonRes({ ok: false, error: "Method not allowed" }, 405);

  const admin = await verifyAdminUser(SUPABASE_URL, SERVICE_KEY, req.headers.get("authorization") || "", ADMIN_EMAILS_RAW);
  if (admin.status === 401) return jsonRes({ ok: false, error: "Unauthorized: token thiếu hoặc hết hạn." }, 401);
  if (admin.status === 403) return jsonRes({ ok: false, email: admin.email, error: `Tài khoản ${admin.email} không có quyền Admin.` }, 403);

  const svcHeaders = {
    "Content-Type": "application/json",
    apikey: SERVICE_KEY,
    Authorization: `Bearer ${SERVICE_KEY}`,
  };

  try {
    const body = await req.json().catch(() => ({}));
    const providerCode = String(body.providerCode || "hupsms").trim().toLowerCase().slice(0, 32);
    const categoryType = String(body.categoryType || "").trim().slice(0, 32);
    const pricingMode: PricingMode = String(body.pricingMode || "tiered").trim().toLowerCase() === "flat" ? "flat" : "tiered";
    const markupFixed = Math.min(10000000, Math.max(0, Number(body.markupFixed) || 0));
    const markupPercent = Math.min(1000, Math.max(0, Number(body.markupPercent) || 0));
    const roundTo = Math.min(1000000, Math.max(1, Math.round(Number(body.roundTo) || 1000)));

    const adapter = getProviderAdapter(providerCode);
    const catalog = await adapter.fetchCatalog();
    const rawFiltered = categoryType ? catalog.filter((s) => s.category === categoryType) : catalog;

    const dedupMap = new Map<string, (typeof rawFiltered)[number]>();
    for (const item of rawFiltered) {
      if (item.serviceId && !dedupMap.has(item.serviceId)) dedupMap.set(item.serviceId, item);
    }
    const services = [...dedupMap.values()];

    const existRes = await fetch(
      `${SUPABASE_URL}/rest/v1/products?provider_code=eq.${encodeURIComponent(providerCode)}&select=id,external_service_id,provider_config,ui_template,is_active,price,variant_prices`,
      { headers: svcHeaders }
    );
    if (!existRes.ok) return jsonRes({ ok: false, error: await existRes.text() }, 400);
    const existingRows = (await existRes.json()) as Record<string, unknown>[];

    const existingByExtId = new Map<string, Record<string, unknown>>();
    for (const row of existingRows) {
      const extId = String(row.external_service_id || "").trim();
      if (extId) existingByExtId.set(extId, row);
    }

    const toInsert: Record<string, unknown>[] = [];
    const toUpdate: { id: string; body: Record<string, unknown> }[] = [];
    const incomingIds = new Set<string>();

    let lockedCount = 0;

    for (const svc of services) {
      incomingIds.add(svc.serviceId);
      const salePrice = calcApiSalePrice(svc.costPrice, { pricingMode, markupFixed, markupPercent, roundTo });
      const uiTemplate = svc.category === "otp" ? "otp_session" : "instant_card";
      const existing = existingByExtId.get(svc.serviceId);
      const prevCfg = (existing?.provider_config && typeof existing.provider_config === "object"
        ? existing.provider_config
        : {}) as Record<string, unknown>;
      const isCustomPrice = Boolean(existing && prevCfg.custom_price === true);
      if (isCustomPrice) lockedCount += 1;

      const providerConfig: Record<string, unknown> = {
        ...prevCfg,
        provider: providerCode,
        category: svc.category,
        serviceId: /^\d+$/.test(svc.serviceId) ? Number(svc.serviceId) : svc.serviceId,
        cost_price: svc.costPrice,
      };
      if (svc.server !== undefined) {
        providerConfig.server = /^\d+$/.test(svc.server) ? Number(svc.server) : svc.server;
      }

      const defaultVarKey = svc.category === "otp" ? "OTP|TK cấp sẵn" : "1 Ngày|TK cấp sẵn";
      const variantPrices = { [defaultVarKey]: salePrice };
      const stockCount = typeof svc.stockCount === "number" && Number.isFinite(svc.stockCount)
        ? Math.max(0, Math.round(svc.stockCount))
        : null;
      const shouldResetOos = stockCount === null || stockCount > 0;

      if (existing) {
        const updateBody: Record<string, unknown> = {
          name: svc.name,
          ui_template: uiTemplate,
          provider_config: providerConfig,
          is_active: true,
          stock_count: stockCount,
          ...(shouldResetOos ? { out_of_stock_until: null } : {}),
        };
        if (!isCustomPrice) {
          updateBody.price = salePrice;
          updateBody.variant_prices = variantPrices;
        }
        toUpdate.push({ id: String(existing.id), body: updateBody });
      } else {
        toInsert.push({
          id: buildProductSlug(providerCode, svc.category, svc.name, svc.serviceId),
          name: svc.name,
          category: svc.category === "otp" ? "Key Phần mềm" : "Tài khoản AI",
          price: salePrice,
          description: `Dịch vụ ${svc.name} tự động qua API 24/7.`,
          warranty: "Bảo hành theo quy định nhà cung cấp",
          is_active: true,
          fulfillment_type: "external_api",
          ui_template: uiTemplate,
          provider_code: providerCode,
          external_service_id: svc.serviceId,
          provider_config: providerConfig,
          variant_prices: variantPrices,
          stock_count: stockCount,
          out_of_stock_until: null,
        });
      }
    }

    if (toInsert.length > 0) {
      const insRes = await fetch(`${SUPABASE_URL}/rest/v1/products`, {
        method: "POST",
        headers: svcHeaders,
        body: JSON.stringify(toInsert),
      });
      if (!insRes.ok) return jsonRes({ ok: false, error: await insRes.text() }, 400);
    }

    for (let i = 0; i < toUpdate.length; i += 10) {
      const chunk = toUpdate.slice(i, i + 10);
      const results = await Promise.all(
        chunk.map((item) =>
          fetch(`${SUPABASE_URL}/rest/v1/products?id=eq.${encodeURIComponent(item.id)}`, {
            method: "PATCH",
            headers: svcHeaders,
            body: JSON.stringify(item.body),
          })
        )
      );
      const failed = results.find((r) => !r.ok);
      if (failed) return jsonRes({ ok: false, error: await failed.text() }, 400);
    }

    const toDisableIds = existingRows
      .filter((row) => {
        if (row.is_active === false) return false;
        const extId = String(row.external_service_id || "").trim();
        if (!extId || incomingIds.has(extId)) return false;
        if (!categoryType) return true;
        const pCfg = (row.provider_config && typeof row.provider_config === "object" ? row.provider_config : {}) as Record<string, unknown>;
        const rowCat = String(pCfg.category || (row.ui_template === "otp_session" ? "otp" : "")).trim();
        return !rowCat || rowCat === categoryType;
      })
      .map((row) => String(row.id));

    if (toDisableIds.length > 0) {
      for (let i = 0; i < toDisableIds.length; i += 50) {
        const idFilter = toDisableIds.slice(i, i + 50).map((id) => encodeURIComponent(id)).join(",");
        const disRes = await fetch(`${SUPABASE_URL}/rest/v1/products?id=in.(${idFilter})`, {
          method: "PATCH",
          headers: svcHeaders,
          body: JSON.stringify({ is_active: false }),
        });
        if (!disRes.ok) return jsonRes({ ok: false, error: await disRes.text() }, 400);
      }
    }

    return jsonRes({
      ok: true,
      added: toInsert.length,
      updated: toUpdate.length,
      disabled: toDisableIds.length,
      locked: lockedCount,
      pricingMode,
    });
  } catch (err) {
    console.error("[sync-provider-services error]", err);
    return jsonRes({ ok: false, error: safeErrorMessage(err) }, 400);
  }
});

