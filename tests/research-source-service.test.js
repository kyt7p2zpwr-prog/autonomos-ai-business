import test from "node:test";
import assert from "node:assert/strict";
import { RESEARCH_FEEDS, parseResearchFeed, ingestPublicResearchFeeds, listResearchEvidence } from "../research/public-source-service.js";

const feed = RESEARCH_FEEDS[0];
const rss = `<?xml version="1.0"?>
<rss version="2.0"><channel>
  <item>
    <title><![CDATA[ECB update &amp; outlook]]></title>
    <link>https://www.ecb.europa.eu/press/pr/example.html</link>
    <description><![CDATA[<p>Policy update &amp; market context.</p><script>ignore()</script>]]></description>
    <pubDate>Mon, 28 Dec 2026 10:00:00 GMT</pubDate>
  </item>
  <item><title>Unsafe item</title><link>http://www.ecb.europa.eu/unsafe</link></item>
  <item><title>External item</title><link>https://attacker.example/item</link></item>
</channel></rss>`;

test("parses official RSS entries with provenance and a clean excerpt", () => {
  const items = parseResearchFeed(rss, feed);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, "ECB update & outlook");
  assert.equal(items[0].sourceUrl, "https://www.ecb.europa.eu/press/pr/example.html");
  assert.equal(items[0].publisher, "European Central Bank");
  assert.equal(items[0].excerpt, "Policy update & market context.");
  assert.equal(items[0].publishedAt, "2026-12-28T10:00:00.000Z");
  assert.match(items[0].contentHash, /^[a-f0-9]{64}$/);
});

const eurostatRss = `<rss><channel><item><title>Eurostat update</title><link>https://ec.europa.eu/eurostat/data/update</link><description>Dataset update notice</description><pubDate>Mon, 28 Dec 2026 11:00:00 GMT</pubDate></item></channel></rss>`;

test("parses Atom links and rejects an unapproved host", () => {
  const atom = `<feed><entry><title>Eurostat dataset</title><link href="https://ec.europa.eu/eurostat/data/test"/><summary>Dataset revised</summary><updated>2026-12-28T09:00:00Z</updated></entry><entry><title>Bad</title><link href="https://example.com/bad"/></entry></feed>`;
  const items = parseResearchFeed(atom, RESEARCH_FEEDS[1]);
  assert.equal(items.length, 1);
  assert.equal(items[0].sourceUrl, "https://ec.europa.eu/eurostat/data/test");
  assert.equal(items[0].excerpt, "Dataset revised");
});

test("rejects oversized or malformed feed input", () => {
  assert.throws(() => parseResearchFeed("x".repeat(1_000_001), feed), /invalid or too large/);
  assert.deepEqual(parseResearchFeed("<rss><channel></channel></rss>", feed), []);
});

test("ingests curated feeds idempotently and records an audit event", async () => {
  const calls = [];
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.startsWith("SELECT id, workspace_id FROM businesses")) {
        return { rows: [{ id: "123e4567-e89b-42d3-a456-426614174000", workspace_id: "123e4567-e89b-42d3-a456-426614174001" }] };
      }
      if (sql.includes("INSERT INTO research_evidence")) return { rowCount: 1, rows: [{ id: "evidence-1" }] };
      return { rowCount: 1, rows: [] };
    },
  };
  const fetchCalls = [];
  const fetchImpl = async url => {
    fetchCalls.push(url);
    const body = url.includes("ecb.europa.eu") ? rss : eurostatRss;\n    return { ok: true, headers: { get: () => String(Buffer.byteLength(body)) }, text: async () => body };
  };
  const fixedNow = () => new Date("2026-12-28T12:00:00.000Z");
  const result = await ingestPublicResearchFeeds({
    pool,
    businessId: "123e4567-e89b-42d3-a456-426614174000",
    fetchImpl,
    now: fixedNow,
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.insertedCount, 2);
  assert.equal(fetchCalls.length, 2);
  assert.equal(calls.filter(call => call.sql.includes("INSERT INTO research_evidence")).length, 2);
  assert.equal(calls.some(call => call.sql.includes("research.feeds.ingested")), true);
});

test("does not fetch feeds for an unknown business", async () => {
  let fetchCount = 0;
  const pool = { async query() { return { rows: [] }; } };
  const result = await ingestPublicResearchFeeds({
    pool,
    businessId: "123e4567-e89b-42d3-a456-426614174000",
    fetchImpl: async () => { fetchCount += 1; throw new Error("should not run"); },
  });
  assert.equal(result.status, 404);
  assert.equal(fetchCount, 0);
});

test("lists evidence only for a valid business identifier", async () => {
  let query;
  const pool = { async query(sql, params) { query = { sql, params }; return { rows: [{ id: "e1" }] }; } };
  const invalid = await listResearchEvidence({ pool, businessId: "not-a-uuid" });
  assert.equal(invalid.status, 400);
  assert.equal(query, undefined);
  const valid = await listResearchEvidence({ pool, businessId: "123e4567-e89b-42d3-a456-426614174000", limit: 500 });
  assert.equal(valid.status, 200);
  assert.equal(query.params[1], 200);
});
