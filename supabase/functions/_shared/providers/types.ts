export interface ProviderConfig {
  provider?: string;
  category?: "otp" | "vip-proxy" | string;
  serviceId?: number | string;
  server?: number | string;
  network?: string;
  prefix?: string;
  expire?: number;
  cost_price?: number;
}

export interface NormalizedService {
  providerCode: string;
  serviceId: string;
  name: string;
  category: string;
  costPrice: number;
  server?: string;
  stockCount?: number | null;
  raw?: unknown;
}

export interface AvailabilityResult {
  available: boolean;
  reason?: string;
  currentCost?: number;
  outOfStock?: boolean;
}

export interface PurchaseParams {
  quantity?: number;
  network?: string;
  prefix?: string;
  reRentPhone?: string;
  expire?: number;
  contact?: string;
}

export interface PurchaseResult {
  success: boolean;
  phone?: string;
  credential?: string;
  providerOrderId?: string;
  rawResponse: unknown;
  error?: string;
  ambiguousError?: boolean;
  outOfStock?: boolean;
}

export interface OrderStatusResult {
  ok: boolean;
  status: "pending" | "success" | "cancelled" | "expired";
  phone?: string;
  otp?: string | null;
  smsContent?: string | null;
  expiration?: number | string | null;
  rawResponse: unknown;
  error?: string;
}

export interface CancelResult {
  success: boolean;
  refund?: number;
  code?: string;
  error?: string;
  rawResponse: unknown;
}

export interface ProviderAdapter {
  code: string;
  fetchCatalog(): Promise<NormalizedService[]>;
  checkAvailability(config: ProviderConfig, quantity?: number): Promise<AvailabilityResult>;
  createOrder(config: ProviderConfig, params?: PurchaseParams): Promise<PurchaseResult>;
  checkOrderStatus?(providerOrderId: string): Promise<OrderStatusResult>;
  cancelOrder?(providerOrderId: string): Promise<CancelResult>;
}
