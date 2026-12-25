# Real Business Engine — implementation contract

This repository is being moved from a virtual business simulation to a real-world autonomous business operating system.

## Non-negotiable distinction

A simulated customer, sale, balance, or profit is not a real customer, sale, balance, or profit. The legacy simulation must not be presented as real business activity. A real sale is counted only after a payment provider's signed event is verified and reconciled to an order. A real expense is counted only when backed by a provider record or an explicitly recorded, auditable human-confirmed transaction.

## Target operating loop

1. Discover: collect dated, attributable evidence about customer problems and demand from lawful public sources.
2. Validate: score opportunities using evidence quality, reachable customer segment, willingness-to-pay signals, competition, delivery cost, and legal/payment feasibility.
3. Build: create a deliverable digital product or service with acceptance tests and versioned artifacts.
4. Publish: prepare a product page, terms, privacy notice, refund policy, and checkout integration.
5. Acquire: run permitted, consent-aware marketing and customer acquisition. No unsolicited bulk messaging, spam, fake reviews, or fabricated testimonials.
6. Fulfil: deliver what was purchased and track support/refund obligations.
7. Reconcile: record provider-confirmed orders, payments, fees, refunds, expenses, and net proceeds in integer minor currency units.
8. Learn: agents review verified outcomes and propose the next actions.

## Agent organization

- Founder / CEO: opportunity selection, priorities, risk and capital allocation.
- Research: source collection and demand validation.
- Product: specification, build, QA and release.
- Growth: positioning, content and consent-aware acquisition.
- Sales: customer questions, quotes and order workflow.
- Finance / Compliance: cash controls, reconciliation, taxes/consumer obligations checklist.

Agents may draft and recommend autonomously. High-impact external actions must pass the approval policy below.

## Approval and safety policy

- No payment, purchase, paid API use, advertising spend, legal incorporation, bank action, or contract acceptance without explicit human approval.
- No outbound messages, publication, customer-data export, or changes to pricing/terms without configured permissions and auditable authorization.
- Payment status is never inferred from a browser redirect; only verified provider webhooks/events can mark an order paid.
- All external actions require idempotency keys, an audit event, bounded retries, and a recorded provider result.
- Customer data must be minimized, consent recorded, and deletion/withdrawal supported.
- Agents must never invent market evidence, customers, orders, payments, or revenue.

## Data model

db/schema.sql establishes the portable PostgreSQL foundation for workspaces, businesses, agents, evidence-backed opportunities, products, customers, orders, verified payment events, an auditable ledger, action approvals and audit events. Currency is stored as integer minor units; JSONB is used only for structured metadata.

## Build sequence

1. Portable persistence and migrations; remove browser localStorage as the system of record.
2. Authenticated workspace and business APIs; role-based access and audit logging.
3. Real opportunity research with source URLs, timestamps, evidence snapshots and deduplication.
4. Product build/release workflow and public product pages.
5. Payment-provider adapter, signed webhook verification, order fulfilment and refunds.
6. Reconciled ledger and finance controls.
7. Background agent scheduler with budgets, retry limits, kill switch and human approvals.
8. End-to-end tests using provider sandbox events, then a small live transaction only after explicit approval.

## Definition of done

The platform is not a real operating business until it can demonstrate end to end:
- a source-backed opportunity;
- a published, purchasable product;
- a real customer order;
- a provider-verified payment;
- fulfilled delivery;
- reconciled fees/refunds/expenses and net proceeds;
- a complete audit trail.

Until then, UI labels must say research, prototype, or pending—not live business, sales, or profit.
