import test from "node:test";
import assert from "node:assert/strict";
import { RESEARCH_FEEDS, WORLD_BANK_INDICATORS, parseResearchFeed, parseWorldBankIndicatorResponse, ingestPublicResearchSources, refreshResearchEvidenceIfStale, listResearchEvidence } from "../research/public-source-service.js";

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

test("parses World Bank macro indicators with country and period provenance", () => {
  const indicator = WORLD_BANK_INDICATORS[0];
  const sourceUrl = "https://api.worldbank.org/v2/country/all/indicator/NY.GDP.MKTP.CD?format=json&mrnev=1&per_page=300";
  const items = parseWorldBankIndicatorResponse([{}, [
    { countryiso3code: "TUR", date: "2024", value: 1320000000000, country: { value: "Türkiye" } },
    { countryiso3code: "USA", date: "2024", value: 29167000000000, country: { value: "United States" } },
    { countryiso3code: "DEU", date: "2023", value: 4456080000000, country: { value: "Germany" } },
    { countryiso3code: "BAD", date: "2024", value: null, country: { value: "Invalid" } },
  ]], indicator, sourceUrl, "ALL");
  assert.equal(items.length, 3);
  assert.equal(items[0].sourceId, "worldbank_gdp_all");
  assert.equal(items[0].publisher, "World Bank");
  assert.equal(items[0].sourceUrl, sourceUrl);
  assert.equal(items[0].metadata.countryCode, "TUR");
  assert.equal(items[0].metadata.observationYear, "2024");
  assert.equal(items[0].metadata.value, 1320000000000);
  assert.equal(items[0].publishedAt, null);
  assert.match(items[0].contentHash, /^[a-f0-9]{64}$/);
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
    if (url.includes("api.worldbank.org")) {
      assert.match(url, /\/country\/TUR\/indicator\//);
      return {
        ok: true,
        headers: { get: () => "500" },
        json: async () => [{}, [{
          countryiso3code: "TUR", date: "2024", value: 123,
          country: { value: "Türkiye" },
        }]],
      };
    }
    const body = url.includes("ecb.europa.eu") ? rss : eurostatRss;
    return { ok: true, headers: { get: () => String(Buffer.byteLength(body)) }, text: async () => body };
  };
  const fixedNow = () => new Date("2026-12-28T12:00:00.000Z");
  const result = await ingestPublicResearchSources({
    pool,
    businessId: "123e4567-e89b-42d3-a456-426614174000",
    fetchImpl,
    now: fixedNow,
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.insertedCount, 8);
  assert.equal(result.body.researchCountry, "TUR");
  assert.equal(fetchCalls.length, 8);
  assert.equal(calls.filter(call => call.sql.includes("INSERT INTO research_evidence")).length, 8);
  assert.equal(calls.filter(call => call.sql.includes("INSERT INTO research_evidence")).every(call => call.sql.includes("jsonb_to_recordset")), true);
  assert.equal(calls.some(call => call.sql.includes("research.sources.ingested")), true);
});

test("does not fetch feeds for an unknown business", async () => {
  let fetchCount = 0;
  const pool = { async query() { return { rows: [] }; } };
  const result = await ingestPublicResearchSources({
    pool,
    businessId: "123e4567-e89b-42d3-a456-426614174000",
    fetchImpl: async () => { fetchCount += 1; throw new Error("should not run"); },
  });
  assert.equal(result.status, 404);
  assert.equal(fetchCount, 0);
});

test("skips public source refresh while evidence is younger than the freshness window", async () => {
  let fetchCount = 0;
  const pool = {
    async query() {
      return { rows: [
        ...RESEARCH_FEEDS.map(feed => ({ source_id: feed.id, latest_observed_at: "2026-12-28T11:00:00.000Z" })),
        ...WORLD_BANK_INDICATORS.map(indicator => ({ source_id: indicator.id + "_tur", latest_observed_at: "2026-12-28T11:00:00.000Z" })),
      ] };
    },
  };
  const result = await refreshResearchEvidenceIfStale({
    pool,
    businessId: "123e4567-e89b-42d3-a456-426614174000",
    fetchImpl: async () => { fetchCount += 1; throw new Error("should not fetch fresh evidence"); },
    now: () => new Date("2026-12-28T12:00:00.000Z"),
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.refreshed, false);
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

test("rejects invalid research country scope before making requests", async () => {
  let fetchCount = 0;
  const pool = {
    async query(sql) {
      if (sql.startsWith("SELECT id, workspace_id FROM businesses")) {
        return { rows: [{ id: "123e4567-e89b-42d3-a456-426614174000", workspace_id: "123e4567-e89b-42d3-a456-426614174001" }] };
      }
      return { rowCount: 0, rows: [] };
    },
  };
  const result = await ingestPublicResearchSources({
    pool,
    businessId: "123e4567-e89b-42d3-a456-426614174000",
    countryCode: "TUR;DROP",
    fetchImpl: async () => { fetchCount += 1; throw new Error("must not fetch"); },
  });
  assert.equal(result.status, 400);
  assert.equal(fetchCount, 0);
});

test("World Bank parser filters rows to the selected country by default", () => {
  const sourceUrl = "https://api.worldbank.org/v2/country/TUR/indicator/NY.GDP.MKTP.CD?format=json&mrnev=1&per_page=300";
  const items = parseWorldBankIndicatorResponse([{}, [
    { countryiso3code: "TUR", date: "2024", value: 100, country: { value: "Türkiye" } },
    { countryiso3code: "USA", date: "2024", value: 200, country: { value: "United States" } },
  ]], WORLD_BANK_INDICATORS[0], sourceUrl);
  assert.equal(items.length, 1);
  assert.equal(items[0].metadata.countryCode, "TUR");
  assert.equal(items[0].sourceId, "worldbank_gdp_tur");
});

test("preserves the selected country when stale evidence is refreshed", async () => {
  const fetchUrls = [];
  const pool = {
    async query(sql) {
      if (sql.includes("GROUP BY source_id")) return { rows: [{ source_id: "ecb_press_releases", latest_observed_at: "2026-12-27T00:00:00.000Z" }] };
      if (sql.startsWith("SELECT id, workspace_id FROM businesses")) {
        return { rows: [{ id: "123e4567-e89b-42d3-a456-426614174000", workspace_id: "123e4567-e89b-42d3-a456-426614174001" }] };
      }
      if (sql.includes("INSERT INTO research_evidence")) return { rowCount: 0, rows: [] };
      return { rowCount: 1, rows: [] };
    },
  };
  const fetchImpl = async url => {
    fetchUrls.push(url);
    if (url.includes("api.worldbank.org")) {
      assert.match(url, /\/country\/DEU\/indicator\//);
      return {
        ok: true,
        headers: { get: () => "100" },
        json: async () => [{}, [{
          countryiso3code: "DEU", date: "2024", value: 10,
          country: { value: "Germany" },
        }]],
      };
    }
    const body = url.includes("ecb.europa.eu") ? rss : eurostatRss;
    return { ok: true, headers: { get: () => String(Buffer.byteLength(body)) }, text: async () => body };
  };
  const result = await refreshResearchEvidenceIfStale({
    pool,
    businessId: "123e4567-e89b-42d3-a456-426614174000",
    countryCode: "DEU",
    fetchImpl,
    now: () => new Date("2026-12-28T12:00:00.000Z"),
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.researchCountry, "DEU");
  assert.equal(fetchUrls.filter(url => url.includes("api.worldbank.org")).length, 6);
});


test("refreshes when even one configured research source is missing", async () => {
  let fetched = 0;
  const pool = {
    async query(sql) {
      if (sql.includes("GROUP BY source_id")) {
        return { rows: [
          ...RESEARCH_FEEDS.map(feed => ({ source_id: feed.id, latest_observed_at: "2026-12-28T11:00:00.000Z" })),
          ...WORLD_BANK_INDICATORS.slice(0, -1).map(indicator => ({ source_id: indicator.id + "_tur", latest_observed_at: "2026-12-28T11:00:00.000Z" })),
        ] };
      }
      if (sql.startsWith("SELECT id, workspace_id FROM businesses")) {
        return { rows: [{ id: "123e4567-e89b-42d3-a456-426614174000", workspace_id: "123e4567-e89b-42d3-a456-426614174001" }] };
      }
      return { rowCount: 1, rows: [] };
    },
  };
  const result = await refreshResearchEvidenceIfStale({
    pool,
    businessId: "123e4567-e89b-42d3-a456-426614174000",
    fetchImpl: async url => {
      fetched += 1;
      if (url.includes("api.worldbank.org")) {
        return { ok: true, headers: { get: () => "2" }, json: async () => [{}, []] };
      }
      const body = url.includes("ecb.europa.eu") ? rss : eurostatRss;
      return { ok: true, headers: { get: () => String(Buffer.byteLength(body)) }, text: async () => body };
    },
    now: () => new Date("2026-12-28T12:00:00.000Z"),
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.refreshAttempted, true);
  assert.equal(fetched, 8);
});
