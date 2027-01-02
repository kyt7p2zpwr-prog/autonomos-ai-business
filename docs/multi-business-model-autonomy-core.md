# JARVIS multi-business-model autonomy core

## Product boundary

JARVIS is an AI business discovery and operations platform. It is not an Instagram-analysis product, a storefront, or a virtual-money simulator. Instagram visibility analysis may be evaluated as one candidate opportunity, but it must compete with all other lawful business models on the same evidence-based criteria.

## Candidate portfolio

The discovery engine must evaluate, without hard-coded preference:

- Software, SaaS, APIs, integrations, and automation
- Digital assets, templates, educational material, and downloadable products
- Content, publishing, media, and creator monetization
- Licensing and intellectual-property revenue
- Subscriptions and usage-based services
- Professional and productized services
- Affiliate, referral, and commission models
- Marketplaces and platform-mediated services
- Advertising and sponsorship
- B2B partnerships and revenue sharing
- Other lawful models supported by evidence

## Decision pipeline

1. **Discover:** collect dated evidence from approved public sources and record provenance.
2. **Generate:** propose multiple candidate business models. Every candidate must include a target customer, problem, offer, acquisition channel, delivery method, and key assumptions.
3. **Score:** score evidence quality, demand signals, time-to-test, delivery feasibility, cash required, expected contribution margin, competition, compliance exposure, and reversibility. Missing evidence is an explicit unknown, never a positive score.
4. **Select:** choose a small number of low-cost, reversible experiments. Do not select solely on theoretical revenue.
5. **Validate:** define a measurable test and acceptance threshold before execution. Distinguish public-interest signals from demonstrated willingness to pay.
6. **Operate:** produce deliverables and proposals. External actions remain separately permissioned.
7. **Learn:** compare predicted outcomes with observed outcomes and update candidate scores. Record negative results as well as positive ones.

## Agent responsibilities

- Opportunity discovery: identify problems and candidate models across sectors.
- Market research: collect source-backed demand, competitor, and alternative evidence.
- Validation: challenge assumptions and design low-cost tests.
- Product and delivery: define an actually deliverable minimum offer.
- Growth: compare organic and permissioned acquisition channels.
- Finance and compliance: estimate unit economics and jurisdiction-specific risks.
- Strategy evaluation: compare forecasts with measured outcomes and recommend continue, revise, or stop.

The autonomy cycle now includes a dedicated strategy-evaluation task alongside research, validation, product, growth, sales, and finance/compliance tasks. It must not silently collapse all responsibilities into Instagram marketing.

## Autonomy runtime requirements

- Persist worker identity, capabilities, model identifier, and last-seen heartbeat; expose only safe operational metadata.
- Mark workers stale after a bounded heartbeat age. A configured token is not proof that a worker is online.
- Run scheduling uses a per-business database record, a short lease, and a deterministic idempotency key so overlapping ticks and retries cannot create duplicate cycles.
- Recurring schedules are opt-in and disabled by default. The administrator can read or change one through `GET/POST /api/real/autonomy/schedule` with a `businessId`, `enabled`, and `intervalHours` from 1 to 168.
- A schedule tick starts work only when a worker heartbeat is fresh, and skips paused/closed businesses. If the gateway sleeps or the worker is offline, recurring execution is not guaranteed; overdue work waits until the service is awake and a worker is online.
- A run summary must separately count completed, failed, blocked, and waiting tasks. Partial work is never reported as a successful complete run.
- Strategy evaluation must use verified ledger/payment records for real financial outcomes. Simulation balances and model-generated estimates are never receipts.
- Completed task analyses are stored in `autonomy_learning_records` and supplied to later cycles as prior learnings. They remain explicitly labeled as unverified agent analysis; only references that resolve to existing `research_evidence` rows for the same business are marked source-linked. Agent text and source references do not themselves prove demand or willingness to pay.
- Agent output cannot mark a learning record as a verified outcome. The database requires a non-empty verification source and timestamp before a learning record can be marked as a verified outcome; the agent completion path never supplies these fields. Verified financial outcomes must be derived separately from provider-verified payment events and reconciled ledger entries.

## Execution and safety boundary

Analysis and draft creation may be automated within configured limits. Publishing, customer contact, spending, paid API use, account creation, contracts, payment capture, and other consequential external actions require explicit authorization and auditable results. Do not claim an action occurred based only on an agent proposal or redirect/callback.

## Free-first deployment

Prefer existing Render and Neon resources. Do not add a paid worker, scheduler, model API, search API, advertising, or subscription without explicit budget approval. A hosted scheduler is not equivalent to a hosted inference worker: if the local Ollama worker is offline, tasks that require it must remain waiting or be reported as blocked. Do not claim continuous autonomy until a worker heartbeat is fresh and task execution is observed.

## Acceptance gates

1. Tests cover multiple business-model categories and ensure Instagram is not privileged.
2. Scoring handles missing evidence conservatively and preserves provenance. The deterministic 11-model portfolio scorer accepts explicit 0–5 evidence ratings for demand, evidence quality, delivery readiness, margin potential, distribution access, legal clarity, and cost efficiency. Models with fewer than four rated dimensions remain `insufficient_evidence`; the agent cannot invent or overwrite the numeric score.
3. Duplicate scheduler ticks create at most one run per business/window.
4. Offline and stale workers are visible and do not produce false completion.
5. Partial failures are summarized truthfully.
6. No-provider/no-spend mode remains functional.
7. Real revenue is counted only after provider verification and ledger reconciliation.
8. CI passes and the deployed commit is verified before any feature is called complete.
