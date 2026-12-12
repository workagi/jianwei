import { readFileSync } from "node:fs";
import evaluationCases from "../tests/fixtures/content-rule-evaluation.json";
import {
  CONTENT_RULE_MIN_ACCURACY,
  CONTENT_RULE_MIN_MACRO_F1,
  CONTENT_RULE_RELEASE_TARGET_ACCURACY,
  CONTENT_RULE_RELEASE_TARGET_MACRO_F1,
  evaluateContentRules,
  parseContentRuleCases,
} from "../src/lib/content-rule-evaluation";

function percent(value: number) {
  return (value * 100).toFixed(1) + "%";
}

function main(args: string[]) {
  if (args.length && (args.length !== 2 || args[0] !== "--gold" || !args[1] || args[1].startsWith("--"))) {
    throw new Error("Usage: content:evaluate [--gold <json-path>]");
  }
  const gold = args[1];
  const input = gold ? JSON.parse(readFileSync(gold, "utf8")) : evaluationCases;
  const report = evaluateContentRules(parseContentRuleCases(input));
  console.log(JSON.stringify(report, null, 2));
  const f1 = report.contentType.assertions ? percent(report.macroF1) : "n/a";
  console.error(`Assertions: ${report.passedAssertions}/${report.assertionCount} (${percent(report.accuracy)}), macro F1: ${f1}.`);
  if (gold) {
    console.error("Custom sample. The bundled fixture's CI thresholds do not apply.");
    return;
  }
  console.error(`CI regression floor: ${percent(CONTENT_RULE_MIN_ACCURACY)} assertions, ${percent(CONTENT_RULE_MIN_MACRO_F1)} macro F1.`);
  if (report.accuracy < CONTENT_RULE_RELEASE_TARGET_ACCURACY || report.macroF1 < CONTENT_RULE_RELEASE_TARGET_MACRO_F1) {
    console.error(`QUALITY GAP: target is ${percent(CONTENT_RULE_RELEASE_TARGET_ACCURACY)} assertions / ${percent(CONTENT_RULE_RELEASE_TARGET_MACRO_F1)} macro F1.`);
  }
  if (report.accuracy < CONTENT_RULE_MIN_ACCURACY || report.macroF1 < CONTENT_RULE_MIN_MACRO_F1) {
    throw new Error("Content rules fell below the regression floor.");
  }
}

try { main(process.argv.slice(2)); }
catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
