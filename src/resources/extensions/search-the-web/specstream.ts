import type { SearchResultFormatted } from "./format.js";
import { fetchWithRetryTimed, type RateLimitInfo } from "./http.js";
import { getSpecStreamApiKey } from "./provider.js";

function normalizeSource(source: unknown): SearchResultFormatted {
  if (!source || typeof source !== "object") throw new Error("Invalid SpecStream response");
  const { url, title, excerpt, snippet } = source as Record<string, unknown>;
  if (typeof url !== "string" || !/^https?:\/\//i.test(url) || !URL.canParse(url)) {
    throw new Error("Invalid SpecStream response");
  }
  const passage = typeof excerpt === "string" && excerpt.trim() ? excerpt : snippet;
  return {
    url,
    title: typeof title === "string" && title.trim() ? title : "(untitled)",
    description: typeof passage === "string" ? passage : "",
  };
}

export async function searchSpecStream(q: string, num: number, signal?: AbortSignal): Promise<{
  results: SearchResultFormatted[];
  latencyMs: number;
  rateLimit?: RateLimitInfo;
}> {
  const { response, latencyMs, rateLimit } = await fetchWithRetryTimed("https://api.specstream.ai/v1/web-search", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${getSpecStreamApiKey()}`,
    },
    body: JSON.stringify({ q, num, passages: true }),
    signal,
  }, 2);
  // Keep malformed response bodies out of tool errors.
  const data = await response.json().catch(() => null);
  if (!Array.isArray(data?.sources)) throw new Error("Invalid SpecStream response");
  return { results: data.sources.map(normalizeSource), latencyMs, rateLimit };
}
