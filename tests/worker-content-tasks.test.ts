import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStructuredLogger } from "@/lib/structured-log";
import { refreshSummaryCredentials } from "@/lib/summary-credentials";
import { contentTasks } from "@/worker/content-tasks";

const { load, analyze, project } = vi.hoisted(() => ({ load: vi.fn(), analyze: vi.fn(), project: vi.fn() }));
vi.mock("@/db/queries", () => ({ loadApiCredentials: load }));
vi.mock("@/lib/summary-backfill", () => ({ backfillMissingSummaries: analyze }));
vi.mock("@/lib/event-projection", () => ({ EVENT_PROJECTION_BATCH_SIZE: 200, refreshEventProjectionBatch: project }));

const log = createStructuredLogger({}, { write: () => {} });

beforeEach(() => {
  load.mockResolvedValue([]);
  analyze.mockResolvedValue({ processed: 0, stats: { status: "not_applicable" } });
  project.mockResolvedValue({ processed: 0, assigned: 0, busy: false });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("production content adapters", () => {
  it.each([
    ["rate_limited", 0, 1, "paused"],
    ["rate_limited", 1, 0, "error"],
    ["partial", 1, 1, "error"],
    ["partial", 0, 1, "paused"],
    ["disabled", 0, 0, "disabled"],
  ] as const)("maps %s with %i failures and %i deferrals to %s", async (status, failed, deferred, expected) => {
    const tasks = contentTasks(log);
    analyze.mockResolvedValue({ processed: failed, stats: { status, failed, deferred } });
    tasks.wake();
    await tasks.wait();
    expect(analyze).toHaveBeenCalledExactlyOnceWith(expect.any(Number), expect.objectContaining({ scope: "automatic" }));
    expect(tasks.snapshot().analysis).toMatchObject({ outcome: expected, failures: expected === "error" ? 1 : 0 });
  });

  it("continues through revisions even if no new events were assigned", async () => {
    const tasks = contentTasks(log);
    project.mockResolvedValueOnce({ processed: 200, assigned: 0, busy: false })
      .mockResolvedValueOnce({ processed: 1, assigned: 0, busy: false });
    tasks.wake();
    await tasks.wait();
    expect(project).toHaveBeenCalledTimes(2);
    expect(tasks.snapshot().projection.processed).toBe(1);
  });

  it("loads current settings before projection and retries a failed refresh on the next tick", async () => {
    vi.stubEnv("SUMMARY_PROVIDER", "");
    const tasks = contentTasks(log);
    load.mockRejectedValueOnce(new Error("settings temporarily unavailable"));
    tasks.wake();
    await tasks.wait();
    expect(project).not.toHaveBeenCalled();
    expect(tasks.snapshot().projection.failures).toBe(1);
    load.mockResolvedValueOnce([{ key: "SUMMARY_PROVIDER", value: "fixture" }]);
    const seen: string[] = [];
    project.mockImplementation(async () => {
      seen.push(process.env.SUMMARY_PROVIDER!);
      return { processed: 0, assigned: 0, busy: false };
    });
    tasks.wake();
    await tasks.wait();
    expect(seen).toEqual(["fixture"]);
    expect(tasks.snapshot().projection.failures).toBe(0);
  });

  it("shares only overlapping settings reads and ignores unknown keys", async () => {
    vi.stubEnv("SUMMARY_MODEL", "initial");
    vi.stubEnv("IGNORED", undefined);
    load.mockResolvedValueOnce([{ key: "SUMMARY_MODEL", value: "first" }, { key: "IGNORED", value: "y" }]);
    await Promise.all([refreshSummaryCredentials(), refreshSummaryCredentials()]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(process.env.SUMMARY_MODEL).toBe("first");
    expect(process.env.IGNORED).toBeUndefined();
    load.mockResolvedValueOnce([{ key: "SUMMARY_MODEL", value: "second" }]);
    await refreshSummaryCredentials();
    expect(process.env.SUMMARY_MODEL).toBe("second");
  });
});
