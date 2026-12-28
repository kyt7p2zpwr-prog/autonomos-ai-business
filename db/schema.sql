-- Real-world business engine foundation (PostgreSQL 15+).
-- Monetary values are integer minor units (e.g. kuruş), never floating point.
-- External actions are proposals until explicitly approved and confirmed by a provider.
CREATE TABLE IF NOT EXISTS workspaces (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), name TEXT NOT NULL,
 base_currency CHAR(3) NOT NULL DEFAULT 'TRY', created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS businesses (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
 name TEXT NOT NULL, legal_status TEXT NOT NULL DEFAULT 'unregistered' CHECK (legal_status IN ('unregistered','registration_pending','registered','suspended')),
 status TEXT NOT NULL DEFAULT 'research' CHECK (status IN ('research','building','selling','paused','closed')),
 description TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS agents (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
 role TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','retired')),
 policy JSONB NOT NULL DEFAULT '{}'::jsonb, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE (business_id, role)
);
CREATE TABLE IF NOT EXISTS opportunities (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
 title TEXT NOT NULL, problem TEXT NOT NULL, target_customer TEXT NOT NULL, evidence JSONB NOT NULL DEFAULT '[]'::jsonb,
 estimated_cost_minor BIGINT NOT NULL DEFAULT 0 CHECK (estimated_cost_minor >= 0),
 proposed_price_minor BIGINT NOT NULL DEFAULT 0 CHECK (proposed_price_minor >= 0),
 status TEXT NOT NULL DEFAULT 'research' CHECK (status IN ('research','validated','rejected','selected')),
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS products (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
 opportunity_id UUID REFERENCES opportunities(id) ON DELETE SET NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
 price_minor BIGINT NOT NULL CHECK (price_minor >= 0), currency CHAR(3) NOT NULL DEFAULT 'TRY',
 status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','ready','published','paused','retired')),
 public_url TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS customers (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
 email TEXT, display_name TEXT, consent_status TEXT NOT NULL DEFAULT 'unknown'
 CHECK (consent_status IN ('unknown','granted','withdrawn')), created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS orders (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
 customer_id UUID REFERENCES customers(id) ON DELETE SET NULL, product_id UUID NOT NULL REFERENCES products(id),
 quantity INTEGER NOT NULL CHECK (quantity > 0), total_minor BIGINT NOT NULL CHECK (total_minor >= 0),
 currency CHAR(3) NOT NULL DEFAULT 'TRY', status TEXT NOT NULL DEFAULT 'pending'
 CHECK (status IN ('pending','paid','fulfilled','refunded','cancelled','failed')),
 provider_order_id TEXT UNIQUE, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS payment_events (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
 provider TEXT NOT NULL, provider_event_id TEXT NOT NULL, event_type TEXT NOT NULL,
 amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0), currency CHAR(3) NOT NULL,
 verified BOOLEAN NOT NULL DEFAULT false, raw_event JSONB NOT NULL DEFAULT '{}'::jsonb,
 received_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE (provider, provider_event_id)
);
CREATE TABLE IF NOT EXISTS ledger_entries (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
 order_id UUID REFERENCES orders(id) ON DELETE SET NULL,
 entry_type TEXT NOT NULL CHECK (entry_type IN ('revenue','expense','refund','fee','tax','adjustment')),
 amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0), currency CHAR(3) NOT NULL DEFAULT 'TRY',
 source TEXT NOT NULL, external_reference TEXT, description TEXT NOT NULL DEFAULT '',
 occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(), created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS action_approvals (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
 agent_id UUID REFERENCES agents(id) ON DELETE SET NULL, action_type TEXT NOT NULL, payload JSONB NOT NULL,
 risk_level TEXT NOT NULL DEFAULT 'medium' CHECK (risk_level IN ('low','medium','high')),
 status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','executing','succeeded','failed','expired')),
 idempotency_key TEXT NOT NULL UNIQUE, approved_at TIMESTAMPTZ, executed_at TIMESTAMPTZ, result JSONB,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS audit_events (
 id BIGSERIAL PRIMARY KEY, workspace_id UUID REFERENCES workspaces(id) ON DELETE SET NULL,
 business_id UUID REFERENCES businesses(id) ON DELETE SET NULL,
 actor_type TEXT NOT NULL CHECK (actor_type IN ('user','agent','system','provider')),
 actor_id TEXT, event_type TEXT NOT NULL, details JSONB NOT NULL DEFAULT '{}'::jsonb,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_businesses_workspace ON businesses(workspace_id);
CREATE INDEX IF NOT EXISTS idx_opportunities_business_status ON opportunities(business_id,status);
CREATE INDEX IF NOT EXISTS idx_orders_business_created ON orders(business_id,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ledger_business_occurred ON ledger_entries(business_id,occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_approvals_business_status ON action_approvals(business_id,status);
CREATE INDEX IF NOT EXISTS idx_audit_business_created ON audit_events(business_id,created_at DESC);

-- Add auditable consent metadata without overwriting existing customer records.
ALTER TABLE customers ADD COLUMN IF NOT EXISTS consent_at TIMESTAMPTZ;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS consent_source TEXT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS consent_purpose TEXT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS privacy_notice_version TEXT;


-- Durable queue for the outbound-only local Ollama worker.
CREATE TABLE IF NOT EXISTS ai_worker_jobs (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
 agent_id UUID REFERENCES agents(id) ON DELETE SET NULL,
 job_type TEXT NOT NULL CHECK (job_type IN ('business_proposal')),
 payload JSONB NOT NULL,
 result JSONB,
 status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','leased','completed','failed')),
 attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
 lease_token UUID,
 lease_owner TEXT,
 lease_expires_at TIMESTAMPTZ,
 last_error TEXT,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ai_worker_jobs_queue
 ON ai_worker_jobs(status, created_at) WHERE status IN ('queued','leased');
CREATE INDEX IF NOT EXISTS idx_ai_worker_jobs_business
 ON ai_worker_jobs(business_id, created_at DESC);
-- A verified provider payment may create at most one gross-revenue ledger entry per order.
CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_verified_payment_once
 ON ledger_entries(order_id)
 WHERE order_id IS NOT NULL AND entry_type = 'revenue' AND source = 'verified_payment';


-- Durable owner notifications. Database triggers keep order/payment state changes
-- and notification creation in the same transaction, including provider callbacks.
CREATE TABLE IF NOT EXISTS owner_notifications (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
 order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
 event_type TEXT NOT NULL CHECK (event_type IN ('order.created','payment.verified','order.fulfilled')),
 title TEXT NOT NULL,
 message TEXT NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 read_at TIMESTAMPTZ,
 UNIQUE (business_id, order_id, event_type)
);
CREATE INDEX IF NOT EXISTS idx_owner_notifications_unread
 ON owner_notifications(business_id, created_at DESC) WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_owner_notifications_business
 ON owner_notifications(business_id, created_at DESC);

CREATE OR REPLACE FUNCTION notify_owner_on_order_event() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
 product_label TEXT;
 notification_type TEXT;
 notification_title TEXT;
 notification_message TEXT;
BEGIN
 SELECT name INTO product_label FROM products WHERE id = NEW.product_id;
 IF TG_OP = 'INSERT' THEN
   notification_type := 'order.created';
   notification_title := 'Yeni sipariş';
   notification_message := COALESCE(product_label, 'Ürün') || ' için yeni sipariş oluşturuldu. Ödeme henüz doğrulanmış değil.';
 ELSIF OLD.status IS DISTINCT FROM NEW.status AND NEW.status = 'paid' THEN
   notification_type := 'payment.verified';
   notification_title := 'Ödeme doğrulandı';
   notification_message := COALESCE(product_label, 'Ürün') || ' siparişinin ödemesi sunucu tarafından doğrulandı.';
 ELSIF OLD.status IS DISTINCT FROM NEW.status AND NEW.status = 'fulfilled' THEN
   notification_type := 'order.fulfilled';
   notification_title := 'Sipariş teslim edildi';
   notification_message := COALESCE(product_label, 'Ürün') || ' siparişi teslim edildi olarak kaydedildi.';
 ELSE
   RETURN NEW;
 END IF;
 INSERT INTO owner_notifications (business_id, order_id, event_type, title, message)
 VALUES (NEW.business_id, NEW.id, notification_type, notification_title, notification_message)
 ON CONFLICT (business_id, order_id, event_type) DO NOTHING;
 RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_owner_notification_order_insert ON orders;
CREATE TRIGGER trg_owner_notification_order_insert
 AFTER INSERT ON orders FOR EACH ROW EXECUTE FUNCTION notify_owner_on_order_event();
DROP TRIGGER IF EXISTS trg_owner_notification_order_status ON orders;
CREATE TRIGGER trg_owner_notification_order_status
 AFTER UPDATE OF status ON orders FOR EACH ROW EXECUTE FUNCTION notify_owner_on_order_event();
