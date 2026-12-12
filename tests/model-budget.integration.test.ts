import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/db";
import { getContentPipelineStats } from "@/db/queries";
import {
  contentEvents, documentAnalysisClaims, eventItems, itemMatches, items,
  modelAttempts, modelReceipts, monitors, sourceItems,
} from "@/db/schema";
import { canonicalUrlHash } from "@/ingestion/repositories";
import { refreshEventProjection } from "@/lib/event-projection";
import { backfillMissingSummaries } from "@/lib/summary-backfill";

const suite = process.env.RUN_DB_INTEGRATION_TESTS === "1" ? describe : describe.skip;

suite("budget pauses on PostgreSQL", () => {
  const request = vi.fn(async () => Response.json({ choices: [{ message: { content: "模型支持更长的上下文。" } }] }));
  let id: string, monitorId: string, url: string;
  beforeEach(async () => {
    id = randomUUID();
    monitorId = randomUUID();
    url = `https://example.test/${id}`;
    // Use the real database receipt store, with a fake HTTP transport.
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("SUMMARY_PROVIDER", "openai");
    vi.stubEnv("SUMMARY_API_KEY", "test-key");
    vi.stubEnv("SUMMARY_MODEL", id);
    vi.stubEnv("SUMMARY_BASE_URL", "https://example.test");
    vi.stubEnv("MODEL_DAILY_REQUEST_LIMIT", "0");
    vi.stubGlobal("fetch", request.mockClear());
    await db.insert(monitors).values({
      id: monitorId, platform: "web_search", connectorId: "00000000-0000-0000-0000-000000000003",
      name: "预算回归", config: {}, nextRunAt: new Date(Date.now() + 86_400_000),
    });
    await db.insert(items).values({
      id, platform: "web_search", upstreamId: id, canonicalUrl: url, title: `模型更新 ${id}`,
      bodyText: "新模型增加了上下文长度。", publishedAt: new Date(), contentHash: id,
      analysisStatus: "pending", analysisVersion: "queued", analysisAttempts: 4,
    });
    const [source] = await db.insert(sourceItems).values({
      itemId: id, platform: "web_search", sourceProvider: "web_brave", upstreamId: id, sourceUrl: url,
    }).returning();
    await db.insert(itemMatches).values({
      itemId: id, monitorId, sourceItemId: source.id, retentionStatus: "kept", relevanceScore: 86,
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    const receipts = db.select({ key: modelReceipts.key }).from(modelReceipts).where(eq(modelReceipts.model, id));
    await db.delete(modelAttempts).where(inArray(modelAttempts.receiptKey, receipts));
    await db.delete(modelReceipts).where(eq(modelReceipts.model, id));
    await db.delete(documentAnalysisClaims).where(eq(documentAnalysisClaims.canonicalUrlHash, canonicalUrlHash(url)));
    const events = await db.select().from(eventItems).where(eq(eventItems.itemId, id));
    await db.delete(monitors).where(eq(monitors.id, monitorId));
    await db.delete(items).where(eq(items.id, id));
    if (events.length) await db.delete(contentEvents).where(inArray(contentEvents.id, events.map(row => row.eventId)));
  });

  it.each(["limit increase", "Shanghai day rollover"])("keeps the original readable and resumes after %s", async mode => {
    if (mode === "Shanghai day rollover") {
      await db.insert(modelReceipts).values({ key: id, model: id, provider: "test", owner: id, status: "received" });
      await db.insert(modelAttempts).values({ id, receiptKey: id, status: "received" });
      vi.stubEnv("MODEL_DAILY_REQUEST_LIMIT", "1");
    }
    const run = () => backfillMissingSummaries(5, { scope: "automatic", maxAttempts: 5 });
    expect((await run()).stats).toMatchObject({ attempted: 0, failed: 0, deferred: 1 });
    expect((await run()).candidates).toBe(0);
    expect(request).not.toHaveBeenCalled();
    expect((await db.select().from(items).where(eq(items.id, id)))[0]).toMatchObject({
      analysisAttempts: 4, analysisStatus: "pending", analyzedAt: null, analysisErrorCode: "MODEL_DAILY_BUDGET_EXHAUSTED",
    });
    const stats = await getContentPipelineStats();
    expect(stats.queue.pending).toBe(1);
    expect(stats.platforms.find(row => row.platform === "web_search")?.projectionPending).toBe(1);
    await refreshEventProjection();
    const [membership] = await db.select().from(eventItems).where(eq(eventItems.itemId, id));
    expect(membership).toBeDefined();

    if (mode === "Shanghai day rollover") {
      await db.update(modelAttempts).set({
        startedAt: sql`(date_trunc('day', now() at time zone 'Asia/Shanghai') at time zone 'Asia/Shanghai') - interval '1 second'`,
      }).where(eq(modelAttempts.id, id));
    } else vi.stubEnv("MODEL_DAILY_REQUEST_LIMIT", "1");
    expect((await run()).updated).toBe(1);
    expect(request).toHaveBeenCalledTimes(1);
    expect((await db.select().from(items).where(eq(items.id, id)))[0]).toMatchObject({
      analysisAttempts: 5, analysisErrorCode: null, aiSummary: "模型支持更长的上下文。",
    });
    await refreshEventProjection();
    expect((await db.select().from(eventItems).where(eq(eventItems.itemId, id)))[0].eventId).toBe(membership.eventId);
  });

  it("preserves a previous partial result and monitor score on a blocked manual backfill", async () => {
    await db.update(items).set({ analysisStatus: "partial", aiSummary: "已有摘要", informationValueScore: 89 }).where(eq(items.id, id));
    expect((await backfillMissingSummaries(5, { scope: "incomplete" })).stats.deferred).toBe(1);
    expect(request).not.toHaveBeenCalled();
    expect((await db.select().from(items).where(eq(items.id, id)))[0]).toMatchObject({
      analysisStatus: "partial", analysisAttempts: 4, aiSummary: "已有摘要", informationValueScore: 89, analysisErrorCode: null,
    });
    const [match] = await db.select().from(itemMatches).where(and(eq(itemMatches.itemId, id), eq(itemMatches.monitorId, monitorId)));
    expect(match.relevanceScore).toBe(86);
  });
});
