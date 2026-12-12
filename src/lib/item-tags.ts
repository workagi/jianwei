import type { PlatformType } from "@/connectors/types";

export type ContentTypeId =
  | "product_update"
  | "model_release"
  | "industry_business"
  | "research"
  | "tutorial"
  | "policy_safety"
  | "opinion";

export interface ContentTypeFilter {
  id: ContentTypeId;
  label: string;
  description: string;
  keywords: RegExp[];
  /** Explicit content cues outweigh generic words such as “发布” or “模型”. */
  strongKeywords?: RegExp[];
}

interface TopicTagRule {
  label: string;
  pattern: RegExp;
}

export interface TaggableItem {
  platform: PlatformType;
  authorName: string | null;
  authorHandle: string | null;
  title: string | null;
  bodyText: string;
  aiSummary?: string | null;
}

/**
 * Universal reader tags. These are intentionally topic-oriented instead of
 * source-oriented: source filters answer "where did it come from", while tags
 * answer "what is it about".
 */
export const CONTENT_TYPE_FILTERS: ContentTypeFilter[] = [
  {
    id: "product_update",
    label: "产品动态",
    description: "产品发布、功能更新、客户端、平台能力和商业化入口",
    keywords: [/产品|发布|上线|更新|上新|增设|桌面端|移动端|网页版|客户端|应用|插件|平台|功能|入口|订阅|会员|定价|生态|工具|桌面版|协议|数码评测|\b(?:apps?|products?|features?|tools?|platform|plugin|update|desktop|framework|devices?|hardware|EVs?|smartphones?|laptops?)\b/i],
    strongKeywords: [
      /(?:工作台|移动端|桌面端|网页端|客户端|版用户|应用|助手|工具|平台|浏览器).{0,14}(?:可以|上新|增加|新增|支持|开放|能把|上线)|(?:增设|增加|新增|加入|开通).{0,15}(?:选项|按钮|模式|导出|权限|面板|菜单|连接|同步)|\b(?:apps?|desktop|android|iOS|users?) (?:can now|now supports?|gains?)\b/i,
      /新增.{0,12}(?:功能|入口|能力)|功能更新|正式上线|桌面版更新|工作流入口|订阅降价|限时.{0,8}(?:立减|折扣)|开放注册|(?:推出|上线|发布|更新|开放|新增|支持).{0,18}(?:应用|插件|客户端|功能|工具|服务|助手|工作流|接口|平台|协议|机器人|芯片|订阅|套餐|App\b)/i,
      /\b(?:launch(?:es|ed|ing)?|rolls? out|introduc(?:e[ds]?|ing)|announc(?:e[ds]?|ing)|releases?|unveils?|adds?|ships?)\b.{0,45}\b(?:apps?|products?|tools?(?! use\b| calling\b)|platform|features?|support|plans?|studio|plugins?|assistant|devices?|integrations?)\b/i,
      /\b(?:EVs?|vehicles?|cars?|smartphones?|laptops?|headsets?)\b.{0,30}\breview\b|\breview\b.{0,30}\b(?:EVs?|vehicles?|cars?|smartphones?|laptops?|headsets?)\b/i,
      /\b(?:new|updated?|open[- ]source)\b.{0,25}\b(?:apps?|assistant|framework|chips?|tools?|features?|desktop|integration)\b/i,
    ],
  },
  {
    id: "model_release",
    label: "模型发布",
    description: "模型发布、能力变化、推理能力、评测和参数信息",
    keywords: [
      /模型|基座|参数|上下文|评测|模型卡|权重|检查点|\b(?:LLMs?|MoE|language models?|parameters?|context window|inference)\b/i,
      /\b(?:GPT|Claude|Gemini|Grok|DeepSeek|Qwen|Kimi|GLM|Llama|Mistral|MiniMax)(?=\b|\d)|豆包|混元|通义|千问|阶跃/i,
    ],
    strongKeywords: [
      /(?:模型|基座|参数).{0,14}(?:权重|检查点|量化版|模型卡|实测)|(?:公布|发布|放出|开源|下载).{0,16}(?:权重|检查点)|(?:权重|检查点).{0,8}(?:开放|下载|发布)|\b(?:model weights?|checkpoints?|model card|open[- ]weights?|release[sd]? (?:the |our )?weights?)\b/i,
      /(?:发布|推出|开源|升级).{0,16}(?:模型|LLM|(?:GPT|Qwen|Llama|Gemini|Claude|Grok|DeepSeek|GLM)[- ]?v?\d)|(?:新一代|全新|新款|多模态|推理|MoE).{0,10}模型|模型.{0,12}(?:发布|推出|开源|升级)/i,
      /\b(?:launch(?:es|ed|ing)?|releas(?:e[ds]?|ing)|announc(?:e[ds]?|ing)|introduc(?:e[ds]?|ing)|unveils?|new|open[- ]weights?)\b.{0,36}\b(?:LLMs?|(?:language |multimodal |reasoning )models?|models?\b(?! [a-z]\b)|(?:GPT|Claude|Gemini|Grok|DeepSeek|Qwen|Llama|Mistral|GLM)[- ]?v?\d)/i,
    ],
  },
  {
    id: "industry_business",
    label: "行业商业",
    description: "公司、融资、市场、组织和产业动态",
    keywords: [/融资|估值|收入|营收|上市|收购|裁员|招聘|市场|商业化|合作|峰会|大会|市值|投资|行业报告|\b(?:startup|company|investors?|stock|partnership|market)\b/i],
    strongKeywords: [
      /(?:组织|架构|人事|部门|业务线)(?:调整|重组|变动)|(?:部门|事业部|团队|业务)(?:合并|拆分|并入)|履新|离职|辞任|任命|成交(?:均)?价|出货量|市场份额|供需|库存(?:增加|下降)|\b(?:restructur(?:e|ing)|reorgani[sz]ation|resigns?|appoints?|shipments?|market share|supply chain)\b/i,
      /融资|估值|上市|收购|裁员|营收|财报|净利|并购|领投|涨停|跌停|股价|市值|流水.{0,5}(?:破|亿)|(?:收入|利润).{0,6}(?:增长|同比)|\b(?:IPO|revenue|earnings|funding|valuation|acquisition|acquires?|layoffs?|lay off|workforce reduction|merger|profit|share price)\b/i,
      /\braise[ds]?\s+(?:over\s+)?[$€£]?\d|\bseries [a-h]\b.{0,15}\bround\b/i,
    ],
  },
  {
    id: "research",
    label: "论文研究",
    description: "论文、研究、实验、数据集和学术进展",
    keywords: [/论文|研究|实验|数据集|学术|训练数据|基准|\b(?:researchers?|paper|study|arxiv|experiments?|SOTA|benchmark|datasets?)\b/i],
    strongKeywords: [
      /论文|预印本|消融(?:研究|实验)|对照实验|实验组|提出.{0,12}(?:算法|架构|框架|方法)|数据集|研究方法|实验方法|学术研究|基准测试|\b(?:papers?|preprints?|arxiv|datasets?|benchmark|ablation|controlled trial|state[- ]of[- ]the[- ]art)\b/i,
      /\b(?:we|researchers?) (?:propose|demonstrate|present|show that)\b|研究(?:发现|表明)|实验(?:表明|结果)/i,
    ],
  },
  {
    id: "tutorial",
    label: "实践教程",
    description: "教程、实践、提示词、开源项目和可复用方法",
    keywords: [/教程|实践|技巧|指南|提示词|模板|复现|部署|脚本|案例|经验|\b(?:prompts?|walkthrough|tutorial|guide|tips|recipes?)\b/i],
    strongKeywords: [
      /(?:从.{1,10}开始|跟我|带你|教你).{0,12}(?:安装|构建|配置|搭建|实现|把|做出)|(?:只需|只要|这|分)[一二三四五六七八九十\d]步|操作步骤|配置示例|\b(?:first,? (?:open|select|run|install)|follow these steps|walk you through)\b/i,
      /教程|实战|实操|实用.{0,10}技巧|实践指南|操作指南|手把手|从零(?:开始|搭建)|如何(?:在.{1,10}|用.{1,10}|给.{1,10}|通过.{1,10}|快速|正确|本地|自己)?(?:部署|配置|搭建|使用|构建|安装|排查|接入|调试)|复现|部署步骤|代码示例|第一步.{0,30}第二步/i,
      /\b(?:how to|step[- ]by[- ]step|tutorial|walkthrough|quickstart|guide (?:to|on|for)|getting started|let me explain)\b/i,
    ],
  },
  {
    id: "policy_safety",
    label: "政策安全",
    description: "安全、隐私、对齐、政策监管和风险事件",
    keywords: [/安全|隐私|泄露|泄漏|漏洞|越狱|监管|政策|合规|对齐|风险|滥用|版权|封禁|审查|管控|教育部|\b(?:security|safety|privacy|regulat(?:ion|ions|ors?)|policy|compliance|copyright|alignment)\b/i],
    strongKeywords: [
      /(?:个人信息|数据保护|违规|罚单|处罚决定|依法|监管机构|整改|越权|权限(?:错误|修复|异常)|未经授权|未授权|风险调查|应急响应)|\b(?:parental consent|unauthori[sz]ed|remediation|fined|fines|regulator|data protection|(?:adopt(?:s|ed)?|introduce[ds]?|propose[ds]?) (?:a )?(?:new )?(?:policy|rules?))\b/i,
      /安全(?:评估|监管|审查|事件|漏洞)|监管(?:细则|评估|要求)|政策要求|隐私.{0,8}合规|漏洞|数据泄[露漏]|版权诉讼|新规|法案|立法|征求意见|印发|纳入.{0,8}必修|通知.{0,4}(?:要求|规定)/i,
      /\b(?:security (?:advisory|flaw|breach|incident)|safety (?:framework|assessment|rules?)|regulations?|AI act|lawsuit|vulnerabilit(?:y|ies)|data (?:breach|leak)|prompt injection|privacy (?:law|rules?))\b/i,
    ],
  },
  {
    id: "opinion",
    label: "观点解读",
    description: "评论、判断、复盘、趋势分析和个人观点",
    keywords: [/观点|解读|复盘|评论|判断|趋势|观察|思考(?!预算|模式|时间)|为什么|意味着|启示|看法|争议|是否应该|\b(?:opinion|think|debate|believe|why)\b/i],
    strongKeywords: [/为什么|复盘|我的判断|我认为|(?:在)?我看来|我(?:并不|不太|更|不)?看好|我(?:反而|更愿意|反倒)|(?:作者|笔者)认为|专栏[｜|：:]|热议[｜|：:]|意味着什么|趋势分析|我的观点|的思考|怎么看|是否应该|\b(?:hot take|my take|I (?:think|believe|doubt|expect)|in my view|opinion|why we|should we)\b/i],
  },
];

export const LEGACY_TAG_TO_CONTENT_TYPE: Record<string, ContentTypeId> = {
  model: "model_release",
  product: "product_update",
  industry: "industry_business",
  research: "research",
  practice: "tutorial",
  safety: "policy_safety",
  multimodal: "model_release",
  agent: "tutorial",
};

// Keep ASCII terms whole, including when they are next to Chinese text.
// Match specific entities before broad topics when the five slots are full.
const TOPIC_TAG_RULES: TopicTagRule[] = [
  { label: "Agent", pattern: /\b(?:agents?|agentic|MCP|workflows?|tool (?:calling|use)|model context protocol)\b|智能体|自主执行|工具调用|工作流|AI代理/i },
  { label: "多模态", pattern: /多模态|图像|图片|视频|语音|音频|视觉|文生图|换脸|\b(?:OCR|Seedance|Veo|Sora|Kling|multi[- ]?modal|audio|speech|video|vision|image(?:net|s)?)\b/i },
  { label: "OpenAI", pattern: /\b(?:OpenAI|ChatGPT|GPT|Codex)(?=\b|\d)/i },
  { label: "DeepSeek", pattern: /\bDeepSeek(?=\b|\d)|深度求索/i },
  { label: "Claude", pattern: /\b(?:Claude|Anthropic)(?=\b|\d)/i },
  { label: "Google", pattern: /\b(?:Google|Gemini|DeepMind|Veo)(?=\b|\d)/i },
  { label: "国产模型", pattern: /国产(?:大)?模型|深度求索|豆包|火山引擎|火山方舟|通义|千问|月之暗面|智谱|混元|阶跃|文心一言|\b(?:DeepSeek|Qwen|Kimi|GLM|MiniMax|Step[- ]?\d)(?=\b|\d)/i },
  { label: "MCP", pattern: /\b(?:MCP|Model Context Protocol)\b/i },
  { label: "Prompt", pattern: /\bprompts?\b|提示词/i },
  { label: "开源", pattern: /开源|本地部署|\b(?:GitHub|open[- ]source|open[- ]weights?|llama\.cpp)\b/i },
  { label: "融资", pattern: /融资|估值|上市|收购|投资|领投|\b(?:IPO|valuation|funding|financing|acquisition|raises? [$€£]?\d+)\b/i },
  { label: "自动驾驶", pattern: /自动驾驶|智能驾驶|小鹏|理想汽车|蔚来|特斯拉|\b(?:Tesla|Robotaxi|Momenta|autonomous driving)\b/i },
  { label: "安全/对齐", pattern: /安全|隐私|泄[露漏]|漏洞|越狱|对齐|风险|监管|政策|合规|诈骗|伪造|立法|法案|数据保护|未经授权|越权|个人信息|\b(?:safety|security|alignment|privacy|regulations?|AI Act|vulnerabilit(?:y|ies)|prompt injection|deepfakes?)\b/i },
  { label: "机器人", pattern: /机器人|具身智能|\b(?:robots?|robotics|humanoid)\b/i },
  { label: "端侧AI", pattern: /端侧|设备端|端上模型|\b(?:on[- ]device|edge AI)\b/i },
  { label: "推理", pattern: /推理|思维链|\b(?:reasoning|inference|test[- ]time compute|chain[- ]of[- ]thought)\b/i },
  { label: "全球治理", pattern: /全球治理|治理高级别会议/i },
  { label: "消费", pattern: /消费|十五五/i },
  { label: "文旅", pattern: /文旅|旅游|景区|户外亲子/i },
  { label: "教育", pattern: /教育|中小学|高校|大学|学术不端|硕士学位|菲尔兹奖|必修课|\b(?:schools?|education|universities)\b/i },
  { label: "地缘政治", pattern: /地缘|伊朗|美军|中日|战略导弹|空袭/i },
  { label: "美股", pattern: /美股|纳指|标普|道指/i },
  { label: "半导体", pattern: /半导体|芯片|\b(?:semiconductors?|chips?|GPUs?)\b/i },
  { label: "能源", pattern: /原油|石油|天然气|油价/i },
  { label: "黄金", pattern: /黄金|金价/i },
  { label: "电竞", pattern: /\b(?:T1|VCT|BML|BW|TEC|XLG|LOL|esports)\b|电竞|英雄联盟/i },
  { label: "人工智能", pattern: /人工智能|\bAI\b/i },
];

const CONTENT_TYPE_BY_ID = new Map<string, ContentTypeFilter>(CONTENT_TYPE_FILTERS.map((tag) => [tag.id, tag]));
const CONTENT_TYPE_LABEL_BY_ID = new Map<string, string>(CONTENT_TYPE_FILTERS.map((tag) => [tag.id, tag.label]));
const CONTENT_TYPE_ID_BY_LABEL = new Map(CONTENT_TYPE_FILTERS.map((tag) => [tag.label, tag.id]));

export function getContentTypeFilter(id?: string): ContentTypeFilter | undefined {
  if (!id) return undefined;
  return CONTENT_TYPE_BY_ID.get(id);
}

export function getContentTypeLabel(id?: string | null): string | undefined {
  if (!id) return undefined;
  return CONTENT_TYPE_LABEL_BY_ID.get(id);
}

export function contentTypeFromLegacyTag(id?: string): ContentTypeId | undefined {
  if (!id) return undefined;
  if (getContentTypeFilter(id)) return id as ContentTypeId;
  return LEGACY_TAG_TO_CONTENT_TYPE[id];
}

interface RuleInput { headline: string; text: string }

// Publisher metadata and URL paths are not editorial evidence.
function ruleInput(item: TaggableItem): RuleInput {
  const clean = (value: string) => value.replace(/https?:\/\/[^\s，。；！？]+/gi, " ").trim();
  const title = clean(item.title ?? "");
  const body = clean(item.bodyText);
  const headline = title || body.slice(0, 180).split(/[\n。！？]/, 1)[0];
  const text = [clean(item.aiSummary ?? ""), body].filter(Boolean).join("\n");
  return { headline, text };
}

// Prefer the article's explicit intent over products mentioned in passing.
// Within one evidence tier, ties use a fixed priority, not the number of synonyms.
const INTENT_PRIORITY: ContentTypeId[] = [
  "tutorial", "opinion", "policy_safety", "industry_business", "research", "product_update", "model_release",
];

const ORDERED_RULES = INTENT_PRIORITY.map(id => CONTENT_TYPE_BY_ID.get(id)!);

// A walkthrough needs instructions, not just an incidental mention of deployment.
function hasProcedure(text: string): boolean {
  const lead = text.slice(0, 800);
  const setup = /(?:先|把|将|然后|再|接着).{0,14}(?:放进|复制|打开|下载|登录|解压|安装|创建|保存|添加|准备|导入|粘贴)|放进.{0,14}(?:目录|文件夹)/;
  const execute = /(?:接着|然后|最后|再|运行|执行|点击|勾选|输入|配置|选择).{0,24}(?:生成|得到|检查|选好|导出|保存|确认|启动|完成|返回)/;
  return setup.test(lead) && execute.test(lead);
}

function classify({ headline, text }: RuleInput): ContentTypeId {
  for (const tier of ["strongKeywords", "keywords"] as const) {
    for (const field of [headline, text]) {
      if (!field) continue;
      if (tier === "strongKeywords" && field === text && hasProcedure(text)) return "tutorial";
      for (const rule of ORDERED_RULES) {
        if (rule[tier]?.some(pattern => pattern.test(field))) return rule.id;
      }
    }
  }
  return "opinion";
}

function topics({ headline, text }: RuleInput): string[] {
  const primary: string[] = [], secondary: string[] = [];
  for (const { label, pattern } of TOPIC_TAG_RULES) {
    if (pattern.test(headline)) primary.push(label);
    else if (pattern.test(text)) secondary.push(label);
  }
  const tags = [...primary, ...secondary];
  if (tags.length >= 5) return tags.slice(0, 5);
  // Do not collect every acronym in a long document just to fill five slots.
  const append = (candidate: string) => {
    const cleaned = normalizeTopicLabel(candidate);
    if (cleaned && !tags.some(tag => sameTopic(tag, cleaned))) tags.push(cleaned);
  };
  for (const fragment of headline.split(/[，,。；;：:、｜|·\s]+/)) {
    const token = cleanTitleFragment(fragment);
    if (token) append(token);
    if (tags.length === 5) return tags;
  }
  for (const field of [headline, text]) {
    for (const [token] of field.matchAll(/\b[A-Z][A-Z0-9]{1,9}\b/g)) {
      if (token === "AI" || token === "GPT") continue;
      append(token);
      if (tags.length === 5) return tags;
    }
  }
  return tags;
}

export function deriveContentTypeId(item: TaggableItem): ContentTypeId {
  return classify(ruleInput(item));
}

export function deriveTopicTags(item: TaggableItem): string[] {
  return topics(ruleInput(item));
}

export function deriveItemTagIds(item: TaggableItem): string[] {
  return [deriveContentTypeId(item)];
}

export function deriveItemClassification(item: TaggableItem): { contentType: ContentTypeId; topicTags: string[] } {
  const input = ruleInput(item);
  return { contentType: classify(input), topicTags: topics(input) };
}

export function normalizeContentType(value?: string | null): ContentTypeId | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (CONTENT_TYPE_BY_ID.has(trimmed)) return trimmed as ContentTypeId;
  return CONTENT_TYPE_ID_BY_LABEL.get(trimmed);
}

export function normalizeTopicTags(value: unknown, fallback: string[] | (() => string[]) = []): string[] {
  const raw = Array.isArray(value) && value.length > 0 ? value : typeof fallback === "function" ? fallback() : fallback;
  const out: string[] = [];
  for (const tag of raw) {
    if (typeof tag !== "string") continue;
    const cleaned = normalizeTopicLabel(tag);
    if (!cleaned || out.includes(cleaned)) continue;
    out.push(cleaned);
    if (out.length >= 6) break;
  }
  return out;
}

export function normalizeTopicLabel(value?: string | null): string | undefined {
  const cleaned = value
    ?.replace(/^#+/, "")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/这些$/u, "")
    .trim();
  if (!cleaned || cleaned.length > 28) return undefined;
  if (/^\d{1,2}(?:\.\d+)?$/.test(cleaned)) return undefined;
  if (/^[\u4e00-\u9fa5]$/u.test(cleaned) || /^[A-Za-z]$/.test(cleaned)) return undefined;
  if (TOPIC_STOP_WORDS.has(cleaned.toLocaleLowerCase())) return undefined;
  return cleaned;
}

const TITLE_STOP_TAGS = new Set([
  "如何看待",
  "怎么看",
  "相关内容",
  "最新消息",
  "发布",
  "新增",
  "更新",
  "上线",
  "抢购",
  "直播",
  "全文",
]);

const TOPIC_STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "api",
  "as",
  "by",
  "for",
  "from",
  "http",
  "https",
  "how",
  "in",
  "into",
  "is",
  "of",
  "on",
  "rss",
  "that",
  "the",
  "this",
  "to",
  "url",
  "with",
  "your",
  "相关内容",
  "最新消息",
  "全文",
]);

function cleanTitleFragment(fragment: string): string | undefined {
  const cleaned = fragment
    .replace(/^#/, "")
    .replace(/^直播[:：]?/, "")
    .replace(/^知友发现/, "")
    .replace(/如何看待.*$/, "")
    .replace(/[？?！!。]$/, "")
    .trim();
  if (!cleaned) return undefined;
  if (TITLE_STOP_TAGS.has(cleaned) || /^(?:AI|GPT)$/i.test(cleaned)) return undefined;
  if (/^\d+$/.test(cleaned)) return undefined;
  if (/^[A-Za-z]$/.test(cleaned)) return undefined;
  if (/^[\u4e00-\u9fa5]{2,10}$/.test(cleaned)) return cleaned;
  // Retain named products and acronyms, not ordinary English sentence fragments.
  if (/^[A-Za-z][A-Za-z0-9.+-]{1,16}$/.test(cleaned) && /[A-Z0-9]/.test(cleaned.slice(1))) return cleaned;
  return undefined;
}

function sameTopic(a: string, b: string): boolean {
  return a.toLocaleLowerCase() === b.toLocaleLowerCase();
}

export function itemMatchesContentType(item: TaggableItem & { contentType?: string | null }, contentType?: string): boolean {
  const selected = normalizeContentType(contentType);
  if (!selected) return true;
  const persisted = normalizeContentType(item.contentType);
  return (persisted ?? deriveContentTypeId(item)) === selected;
}

export function itemMatchesTopic(
  item: TaggableItem & { topicTags?: string[] | null },
  topic?: string,
): boolean {
  const selected = normalizeTopicLabel(topic);
  if (!selected) return true;
  const tags = normalizeTopicTags(item.topicTags, () => deriveTopicTags(item));
  return tags.some((tag) => sameTopic(tag, selected));
}

export function deriveItemTags(item: TaggableItem): string[] {
  return deriveTopicTags(item);
}

export function itemMatchesTag(item: TaggableItem, tagId?: string): boolean {
  const selected = contentTypeFromLegacyTag(tagId);
  if (!selected) return true;
  return deriveContentTypeId(item) === selected;
}

export function legacyDeriveItemTagIds(item: TaggableItem): string[] {
  const haystack = [
    item.title,
    item.aiSummary,
    item.bodyText,
    item.authorName,
    item.authorHandle,
  ]
    .filter(Boolean)
    .join("\n");

  const scored = CONTENT_TYPE_FILTERS.map((tag) => {
    const score = tag.keywords.reduce((count, pattern) => count + (pattern.test(haystack) ? 1 : 0), 0);
    return { tag, score };
  })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score);

  return scored.slice(0, 4).map((entry) => entry.tag.id);
}
