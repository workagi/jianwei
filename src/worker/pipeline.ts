import type { PipelineStage } from "@/lib/pipeline-status";

export type Batch = {
  processed: number;
  outcome: PipelineStage["outcome"];
  /** The previous batch made progress and filled its limit. */
  more?: boolean;
};

type Operation = (signal?: AbortSignal) => Promise<Batch>;
type OnFailure = (stage: "analysis" | "projection", error: unknown) => void;

// Bound work per wake, even when a queue stays full. Durable checkpoints are
// reconciled periodically. No array of hints or payloads grows under load.
const MAX_PASSES = 3;

export function pollIntervalMs(raw = process.env.WORKER_POLL_INTERVAL_SECONDS) {
  const seconds = Number(raw);
  // Larger values overflow a Node timer and would schedule a scan every millisecond.
  return Number.isFinite(seconds) && seconds > 0 && seconds * 1000 <= 2_147_483_647
    ? Math.max(5, seconds) * 1000 : 60_000;
}

function stage(name: "analysis" | "projection", run: Operation, onFailure: OnFailure) {
  const status: PipelineStage = {
    running: false, pending: false, startedAt: null, completedAt: null,
    durationMs: null, processed: 0, failures: 0, outcome: "idle",
  };
  let active: Promise<void> | undefined;
  async function drain(signal?: AbortSignal) {
    try {
      for (let pass = 0; pass < MAX_PASSES && status.pending && !signal?.aborted; pass++) {
        status.pending = false;
        status.running = true;
        const start = Date.now();
        status.startedAt = new Date(start).toISOString();
        let batch: Batch;
        try {
          batch = await run(signal);
        } catch (error) {
          if (signal?.aborted) break;
          batch = { processed: 0, outcome: "error" };
          onFailure(name, error);
        }
        const end = Date.now();
        // A trailing empty scan shouldn't erase the last batch before the
        // heartbeat can report it. Keep the processing count and time together.
        if (batch.outcome !== "idle" || status.completedAt === null) {
          status.completedAt = new Date(end).toISOString();
          status.durationMs = Math.max(0, end - start);
          status.processed = batch.processed;
        }
        status.outcome = batch.outcome;
        status.failures = batch.outcome === "error" ? status.failures + 1 : 0;
        // An independent commit can arrive during an empty scan. Keep the
        // pending flag in that case, but never spin on lock or budget failure.
        if (batch.outcome !== "success" && batch.outcome !== "idle") break;
        if (batch.more && batch.processed > 0) status.pending = true;
      }
    } finally {
      if (signal?.aborted) status.pending = false;
      status.running = false;
      active = undefined;
    }
  }
  return {
    wake(signal?: AbortSignal) {
      if (signal?.aborted) return;
      status.pending = true;
      // Assign the promise before calling the operation, including synchronous failures.
      active ??= Promise.resolve().then(() => drain(signal));
    },
    wait: () => active,
    snapshot: () => ({ ...status }),
  };
}

/** A hint only asks the worker to re-read PostgreSQL. The committed revision,
 * analysis claim and event checkpoint decide what may actually be processed. */
export function createContentPipeline(operations: {
  analyze: Operation;
  project: Operation;
  onFailure: OnFailure;
}) {
  const projection = stage("projection", operations.project, operations.onFailure);
  const analysis = stage("analysis", async signal => {
    let batch: Batch | undefined;
    try {
      batch = await operations.analyze(signal);
      return batch;
    } finally {
      // A partial write or quota deferral can also make originals visible.
      if (!batch || batch.processed || batch.outcome === "paused" || batch.outcome === "error") projection.wake(signal);
    }
  }, operations.onFailure);

  function wake(signal?: AbortSignal) {
    analysis.wake(signal);
    projection.wake(signal);
  }
  return {
    wake,
    snapshot: () => ({ analysis: analysis.snapshot(), projection: projection.snapshot() }),
    async wait() {
      // Analysis can wake projection at the end of its final batch.
      await analysis.wait();
      await projection.wait();
    },
    startRecovery(intervalMs: number, signal: AbortSignal) {
      if (signal.aborted) return;
      wake(signal);
      const timer = setInterval(() => wake(signal), intervalMs);
      signal.addEventListener("abort", () => clearInterval(timer), { once: true });
    },
  };
}
