# JARVIS! AI Business

JARVIS! is being converted from a virtual business simulator into a real-world autonomous business operating platform. The legacy browser simulator still exists and uses virtual money only. It must never be represented as real trading activity.

## Current real-business backend foundation

- Node.js HTTP gateway; provider credentials stay server-side.
- Portable PostgreSQL schema in `db/schema.sql`.
- Optional PostgreSQL connection pool in `db/client.js`.
- Explicit schema migration command: `npm run db:migrate`.
- Authenticated workspace and business creation APIs.
- Each new business receives six initial agent-role records.
- Evidence-backed opportunity records require HTTPS source URLs and observation timestamps.
- Product records are drafts; no checkout, payment, customer acquisition or fulfilment is implied.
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
- `PORT`: hosting platform supplied port.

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
- `GET /store/:id`: public product detail endpoint for published products only. It returns no customer/business private data and explicitly reports checkout unavailable.
- `GET /api/real/agents?businessId=...`: list the six seeded agent-role records for one business.
- `GET|POST /api/real/customers`: list or create customer records. Creation requires an explicit consent flag plus recorded consent source, purpose, timestamp (server-generated), and privacy-notice version. This records an auditable assertion; it does not independently prove who clicked or that a legally sufficient notice was shown.
- `GET|POST /api/real/orders`: list orders or create a pending order for a published product. The server calculates the total from the database price; clients cannot set the amount. Order creation does not charge the customer and returns `payment.status: not_started`.

Money is stored as integer minor units (kuruş). Product and opportunity IDs are checked against their business association. An order remains pending/unpaid until a payment provider confirms it. No checkout URL, payment capture, fulfilment, or revenue posting is implemented by these endpoints. Public product details are viewable, but no purchase can be completed yet. Customer records require an explicit consent flag and auditable metadata (source, purpose, server timestamp, notice version) and are scoped to the business workspace. The API metadata is not, by itself, proof of legally valid consent.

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

The platform is not a live operating business until it demonstrates a source-backed opportunity, a published purchasable product, a real customer order, a signed and verified payment event, fulfilment, reconciled fees/refunds/expenses/net proceeds, and a complete audit trail. Until then, describe records as research, draft, prototype or pending—not sales, cash or profit.


## iyzico Checkout Form integration (sandbox-first)

The `payments/iyzico-checkout.js` adapter implements server-side Checkout Form initialization and token-based payment retrieval. It never trusts the browser callback as proof of payment: the callback token is retrieved from iyzico and the order is marked paid only when the provider reports `paymentStatus=SUCCESS`, `fraudStatus=1`, the paid amount matches the server-stored order total, and the currency matches.

Configure these Render environment variables only after the merchant account is approved:

- `IYZICO_API_KEY`: iyzico API key (server-side secret).
- `IYZICO_SECRET_KEY`: iyzico secret key (server-side secret).
- `IYZICO_BASE_URL`: `https://sandbox-api.iyzipay.com` for sandbox, or `https://api.iyzipay.com` for live credentials.
- `IYZICO_CALLBACK_URL`: public HTTPS URL ending in `/api/payments/iyzico/callback`.

Authenticated owner endpoint: `POST /api/real/payments/iyzico/checkout` with an existing pending order ID and buyer/billing details. Public provider callback: `POST /api/payments/iyzico/callback`. A product must already be published and the order must be pending. This adapter currently supports TRY and virtual/digital basket items only. No live payment is possible until iyzico approves the merchant and valid credentials are configured. Sandbox tests must be completed before switching the base URL to production.


## Payment provider architecture

Payment routes are dispatched through a provider registry rather than hard-wired into the HTTP server. Each adapter owns its provider-specific checkout and callback verification; the core server routes `/api/real/payments/:provider/checkout` and `/api/payments/:provider/callback`. An unknown provider fails closed and cannot mark an order paid. iyzico is currently the first adapter, not a platform dependency. Additional adapters (for example PayTR, Stripe where commercially available, or a manually reviewed bank-transfer workflow) can be registered independently without changing order, customer, or ledger APIs. An adapter is not considered live merely because it exists: merchant approval, credentials, sandbox verification, legal readiness, and reconciliation are separate release gates.


## Manual bank transfer fallback

A separate `manual_transfer` adapter is available without an online payment gateway. It stays disabled until `MANUAL_TRANSFER_BANK_NAME`, `MANUAL_TRANSFER_ACCOUNT_NAME`, `MANUAL_TRANSFER_IBAN`, and (optionally) `MANUAL_TRANSFER_CURRENCY` are configured as server environment variables. It creates a unique payment reference but never marks an order paid automatically. Only an authenticated owner confirmation after checking the actual bank statement can reconcile the transfer; the confirmation writes a verified payment event, one idempotent gross-revenue ledger entry, and an audit event.


## PayTR iFrame adapter

PayTR is implemented as a separate card-payment adapter using the official iFrame token flow and signed server-to-server callback. Configure `PAYTR_MERCHANT_ID`, `PAYTR_MERCHANT_KEY`, `PAYTR_MERCHANT_SALT`, `PAYTR_OK_URL`, `PAYTR_FAIL_URL`, and `PAYTR_CALLBACK_URL` as server environment variables only after PayTR merchant approval. The callback URL must be configured in the PayTR merchant panel to `/api/payments/paytr/callback`. `PAYTR_TEST_MODE` defaults to `1`; production mode requires an explicit `0`. The callback HMAC is checked with a timing-safe comparison, and the order is only marked paid when the signed amount and currency match the server-stored order. PayTR iFrame integration docs: https://dev.paytr.com/en/iframe-api/iframe-api-1-adim and https://dev.paytr.com/en/iframe-api/iframe-api-2-adim.


## Public customer checkout

Published products are served at `/store/:productId`. Checkout is shown only when the business is `registered` and `selling`, the product is `published`, the privacy notice / sales terms / refund policy URLs and versions are configured, and at least one payment adapter is configured. The current public checkout supports PayTR iFrame and manually reconciled bank transfer; iyzico remains an independent adapter but is not exposed in the public form until its buyer identity/address fields and sandbox flow have a complete customer-facing implementation.

Required public policy environment variables:
- `PUBLIC_PRIVACY_NOTICE_URL` and `PUBLIC_PRIVACY_NOTICE_VERSION`
- `PUBLIC_TERMS_URL` and `PUBLIC_TERMS_VERSION`
- `PUBLIC_REFUND_POLICY_URL`

Customer orders use the server-side product price, are created as pending/unpaid, and store consent evidence against the current privacy notice version. Terms and refund-policy versions are recorded in the order audit event. A customer can check an order at `/order/:orderId`; the UUID is an unguessable lookup token, and the page reveals no buyer contact details. The checkout requires same-origin POSTs and rate limiting. A provider callback—not a browser redirect—must confirm a card payment. Manual transfers remain pending until an authenticated owner confirms the actual bank statement. No product or business is published automatically by this code.


The owner dashboard's order list displays the manual-transfer reference and provides an explicit reconciliation action. The action is available only for pending manual-transfer orders and requires the owner to confirm that the full amount and reference were checked against the actual bank statement. The order status page at `/order/:orderId` shows the customer only the order state and product/amount details, not buyer contact data.
