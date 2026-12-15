CREATE TABLE IF NOT EXISTS public.alipay_orders (
  out_trade_no TEXT PRIMARY KEY,
  trade_no TEXT UNIQUE,
  amount INTEGER NOT NULL CHECK (amount > 0),
  status TEXT NOT NULL CHECK (status IN ('pending', 'paid', 'expired')),
  created_at TIMESTAMPTZ NOT NULL
);

ALTER TABLE public.alipay_orders ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.alipay_orders FROM anon, authenticated;
GRANT ALL ON TABLE public.alipay_orders TO service_role;
