import { describe, expect, it } from "vitest";
import { deriveItemClassification, itemMatchesContentType, itemMatchesTopic, normalizeContentType, normalizeTopicTags } from "@/lib/item-tags";

const base = {
  platform: "wechat" as const,
  authorName: "测试账号",
  authorHandle: null,
  aiSummary: null,
};

describe("item tag derivation", () => {
  it("separates content type from topic tags across sources", () => {
    const item = {
      ...base,
      title: "用 AI Agent 自动化整理信息流的实践技巧",
      bodyText: "这是一篇关于智能体工作流、Prompt 模板和 MCP 工具调用的教程。",
    };

    const classification = deriveItemClassification(item);
    expect(classification.contentType).toBe("tutorial");
    expect(classification.topicTags).toEqual(expect.arrayContaining(["Agent", "MCP", "Prompt"]));
    expect(itemMatchesContentType(item, "tutorial")).toBe(true);
  });

  it("uses policy safety as the primary type while keeping source-independent topic tags", () => {
    const item = {
      ...base,
      platform: "web_search" as const,
      authorName: "Example News",
      title: "OpenAI 新模型发布前接受安全监管评估",
      bodyText: "报道提到 GPT 模型、对齐风险、隐私和政策合规要求。",
    };

    const classification = deriveItemClassification(item);
    expect(classification.contentType).toBe("policy_safety");
    expect(classification.topicTags).toEqual(expect.arrayContaining(["OpenAI", "安全/对齐"]));
    expect(itemMatchesContentType(item, "policy_safety")).toBe(true);
  });

  it("normalizes AI-provided content type and topic tags", () => {
    expect(normalizeContentType("论文研究")).toBe("research");
    expect(normalizeTopicTags(["#Agent", " Agent ", "", "多模态"])).toEqual(["Agent", "多模态"]);
  });

  it("drops model filler and malformed topic tags before display", () => {
    expect(normalizeTopicTags([
      "#1",
      "#for",
      "#企业AI这些",
      "#API",
      "#GPT-5.6",
      "#Vint Cerf",
      "#人工智能",
      "x".repeat(40),
    ])).toEqual(["企业AI", "GPT-5.6", "Vint Cerf", "人工智能"]);
  });

  it("matches topic tags by content-derived labels", () => {
    const item = {
      ...base,
      title: "OpenAI Codex 并入 ChatGPT",
      bodyText: "这次产品更新和 Agent 工作流有关。",
      topicTags: ["OpenAI", "Agent"],
    };

    expect(itemMatchesTopic(item, "#openai")).toBe(true);
    expect(itemMatchesTopic(item, "Agent")).toBe(true);
    expect(itemMatchesTopic(item, "DeepSeek")).toBe(false);
  });

  it("extracts useful fallback tags for short hot-list titles", () => {
    const market = {
      ...base,
      platform: "trendradar" as const,
      title: "地缘风暴叠加鹰派理事，美股指齐跌，半导体指数重挫5%，原油飙升10%，黄金大跌",
      bodyText: "地缘风暴叠加鹰派理事，美股指齐跌，半导体指数重挫5%，原油飙升10%，黄金大跌",
    };

    expect(deriveItemClassification(market).topicTags).toEqual(
      expect.arrayContaining(["地缘政治", "美股", "半导体", "能源", "黄金"]),
    );
  });
});

describe("editorial intent and bilingual terms", () => {
  const classify = (title: string | null, bodyText = "") => deriveItemClassification({ ...base, title, bodyText });

  it.each([
    ["预印本研究了位置编码如何影响模型的使用", "对照实验发现不同任务的结果有别。", "research"],
    [null, "A new preprint studies fine-tuning on small models.", "research"],
    [null, "Aster 发布最新一代推理模型，支持选择思考模式。", "model_release"],
    ["新版桌面端加入一键导出按钮", "用户可下载过去半年的记录。", "product_update"],
    ["数据保护机构要求招聘平台整改", "相关公司已经提交报告。", "policy_safety"],
    ["文件整理小工具", "先打开文件夹并导入原始材料，最后点击列表生成摘要。", "tutorial"],
    ["New Approach to Efficient Training", "We propose a different schedule for large batches.", "research"],
    ["AI startup reports quarterly revenue growth", "The team also released a new language model.", "industry_business"],
    ["手把手搭建离线检索工具", "该工具支持新发布的模型。", "tutorial"],
    ["How to deploy an open-source model on one GPU", "The underlying model shipped last month.", "tutorial"],
    ["企业 AI 数据管理新规公开征求意见", "开发者平台将上线新功能。", "policy_safety"],
    ["New security advisory for desktop apps", "Our team shipped a new app last year.", "policy_safety"],
    ["We introduce a new language model", "See the new benchmark dataset and app below.", "model_release"],
    ["Orion rolls out a desktop app", "A new model improves inference.", "product_update"],
    ["为什么我认为订阅模式正在改变", "本月公司正式上线了新产品。", "opinion"],
    [null, "First paper on a new dataset. The authors also launched an app.", "research"],
  ])("uses the main claim of %s", (title, body, expected) => {
    expect(classify(title, body).contentType).toBe(expected);
  });

  it("does not match inside ordinary words, sales links or source metadata", () => {
    const result = deriveItemClassification({
      ...base, authorName: "OpenAI 新模型发布", authorHandle: "MCP",
      title: "Our approach to technology, step by step",
      bodyText: "A reagent for a Thailand workshop. https://example.test/DeepSeek/GPT-4/research",
    });
    for (const name of ["电竞", "国产模型", "OpenAI", "人工智能", "Agent", "MCP", "DeepSeek"]) {
      expect(result.topicTags).not.toContain(name);
    }
    expect(classify("An approach to art").contentType).toBe("opinion");
    expect(classify("理想的工具应该怎样设计").topicTags).not.toContain("自动驾驶");
  });

  it("recognizes bilingual topics next to Chinese characters, prioritizing the title over sidebar terms", () => {
    const result = classify("用MCP接入Qwen3多模态服务", "相关链接有 Gemini、Claude、OpenAI、DeepSeek 等服务。");
    expect(result.topicTags).toEqual(expect.arrayContaining(["Agent", "MCP", "国产模型", "多模态"]));
    expect(result.topicTags).toHaveLength(5);
    expect(classify("On-device inference for humanoid robots").topicTags)
      .toEqual(expect.arrayContaining(["端侧AI", "机器人", "推理"]));
  });
});
