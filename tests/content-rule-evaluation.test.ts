import { describe, expect, it } from "vitest";
import developmentCases from "./fixtures/quality/development/content.synthetic.json";
import evaluationCases from "./fixtures/content-rule-evaluation.json";
import {
  CONTENT_RULE_MIN_ACCURACY,
  CONTENT_RULE_MIN_MACRO_F1,
  evaluateContentRules,
  parseContentRuleCases,
} from "@/lib/content-rule-evaluation";

describe("content rule golden evaluation", () => {
  it("maintains the measured regression floor on the curated rule set", () => {
    const report = evaluateContentRules(parseContentRuleCases(evaluationCases));
    expect(report.readerGate).toMatchObject({ assertions: 11, passed: 11 });
    // Print stats for debugging
    console.log(`Accuracy: ${report.accuracy}, Macro F1: ${report.macroF1}, Cases: ${report.totalCases}, Assertions: ${report.assertionCount}`);
    console.log(`Per-category:`, JSON.stringify(report.perCategory));
    expect(report.totalCases).toBeGreaterThanOrEqual(50);
    expect(report.assertionCount).toBeGreaterThanOrEqual(60);
    expect(report.zeroAssertionCases).toBe(0);
    const categoryF1 = Object.values(report.perCategory).map((metrics) => metrics.f1);
    const expectedMacroF1 = categoryF1.reduce((sum, value) => sum + value, 0) / categoryF1.length;
    expect(report.macroF1).toBeCloseTo(expectedMacroF1, 4);
    // Accuracy includes tag assertions that were previously untested.
    expect(report.accuracy).toBeGreaterThanOrEqual(CONTENT_RULE_MIN_ACCURACY);
    // Macro F1 reflects multi-class balance; rules are keyword-based, not trained.
    expect(report.macroF1).toBeGreaterThanOrEqual(CONTENT_RULE_MIN_MACRO_F1);
  });

  it("covers each content type and keeps tag checks independent on the development sample", () => {
    const report = evaluateContentRules(parseContentRuleCases(developmentCases));
    expect(report.contentType.assertions).toBe(35);
    expect(Object.keys(report.perCategory)).toHaveLength(7);
    expect(report.macroF1).toBeGreaterThanOrEqual(0.9);
    expect(report.topicTags).toMatchObject({ assertions: 14, passed: 14 });
    expect(report.readerGate.accuracy).toBeNull();
  });

  it("does not count a missing dimension as a perfect result", () => {
    const report = evaluateContentRules(parseContentRuleCases([
      { id: "gate", platform: "trendradar", bodyText: "活动", expectedReaderVisible: false },
    ]));
    expect(report.contentType.accuracy).toBeNull();
    expect(report.topicTags.accuracy).toBeNull();
    expect(report.readerGate.assertions).toBe(1);
  });

  it("rejects malformed, duplicate, ambiguous or empty assessments", () => {
    const input = { id: "sample", platform: "x", bodyText: "news" };
    const valid = { ...input, requiredTopicTags: ["OpenAI"] };
    expect(() => parseContentRuleCases([])).toThrow();
    expect(() => parseContentRuleCases([input])).toThrow("No assertions");
    expect(() => parseContentRuleCases([valid, valid])).toThrow("Duplicate");
    expect(() => parseContentRuleCases([{ ...valid, platform: "bad" }])).toThrow();
    expect(() => parseContentRuleCases([{ ...input, expectedContentType: "bad" }])).toThrow();
    expect(() => parseContentRuleCases([{ ...valid, expectedTopicTags: ["MCP"] }])).toThrow("Ambiguous");
    expect(() => parseContentRuleCases([{ ...valid, forbiddenTopicTags: ["OpenAI"] }])).toThrow("conflicting");
    expect(() => parseContentRuleCases([{ ...valid, extra: true }])).toThrow();
  });

  it("treats legacy category labels as content-type expectations", () => {
    const report = evaluateContentRules([
      {
        id: "legacy-category-label",
        platform: "wechat",
        title: "DeepSeek 发布新一代模型",
        bodyText: "模型发布了新的上下文能力和评测结果。",
        expectedContentType: "model_release",
        expectedTopicTags: ["模型"],
      },
    ]);

    expect(report.failures).toEqual([]);
    expect(report.assertionCount).toBe(2);
  });
});
