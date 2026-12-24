# JARVIS! AI Business Simulator

A local-first multi-company economic simulation. The current browser simulator uses a deterministic decision engine and virtual money only.

## Real AI agent gateway (v0.2)

This repository now includes a small Node.js gateway for OpenAI-compatible model APIs. It is intentionally separate from the browser so provider credentials are never placed in frontend code or localStorage.

### Required server environment

- `AI_BASE_URL`: OpenAI-compatible API base URL (defaults to `https://api.openai.com/v1`).
- `AI_API_KEY`: provider API key, stored only as a server secret.
- `AI_MODEL`: model identifier supported by the provider.
- `SIM_ACCESS_TOKEN`: private access token required by the agent decision endpoint.
- `PORT`: optional; hosting platform usually supplies it.

### Endpoints

- `GET /api/health`: reports whether the gateway and model configuration are present. Never returns secrets.
- `POST /api/agent/decide`: requires `Authorization: Bearer <SIM_ACCESS_TOKEN>`; accepts one of five agent roles plus company/market context. Returns a schema-validated JSON decision.

### Run locally

```sh
npm start
```

### Security and cost controls

- No API key is shipped to the browser.
- Agent endpoint requires a separate access token.
- Request body is capped at 48 KB.
- Per-IP rate limit: 20 requests/minute (in-memory; use a shared limiter before multi-instance production).
- Provider calls time out after 25 seconds.
- No real-world messaging, purchases, payments, or company registrations are performed.
- The gateway makes no model calls until all provider environment variables are configured. A model provider may charge for usage; do not configure a paid provider without an explicit budget approval.

### Current limitation

The existing Render service is a static site. This gateway is a Node service and must be deployed as a separate web service (or moved to a suitable backend host) before the UI can call it. The live static app remains on its previous deployment until that separate backend and frontend integration are verified.
