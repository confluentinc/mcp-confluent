import { nodeFetch } from "@src/confluent/node-deps.js";
import type { CallToolResult } from "@src/confluent/schema.js";
import type { ToolConfig } from "@src/confluent/tools/base-tools.js";
import {
  BaseToolHandler,
  READ_ONLY,
  ToolCategory,
} from "@src/confluent/tools/base-tools.js";
import { alwaysEnabled } from "@src/confluent/tools/connection-predicates.js";
import { ToolName } from "@src/confluent/tools/tool-name.js";
import { logger } from "@src/logger.js";
import type { ServerRuntime } from "@src/server-runtime.js";
import { z } from "zod";

// Public search-only key printed on every docs page. It changes with the docs
// site's Swiftype engine, so it is read at run time; this is the fallback.
const SWIFTYPE_FALLBACK_ENGINE_KEY = "VS5CWUJgxrS_i_xbvZSR";
const SWIFTYPE_ENGINE_KEY_PAGE_URL = "https://docs.confluent.io/search.html";
const SWIFTYPE_ENGINE_KEY_PATTERN = /engineKey\s*:\s*["']([A-Za-z0-9_-]+)["']/;
// 404 for a disabled key, 401/402 for a rejected one.
const SWIFTYPE_KEY_REJECTED_STATUSES = new Set([401, 402, 404]);
const SWIFTYPE_SEARCH_URL =
  "https://search-api.swiftype.com/api/v1/public/engines/search.json";
const DEVELOPER_SEARCH_URL = "https://developer.confluent.io/api/search";
const SUPPORT_SEARCH_URL =
  "https://support.confluent.io/api/v2/help_center/articles/search.json";
const ALLOWED_HOSTS = new Set([
  "docs.confluent.io",
  "developer.confluent.io",
  "support.confluent.io",
]);
// No "documentation": it returns no hits, and searchSwiftype covers those pages.
const DEVELOPER_CONTENT_TYPES = [
  "tutorial",
  "course",
  "article",
  "quickstart",
  "recipe",
  "pattern",
  "faq",
] as const;
const DESCRIPTION_MAX_LENGTH = 300;
// The usual Reciprocal Rank Fusion constant.
const RRF_K = 60;
const USER_AGENT = "mcp-confluent/search-product-docs";
const REQUEST_TIMEOUT_MS = 10_000;
// One limit for the whole docs.confluent.io search: room for a key page read
// that times out plus one Swiftype call with the fallback key.
const SWIFTYPE_SEARCH_TIMEOUT_MS = 15_000;
// Re-read the key now and then, so a move to a new engine is picked up.
const SWIFTYPE_KEY_TTL_MS = 60 * 60 * 1000;

type Source =
  | "docs.confluent.io"
  | "developer.confluent.io"
  | "support.confluent.io";

interface NormalizedResult {
  title: string;
  url: string;
  description: string;
  source: Source;
}

const searchProductDocsArguments = z.object({
  query: z
    .string()
    .trim()
    .min(1)
    .describe(
      "A few keywords to search for in Confluent product docs (e.g. materialized table).",
    ),
  limit: z.coerce
    .number()
    .int()
    .positive()
    .max(50)
    .default(10)
    .describe("Maximum number of results to return (1-50, default 10)."),
});

export class SearchProductDocsHandler extends BaseToolHandler {
  async handle(
    _runtime: ServerRuntime,
    toolArguments: Record<string, unknown>,
  ): Promise<CallToolResult> {
    const { query, limit } = searchProductDocsArguments.parse(toolArguments);

    const [docsSettled, developerSettled, supportSettled] =
      await Promise.allSettled([
        withDeadline(
          this.searchSwiftype(query, limit),
          SWIFTYPE_SEARCH_TIMEOUT_MS,
          "Swiftype",
        ),
        this.searchDeveloperProxy(query, limit),
        this.searchSupportZendesk(query, limit),
      ]);

    const warnings: string[] = [];
    // On equal fused scores the earlier list wins: Swiftype indexes all three sites.
    const merged = fuseRankedLists(
      [
        extractResults(docsSettled, "docs.confluent.io", warnings),
        extractResults(developerSettled, "developer.confluent.io", warnings),
        extractResults(supportSettled, "support.confluent.io", warnings),
      ],
      limit,
    );
    const payload: {
      results: NormalizedResult[];
      warnings: string[];
      message?: string;
    } = { results: merged, warnings };
    if (merged.length === 0) {
      payload.message = `No results found for "${query}".`;
    }
    return this.createResponse(
      JSON.stringify(payload, null, 2),
      merged.length === 0 && warnings.length > 0,
    );
  }

  /** Key read from the docs search page; the fallback key is never cached. */
  private cachedEngineKey: { value: string; expiresAt: number } | null = null;
  /** A page read in progress, shared by concurrent searches. */
  private pendingEngineKeyRead: Promise<string | null> | null = null;

  /** Returns the cached key unless it expired or is the `rejected` one. */
  private async resolveSwiftypeEngineKey(rejected?: string): Promise<string> {
    const cached = this.cachedEngineKey;
    if (cached && cached.value !== rejected && Date.now() < cached.expiresAt) {
      return cached.value;
    }
    this.pendingEngineKeyRead ??= this.readSwiftypeEngineKey().finally(() => {
      this.pendingEngineKeyRead = null;
    });
    return (await this.pendingEngineKeyRead) ?? SWIFTYPE_FALLBACK_ENGINE_KEY;
  }

  /** Reads and caches the key from the docs search page; null if it cannot. */
  private async readSwiftypeEngineKey(): Promise<string | null> {
    try {
      const html = await fetchSourceText(
        SWIFTYPE_ENGINE_KEY_PAGE_URL,
        { headers: { "user-agent": USER_AGENT, accept: "text/html" } },
        "docs.confluent.io search page",
      );
      const key = SWIFTYPE_ENGINE_KEY_PATTERN.exec(html)?.[1];
      if (key) {
        this.cachedEngineKey = {
          value: key,
          expiresAt: Date.now() + SWIFTYPE_KEY_TTL_MS,
        };
        return key;
      }
      logger.warn(
        { url: SWIFTYPE_ENGINE_KEY_PAGE_URL },
        "search-product-docs: no Swiftype engine key on the docs search page, using the fallback key",
      );
    } catch (err) {
      logger.warn(
        { url: SWIFTYPE_ENGINE_KEY_PAGE_URL, err },
        "search-product-docs: could not read the docs search page, using the fallback key",
      );
    }
    return null;
  }

  private async querySwiftype(
    query: string,
    limit: number,
    engineKey: string,
  ): Promise<SwiftypeResponse> {
    // Over-fetch: host-filtering may drop hits before we reach `limit`.
    const params = new URLSearchParams({
      engine_key: engineKey,
      q: query,
      per_page: String(Math.min(50, limit * 3)),
      page: "1",
    });
    return fetchSourceJson<SwiftypeResponse>(
      `${SWIFTYPE_SEARCH_URL}?${params.toString()}`,
      { headers: { "user-agent": USER_AGENT, accept: "application/json" } },
      "Swiftype",
    );
  }

  private async searchSwiftype(
    query: string,
    limit: number,
  ): Promise<NormalizedResult[]> {
    const key = await this.resolveSwiftypeEngineKey();
    let json: SwiftypeResponse;
    try {
      json = await this.querySwiftype(query, limit, key);
    } catch (err) {
      if (
        !(err instanceof SourceHttpError) ||
        !SWIFTYPE_KEY_REJECTED_STATUSES.has(err.status)
      ) {
        throw err;
      }
      // Rejected key: re-read it, and retry once only if the key changed.
      const freshKey = await this.resolveSwiftypeEngineKey(key);
      if (freshKey === key) throw err;
      json = await this.querySwiftype(query, limit, freshKey);
    }
    const hits = json.records?.page ?? [];
    return hits
      .map((h): NormalizedResult | null => {
        const url = typeof h.url === "string" ? h.url : "";
        const source = sourceForUrl(url);
        if (source === null) return null;
        return {
          title: coerceTitle(h.title) ?? url,
          url,
          description: buildDescription(h.highlight?.body, h.body),
          source,
        };
      })
      .filter((r): r is NormalizedResult => r !== null);
  }

  private async searchDeveloperProxy(
    query: string,
    limit: number,
  ): Promise<NormalizedResult[]> {
    const json = await fetchSourceJson<DeveloperProxyResponse>(
      DEVELOPER_SEARCH_URL,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": USER_AGENT,
          accept: "application/json",
        },
        body: JSON.stringify({
          query,
          page: 1,
          perPage: limit,
          contentTypes: DEVELOPER_CONTENT_TYPES,
        }),
      },
      "developer.confluent.io /api/search",
    );
    // The content types share one Swiftype engine, so their scores are comparable.
    const items = DEVELOPER_CONTENT_TYPES.flatMap(
      (contentType) => json[contentType]?.items ?? [],
    ).sort((a, b) => (b._score ?? 0) - (a._score ?? 0));
    const results: NormalizedResult[] = [];
    for (const item of items) {
      const url = typeof item.url === "string" ? item.url : "";
      const source = sourceForUrl(url);
      if (source === null) continue;
      results.push({
        title: coerceTitle(item.title) ?? url,
        url,
        description: buildDescription(
          item.highlight?.body,
          item.description,
          item.body,
        ),
        source,
      });
    }
    return results;
  }

  /** Zendesk Help Center public search API — no auth, support hits only. */
  private async searchSupportZendesk(
    query: string,
    limit: number,
  ): Promise<NormalizedResult[]> {
    const params = new URLSearchParams({
      query,
      per_page: String(limit),
    });
    const json = await fetchSourceJson<ZendeskSearchResponse>(
      `${SUPPORT_SEARCH_URL}?${params.toString()}`,
      { headers: { "user-agent": USER_AGENT, accept: "application/json" } },
      "Zendesk",
    );
    const hits = json.results ?? [];
    return hits
      .map((h): NormalizedResult | null => {
        const url = typeof h.html_url === "string" ? h.html_url : "";
        const source = sourceForUrl(url);
        if (source === null) return null;
        return {
          title: coerceTitle(h.title) ?? url,
          url,
          description: buildDescription(h.snippet, h.body),
          source,
        };
      })
      .filter((r): r is NormalizedResult => r !== null);
  }

  getToolConfig(): ToolConfig {
    return {
      name: ToolName.SEARCH_PRODUCT_DOCS,
      description:
        "Search Confluent product documentation (docs.confluent.io, developer.confluent.io, support.confluent.io) by keyword. The sources are keyword search engines: send a few keywords (e.g. consumer lag monitoring), not a full question.",
      inputSchema: searchProductDocsArguments.shape,
      annotations: READ_ONLY,
    };
  }

  readonly category = ToolCategory.Docs;
  // No service-block requirement; enabled on any connection.
  readonly predicate = alwaysEnabled;
}

interface SwiftypeHit {
  title?: string | string[];
  url?: string;
  body?: string;
  highlight?: { body?: string };
}

interface SwiftypeResponse {
  records?: { page?: SwiftypeHit[] };
}

interface DeveloperProxyItem {
  title?: string | string[];
  url?: string;
  _score?: number;
  body?: string;
  description?: string;
  highlight?: { body?: string };
}

type DeveloperProxyResponse = Partial<
  Record<
    (typeof DEVELOPER_CONTENT_TYPES)[number],
    { items?: DeveloperProxyItem[] }
  >
>;

interface ZendeskSearchHit {
  title?: string;
  html_url?: string;
  snippet?: string;
  body?: string;
}

interface ZendeskSearchResponse {
  results?: ZendeskSearchHit[];
}

/** Non-2xx answer of a source, with the status kept for the caller to inspect. */
class SourceHttpError extends Error {
  constructor(
    label: string,
    readonly status: number,
    statusText: string,
  ) {
    super(`${label} ${status} ${statusText}`);
    this.name = "SourceHttpError";
  }
}

/** Fetches JSON with a timeout. Errors are rethrown prefixed with `label`. */
async function fetchSourceJson<T>(
  url: string,
  init: RequestInit,
  label: string,
): Promise<T> {
  const response = await fetchSource(url, init, label);
  return (await response.json()) as T;
}

/** Fetches a text body with a timeout. Errors are rethrown prefixed with `label`. */
async function fetchSourceText(
  url: string,
  init: RequestInit,
  label: string,
): Promise<string> {
  const response = await fetchSource(url, init, label);
  return response.text();
}

async function fetchSource(
  url: string,
  init: RequestInit,
  label: string,
): Promise<Response> {
  let response: Response;
  try {
    response = await nodeFetch.fetch(url, {
      ...init,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof Error && err.name === "TimeoutError") {
      throw new Error(`${label} timed out after ${REQUEST_TIMEOUT_MS}ms`);
    }
    throw err;
  }
  if (!response.ok) {
    throw new SourceHttpError(label, response.status, response.statusText);
  }
  return response;
}

/** Rejects with a labeled timeout when `promise` takes longer than `ms`. */
async function withDeadline<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${ms}ms`)),
      ms,
    );
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function extractResults(
  settled: PromiseSettledResult<NormalizedResult[]>,
  source: Source,
  warnings: string[],
): NormalizedResult[] {
  if (settled.status === "fulfilled") return settled.value;
  const reason =
    settled.reason instanceof Error
      ? settled.reason.message
      : String(settled.reason);
  warnings.push(`${source} search failed: ${reason}`);
  logger.warn({ source, reason }, "search-product-docs source failed");
  return [];
}

/**
 * Reciprocal Rank Fusion: a URL scores the sum of 1/(RRF_K + rank) over the
 * lists that return it. Ranks only: source scores are not comparable.
 */
function fuseRankedLists(
  lists: NormalizedResult[][],
  limit: number,
): NormalizedResult[] {
  const scores = new Map<string, number>();
  const merged: NormalizedResult[] = [];
  for (const list of lists) {
    const seen = new Set<string>();
    for (const r of list) {
      if (seen.has(r.url)) continue;
      seen.add(r.url);
      if (!scores.has(r.url)) merged.push(r);
      scores.set(r.url, (scores.get(r.url) ?? 0) + 1 / (RRF_K + seen.size));
    }
  }
  return merged
    .toSorted((a, b) => scores.get(b.url)! - scores.get(a.url)!)
    .slice(0, limit);
}

function sourceForUrl(url: string): Source | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return null;
    if (ALLOWED_HOSTS.has(parsed.hostname)) return parsed.hostname as Source;
    return null;
  } catch {
    return null;
  }
}

/**
 * Title may be a string or a `[seo, display]` array; pick the shorter one
 * (usually the cleaner display title). Returns null if no usable title.
 */
function coerceTitle(title: unknown): string | null {
  if (typeof title === "string") return title.trim() || null;
  if (Array.isArray(title)) {
    const strings = title.filter((t): t is string => typeof t === "string");
    if (strings.length === 0) return null;
    const sorted = [...strings].sort((a, b) => a.length - b.length);
    return sorted[0]!.trim() || null;
  }
  return null;
}

function buildDescription(...candidates: Array<string | undefined>): string {
  for (const candidate of candidates) {
    if (!candidate) continue;
    const cleaned = stripHtmlAndCollapse(candidate);
    if (cleaned.length > 0) return truncate(cleaned, DESCRIPTION_MAX_LENGTH);
  }
  return "";
}

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
};

function stripHtmlAndCollapse(html: string): string {
  return (
    html
      .replaceAll(/<[^>]+>/g, " ")
      // One pass, so double-escaped text such as `&amp;lt;` is decoded once.
      .replaceAll(
        /&(?:#x([0-9a-f]+)|#(\d+)|(nbsp|amp|lt|gt|quot));/gi,
        (match, hex?: string, dec?: string, name?: string) => {
          if (hex) return decodeCodePoint(Number.parseInt(hex, 16));
          if (dec) return decodeCodePoint(Number.parseInt(dec, 10));
          return NAMED_ENTITIES[name!.toLowerCase()] ?? match;
        },
      )
      // Private-use icon glyphs, such as the Sphinx heading-link icon U+F0C1.
      .replaceAll(/[\uE000-\uF8FF]/g, " ")
      .replaceAll(/\s+/g, " ")
      .trim()
  );
}

/** U+FFFD for zero, surrogates, and values past U+10FFFF, as HTML does. */
function decodeCodePoint(codePoint: number): string {
  const invalid =
    codePoint === 0 ||
    (codePoint >= 0xd800 && codePoint <= 0xdfff) ||
    codePoint > 0x10ffff;
  return invalid ? "\uFFFD" : String.fromCodePoint(codePoint);
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max - 1).trimEnd() + "…";
}
