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
 provider_order_id TEXT UNIQUE, idempotency_key UUID UNIQUE, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS idempotency_key UUID;
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_idempotency_key ON orders(idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS iyzico_checkout_sessions (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
 token TEXT NOT NULL UNIQUE,
 conversation_id TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'initialized' CHECK (status IN ('initialized','succeeded','failed','review','mismatch')),
 provider_result JSONB NOT NULL DEFAULT '{}'::jsonb,
 expires_at TIMESTAMPTZ NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE iyzico_checkout_sessions ADD COLUMN IF NOT EXISTS payment_page_url TEXT;
CREATE INDEX IF NOT EXISTS idx_iyzico_checkout_sessions_order ON iyzico_checkout_sessions(order_id, created_at DESC);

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


-- Durable autonomous operating cycles. Tasks are plans until a separately
-- authorized executor performs an external action.
CREATE TABLE IF NOT EXISTS autonomy_runs (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
 status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','failed','paused')),
 trigger TEXT NOT NULL DEFAULT 'manual' CHECK (trigger IN ('manual','scheduled','system')),
 idempotency_key TEXT NOT NULL UNIQUE,
 summary JSONB NOT NULL DEFAULT '{}'::jsonb,
 started_at TIMESTAMPTZ,
 finished_at TIMESTAMPTZ,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS autonomy_tasks (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 run_id UUID NOT NULL REFERENCES autonomy_runs(id) ON DELETE CASCADE,
 business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
 agent_id UUID REFERENCES agents(id) ON DELETE SET NULL,
 task_type TEXT NOT NULL CHECK (task_type IN ('market_research','opportunity_validation','product_planning','growth_planning','sales_analysis','finance_compliance_review')),
 title TEXT NOT NULL,
 instructions TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','leased','completed','failed','blocked')),
 input JSONB NOT NULL DEFAULT '{}'::jsonb,
 result JSONB,
 attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
 lease_token UUID,
 lease_owner TEXT,
 lease_expires_at TIMESTAMPTZ,
 last_error TEXT,
 idempotency_key TEXT NOT NULL UNIQUE,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_autonomy_tasks_queue
 ON autonomy_tasks(status, created_at) WHERE status IN ('queued','leased');
CREATE INDEX IF NOT EXISTS idx_autonomy_tasks_run
 ON autonomy_tasks(run_id, created_at);

-- Keep the database task-type constraint aligned with the autonomy plan.
-- Drop/recreate is idempotent and upgrades existing databases safely.
ALTER TABLE autonomy_tasks DROP CONSTRAINT IF EXISTS autonomy_tasks_task_type_check;
ALTER TABLE autonomy_tasks ADD CONSTRAINT autonomy_tasks_task_type_check
 CHECK (task_type IN (
   'market_research','opportunity_validation','product_planning',
   'growth_planning','sales_analysis','strategy_evaluation',
   'finance_compliance_review'
 ));


-- Provenance-preserving public research evidence collected from curated official feeds.
CREATE TABLE IF NOT EXISTS research_evidence (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
 source_id TEXT NOT NULL,
 source_name TEXT NOT NULL,
 publisher TEXT NOT NULL,
 source_kind TEXT NOT NULL,
 title TEXT NOT NULL,
 source_url TEXT NOT NULL,
 published_at TIMESTAMPTZ,
 observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 excerpt TEXT NOT NULL DEFAULT '',
 content_hash CHAR(64) NOT NULL,
 metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 UNIQUE (business_id, content_hash),
 CHECK (source_url ~ '^https://')
);
CREATE INDEX IF NOT EXISTS idx_research_evidence_business_observed
 ON research_evidence(business_id, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_research_evidence_source
 ON research_evidence(source_id, published_at DESC);

-- Durable learning memory. Agent analysis is never treated as verified market
-- evidence or revenue; evidence references must point to stored source records.
CREATE TABLE IF NOT EXISTS autonomy_learning_records (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
 run_id UUID NOT NULL REFERENCES autonomy_runs(id) ON DELETE CASCADE,
 task_id UUID NOT NULL UNIQUE REFERENCES autonomy_tasks(id) ON DELETE CASCADE,
 task_type TEXT NOT NULL,
 learning_text TEXT NOT NULL,
 evidence_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
 evidence_status TEXT NOT NULL DEFAULT 'unverified_analysis'
   CHECK (evidence_status IN ('unverified_analysis','source_linked_analysis')),
 verified_outcome BOOLEAN NOT NULL DEFAULT false,
 verification_source TEXT,
 verified_at TIMESTAMPTZ,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE autonomy_learning_records ADD COLUMN IF NOT EXISTS verification_source TEXT;
ALTER TABLE autonomy_learning_records ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ;
ALTER TABLE autonomy_learning_records DROP CONSTRAINT IF EXISTS autonomy_learning_records_verified_outcome_check;
ALTER TABLE autonomy_learning_records DROP CONSTRAINT IF EXISTS autonomy_learning_records_verification_check;
ALTER TABLE autonomy_learning_records ADD CONSTRAINT autonomy_learning_records_verification_check
 CHECK (
   (verified_outcome = false AND verification_source IS NULL AND verified_at IS NULL)
   OR
   (verified_outcome = true AND verification_source IS NOT NULL AND length(trim(verification_source)) > 0 AND verified_at IS NOT NULL)
 );
CREATE INDEX IF NOT EXISTS idx_autonomy_learning_business_created
 ON autonomy_learning_records(business_id, created_at DESC);



-- Authenticated worker presence. A worker is online only while its heartbeat is fresh.
CREATE TABLE IF NOT EXISTS autonomy_workers (
 worker_id TEXT PRIMARY KEY CHECK (worker_id ~ '^[a-zA-Z0-9._-]{3,80}$'),
 status TEXT NOT NULL DEFAULT 'online' CHECK (status IN ('online','offline')),
 model TEXT NOT NULL DEFAULT 'unknown',
 worker_version TEXT NOT NULL DEFAULT 'unknown',
 last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_autonomy_workers_last_seen ON autonomy_workers(last_seen_at DESC);


-- Opt-in recurring autonomy schedules. Disabled by default; only runs while
-- the gateway process is awake and a trusted worker heartbeat is fresh.
CREATE TABLE IF NOT EXISTS autonomy_schedules (
 business_id UUID PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
 enabled BOOLEAN NOT NULL DEFAULT false,
 interval_hours INTEGER NOT NULL DEFAULT 24 CHECK (interval_hours BETWEEN 1 AND 168),
 next_run_at TIMESTAMPTZ,
 last_run_at TIMESTAMPTZ,
 lease_until TIMESTAMPTZ,
 last_error TEXT,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 CHECK ((enabled = false) OR next_run_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_autonomy_schedules_due
 ON autonomy_schedules(next_run_at) WHERE enabled = true;
