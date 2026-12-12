import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadReaderFeed } from "@/lib/reader-data";

const { candidates, cards, count } = vi.hoisted(() => ({
  candidates: vi.fn(), cards: vi.fn(), count: vi.fn(),
}));
vi.mock("@/db/queries", () => ({ getReaderCandidates: candidates, getReaderItems: cards, countItems: count }));
vi.mock("@/lib/event-reader", () => ({ loadEventDevelopments: async () => [] }));

const row = {
  id: "one", platform: "web_search", publishedAt: new Date(), topicTags: ["Agent"], contentType: "product_update",
  title: "Acme 新接口发布", bodyText: "接口文档解释了参数变化及新旧版本的兼容范围。",
  editorialReason: "调用方可据此检查现有工作流程的兼容性。",
  authorName: "来源", authorHandle: null, canonicalUrl: "https://example.test", relevanceScore: 88,
};

beforeEach(() => {
  vi.stubEnv("DATABASE_URL", "postgresql://unused/test");
  candidates.mockResolvedValue([row]);
});
afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks(); });

describe("selection and display under concurrent analysis", () => {
  it("keeps a latest document assigned to an event between reads", async () => {
    cards.mockResolvedValue([{ ...row, eventId: "new-event" }]);
    const feed = await loadReaderFeed({ mode: "latest", platform: "web_search", topic: "Agent" });
    expect(feed.items).toMatchObject([{ id: "one", eventId: "new-event" }]);
    expect(count).not.toHaveBeenCalled();
  });

  it("does not display a regrouped article under the old event's related sources or TOP link", async () => {
    candidates.mockResolvedValue([{ ...row, eventId: "original" }]);
    cards.mockResolvedValue([{ ...row, eventId: "changed" }]);
    const feed = await loadReaderFeed({ mode: "featured", platform: "web_search" });
    expect(cards).toHaveBeenCalledTimes(1);
    expect(feed.unavailable).toBeUndefined();
    expect(feed.items).toEqual([]);
    expect(feed.topItems).toEqual([]);
  });

  it("rechecks topic membership on the displayed row", async () => {
    cards.mockResolvedValue([{ ...row, topicTags: ["OpenAI"] }]);
    const feed = await loadReaderFeed({ mode: "archive", platform: "web_search", topic: "Agent" });
    expect(cards).toHaveBeenCalledTimes(1);
    expect(feed.unavailable).toBeUndefined();
    expect(feed.items).toEqual([]);
  });

  it("hydrates at most 36 featured cards in one query per winning platform", async () => {
    const rows = Array.from({ length: 120 }, (_, i) => ({ ...row, id: String(i) }));
    candidates.mockResolvedValue(rows);
    cards.mockImplementation(async ({ itemIds }: { itemIds: string[] }) => rows.filter(item => itemIds.includes(item.id)));
    const feed = await loadReaderFeed({ mode: "featured", platform: "web_search" });
    expect(cards).toHaveBeenCalledTimes(1);
    expect(cards.mock.calls[0][0].itemIds).toHaveLength(36);
    expect(feed.items).toHaveLength(36);
    expect(feed.topItems).toHaveLength(3);
    expect(feed.topItems.every(item => feed.items.includes(item))).toBe(true);
  });
});
