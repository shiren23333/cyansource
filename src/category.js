// 应用分类：默认分类/关键词规则 + 自动分类引擎 + 后台文本格式解析。
// 规则存 settings.categoryRules（JSON 数组 [{category, keywords[]}]），
// 数组顺序即优先级；未配置或配置损坏时用下面的默认规则。
// 自动分类先按应用名匹配、再按更新说明匹配，避免说明里的泛词抢走名称的明确分类；
// 同一轮内按规则顺序，靠前的分类优先。都不命中归「其他」。

// 默认只有 5 个分类（用户指定）：游戏、社交、影音、办公、其他。
// 摄影/购物/出行/金融/教育/健康/新闻阅读/工具等不单独成类，
// 相关应用除非明显属于前四类，否则一律归「其他」。
// 数组顺序即匹配优先级：影音/办公排在社交前，是为了让 QQ音乐、企业微信、
// QQ邮箱这类名字同时带社交词的应用归到更准确的那类；
// 界面展示顺序由前端按「游戏、社交、影音、办公、其他」排。
export const DEFAULT_CATEGORY_RULES = [
  { category: "游戏", keywords: ["王者荣耀", "和平精英", "原神", "崩坏", "星穹铁道", "鸣潮", "阴阳师", "梦幻西游", "穿越火线", "使命召唤", "英雄联盟", "绝地求生", "地铁跑酷", "消消乐", "斗地主", "麻将", "棋牌", "手游", "电竞", "游戏", "赛车", "射击", "game", "gaming", "moba", "rpg"] },
  { category: "影音", keywords: ["抖音", "快手", "哔哩哔哩", "bilibili", "爱奇艺", "优酷", "腾讯视频", "芒果tv", "网易云音乐", "qq音乐", "酷狗", "酷我", "剪映", "视频", "音乐", "直播", "电影", "电视剧", "动漫", "播放器", "听歌", "电台", "播客", "video", "music", "movie", "player", "podcast"] },
  { category: "办公", keywords: ["企业微信", "钉钉", "飞书", "腾讯会议", "wps", "office", "办公", "文档", "笔记", "邮箱", "邮件", "日历", "待办", "云盘", "网盘", "扫描", "pdf", "word", "excel", "ppt", "document", "note", "mail"] },
  { category: "社交", keywords: ["微信", "qq", "聊天", "社交", "交友", "微博", "小红书", "知乎", "陌陌", "探探", "语聊", "语音聊天", "论坛", "社区", "telegram", "whatsapp", "discord", "soul", "chat", "social"] },
  { category: "其他", keywords: [] },
];

export const DEFAULT_CATEGORIES = DEFAULT_CATEGORY_RULES.map((r) => r.category);

const cleanKeywords = (list) => [...new Set(
  (Array.isArray(list) ? list : []).map((k) => String(k ?? "").trim()).filter(Boolean),
)];

// 校验/清洗规则数组（settings 里存的 JSON 或后台提交的）；非法返回 null
export function sanitizeCategoryRules(input) {
  if (!Array.isArray(input) || !input.length) return null;
  const out = [];
  const seen = new Set();
  for (const r of input) {
    const category = String(r?.category ?? "").trim();
    if (!category || category.length > 30 || seen.has(category)) return null;
    seen.add(category);
    out.push({ category, keywords: cleanKeywords(r.keywords) });
  }
  return out.length ? out : null;
}

// 从 settings 取规则：categoryRules 为 JSON 字符串；缺失/损坏回退默认规则
export function resolveCategoryRules(settings) {
  try {
    const parsed = JSON.parse(settings?.categoryRules || "");
    return sanitizeCategoryRules(parsed) || DEFAULT_CATEGORY_RULES;
  } catch {
    return DEFAULT_CATEGORY_RULES;
  }
}

// 后台文本格式：每行「分类: 关键词1,关键词2」（冒号/逗号中英文都可，
// 分类后可不写关键词，如「其他:」）。格式错误抛中文 Error 并指出行号。
export function parseCategoryRulesText(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const rules = [];
  const byCategory = new Map();
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    const m = line.match(/^([^:：]+)[:：](.*)$/);
    if (!m) throw new Error(`分类规则第 ${i + 1} 行格式不对，应为「分类: 关键词1,关键词2」：${line}`);
    const category = m[1].trim();
    if (!category) throw new Error(`分类规则第 ${i + 1} 行分类名为空`);
    if (category.length > 30) throw new Error(`分类规则第 ${i + 1} 行分类名太长（最多 30 字）：${category}`);
    const keywords = cleanKeywords(m[2].split(/[,，、;；]/));
    if (keywords.some((k) => k.length > 30))
      throw new Error(`分类规则第 ${i + 1} 行有关键词太长（最多 30 字）`);
    if (byCategory.has(category)) {
      // 同名分类重复出现：合并关键词，位置以第一次为准
      const prev = byCategory.get(category);
      prev.keywords = cleanKeywords([...prev.keywords, ...keywords]);
    } else {
      const rule = { category, keywords };
      byCategory.set(category, rule);
      rules.push(rule);
    }
  });
  if (!rules.length) throw new Error("分类规则不能为空，至少保留一行，如「游戏: 王者荣耀,原神」");
  if (rules.length > 50) throw new Error(`分类最多 50 个，当前 ${rules.length} 个`);
  return rules;
}

export function formatCategoryRules(rules) {
  return (rules || []).map((r) => `${r.category}: ${r.keywords.join(",")}`).join("\n");
}

// 自动分类：先名称、后说明；同轮按规则顺序优先；都不命中归「其他」
// （自定义规则里没有「其他」时归最后一个分类）。
export function categorizeApp(app, rules = DEFAULT_CATEGORY_RULES) {
  const list = sanitizeCategoryRules(rules) || DEFAULT_CATEGORY_RULES;
  const name = String(app?.name ?? "").toLowerCase();
  const desc = String(app?.versionDescription ?? "").toLowerCase();
  for (const text of [name, desc]) {
    if (!text) continue;
    for (const rule of list) {
      for (const kw of rule.keywords) {
        if (kw && text.includes(kw.toLowerCase())) return rule.category;
      }
    }
  }
  const fallback = list.find((r) => r.category === "其他") || list[list.length - 1];
  return fallback ? fallback.category : "其他";
}

// category 为空时自动分类并写回对象；已有分类（含手动改的）不覆盖
export function applyAutoCategory(app, rules) {
  if (app && !String(app.category ?? "").trim())
    app.category = categorizeApp(app, rules);
  return app;
}

// 源里的 type 是否像分类词：中文/英文分类词可以作 category；
// 0、数字、数字字符串、bundle id 形、URL、布尔值、文件类型词不算分类。
const NON_CATEGORY_TYPES = new Set([
  "ipa", "apk", "app", "application", "true", "false", "null", "undefined",
  "free", "paid", "normal", "default",
]);
export function categoryFromType(type) {
  if (typeof type !== "string") return "";
  const t = type.trim();
  if (!t || t.length > 30) return "";
  if (/^[-+]?\d+(\.\d+)?$/.test(t)) return ""; // 0 / 数字 / 数字字符串
  if (/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(t)) return ""; // bundle id 形
  if (/^https?:\/\//i.test(t)) return "";
  if (NON_CATEGORY_TYPES.has(t.toLowerCase())) return "";
  return t;
}
