import { eq, like, or, sql } from "drizzle-orm";
import { z } from "zod";
import { pipelineStageSchema as stage, type PipelineStage } from "./pipeline-status";
import { db } from "@/db";
import { runtimeHealth } from "@/db/schema";
import { deriveWorkerHealth, selectWorkerHeartbeats } from "@/lib/system-health";

// Heartbeats can outlive a deployment. Only pass known fields to the admin
// component, and let either stage remain readable if the other changes shape.
const pipeline = z.object({ analysis: stage.nullable().catch(null), projection: stage.nullable().catch(null) });

export type { PipelineStage };
export type AdminPipelineRuntime = {
  lastHeartbeatAt: Date;
  stale: boolean;
  analysis: PipelineStage | null;
  projection: PipelineStage | null;
};

type Heartbeat = { service: string; lastHeartbeatAt: Date; pipeline: unknown };

export function adminPipelineRuntime(
  records: Heartbeat[],
  now = new Date(),
  staleAfterSeconds = Number(process.env.WORKER_HEALTHCHECK_STALE_SECONDS) || 300,
): AdminPipelineRuntime[] {
  return selectWorkerHeartbeats(records).flatMap(({ lastHeartbeatAt, pipeline: raw }) => {
    const snapshot = pipeline.safeParse(raw);
    if (!snapshot.success || (!snapshot.data.analysis && !snapshot.data.projection)) return [];
    const health = deriveWorkerHealth({ status: "ok", lastHeartbeatAt, now, staleAfterSeconds });
    if (health === "unknown") return [];
    const stale = health === "delayed";
    return [{ lastHeartbeatAt, stale,
      analysis: stale ? null : snapshot.data.analysis,
      projection: stale ? null : snapshot.data.projection,
    }];
  });
}

/** Called only after the admin page's session check. No public health payload changes. */
export async function loadAdminPipelineRuntime(): Promise<AdminPipelineRuntime[]> {
  if (!process.env.DATABASE_URL) return [];
  try {
    const records = await db.select({
      service: runtimeHealth.service,
      lastHeartbeatAt: runtimeHealth.lastHeartbeatAt,
      pipeline: sql<unknown>`${runtimeHealth.detail} -> 'pipeline'`,
    }).from(runtimeHealth)
      .where(or(eq(runtimeHealth.service, "worker"), like(runtimeHealth.service, "worker:%")))
      .orderBy(runtimeHealth.service);
    return adminPipelineRuntime(records);
  } catch {
    // A missing or unavailable diagnostic must not take down connector settings.
    return [];
  }
}
