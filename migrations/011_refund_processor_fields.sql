-- D8: Stripe / processor refund tracking on refund_cases
ALTER TABLE refund_cases
  ADD COLUMN IF NOT EXISTS processor_status TEXT,
  ADD COLUMN IF NOT EXISTS processor_refund_id TEXT,
  ADD COLUMN IF NOT EXISTS processor_error TEXT;
