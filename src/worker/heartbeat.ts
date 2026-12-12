import { writeFile } from "node:fs/promises";
import { db } from "@/db";
import { runtimeHealth } from "@/db/schema";
import { deriveWorkerRuntimeStatus } from "@/lib/system-health";
import type { PipelineStage } from "@/lib/pipeline-status";
import { getLeaseWorkerId, getWorkerHealthService } from "./lease-manager";

const WORKER_HEARTBEAT_FILE = process.env.WORKER_HEARTBEAT_FILE ?? "/tmp/jianwei-worker-heartbeat";
const WORKER_DEGRADED_AFTER_POLL_FAILURES = Math.max(
  1,
  Number(process.env.WORKER_DEGRADED_AFTER_POLL_FAILURES) || 3,
);
const WORKER_DEGRADED_AFTER_COLLECTION_FAILURES = Math.max(
  1,
  Number(process.env.WORKER_DEGRADED_AFTER_COLLECTION_FAILURES) || 3,
);

interface WorkerState {
  pollStartedAt: Date | null;
  lastPollStartedAt: Date | null;
  lastPollCompletedAt: Date | null;
  lastSuccessfulPollAt: Date | null;
  lastPollErrorName: string | null;
  consecutivePollFailures: number;
  lastCollectionSuccessAt: Date | null;
  lastCollectionFailureAt: Date | null;
  consecutiveCollectionFailures: number;
  pipeline: { analysis: PipelineStage; projection: PipelineStage };
}

export async function writeHeartbeat(state: WorkerState, now = new Date()) {
  const status = deriveWorkerRuntimeStatus({
    ...state,
    pollFailureThreshold: WORKER_DEGRADED_AFTER_POLL_FAILURES,
    collectionFailureThreshold: WORKER_DEGRADED_AFTER_COLLECTION_FAILURES,
  });
  const detail = { pid: process.pid, workerId: getLeaseWorkerId(), ...state };
  await Promise.all([
    writeFile(WORKER_HEARTBEAT_FILE, now.toISOString(), "utf8"),
    db.insert(runtimeHealth).values({
      service: getWorkerHealthService(),
      status,
      lastHeartbeatAt: now,
      detail,
    }).onConflictDoUpdate({
      target: runtimeHealth.service,
      set: { status, lastHeartbeatAt: now, detail },
    }),
  ]);
}
