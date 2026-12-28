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


export function parseWorldBankIndicatorResponse(payload, indicator, sourceUrl) {
  if (!Array.isArray(payload) || !Array.isArray(payload[1])) {
    throw new Error("World Bank API returned an unexpected response.");
  }
  return payload[1].map(row => {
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
      sourceId: indicator.id,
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

async function fetchWorldBankIndicator(indicator, fetchImpl) {
  const url = new URL("https://api.worldbank.org/v2/country/all/indicator/" + indicator.code);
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
    items: parseWorldBankIndicatorResponse(payload, indicator, url.toString()),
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

export async function ingestPublicResearchFeeds({ pool, businessId, fetchImpl = fetch, now = () => new Date() }) {
  if (!uuidPattern.test(String(businessId || ""))) {
    return { status: 400, body: { error: "Geçerli businessId gerekli." } };
  }
  const business = await pool.query("SELECT id, workspace_id FROM businesses WHERE id = $1", [businessId]);
  if (!business.rows[0]) return { status: 404, body: { error: "Şirket bulunamadı." } };

  const sourceResults = [];
  let insertedCount = 0;
  for (const feed of RESEARCH_FEEDS) {
    try {
      const items = await fetchFeed(feed, fetchImpl);
      let sourceInserted = 0;
      for (const item of items) {
        const inserted = await pool.query(
          `INSERT INTO research_evidence
             (business_id, source_id, source_name, publisher, source_kind, title, source_url,
              published_at, observed_at, excerpt, content_hash, metadata)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)
           ON CONFLICT (business_id, content_hash) DO NOTHING
           RETURNING id`,
          [
            businessId, item.sourceId, item.sourceName, item.publisher, item.sourceKind,
            item.title, item.sourceUrl, item.publishedAt, now().toISOString(), item.excerpt,
            item.contentHash, JSON.stringify({ ingestion: "curated_rss", feedUrl: feed.url }),
          ],
        );
        sourceInserted += inserted.rowCount || 0;
      }
      insertedCount += sourceInserted;
      sourceResults.push({ sourceId: feed.id, fetched: items.length, inserted: sourceInserted, status: "ok" });
    } catch (error) {
      sourceResults.push({ sourceId: feed.id, status: "error", error: String(error.message || "Source unavailable").slice(0, 180) });
    }
  }

  for (const indicator of WORLD_BANK_INDICATORS) {
    try {
      const { sourceUrl, items } = await fetchWorldBankIndicator(indicator, fetchImpl);
      let sourceInserted = 0;
      for (const item of items) {
        const inserted = await pool.query(
          `INSERT INTO research_evidence
             (business_id, source_id, source_name, publisher, source_kind, title, source_url,
              published_at, observed_at, excerpt, content_hash, metadata)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)
           ON CONFLICT (business_id, content_hash) DO NOTHING
           RETURNING id`,
          [
            businessId, item.sourceId, item.sourceName, item.publisher, item.sourceKind,
            item.title, item.sourceUrl, item.publishedAt, now().toISOString(), item.excerpt,
            item.contentHash, JSON.stringify(item.metadata),
          ],
        );
        sourceInserted += inserted.rowCount || 0;
      }
      insertedCount += sourceInserted;
      sourceResults.push({ sourceId: indicator.id, fetched: items.length, inserted: sourceInserted, status: "ok" });
    } catch (error) {
      sourceResults.push({ sourceId: indicator.id, status: "error", error: String(error.message || "Source unavailable").slice(0, 180) });
    }
  }

  await pool.query(
    "INSERT INTO audit_events (workspace_id, business_id, actor_type, event_type, details) VALUES ($1,$2,'system','research.feeds.ingested',$3::jsonb)",
    [business.rows[0].workspace_id, businessId, JSON.stringify({ insertedCount, sourceResults })],
  );
  return {
    status: 200,
    body: {
      ok: true,
      insertedCount,
      observedAt: now().toISOString(),
      sources: sourceResults,
      note: "Yalnızca izin listesinde bulunan resmi kamu kaynaklarının başlık ve kısa özetleri alındı. Bu kayıtlar tek başına pazar talebini veya gelir potansiyelini kanıtlamaz.",
    },
  };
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
