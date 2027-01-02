import { createHash } from "node:crypto";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const allowedHostsByFeed = Object.freeze({
  ecb_press_releases: new Set(["www.ecb.europa.eu"]),
  eurostat_dataset_updates: new Set(["ec.europa.eu"]),
});

export const RESEARCH_FEEDS = Object.freeze([
  {
    id: "ecb_press_releases",
    name: "European Central Bank — Press releases",
    url: "https://www.ecb.europa.eu/rss/press.html",
    publisher: "European Central Bank",
    kind: "official_publication",
  },
  {
    id: "eurostat_dataset_updates",
    name: "Eurostat — Statistical dataset updates",
    url: "https://ec.europa.eu/eurostat/api/dissemination/catalogue/rss/en/statistics-update.rss",
    publisher: "Eurostat",
    kind: "official_statistics_update",
  },
]);


export const WORLD_BANK_INDICATORS = Object.freeze([
  { id: "worldbank_gdp", code: "NY.GDP.MKTP.CD", label: "GDP (current US$)", unit: "US$" },
  { id: "worldbank_population", code: "SP.POP.TOTL", label: "Population, total", unit: "people" },
  { id: "worldbank_internet_use", code: "IT.NET.USER.ZS", label: "Individuals using the Internet", unit: "% of population" },
  { id: "worldbank_unemployment", code: "SL.UEM.TOTL.ZS", label: "Unemployment, total", unit: "% of labor force" },
  { id: "worldbank_inflation", code: "FP.CPI.TOTL.ZG", label: "Inflation, consumer prices", unit: "% annual" },
  { id: "worldbank_exports", code: "NE.EXP.GNFS.CD", label: "Exports of goods and services", unit: "current US$" },
]);

function decodeXml(value) {
  return String(value || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'");
}

function tagText(block, tag) {
  const match = block.match(new RegExp("<(?:[\\w.-]+:)?" + tag + "(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?" + tag + "\\s*>", "i"));
  return match ? decodeXml(match[1]).trim() : "";
}

function cleanExcerpt(value) {
  return decodeXml(value)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 1800);
}

function safeItemUrl(raw, feed) {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || !allowedHostsByFeed[feed.id]?.has(url.hostname)) return null;
    url.username = "";
    url.password = "";
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

function parseItem(block, feed) {
  const title = cleanExcerpt(tagText(block, "title")).slice(0, 300);
  const rawLink = tagText(block, "link") ||
    block.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*\/?\s*>/i)?.[1] || "";
  const url = safeItemUrl(rawLink, feed);
  if (!title || !url) return null;
  const excerpt = cleanExcerpt(
    tagText(block, "description") ||
    tagText(block, "summary") ||
    tagText(block, "encoded") ||
    tagText(block, "content")
  );
  const rawDate = tagText(block, "pubDate") || tagText(block, "published") || tagText(block, "updated") || tagText(block, "date");
  const parsedDate = rawDate ? new Date(rawDate) : null;
  const publishedAt = parsedDate && Number.isFinite(parsedDate.getTime()) ? parsedDate.toISOString() : null;
  const contentHash = createHash("sha256")
    .update([feed.id, url, title].join("\n"))
    .digest("hex");
  return {
    sourceId: feed.id,
    sourceName: feed.name,
    publisher: feed.publisher,
    sourceKind: feed.kind,
    title,
    sourceUrl: url,
    publishedAt,
    excerpt,
    contentHash,
  };
}

export function parseResearchFeed(xml, feed) {
  if (typeof xml !== "string" || xml.length > 1_000_000) {
    throw new Error("Research feed payload is invalid or too large.");
  }
  const blocks = [...xml.matchAll(/<(item|entry)\b[^>]*>[\s\S]*?<\/\1\s*>/gi)].map(match => match[0]);
  const seen = new Set();
  return blocks.map(block => parseItem(block, feed)).filter(item => {
    if (!item || seen.has(item.contentHash)) return false;
    seen.add(item.contentHash);
    return true;
  }).slice(0, 40);
}


export function parseWorldBankIndicatorResponse(payload, indicator, sourceUrl, countryCode = "TUR") {
  const scope = String(countryCode || "TUR").toUpperCase();
  if (!/^(?:[A-Z]{3}|ALL)$/.test(scope)) throw new Error("World Bank country scope is invalid.");
  if (!Array.isArray(payload) || !Array.isArray(payload[1])) {
    throw new Error("World Bank API returned an unexpected response.");
  }
  return payload[1].filter(row => scope === "ALL" || String(row?.countryiso3code || "").toUpperCase() === scope).map(row => {
    if (row?.value === null || row?.value === undefined || row?.value === "") return null;
    const value = Number(row.value);
    const countryCode = String(row?.countryiso3code || "").toUpperCase();
    const year = String(row?.date || "");
    if (!Number.isFinite(value) || !/^[A-Z]{3}$/.test(countryCode) || !/^\d{4}$/.test(year) || !row?.country?.value) {
      return null;
    }
    const sourceName = "World Bank — " + indicator.label;
    const contentHash = createHash("sha256")
      .update([indicator.id, countryCode, year, String(value)].join("\n"))
      .digest("hex");
    return {
      sourceId: indicator.id + "_" + scope.toLowerCase(),
      sourceName,
      publisher: "World Bank",
      sourceKind: "official_macro_indicator",
      title: row.country.value + " — " + indicator.label + " (" + year + ")",
      sourceUrl,
      publishedAt: null,
      excerpt: row.country.value + ": " + indicator.label + " = " +
        value.toLocaleString("en-US") + " " + indicator.unit + " (" + year + ").",
      contentHash,
      metadata: {
        indicatorCode: indicator.code,
        indicatorName: indicator.label,
        unit: indicator.unit,
        countryCode,
        observationYear: year,
        value,
      },
    };
  }).filter(Boolean).slice(0, 300);
}

async function fetchWorldBankIndicator(indicator, fetchImpl, countryCode = "TUR") {
  const scope = String(countryCode || "TUR").toUpperCase();
  if (!/^(?:[A-Z]{3}|ALL)$/.test(scope)) throw new Error("World Bank country scope is invalid.");
  const url = new URL("https://api.worldbank.org/v2/country/" + scope + "/indicator/" + indicator.code);
  url.searchParams.set("format", "json");
  url.searchParams.set("mrnev", "1");
  url.searchParams.set("per_page", "300");
  const response = await fetchImpl(url.toString(), {
    method: "GET",
    headers: {
      accept: "application/json",
      "user-agent": "JARVIS-AI-Business-Research/1.0 (+https://github.com/kyt7p2zpwr-prog/autonomos-ai-business)",
    },
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
  });
  if (!response.ok) throw new Error("World Bank returned HTTP " + response.status);
  const declaredLength = Number(response.headers.get("content-length") || 0);
  if (declaredLength > 2_000_000) throw new Error("World Bank response exceeded the size limit.");
  const payload = await response.json();
  return {
    sourceUrl: url.toString(),
    items: parseWorldBankIndicatorResponse(payload, indicator, url.toString(), scope),
  };
}

async function fetchFeed(feed, fetchImpl) {
  const response = await fetchImpl(feed.url, {
    method: "GET",
    headers: {
      accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9",
      "user-agent": "JARVIS-AI-Business-Research/1.0 (+https://github.com/kyt7p2zpwr-prog/autonomos-ai-business)",
    },
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
  });
  if (!response.ok) throw new Error("Source returned HTTP " + response.status);
  const declaredLength = Number(response.headers.get("content-length") || 0);
  if (declaredLength > 1_000_000) throw new Error("Source response exceeded the size limit.");
  const xml = await response.text();
  if (xml.length > 1_000_000) throw new Error("Source response exceeded the size limit.");
  return parseResearchFeed(xml, feed);
}

async function insertEvidenceBatch({ pool, businessId, items, now, metadataFor }) {
  if (!items.length) return 0;
  const rows = items.map(item => ({
    source_id: item.sourceId,
    source_name: item.sourceName,
    publisher: item.publisher,
    source_kind: item.sourceKind,
    title: item.title,
    source_url: item.sourceUrl,
    published_at: item.publishedAt,
    observed_at: now().toISOString(),
    excerpt: item.excerpt,
    content_hash: item.contentHash,
    metadata: metadataFor(item),
  }));
  const result = await pool.query(
    `INSERT INTO research_evidence
       (business_id, source_id, source_name, publisher, source_kind, title, source_url,
        published_at, observed_at, excerpt, content_hash, metadata)
     SELECT $1, evidence_item.source_id, evidence_item.source_name, evidence_item.publisher,
            evidence_item.source_kind, evidence_item.title, evidence_item.source_url,
            evidence_item.published_at, evidence_item.observed_at, evidence_item.excerpt,
            evidence_item.content_hash, evidence_item.metadata
     FROM jsonb_to_recordset($2::jsonb) AS evidence_item(
       source_id TEXT, source_name TEXT, publisher TEXT, source_kind TEXT, title TEXT,
       source_url TEXT, published_at TIMESTAMPTZ, observed_at TIMESTAMPTZ, excerpt TEXT,
       content_hash TEXT, metadata JSONB
     )
     ON CONFLICT (business_id, content_hash) DO NOTHING
     RETURNING id`,
    [businessId, JSON.stringify(rows)],
  );
  return result.rowCount || 0;
}

export async function ingestPublicResearchSources({ pool, businessId, countryCode = "TUR", fetchImpl = fetch, now = () => new Date() }) {
  const researchCountry = String(countryCode || "TUR").toUpperCase();
  if (!/^(?:[A-Z]{3}|ALL)$/.test(researchCountry)) {
    return { status: 400, body: { error: "Geçerli ISO-3 ülke kodu gerekli." } };
  }
  if (!uuidPattern.test(String(businessId || ""))) {
    return { status: 400, body: { error: "Geçerli businessId gerekli." } };
  }
  const business = await pool.query("SELECT id, workspace_id FROM businesses WHERE id = $1", [businessId]);
  if (!business.rows[0]) return { status: 404, body: { error: "Şirket bulunamadı." } };

  const fetchJobs = [
    ...RESEARCH_FEEDS.map(async feed => {
      try {
        return { sourceId: feed.id, items: await fetchFeed(feed, fetchImpl), metadataFor: () => ({ ingestion: "curated_rss", feedUrl: feed.url }) };
      } catch (error) {
        return { sourceId: feed.id, error };
      }
    }),
    ...WORLD_BANK_INDICATORS.map(async indicator => {
      try {
        const { items } = await fetchWorldBankIndicator(indicator, fetchImpl, researchCountry);
        return { sourceId: indicator.id, items, metadataFor: item => item.metadata };
      } catch (error) {
        return { sourceId: indicator.id, error };
      }
    }),
  ];
  const fetchedSources = await Promise.all(fetchJobs);
  const sourceResults = [];
  let insertedCount = 0;
  for (const source of fetchedSources) {
    if (source.error) {
      sourceResults.push({ sourceId: source.sourceId, status: "error", error: String(source.error.message || "Source unavailable").slice(0, 180) });
      continue;
    }
    try {
      const sourceInserted = await insertEvidenceBatch({
        pool,
        businessId,
        items: source.items,
        now,
        metadataFor: source.metadataFor,
      });
      insertedCount += sourceInserted;
      sourceResults.push({ sourceId: source.sourceId, fetched: source.items.length, inserted: sourceInserted, status: "ok" });
    } catch (error) {
      sourceResults.push({ sourceId: source.sourceId, status: "error", error: String(error.message || "Evidence persistence failed").slice(0, 180) });
    }
  }

  await pool.query(
    "INSERT INTO audit_events (workspace_id, business_id, actor_type, event_type, details) VALUES ($1,$2,'system','research.sources.ingested',$3::jsonb)",
    [business.rows[0].workspace_id, businessId, JSON.stringify({ insertedCount, sourceResults })],
  );
  return {
    status: 200,
    body: {
      ok: true,
      insertedCount,
      observedAt: now().toISOString(),
      sources: sourceResults,
      researchCountry,
      note: "Yalnızca sabit izin listesindeki resmî kamu kaynakları ve seçilen ülkenin makro göstergeleri alındı. Makro veriler tek başına müşteri talebini veya gelir potansiyelini kanıtlamaz.",
    },
  };
}

export async function refreshResearchEvidenceIfStale({
  pool,
  businessId,
  countryCode = "TUR",
  fetchImpl = fetch,
  now = () => new Date(),
  maxAgeMs = 6 * 60 * 60 * 1000,
}) {
  if (!uuidPattern.test(String(businessId || ""))) {
    return { status: 400, body: { error: "Geçerli businessId gerekli." } };
  }
  const expectedSourceIds = [
    ...RESEARCH_FEEDS.map(feed => feed.id),
    ...WORLD_BANK_INDICATORS.map(indicator => indicator.id + "_" + String(countryCode || "TUR").toLowerCase()),
  ];
  const latest = await pool.query(
    `SELECT source_id, MAX(observed_at) AS latest_observed_at
     FROM research_evidence
     WHERE business_id = $1 AND source_id = ANY($2::text[])
     GROUP BY source_id`,
    [businessId, expectedSourceIds],
  );
  const observedBySource = new Map(latest.rows.map(row => [
    row.source_id,
    row.latest_observed_at ? new Date(row.latest_observed_at) : null,
  ]));
  const sourceAges = expectedSourceIds.map(sourceId => {
    const observedAt = observedBySource.get(sourceId);
    return observedAt && Number.isFinite(observedAt.getTime())
      ? Math.max(0, now().getTime() - observedAt.getTime())
      : Number.POSITIVE_INFINITY;
  });
  const staleSourceCount = sourceAges.filter(age => age >= maxAgeMs).length;
  const oldestObservedAt = [...observedBySource.values()]
    .filter(value => value && Number.isFinite(value.getTime()))
    .sort((a, b) => a.getTime() - b.getTime())[0] || null;
  if (staleSourceCount === 0) {
    return {
      status: 200,
      body: {
        ok: true,
        refreshed: false,
        lastObservedAt: oldestObservedAt?.toISOString() || null,
        checkedSourceCount: expectedSourceIds.length,
        reason: "All configured research sources are still fresh.",
      },
    };
  }
  const result = await ingestPublicResearchSources({ pool, businessId, countryCode, fetchImpl, now });
  const refreshed = Boolean(result.body?.sources?.some(source => source.status === "ok"));
  return { ...result, body: { ...result.body, refreshed, refreshAttempted: true } };
}

export async function listResearchEvidence({ pool, businessId, limit = 100 }) {
  if (!uuidPattern.test(String(businessId || ""))) {
    return { status: 400, body: { error: "Geçerli businessId gerekli." } };
  }
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 100));
  const result = await pool.query(
    `SELECT id, source_id, source_name, publisher, source_kind, title, source_url,
            published_at, observed_at, excerpt, content_hash, created_at
     FROM research_evidence WHERE business_id = $1
     ORDER BY observed_at DESC, created_at DESC LIMIT $2`,
    [businessId, safeLimit],
  );
  return { status: 200, body: { ok: true, evidence: result.rows } };
}
