import type { ProviderAdapter } from "./types.ts";
import { hupsmsAdapter } from "./hupsms.ts";

export const REGISTERED_PROVIDERS: Record<string, ProviderAdapter> = {
  [hupsmsAdapter.code]: hupsmsAdapter,
};

export function getProviderAdapter(providerCode: string): ProviderAdapter {
  const code = String(providerCode || "").trim().toLowerCase();
  const adapter = REGISTERED_PROVIDERS[code];
  if (!adapter) {
    throw new Error(`Không tìm thấy provider adapter cho mã nguồn: ${providerCode || "(trống)"}`);
  }
  return adapter;
}
