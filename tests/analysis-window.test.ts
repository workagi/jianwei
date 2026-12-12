import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteCallback } from "drizzle-orm/pg-proxy";
import { backfillMissingSummaries } from "@/lib/summary-backfill";

const { query, claim, release, route, connector, save, gate } = vi.hoisted(() => ({
  query: vi.fn<RemoteCallback>(), claim: vi.fn(), release: vi.fn(), route: vi.fn(), connector: vi.fn(), save: vi.fn(), gate: vi.fn(),
}));
// Compile the real Drizzle projections and predicates without a PostgreSQL server.
vi.mock("@/db", async () => ({ db: (await import("drizzle-orm/pg-proxy")).drizzle(query) }));
vi.mock("@/db/queries", () => ({ loadApiCredentials: async () => [] }));
vi.mock("@/ingestion/repositories", () => ({
  WORKER_ID_FOR_CLAIM: "test", canonicalUrlHash: (url: string) => url,
  createDrizzleIngestRepository: () => ({ claimDocumentAnalysis: claim, releaseDocumentAnalyses: release }),
}));
vi.mock("@/lib/content-router", () => ({ CONTENT_ANALYSIS_VERSION: "test", routeContentItems: route }));
vi.mock("@/connectors/factory", () => ({ createRuntimeWeRssConnector: connector }));
vi.mock("@/lib/wechat-content-write", () => ({ writeFetchedWechatContent: save }));
vi.mock("@/lib/trendradar-interest-filter", () => ({ passesTrendRadarReaderGate: gate }));

// Column order follows the two SELECT projections returned by pg-proxy.
function identity(id: string, platform = "web_search") {
  return [id, platform, `https://example.test/${id}`, "hash", 1];
}
function candidate(id: string, platform?: string) {
  return [...identity(id, platform), null, null, ""];
}
function document(id: string, platform?: string) {
  return [...identity(id, platform), id, null, null, null, "标题", "正文", null, null, null, [], new Date().toISOString(), 0];
}

beforeEach(() => {
  vi.stubEnv("SUMMARY_PROVIDER", "openai");
  vi.stubEnv("SUMMARY_SKIP_PLATFORMS", "wechat");
  claim.mockImplementation(async ({ canonicalUrlHash }) => ({ id: canonicalUrlHash }));
  route.mockResolvedValue({ outcomes: new Map(), stats: { status: "not_applicable" } });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("analysis candidate window", () => {
  it("loads only claimed IDs, preserves queue order and avoids WeRSS when WeChat summaries are disabled", async () => {
    query.mockResolvedValueOnce({ rows: [candidate("busy"), candidate("a"), candidate("b", "wechat"), candidate("later")] })
      .mockResolvedValueOnce({ rows: [document("b", "wechat"), document("a")] });
    claim.mockResolvedValueOnce(null);
    await backfillMissingSummaries(2, { scope: "automatic" });
    const projection = query.mock.calls[0][0].split(' from "items"')[0];
    expect(projection).not.toContain('"content_html"');
    expect(projection).not.toContain('"image_urls"');
    expect(projection).toContain(`'trendradar' then "body_text" else '' end`);
    const [sql, params] = query.mock.calls[1];
    expect(sql).toContain('"content_html"');
    expect(params.slice(0, 2)).toEqual(["a", "b"]);
    expect(params).not.toContain("busy");
    expect(params).not.toContain("later");
    expect(route.mock.calls[0][0]).toMatchObject([{ upstreamId: "a", text: "正文" }, { upstreamId: "b" }]);
    expect(connector).not.toHaveBeenCalled();
  });

  it("releases earlier claims when another acquisition fails", async () => {
    query.mockResolvedValueOnce({ rows: [candidate("a"), candidate("b")] });
    const claimed = { id: "first" };
    claim.mockResolvedValueOnce(claimed).mockRejectedValueOnce(new Error("claim unavailable"));
    await expect(backfillMissingSummaries(2)).rejects.toThrow("claim unavailable");
    expect(release).toHaveBeenCalledWith([claimed]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(route).not.toHaveBeenCalled();
  });

  it("skips stale WeChat fetches and claims the saved revision before analyzing enriched text", async () => {
    vi.stubEnv("SUMMARY_SKIP_PLATFORMS", "");
    vi.stubEnv("WECHAT_FULLTEXT_BACKFILL_BATCH", "3");
    const ids = ["stale", "busy", "ready"];
    query.mockResolvedValueOnce({ rows: ids.map(id => candidate(id, "wechat")) })
      .mockResolvedValueOnce({ rows: ids.map(id => document(id, "wechat")) });
    connector.mockResolvedValue({ fetchFullTextResult: async () => ({ html: "<p>全文</p>" }) });
    save.mockImplementation(async (id: string, row: object) => id === "stale" ? null : {
      ...row, contentHash: "enriched", contentRevision: 2, contentHtml: "<p>全文</p>", bodyText: "全文",
    });
    claim.mockImplementation(async ({ canonicalUrlHash, analysisVersion }) =>
      canonicalUrlHash.endsWith("/busy") && analysisVersion.includes("enriched") ? null : { id: canonicalUrlHash, analysisVersion });
    const result = await backfillMissingSummaries(3);
    expect(result.fullTextFetched).toBe(2);
    expect(claim).toHaveBeenCalledTimes(5);
    expect(claim).toHaveBeenLastCalledWith(expect.objectContaining({ analysisVersion: "test:backfill:2:enriched" }));
    expect(route.mock.calls[0][0]).toMatchObject([{ upstreamId: "ready", text: "全文", contentHtml: "<p>全文</p>" }]);
    expect(release.mock.calls.flatMap(([leases]) => leases)).toHaveLength(4);
  });

  it("leaves WeChat overflow claimable and processes unrelated items in the same batch", async () => {
    vi.stubEnv("SUMMARY_SKIP_PLATFORMS", "");
    vi.stubEnv("WECHAT_FULLTEXT_BACKFILL_BATCH", "1");
    query.mockResolvedValueOnce({ rows: [candidate("first", "wechat"), candidate("later", "wechat"), candidate("web")] })
      .mockResolvedValueOnce({ rows: [document("first", "wechat"), document("later", "wechat"), document("web")] })
      .mockResolvedValueOnce({ rows: [candidate("later", "wechat")] })
      .mockResolvedValueOnce({ rows: [document("later", "wechat")] });
    const fetchFullTextResult = vi.fn(async () => ({ html: "<p>全文</p>" }));
    connector.mockResolvedValue({ fetchFullTextResult });
    save.mockImplementation(async (_id: string, row: object) => ({ ...row, contentHtml: "<p>全文</p>" }));
    await backfillMissingSummaries(3, { scope: "automatic" });
    expect(route.mock.calls[0][0].map((row: { upstreamId: string }) => row.upstreamId)).toEqual(["first", "web"]);
    expect(release.mock.calls[0][0]).toContainEqual({ id: "https://example.test/later" });
    await backfillMissingSummaries(3, { scope: "automatic" });
    expect(route.mock.calls[1][0]).toMatchObject([{ upstreamId: "later", contentHtml: "<p>全文</p>" }]);
    expect(fetchFullTextResult).toHaveBeenCalledTimes(2);
  });

  it("never sends a superseded, removed or no longer eligible document to the model", async () => {
    const revised = document("a"), replaced = document("b");
    revised[4] = 2;
    replaced[3] = "new-hash";
    query.mockResolvedValueOnce({ rows: [candidate("a"), candidate("b"), candidate("c")] })
      .mockResolvedValueOnce({ rows: [revised, replaced] });
    expect(await backfillMissingSummaries(3)).toMatchObject({ processed: 0, updated: 0 });
    expect(release.mock.calls[0][0]).toHaveLength(3);
    expect(route).not.toHaveBeenCalled();
  });

  it("gives unrelated sources a bounded chance behind an entire rejected TrendRadar window", async () => {
    gate.mockReturnValue(false);
    query.mockResolvedValueOnce({ rows: Array.from({ length: 500 }, (_, i) => candidate(String(i), "trendradar")) })
      .mockResolvedValueOnce({ rows: [candidate("next")] })
      .mockResolvedValueOnce({ rows: [document("next")] });
    await backfillMissingSummaries(1, { scope: "automatic" });
    expect(query.mock.calls[1][1]).toContain("trendradar");
    expect(query.mock.calls[1][1].at(-1)).toBe(1);
    expect(claim).toHaveBeenCalledTimes(1);
    expect(route.mock.calls[0][0]).toMatchObject([{ upstreamId: "next" }]);
  });
});
