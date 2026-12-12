import { z } from "zod";
import { CONTENT_TYPE_FILTERS, deriveItemClassification, type ContentTypeId } from "@/lib/item-tags";
import { passesTrendRadarReaderGate } from "@/lib/trendradar-interest-filter";

/**
 * Release regression floor shared by the CLI evaluator and the Vitest suite.
 * This is a measured floor for the current rule-based classifier, not a claim
 * that the rules are production-grade semantic classification. Raising it
 * requires improving the golden set and classifier together.
 */
export const CONTENT_RULE_MIN_ACCURACY = 0.80;
export const CONTENT_RULE_MIN_MACRO_F1 = 0.72;

/**
 * Product-quality targets are deliberately separate from the regression
 * floor. Falling below the floor breaks CI; falling below these targets is a
 * visible quality gap and must not be presented as semantic accuracy.
 */
export const CONTENT_RULE_RELEASE_TARGET_ACCURACY = 0.8;
export const CONTENT_RULE_RELEASE_TARGET_MACRO_F1 = 0.75;

const tags = z.array(z.string().trim().min(1));
const contentCase = z.strictObject({
  id: z.string().trim().min(1),
  platform: z.enum(["x", "wechat", "web_search", "trendradar"]),
  authorName: z.string().nullish(),
  authorHandle: z.string().nullish(),
  title: z.string().nullish(),
  bodyText: z.string(),
  expectedContentType: z.enum(CONTENT_TYPE_FILTERS.map(type => type.id)).optional(),
  requiredTopicTags: tags.optional(),
  expectedTopicTags: tags.optional(), // Legacy alias.
  forbiddenTopicTags: tags.optional(),
  expectedReaderVisible: z.boolean().optional(),
  note: z.string().optional(),
  provenance: z.enum(["synthetic", "observed"]).optional(),
});

export type ContentRuleEvaluationCase = z.infer<typeof contentCase>;

export function parseContentRuleCases(input: unknown): ContentRuleEvaluationCase[] {
  const cases = z.array(contentCase).min(1).parse(input);
  const ids = new Set<string>();
  for (const row of cases) {
    if (ids.has(row.id)) throw new Error("Duplicate content case id: " + row.id);
    ids.add(row.id);
    if (row.requiredTopicTags && row.expectedTopicTags) throw new Error("Ambiguous tag fields: " + row.id);
    const topics = [...getRequiredTags(row), ...getForbiddenTags(row)];
    if (new Set(topics).size !== topics.length) throw new Error("Duplicate or conflicting tag: " + row.id);
    if (!topics.length && !row.expectedContentType && row.expectedReaderVisible === undefined) {
      throw new Error("No assertions: " + row.id);
    }
  }
  return cases;
}

export interface ContentRuleEvaluationFailure {
  id: string;
  dimension: "content_type" | "required_tag" | "forbidden_tag" | "reader_gate";
  expected: string | boolean;
  actual: string | boolean | string[];
  note?: string;
}

export interface ContentRuleEvaluationReport {
  totalCases: number;
  /** Cases that didn't produce any testable assertion. */
  zeroAssertionCases: number;
  assertionCount: number;
  passedAssertions: number;
  accuracy: number;
  contentType: { assertions: number; passed: number; accuracy: number | null };
  topicTags: { assertions: number; passed: number; accuracy: number | null };
  readerGate: { assertions: number; passed: number; accuracy: number | null };
  /** Per-category precision / recall / F1 for content type classification. */
  perCategory: Record<string, { tp: number; fp: number; fn: number; precision: number; recall: number; f1: number }>;
  /** Overall macro-averaged F1 across all content types. */
  macroF1: number;
  failures: ContentRuleEvaluationFailure[];
}

function ratio(passed: number, total: number): number {
  return total === 0 ? 0 : Number((passed / total).toFixed(4));
}

function getRequiredTags(c: ContentRuleEvaluationCase): string[] {
  return c.requiredTopicTags ?? c.expectedTopicTags ?? [];
}
function getForbiddenTags(c: ContentRuleEvaluationCase): string[] {
  return c.forbiddenTopicTags ?? [];
}

/**
 * Older golden-set rows used category labels in the topic-tag field. Runtime
 * topic tags are intentionally entity/topic oriented, so evaluate those
 * labels against the persisted content type instead of silently treating a
 * valid category expectation as a missing topic entity. Exact runtime tags
 * still win, which keeps this compatibility layer harmless for real topics.
 */
const SEMANTIC_TAG_CONTENT_TYPES: Record<string, ContentTypeId> = {
  "产品": "product_update",
  "产品动态": "product_update",
  "应用": "product_update",
  "模型": "model_release",
  "模型发布": "model_release",
  "大模型": "model_release",
  "行业": "industry_business",
  "行业商业": "industry_business",
  "论文": "research",
  "论文研究": "research",
  "教程": "tutorial",
  "实践教程": "tutorial",
  "政策": "policy_safety",
  "政策安全": "policy_safety",
  "安全": "policy_safety",
  "观点": "opinion",
  "观点解读": "opinion",
};

function matchesTopicExpectation(
  classification: ReturnType<typeof deriveItemClassification>,
  expected: string,
): boolean {
  if (classification.topicTags.includes(expected)) return true;
  const semanticType = SEMANTIC_TAG_CONTENT_TYPES[expected];
  return semanticType !== undefined && classification.contentType === semanticType;
}

export function evaluateContentRules(cases: ContentRuleEvaluationCase[]): ContentRuleEvaluationReport {
  const failures: ContentRuleEvaluationFailure[] = [];
  let typeAssertions = 0;
  let typePassed = 0;
  let tagAssertions = 0;
  let tagPassed = 0;
  let gateAssertions = 0;
  let gatePassed = 0;
  const categoryMatrix: Record<string, { tp: number; fp: number; fn: number }> = {};
  const category = (id: ContentTypeId) => categoryMatrix[id] ??= { tp: 0, fp: 0, fn: 0 };

  for (const testCase of cases) {
    const classification = deriveItemClassification({
      platform: testCase.platform,
      authorName: testCase.authorName ?? null,
      authorHandle: testCase.authorHandle ?? null,
      title: testCase.title ?? null,
      bodyText: testCase.bodyText,
      aiSummary: null,
    });

    const expected = testCase.expectedContentType;
    if (expected) {
      typeAssertions += 1;
      if (classification.contentType === expected) {
        typePassed += 1;
        category(expected).tp += 1;
      } else {
        category(expected).fn += 1;
        category(classification.contentType).fp += 1;
        failures.push({ id: testCase.id, dimension: "content_type", expected,
          actual: classification.contentType, note: testCase.note });
      }
    }

    for (const tag of getRequiredTags(testCase)) {
      tagAssertions += 1;
      if (matchesTopicExpectation(classification, tag)) tagPassed += 1;
      else failures.push({
        id: testCase.id,
        dimension: "required_tag",
        expected: tag,
        actual: classification.topicTags,
        note: testCase.note,
      });
    }
    for (const tag of getForbiddenTags(testCase)) {
      tagAssertions += 1;
      if (!classification.topicTags.includes(tag)) tagPassed += 1;
      else failures.push({
        id: testCase.id,
        dimension: "forbidden_tag",
        expected: `not:${tag}`,
        actual: classification.topicTags,
        note: testCase.note,
      });
    }

    if (testCase.expectedReaderVisible !== undefined) {
      gateAssertions += 1;
      const visible = testCase.platform !== "trendradar" || passesTrendRadarReaderGate({
        title: testCase.title,
        bodyText: testCase.bodyText,
        authorName: testCase.authorName,
      });
      if (visible === testCase.expectedReaderVisible) gatePassed += 1;
      else failures.push({
        id: testCase.id,
        dimension: "reader_gate",
        expected: testCase.expectedReaderVisible,
        actual: visible,
        note: testCase.note,
      });
    }
  }

  const perCategory: Record<string, { tp: number; fp: number; fn: number; precision: number; recall: number; f1: number }> = {};
  let totalF1 = 0;
  let categoryCount = 0;
  for (const [cat, { tp, fp, fn }] of Object.entries(categoryMatrix)) {
    const precision = tp + fp > 0 ? Number((tp / (tp + fp)).toFixed(4)) : 0;
    const recall = tp + fn > 0 ? Number((tp / (tp + fn)).toFixed(4)) : 0;
    const f1 = precision + recall > 0 ? Number(((2 * precision * recall) / (precision + recall)).toFixed(4)) : 0;
    perCategory[cat] = { tp, fp, fn, precision, recall, f1 };
    totalF1 += f1;
    categoryCount += 1;
  }
  const macroF1 = categoryCount > 0
    ? Number((totalF1 / categoryCount).toFixed(4))
    : 0;

  // Warn about cases that produce zero assertions (likely missing expectations)
  let zeroAssertionCases = 0;
  for (const testCase of cases) {
    const hasContentType = testCase.expectedContentType != null;
    const hasTags = (getRequiredTags(testCase).length > 0) || (getForbiddenTags(testCase).length > 0);
    const hasGate = testCase.expectedReaderVisible !== undefined;
    if (!hasContentType && !hasTags && !hasGate) {
      zeroAssertionCases += 1;
    }
  }

  const assertionCount = typeAssertions + tagAssertions + gateAssertions;
  const passedAssertions = typePassed + tagPassed + gatePassed;
  return {
    totalCases: cases.length,
    zeroAssertionCases,
    assertionCount,
    passedAssertions,
    accuracy: ratio(passedAssertions, assertionCount),
    contentType: { assertions: typeAssertions, passed: typePassed, accuracy: typeAssertions ? ratio(typePassed, typeAssertions) : null },
    topicTags: { assertions: tagAssertions, passed: tagPassed, accuracy: tagAssertions ? ratio(tagPassed, tagAssertions) : null },
    readerGate: { assertions: gateAssertions, passed: gatePassed, accuracy: gateAssertions ? ratio(gatePassed, gateAssertions) : null },
    perCategory,
    macroF1,
    failures,
  };
}
