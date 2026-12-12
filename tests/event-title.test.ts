import { describe, expect, it } from "vitest";
import { canJoinEventGroup, isLikelySameEvent } from "@/lib/content-clustering";
import { claimStage } from "@/lib/event-claims";
import { planEventAssignments, type EventCandidate } from "@/lib/event-assignment";

function report(title: string, source = "A", hour = 0): EventCandidate {
  return {
    id: source, source, platform: "web_search", title, date: new Date(Date.UTC(2026, 4, 1, hour)).toISOString(),
    excerpt: "", tags: ["Orion", "Atlas"], score: 80, whyKept: "",
  };
}

describe("title evidence for unstructured event reports", () => {
  const release = "Orion 正式推出 Atlas 3.2，支持更长上下文";
  it("recognizes a named release across languages and same-publisher reposts only within a short window", () => {
    const first = report(release);
    expect(isLikelySameEvent(first, report("Orion launches Atlas‑3.2 with longer context", "B", 1))).toBe(true);
    expect(isLikelySameEvent(first, report(release, "A", 3))).toBe(true);
    expect(isLikelySameEvent(first, report(release, "A", 25))).toBe(false);
    expect(isLikelySameEvent(report("今日开发者工具更新汇总"), report("今日开发者工具更新汇总"))).toBe(false);
    expect(isLikelySameEvent(first, report("Orion launches Atlas-3.2 SDK", "B"))).toBe(false);
    expect(isLikelySameEvent(first, report("Orion launches Atlas-3.2 in Canada", "B"))).toBe(false);
  });

  it("requires a named publisher, the same version and an unqualified introduction", () => {
    const first = report("Introducing Nebula‑2.5", "Nebula Lab");
    const translated = report("Nebula 2.5 介绍", "Nebula Lab", 2);
    expect(isLikelySameEvent(first, translated)).toBe(true);
    expect(isLikelySameEvent(first, { ...translated, title: "Nebula 2.6 介绍" })).toBe(false);
    expect(isLikelySameEvent(first, { ...translated, title: "Nebula 2.5 计费接口简介" })).toBe(false);
    expect(isLikelySameEvent(first, { ...translated, source: "Another outlet" })).toBe(false);
    expect(isLikelySameEvent(first, report("Nebula-2.5 简介", "Nebula Lab", 26))).toBe(false);
    for (const source of ["web_search", "未知来源", ""]) {
      expect(isLikelySameEvent({ ...first, source }, { ...translated, source })).toBe(false);
    }
  });

  it.each([
    ["青岭科技 Atlas 3.2 正式发布", "锦石科技 Atlas 3.2 正式发布"],
    ["杉海科技收购北峰公司上海分部", "杉海科技收购南峰公司上海分部"],
    ["AtlasGroup acquires Cedar, maker of tracking software", "AtlasGroup acquires CedarPrime, maker of tracking software"],
    ["云锦控股宣布与远山银行签署三年数据合作协议", "云锦控股宣布与江河银行签署三年数据合作协议"],
    ["云锦控股公告，八月六日机房启用应急电源", "云锦控股公告，8 月 7 日机房启用应急电源"],
    ["Alma cuts studio pricing to $30 per user", "Alma cuts studio pricing to $39 per user"],
    ["Alma cuts studio pricing to $30 per user", "Alma raises studio pricing to $30 per user"],
    ["云锦科技完成1500万元B轮融资扩大物流网络", "云锦科技完成1800万元B轮融资扩大物流网络"],
    ["云锦科技完成1500万元B轮融资扩大物流网络", "云锦科技完成1500万元C轮融资扩大物流网络"],
    ["Orion launches Atlas‑3.2 with longer context", "Orion releases Atlas-3.3 with longer context"],
    ["Orion 发布 Atlas 3.2，支持语音输入", "Orion 发布 Atlas-32，支持语音输入"],
    ["Orion 发布 Atlas 3.2，支持语音输入", "Orion 发布 Atlas 3.2 Mini，支持语音输入"],
    ["Orion 发布 Atlas 3.2，支持语音输入", "Nexus 发布 Atlas 3.2，支持语音输入"],
    ["Orion 发布 Atlas 3.2 语音识别功能", "Orion 发布 Atlas 3.2 图像识别功能"],
    ["Atlas 3.2 在加拿大正式上线，扩大全球覆盖", "Atlas 3.2 在德国正式上线，扩大全球覆盖"],
    ["Atlas 3.2 新增语音检索功能，扩大全球覆盖", "Atlas 3.2 新增图片检索功能，扩大全球覆盖"],
    ["Orion 公布春季产品更新，发布全新检索工具", "Orion 公布夏季产品更新，发布全新检索工具"],
    ["Orion 发布2026年第二季度财报", "Orion 发布2026年第四季度财报"],
    ["Orion 于2026年5月10日公布业绩", "Orion 于2026年5月11日公布业绩"],
    [release, "Orion 未正式推出 Atlas 3.2，支持更长上下文"],
    [release, "Orion 将正式推出 Atlas 3.2，支持更长上下文"],
  ])("rejects incompatible evidence in both matching and assignment: %s vs %s", (a, b) => {
    const root = { ...report(a), eventId: "existing" }, incoming = report(b, "B", 1);
    expect(isLikelySameEvent(root, incoming)).toBe(false);
    expect(isLikelySameEvent(incoming, root)).toBe(false);
    expect(planEventAssignments([root, incoming])[0].eventId).not.toBe(root.eventId);
  });

  it.each([
    ["Glen 4.3 is out with multi-window support", "设计工具 Glen 4.3 正式发布，支持多窗口"],
    ["碧溪科技宣布收购瀚海科技", "瀚海科技被碧溪科技收购，双方确立新战略"],
    ["Alma cuts studio plan pricing to $30 per user", "Alma drops studio plan to $30 per user starting June"],
    ["云锦科技拿到1500万元B轮投资，研发仓储机器人", "控股股东领投，云锦科技宣布完成一千五百万元B轮融资"],
    ["因场地施工，九月十六日津门设计展取消", "原定9月16日举行的津门设计展取消"],
  ])("matches explicit actions without relying on tags: %s", (a, b) => {
    expect(isLikelySameEvent({ ...report(a), tags: [] }, { ...report(b, "B"), tags: [] })).toBe(true);
  });

  it("does not treat placeholder bylines as a named publisher", () => {
    const a = report("更新提醒，云静笔记 2.4.7 修复多屏闪退", "web_search");
    expect(isLikelySameEvent(a, { ...a, title: "云静笔记 2.4.7 修复多屏闪退，附更新说明" })).toBe(false);
    const release = report("Atlas 3.2 正式发布", "web_search");
    expect(isLikelySameEvent(release, { ...release, title: "Atlas 3.2 is out" })).toBe(false);
  });

  it("requires the same version and issue for a repeated patch announcement", () => {
    const a = report("更新提醒，云静笔记 2.4.7 修复多屏闪退");
    expect(isLikelySameEvent(a, report("云静笔记 2.4.7 修复多屏闪退，欢迎更新"))).toBe(true);
    expect(isLikelySameEvent(a, report("云静笔记 2.4.7 修复多屏卡顿，欢迎更新"))).toBe(false);
    expect(isLikelySameEvent(a, report("云静笔记 2.4.8 修复多屏闪退，欢迎更新"))).toBe(false);
  });

  it("prevents a neutral headline from bridging conflicting editions", () => {
    const first = report("Orion 公布第一季度销售业绩，业务保持增长");
    const bridge = report("Orion 公布销售业绩，业务保持增长", "B");
    const third = report("Orion 公布第二季度销售业绩，业务保持增长", "C");
    expect(isLikelySameEvent(bridge, third)).toBe(true);
    expect(canJoinEventGroup([first, bridge], third)).toBe(false);
  });

  it("distinguishes stage language without treating denials as new releases", () => {
    expect(claimStage("Orion will release Atlas-3.2")).toBe("announced");
    expect(claimStage("Orion hasn't launched Atlas-3.2")).toBe("restricted");
    expect(claimStage("Orion 尚未正式推出 Atlas-3.2")).toBe("restricted");
    expect(claimStage("Orion 推出 Atlas-3.2")).toBe("available");
  });
});
