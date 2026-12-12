import { sql as postgresClient } from "@/db";
import { getMonitorLeaseMs } from "./lease-manager";
import { workerLog } from "./logger";
import { collectDue } from "./collection-poll";
import { prepareCollectors, refreshCredentials } from "./source-settings";
import { contentTasks } from "./content-tasks";
import { writeHeartbeat } from "./heartbeat";
import { pollIntervalMs } from "./pipeline";
import { setupShutdown } from "./shutdown";
import {
  cleanupStaleRunningRuns,
  staleRunReaperIntervalMs,
} from "./stale-run-reaper";
import { HISTORY_PRUNE_BATCH_SIZE, pruneOperationalHistory } from "./maintenance";

export {
  gather, collectionRunIdempotencyKey, usageIdempotencyKey, startCollectionRun,
  shouldSuspendMonitor, isTransientMonitorFailure, isBudgetExhaustion, nextBudgetRetryAt,
  type GatherOutput,
} from "./collection-run";

const POLL_INTERVAL_MS = pollIntervalMs();

const pipeline = contentTasks(workerLog);
let lastMaintenanceAt = 0;
let pollStartedAt: Date | null = null;
let lastPollStartedAt: Date | null = null;
let lastPollCompletedAt: Date | null = null;
let lastSuccessfulPollAt: Date | null = null;
let lastPollErrorName: string | null = null;
let consecutivePollFailures = 0;
let lastCollectionSuccessAt: Date | null = null;
let lastCollectionFailureAt: Date | null = null;
let consecutiveCollectionFailures = 0;

function recordCollectionSuccess(now = new Date()): void {
  lastCollectionSuccessAt = now;
  consecutiveCollectionFailures = 0;
}

function recordCollectionFailure(now = new Date()): void {
  lastCollectionFailureAt = now;
  consecutiveCollectionFailures += 1;
}

async function pollCollectors(signal?: AbortSignal) {
  if (signal?.aborted) return 0;
  await prepareCollectors();
  const count = await collectDue(result => {
    if (result === "failure") recordCollectionFailure();
    if (result === "committed" || result === "empty") recordCollectionSuccess();
    if (result === "committed") pipeline.wake(signal);
  }, signal);
  if (!signal?.aborted && Date.now() - lastMaintenanceAt >= 86_400_000) {
    const pruned = await pruneOperationalHistory().catch(error => workerLog.warn("history.prune.failed", { error }));
    if (pruned && pruned.collectionRuns < HISTORY_PRUNE_BATCH_SIZE && pruned.modelAttempts < HISTORY_PRUNE_BATCH_SIZE) {
      lastMaintenanceAt = Date.now();
    }
  }
  return count;
}

/** One manual cycle. Importing this module never starts a timer. */
export async function runOnce(signal?: AbortSignal) {
  if (signal?.aborted) return 0;
  await refreshCredentials();
  pipeline.wake(signal);
  return pollCollectors(signal);
}

export const waitForContentAnalysis = pipeline.wait;

export async function markWorkerHeartbeat(now = new Date()) {
  await writeHeartbeat({
    pollStartedAt, lastPollStartedAt, lastPollCompletedAt, lastSuccessfulPollAt, lastPollErrorName,
    consecutivePollFailures, lastCollectionSuccessAt, lastCollectionFailureAt, consecutiveCollectionFailures,
    pipeline: pipeline.snapshot(),
  }, now);
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  const shutdown = setupShutdown(workerLog);
  const { signal } = shutdown;
  workerLog.info("worker.started", {
    pid: process.pid,
    pollIntervalSeconds: POLL_INTERVAL_MS / 1000,
    monitorLeaseSeconds: getMonitorLeaseMs() / 1000,
  });
  await markWorkerHeartbeat();
  let heartbeatPromise: Promise<void> | null = null;
  const startHeartbeat = () => {
    if (heartbeatPromise) return;
    heartbeatPromise = markWorkerHeartbeat()
      .catch((error) => workerLog.warn("worker.heartbeat.failed", { error }))
      .finally(() => { heartbeatPromise = null; });
  };
  const heartbeatTimer = setInterval(startHeartbeat, 15_000);
  let staleReaperPromise: Promise<void> | null = null;
  const startStaleReaper = () => {
    if (staleReaperPromise) return;
    staleReaperPromise = cleanupStaleRunningRuns(getMonitorLeaseMs(), workerLog)
      .then((cleaned) => {
        if (cleaned) workerLog.warn("collection.stale_runs.cleaned", { cleaned });
      })
      .catch((error) => workerLog.warn("collection.stale_runs.cleanup_failed", { error }))
      .finally(() => { staleReaperPromise = null; });
  };
  startStaleReaper();
  if (staleReaperPromise) await staleReaperPromise;
  const staleReaperTimer = setInterval(startStaleReaper, staleRunReaperIntervalMs());
  // Load persisted model settings before deciding which originals are eligible.
  await refreshCredentials();
  pipeline.startRecovery(POLL_INTERVAL_MS, signal);
  while (!signal.aborted) {
    pollStartedAt = new Date();
    lastPollStartedAt = pollStartedAt;
    try {
      const count = await pollCollectors(signal);
      const completedAt = new Date();
      lastPollCompletedAt = completedAt;
      lastSuccessfulPollAt = completedAt;
      lastPollErrorName = null;
      consecutivePollFailures = 0;
      workerLog.info("worker.poll.completed", { claimedMonitorCount: count });
    } catch (err) {
      lastPollCompletedAt = new Date();
      lastPollErrorName = err instanceof Error ? err.name : "UnknownError";
      consecutivePollFailures += 1;
      workerLog.error("worker.poll.failed", { error: err });
    }
    pollStartedAt = null;
    startHeartbeat();
    await heartbeatPromise;
    // 以 1s 粒度等待，便于收到 SIGTERM 时快速退出。
    const deadline = Date.now() + POLL_INTERVAL_MS;
    while (Date.now() < deadline && !signal.aborted) await sleep(1000);
    if (!signal.aborted) await refreshCredentials();
  }
  clearInterval(heartbeatTimer);
  clearInterval(staleReaperTimer);
  await Promise.allSettled([
    waitForContentAnalysis(),
    ...(heartbeatPromise ? [heartbeatPromise] : []),
    ...(staleReaperPromise ? [staleReaperPromise] : []),
  ]);
  shutdown.dispose();
  await postgresClient.end({ timeout: 5 });
  workerLog.info("worker.stopped");
}

// Only run the loop when invoked directly (e.g. `pnpm worker`). When imported
// by unit tests, this must not execute.
if (process.argv[1] && /worker\/index\.(?:ts|js)$/.test(process.argv[1])) {
  main().catch((err) => {
    workerLog.error("worker.fatal", { error: err });
    process.exit(1);
  });
}
