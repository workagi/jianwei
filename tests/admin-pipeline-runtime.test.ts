import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdminContentPipeline } from "@/components/admin-content-pipeline";
import { db } from "@/db";
import {
  adminPipelineRuntime, loadAdminPipelineRuntime, type AdminPipelineRuntime, type PipelineStage,
} from "@/lib/admin-pipeline-runtime";
import { buildContentPipelineView } from "@/lib/content-pipeline";

const now = new Date("2026-12-12T05:30:00Z");
const stage: PipelineStage = {
  running: false, pending: false, startedAt: "2026-12-12T05:29:58Z", completedAt: "2026-12-12T05:29:59Z",
  durationMs: 1000, processed: 23, failures: 0, outcome: "success",
};

function record(analysis: unknown, projection: unknown = stage, service = "worker") {
  return { service, lastHeartbeatAt: now, pipeline: { analysis, projection } };
}

function render(runtime: AdminPipelineRuntime[]) {
  const view = buildContentPipelineView(
    [{ platform: "web_search", total: 1, withSummary: 1, structured: 1, withFullText: 1 }],
    { runs24h: 1, failedRuns24h: 0, partialRuns24h: 0, newItems24h: 1, lastRunAt: now,
      summaryAttempted24h: 1, summarySucceeded24h: 1, summaryFailed24h: 0 },
  );
  return renderToStaticMarkup(createElement(AdminContentPipeline, { view, runtime }));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("admin-only pipeline runtime", () => {
  it("strips identifiers, provider errors and arbitrary fields before rendering", () => {
    const row = record({ ...stage, errorMessage: "sensitive" }, stage, "worker:private-id");
    const runtime = adminPipelineRuntime([{ ...row, pipeline: { ...row.pipeline, token: "sensitive" } }], now);
    expect(runtime).toEqual([{ lastHeartbeatAt: now, stale: false, analysis: stage, projection: stage }]);
    const html = render(runtime);
    expect(html).toContain("自动分析");
    expect(html).toContain("事件归并");
    expect(html).toMatch(/上批处理 23 条 · .*13:29:59 完成 · 1000 ms/);
    expect(html).not.toMatch(/sensitive|private-id/);
  });

  it("does not substitute legacy replica data for the default worker", () => {
    const legacy = { service: "worker", lastHeartbeatAt: now, pipeline: null };
    const runtime = adminPipelineRuntime([record(stage, stage, "worker:legacy"), legacy], now);
    expect(runtime).toEqual([]);
    expect(render(runtime)).not.toContain("后台任务状态");
  });

  it("keeps the valid stage when the other snapshot is malformed", () => {
    for (const invalid of [{ processed: -1 }, { startedAt: "bad" }, { outcome: "unexpected" }, { failures: 1.5 }]) {
      const [snapshot] = adminPipelineRuntime([record({ ...stage, ...invalid })], now);
      expect(snapshot.analysis).toBeNull();
      expect(snapshot.projection).toEqual(stage);
    }
  });

  it("shows fresh replicas separately and discards stale running flags", () => {
    const old = { ...record({ ...stage, running: true }, stage, "worker:one"),
      lastHeartbeatAt: new Date(now.getTime() - 61_000) };
    const runtime = adminPipelineRuntime([old, record({ ...stage, outcome: "disabled" }, stage, "worker:two")], now, 60);
    expect(runtime[0]).toMatchObject({ stale: true, analysis: null, projection: null });
    const html = render(runtime);
    expect(html).toContain("心跳已超时");
    expect(html).toContain("未启用");
    expect(html).not.toContain("处理中");
    expect(html).not.toContain("处理正常");
  });

  it("distinguishes active work, pending tasks, pauses and consecutive errors", () => {
    const running = { ...stage, running: true, pending: true };
    const paused = { ...stage, outcome: "paused", processed: 0 };
    const first = render(adminPipelineRuntime([record(running, paused)], now));
    expect(first).toContain("处理中");
    expect(first).toContain("有后续任务");
    expect(first).toContain("已暂停");
    expect(first).not.toContain("连续异常");
    const failed = render(adminPipelineRuntime([record(stage, { ...stage, outcome: "error", failures: 2 })], now));
    expect(failed).toContain("连续异常 2 次");
    expect(failed).toContain("需要检查");
    expect(failed).not.toContain("没有明显积压");
  });

  it("keeps settings available if the heartbeat query fails", async () => {
    vi.stubEnv("DATABASE_URL", "postgresql://example.invalid/test");
    vi.spyOn(db, "select").mockImplementation(() => { throw new Error("diagnostic failed"); });
    await expect(loadAdminPipelineRuntime()).resolves.toEqual([]);
  });
});
