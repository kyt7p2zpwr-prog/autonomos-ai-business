import { setTimeout as sleep } from "node:timers/promises";

const apiBase = (process.env.JARVIS_API_URL || "").replace(/\/$/, "");
const workerToken = process.env.AI_WORKER_TOKEN || "";
const ollamaBase = (process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434").replace(/\/$/, "");
const model = process.env.OLLAMA_MODEL || "qwen2.5:3b";
const workerId = process.env.JARVIS_WORKER_ID || "windows-local-01";
const pollMs = Math.max(1000, Number(process.env.JARVIS_POLL_MS || 4000));

if (!apiBase || !/^https:\/\//i.test(apiBase)) {
  throw new Error("JARVIS_API_URL must be the HTTPS Render service URL.");
}
if (workerToken.length < 32) {
  throw new Error("AI_WORKER_TOKEN must be a separately configured secret (at least 32 characters).");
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
console.log("Worker generates proposal drafts and autonomy analyses only. It cannot execute external actions.");
const workerVersion = "1.1.0";
async function heartbeat() {
  await request(`${apiBase}/api/worker/autonomy/heartbeat`, { workerId, model, version: workerVersion });
}
let heartbeatDelayMs = 2_000;
while (true) {
  try {
    await heartbeat();
    console.log("JARVIS gateway heartbeat confirmed.");
    break;
  } catch (error) {
    console.error(`Initial worker heartbeat failed; retrying in ${heartbeatDelayMs / 1000}s:`, error.message);
    await sleep(heartbeatDelayMs);
    heartbeatDelayMs = Math.min(30_000, heartbeatDelayMs * 2);
  }
}
const heartbeatTimer = setInterval(() => {
  heartbeat().catch(error => console.error("Worker heartbeat failed:", error.message));
}, 30_000);
process.on("SIGINT", () => { clearInterval(heartbeatTimer); process.exit(0); });
process.on("SIGTERM", () => { clearInterval(heartbeatTimer); process.exit(0); });


while (true) {
  try {
    // Core autonomous work is prioritized over legacy storefront proposal jobs.
    const autonomyResponse = await request(`${apiBase}/api/worker/autonomy/next`, { workerId });
    const task = autonomyResponse.task;
    if (task) {
      console.log(`Claimed autonomy task ${task.id}: ${task.title} (attempt ${task.attempts})`);
      try {
        const messages = [
          { role: "system", content: `You are a cautious autonomous business agent. ${task.instructions} Use only supplied context. Never claim live web research unless source material is supplied. When evidence is missing, state that explicitly and provide concrete research queries and a verification plan. Return a concise, structured analysis with assumptions, evidence gaps, recommended next steps, risks, and measurable success criteria. Do not claim actions, customer contact, publication, payments, or revenue occurred. Never request secrets or bypass approval.` },
          { role: "user", content: JSON.stringify({
            taskType: task.task_type,
            title: task.title,
            business: task.input,
            priorAgentFindings: task.prior_results || [],
          }) },
        ];
        const content = await runInference(messages);
        await request(`${apiBase}/api/worker/autonomy/complete`, {
          taskId: task.id, leaseToken: task.leaseToken, result: { content, model },
        });
        console.log(`Completed autonomy task ${task.id}; no external action was performed.`);
      } catch (error) {
        console.error(`Autonomy task ${task.id} failed:`, error.message);
        try {
          await request(`${apiBase}/api/worker/autonomy/fail`, {
            taskId: task.id, leaseToken: task.leaseToken, error: error.message,
          });
        } catch (reportError) {
          console.error("Could not report autonomy task failure; lease will expire automatically:", reportError.message);
        }
      }
      continue;
    }

    const response = await request(`${apiBase}/api/worker/next`, { workerId });
    const job = response.job;
    if (job) {
      console.log(`Claimed legacy proposal job ${job.id} (attempt ${job.attempts})`);
      try {
        const content = await runInference(job.payload?.messages);
        const completed = await request(`${apiBase}/api/worker/complete`, {
          jobId: job.id, businessId: job.business_id, leaseToken: job.leaseToken,
          result: { content, model },
        });
        console.log(`Completed proposal job ${job.id}; proposal persisted: ${Boolean(completed.proposal?.id)}`);
      } catch (error) {
        console.error(`Proposal job ${job.id} failed:`, error.message);
        try {
          await request(`${apiBase}/api/worker/fail`, { jobId: job.id, leaseToken: job.leaseToken, error: error.message });
        } catch (reportError) {
          console.error("Could not report proposal failure; lease will expire automatically:", reportError.message);
        }
      }
      continue;
    }

    await sleep(pollMs);
  } catch (error) {
    console.error("Worker poll failed:", error.message);
    await sleep(Math.max(pollMs, 8000));
  }
}
