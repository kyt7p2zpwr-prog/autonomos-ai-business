const DEFAULT_TIMEOUT_MS = 30_000;

function normalizeBaseUrl(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("AI_BASE_URL is required");
  }

  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("AI_BASE_URL must use http or https");
  }
  return url.toString().replace(/\/$/, "");
}

export async function requestChatCompletion({
  env = process.env,
  messages,
  temperature = 0.2,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = fetch,
} = {}) {
  const baseUrl = normalizeBaseUrl(env.AI_BASE_URL);
  const model = env.AI_MODEL;
  if (typeof model !== "string" || !model.trim()) {
    throw new Error("AI_MODEL is required");
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error("messages must be a non-empty array");
  }

  const headers = { "content-type": "application/json" };
  if (env.AI_API_KEY) headers.authorization = `Bearer ${env.AI_API_KEY}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({ model, messages, temperature }),
    });
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 500);
      throw new Error(`AI provider returned HTTP ${response.status}: ${detail}`);
    }

    const payload = await response.json();
    const text = payload?.choices?.[0]?.message?.content;
    if (typeof text !== "string" || !text.trim()) {
      throw new Error("AI provider returned no message content");
    }
    return { model, content: text.trim() };
  } finally {
    clearTimeout(timeout);
  }
}
