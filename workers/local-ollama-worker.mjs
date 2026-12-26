import { setTimeout as sleep } from "node:timers/promises";

const apiBase = (process.env.JARVIS_API_URL || "").replace(/\/$/, "");
const workerToken = process.env.JARVIS_AI_WORKER_TOKEN || "";
const ollamaBase = (process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434").replace(/\/$/, "");
const model = process.env.OLLAMA_MODEL || "qwen2.5:3b";
const workerId = process.env.JARVIS_WORKER_ID || "windows-local-01";
const pollMs = Math.max(1000, Number(process.env.JARVIS_POLL_MS || 4000));

if (!apiBase || !/^https:\/\//i.test(apiBase)) {
  throw new Error("JARVIS_API_URL must be the HTTPS Render service URL.");
}
if (workerToken.length < 32) {
  throw new Error("JARVIS_AI_WORKER_TOKEN must be a separately configured secret (at least 32 characters).");
}

async function request(url, payload) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${workerToken}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(25_000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

async function runInference(messages) {
  if (!Array.isArray(messages) || messages.length !== 2 ||
      messages.some(message => !message || !["system", "user"].includes(message.role) || typeof message.content !== "string")) {
    throw new Error("Server task payload failed validation.");
  }
  const response = await fetch(`${ollamaBase}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      response_format: { type: "json_object" },
      messages,
    }),
    signal: AbortSignal.timeout(75_000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Ollama returned HTTP ${response.status}`);
  const output = data.choices?.[0]?.message?.content;
  if (typeof output !== "string" || !output.trim()) throw new Error("Ollama returned empty content.");
  return output.trim();
}

console.log(`JARVIS local worker started: ${workerId}; model: ${model}`);
console.log("Worker only generates proposal drafts. It cannot execute external actions.");

while (true) {
  try {
    const response = await request(`${apiBase}/api/worker/next`, { workerId });
    const job = response.job;
    if (!job) {
      await sleep(pollMs);
      continue;
    }
    console.log(`Claimed job ${job.id} (attempt ${job.attempts})`);
    try {
      const content = await runInference(job.payload?.messages);
      const completed = await request(`${apiBase}/api/worker/complete`, {
        jobId: job.id,
        businessId: job.business_id,
        leaseToken: job.leaseToken,
        result: { content, model },
      });
      console.log(`Completed job ${job.id}; proposal persisted: ${Boolean(completed.proposal?.id)}`);
    } catch (error) {
      console.error(`Job ${job.id} failed:`, error.message);
      try {
        await request(`${apiBase}/api/worker/fail`, {
          jobId: job.id,
          leaseToken: job.leaseToken,
          error: error.message,
        });
      } catch (reportError) {
        console.error("Could not report worker failure; lease will expire automatically:", reportError.message);
      }
    }
  } catch (error) {
    console.error("Worker poll failed:", error.message);
    await sleep(Math.max(pollMs, 8000));
  }
}
