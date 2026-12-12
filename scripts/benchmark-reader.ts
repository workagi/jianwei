/** Run only on a newly migrated, seeded, disposable PostgreSQL database. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { sql } from "@/db";
import { loadReaderFeed } from "@/lib/reader-data";
import * as pipeline from "@/lib/content-pipeline";

const monitorId = "00000000-0000-4000-8000-000000000501";

async function seedFixture() {
  // Deterministic identities, dates and scores make rank/order changes visible across revisions.
  await sql.begin(async tx => {
    await tx`insert into monitors (id, platform, connector_id, name, config, enabled)
      values (${monitorId}, 'wechat', '00000000-0000-0000-0000-000000000002', '阅读基准', '{}', false)`;
    await tx`insert into content_events (id, title, revision, activity_at, rule_version)
      select ('00000000-0000-4000-9000-' || lpad(n::text, 12, '0'))::uuid, '事件' || n, 1, timestamptz '2026-01-01 UTC' - n * interval '1 minute', 'benchmark'
      from generate_series(0, 299) n`;
    await tx`insert into items (id, platform, upstream_id, canonical_url, author_name, title, body_text, content_html,
      content_hash, published_at, content_type, topic_tags, information_value_score, analysis_status, ai_summary, editorial_reason)
      select overlay(overlay(md5('doc' || n) placing '4' from 13) placing '8' from 17)::uuid, 'wechat', n::text, 'https://example.test/' || n, '作者' || (n % 47),
        'Acme Agent 更新 ' || n, repeat('正文中列出了具体接口参数。', 1200), repeat('<p>接口使用说明。</p>', 1500),
        md5(n::text), timestamptz '2026-01-01 UTC' - n * interval '1 minute', 'product_update', '["Agent"]', 61 + n % 39, 'success',
        'Acme Agent 发布新功能，文档列出了具体接口参数和开放范围。', '接口参数和开放条件已经变化，可以据此调整现有工作流。'
      from generate_series(0, 1999) n`;
    await tx`insert into source_items (item_id, platform, source_provider, upstream_id, source_url)
      select id, platform, 'wechat_werss', upstream_id, canonical_url from items`;
    await tx`insert into item_matches (item_id, monitor_id, source_item_id, retention_status, relevance_score)
      select i.id, ${monitorId}, s.id, 'kept', i.information_value_score from items i join source_items s on i.id=s.item_id`;
    await tx`insert into event_items (item_id, event_id, source_revision)
      select id, ('00000000-0000-4000-9000-' || lpad((upstream_id::int % 300)::text, 12, '0'))::uuid, 1 from items`;
  });
  await sql`analyze items, source_items, item_matches, event_items, content_events`;
}

const largeMonitorId = "08b5411f-848a-2581-a416-72a759c87380";

async function seedLargeEvent() {
  await sql.begin(async tx => {
    await tx`insert into monitors (id, platform, connector_id, name, config, enabled)
      values (${largeMonitorId}, 'web_search', '00000000-0000-0000-0000-000000000003', 'benchmark', '{}', false)`;
    await tx`insert into content_events (id, title, rule_version, revision, activity_at)
      values (md5('event')::uuid, 'Agent', 'v1', 1, now())`;
    await tx`insert into items (id, platform, upstream_id, canonical_url, title, body_text, content_html,
      content_hash, published_at, content_type, topic_tags, information_value_score, analysis_status)
      select md5(n::text)::uuid, 'web_search', n::text, 'https://example.test/' || n, 'Acme Agent 发布新功能',
        repeat('接口参数与使用条件。', 1500), repeat('<p>接口说明。</p>', 1500), md5(n::text),
        now() - n * interval '1 second', 'product_update', '["Agent"]', 85, 'success'
      from generate_series(1, 20000) n`;
    await tx`insert into source_items (item_id, platform, source_provider, upstream_id, source_url)
      select id, platform, 'web_brave', upstream_id, canonical_url from items`;
    await tx`insert into item_matches (item_id, monitor_id, source_item_id, retention_status, relevance_score)
      select item_id, ${largeMonitorId}, id, 'kept', 85 from source_items`;
    await tx`insert into event_items (item_id, event_id, source_revision)
      select id, md5('event')::uuid, 1 from items`;
  });
  await sql`analyze items, source_items, item_matches, event_items`;
}

async function measureLargeEvent() {
  const [state] = await sql`select count(*)::int as members from event_items where event_id = md5('event')::uuid`;
  assert.equal(state.members, 20000, "Requires the 20,000-member --large-event fixture");
  const times: number[] = [];
  let selects = 0;
  let representative: string | undefined;
  sql.options.debug = (_, query) => { if (/^select/i.test(query)) selects++; };
  for (let i = 0; i < 3; i++) {
    selects = 0;
    const start = performance.now();
    const feed = await loadReaderFeed({ mode: "changes", monitorId: largeMonitorId });
    times.push(Math.round(performance.now() - start));
    assert.equal(feed.unavailable, undefined);
    assert.equal(feed.items.length, 1);
    representative ??= feed.items[0].id;
    assert.equal(feed.items[0].id, representative);
  }
  console.log(JSON.stringify({ mode: "large-event", times, medianMs: [...times].sort((a, b) => a - b)[1], selects, representative }));
}

async function main() {
  const flags = process.argv.slice(2);
  assert.ok(flags.every(flag => flag === "--reuse" || flag === "--large-event"), "Usage: reader:benchmark [--large-event] [--reuse]");
  const large = flags.includes("--large-event");
  assert.equal(process.env.RESOURCE_REVIEW_DISPOSABLE, "1", "Requires explicit disposable DB opt-in");
  assert.ok(process.env.DATABASE_URL, "Set DATABASE_URL to a dedicated benchmark DB");
  const [state] = await sql`select current_database() as name,
    exists(select 1 from monitors) or exists(select 1 from items) or exists(select 1 from content_events) as used`;
  assert.match(state.name, /^jianwei_bench(_[a-z0-9]+)?$/, "Use a dedicated jianwei_bench database");
  if (!flags.includes("--reuse")) {
    assert.equal(state.used, false, "Requires an empty database, use --reuse for an existing fixture");
    if (large) await seedLargeEvent();
    else await seedFixture();
  }
  globalThis.fetch = async () => { throw new Error("Unexpected network request"); };

  if (large) return measureLargeEvent();
  for (const mode of ["featured", "changes", "latest", "empty-stats"] as const) {
    const times: number[] = [];
    let digest: string | undefined;
    let selects = 0;
    sql.options.debug = (_, query) => { if (/^select/i.test(query)) selects++; };
    for (let i = 0; i < 6; i++) {
      selects = 0;
      const start = performance.now();
      if (mode === "empty-stats") {
        // Copy this script to the baseline checkout to compare its original dashboard call.
        const summary = await (pipeline.loadReaderPipelineSummary ?? pipeline.loadContentPipelineView)();
        if (i > 0) times.push(Math.round(performance.now() - start));
        assert.equal(summary?.total, 2000);
        assert.equal(summary?.projectionPending, 0);
        continue;
      }
      const feed = await loadReaderFeed({ mode, monitorId });
      if (i > 0) times.push(Math.round(performance.now() - start));
      assert.equal(feed.unavailable, undefined);
      assert.equal(feed.items.length, { featured: 36, changes: 50, latest: 18 }[mode]);
      const hash = createHash("sha256").update(JSON.stringify({
        items: feed.items.map(item => [item.id, item.score, item.date, item.relatedSources?.map(r => r.url)]),
        top: feed.topItems.map(item => item.id),
      })).digest("hex");
      digest ??= hash;
      assert.equal(hash, digest);
    }
    console.log(JSON.stringify({ mode, times, medianMs: [...times].sort((a, b) => a - b)[2], selects, digest }));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => sql.end());
