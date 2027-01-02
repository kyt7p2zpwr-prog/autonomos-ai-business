# JARVIS! AI Business

JARVIS! is being converted from a virtual business simulator into a real-world autonomous business operating platform. The legacy browser simulator still exists and uses virtual money only. It must never be represented as real trading activity.

## Public website prepared for payment-provider review

The public root URL serves the JARVIS service information site; the legacy simulator/admin UI is preserved at `/app`. Public pages are available at `/hizmetler`, `/mesafeli-satis`, `/iptal-iade`, `/gizlilik`, `/kvkk`, and `/iletisim`.

No paid offer is currently confirmed or published. The public pages describe JARVIS as a multi-business-model AI business platform; candidate models include software/API, digital assets, content/media, licensing, subscriptions, professional services, affiliate/commission, marketplaces, advertising, and partnerships. These are evaluation areas, not claims that each offer is already available or generating revenue. The database currently contains draft product records only. Seller identity, address, tax/invoice process, contact details, privacy disclosures, and final legal notices must be verified before any public sale. Checkout remains disabled until an actual offer and price are explicitly approved, required seller/legal details are completed, and the sandbox/live payment flow is tested.

The previous simulator UI is preserved at `/app`. The public site is a review draft, not yet confirmed sales-ready or deployed from the current development branch. iyzico approval is not guaranteed.

## Current real-business backend foundation

- Node.js HTTP gateway; provider credentials stay server-side.
- Portable PostgreSQL schema in `db/schema.sql`.
- Optional PostgreSQL connection pool in `db/client.js`.
- Explicit schema migration command: `npm run db:migrate`.
- Authenticated workspace and business creation APIs.
- Each new business receives six initial agent-role records.
- Evidence-backed opportunity records require HTTPS source URLs and observation timestamps.
- Product records start as drafts; publishing requires explicit owner confirmation. Public checkout is a separate, disabled-by-default flow and does not imply customer acquisition or fulfilment.
- The API never counts a sale or revenue without a verified payment-provider event and reconciliation.

## Environment variables

Required for the private owner APIs:
- `SIM_ACCESS_TOKEN`: private access token. Never commit it.

Optional database:
- `DATABASE_URL`: standard PostgreSQL connection string. Use a provider connection string with TLS enabled (for Neon, use the pooled connection string with `sslmode=require`).

Optional model provider (not needed for database functions):
- `AI_BASE_URL`: OpenAI-compatible API base URL (default `https://api.openai.com/v1`).
- `AI_API_KEY`: provider key, server-side only.
- `AI_MODEL`: model identifier (default `gpt-4o-mini`).
- `PAYMENT_WEBHOOK_SECRET_<PROVIDER>`: provider-specific shared secret for the normalized webhook adapter, at least 32 characters. Never commit it or expose it to the browser.
- `IYZICO_API_KEY` and `IYZICO_SECRET_KEY`: iyzico API credentials, server-side only.
- `IYZICO_BASE_URL`: exactly `https://sandbox-api.iyzipay.com` for sandbox or `https://api.iyzipay.com` for live. Defaults to sandbox.
- `IYZICO_CHECKOUT_ENABLED`: must be explicitly set to `true` to enable Checkout Form initialization; defaults to disabled.
- `PUBLIC_BASE_URL`: public HTTPS site origin used to construct the iyzico callback URL.
- `PUBLIC_CHECKOUT_ENABLED`: separate public order/checkout feature gate; defaults to disabled.
- `PUBLIC_PRIVACY_NOTICE_VERSION`: exact published notice version required when creating a public order; leave unset until final notices are approved.
- `PORT`: hosting platform supplied port.

Optional local AI worker:
- `AI_WORKER_TOKEN`: a separately generated random secret of at least 32 characters. Set the same value in the gateway service and the trusted local worker environment. Never commit it or put it in browser code.
- `JARVIS_API_URL`: the HTTPS gateway URL, set only on the local worker.
- `OLLAMA_BASE_URL`: local Ollama URL (default `http://127.0.0.1:11434`).
- `OLLAMA_MODEL`: locally installed Ollama model (default `qwen2.5:3b`).
- `JARVIS_WORKER_ID`: stable worker identifier (default `windows-local-01`).
- `JARVIS_POLL_MS`: worker polling interval in milliseconds (default `4000`).

The local worker is optional and must run on a trusted machine with Ollama available. It is not a hosted always-on worker; when the machine is off or disconnected, queued jobs wait. On Windows, run `powershell -ExecutionPolicy Bypass -File .\\workers\\start-worker.ps1`; it checks gateway health and the local model, prompts for the token without echoing it, then starts the worker. The token must already be configured on the gateway. Do not configure paid services or add a new hosting resource without an explicit budget decision.

No AI calls occur until a provider key is explicitly configured. Paid model use, advertising, purchases, external messages and legal commitments remain approval-gated.

## Database setup

1. Create a PostgreSQL database with a provider account.
2. Set `DATABASE_URL` in the hosting provider's secret/environment settings. Never put it in GitHub or frontend code.
3. Deploy the Node service with `npm install` and `npm start`.
4. On startup, the service applies the additive schema under a PostgreSQL advisory lock. The schema uses `CREATE TABLE/INDEX IF NOT EXISTS`; no data is dropped.
5. Verify `GET /api/real/status` reports `databaseConfigured: true` and `databaseConnected: true`.

For a trusted terminal, the same idempotent migration can also be run manually with `npm run db:migrate`.

## Real-business API

All `/api/real/*` endpoints except the status endpoint require the signed browser session or private bearer token. The session is short-lived and same-origin protected.

- `GET /api/real/status`: database configuration and connectivity only; never returns credentials.
- `GET|POST /api/real/workspaces`: list or create owner workspaces.
- `GET|POST /api/real/businesses`: list or create businesses; creation also seeds the six agent-role records and an audit event.
- `GET|POST /api/real/opportunities`: list or create research opportunities. Creation requires source URLs and observation timestamps. New records remain in `research`, not validated.
- `GET|POST /api/real/products`: list or create product drafts. A draft is not published or purchasable.
- `POST /api/real/products/:id/publish`: publish a complete draft only when the owner sends `confirmPublish: true`; requires a description of at least 30 characters and a positive server-stored price. Publishing is audit-logged.
- `GET /store/:id`: public product detail endpoint for published products only. It returns no customer/business private data; purchasing is handled separately by the gated `/satinal` checkout flow.
- `GET /api/real/agents?businessId=...`: list the six seeded agent-role records for one business.
- `GET|POST /api/real/customers`: list or create customer records. Creation requires an explicit consent flag plus recorded consent source, purpose, timestamp (server-generated), and privacy-notice version. This records an auditable assertion; it does not independently prove who clicked or that a legally sufficient notice was shown.
- `GET|POST /api/real/orders`: list orders or create a pending order for a published product. The server calculates the total from the database price; clients cannot set the amount. Order creation does not charge the customer and returns `payment.status: not_started`.

### Native iyzico Checkout Form adapter

- `GET /api/checkout/catalog` lists only published products belonging to businesses explicitly in `selling` status. It returns an empty, disabled catalog by default.\n- `POST /api/checkout/orders` creates a pending public order only when both checkout gates are enabled, the current privacy-notice version is accepted, and the product is published for a selling business. Price is loaded from PostgreSQL; clients cannot set it.\n- `POST /api/checkout/iyzico/initialize` initializes a hosted iyzico Checkout Form for an existing pending order. The server loads the amount and item from PostgreSQL; clients cannot set the price.
- The browser must submit buyer identity/contact and billing-address fields required by iyzico. Those values are sent server-to-server to iyzico and are not written to JARVIS customer tables by this adapter. The buyer's Turkish identity number is sensitive personal data; collect it only when the actual iyzico flow requires it and disclose the purpose before enabling checkout.
- `POST /api/payments/iyzico/callback` receives the provider token and independently calls iyzico's Retrieve endpoint. JARVIS only marks an order paid when the retrieved payment status is SUCCESS, fraudStatus is 1, the basket ID matches, and both price and paidPrice match the database order total and currency.
- Gross revenue and the commission/fee amounts returned by iyzico are ledgered separately. Fraud review (fraudStatus 0), failed payment, amount mismatch, and provider errors do not mark the order paid.
- Checkout is disabled unless `IYZICO_CHECKOUT_ENABLED=true`, valid server-side credentials are configured, `PUBLIC_BASE_URL` is HTTPS, the order exists and is pending, and the product/order data is valid. Sandbox must be tested before any live credentials are configured.
- The public buyer checkout UI is available at `/satinal`, but actual purchases remain disabled unless both checkout feature gates and all required configuration are enabled. Verified seller disclosures, matching the selected product/price across the site and database, tax/invoice process, final legal review, and a real sandbox verification remain release blockers. Do not enable live checkout or submit the site for provider review until those are complete.

Official implementation references: https://docs.iyzico.com/en/payment-methods/checkoutform/cf-implementation/cf-initialize and https://docs.iyzico.com/en/payment-methods/checkoutform/cf-implementation/cf-retrieve

### Payment webhook adapter (normalized HMAC contract)

- `POST /api/payments/webhook/:provider` is a public provider callback; it does not use the owner browser session. It is rate-limited and requires a configured `PAYMENT_WEBHOOK_SECRET_<PROVIDER>`.
- The adapter verifies `x-jarvis-signature` as a hex HMAC-SHA256 of the exact raw UTF-8 request body using that provider's secret. Secrets must be at least 32 characters. Event IDs are idempotent per provider.
- The signed JSON body must be normalized to: `{ "orderId": "<UUID>", "providerEventId": "<unique-id>", "eventType": "payment.succeeded|payment.failed|payment.refunded|payment.partially_refunded|payment.fee", "amountMinor": 12345, "currency": "TRY" }`.
- A successful payment must exactly match the order amount and currency before the order is marked paid and gross revenue is recorded. Full and partial refunds create refund ledger entries. Invalid signatures and mismatched totals are rejected; duplicate events do not create duplicate entries.
- This is a generic normalized adapter contract, not a claim that iyzico, Stripe, PayTR or another provider's native webhook signature/payload is already integrated. A provider-specific trusted adapter or gateway must verify the provider's native signature and map its event into this contract before forwarding it. Do not point a live provider directly at this endpoint until that adapter is implemented and tested.
- Provider processing fees and settlement/bank reconciliation are not yet imported automatically. Net proceeds must not be reported until those records are independently reconciled.

Money is stored as integer minor units (kuruş). Product and opportunity IDs are checked against their business association. The legacy `/api/real/orders` endpoint creates pending orders only; the separate public iyzico Checkout Form flow is gated and remains disabled by default. An order is not marked paid until the provider Retrieve result passes the required status, fraud, basket, amount and currency checks. Fulfilment and bank settlement reconciliation are not automated. Customer records require an explicit consent flag and auditable metadata (source, purpose, server timestamp, notice version) and are scoped to the business workspace. The API metadata is not, by itself, proof of legally valid consent.

## Public research evidence ingestion

The free-first research connector reads two curated official public feeds and three fixed World Bank indicators:
- ECB press releases: `https://www.ecb.europa.eu/rss/press.html`
- Eurostat statistical dataset updates: `https://ec.europa.eu/eurostat/api/dissemination/catalogue/rss/en/statistics-update.rss`
- World Bank Indicators API: GDP (current US$), population, and internet use for countries with a latest non-empty observation.

The connector does not accept arbitrary URLs. It uses fixed HTTPS endpoints and indicator codes, rejects redirects, limits response size and request time, and validates feed item links against their publisher hosts. It stores title, publisher, source URL, publication time when supplied, observation time, a short cleaned excerpt, source type, and a content hash. World Bank records also retain country code, indicator code, observation year, unit, and numeric value. Duplicate items for the same business are ignored. Full feed/article bodies are not copied.

Authenticated endpoints:
- `POST /api/real/research/ingest` with `businessId`: fetches the curated public sources and stores new evidence.
- `GET /api/real/research/evidence?businessId=...`: lists evidence with provenance.

The next autonomy cycle receives up to six recent records per source (maximum 30), preventing one high-volume indicator from crowding out the other publishers. Agents must distinguish source facts from hypotheses and explicitly state when evidence is insufficient. Agent instructions are business-model neutral: they compare software/API, digital assets, content, licensing, subscriptions, services, affiliate/commission, marketplaces, advertising, partnerships, and other lawful models rather than defaulting to e-commerce. They must prioritize free/low-cost tests and keep virtual simulation values separate from verified real-world results. Official publication notices and macroeconomic indicators provide market context, not proof of customer demand, willingness to pay, or revenue. World Bank observations are period-based and may be older than the ingestion time. Before a six-agent autonomy run starts, the gateway checks evidence freshness and automatically refreshes sources when the newest record is older than six hours. The dashboard also retains a manual refresh button. This is on-demand refresh, not an always-on scheduler; no paid search API is enabled.

Source documentation:
- Eurostat describes its statistical REST APIs as free programmatic access: https://ec.europa.eu/eurostat/en/web/user-guides/data-browser/api-data-access/api-introduction
- Eurostat explains its RSS feeds: https://ec.europa.eu/eurostat/en/web/rss/
- ECB lists its public RSS news feeds: https://www.ecb.europa.eu/home/html/rss.en.html
- World Bank confirms that API keys are no longer necessary for Indicators API access: https://datahelpdesk.worldbank.org/knowledgebase/articles/889392-about-the-indicators-api
- World Bank documents the JSON format and indicator query structure: https://datahelpdesk.worldbank.org/knowledgebase/articles/898581-api-basic-call-structures

## Autonomous agent orchestration (initial implementation)

- `POST /api/real/autonomy/runs` starts an idempotent six-role operating cycle for a business. Supply `businessId`, an 8-160 character `idempotencyKey`, and optionally `trigger` (`manual`, `scheduled`, or `system`).
- `GET /api/real/autonomy/tasks?businessId=...` lists task state; optionally filter by `runId`.
- The local worker polls `/api/worker/autonomy/next` and submits analysis to `/api/worker/autonomy/complete`. These endpoints require the separately configured `AI_WORKER_TOKEN`.
- Each cycle creates six distinct tasks: market research, opportunity validation, product planning, growth planning, sales analysis, and finance/compliance review. Tasks use bounded 120-second leases, retry expired leases at most three times, and are auditable.
- The worker produces analysis only. It does not publish, message customers, spend money, sign contracts, register companies, or claim revenue. External execution adapters and policy enforcement remain a separate unfinished stage.
- A cycle is started explicitly through the authenticated owner API; recurring scheduling is not yet enabled.

## Existing AI endpoints

- `GET /api/health`: gateway health and AI-key presence (no secrets).
- `POST /api/agent/decide` and `POST /api/agent/round`: legacy simulator decision endpoints. Their decisions apply to virtual simulation only.

## Local development

```sh
npm install
npm start
```

For a local database, set `DATABASE_URL` then run `npm run db:migrate`.

## Truthful release criteria

JARVIS is an autonomous business-creation and operations platform, not primarily an online store. A production-ready autonomous company must demonstrate:
- Evidence-backed market research with source URLs, observation timestamps, and explicit confidence/unknowns.
- Agent coordination with durable tasks, dependencies, retries, audit history, and measurable outcomes.
- A strategy loop that compares predictions with observed outcomes and updates plans without fabricating results.
- Real-world execution adapters with least-privilege credentials, jurisdiction-aware policy checks, idempotency, rate limits, and approval gates for spending, external messages, contracts, account creation, and other consequential actions.
- Verified financial records for any real receipts, expenses, refunds, fees, and net proceeds; virtual simulation balances must remain separate.
- A tested pause/stop control, failure recovery, monitoring, and an operator-visible activity log.

A product storefront or payment provider may be used as one optional revenue channel, but neither is a prerequisite nor the definition of JARVIS. Until the relevant evidence exists, describe outcomes as research, plans, prototypes, pending actions, or simulated values—not completed real-world work, revenue, cash, or profit.


## Public website checkout (gated)

- Public pages are served from the existing gateway website; the buyer checkout is available at `/satinal`.
- The service page links to the checkout page. The page displays only products returned by `GET /api/checkout/catalog`, which requires both a published product and a business in `selling` status.
- The browser creates a pending order through `POST /api/checkout/orders`, accepts the current privacy-notice version and terms, then initializes iyzico Checkout Form and redirects only to an allow-listed iyzico HTTPS payment host.
- The checkout page remains unavailable for actual purchases unless `PUBLIC_CHECKOUT_ENABLED=true`, `IYZICO_CHECKOUT_ENABLED=true`, valid provider credentials, a public HTTPS base URL, a current privacy-notice version, and an approved published product are configured.
- Buyer identity/contact/billing fields are sent to iyzico; the JARVIS checkout adapter does not persist those fields in its customer tables. The legal notices and seller details still require final review.
- No live order, payment, or revenue is claimed. Do not activate until the live product and price are reconciled with the seller's actual offer.
