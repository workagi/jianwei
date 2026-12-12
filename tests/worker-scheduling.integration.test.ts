import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { db } from "@/db";
import { connectors, monitors } from "@/db/schema";
import { resolveSourceProviderId } from "@/sources/registry";
import { claimMonitor, listDueMonitors } from "@/worker/lease-manager";

describe.skipIf(process.env.RUN_DB_INTEGRATION_TESTS !== "1")("worker provider scheduling", () => {
  // Keep the fixture older than the seed monitors, without modifying their schedules.
  const now = new Date("2000-01-01T00:00:00Z");
  const earlier = new Date(now.getTime() - 1_000);
  const later = new Date(now.getTime() + 1_000);
  const connectorIds: string[] = [];

  async function connector(platform: typeof monitors.$inferSelect.platform) {
    const id = randomUUID();
    await db.insert(connectors).values({ id, platform, provider: "fixture", name: "Scheduling fixture" });
    connectorIds.push(id);
    return id;
  }

  afterEach(async () => {
    await db.delete(monitors).where(inArray(monitors.connectorId, connectorIds));
    await db.delete(connectors).where(inArray(connectors.id, connectorIds));
    connectorIds.length = 0;
  });

  it("includes the 101st monitor when an earlier provider fills the entire window", async () => {
    const wechat = await connector("wechat");
    const search = await connector("web_search");
    const ids = Array.from({ length: 100 }, () => randomUUID()).sort();
    const searchId = randomUUID();
    await db.insert(monitors).values(ids.map((id, i) => ({
      id, connectorId: wechat, platform: "wechat" as const, name: "Account", nextRunAt: earlier,
      config: i % 2 ? {} : { provider: "werss" },
    })));
    await db.insert(monitors).values({
      id: searchId, connectorId: search, platform: "web_search", name: "Search", nextRunAt: now, config: {},
    });

    const due = await listDueMonitors(now);
    expect(due.map(row => row.id)).toEqual([ids[0], searchId, ...ids.slice(1, 99)]);
    expect(due[1].providerId).toBe("web_brave");
    expect(due[0]).not.toHaveProperty("config");
    expect(due[0]).not.toHaveProperty("cursor");
  });

  it("uses collector routes, filters eligibility before ranking, and rechecks the provider on claim", async () => {
    const connectorId = await connector("wechat");
    const base = { connectorId, platform: "wechat" as const, name: "Fixture", config: {}, nextRunAt: earlier };
    const eligible = [
      { ...base, id: randomUUID(), config: { provider: "zlzchat" }, leaseUntil: now },
      { ...base, id: randomUUID(), config: { kind: "keyword_rule", provider: "zlzchat" } },
      { ...base, id: randomUUID(), nextRunAt: now },
    ];
    await db.insert(monitors).values([
      { ...base, enabled: false },
      { ...base, leaseUntil: later },
      { ...base, nextRunAt: later },
      ...eligible,
    ]);

    const due = await listDueMonitors(now);
    expect(due).toHaveLength(3);
    for (const row of eligible) {
      const candidate = due.find(monitor => monitor.id === row.id);
      expect(candidate?.providerId).toBe(resolveSourceProviderId(row.platform, row.config));
    }
    const account = due.find(row => row.providerId === "wechat_werss")!;
    await db.update(monitors).set({ config: { provider: "zlzchat" } }).where(eq(monitors.id, account.id));
    expect(await claimMonitor(account, now)).toBeNull();
    const current = (await listDueMonitors(now)).find(row => row.id === account.id)!;
    expect(current.providerId).toBe("wechat_zlzchat");
    const claims = await Promise.all([claimMonitor(current, now), claimMonitor(current, now)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
  });
});
