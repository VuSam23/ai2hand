-- =============================================================================
-- WebAccount — Consolidated Supabase Schema, RPC & RLS Backup
-- Đồng bộ toàn bộ cấu trúc bảng, hàm RPC và chính sách bảo mật RLS hiện tại.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. TABLES
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.products (
  id text PRIMARY KEY,
  name text NOT NULL,
  category text NOT NULL DEFAULT 'Tài khoản AI',
  price integer NOT NULL DEFAULT 0,
  description text DEFAULT '',
  is_active boolean NOT NULL DEFAULT true,
  variant_prices jsonb NOT NULL DEFAULT '{}'::jsonb,
  image_url text NOT NULL DEFAULT '',
  detail_image_url text NOT NULL DEFAULT '',
  stock_count integer NULL,
  out_of_stock_until timestamptz NULL
);

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS variant_prices jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS image_url text NOT NULL DEFAULT '';
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS detail_image_url text NOT NULL DEFAULT '';
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS manual_stocks jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS warranty text NOT NULL DEFAULT 'Bảo hành 1 đổi 1 trọn kỳ';
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS fulfillment_type text NOT NULL DEFAULT 'local_stock';
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS provider_config jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true;
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS ui_template text NOT NULL DEFAULT 'instant_card';
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS provider_code text NULL;
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS external_service_id text NULL;
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS stock_count integer NULL;
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS out_of_stock_until timestamptz NULL;

ALTER TABLE public.products
  DROP CONSTRAINT IF EXISTS products_fulfillment_type_check;
ALTER TABLE public.products
  ADD CONSTRAINT products_fulfillment_type_check
  CHECK (fulfillment_type IN ('local_stock', 'external_api'));

ALTER TABLE public.products
  DROP CONSTRAINT IF EXISTS products_ui_template_check;
ALTER TABLE public.products
  ADD CONSTRAINT products_ui_template_check
  CHECK (ui_template IN ('instant_card', 'otp_session', 'form_input'));

CREATE UNIQUE INDEX IF NOT EXISTS idx_products_provider_service
  ON public.products (provider_code, external_service_id)
  WHERE provider_code IS NOT NULL AND external_service_id IS NOT NULL;

UPDATE public.products
SET ui_template = 'otp_session',
    provider_code = COALESCE(NULLIF(provider_code, ''), NULLIF(provider_config ->> 'provider', ''), 'hupsms'),
    external_service_id = COALESCE(NULLIF(external_service_id, ''), NULLIF(provider_config ->> 'serviceId', ''))
WHERE fulfillment_type = 'external_api'
  AND provider_config ->> 'category' = 'otp';

CREATE TABLE IF NOT EXISTS public.inventory_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id text NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  duration text DEFAULT '1 Tháng',
  account_type text DEFAULT 'TK cấp sẵn',
  credential text NOT NULL,
  is_sold boolean NOT NULL DEFAULT false,
  order_code text NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_inventory_keys_avail
  ON public.inventory_keys (product_id, is_sold, duration, account_type);

CREATE TABLE IF NOT EXISTS public.orders (
  order_code text PRIMARY KEY,
  user_id uuid NULL,
  product_id text NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  product_name text NOT NULL,
  quantity integer NOT NULL DEFAULT 1,
  duration text DEFAULT '1 Tháng',
  account_type text DEFAULT 'TK cấp sẵn',
  contact text NOT NULL,
  amount integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'pending',
  traffic_source text NOT NULL DEFAULT 'Direct',
  payos_order_code bigint UNIQUE,
  delivered_credential text NULL,
  user_note text NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS user_id uuid NULL;
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS quantity integer NOT NULL DEFAULT 1;
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS traffic_source text NOT NULL DEFAULT 'Direct';
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS payos_order_code bigint UNIQUE;
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS is_manual boolean NOT NULL DEFAULT false;
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS provider_order_id text NULL;
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS raw_provider_response jsonb NULL;
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS user_note text NULL;

ALTER TABLE public.orders
  ALTER COLUMN product_id DROP NOT NULL;
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS order_type text NOT NULL DEFAULT 'product';
ALTER TABLE public.orders
  DROP CONSTRAINT IF EXISTS orders_order_type_check;
ALTER TABLE public.orders
  ADD CONSTRAINT orders_order_type_check
  CHECK (order_type IN ('product', 'wallet_topup'));

ALTER TABLE public.orders
  DROP CONSTRAINT IF EXISTS orders_status_check;
ALTER TABLE public.orders
  ADD CONSTRAINT orders_status_check
  CHECK (status IN ('pending', 'processing', 'paid', 'pending_manual', 'cancelled', 'failed'));

CREATE TABLE IF NOT EXISTS public.user_wallets (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  balance bigint NOT NULL DEFAULT 0 CHECK (balance >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.wallet_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  type text NOT NULL CHECK (type IN ('topup', 'purchase', 'refund')),
  amount bigint NOT NULL,
  balance_after bigint NOT NULL,
  reference_id text NOT NULL,
  note text NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_tx_unique_ref
  ON public.wallet_transactions (reference_id, type);

CREATE INDEX IF NOT EXISTS idx_orders_user_id
  ON public.orders (user_id);

CREATE INDEX IF NOT EXISTS idx_orders_payos_order_code
  ON public.orders (payos_order_code);

CREATE INDEX IF NOT EXISTS idx_orders_lookup
  ON public.orders (status, lower(order_code), lower(contact));

CREATE TABLE IF NOT EXISTS public.promo_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text UNIQUE NOT NULL,
  discount_type text NOT NULL CHECK (discount_type IN ('percent', 'fixed')),
  discount_value integer NOT NULL CHECK (discount_value > 0),
  product_id text NULL REFERENCES public.products(id) ON DELETE CASCADE,
  duration text NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.promo_codes
  ADD COLUMN IF NOT EXISTS duration text NULL;

-- -----------------------------------------------------------------------------
-- 2. RPC FUNCTIONS (SECURITY DEFINER)
-- -----------------------------------------------------------------------------

-- 2.1. Đếm tồn kho khả dụng theo từng biến thể (product_id, duration, account_type)
CREATE OR REPLACE FUNCTION public.get_product_stocks()
RETURNS TABLE (
  product_id text,
  duration text,
  account_type text,
  stock bigint
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    ik.product_id,
    COALESCE(ik.duration, '1 Tháng') AS duration,
    COALESCE(ik.account_type, 'TK cấp sẵn') AS account_type,
    COUNT(*)::bigint AS stock
  FROM public.inventory_keys ik
  WHERE ik.is_sold = false
  GROUP BY
    ik.product_id,
    COALESCE(ik.duration, '1 Tháng'),
    COALESCE(ik.account_type, 'TK cấp sẵn');
$$;

REVOKE ALL ON FUNCTION public.get_product_stocks() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_product_stocks() TO anon, authenticated;

-- 2.1b. Thống kê lượt thuê thực tế của từng dịch vụ OTP để xếp hạng Top phổ biến
CREATE OR REPLACE FUNCTION public.get_otp_service_popularity()
RETURNS TABLE (
  product_id text,
  rent_count bigint
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    o.product_id,
    COUNT(*)::bigint AS rent_count
  FROM public.orders o
  INNER JOIN public.products p ON p.id = o.product_id
  WHERE o.product_id IS NOT NULL
    AND o.status = 'paid'
    AND (p.ui_template = 'otp_session' OR p.provider_config ->> 'category' = 'otp')
  GROUP BY o.product_id
  ORDER BY rent_count DESC;
$$;

REVOKE ALL ON FUNCTION public.get_otp_service_popularity() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_otp_service_popularity() TO anon, authenticated;

-- 2.2. Tra cứu đơn đã thanh toán theo mã đơn hoặc thông tin liên hệ
CREATE OR REPLACE FUNCTION public.lookup_order(p_query text)
RETURNS SETOF public.orders
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT *
  FROM public.orders
  WHERE status = 'paid'
    AND LENGTH(TRIM(COALESCE(p_query, ''))) >= 5
    AND (
      LOWER(order_code) = LOWER(TRIM(p_query))
      OR LOWER(contact) = LOWER(TRIM(p_query))
    )
  ORDER BY created_at DESC
  LIMIT 20;
$$;

REVOKE ALL ON FUNCTION public.lookup_order(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.lookup_order(text) TO service_role;

-- 2.3. Rút đủ N key khớp biến thể & hoàn tất đơn hàng (chống tranh chấp bằng SKIP LOCKED)
CREATE OR REPLACE FUNCTION public.fulfill_order(p_order_code text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order  RECORD;
  v_key    RECORD;
  v_needed integer;
  v_creds  text[] := ARRAY[]::text[];
  v_joined text;
  i        integer;
BEGIN
  SELECT * INTO v_order
  FROM public.orders
  WHERE order_code = p_order_code
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Không tìm thấy đơn hàng %', p_order_code;
  END IF;

  IF v_order.status = 'paid' AND v_order.delivered_credential IS NOT NULL THEN
    RETURN v_order.delivered_credential;
  END IF;

  v_needed := GREATEST(1, COALESCE(v_order.quantity, 1));

  FOR i IN 1..v_needed LOOP
    -- Ưu tiên khớp chính xác cả 3 điều kiện (product_id, duration, account_type) không phân biệt hoa/thường
    SELECT * INTO v_key
    FROM public.inventory_keys
    WHERE product_id = v_order.product_id
      AND is_sold = false
      AND LOWER(TRIM(COALESCE(duration, '1 Tháng'))) = LOWER(TRIM(COALESCE(v_order.duration, '1 Tháng')))
      AND LOWER(TRIM(COALESCE(account_type, 'TK cấp sẵn'))) = LOWER(TRIM(COALESCE(v_order.account_type, 'TK cấp sẵn')))
    ORDER BY created_at ASC
    LIMIT 1
    FOR UPDATE SKIP LOCKED;

    -- Fallback cho key cũ chưa gắn đủ metadata biến thể
    IF NOT FOUND THEN
      SELECT * INTO v_key
      FROM public.inventory_keys
      WHERE product_id = v_order.product_id
        AND is_sold = false
        AND (duration IS NULL OR account_type IS NULL)
      ORDER BY created_at ASC
      LIMIT 1
      FOR UPDATE SKIP LOCKED;
    END IF;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Kho không đủ % key cho biến thể % (% - %)',
        v_needed, v_order.product_id, v_order.duration, v_order.account_type;
    END IF;

    UPDATE public.inventory_keys
    SET is_sold = true,
        order_code = v_order.order_code
    WHERE id = v_key.id;

    v_creds := array_append(v_creds, v_key.credential);
  END LOOP;

  v_joined := array_to_string(v_creds, E'\n');

  UPDATE public.orders
  SET status = 'paid',
      delivered_credential = v_joined
  WHERE order_code = v_order.order_code;

  RETURN v_joined;
END;
$$;

REVOKE ALL ON FUNCTION public.fulfill_order(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fulfill_order(text) TO service_role;

-- 2.4. Hoàn tất đơn cấp thủ công theo biến thể (idempotent & trừ manual_stocks an toàn)
CREATE OR REPLACE FUNCTION public.fulfill_manual_order(p_order_code text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order      RECORD;
  v_key        text;
  v_actual_key text;
  v_qty        integer;
BEGIN
  SELECT * INTO v_order
  FROM public.orders
  WHERE order_code = p_order_code
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Không tìm thấy đơn hàng %', p_order_code;
  END IF;

  IF v_order.status IN ('pending_manual', 'paid') THEN
    RETURN false;
  END IF;

  v_key := COALESCE(v_order.duration, '1 Tháng') || '|' || COALESCE(v_order.account_type, 'TK cấp sẵn');
  v_qty := GREATEST(1, COALESCE(v_order.quantity, 1));

  SELECT k INTO v_actual_key
  FROM public.products p,
       LATERAL jsonb_object_keys(COALESCE(p.manual_stocks, '{}'::jsonb)) AS k
  WHERE p.id = v_order.product_id
    AND LOWER(TRIM(k)) = LOWER(TRIM(v_key))
  LIMIT 1;

  v_actual_key := COALESCE(v_actual_key, v_key);

  UPDATE public.products
  SET manual_stocks = jsonb_set(
    COALESCE(manual_stocks, '{}'::jsonb),
    ARRAY[v_actual_key],
    to_jsonb(GREATEST(0, COALESCE((manual_stocks ->> v_actual_key)::integer, 0) - v_qty)),
    true
  )
  WHERE id = v_order.product_id;

  UPDATE public.orders
  SET status = 'pending_manual',
      is_manual = true
  WHERE order_code = v_order.order_code;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.fulfill_manual_order(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fulfill_manual_order(text) TO service_role;

-- 2.5. Điều chỉnh số dư ví nguyên tử & ghi nhận giao dịch chống cộng/hoàn tiền đúp
CREATE OR REPLACE FUNCTION public.adjust_wallet_balance(
  p_user_id uuid,
  p_delta bigint,
  p_type text,
  p_ref text,
  p_note text DEFAULT NULL
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_balance bigint;
  v_next    bigint;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'Thiếu p_user_id ví người dùng';
  END IF;
  IF p_type NOT IN ('topup', 'purchase', 'refund') THEN
    RAISE EXCEPTION 'Loại giao dịch ví không hợp lệ: %', p_type;
  END IF;
  IF LENGTH(TRIM(COALESCE(p_ref, ''))) = 0 THEN
    RAISE EXCEPTION 'Thiếu mã tham chiếu reference_id';
  END IF;
  IF p_delta = 0 THEN
    RAISE EXCEPTION 'Số tiền biến động phải khác 0';
  END IF;
  IF p_type IN ('topup', 'refund') AND p_delta <= 0 THEN
    RAISE EXCEPTION 'Giao dịch % phải có p_delta > 0', p_type;
  END IF;
  IF p_type = 'purchase' AND p_delta >= 0 THEN
    RAISE EXCEPTION 'Giao dịch purchase phải có p_delta < 0';
  END IF;

  INSERT INTO public.user_wallets (user_id, balance)
  VALUES (p_user_id, 0)
  ON CONFLICT (user_id) DO NOTHING;

  SELECT balance INTO v_balance
  FROM public.user_wallets
  WHERE user_id = p_user_id
  FOR UPDATE;

  v_next := v_balance + p_delta;
  IF v_next < 0 THEN
    RAISE EXCEPTION 'Số dư ví không đủ (hiện có %đ)', v_balance;
  END IF;

  INSERT INTO public.wallet_transactions (user_id, type, amount, balance_after, reference_id, note)
  VALUES (p_user_id, p_type, p_delta, v_next, TRIM(p_ref), p_note);

  UPDATE public.user_wallets
  SET balance = v_next,
      updated_at = now()
  WHERE user_id = p_user_id;

  RETURN v_next;
END;
$$;

REVOKE ALL ON FUNCTION public.adjust_wallet_balance(uuid, bigint, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.adjust_wallet_balance(uuid, bigint, text, text, text) TO service_role;

CREATE OR REPLACE FUNCTION public.deduct_wallet_balance(
  p_user_id uuid,
  p_amount bigint,
  p_ref text,
  p_note text DEFAULT NULL
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Số tiền trừ ví phải lớn hơn 0';
  END IF;
  RETURN public.adjust_wallet_balance(p_user_id, -p_amount, 'purchase', p_ref, p_note);
END;
$$;

REVOKE ALL ON FUNCTION public.deduct_wallet_balance(uuid, bigint, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.deduct_wallet_balance(uuid, bigint, text, text) TO service_role;

CREATE OR REPLACE FUNCTION public.refund_wallet_balance(
  p_user_id uuid,
  p_amount bigint,
  p_ref text,
  p_note text DEFAULT NULL
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Số tiền hoàn ví phải lớn hơn 0';
  END IF;
  RETURN public.adjust_wallet_balance(p_user_id, p_amount, 'refund', p_ref, p_note);
END;
$$;

REVOKE ALL ON FUNCTION public.refund_wallet_balance(uuid, bigint, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refund_wallet_balance(uuid, bigint, text, text) TO service_role;

CREATE OR REPLACE FUNCTION public.update_order_note(
  p_order_id text,
  p_note text
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_clean text := LEFT(TRIM(COALESCE(p_note, '')), 200);
  v_updated text;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Vui lòng đăng nhập để lưu ghi chú.';
  END IF;
  UPDATE public.orders
  SET user_note = NULLIF(v_clean, '')
  WHERE order_code = TRIM(COALESCE(p_order_id, ''))
    AND user_id = v_uid
  RETURNING order_code INTO v_updated;

  IF v_updated IS NULL THEN
    RAISE EXCEPTION 'Không tìm thấy đơn hàng thuộc tài khoản của bạn.';
  END IF;
  RETURN v_clean;
END;
$$;

REVOKE ALL ON FUNCTION public.update_order_note(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_order_note(text, text) TO authenticated;

-- -----------------------------------------------------------------------------
-- 3. ROW LEVEL SECURITY (RLS)
-- -----------------------------------------------------------------------------

-- 3.1. products: anon và authenticated chỉ được phép SELECT danh sách gói
ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
REVOKE INSERT, UPDATE, DELETE ON public.products FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.products TO anon, authenticated;
DROP POLICY IF EXISTS "Allow anon read products" ON public.products;
CREATE POLICY "Allow anon read products"
  ON public.products
  FOR SELECT
  TO anon
  USING (true);

DROP POLICY IF EXISTS "Allow authenticated read products" ON public.products;
CREATE POLICY "Allow authenticated read products"
  ON public.products
  FOR SELECT
  TO authenticated
  USING (true);

-- 3.2. inventory_keys: khóa hoàn toàn truy cập trực tiếp của anon & authenticated (chỉ đếm qua RPC get_product_stocks)
ALTER TABLE public.inventory_keys ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow anon read inventory_keys" ON public.inventory_keys;
REVOKE ALL ON public.inventory_keys FROM PUBLIC, anon, authenticated;

-- 3.3. orders: khóa INSERT/UPDATE/DELETE trực tiếp; user chỉ SELECT được đơn của chính mình
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow anon read orders" ON public.orders;
DROP POLICY IF EXISTS "Allow anon insert pending orders" ON public.orders;
DROP POLICY IF EXISTS "Allow user read own orders" ON public.orders;
REVOKE ALL ON public.orders FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.orders TO authenticated;

CREATE POLICY "Allow user read own orders"
  ON public.orders
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

-- 3.4. promo_codes: anon/authenticated chỉ được đọc mã đang bật (is_active = true), khóa ghi
ALTER TABLE public.promo_codes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.promo_codes FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.promo_codes TO anon, authenticated;
DROP POLICY IF EXISTS "Allow anon read active promo_codes" ON public.promo_codes;
CREATE POLICY "Allow anon read active promo_codes"
  ON public.promo_codes
  FOR SELECT
  TO anon, authenticated
  USING (is_active = true);

-- 3.5. user_wallets: chỉ user đọc ví của chính mình, cấm hoàn toàn ghi từ client
ALTER TABLE public.user_wallets ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow user read own wallet" ON public.user_wallets;
REVOKE ALL ON public.user_wallets FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.user_wallets TO authenticated;

CREATE POLICY "Allow user read own wallet"
  ON public.user_wallets
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

-- 3.6. wallet_transactions: chỉ user đọc lịch sử của chính mình, cấm ghi từ client
ALTER TABLE public.wallet_transactions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow user read own wallet_transactions" ON public.wallet_transactions;
REVOKE ALL ON public.wallet_transactions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.wallet_transactions TO authenticated;

CREATE POLICY "Allow user read own wallet_transactions"
  ON public.wallet_transactions
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);
