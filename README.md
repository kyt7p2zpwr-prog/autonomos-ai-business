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
4. Run the one-time additive schema migration from a trusted terminal:
   ```sh
   npm run db:migrate
   ```
5. Verify `GET /api/real/status` reports `databaseConfigured: true` and `databaseConnected: true`.

The migration is explicit and is not run automatically on every web-service startup. It uses a PostgreSQL advisory lock and the schema uses `CREATE TABLE/INDEX IF NOT EXISTS`.

## Real-business API

All `/api/real/*` endpoints except the status endpoint require the signed browser session or private bearer token. The session is short-lived and same-origin protected.

- `GET /api/real/status`: database configuration and connectivity only; never returns credentials.
- `GET|POST /api/real/workspaces`: list or create owner workspaces.
- `GET|POST /api/real/businesses`: list or create businesses; creation also seeds the six agent-role records and an audit event.
- `GET|POST /api/real/opportunities`: list or create research opportunities. Creation requires source URLs and observation timestamps. New records remain in `research`, not validated.
- `GET|POST /api/real/products`: list or create product drafts. A draft is not published or purchasable.

Money is stored as integer minor units (kuruş). Product and opportunity IDs are checked against their business association. External actions, payment acceptance, customer messaging and legal actions are not implemented by these endpoints.

## Existing AI endpoints

- `GET /api/health`: gateway health and AI-key presence (no secrets).
- `POST /api/agent/decide` and `POST /api/agent/round`: legacy simulator decision endpoints. Their decisions apply to virtual simulation only.

## Local development

```sh
npm install
npm start
``

For a local database, set `DATABASE_URL` then run `npm run db:migrate`.

## Truthful release criteria

The platform is not a live operating business until it demonstrates a source-backed opportunity, a published purchasable product, a real customer order, a signed and verified payment event, fulfilment, reconciled fees/refunds/expenses/net proceeds, and a complete audit trail. Until then, describe records as research, draft, prototype or pending—not sales, cash or profit.
