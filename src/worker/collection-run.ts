import { db } from "@/db";
import { monitors, collectionRuns, usageLedger } from "@/db/schema";
import { and, eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import {
  commitPreparedIngest,
  createDrizzleIngestRepository,
  prepareIngest,
} from "@/ingestion/ingest-items";
import type {
  NormalizedItem,
  PlatformType,
  CollectContext,
  WebSearchMonitorConfig,
} from "@/connectors/types";
import { extractMonitorRulesFromConfig } from "@/lib/monitor-rules";
import { isWechatKeywordRuleConfig } from "@/connectors/types";
import { createWorkerSourceProvider } from "@/sources/registry";
import { collectFromProvider } from "@/sources/types";
import { monitorStaggerKey, nextStaggeredRunAt } from "@/lib/monitor-schedule";
import {
  releaseUsageReservation,
  reserveUsageBudget,
  settleUsageReservation,
  type UsageBudgetReservation,
} from "@/lib/usage-budget";
import {
  classifyMonitorFailure,
  monitorFailureAccounting,
} from "@/lib/monitor-error";
import { getLeaseWorkerId, getMonitorLeaseMs, type ClaimedMonitor } from "./lease-manager";
import { workerLog } from "./logger";

// Cost per 1000 billable units. Brave's published rate is $3 / 1k queries; X has
// no stable public rate, so it defaults to 0 and can be overridden.
const BRAVE_COST_PER_1K = 3;
const X_COST_PER_1K_UNITS = Number(process.env.X_COST_PER_1K_UNITS ?? "0") || 0;
// One official-X collection resolves the user once and can read up to 100 posts
// per configured page. Reserve the true ceiling used by the connector.
// Reserve the worst case so concurrent workers cannot push the monthly cap over
// its configured ceiling; successful runs still record their actual units.
const configuredXMaxPages = Number(process.env.X_API_MAX_PAGES ?? "20");
const X_OFFICIAL_MAX_BILLABLE_UNITS = 1 + 100 * (
  Number.isFinite(configuredXMaxPages)
    ? Math.min(100, Math.max(1, Math.floor(configuredXMaxPages)))
    : 20
);
const MONTHLY_BUDGET_USD = Number(process.env.X_BRAVE_MONTHLY_BUDGET_USD);
const BUDGET_ENABLED = Number.isFinite(MONTHLY_BUDGET_USD) && MONTHLY_BUDGET_USD > 0;
const MONITOR_DISABLE_AFTER_FAILURES = Number(process.env.WORKER_DISABLE_MONITOR_AFTER_FAILURES ?? "5") || 0;

// Per-gather hard timeout. A single connector that hangs (slow X API, wedged
// WeRSS/TrendRadar MCP) must not block the whole poll cycle and starve the
// other due monitors.
const GATHER_TIMEOUT_MS = (Number(process.env.WORKER_GATHER_TIMEOUT_SECONDS) || 60) * 1000;
// SuperGrok / X Search 自身允许接近 55 秒；给连接重试和响应解析留出余量，
// 避免外层通用 60 秒比连接器先结束而吞掉可理解的错误状态。
const X_GATHER_TIMEOUT_MS = (Number(process.env.WORKER_X_GATHER_TIMEOUT_SECONDS) || 70) * 1000;
// 微信公众号在「包含全文摘要」模式下会逐篇抓取文章正文（by_article 约 15–30s/篇），
// 需要比通用采集更长的超时预算，否则会被通用 60s 一刀切中断。
const WECHAT_GATHER_TIMEOUT_MS = (Number(process.env.WORKER_WECHAT_GATHER_TIMEOUT_SECONDS) || 180) * 1000;

interface GatherInput {
  platform: PlatformType;
  config: Record<string, unknown>;
  cursor: Record<string, unknown>;
}

export interface GatherOutput {
  items: NormalizedItem[];
  cursor: Record<string, unknown>;
  billableUnits?: number;
}

/** Collect one monitor through the unified source-provider registry. */
export async function gather(input: GatherInput, context?: CollectContext): Promise<GatherOutput> {
  const provider = createWorkerSourceProvider(input.platform, input.config);
  return collectFromProvider(provider, input.config, input.cursor, context);
}

type MonitorRow = typeof monitors.$inferSelect;
type WorkerDatabase = Pick<typeof db, "insert" | "update">;

export function collectionRunIdempotencyKey(monitorId: string, scheduledFor: Date): string {
  return `monitor:${monitorId}:${scheduledFor.toISOString()}`;
}

export function usageIdempotencyKey(runKey: string, metric: string): string {
  return `${runKey}:usage:${metric}`;
}

async function recordUsage(
  database: WorkerDatabase,
  runKey: string,
  connectorId: string,
  monitorId: string,
  metric: string,
  quantity: number,
  estimatedCostUsd: number,
): Promise<void> {
  await database.insert(usageLedger).values({
    idempotencyKey: usageIdempotencyKey(runKey, metric),
    connectorId,
    monitorId,
    metric,
    quantity,
    estimatedCost: String(estimatedCostUsd),
  }).onConflictDoNothing({ target: usageLedger.idempotencyKey });
}

function budgetReservationForMonitor(
  monitor: MonitorRow,
  runKey: string,
  attemptToken: string,
): UsageBudgetReservation | null {
  if (monitor.platform === "x" && monitor.config.provider === "x_grok") {
    const limit = Number(process.env.XAI_X_SEARCH_DAILY_BUDGET);
    if (!Number.isFinite(limit) || limit <= 0) return null;
    const metric = "x_grok_searches";
    return {
      idempotencyKey: usageIdempotencyKey(runKey, metric),
      reservationToken: attemptToken,
      scopeKey: `daily:${metric}`,
      connectorId: monitor.connectorId,
      monitorId: monitor.id,
      metric,
      quantity: 1,
      estimatedCostUsd: 0,
      kind: "daily_quantity",
      limit,
      exhaustedError: "XAI_X_SEARCH_DAILY_BUDGET_EXHAUSTED",
    };
  }

  if (!BUDGET_ENABLED) return null;
  if (monitor.platform === "x") {
    const estimatedCostUsd = (X_OFFICIAL_MAX_BILLABLE_UNITS / 1000) * X_COST_PER_1K_UNITS;
    if (estimatedCostUsd <= 0) return null;
    const metric = "x_billable_units";
    return {
      idempotencyKey: usageIdempotencyKey(runKey, metric),
      reservationToken: attemptToken,
      scopeKey: "monthly-cost:x-brave",
      connectorId: monitor.connectorId,
      monitorId: monitor.id,
      metric,
      scopeMetrics: ["x_billable_units", "brave_queries"],
      quantity: X_OFFICIAL_MAX_BILLABLE_UNITS,
      estimatedCostUsd,
      kind: "monthly_cost",
      limit: MONTHLY_BUDGET_USD,
      exhaustedError: "BUDGET_EXHAUSTED",
    };
  }
  if (monitor.platform === "web_search") {
    const provider = ((monitor.config as WebSearchMonitorConfig).provider ?? "brave");
    const estimatedCostUsd = provider === "brave" ? BRAVE_COST_PER_1K / 1000 : 0;
    if (estimatedCostUsd <= 0) return null;
    const metric = `${provider}_queries`;
    return {
      idempotencyKey: usageIdempotencyKey(runKey, metric),
      reservationToken: attemptToken,
      scopeKey: "monthly-cost:x-brave",
      connectorId: monitor.connectorId,
      monitorId: monitor.id,
      metric,
      scopeMetrics: ["x_billable_units", "brave_queries"],
      quantity: 1,
      estimatedCostUsd,
      kind: "monthly_cost",
      limit: MONTHLY_BUDGET_USD,
      exhaustedError: "BUDGET_EXHAUSTED",
    };
  }
  return null;
}

function usefulWechatName(name: unknown): string | undefined {
  const trimmed = typeof name === "string" ? name.trim() : "";
  return trimmed && trimmed !== "未知公众号" ? trimmed : undefined;
}

function isAutoWechatName(name: string): boolean {
  return name === "微信公众号" || name === "微信公众号识别中" || name === "mp.weixin.qq.com";
}

function isAutoXName(name: string, config: Record<string, unknown>): boolean {
  const username = typeof config.username === "string" ? config.username.replace(/^@/, "") : "";
  return Boolean(username) && (name === `@${username}` || name === username || name === "X / Twitter");
}

function monitorMatchedQuery(monitor: MonitorRow): string | undefined {
  if (monitor.platform === "x") {
    const username = typeof monitor.config.username === "string" ? monitor.config.username.replace(/^@/, "").trim() : "";
    return username ? `@${username}` : undefined;
  }
  if (monitor.platform === "web_search") {
    return typeof monitor.config.query === "string" ? monitor.config.query.trim() || undefined : undefined;
  }
  if (monitor.platform === "wechat") {
    if (isWechatKeywordRuleConfig(monitor.config)) return monitor.config.query;
    const name = typeof monitor.config.mpName === "string" ? monitor.config.mpName.trim() : "";
    return name || monitor.name;
  }
  return monitor.name;
}

function resolvedWechatConfigPatch(cursor: Record<string, unknown>): Record<string, unknown> | null {
  const mpId = typeof cursor.mpId === "string" && cursor.mpId.trim() ? cursor.mpId.trim() : "";
  if (!mpId) return null;
  return {
    mpId,
    ...(typeof cursor.mpName === "string" && cursor.mpName.trim() ? { mpName: cursor.mpName.trim() } : {}),
    ...(typeof cursor.mpBiz === "string" && cursor.mpBiz.trim() ? { mpBiz: cursor.mpBiz.trim() } : {}),
    ...(typeof cursor.mpCover === "string" && cursor.mpCover.trim() ? { mpCover: cursor.mpCover.trim() } : {}),
    ...(typeof cursor.mpIntro === "string" && cursor.mpIntro.trim() ? { mpIntro: cursor.mpIntro.trim() } : {}),
  };
}

export async function startCollectionRun(monitor: Pick<ClaimedMonitor, "id" | "nextRunAt" | "leaseEpoch">): Promise<{
  runId: string;
  runKey: string;
  attemptToken: string;
  alreadySucceeded: boolean;
}> {
  const scheduledFor = monitor.nextRunAt;
  const mid = monitor.id;
  const runKey = collectionRunIdempotencyKey(mid, scheduledFor);
  const attemptToken = `${monitor.leaseEpoch}:${randomUUID()}`;

  return db.transaction(async (tx) => {
    // Lock and re-assert the monitor lease before creating or taking over a
    // run. This closes the window where an expired worker could replace the
    // current attempt token before its first fenced business transaction.
    const [owned] = await tx
      .update(monitors)
      .set({ leaseUntil: new Date(Date.now() + getMonitorLeaseMs()) })
      .where(and(
        eq(monitors.id, mid),
        eq(monitors.leaseOwner, getLeaseWorkerId()),
        eq(monitors.leaseEpoch, monitor.leaseEpoch),
      ))
      .returning({ id: monitors.id });
    if (!owned) throw new Error("LEASE_LOST: Cannot start collection run");

    const [created] = await tx
      .insert(collectionRuns)
      .values({
        monitorId: mid,
        scheduledFor,
        idempotencyKey: runKey,
        attemptToken,
        status: "running",
      })
      .onConflictDoNothing({ target: collectionRuns.idempotencyKey })
      .returning({ id: collectionRuns.id });
    if (created) return { runId: created.id, runKey, attemptToken, alreadySucceeded: false };

    const [existing] = await tx
      .select({
        id: collectionRuns.id,
        status: collectionRuns.status,
        attemptToken: collectionRuns.attemptToken,
      })
      .from(collectionRuns)
      .where(eq(collectionRuns.idempotencyKey, runKey))
      .limit(1);
    if (!existing) throw new Error("COLLECTION_RUN_IDEMPOTENCY_CONFLICT");
    if (existing.status === "success") {
      return { runId: existing.id, runKey, attemptToken: existing.attemptToken, alreadySucceeded: true };
    }

    const existingEpoch = Number(existing.attemptToken.split(":", 1)[0]);
    if (existing.status === "running" && existingEpoch === monitor.leaseEpoch) {
      throw new Error("COLLECTION_RUN_ALREADY_CLAIMED");
    }

    // CAS: only a newer monitor lease may take over an unfinished attempt.
    const [updated] = await tx
      .update(collectionRuns)
      .set({
        status: "running",
        startedAt: new Date(),
        finishedAt: null,
        errorCode: null,
        errorMessage: null,
        attemptToken,
        attempt: sql`${collectionRuns.attempt} + 1`,
      })
      .where(and(
        eq(collectionRuns.id, existing.id),
        eq(collectionRuns.status, existing.status),
        eq(collectionRuns.attemptToken, existing.attemptToken),
      ))
      .returning({ id: collectionRuns.id });
    if (!updated) throw new Error("COLLECTION_RUN_ALREADY_CLAIMED");
    return { runId: existing.id, runKey, attemptToken, alreadySucceeded: false };
  });
}

function isLeaseLossAbort(signal?: AbortSignal): boolean {
  const reason = signal?.reason;
  const message = reason instanceof Error ? reason.message : String(reason ?? "");
  return /LEASE_(?:LOST|RENEWAL_UNCONFIRMED)/i.test(message);
}

export type CollectionResult = "committed" | "empty" | "failure" | "skipped";

export async function runMonitor(
  claimed: ClaimedMonitor,
  claimedEpoch: number,
  taskSignal?: AbortSignal,
  globalShutdownSignal?: AbortSignal,
): Promise<CollectionResult> {
  const startedAt = Date.now();
  const { runId, runKey, attemptToken, alreadySucceeded } = await startCollectionRun(claimed);
  const runLog = workerLog.child({
    runId,
    runKey,
    attemptToken,
    monitorId: claimed.monitorId,
    connectorId: claimed.connectorId,
    platform: claimed.platform,
    provider: typeof claimed.config.provider === "string" ? claimed.config.provider : undefined,
  });
  const staggerKey = monitorStaggerKey({
    id: claimed.monitorId,
    platform: claimed.platform,
    name: claimed.name,
    config: claimed.config,
  });
  let nextRunAt = nextStaggeredRunAt({
    intervalMinutes: claimed.pollIntervalMinutes,
    staggerKey,
  });

  if (alreadySucceeded) {
    await markRunProgress(runId, attemptToken, "skipped");
    await db.update(monitors).set({
      nextRunAt,
      leaseOwner: null,
      leaseUntil: null,
    }).where(and(eq(monitors.id, claimed.id), eq(monitors.leaseOwner, getLeaseWorkerId()), eq(monitors.leaseEpoch, claimedEpoch)));
    runLog.info("collection.skipped", {
      reason: "already_succeeded",
      durationMs: Date.now() - startedAt,
      nextRunAt,
    });
    return "skipped";
  }

  let budgetReservationKey: string | undefined;
  try {
    runLog.info("collection.started", {
      scheduledFor: claimed.nextRunAt,
      pollIntervalMinutes: claimed.pollIntervalMinutes,
    });
    // Reserve provider budget before the external call. The database lock in
    // reserveUsageBudget makes concurrent workers participate in one budget.
    const budgetReservation = budgetReservationForMonitor(claimed, runKey, attemptToken);
    if (budgetReservation) {
      budgetReservationKey = budgetReservation.idempotencyKey;
      const reservationStatus = await reserveUsageBudget(budgetReservation);
      if (reservationStatus === "settled") {
        throw new Error("USAGE_RESERVATION_ALREADY_SETTLED");
      }
    }

    // 微信在「包含全文摘要」模式下会逐篇抓正文（by_article 约 15–30s/篇），
    // 用更宽松的超时预算，避免被通用 60s 一刀切中断。
    const gatherTimeout = claimed.platform === "wechat"
      ? WECHAT_GATHER_TIMEOUT_MS
      : claimed.platform === "x" && claimed.config.provider === "x_grok"
        ? X_GATHER_TIMEOUT_MS
        : GATHER_TIMEOUT_MS;
    await markRunProgress(runId, attemptToken, "gathering");
    const { items, cursor, billableUnits } = await withTimeout(
      (signal) => gather({
        platform: claimed.platform,
        config: claimed.config,
        cursor: claimed.cursor,
      }, { signal, runId, deadline: new Date(Date.now() + gatherTimeout) }),
      gatherTimeout,
      claimed.platform,
      taskSignal,
    );
    // Commit source input first; model processing resumes from durable pending rows.
    const prepared = await prepareIngest(createDrizzleIngestRepository(), {
      items,
      monitorId: claimed.monitorId,
      deferAnalysis: true,
      matchedQuery: monitorMatchedQuery(claimed),
      runId,
      monitorRules: extractMonitorRulesFromConfig(claimed.config as Record<string, unknown>),
      signal: taskSignal,
    });
    // Normalization complete, ready to commit.
    await markRunProgress(runId, attemptToken, "ingesting");

    const monitorUpdate: Partial<typeof monitors.$inferInsert> = {
      lastSuccessAt: new Date(),
      nextRunAt,
      failureCount: 0,
      lastError: null,
      cursor,
      leaseOwner: null,
      leaseUntil: null,
    };
    if (claimed.platform === "wechat" && !isWechatKeywordRuleConfig(claimed.config)) {
      const patch = resolvedWechatConfigPatch(cursor);
      const mpName = usefulWechatName(patch?.mpName);
      if (patch) {
        monitorUpdate.config = {
          ...(claimed.config ?? {}),
          ...patch,
        };
      }
      if (mpName && isAutoWechatName(claimed.name)) {
        monitorUpdate.name = mpName;
      }
    }
    if (claimed.platform === "x") {
      const profileName = typeof cursor.profileName === "string" ? cursor.profileName.trim() : "";
      if (profileName && isAutoXName(claimed.name, claimed.config)) monitorUpdate.name = profileName;
    }

    const result = await db.transaction(async (tx) => {
      // Fenced assertion: verify we still hold the lease before any writes.
      // If another worker took over (epoch changed), this returns 0 rows and
      // the thrown error rolls back the entire transaction.
      const [asserted] = await tx
        .update(monitors)
        .set({ leaseUntil: new Date(Date.now() + getMonitorLeaseMs()) })
        .where(and(
          eq(monitors.id, claimed.id),
          eq(monitors.leaseOwner, getLeaseWorkerId()),
          eq(monitors.leaseEpoch, claimedEpoch),
        ))
        .returning({ id: monitors.id });
      if (!asserted) {
        throw new Error("LEASE_LOST: Monitor lease was taken by another worker");
      }

      const committed = await commitPreparedIngest(createDrizzleIngestRepository(tx), prepared);
      await markRunProgress(runId, attemptToken, "committing", tx);

      // Usage rows share the run's idempotency key. A retried commit can never
      // count the same provider metric twice. Model usage is recorded by analysis.
      if (claimed.platform === "x") {
        const units = billableUnits ?? 1;
        const grokSubscription = claimed.config.provider === "x_grok";
        await recordUsage(
          tx,
          runKey,
          claimed.connectorId,
          claimed.monitorId,
          grokSubscription ? "x_grok_searches" : "x_billable_units",
          units,
          grokSubscription ? 0 : (units / 1000) * X_COST_PER_1K_UNITS,
        );
        await settleUsageReservation(tx, budgetReservationKey, attemptToken);
      } else if (claimed.platform === "web_search") {
        const provider = ((claimed.config as WebSearchMonitorConfig).provider ?? "brave");
        await recordUsage(
          tx,
          runKey,
          claimed.connectorId,
          claimed.monitorId,
          `${provider}_queries`,
          billableUnits ?? 1,
          provider === "brave" ? BRAVE_COST_PER_1K / 1000 : 0,
        );
        await settleUsageReservation(tx, budgetReservationKey, attemptToken);
      }
      const [monitorUpdated] = await tx
        .update(monitors)
        .set(monitorUpdate)
        .where(and(eq(monitors.id, claimed.id), eq(monitors.leaseOwner, getLeaseWorkerId()), eq(monitors.leaseEpoch, claimedEpoch)))
        .returning({ id: monitors.id });
      if (!monitorUpdated) {
        throw new Error("LEASE_LOST: Monitor update affected 0 rows — lease expired mid-commit");
      }

      const [runUpdated] = await tx
        .update(collectionRuns)
        .set({
          status: "success",
          finishedAt: new Date(),
          fetchedCount: items.length,
          insertedCount: committed.itemsUpserted,
          matchedCount: committed.matchesInserted,
          summaryStatus: committed.summary.status,
          summaryAttemptedCount: committed.summary.attempted,
          summarySucceededCount: committed.summary.succeeded,
          summaryFailedCount: committed.summary.failed,
          summaryErrorCode: committed.summary.errorCode ?? null,
          summaryErrorMessage: committed.summary.errorMessage ?? null,
          providerCost: "0",
        })
        .where(and(eq(collectionRuns.id, runId), eq(collectionRuns.attemptToken, attemptToken)))
        .returning({ id: collectionRuns.id });
      if (!runUpdated) {
        throw new Error("ATTEMPT_TOKEN_MISMATCH: Collection run update affected 0 rows");
      }
      return committed;
    });

    runLog.info("collection.succeeded", {
      durationMs: Date.now() - startedAt,
      fetchedCount: items.length,
      itemsUpserted: result.itemsUpserted,
      matchesInserted: result.matchesInserted,
      billableUnits: billableUnits ?? null,
      summaryStatus: result.summary.status,
      summaryAttempted: result.summary.attempted,
      summarySucceeded: result.summary.succeeded,
      summaryFailed: result.summary.failed,
      nextRunAt,
    });
    // The caller receives this outcome only after the fenced transaction commits.
    return items.length ? "committed" : "empty";
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (globalShutdownSignal?.aborted && !isLeaseLossAbort(taskSignal)) {
      await db.transaction(async (tx) => {
        await releaseUsageReservation(tx, budgetReservationKey, attemptToken);
        await tx.update(monitors).set({ leaseOwner: null, leaseUntil: null }).where(and(
          eq(monitors.id, claimed.id),
          eq(monitors.leaseOwner, getLeaseWorkerId()),
          eq(monitors.leaseEpoch, claimedEpoch),
        ));
        await tx.update(collectionRuns).set({
          status: "failed",
          finishedAt: new Date(),
          errorCode: "RUN_INTERRUPTED",
          errorMessage: "Worker stopped before this run finished.",
        }).where(and(eq(collectionRuns.id, runId), eq(collectionRuns.attemptToken, attemptToken)));
      });
      throw globalShutdownSignal.reason instanceof Error
        ? globalShutdownSignal.reason
        : new Error("WORKER_SHUTDOWN");
    }
    const budgetRetryAt = nextBudgetRetryAt(message);
    const failure = classifyMonitorFailure(message);
    const accounting = monitorFailureAccounting({
      currentFailureCount: claimed.failureCount,
      failure,
      plannedPause: Boolean(budgetRetryAt),
    });
    const failureCount = accounting.failureCount;
    if (budgetRetryAt) {
      nextRunAt = budgetRetryAt;
    } else if (failure.retryAfterMinutes) {
      nextRunAt = nextStaggeredRunAt({ intervalMinutes: failure.retryAfterMinutes, staggerKey });
    }
    const suspensionMinutes = shouldSuspendMonitor(failureCount, MONITOR_DISABLE_AFTER_FAILURES, message);
    // Circuit-break: if the failure threshold is reached, push nextRunAt far
    // enough into the future that the monitor naturally pauses, but don't
    // permanently disable it. Transient upstream issues will self-heal.
    const suspendedNextRunAt = suspensionMinutes > 0
      ? new Date(Date.now() + suspensionMinutes * 60_000)
      : nextRunAt;
    const errorCode = failure.code;
    await db.transaction(async (tx) => {
      await releaseUsageReservation(tx, budgetReservationKey, attemptToken);
      await tx
        .update(monitors)
        .set({
          failureCount,
          lastError: message,
          nextRunAt: suspendedNextRunAt,
          leaseOwner: null,
          leaseUntil: null,
        })
        .where(and(eq(monitors.id, claimed.id), eq(monitors.leaseOwner, getLeaseWorkerId()), eq(monitors.leaseEpoch, claimedEpoch)));

      await tx
        .update(collectionRuns)
        .set({
          status: "failed",
          finishedAt: new Date(),
          errorCode,
          errorMessage: message,
        })
        .where(and(eq(collectionRuns.id, runId), eq(collectionRuns.attemptToken, attemptToken)));
    });

    runLog.warn("collection.failed", {
      durationMs: Date.now() - startedAt,
      errorCode,
      errorMessage: message,
      failureCount,
      suspensionMinutes: suspensionMinutes || null,
      suspendThreshold: MONITOR_DISABLE_AFTER_FAILURES || null,
      monitorSuspended: suspensionMinutes > 0,
      transient: isTransientMonitorFailure(message),
      budgetExhausted: isBudgetExhaustion(message),
      nextRunAt,
    });
    return accounting.countForWorkerHealth ? "failure" : "skipped";
  }
}

/**
 * Returns minutes to suspend the monitor after repeated failures.
 * At threshold, suspend for 6 hours; each additional failure doubles the
 * suspension up to 24 hours. Returns 0 if the failure doesn't qualify.
 */
export function shouldSuspendMonitor(
  failureCount: number,
  threshold = MONITOR_DISABLE_AFTER_FAILURES,
  message = "",
): number {
  if (threshold <= 0 || failureCount < threshold) return 0;
  if (!classifyMonitorFailure(message).disableEligible) return 0;
  const excessFailures = failureCount - threshold;
  return Math.min(24 * 60, 6 * 60 * Math.pow(2, excessFailures));
}

export function isTransientMonitorFailure(message: string): boolean {
  return Boolean(classifyMonitorFailure(message).retryAfterMinutes);
}

export function isBudgetExhaustion(message: string): boolean {
  return message === "BUDGET_EXHAUSTED"
    || message === "XAI_X_SEARCH_DAILY_BUDGET_EXHAUSTED";
}

/**
 * Budget exhaustion is a planned pause, not a connector failure. Resume shortly
 * after the next local billing window starts instead of retrying every 10 minutes.
 */
export function nextBudgetRetryAt(message: string, now = new Date()): Date | null {
  if (!isBudgetExhaustion(message)) return null;
  const retryAt = new Date(now);
  retryAt.setHours(0, 15, 0, 0);
  if (message === "XAI_X_SEARCH_DAILY_BUDGET_EXHAUSTED") {
    retryAt.setDate(retryAt.getDate() + 1);
  } else {
    retryAt.setMonth(retryAt.getMonth() + 1, 1);
  }
  return retryAt;
}

type DbExecutor = Pick<typeof db, "update">;

async function markRunProgress(
  runId: string,
  attemptToken: string,
  stage: string,
  executor: DbExecutor = db,
): Promise<void> {
  await executor
    .update(collectionRuns)
    .set({ currentStage: stage, lastProgressAt: new Date() })
    .where(and(
      eq(collectionRuns.id, runId),
      eq(collectionRuns.attemptToken, attemptToken),
      eq(collectionRuns.status, "running"),
    ))
    .catch((error) => workerLog.warn("run.progress.update_failed", { runId, attemptToken, stage, error }));
}

async function withTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  ms: number,
  label: string,
  parentSignal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const timeoutError = new Error(`GATHER_TIMEOUT:${label}`);
  const timer = setTimeout(() => controller.abort(timeoutError), ms);
  timer.unref();
  const signal = parentSignal
    ? AbortSignal.any([controller.signal, parentSignal])
    : controller.signal;
  try {
    return await operation(signal);
  } catch (error) {
    if (controller.signal.aborted) throw timeoutError;
    if (parentSignal?.aborted) throw parentSignal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
