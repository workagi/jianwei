import { claimStage } from "./event-claims";

const SEASONS: Record<string, string> = { spring: "春", summer: "夏", autumn: "秋", fall: "秋", winter: "冬" };

// Only normalize simple integers immediately before a calendar or money unit.
// Do not rewrite numbers inside names or assume an exchange rate.
function normalizeQuantity(raw: string) {
  const digits = "零一二三四五六七八九";
  let total = 0, digit = 0;
  for (const char of raw.replaceAll("两", "二")) {
    const unit = char === "千" ? 1000 : char === "百" ? 100 : char === "十" ? 10 : 0;
    if (unit) {
      total += (digit || 1) * unit;
      digit = 0;
    } else digit = digit * 10 + digits.indexOf(char);
  }
  return String(total + digit);
}

/** Retain the roles of both parties. A buyer and its target are not an
 * unordered bag of shared tags. Only match a complete, affirmative clause. */
function transaction(text: string) {
  const clause = text.split(/[,;。!?]/, 1)[0].trim();
  const active = clause.match(/^([\p{L}\d .&-]{2,40}?)(?:宣布|确认|正式)?(?:收购了?| acquires? | buys? )([\p{L}\d .&-]{2,60})$/u);
  const passive = clause.match(/^([\p{L}\d .&-]{2,60}?)(?:被([\p{L}\d .&-]{2,40})收购| (?:is )?acquired by ([a-z\d .&-]{2,40}))$/u);
  if (active || passive) {
    const buyer = active?.[1] ?? passive?.[2] ?? passive![3];
    const target = (active?.[2] ?? passive![1]).trim().replace(/^(?:[\p{Script=Han}]{0,6}(?:设计|开发|制造|服务)|软件|游戏)公司(?=[\p{Script=Han}]{3,}$)/u, "");
    return { kind: "acquisition", actor: buyer.trim(), object: target };
  }
  const agreement = clause.match(/^([\p{L}\d .&-]{2,40}?)(?:宣布|正式)?(?:与|和| partners? with )([\p{L}\d .&-]{2,40}?)(?:签订|签署|签约|达成|合作| on | to |$)/u);
  if (agreement && /签订|签署|签约|达成|合作| partners? with /.test(clause)) {
    return { kind: "partner", actor: agreement[1].trim(), object: agreement[2].trim() };
  }
}

// High-specificity evidence for paraphrases. Each key describes a complete
// action. Shared entities or amounts on their own can never trigger a merge.
function actionKey(text: string, canonical: string, versions: Set<string>, deal?: ReturnType<typeof transaction>) {
  if (/传闻|据传|拟|否认|未能|暂未|尚未|\?|\b(?:not|may|might|rumou?r|plans? to [a-z]+)\b/.test(text)) return;
  if (deal?.kind === "acquisition") return `acquire:${deal.actor}:${deal.object}`;
  const price = text.match(/^([a-z][a-z\d .-]{1,35}?) (?:cuts|lowers|drops|reduces) (.{2,35}?)(?: pricing| price)? to ([$€£¥]\d+(?:\.\d+)? per [a-z]+)\b/);
  if (price) return `cut:${price[1]}:${price[2]}:${price[3]}`;
  if (versions.size === 1) {
    const [product] = versions;
    const headline = canonical.split(/[,。;]/, 1)[0].replace(/ *(?:正式)?发布$/, "发布");
    if (headline === product + " is out" || headline.startsWith(product + " is out with ")
      || headline === product + "发布") return `release:${product}`;
    // Only a generic product descriptor may disappear in a translation.
    // Keep any other prefix as part of the identity, e.g. the issuer.
    const suffix = " " + product + "发布";
    if (headline.endsWith(suffix)) {
      const prefix = headline.slice(0, -suffix.length);
      return /^[\p{Script=Han}]{0,10}(?:工具|模型|软件|应用|系统)$/u.test(prefix)
        ? `release:${product}` : `release:${prefix}:${product}`;
    }
  }
  for (const clause of text.split(/[,。;:!]/)) {
    const compact = clause.replace(/\s+/g, "");
    const funding = compact.match(/^([\p{L}0-9]{3,24}?)(?:宣布)?(?:拿到|获|完成|获得)(\d+(?:\.\d+)?[万亿]?美?元)([a-z]\+?|天使|种子)轮(?:融资|投资)$/u);
    if (funding) return `funding:${funding[1]}:${funding[2]}:${funding[3]}`;
    const dated = compact.match(/(?:^|原定|定于)(\d{1,2}月\d{1,2}[日号])(?:举办的|举行的)?([\p{L}\d]{4,36})(取消|延期|暂停)$/u);
    if (dated) return `dated:${dated[1]}:${dated[2]}:${dated[3]}`;
  }
}

/** Collect both explicit conflicts and strong positive evidence once per title. */
function readTitle(title: string) {
  const text = title.normalize("NFKC").toLowerCase().replace(/[‐‑‒–—−]/g, "-")
    .replace(/https?:\/\/\S+/g, " ").replace(/\s+/g, " ").trim()
    .replace(/^(?:重磅|突发|刚刚|官宣|独家)[: -]*/, "")
    .replace(/[零一二两三四五六七八九十百千]{1,8}(?=月|日|号|[万亿]?美?元)/g, normalizeQuantity);
  const markers = new Map<string, Set<string>>();
  const add = (type: string, value: string) => {
    const values = markers.get(type) ?? new Set<string>();
    values.add(value);
    markers.set(type, values);
  };

  // Keep the token immediately before the number. Including the entire
  // English sentence would make "X launches Y" and "X releases Y" unrelated.
  const versions = new Set<string>();
  const canonical = text.replace(/\b([a-z][a-z0-9]{0,31}?)([ -]?v?)(\d+(?:\.\d+)*[a-z]*(?:-[a-z0-9]+)*)\b/g,
    (raw, name: string, separator: string, version: string) => {
      add(`product:${name}`, version);
      if (!version.includes(".") && !/[-v]/.test(separator)) return raw;
      const key = `${name}-${version}`;
      versions.add(key);
      return key;
    });
  for (const [, year, month, day] of text.matchAll(/\b(20\d{2})[-/年](\d{1,2})[-/月](\d{1,2})日?\b/g)) {
    add("date", `${year}-${Number(month)}-${Number(day)}`);
    add("monthDay", `${Number(month)}-${Number(day)}`);
  }
  for (const [, month, day] of text.matchAll(/(\d{1,2}) *月 *(\d{1,2}) *[日号]/g)) {
    add("monthDay", `${Number(month)}-${Number(day)}`);
  }
  for (const [amount] of text.matchAll(/[$€£¥] *\d+(?:\.\d+)?|\d+(?:\.\d+)? *[万亿]? *(?:美元|欧元|日元|元)/g)) {
    add("amount", amount.replace(/\s/g, ""));
  }
  const deal = transaction(text);
  if (deal) {
    add(deal.kind + ":actor", deal.actor);
    add(deal.kind + ":object", deal.object);
  }
  if (/[$€£¥]/.test(text)) {
    if (/\b(cuts|lowers|drops|reduces)\b/.test(text)) add("priceDirection", "down");
    if (/\b(raises|increases|hikes)\b/.test(text)) add("priceDirection", "up");
    for (const [, unit] of text.matchAll(/\bper ([a-z]+)/g)) add("priceUnit", unit);
  }
  for (const [, round] of text.matchAll(/([a-z]\+?|天使|种子) *轮(?:融资|投资)/g)) add("fundingRound", round);
  for (const [, cn, en] of text.matchAll(/([春夏秋冬])季|\b(spring|summer|autumn|fall|winter) (?=20\d\d|release|update|edition)/g)) {
    add("season", cn ?? SEASONS[en]);
  }
  for (const [, cn, en] of text.matchAll(/第?([一二三四1-4])季度|q([1-4])\b/g)) {
    add("quarter", en ?? (Number(cn) || "一二三四".indexOf(cn) + 1).toString());
  }
  if (markers.has("season") || markers.has("quarter")) {
    for (const year of text.match(/20\d{2}/g) ?? []) add("year", year);
  }
  for (const [, area] of text.matchAll(/(?:仅在|在|面向|登陆)([\p{Script=Han}]{2,12}?)(?:市场|地区|正式|上线|开[放通]|首发|发布)/gu)) {
    add("area", area);
  }
  for (const [, feature] of text.matchAll(/(?:新增|加入|上线|推出|开放)([\p{Script=Han}a-z ]{2,14}?)功能/gu)) {
    add("feature", feature);
  }

  const stage = claimStage(text);
  // A qualified object (e.g. an API, a regional edition or a feature) cannot
  // stand in for the product launch. Keep its qualifier for conflict checks.
  const match = versions.size === 1 && canonical.match(
    /^([\p{L}\d .&-]{2,50}?)(?: (?:has |will )?(?:officially )?(launch(?:es|ed)?|release[sd]?|unveil[sd]?|introduce[sd]?) | *(?:正式|宣布|计划|将)?(?:发布|推出|上线)了? *)([^,。;:!?]+)/u,
  );
  const subject = match ? match[1].trim() : "";
  const object = match ? match[3].replace(/ with (?:improved|better|faster|enhanced|longer) [a-z ]+$/, "")
    .replace(/(?: model|大?模型)?[. ]*$/, "").trim() : "";
  const releaseLanguage = match && versions.has(object) && stage === "available" && !/\?|传闻|据传|\brumou?r/.test(text)
    ? (match[2] ? "en" : "zh") : undefined;
  // For compact translated introductions the issuer must come from the
  // identical, non-placeholder byline. Never infer availability from an intro.
  const [version] = versions;
  const intro = versions.size === 1 && stage === "unknown" && (
    canonical === "introducing " + version || canonical === "introduction to " + version ? "en"
      : canonical.replace(/ *(?:简介|介绍)$/, "") === version && canonical !== version ? "zh" : undefined
  );
  const fix = text.split(/[,。;:!]/).map(part => part.replace(/\s+/g, ""))
    .find(part => /^[\p{L}0-9-]{3,32}v?\d+(?:\.\d+){1,3}(?:修复|修正|fixes).{4,}$/u.test(part));
  const action = actionKey(text, canonical, versions, deal);
  if (action) add("action:" + action.split(":", 1)[0], action);
  if (fix) add("fixVersion", fix.split(/修复|修正|fixes/, 1)[0]);
  return { title, stage, versions, markers, subject, object, releaseLanguage, intro, fix, action };
}

type Evidence = ReturnType<typeof readTitle>;

// A projection batch compares each candidate against many others. Cache by
// object lifetime so repeated comparisons do not reparse or retain old titles.
const titles = new WeakMap<{ title: string }, Evidence>();
export function titleEvidence(item: { title: string }) {
  let result = titles.get(item);
  if (result?.title !== item.title) {
    result = readTitle(item.title);
    titles.set(item, result);
  }
  return result;
}

export function conflictingTitleEvidence(a: Evidence, b: Evidence): boolean {
  for (const [key, values] of a.markers) {
    const other = b.markers.get(key);
    if (other && ![...values].some(value => other.has(value))) return true;
  }
  return Boolean(a.subject && b.subject && (a.subject !== b.subject || a.object !== b.object));
}
