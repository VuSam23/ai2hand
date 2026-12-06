function normalizeDurationLabel(raw = "1 Tháng"): string {
  const cleaned = String(raw || "1 Tháng").replace(/\|/g, "-").trim().replace(/\s+/g, " ");
  if (!cleaned) return "1 Tháng";
  return cleaned
    .split(" ")
    .map((w) => (w ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : ""))
    .join(" ");
}

function normalizeVariantKey(key = ""): string {
  const [dur = "1 Tháng", type = "TK cấp sẵn"] = String(key || "").split("|");
  return `${normalizeDurationLabel(dur)}|${String(type || "TK cấp sẵn").trim() || "TK cấp sẵn"}`;
}

function cleanVariantMap(
  raw: unknown,
  minVal: number,
  mode: "sum" | "set",
  omitKey = ""
): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const n = Math.max(0, Math.round(Number(v) || 0));
    const nk = normalizeVariantKey(k);
    if (n >= minVal && nk !== omitKey) {
      out[nk] = mode === "sum" ? (out[nk] || 0) + n : n;
    }
  }
  return out;
}

export async function handleManualAction(
  action: string,
  payload: Record<string, unknown>,
  supabaseUrl: string,
  svcHeaders: Record<string, string>,
  jsonRes: (body: unknown, status?: number) => Response
): Promise<Response | null> {
  if (action === "update_manual_stock") {
    const productId = String(payload.productId || "").trim();
    const rawVariantKey = String(payload.variantKey || "").trim();
    const variantKey = rawVariantKey ? normalizeVariantKey(rawVariantKey) : "";
    const manualStock = Math.max(0, Math.round(Number(payload.manualStock) || 0));
    const nextPrice = Math.round(Number(payload.price) || 0);
    if (!productId || !variantKey) {
      return jsonRes({ ok: false, error: "Thiếu productId hoặc biến thể cần cấu hình." }, 400);
    }

    const curRes = await fetch(
      `${supabaseUrl}/rest/v1/products?id=eq.${encodeURIComponent(productId)}&select=manual_stocks,variant_prices&limit=1`,
      { headers: svcHeaders }
    );
    const curRows = curRes.ok ? await curRes.json() : [];
    const curManual = (Array.isArray(curRows) && curRows[0]?.manual_stocks) || {};
    const curPrices = (Array.isArray(curRows) && curRows[0]?.variant_prices) || {};

    const nextManual = cleanVariantMap(curManual, 1, "sum");
    if (manualStock > 0) nextManual[variantKey] = manualStock;
    else delete nextManual[variantKey];

    const patchBody: Record<string, unknown> = { manual_stocks: nextManual };
    if (nextPrice >= 1000) {
      const nextPrices = cleanVariantMap(curPrices, 1000, "set");
      nextPrices[variantKey] = nextPrice;
      const vals = Object.values(nextPrices).filter((v) => v >= 1000);
      patchBody.variant_prices = nextPrices;
      if (vals.length > 0) patchBody.price = Math.min(...vals);
    }

    const res = await fetch(
      `${supabaseUrl}/rest/v1/products?id=eq.${encodeURIComponent(productId)}`,
      {
        method: "PATCH",
        headers: { ...svcHeaders, Prefer: "return=representation" },
        body: JSON.stringify(patchBody),
      }
    );
    if (!res.ok) return jsonRes({ ok: false, error: await res.text() }, 400);
    const data = await res.json();
    return jsonRes({ ok: true, data: data[0] });
  }

  if (action === "complete_manual_order") {
    const orderCode = String(payload.orderCode || "").trim();
    const credential = String(payload.credential || "").trim();
    if (!orderCode || !credential) {
      return jsonRes({ ok: false, error: "Thiếu mã đơn hoặc nội dung bàn giao cho khách." }, 400);
    }
    const res = await fetch(
      `${supabaseUrl}/rest/v1/orders?order_code=eq.${encodeURIComponent(orderCode)}&status=eq.pending_manual`,
      {
        method: "PATCH",
        headers: { ...svcHeaders, Prefer: "return=representation" },
        body: JSON.stringify({ status: "paid", delivered_credential: credential }),
      }
    );
    if (!res.ok) return jsonRes({ ok: false, error: await res.text() }, 400);
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length === 0) {
      return jsonRes({ ok: false, error: "Đơn hàng không ở trạng thái chờ cấp thủ công." }, 400);
    }
    return jsonRes({ ok: true, data: rows[0] });
  }

  if (action === "update_warranty") {
    const productId = String(payload.productId || "").trim();
    const warranty = String(payload.warranty || "").trim() || "Bảo hành 1 đổi 1 trọn kỳ";
    if (!productId) return jsonRes({ ok: false, error: "Thiếu productId." }, 400);
    const res = await fetch(
      `${supabaseUrl}/rest/v1/products?id=eq.${encodeURIComponent(productId)}`,
      {
        method: "PATCH",
        headers: { ...svcHeaders, Prefer: "return=representation" },
        body: JSON.stringify({ warranty }),
      }
    );
    if (!res.ok) return jsonRes({ ok: false, error: await res.text() }, 400);
    const data = await res.json();
    return jsonRes({ ok: true, data: data[0] });
  }

  if (action === "update_product") {
    const productId = String(payload.productId || "").trim();
    const name = String(payload.name || "").trim();
    if (!productId || !name) return jsonRes({ ok: false, error: "Thiếu mã hoặc tên sản phẩm." }, 400);
    const patchBody: Record<string, unknown> = {
      name,
      category: String(payload.category || "Tài khoản AI").trim(),
      description: String(payload.description || "").trim(),
      warranty: String(payload.warranty || "").trim() || "Bảo hành 1 đổi 1 trọn kỳ",
      image_url: String(payload.image_url || "").trim(),
    };
    if (payload.detail_image_url !== undefined) {
      patchBody.detail_image_url = String(payload.detail_image_url || "").trim();
    }
    const res = await fetch(`${supabaseUrl}/rest/v1/products?id=eq.${encodeURIComponent(productId)}`, {
      method: "PATCH",
      headers: { ...svcHeaders, Prefer: "return=representation" },
      body: JSON.stringify(patchBody),
    });
    if (!res.ok) return jsonRes({ ok: false, error: await res.text() }, 400);
    const data = await res.json();
    return jsonRes({ ok: true, data: data[0] });
  }

  if (action === "list_keys") {
    const productId = String(payload.productId || "").trim();
    const filter = productId ? `&product_id=eq.${encodeURIComponent(productId)}` : "";
    const res = await fetch(
      `${supabaseUrl}/rest/v1/inventory_keys?is_sold=eq.false${filter}&select=id,product_id,duration,account_type,credential,created_at&order=created_at.desc&limit=200`,
      { headers: svcHeaders }
    );
    if (!res.ok) return jsonRes({ ok: false, error: await res.text() }, 400);
    return jsonRes({ ok: true, data: await res.json() });
  }

  if (action === "delete_key") {
    const id = String(payload.id || "").trim();
    if (!id) return jsonRes({ ok: false, error: "Thiếu id key cần xóa." }, 400);
    const res = await fetch(
      `${supabaseUrl}/rest/v1/inventory_keys?id=eq.${encodeURIComponent(id)}&is_sold=eq.false`,
      { method: "DELETE", headers: { ...svcHeaders, Prefer: "return=representation" } }
    );
    if (!res.ok) return jsonRes({ ok: false, error: await res.text() }, 400);
    const deletedRows = await res.json().catch(() => []);
    if (!Array.isArray(deletedRows) || deletedRows.length === 0) {
      return jsonRes({ ok: false, error: "Key không tồn tại hoặc đã được bán." }, 400);
    }
    return jsonRes({ ok: true, deletedId: id });
  }

  if (action === "delete_product") {
    const productId = String(payload.productId || "").trim();
    if (!productId) return jsonRes({ ok: false, error: "Thiếu productId gói cần xóa." }, 400);

    const encId = encodeURIComponent(productId);
    const [ordersRes, soldKeysRes] = await Promise.all([
      fetch(`${supabaseUrl}/rest/v1/orders?product_id=eq.${encId}&select=order_code&limit=1`, { headers: svcHeaders }),
      fetch(`${supabaseUrl}/rest/v1/inventory_keys?product_id=eq.${encId}&is_sold=eq.true&select=id&limit=1`, { headers: svcHeaders }),
    ]);
    if (!ordersRes.ok) return jsonRes({ ok: false, error: await ordersRes.text() }, 400);
    if (!soldKeysRes.ok) return jsonRes({ ok: false, error: await soldKeysRes.text() }, 400);
    const orders = await ordersRes.json();
    const soldKeys = await soldKeysRes.json();
    if ((Array.isArray(orders) && orders.length > 0) || (Array.isArray(soldKeys) && soldKeys.length > 0)) {
      return jsonRes(
        { ok: false, error: "Không thể xóa gói đã có đơn hàng hoặc key đã bán. Hãy dùng nút 'Tạm ẩn'." },
        400
      );
    }

    const delKeysRes = await fetch(
      `${supabaseUrl}/rest/v1/inventory_keys?product_id=eq.${encId}&is_sold=eq.false`,
      { method: "DELETE", headers: svcHeaders }
    );
    if (!delKeysRes.ok) return jsonRes({ ok: false, error: await delKeysRes.text() }, 400);

    const delProdRes = await fetch(`${supabaseUrl}/rest/v1/products?id=eq.${encId}`, {
      method: "DELETE",
      headers: { ...svcHeaders, Prefer: "return=representation" },
    });
    if (!delProdRes.ok) return jsonRes({ ok: false, error: await delProdRes.text() }, 400);
    const deletedRows = await delProdRes.json().catch(() => []);
    if (!Array.isArray(deletedRows) || deletedRows.length === 0) {
      return jsonRes({ ok: false, error: "Không tìm thấy gói sản phẩm cần xóa." }, 404);
    }
    return jsonRes({ ok: true, deletedId: productId });
  }

  if (action === "delete_variant") {
    const productId = String(payload.productId || "").trim();
    const rawVariantKey = String(payload.variantKey || "").trim();
    const targetKey = rawVariantKey ? normalizeVariantKey(rawVariantKey) : "";
    if (!productId || !targetKey) {
      return jsonRes({ ok: false, error: "Thiếu productId hoặc biến thể cần xóa." }, 400);
    }

    const encId = encodeURIComponent(productId);
    const [curRes, keysRes] = await Promise.all([
      fetch(`${supabaseUrl}/rest/v1/products?id=eq.${encId}&select=variant_prices,manual_stocks&limit=1`, { headers: svcHeaders }),
      fetch(`${supabaseUrl}/rest/v1/inventory_keys?product_id=eq.${encId}&is_sold=eq.false&select=id,duration,account_type`, { headers: svcHeaders }),
    ]);
    if (!curRes.ok) return jsonRes({ ok: false, error: await curRes.text() }, 400);
    if (!keysRes.ok) return jsonRes({ ok: false, error: await keysRes.text() }, 400);

    const curRows = await curRes.json();
    if (!Array.isArray(curRows) || curRows.length === 0) {
      return jsonRes({ ok: false, error: "Không tìm thấy sản phẩm." }, 404);
    }

    const nextPrices = cleanVariantMap(curRows[0]?.variant_prices, 1000, "set", targetKey);
    const nextManual = cleanVariantMap(curRows[0]?.manual_stocks, 1, "sum", targetKey);

    const availKeys = await keysRes.json();
    const matchingKeyIds = Array.isArray(availKeys)
      ? availKeys
          .filter((r: { duration?: string; account_type?: string }) =>
            normalizeVariantKey(`${r.duration || "1 Tháng"}|${r.account_type || "TK cấp sẵn"}`) === targetKey
          )
          .map((r: { id: string }) => r.id)
          .filter(Boolean)
      : [];

    if (matchingKeyIds.length > 0) {
      const idFilter = matchingKeyIds.map((id) => encodeURIComponent(id)).join(",");
      const delKeysRes = await fetch(`${supabaseUrl}/rest/v1/inventory_keys?id=in.(${idFilter})&is_sold=eq.false`, {
        method: "DELETE",
        headers: svcHeaders,
      });
      if (!delKeysRes.ok) return jsonRes({ ok: false, error: await delKeysRes.text() }, 400);
    }

    const vals = Object.values(nextPrices).filter((v) => v >= 1000);
    const patchBody: Record<string, unknown> = { variant_prices: nextPrices, manual_stocks: nextManual };
    if (vals.length > 0) patchBody.price = Math.min(...vals);

    const patchRes = await fetch(`${supabaseUrl}/rest/v1/products?id=eq.${encId}`, {
      method: "PATCH",
      headers: { ...svcHeaders, Prefer: "return=representation" },
      body: JSON.stringify(patchBody),
    });
    if (!patchRes.ok) return jsonRes({ ok: false, error: await patchRes.text() }, 400);
    const updated = await patchRes.json();
    return jsonRes({ ok: true, data: updated[0], deletedKeysCount: matchingKeyIds.length });
  }

  return null;
}
