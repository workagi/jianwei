import { refreshSummaryCredentials } from "@/lib/summary-credentials";
import { backfillMissingSummaries } from "@/lib/summary-backfill";
import { EVENT_PROJECTION_BATCH_SIZE, refreshEventProjectionBatch } from "@/lib/event-projection";
import type { StructuredLogger } from "@/lib/structured-log";
import { createContentPipeline, type Batch } from "./pipeline";

const retryAfterMinutes = Math.max(1, Number(process.env.CONTENT_RETRY_INTERVAL_MINUTES) || 15);
const maxAttempts = Math.max(1, Number(process.env.CONTENT_RETRY_MAX_ATTEMPTS) || 5);
const batchSize = Math.min(50, Math.max(1, Math.floor(Number(process.env.CONTENT_RETRY_BATCH_SIZE) || 5)));

export function contentTasks(log: StructuredLogger) {
  return createContentPipeline({
    async analyze(signal): Promise<Batch> {
      const { processed, stats } = await backfillMissingSummaries(batchSize, {
        scope: "automatic", retryAfterMinutes, maxAttempts, signal,
      });
      if (processed || stats.deferred) {
        log.info("analysis.retry.completed", {
          processed, attempted: stats.attempted, succeeded: stats.succeeded, failed: stats.failed,
          deferred: stats.deferred ?? 0, status: stats.status,
        });
      }
      if (stats.status === "disabled") return { processed, outcome: "disabled" };
      // Provider 429s are failed attempts. Only purely local deferrals are pauses.
      if (stats.failed || stats.status === "failed") return { processed, outcome: "error" };
      if (stats.deferred || stats.status === "rate_limited") return { processed, outcome: "paused" };
      return { processed, outcome: processed ? "success" : "idle", more: processed === batchSize };
    },
    async project(signal) {
      // A recovery tick can precede the next collector credential refresh.
      await refreshSummaryCredentials();
      signal?.throwIfAborted();
      const { processed, busy } = await refreshEventProjectionBatch();
      return { processed, outcome: busy ? "busy" : processed ? "success" : "idle", more: processed === EVENT_PROJECTION_BATCH_SIZE };
    },
    onFailure(stage, error) {
      log.warn(stage === "analysis" ? "analysis.retry.failed" : "events.refresh.failed", { error });
    },
  });
}
