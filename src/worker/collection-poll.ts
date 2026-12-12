import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { monitors } from "@/db/schema";
import type { SourceProviderId } from "@/sources/ids";
import { runMonitor, type CollectionResult } from "./collection-run";
import { claimMonitor, listDueMonitors, retryLeaseRenewal, getLeaseWorkerId, getMonitorLeaseMs, type ClaimedMonitor } from "./lease-manager";
import { workerLog } from "./logger";

const WORKER_CONCURRENCY = Math.max(1, Number(process.env.WORKER_CONCURRENCY ?? "2") || 0);
const providerConcurrency: Record<SourceProviderId, number> = {
  wechat_werss: 1,
  wechat_zlzchat: 1,
  wechat_keyword: 1, // Local rules do not occupy the WeRSS browser.
  x_grok: 1,
  x_official: 1,
  web_brave: 2,
  web_tavily: 2,
  web_serper: 2,
  trendradar: 2,
};

type Publish = (result: CollectionResult) => void;

async function runWithLease(claimed: ClaimedMonitor, publish: Publish, shutdownSignal?: AbortSignal) {
  const claimedEpoch = claimed.leaseEpoch;
  const leaseController = new AbortController();
  const taskSignal = shutdownSignal
    ? AbortSignal.any([shutdownSignal, leaseController.signal])
    : leaseController.signal;
  let leaseRenewalRunning = false;
  const leaseRenewalTimer = setInterval(() => {
    if (leaseRenewalRunning) return;
    leaseRenewalRunning = true;
    retryLeaseRenewal(async () => {
      const rows = await db.update(monitors)
        .set({
          leaseUntil: new Date(Date.now() + getMonitorLeaseMs()),
        })
        .where(and(
          eq(monitors.id, claimed.id),
          eq(monitors.leaseOwner, getLeaseWorkerId()),
          eq(monitors.leaseEpoch, claimedEpoch),
        ))
        .returning({ id: monitors.id });
      return rows.length === 1;
    }, { signal: taskSignal })
      .then((renewed) => {
        if (!renewed) {
          leaseController.abort(new Error("LEASE_LOST"));
          workerLog.error("monitor.lease_renewal.lost", {
            monitorId: claimed.monitorId,
            platform: claimed.platform,
          });
        }
      })
      .catch((error) => {
        if (taskSignal.aborted) return;
        leaseController.abort(new Error("LEASE_RENEWAL_UNCONFIRMED", { cause: error }));
        workerLog.error("monitor.lease_renewal.failed", {
          monitorId: claimed.monitorId,
          platform: claimed.platform,
          error,
        });
      })
      .finally(() => { leaseRenewalRunning = false; });
  }, Math.min(60_000, Math.max(5_000, Math.floor(getMonitorLeaseMs() / 3))));
  const stopRenewal = () => clearInterval(leaseRenewalTimer);
  taskSignal.addEventListener("abort", stopRenewal, { once: true });
  try {
    if (taskSignal.aborted) return;
    publish(await runMonitor(claimed, claimedEpoch, taskSignal, shutdownSignal));
  } finally {
    taskSignal.removeEventListener("abort", stopRenewal);
    stopRenewal();
    // Release the lease only if we still own it (epoch matches).
    // Adding leaseEpoch prevents a stale worker from releasing a lease
    // that has already been taken by another worker.
    await db.update(monitors).set({ leaseOwner: null, leaseUntil: null }).where(and(
      eq(monitors.id, claimed.id),
      eq(monitors.leaseOwner, getLeaseWorkerId()),
      eq(monitors.leaseEpoch, claimedEpoch),
    ));
  }
}

// Wait on completions, including when the next claim throws. No slot can
// leak into a later poll. After shutdown give non-cooperative sources 30s.
export async function collectDue(publish: Publish, shutdownSignal?: AbortSignal): Promise<number> {
  if (shutdownSignal?.aborted) return 0;
  const due = await listDueMonitors();
  const active = new Set<Promise<void>>();
  const byProvider = new Map<SourceProviderId, number>();
  let claimedCount = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expire!: () => void;
  const deadline = new Promise<void>(resolve => { expire = resolve; });
  const stop = () => { timer = setTimeout(expire, 30_000); };
  if (shutdownSignal?.aborted) return 0;
  shutdownSignal?.addEventListener("abort", stop, { once: true });
  try {
    for (const candidate of due) {
      if (shutdownSignal?.aborted) break;
      if (active.size >= WORKER_CONCURRENCY) await Promise.race([...active, deadline]);
      if (shutdownSignal?.aborted) break;
      const provider = candidate.providerId;
      if ((byProvider.get(provider) ?? 0) >= providerConcurrency[provider]) continue;
      const claimed = await claimMonitor(candidate);
      if (!claimed) continue;
      claimedCount++;
      byProvider.set(provider, (byProvider.get(provider) ?? 0) + 1);
      const task = runWithLease(claimed, publish, shutdownSignal)
        .catch(error => workerLog.error("monitor.task.unhandled", {
          monitorId: candidate.id, platform: candidate.platform, error,
        }))
        .finally(() => {
          active.delete(task);
          byProvider.set(provider, (byProvider.get(provider) ?? 1) - 1);
        });
      active.add(task);
    }
  } finally {
    await Promise.race([Promise.all(active), deadline]);
    clearTimeout(timer);
    shutdownSignal?.removeEventListener("abort", stop);
    if (active.size) workerLog.warn("worker.shutdown.forced", { pendingTasks: active.size });
  }
  return claimedCount;
}
