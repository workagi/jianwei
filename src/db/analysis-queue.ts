import { and, eq, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { MODEL_DAILY_BUDGET_EXHAUSTED, modelAttemptsToday, modelDailyRequestLimit } from "@/lib/model-receipts";
import { eventItems, items, modelAttempts } from "./schema";

export const keptDocument = sql`exists (select 1 from item_matches im where im.item_id = ${items.id} and im.retention_status = 'kept')`;

/** Backlog counts exclude retries, but include queued first versions and revisions. */
export function pendingAnalysisCondition(maxAttempts: number) {
  return and(eq(items.analysisStatus, "pending"),
    or(sql`${items.contentRevision} > 1`, isNotNull(items.analysisVersion)),
    lt(items.analysisAttempts, maxAttempts), keptDocument)!;
}

/** Deferred rows remain in the backlog. Retry when the Shanghai day rolls over
 * or the operator raises the limit. Untried rows might still have paid receipts.
 * Only the locked receipt transaction can reserve quota. */
export function automaticAnalysisReadyCondition(maxAttempts: number, retryCutoff: Date) {
  return and(
    or(pendingAnalysisCondition(maxAttempts),
      and(eq(items.analysisStatus, "failed"), lt(items.analysisAttempts, maxAttempts), keptDocument,
        or(isNull(items.analyzedAt), lt(items.analyzedAt, retryCutoff)))),
    sql`(${items.analysisErrorCode} is distinct from ${MODEL_DAILY_BUDGET_EXHAUSTED}
      or (select count(*) from ${modelAttempts} where ${modelAttemptsToday}) < ${modelDailyRequestLimit()})`,
  )!;
}

// A processing checkpoint, not an integrity guarantee.
export const eventFingerprint = sql<string | null>`case when ${items.eventSignal} is not null then md5(${items.eventSignal}::text) end`;

/** A budget pause should not hide an original from the changes feed. */
export function projectionPendingCondition(waitForAnalysis = true) {
  return and(keptDocument,
    waitForAnalysis ? sql`(${items.analysisStatus} <> 'pending' or ${items.analysisVersion} is null
      or ${items.analysisErrorCode} = ${MODEL_DAILY_BUDGET_EXHAUSTED}
      or ${items.contentRevision} > 1 or ${eventItems.itemId} is not null)` : undefined,
    sql`(${eventItems.itemId} is null or ${eventItems.sourceRevision} <> ${items.contentRevision}
      or ${eventItems.signalFingerprint} is distinct from ${eventFingerprint})`)!;
}
