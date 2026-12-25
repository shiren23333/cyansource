// 应用分类测试：默认 5 类、自动分类引擎、normalize 映射、导入/同步/上传不覆盖、
// 后台批量/筛选/一键自动分类、两端点输出
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_CATEGORIES, categorizeApp, parseCategoryRulesText, formatCategoryRules,
  resolveCategoryRules, categoryFromType,
} from "../src/category.js";
import { normalizeApp } from "../src/normalize.js";
import { APP_FIELDS, analyzeImport, analyzeUpsert, syncList } from "../src/sync.js";
import { handleApi } from "../src/admin.js";
import { handleSource, handleAltStore, invalidateSourceCache } from "../src/source.js";

test("默认只有 5 个分类：游戏、社交、影音、办公、其他", () => {
  assert.equal(DEFAULT_CATEGORIES.length, 5);
  assert.deepEqual(new Set(DEFAULT_CATEGORIES), new Set(["游戏", "社交", "影音", "办公", "其他"]));
});

test("自动分类：四类命中，其余（购物/金融/摄影/出行等）归其他", () => {
  assert.equal(categorizeApp({ name: "王者荣耀" }), "游戏");
  assert.equal(categorizeApp({ name: "微信" }), "社交");
  assert.equal(categorizeApp({ name: "抖音" }), "影音");
  assert.equal(categorizeApp({ name: "钉钉" }), "办公");
  assert.equal(categorizeApp({ name: "支付宝" }), "其他");   // 金融不单独成类
  assert.equal(categorizeApp({ name: "淘宝" }), "其他");     // 购物
  assert.equal(categorizeApp({ name: "美图秀秀相机" }), "其他"); // 摄影
  assert.equal(categorizeApp({ name: "高德地图" }), "其他"); // 出行
  assert.equal(categorizeApp({ name: "今日新闻阅读" }), "其他"); // 新闻阅读
  assert.equal(categorizeApp({ name: "Keep运动健康" }), "其他"); // 健康
  assert.equal(categorizeApp({ name: "文件管理工具" }), "其他"); // 工具
  // 名字同时带社交词时归更准确的类
  assert.equal(categorizeApp({ name: "QQ音乐" }), "影音");
  assert.equal(categorizeApp({ name: "企业微信" }), "办公");
  assert.equal(categorizeApp({ name: "QQ邮箱" }), "办公");
  // 名称无关键词时看更新说明；名称优先于说明
  assert.equal(categorizeApp({ name: "某应用", versionDescription: "全新聊天交友功能" }), "社交");
  assert.equal(categorizeApp({ name: "微信", versionDescription: "新增视频直播" }), "社交");
  assert.equal(categorizeApp({ name: "无名应用", versionDescription: "修复问题" }), "其他");
});

test("分类规则文本解析：中英文标点、合并同名、格式错误中文提示", () => {
  const rules = parseCategoryRulesText("游戏: 王者荣耀,原神\n社交：微信，QQ\n其他:");
  assert.deepEqual(rules.map((r) => r.category), ["游戏", "社交", "其他"]);
  assert.deepEqual(rules[1].keywords, ["微信", "QQ"]);
  assert.deepEqual(rules[2].keywords, []);
  const merged = parseCategoryRulesText("游戏: 王者\n游戏: 原神");
  assert.deepEqual(merged, [{ category: "游戏", keywords: ["王者", "原神"] }]);
  assert.throws(() => parseCategoryRulesText("游戏 王者荣耀"), /第 1 行格式不对/);
  assert.throws(() => parseCategoryRulesText(""), /不能为空/);
  // 往返一致
  assert.deepEqual(parseCategoryRulesText(formatCategoryRules(rules)), rules);
  // settings 里的自定义规则生效，损坏时回退默认 5 类
  const custom = resolveCategoryRules({ categoryRules: JSON.stringify([{ category: "自定义", keywords: ["abc"] }]) });
  assert.equal(categorizeApp({ name: "abc应用" }, custom), "自定义");
  assert.equal(resolveCategoryRules({ categoryRules: "坏数据" }).length, 5);
  assert.equal(resolveCategoryRules(null).length, 5);
});

test("normalize 分类映射：category 优先，type 分类词可作 category，0/数字/bundle 形不作", () => {
  assert.equal(categoryFromType("游戏"), "游戏");
  assert.equal(categoryFromType("Games"), "Games");
  assert.equal(categoryFromType(0), "");
  assert.equal(categoryFromType("0"), "");
  assert.equal(categoryFromType(123), "");
  assert.equal(categoryFromType("com.example.app"), "");
  assert.equal(categoryFromType("https://x.example"), "");

  const a = normalizeApp({ name: "A", category: "社交", type: 0 });
  assert.deepEqual([a.category, a.type], ["社交", 0]); // type 原样保留
  const b = normalizeApp({ name: "B", type: "游戏" });
  assert.deepEqual([b.category, b.type], ["游戏", "游戏"]);
  const c = normalizeApp({ name: "C", type: 0 });
  assert.deepEqual([c.category, c.type], ["", 0]);
  const d = normalizeApp({ name: "D", type: "com.x.y" });
  assert.deepEqual([d.category, d.type], ["", "com.x.y"]);
  const e = normalizeApp({ name: "E", category: "影音", type: "com.x.y" });
  assert.deepEqual([e.category, e.type], ["影音", "com.x.y"]);
  assert.ok(APP_FIELDS.includes("category"));
});

// ---- 功能性 mock D1（内存 apps/settings，支持本文件用到的 SQL 形状）----
function mockEnv({ apps = [], settings = {} } = {}) {
  const state = {
    apps: apps.map((a, i) => ({ id: i + 1, type: "", version: "1.0", versionDate: "",
      versionDescription: "", lock: 0, downloadURL: "", isLanZouCloud: 0, iconURL: "",
      tintColor: "", size: 0, bundleIdentifier: "", category: "", ...a })),
    settings: new Map(Object.entries({ passwordHash: "x", ...settings })),
  };
  const filterApps = (sql, binds) => {
    let rows = state.apps;
    if (sql.includes("WHERE (name LIKE")) {
      const q = String(binds[0]).replaceAll("%", "");
      rows = rows.filter((a) => !q || [a.name, a.version, a.versionDescription, a.category]
        .some((v) => String(v ?? "").includes(q)));
      if (sql.includes("(category='' OR category IS NULL)"))
        rows = rows.filter((a) => !a.category);
      else if (sql.includes("AND category=?"))
        rows = rows.filter((a) => a.category === binds[4]);
    }
    return rows;
  };
  const env = {
    DB: {
      prepare(sql) {
        const stmt = {
          sql, args: [],
          bind(...a) { stmt.args = a; return stmt; },
          async all() {
            if (sql.includes("FROM settings"))
              return { results: [...state.settings].map(([key, value]) => ({ key, value })) };
            if (sql.includes("GROUP BY category")) {
              const m = new Map();
              for (const a of state.apps) m.set(a.category || "", (m.get(a.category || "") || 0) + 1);
              return { results: [...m].map(([category, c]) => ({ category, c })) };
            }
            if (sql.includes("SELECT id, name, versionDescription"))
              return { results: state.apps.filter((a) => !a.category) };
            if (sql.includes("FROM apps")) return { results: filterApps(sql, stmt.args) };
            return { results: [] };
          },
          async first() {
            if (sql.includes("FROM sessions"))
              return stmt.args[0] === "abc" ? { expires: Date.now() + 3600e3 } : null;
            if (sql.includes("COUNT(*)") && sql.includes("FROM apps"))
              return { c: filterApps(sql, stmt.args).length };
            return null;
          },
          async run() {
            const a = stmt.args;
            if (sql.startsWith("INSERT INTO settings")) { state.settings.set(a[0], a[1]); return { meta: {} }; }
            if (sql.startsWith("INSERT INTO apps")) {
              const fields = sql.match(/\(([^)]+)\)/)[1].split(",");
              const row = { id: Math.max(0, ...state.apps.map((x) => x.id)) + 1 };
              fields.forEach((f, i) => { row[f] = a[i]; });
              state.apps.push(row);
              return { meta: { last_row_id: row.id } };
            }
            if (sql.startsWith("UPDATE apps SET category=? WHERE id IN")) {
              const onlyEmpty = sql.includes("(category='' OR category IS NULL)");
              const ids = onlyEmpty ? a.slice(1) : a.slice(1, -1);
              let changes = 0;
              for (const row of state.apps)
                if (ids.includes(row.id) && (onlyEmpty ? !row.category : row.category !== a[0])) {
                  row.category = a[0]; changes++;
                }
              return { meta: { changes } };
            }
            if (sql.startsWith("UPDATE apps SET")) {
              const fields = sql.slice("UPDATE apps SET ".length, sql.indexOf(" WHERE"))
                .split(",").map((s) => s.split("=")[0].trim());
              const row = state.apps.find((x) => x.id === a.at(-1));
              if (row) fields.forEach((f, i) => { row[f] = a[i]; });
              return { meta: { changes: row ? 1 : 0 } };
            }
            return { meta: {} };
          },
        };
        return stmt;
      },
      async batch(stmts) { for (const s of stmts) await s.run(); },
    },
  };
  return { env, state };
}
const req = (path, method = "GET", body) => new Request("https://x" + path, {
  method, headers: { cookie: "session=abc", "content-type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});

test("导入自动分类：无分类自动分，源里带分类不覆盖", async () => {
  const { env } = mockEnv();
  const a = await analyzeImport(env, [
    { name: "王者荣耀", version: "1.0" },
    { name: "某应用", version: "1.0", category: "办公" },
    { name: "支付宝", version: "1.0" },
  ]);
  assert.deepEqual(a.toImport.map((x) => x.category), ["游戏", "办公", "其他"]);
});

test("上传登记：已有手动分类不覆盖，未分类自动补", async () => {
  const existing = [
    { id: 1, name: "App", version: "1.0", downloadURL: "https://x/old.ipa", size: 100, category: "社交" },
    { id: 2, name: "New", version: "1.0", downloadURL: "https://x/n.ipa", size: 10, category: "" },
  ];
  const { env } = mockEnv({ apps: existing });
  const a = await analyzeUpsert(env, [
    { name: "App", version: "2.0", downloadURL: "https://x/new.ipa", size: 200, category: "游戏" },
    { name: "New", version: "1.0", downloadURL: "https://x/n.ipa", size: 10 },
    { name: "抖音", version: "1.0", downloadURL: "https://x/d.ipa", size: 10 },
  ]);
  const appUpdate = a.toUpdate.find((u) => u.id === 1);
  assert.equal(appUpdate.item.category, "社交"); // 手动分类保留
  assert.ok(!appUpdate.changed.includes("category"));
  const newUpdate = a.toUpdate.find((u) => u.id === 2);
  assert.equal(newUpdate.item.category, "其他"); // 未分类自动补
  assert.deepEqual(a.toImport.map((x) => [x.name, x.category]), [["抖音", "影音"]]);
});

test("同步：新版不覆盖手动分类，同版本回填未分类，新增自动分类", async () => {
  const { env, state } = mockEnv({ apps: [
    { name: "App", version: "1.0", category: "社交" },
    { name: "Old", version: "1.0", category: "" },
  ] });
  const r = await syncList(env, [
    { name: "App", version: "2.0", category: "游戏", downloadURL: "https://x/2.ipa" },
    { name: "Old", version: "1.0", category: "办公" },
    { name: "原神", version: "1.0", downloadURL: "https://x/g.ipa" },
  ]);
  assert.deepEqual([r.imported, r.updated], [1, 2]);
  const byName = Object.fromEntries(state.apps.map((a) => [a.name, a]));
  assert.equal(byName.App.category, "社交");
  assert.equal(byName.App.version, "2.0");
  assert.equal(byName.Old.category, "办公");
  assert.equal(byName["原神"].category, "游戏");
});

test("后台：分类清单/规则保存校验/批量设分类/筛选/一键自动分类", async () => {
  const { env, state } = mockEnv({ apps: [
    { name: "王者荣耀", category: "" },
    { name: "微信", category: "社交" },
    { name: "支付宝", category: "" },
    { name: "钉钉", category: "办公" },
  ] });
  // 清单：默认 5 类 + 未分类数
  let d = await (await handleApi(req("/api/categories"), env)).json();
  assert.deepEqual(new Set(d.categories.map((c) => c.name)),
    new Set(["游戏", "社交", "影音", "办公", "其他"]));
  assert.equal(d.uncategorized, 2);
  assert.match(d.rulesText, /游戏:/);
  // 规则格式错误中文提示
  let bad = await handleApi(req("/api/categories", "PUT", { rulesText: "游戏 王者" }), env);
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /格式不对/);
  // 筛选：未分类 / 指定分类
  d = await (await handleApi(req("/api/apps?category=__uncategorized__"), env)).json();
  assert.deepEqual(d.apps.map((a) => a.name), ["王者荣耀", "支付宝"]);
  d = await (await handleApi(req("/api/apps?category=" + encodeURIComponent("社交")), env)).json();
  assert.deepEqual(d.apps.map((a) => a.name), ["微信"]);
  // 批量设分类（含自定义），已是该分类不重复写
  d = await (await handleApi(req("/api/apps/batch-category", "POST",
    { ids: [2, 4], category: "社交" }), env)).json();
  assert.equal(d.updated, 1); // 微信已是社交，只写钉钉一条
  assert.equal(state.apps.find((a) => a.name === "钉钉").category, "社交");
  // 一键预览只统计不写库，执行只处理未分类
  d = await (await handleApi(req("/api/categories/auto-preview", "POST"), env)).json();
  assert.equal(d.total, 2);
  assert.equal(d.estimatedRows, 2);
  assert.deepEqual(Object.fromEntries(d.breakdown.map((b) => [b.category, b.count])),
    { "游戏": 1, "其他": 1 });
  assert.equal(state.apps[0].category, ""); // 预览没写
  d = await (await handleApi(req("/api/categories/auto-apply", "POST"), env)).json();
  assert.equal(d.updated, 2);
  assert.equal(state.apps.find((a) => a.name === "王者荣耀").category, "游戏");
  assert.equal(state.apps.find((a) => a.name === "支付宝").category, "其他");
  assert.equal(state.apps.find((a) => a.name === "微信").category, "社交"); // 已有不覆盖
  // 未登录分类接口 401
  const noAuth = await handleApi(new Request("https://x/api/categories"), env);
  assert.equal(noAuth.status, 401);
});

test("手动新增未选分类自动分类，选了分类按选的", async () => {
  const { env, state } = mockEnv();
  await handleApi(req("/api/apps", "POST", { name: "抖音", version: "1.0" }), env);
  await handleApi(req("/api/apps", "POST", { name: "某应用", version: "1.0", category: "办公" }), env);
  assert.deepEqual(state.apps.map((a) => a.category), ["影音", "办公"]);
});

// ---- 两端点输出 ----
const cacheStore = new Map();
globalThis.caches = { default: {
  async match(r) { const b = cacheStore.get(r.url); return b ? new Response(b) : undefined; },
  async put(r, res) { cacheStore.set(r.url, await res.text()); },
  async delete(r) { return cacheStore.delete(r.url); },
} };
beforeEach(async () => { cacheStore.clear(); await invalidateSourceCache(); });

test("两端点输出 category；eSign type 有分类时输出分类、无分类保持原值", async () => {
  const { env } = mockEnv({
    settings: { name: "源", identifier: "com.me.s" },
    apps: [
      { name: "有分类", type: 0, category: "游戏", versionDate: "2026-12-20",
        versionDescription: "更新说明第一行", downloadURL: "https://x/a.ipa" },
      { name: "无分类", type: "com.x.y", category: "", versionDate: "2026-12-19",
        versionDescription: "说明", downloadURL: "https://x/b.ipa" },
    ],
  });
  const esign = await (await handleSource(new Request("https://example.workers.dev/source.json"), env)).json();
  const byName = Object.fromEntries(esign.apps.map((a) => [a.name, a]));
  // 双端合并：category 为 AltStore 英文枚举，中文分类在 type/categoryName
  assert.deepEqual([byName["有分类"].type, byName["有分类"].category, byName["有分类"].categoryName],
    ["游戏", "games", "游戏"]);
  assert.deepEqual([byName["无分类"].type, byName["无分类"].category], ["com.x.y", "other"]);

  const alt = await (await handleAltStore(new Request("https://example.workers.dev/altstore.json"), env)).json();
  const altByName = Object.fromEntries(alt.apps.map((a) => [a.name, a]));
  assert.equal(altByName["有分类"].category, "games"); // AltStore 只认英文枚举
  assert.equal(altByName["有分类"].subtitle, "更新说明第一行"); // subtitle 不被分类污染
  assert.equal(altByName["无分类"].category, "other");
});
