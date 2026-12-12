import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NormalizedItem } from "@/connectors/types";
import { routeContentItems } from "@/lib/content-router";
import { resetModelReceiptsForTests } from "@/lib/model-receipts";
import { isSummaryActiveFor } from "@/lib/summarizer";

function item(id: string): NormalizedItem {
  return {
    platform: "web_search", upstreamId: id, canonicalUrl: `https://example.test/${id}`,
    title: "模型更新", text: "新模型支持更长的上下文。", imageUrls: [], publishedAt: new Date(), raw: {},
  };
}

beforeEach(() => {
  vi.stubEnv("SUMMARY_PROVIDER", "openai");
  vi.stubEnv("SUMMARY_API_KEY", "test-key");
  vi.stubEnv("SUMMARY_MAX_CONCURRENCY", "1");
  vi.stubEnv("MODEL_DAILY_REQUEST_LIMIT", "1");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetModelReceiptsForTests();
});

describe("daily model budget", () => {
  it("defers unpaid work without spending the document's attempt allowance", async () => {
    vi.stubEnv("MODEL_DAILY_REQUEST_LIMIT", "0");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const { outcomes, stats } = await routeContentItems([item("new")]);
    expect(fetch).not.toHaveBeenCalled();
    expect(outcomes.get("web_search|new")).toMatchObject({
      status: "pending", attempts: 0, errorCode: "MODEL_DAILY_BUDGET_EXHAUSTED",
    });
    expect(stats).toMatchObject({ status: "rate_limited", attempted: 0, succeeded: 0, failed: 0, deferred: 1 });
  });

  it("still reuses paid results in a mixed batch and resumes at Shanghai midnight", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-01T15:59:59Z"));
    const fetch = vi.fn(async () => Response.json({ choices: [{ message: { content: "模型更新并增加上下文长度。" } }] }));
    vi.stubGlobal("fetch", fetch);
    await routeContentItems([item("saved")]);
    const { outcomes, stats } = await routeContentItems([item("new"), item("saved")]);
    expect(stats).toMatchObject({ status: "partial", attempted: 1, failed: 0, reused: 1, succeeded: 1 });
    expect(outcomes.get("web_search|new")).toMatchObject({ attempts: 0, status: "pending" });
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2026-10-01T16:00:00Z"));
    expect((await routeContentItems([item("new")])).stats.succeeded).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("charges an actual upstream 429 as a failed attempt", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("slow down", { status: 429 })));
    const { outcomes, stats } = await routeContentItems([item("limited")]);
    expect(outcomes.get("web_search|limited")).toMatchObject({
      status: "failed", attempts: 1, errorCode: "SUMMARY_RATE_LIMITED",
    });
    expect(stats).toMatchObject({ status: "rate_limited", attempted: 1, failed: 1 });
  });

  it("counts a real HTTP 400 even when the budget blocks the compatible retry", async () => {
    const fetch = vi.fn(async () => new Response("response_format is unsupported", { status: 400 }));
    vi.stubGlobal("fetch", fetch);
    const { outcomes, stats } = await routeContentItems([item("unsupported")]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(outcomes.get("web_search|unsupported")).toMatchObject({
      status: "failed", attempts: 1, errorCode: "MODEL_DAILY_BUDGET_EXHAUSTED",
    });
    expect(stats).toMatchObject({ status: "rate_limited", attempted: 1, failed: 1 });
  });
});

it("uses the same Ark provider alias for WeChat hydration and model routing", () => {
  vi.stubEnv("SUMMARY_PROVIDER", "ark");
  vi.stubEnv("SUMMARY_SKIP_PLATFORMS", "");
  expect(isSummaryActiveFor("wechat")).toBe(true);
  vi.stubEnv("SUMMARY_SKIP_PLATFORMS", "wechat");
  expect(isSummaryActiveFor("wechat")).toBe(false);
});
