import { afterEach, describe, expect, it, vi } from "vitest";
import { createContentPipeline, pollIntervalMs, type Batch } from "@/worker/pipeline";
import { pipelineStageSchema } from "@/lib/pipeline-status";

const idle: Batch = { processed: 0, outcome: "idle" };
const done: Batch = { processed: 1, outcome: "success" };
function barrier() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}
function subject() {
  const analyze = vi.fn(async (): Promise<Batch> => idle);
  const project = vi.fn(async (): Promise<Batch> => idle);
  const onFailure = vi.fn();
  return { analyze, project, onFailure, pipeline: createContentPipeline({ analyze, project, onFailure }) };
}

afterEach(() => vi.useRealTimers());

describe("content processing lifecycle", () => {
  it("guards timer overflow, invalid input and very short poll intervals", () => {
    expect(pollIntervalMs("1")).toBe(5000);
    expect(pollIntervalMs("25")).toBe(25000);
    for (const value of ["0", "-1", "NaN", "Infinity", "2147484"]) {
      expect(pollIntervalMs(value)).toBe(60000);
    }
  });

  it("keeps the last batch size and timestamp across empty scans", async () => {
    const { pipeline, project } = subject();
    project.mockResolvedValueOnce({ ...done, more: true, processed: 200 });
    pipeline.wake();
    await pipeline.wait();
    expect(project).toHaveBeenCalledTimes(2);
    expect(pipeline.snapshot().projection).toMatchObject({ processed: 200, outcome: "idle", pending: false });
  });

  it("coalesces hints before and during a scan without running the same stage twice in parallel", async () => {
    const { pipeline, analyze, project } = subject();
    const gate = barrier();
    analyze.mockImplementationOnce(async () => { await gate.wait; return idle; });
    for (let i = 0; i < 100; i++) pipeline.wake();
    await Promise.resolve();
    expect(analyze).toHaveBeenCalledTimes(1);
    expect(project).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 100; i++) pipeline.wake();
    await Promise.resolve();
    const captured = pipeline.snapshot();
    expect(captured.analysis).toMatchObject({ running: true, pending: true });
    expect(analyze).toHaveBeenCalledTimes(1);
    gate.open();
    await pipeline.wait();
    expect(analyze).toHaveBeenCalledTimes(2);
    expect(project).toHaveBeenCalledTimes(2);
    expect(captured.analysis.running).toBe(true);
    expect(pipeline.snapshot().analysis).toMatchObject({ running: false, pending: false });
    for (const status of Object.values(pipeline.snapshot())) expect(pipelineStageSchema.parse(status)).toEqual(status);
  });

  it("rechecks projection when analysis commits during an in-flight empty read", async () => {
    const { pipeline, analyze, project } = subject();
    const gate = barrier();
    analyze.mockResolvedValueOnce(done);
    project.mockImplementationOnce(async () => { await gate.wait; return idle; }).mockResolvedValueOnce(done);
    pipeline.wake();
    await vi.waitFor(() => expect(pipeline.snapshot().projection.pending).toBe(true));
    expect(project).toHaveBeenCalledTimes(1);
    gate.open();
    await pipeline.wait();
    expect(project).toHaveBeenCalledTimes(2);
    expect(pipeline.snapshot().projection).toMatchObject({ outcome: "success", processed: 1 });
  });

  it("bounds continuous work and recovers at the next independent tick", async () => {
    vi.useFakeTimers();
    const { pipeline, analyze, project } = subject();
    const controller = new AbortController();
    analyze.mockResolvedValue({ ...done, more: true });
    project.mockResolvedValue({ ...done, processed: 200, more: true });
    pipeline.startRecovery(5000, controller.signal);
    await pipeline.wait();
    expect(analyze).toHaveBeenCalledTimes(3);
    expect(pipeline.snapshot().analysis.pending).toBe(true);
    expect(pipeline.snapshot().projection.pending).toBe(true);
    analyze.mockResolvedValue(idle);
    project.mockResolvedValue(idle);
    await vi.advanceTimersByTimeAsync(5000);
    await pipeline.wait();
    expect(analyze).toHaveBeenCalledTimes(4);
    expect(pipeline.snapshot().analysis.pending).toBe(false);
    expect(pipeline.snapshot().projection.pending).toBe(false);
    controller.abort();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(analyze).toHaveBeenCalledTimes(4);
  });

  it.each(["paused", "disabled", "error", "idle"] as const)("never loops on %s or a busy projector", async outcome => {
    const { pipeline, analyze, project } = subject();
    analyze.mockResolvedValue({ outcome, processed: 0, more: true });
    project.mockResolvedValue({ outcome: "busy", processed: 0, more: true });
    pipeline.wake();
    await pipeline.wait();
    expect(analyze).toHaveBeenCalledTimes(1);
    expect(project.mock.calls.length).toBeLessThanOrEqual(2);
    expect(pipeline.snapshot().analysis).toMatchObject({ failures: outcome === "error" ? 1 : 0, outcome });
    expect(pipeline.snapshot().projection).toMatchObject({ outcome: "busy", failures: 0 });
  });

  it("exposes a deferred original even if the initial projector ran before the budget check", async () => {
    const { pipeline, analyze, project } = subject();
    const gate = barrier();
    analyze.mockImplementation(async () => { await gate.wait; return { processed: 0, outcome: "paused" }; });
    pipeline.wake();
    await vi.waitFor(() => expect(pipeline.snapshot().projection.completedAt).toBeTruthy());
    gate.open();
    await pipeline.wait();
    expect(project).toHaveBeenCalledTimes(2);
    expect(pipeline.snapshot().analysis.outcome).toBe("paused");
  });

  it("isolates a failed stage and clears its failure counter on recovery", async () => {
    const { pipeline, analyze, project, onFailure } = subject();
    analyze.mockRejectedValue(new Error("private reason"));
    pipeline.wake();
    await pipeline.wait();
    expect(JSON.stringify(pipeline.snapshot())).not.toContain("private reason");
    expect(pipeline.snapshot().analysis.failures).toBe(1);
    expect(onFailure).toHaveBeenCalledWith("analysis", expect.any(Error));
    expect(project).toHaveBeenCalled();
    analyze.mockResolvedValue(done);
    pipeline.wake();
    await pipeline.wait();
    expect(pipeline.snapshot().analysis).toMatchObject({ outcome: "success", failures: 0 });
  });

  it("stops scheduling and waits for in-flight work when shutdown interrupts a scan", async () => {
    const { pipeline, analyze, project, onFailure } = subject();
    const controller = new AbortController();
    const gate = barrier();
    analyze.mockImplementation(async () => { await gate.wait; throw new Error("interrupted"); });
    pipeline.startRecovery(5000, controller.signal);
    await Promise.resolve();
    const finished = vi.fn();
    const completion = pipeline.wait().then(finished);
    controller.abort();
    pipeline.wake(controller.signal);
    await Promise.resolve();
    expect(finished).not.toHaveBeenCalled();
    gate.open();
    await completion;
    expect(project).toHaveBeenCalledTimes(1);
    expect(analyze).toHaveBeenCalledTimes(1);
    expect(onFailure).not.toHaveBeenCalled();
    expect(pipeline.snapshot().analysis.running).toBe(false);
  });
});
