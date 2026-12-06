const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function generateRandomCode(prefix = "ACC"): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let suffix = "";
  for (let i = 0; i < bytes.length; i += 1) suffix += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return `${prefix}${suffix}`;
}

export function formatVnd(amount: number): string {
  return `${Math.round(Number(amount) || 0).toLocaleString("vi-VN")}đ`;
}

export function sanitizeTelegramText(raw: unknown, maxLen = 180): string {
  return (
    String(raw ?? "")
      .replace(/[\r\n\t]+/g, " ")
      .replace(/[<>&*_`\[\]]/g, "")
      .trim()
      .slice(0, maxLen) || "Không rõ"
  );
}

export async function sendTelegramAlert(botToken: string, chatId: string, text: string): Promise<void> {
  if (!botToken || !chatId) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const tgRes = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text }),
    });
    if (!tgRes.ok) {
      const errBody = await tgRes.text().catch(() => "");
      console.warn("[Telegram API Error]", tgRes.status, errBody.slice(0, 300));
    }
  } catch (err) {
    const safeErr = botToken ? String(err).replaceAll(botToken, "[REDACTED]") : String(err);
    console.warn("[Telegram Alert Error]", safeErr);
  } finally {
    clearTimeout(timer);
  }
}

export function safeErrorMessage(err: unknown, fallback = "Yêu cầu không hợp lệ hoặc lỗi hệ thống."): string {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  if (!msg) return fallback;
  if (/stack|at\s+\w+\s*\(|postgrest|pg_|relation\s+"|column\s+"|syntax error|pgrst/i.test(msg)) return fallback;
  return msg.slice(0, 220);
}

export async function verifySupabaseUser(
  supabaseUrl: string,
  serviceKey: string,
  authHeader: string
): Promise<{ id: string; email: string } | null> {
  const token = authHeader.replace(/^Bearer\s+/i, "").trim();
  if (!token) return null;
  const res = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: { apikey: serviceKey, Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return null;
  const user = await res.json().catch(() => null);
  return user?.id && user?.email ? { id: String(user.id), email: String(user.email) } : null;
}

export async function verifyAdminUser(
  supabaseUrl: string,
  serviceKey: string,
  authHeader: string,
  adminEmailsRaw = ""
): Promise<{ status: 200 | 401 | 403; email: string; id?: string }> {
  const token = authHeader.replace(/^Bearer\s+/i, "").trim();
  if (!token) return { status: 401, email: "" };
  const res = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: { apikey: serviceKey, Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return { status: 401, email: "" };
  const user = await res.json().catch(() => null);
  const email = String(user?.email ?? "").trim().toLowerCase();
  if (!user?.id || !email) return { status: 401, email: "" };
  const role = String(user?.app_metadata?.role || user?.user_metadata?.role || "").toLowerCase();
  const allowed = adminEmailsRaw.split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  const isAllowed = role === "admin" || (allowed.length > 0 ? allowed.includes(email) : email === "admin@gmail.com");
  return isAllowed ? { status: 200, email, id: String(user.id) } : { status: 403, email };
}

export async function adjustWalletBalance(
  supabaseUrl: string,
  svcHeaders: Record<string, string>,
  params: {
    userId: string;
    delta: number;
    type: "topup" | "purchase" | "refund";
    ref: string;
    note?: string;
  }
): Promise<{ ok: boolean; balance?: number; duplicate?: boolean; error?: string }> {
  const res = await fetch(`${supabaseUrl}/rest/v1/rpc/adjust_wallet_balance`, {
    method: "POST",
    headers: svcHeaders,
    body: JSON.stringify({
      p_user_id: params.userId,
      p_delta: Math.round(Number(params.delta) || 0),
      p_type: params.type,
      p_ref: params.ref,
      p_note: params.note ?? null,
    }),
  });
  if (res.ok) {
    const balance = Number(await res.json().catch(() => 0));
    return { ok: true, balance };
  }
  const rawErr = await res.text().catch(() => "");
  let parsedMsg = rawErr;
  try {
    const j = JSON.parse(rawErr);
    if (j?.message) parsedMsg = String(j.message);
  } catch {
    // raw text
  }
  const duplicate = rawErr.includes("23505") || rawErr.includes("idx_wallet_tx_unique_ref");
  return { ok: false, duplicate, error: parsedMsg || `Wallet RPC Error (${res.status})` };
}

export async function refundWalletSafe(
  supabaseUrl: string,
  svcHeaders: Record<string, string>,
  params: { userId: string; amount: number; ref: string; note: string }
): Promise<{ ok: boolean; balance?: number; error?: string }> {
  const amt = Math.max(0, Math.round(Number(params.amount) || 0));
  if (amt <= 0) return { ok: true };

  // 1) Try RPC refund_wallet_balance with unique refund ref
  try {
    const rpcRes = await fetch(`${supabaseUrl}/rest/v1/rpc/refund_wallet_balance`, {
      method: "POST",
      headers: svcHeaders,
      body: JSON.stringify({ p_user_id: params.userId, p_amount: amt, p_ref: params.ref, p_note: params.note }),
    });
    if (rpcRes.ok) return { ok: true, balance: Number(await rpcRes.json().catch(() => 0)) };
  } catch { /* fallback below */ }

  // 2) Fallback RPC adjust_wallet_balance
  const adj = await adjustWalletBalance(supabaseUrl, svcHeaders, {
    userId: params.userId,
    delta: amt,
    type: "refund",
    ref: params.ref,
    note: params.note,
  });
  if (adj.ok || adj.duplicate) return { ok: true, balance: adj.balance };

  // 3) Last-resort direct service_role update on user_wallets table
  try {
    const wRes = await fetch(`${supabaseUrl}/rest/v1/user_wallets?user_id=eq.${encodeURIComponent(params.userId)}&select=balance&limit=1`, { headers: svcHeaders });
    const rows = wRes.ok ? await wRes.json().catch(() => []) : [];
    if (Array.isArray(rows) && rows[0]) {
      const nextBal = Math.max(0, Math.round(Number(rows[0].balance || 0)) + amt);
      const upd = await fetch(`${supabaseUrl}/rest/v1/user_wallets?user_id=eq.${encodeURIComponent(params.userId)}`, {
        method: "PATCH",
        headers: svcHeaders,
        body: JSON.stringify({ balance: nextBal, updated_at: new Date().toISOString() }),
      });
      if (upd.ok) {
        await fetch(`${supabaseUrl}/rest/v1/wallet_transactions`, {
          method: "POST",
          headers: svcHeaders,
          body: JSON.stringify({ user_id: params.userId, type: "refund", amount: amt, balance_after: nextBal, reference_id: params.ref, note: params.note }),
        }).catch(() => {});
        return { ok: true, balance: nextBal };
      }
    }
  } catch (err) {
    console.error("[CRITICAL REFUND EXCEPTION]", err);
  }
  console.error("[CRITICAL REFUND FAILURE]", JSON.stringify({ userId: params.userId, amt, ref: params.ref, adjError: adj.error }));
  return { ok: false, error: adj.error || "Không thể hoàn tiền ví tự động." };
}
