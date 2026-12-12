import { and, desc, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { automaticAnalysisReadyCondition } from "@/db/analysis-queue";
import { itemMatches, items, monitors } from "@/db/schema";
import { refreshSummaryCredentials } from "./summary-credentials";
import type { NormalizedItem } from "@/connectors/types";
import { createRuntimeWeRssConnector } from "@/connectors/factory";
import { isWithinFullTextCooldown } from "@/connectors/wechat/full-text-resolver";
import { generateTitleTranslations, isSummaryActiveFor, isSummaryEnabled, type SummaryRunStats } from "@/lib/summarizer";
import { CONTENT_ANALYSIS_VERSION, routeContentItems } from "@/lib/content-router";
import { passesTrendRadarReaderGate } from "@/lib/trendradar-interest-filter";
import { deriveMonitorRetention } from "@/lib/content-retention";
import { extractMonitorRulesFromConfig } from "@/lib/monitor-rules";
import { writeFetchedWechatContent } from "./wechat-content-write";
import {
  canonicalUrlHash,
  createDrizzleIngestRepository,
  WORKER_ID_FOR_CLAIM,
  type DocumentAnalysisClaim,
} from "@/ingestion/repositories";

export interface SummaryBackfillResult {
  candidates: number;
  processed: number;
  updated: number;
  fullTextFetched?: number;
  stats: SummaryRunStats;
}

/**
 * automatic: newly deferred collection, source revisions and retryable failures on kept content
 * failures: only analysis_status=failed
 * missing_summary: only rows with empty ai_summary (manual)
 * incomplete: manual admin backfill — missing summary / type / tags / title translation
 *
 * Never re-runs solely because retention_source is rules or analysis_version is old.
 */
export type SummaryBackfillScope = "automatic" | "failures" | "missing_summary" | "incomplete";

export interface SummaryBackfillOptions {
  /** @deprecated prefer scope: "failures" */
  failuresOnly?: boolean;
  scope?: SummaryBackfillScope;
  retryAfterMinutes?: number;
  maxAttempts?: number;
  signal?: AbortSignal;
}

export function resolveBackfillScope(options: SummaryBackfillOptions = {}): SummaryBackfillScope {
  if (options.scope) return options.scope;
  if (options.failuresOnly) return "failures";
  // Manual API / button default: fill true field gaps only, not "quality" re-runs.
  return "incomplete";
}

export interface TitleBackfillResult {
  candidates: number;
  updated: number;
}

function clampLimit(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return 10;
  return Math.min(Math.floor(parsed), 50);
}

function backfillScanLimit(limit: number): number {
  // Interest rules are editable regular expressions and therefore applied in
  // process rather than duplicated as an unsafe SQL approximation. Scan a
  // wider bounded window so excluded hotlist rows cannot occupy the requested
  // batch and starve eligible content behind them.
  return Math.min(5_000, Math.max(500, limit * 100));
}

/**
 * Model spend only for rows the reader would show.
 * TrendRadar uses the same gate as ingest + homepage; other platforms always pass.
 */
export function shouldProcessModelBackfill(
  row: Pick<BackfillRow, "platform" | "title" | "bodyText" | "authorName">,
  trendRadarGate: typeof passesTrendRadarReaderGate = passesTrendRadarReaderGate,
): boolean {
  if (row.platform !== "trendradar") return true;
  return trendRadarGate({
    title: row.title,
    text: row.bodyText,
    authorName: row.authorName,
  });
}

// Only the editable TrendRadar gate needs body text before selecting a batch.
const gateBody = sql<string>`case when ${items.platform} = 'trendradar' then ${items.bodyText} else '' end`;

export async function backfillMissingTranslatedTitles(rawLimit: unknown): Promise<TitleBackfillResult> {
  await refreshSummaryCredentials();
  if (!isSummaryEnabled()) return { candidates: 0, updated: 0 };
  const limit = Math.min(Math.max(Number(rawLimit) || 50, 1), 200);
  const candidateRows = await db
    .select({
      id: items.id,
      platform: items.platform,
      title: items.title,
      bodyText: gateBody,
      authorName: items.authorName,
      contentHash: items.contentHash,
      contentRevision: items.contentRevision,
    })
    .from(items)
    .where(sql`
      (${items.translatedTitle} is null or btrim(${items.translatedTitle}) = '')
      and ${items.title} ~ '[A-Za-z]'
      and ${items.title} !~ '[一-龥]'
      and exists (select 1 from item_matches where item_matches.item_id = ${items.id})
    `)
    .orderBy(desc(items.publishedAt))
    .limit(backfillScanLimit(limit));
  const rows = candidateRows.filter((row) => shouldProcessModelBackfill(row)).slice(0, limit);

  let updated = 0;
  for (let index = 0; index < rows.length; index += 10) {
    const batch = rows.slice(index, index + 10).flatMap((row) => row.title ? [{ id: row.id, title: row.title }] : []);
    const translated = await generateTitleTranslations(batch);
    for (const [id, translatedTitle] of translated) {
      const input = rows.find(row => row.id === id);
      if (!input) continue;
      const saved = await db.update(items).set({ translatedTitle, updatedAt: new Date() })
        .where(and(eq(items.id, id), eq(items.contentHash, input.contentHash), eq(items.contentRevision, input.contentRevision))).returning({ id: items.id });
      updated += saved.length;
    }
  }
  return { candidates: rows.length, updated };
}

function defaultStats(status: SummaryRunStats["status"]): SummaryRunStats {
  return {
    status,
    attempted: 0,
    succeeded: 0,
    failed: 0,
  };
}

const claimFields = {
  id: items.id,
  platform: items.platform,
  canonicalUrl: items.canonicalUrl,
  contentHash: items.contentHash,
  contentRevision: items.contentRevision,
};

const backfillFields = {
  ...claimFields,
  upstreamId: items.upstreamId,
  authorId: items.authorId,
  authorName: items.authorName,
  authorHandle: items.authorHandle,
  title: items.title,
  bodyText: items.bodyText,
  contentHtml: items.contentHtml,
  contentFetchStatus: items.contentFetchStatus,
  contentFetchedAt: items.contentFetchedAt,
  imageUrls: items.imageUrls,
  publishedAt: items.publishedAt,
  analysisAttempts: items.analysisAttempts,
};

type BackfillRow = Pick<typeof items.$inferSelect, keyof typeof backfillFields>;
type ClaimInput = Pick<BackfillRow, keyof typeof claimFields>;

function sameClaimInput(a: ClaimInput, b: ClaimInput): boolean {
  return a.contentRevision === b.contentRevision && a.contentHash === b.contentHash
    && a.canonicalUrl === b.canonicalUrl && a.platform === b.platform;
}

async function hydrateWechatFullText(
  rows: BackfillRow[],
  claimRevision: (row: ClaimInput) => Promise<boolean>,
  signal?: AbortSignal,
) {
  // Skipped platforms still need rule classification and a terminal status.
  if (!isSummaryActiveFor("wechat")) return { rows, fetched: 0 };
  // Only articles that truly lack body HTML, not already-failed inside cooldown.
  // Serial (concurrency 1): WeRSS browser path is process-locked; parallel workers
  // only queue and still risk overlapping work across backfill entry points.
  const maxPerCycle = Math.max(1, Math.min(Number(process.env.WECHAT_FULLTEXT_BACKFILL_BATCH) || 3, 8));
  const eligible = rows
    .filter(
      (row) =>
        row.platform === "wechat" &&
        !row.contentHtml?.trim() &&
        row.canonicalUrl &&
        !isWithinFullTextCooldown(row.contentFetchStatus, row.contentFetchedAt),
    );
  if (!eligible.length) return { rows, fetched: 0 };

  const connector = await createRuntimeWeRssConnector();
  const ready = new Map(rows.map(row => [row.id, row]));
  // A per-cycle cap is not a failed fetch. Release overflow for the next
  // poll instead of letting the missing HTML turn into a terminal "skipped".
  for (const row of eligible.slice(maxPerCycle)) ready.delete(row.id);
  let fetched = 0;
  for (const row of eligible.slice(0, maxPerCycle)) {
    signal?.throwIfAborted();
    const result = await connector.fetchFullTextResult(row.canonicalUrl);
    const saved = await writeFetchedWechatContent(row.id, row, result);
    if (saved && result.html) fetched++;
    // A concurrent edit invalidates the fetch. A successful enrichment can
    // create a new revision, which needs its own claim before model routing.
    if (saved && (sameClaimInput(saved, row) || await claimRevision(saved))) {
      ready.set(row.id, saved);
    } else {
      ready.delete(row.id);
    }
  }
  return { rows: [...ready.values()], fetched };
}

export async function backfillMissingSummaries(
  rawLimit: unknown,
  options: SummaryBackfillOptions = {},
): Promise<SummaryBackfillResult> {
  await refreshSummaryCredentials();
  const limit = clampLimit(rawLimit);
  options.signal?.throwIfAborted();

  if (!isSummaryEnabled()) {
    return {
      candidates: 0,
      processed: 0,
      updated: 0,
      stats: defaultStats("disabled"),
    };
  }

  const scope = resolveBackfillScope(options);
  // Manual incomplete may re-try stubborn rows; auto scopes stay strict.
  const maxAttempts = Math.max(
    1,
    options.maxAttempts ?? (scope === "incomplete" ? 20 : 5),
  );
  const retryCutoff = new Date(Date.now() - Math.max(1, options.retryAfterMinutes ?? 15) * 60_000);

  // Cost guardrails:
  // - never re-call the model just because keep_reason fell back to rules
  // - never re-call just because analysis_version changed
  // - auto worker only touches queued first versions, revisions or retryable failures
  const missingSummarySql = sql`(${items.aiSummary} is null or btrim(${items.aiSummary}) = '')`;
  const missingClassificationSql = sql`(
    ${items.contentType} is null
    or jsonb_array_length(${items.topicTags}) = 0
  )`;
  const missingTitleTranslationSql = sql`(
    (
      (${items.translatedTitle} is null or btrim(${items.translatedTitle}) = '')
      and ${items.title} ~ '[A-Za-z]'
      and ${items.title} !~ '[一-龥]'
    )
    or (
      ${items.platform} = 'x'
      and (${items.translatedTitle} is null or btrim(${items.translatedTitle}) = '')
      and ${items.bodyText} ~ '[A-Za-z]'
      and ${items.bodyText} !~ '[一-龥]'
    )
  )`;

  const candidateFilter =
    scope === "automatic"
      ? automaticAnalysisReadyCondition(maxAttempts, retryCutoff)
      : scope === "failures"
      ? and(
          eq(items.analysisStatus, "failed"),
          lt(items.analysisAttempts, maxAttempts),
          or(isNull(items.analyzedAt), lt(items.analyzedAt, retryCutoff)),
        )
      : scope === "missing_summary"
        ? and(
            missingSummarySql,
            // Leave hard failures to the failures scope (cooldown + attempt budget).
            sql`${items.analysisStatus} is distinct from 'failed'`,
            lt(items.analysisAttempts, maxAttempts),
          )
        : // incomplete (manual): true field gaps only
          and(
            sql`(
              ${missingSummarySql}
              or ${missingClassificationSql}
              or ${missingTitleTranslationSql}
              or ${items.analysisStatus} = 'pending'
            )`,
            // Do not burn tokens re-polishing successful rows that already have a summary.
            sql`not (
              ${items.analysisStatus} in ('success', 'partial')
              and ${items.aiSummary} is not null
              and btrim(${items.aiSummary}) <> ''
              and ${items.contentType} is not null
              and jsonb_array_length(${items.topicTags}) > 0
              and not (${missingTitleTranslationSql})
            )`,
            lt(items.analysisAttempts, maxAttempts),
          );

  const loadCandidates = (count: number, excludeTrendRadar = false) => db
    .select({
      ...claimFields,
      title: sql<string | null>`case when ${items.platform} = 'trendradar' then ${items.title} end`,
      authorName: sql<string | null>`case when ${items.platform} = 'trendradar' then ${items.authorName} end`,
      bodyText: gateBody,
    })
    .from(items)
    .where(and(candidateFilter, excludeTrendRadar ? ne(items.platform, "trendradar") : undefined))
    .orderBy(
      ...(scope === "automatic" ? [sql`case when ${items.analysisStatus} = 'pending' then 0 else 1 end`, items.contentObservedAt] : []),
      sql`case
        when ${items.platform} = 'wechat' and ${items.aiSummary} is null and ${items.contentHtml} is not null then 0
        when ${items.aiSummary} is null or btrim(${items.aiSummary}) = '' then 1
        when ${items.platform} = 'wechat' and ${items.aiSummary} is null then 2
        else 3
      end`,
      desc(items.publishedAt), items.id,
    )
    .limit(count);
  const scanLimit = backfillScanLimit(limit);
  const candidateRows = await loadCandidates(scanLimit);
  const rows = candidateRows.filter((row) => shouldProcessModelBackfill(row));
  // A full window of locally rejected hotlist entries must not permanently
  // block unrelated sources. Reserve at most one additional batch for them.
  if (candidateRows.length === scanLimit && rows.length < limit) {
    options.signal?.throwIfAborted();
    const seen = new Set(rows.map(row => row.id));
    const otherSources = await loadCandidates(limit, true);
    rows.push(...otherSources.filter(row => !seen.has(row.id)));
  }

  // Claim each document before fetching full text or calling the model. The
  // claim is stored in PostgreSQL, so independent worker processes and the
  // manual admin endpoint cannot analyze the same row concurrently.
  const claimRepo = createDrizzleIngestRepository();
  const claimsByItemId = new Map<string, DocumentAnalysisClaim>();
  const claimRevision = async (row: ClaimInput) => {
    options.signal?.throwIfAborted();
    const previous = claimsByItemId.get(row.id);
    if (previous) {
      await claimRepo.releaseDocumentAnalyses?.([previous]);
      claimsByItemId.delete(row.id);
    }
    const claim = await claimRepo.claimDocumentAnalysis?.({
      canonicalUrlHash: canonicalUrlHash(row.canonicalUrl),
      analysisVersion: `${CONTENT_ANALYSIS_VERSION}:backfill:${row.contentRevision}:${row.contentHash}`,
      ownerWorkerId: WORKER_ID_FOR_CLAIM,
      leaseMinutes: 30,
    });
    if (claim) claimsByItemId.set(row.id, claim);
    return Boolean(claim);
  };
  let fullTextFetched = 0;
  let updated = 0;
  let processed = 0;
  const completedClaimIds = new Set<string>();
  let stats: SummaryRunStats = defaultStats("not_applicable");
  try {
    for (const row of rows) {
      await claimRevision(row);
      if (claimsByItemId.size >= limit) break;
    }

    // Eligibility and the source revision can change while waiting for a
    // claim. Recheck both before external I/O and preserve queue order.
    options.signal?.throwIfAborted();
    const loaded = claimsByItemId.size ? await db.select(backfillFields).from(items)
      .where(and(inArray(items.id, [...claimsByItemId.keys()]), candidateFilter)) : [];
    const byId = new Map(loaded.map(row => [row.id, row]));
    const currentRows = rows.flatMap(candidate => {
      const row = byId.get(candidate.id);
      return row && sameClaimInput(row, candidate) ? [row] : [];
    });
    options.signal?.throwIfAborted();
    const { rows: claimedRows, fetched } = await hydrateWechatFullText(currentRows, claimRevision, options.signal);
    fullTextFetched = fetched;
    if (!claimedRows.length) return { candidates: rows.length, processed, updated, fullTextFetched, stats };
    const normalized: NormalizedItem[] = claimedRows.map((row) => ({
      platform: row.platform,
      upstreamId: row.upstreamId,
      canonicalUrl: row.canonicalUrl,
      authorId: row.authorId ?? undefined,
      authorName: row.authorName ?? undefined,
      authorHandle: row.authorHandle ?? undefined,
      title: row.title ?? undefined,
      text: row.bodyText,
      contentHtml: row.contentHtml ?? undefined,
      imageUrls: row.imageUrls ?? [],
      publishedAt: row.publishedAt,
      raw: { backfill: true, itemId: row.id },
    }));

    const routed = await routeContentItems(normalized, options.signal);
    stats = routed.stats;
    for (const row of claimedRows) {
      const outcome = routed.outcomes.get(`${row.platform}|${row.upstreamId}`);
      const claim = claimsByItemId.get(row.id);
      if (!outcome || !claim) continue;
      if (outcome.status === "pending") {
        // No request was made. Keep previous results and monitor matches intact.
        if (scope === "automatic") {
          await db.update(items).set({
            analysisErrorCode: outcome.errorCode, analysisErrorMessage: outcome.errorMessage, updatedAt: new Date(),
          }).where(and(eq(items.id, row.id), eq(items.contentRevision, row.contentRevision),
            eq(items.contentHash, row.contentHash), eq(items.analysisAttempts, row.analysisAttempts),
            inArray(items.analysisStatus, ["pending", "failed"])));
        }
        continue;
      }
      const claimCompleted = await db.transaction(async (tx) => {
        const [current] = await tx.select({ hash: items.contentHash, revision: items.contentRevision })
          .from(items).where(eq(items.id, row.id)).for("update");
        if (!current || current.hash !== row.contentHash || current.revision !== row.contentRevision) return null;
        await tx
          .update(items)
          .set({
            ...(outcome.summary ? { aiSummary: outcome.summary } : {}),
            ...(outcome.translatedTitle ? { translatedTitle: outcome.translatedTitle } : {}),
            contentType: outcome.contentType,
            topicTags: outcome.topicTags,
            informationValueScore: outcome.relevanceScore,
            editorialReason: outcome.retentionSource === "model" ? outcome.retentionReason : null,
            eventSignal: outcome.eventSignal ?? null,
            analysisStatus: outcome.status,
            analysisProvider: outcome.provider ?? null,
            analysisModel: outcome.model ?? null,
            analysisVersion: outcome.version,
            analysisInputHash: row.contentHash,
            analysisAttempts: row.analysisAttempts + outcome.attempts,
            analysisErrorCode: outcome.errorCode ?? null,
            analysisErrorMessage: outcome.errorMessage ?? null,
            analyzedAt: outcome.processedAt,
            updatedAt: new Date(),
          })
          .where(eq(items.id, row.id));

        const matches = await tx
          .select({
            monitorId: itemMatches.monitorId,
            retentionStatus: itemMatches.retentionStatus,
            config: monitors.config,
          })
          .from(itemMatches)
          .innerJoin(monitors, eq(monitors.id, itemMatches.monitorId))
          .where(eq(itemMatches.itemId, row.id));
        for (const match of matches) {
          const rules = extractMonitorRulesFromConfig(match.config as Record<string, unknown>);
          const decision = rules
            ? deriveMonitorRetention(rules, {
                contentType: outcome.contentType,
                topicTags: outcome.topicTags,
                summary: outcome.summary,
                informationValueScore: outcome.relevanceScore,
                title: row.title ?? undefined,
                bodyText: row.bodyText,
              })
            : undefined;
          await tx
            .update(itemMatches)
            .set({
              ...(decision
                ? {
                    relevanceScore: decision.shouldKeep ? decision.relevanceScore : -1,
                    retentionReason: decision.retentionReason,
                    retentionSource: "rules",
                    retentionStatus: decision.shouldKeep ? "kept" : "gate_blocked",
                  }
                : match.retentionStatus === "gate_blocked"
                  ? {}
                  : { relevanceScore: outcome.relevanceScore }),
              analysisStatus: outcome.status,
              analysisVersion: outcome.version,
              lastSeenAt: new Date(),
            })
            .where(and(
              eq(itemMatches.itemId, row.id),
              eq(itemMatches.monitorId, match.monitorId),
            ));
        }

        if (outcome.status === "success" || outcome.status === "partial") {
          const completed = await createDrizzleIngestRepository(tx)
            .completeDocumentAnalyses?.([claim]);
          if (completed !== 1) throw new Error("DOCUMENT_ANALYSIS_CLAIM_LOST");
          return true;
        }
        return false;
      });
      if (claimCompleted === null) continue;
      if (claimCompleted) completedClaimIds.add(claim.id);
      processed += 1;
      if (outcome.summary) updated += 1;
    }
  } finally {
    const releasable = [...claimsByItemId.values()]
      .filter((claim) => !completedClaimIds.has(claim.id));
    if (releasable.length > 0) {
      await claimRepo.releaseDocumentAnalyses?.(releasable);
    }
  }

  return {
    candidates: rows.length,
    processed,
    updated,
    fullTextFetched,
    stats,
  };
}
