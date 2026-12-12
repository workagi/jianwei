import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { NormalizedItem } from "@/connectors/types";
import { db } from "@/db";
import { collectionRuns, contentEvents, eventItems, items, monitors, usageLedger } from "@/db/schema";
import { collectDue } from "@/worker/collection-poll";
import { runOnce, waitForContentAnalysis } from "@/worker/index";

const { collect, analyze } = vi.hoisted(() => {
  vi.stubEnv("WORKER_CONCURRENCY", "2");
  return { collect: vi.fn(), analyze: vi.fn() };
});
vi.mock("@/sources/registry", async importOriginal => ({
  ...await importOriginal<typeof import("@/sources/registry")>(),
  createWorkerSourceProvider: () => ({ descriptor: { id: "web_brave" }, collect }),
}));
vi.mock("@/lib/summarizer", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/summarizer")>(), isSummaryEnabled: () => true,
}));
vi.mock("@/lib/content-router", () => ({ CONTENT_ANALYSIS_VERSION: "local-pipeline", routeContentItems: analyze }));

afterAll(() => { vi.unstubAllEnvs(); });

describe.skipIf(process.env.RUN_DB_INTEGRATION_TESTS !== "1")("collection → analysis → events", () => {
  it.each([true, false])("keeps the commit boundary intact when the lease is lost = %s", async lost => {
    const id = randomUUID();
    const url = "https://example.test/" + id;
    await db.insert(monitors).values({
      id, name: "fenced collection", connectorId: "00000000-0000-0000-0000-000000000003",
      platform: "web_search", config: {}, nextRunAt: new Date(Date.now() - 3000),
    });
    collect.mockImplementation(async () => {
      if (lost) {
        await db.update(monitors).set({ leaseOwner: "replacement", leaseEpoch: 9 }).where(eq(monitors.id, id));
      }
      return { cursor: {}, items: [{ platform: "web_search", upstreamId: id, canonicalUrl: url, publishedAt: new Date(),
        title: "已提交的材料", text: "原文有完整的说明，可用于验证采集和归并之间的事务边界。", imageUrls: [], raw: {} }] };
    });
    const publish = vi.fn(() => { throw new Error("downstream offline"); });
    try {
      await collectDue(publish);
      const [run] = await db.select().from(collectionRuns).where(eq(collectionRuns.monitorId, id));
      const [monitor] = await db.select().from(monitors).where(eq(monitors.id, id));
      const docs = await db.select().from(items).where(eq(items.canonicalUrl, url));
      const charges = await db.select().from(usageLedger).where(eq(usageLedger.monitorId, id));
      if (lost) {
        expect(publish).not.toHaveBeenCalledWith("committed");
        expect(monitor).toMatchObject({ leaseOwner: "replacement", failureCount: 0 });
        expect(run).toMatchObject({ status: "failed", errorCode: "RUN_INTERRUPTED" });
        expect(docs).toHaveLength(0);
        expect(charges).toHaveLength(0);
      } else {
        expect(publish).toHaveBeenCalledExactlyOnceWith("committed");
        expect(monitor).toMatchObject({ leaseOwner: null, failureCount: 0 });
        expect(run.status).toBe("success");
        expect(docs).toMatchObject([{ analysisStatus: "pending" }]);
        expect(charges).toHaveLength(1);
      }
    } finally {
      await db.delete(usageLedger).where(eq(usageLedger.monitorId, id));
      await db.delete(monitors).where(eq(monitors.id, id));
      await db.delete(items).where(eq(items.canonicalUrl, url));
    }
  });

  it("makes a committed article readable while another source is still gathering", async () => {
    const ids = [randomUUID(), randomUUID()];
    const url = "https://example.test/" + randomUUID();
    let unblock!: () => void;
    const barrier = new Promise<void>(resolve => { unblock = resolve; });
    collect.mockImplementation(async ({ slow }: { slow: boolean }) => {
      if (slow) await barrier;
      return { cursor: {}, items: slow ? [] : [{
        platform: "web_search", upstreamId: randomUUID(), canonicalUrl: url, publishedAt: new Date(),
        title: "Acme Agent 2.0 正式发布", text: "这次发布包括了新的接口、开放条件和计费方式，开发者可以下载更新。", imageUrls: [], raw: {},
      }] };
    });
    analyze.mockImplementation(async (inputs: NormalizedItem[]) => ({
      outcomes: new Map(inputs.map(item => [item.platform + "|" + item.upstreamId, {
        status: "success", summary: "Acme Agent 2.0 新增接口和计费方式。", contentType: "product_update", topicTags: ["Agent"],
        relevanceScore: 89, retentionSource: "model", retentionReason: "接口变化", version: "local-pipeline",
        attempts: 1, processedAt: new Date(),
      }])), stats: { status: "success", attempted: inputs.length, succeeded: inputs.length, failed: 0 },
    }));
    await db.insert(monitors).values(ids.map((id, i) => ({
      id, name: "worker integration", connectorId: "00000000-0000-0000-0000-000000000003",
      platform: "web_search" as const, config: { slow: i === 0 }, nextRunAt: new Date(Date.now() - 3000 + i),
    })));
    const poll = runOnce();
    const read = () => db.select({ event: eventItems.eventId, attempts: items.analysisAttempts })
      .from(items).innerJoin(eventItems, eq(eventItems.itemId, items.id)).where(eq(items.canonicalUrl, url));
    try {
      await vi.waitFor(async () => {
        const [run] = await db.select().from(collectionRuns).where(eq(collectionRuns.monitorId, ids[1]));
        expect(run?.status).toBe("success");
      }, { timeout: 2000 });
      await vi.waitFor(async () => expect(await read()).toMatchObject([{ attempts: 1 }]), { timeout: 2000 });
      const [slow] = await db.select().from(collectionRuns).where(eq(collectionRuns.monitorId, ids[0]));
      expect(slow.status).toBe("running");
      expect(analyze).toHaveBeenCalledTimes(1);
    } finally {
      unblock();
      await poll;
      await waitForContentAnalysis();
      const [membership] = await read();
      await db.delete(usageLedger).where(inArray(usageLedger.monitorId, ids));
      await db.delete(monitors).where(inArray(monitors.id, ids));
      await db.delete(items).where(eq(items.canonicalUrl, url));
      if (membership) await db.delete(contentEvents).where(eq(contentEvents.id, membership.event));
    }
  }, 10000);
});
