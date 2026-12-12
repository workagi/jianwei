export type ClaimStage = "announced" | "available" | "restricted" | "corrected" | "unknown";

export function deniesRelease(title: string): boolean {
  return /否认|辟谣|(?:未|没有|并非|不会|不再)(?:曾|正式|如期)?(?:发布|推出|上线|开放)|(?:\bnot|\bnever|n['’]t) (?:yet )?(?:been )?(?:launch|releas|availab|introduc)|\b(?:unreleased|unavailable|den(?:y|ies|ied))\b/i.test(title);
}

export function claimStage(title: string): ClaimStage {
  if (/更正|勘误|纠正|correction|corrected/i.test(title)) return "corrected";
  if (deniesRelease(title) || /暂停|撤回|取消|停止|尚未|不(?:再|向|会|支持|开放)|无法|withdraw|suspend/i.test(title)) return "restricted";
  if (/即将|计划|预告|(?:将|拟)(?:正式)?(?:于|向|在|开放|推出|发布|上线)|coming soon|\bplans? to [a-z]|\b(?:will|may|to) (?:be )?(?:launch|release|introduce|unveil)/i.test(title)) return "announced";
  if (/发布|推出|开放|上线|开源|可用|launch|release[ds]?|available|open.?source|\b(?:introduce|unveil)[ds]?\b|\d is out\b/i.test(title)) return "available";
  return "unknown";
}
export const STAGE_LABELS: Record<ClaimStage, string> = {
  announced: "材料提到预告或计划", available: "材料提到发布或开放",
  restricted: "材料提到限制或撤回，请核对", corrected: "材料提到更正，请核对", unknown: "首次收录",
};
