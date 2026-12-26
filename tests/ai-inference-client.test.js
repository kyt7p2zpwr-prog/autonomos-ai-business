import test from "node:test";
import assert from "node:assert/strict";
import { requestChatCompletion } from "../ai/openai-compatible-client.js";

test("supports a local OpenAI-compatible endpoint without an API key", async () => {
  let captured;
  const result = await requestChatCompletion({
    env: { AI_BASE_URL: "http://127.0.0.1:11434/v1", AI_MODEL: "llama3.2" },
    messages: [{ role: "user", content: "Propose a lawful business idea." }],
    fetchImpl: async (url, options) => {
      captured = { url, options };
      return new Response(JSON.stringify({
        choices: [{ message: { content: "A proposal, not an executed action." } }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });

  assert.equal(captured.url, "http://127.0.0.1:11434/v1/chat/completions");
  assert.equal(captured.options.headers.authorization, undefined);
  assert.equal(result.model, "llama3.2");
  assert.equal(result.content, "A proposal, not an executed action.");
});

test("adds bearer authentication when configured", async () => {
  let headers;
  await requestChatCompletion({
    env: { AI_BASE_URL: "https://provider.example/v1", AI_MODEL: "model-x", AI_API_KEY: "secret-test" },
    messages: [{ role: "user", content: "hello" }],
    fetchImpl: async (_url, options) => {
      headers = options.headers;
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
    },
  });
  assert.equal(headers.authorization, "Bearer secret-test");
});

test("rejects missing model configuration", async () => {
  await assert.rejects(
    requestChatCompletion({ env: { AI_BASE_URL: "http://localhost:11434/v1" }, messages: [{ role: "user", content: "x" }] }),
    /AI_MODEL is required/,
  );
});

test("rejects empty provider output", async () => {
  await assert.rejects(
    requestChatCompletion({
      env: { AI_BASE_URL: "http://localhost:11434/v1", AI_MODEL: "model-x" },
      messages: [{ role: "user", content: "x" }],
      fetchImpl: async () => new Response(JSON.stringify({ choices: [] }), { status: 200 }),
    }),
    /no message content/,
  );
});
