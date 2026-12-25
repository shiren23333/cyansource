// AltStore/SideStore/Feather 端点 + bundleIdentifier 全链路测试
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  handleSource, handleAltStore, invalidateSourceCache,
  resolveBundleIdentifier, placeholderBundleId, isBundleIdLike, normalizeTint,
} from "../src/source.js";
import { normalizeApp } from "../src/normalize.js";
import { APP_FIELDS, appValues } from "../src/sync.js";

const NOW = Date.parse("2026-12-24T00:00:00Z");
const appRow = (over) => ({
  id: 1, name: "App", type: "", version: "1.0", versionDate: "2026-12-20",
  versionDescription: "更新说明", lock: 0, downloadURL: "https://x/a.ipa",
  isLanZouCloud: 0, iconURL: "https://x/icon.png", tintColor: "#FF8800", size: 100,
  bundleIdentifier: "", ...over,
});

function mockEnv({ settings = {}, apps = [appRow({})], udidRow = null } = {}) {
  const state = { appsQueries: 0, settings, apps };
  const env = {
    DB: {
      prepare(sql) {
        const stmt = {
          sql, args: [],
          bind(...a) { stmt.args = a; return stmt; },
          async all() {
            if (sql.includes("FROM settings"))
              return { results: Object.entries(state.settings).map(([key, value]) => ({ key, value })) };
            if (sql.includes("FROM apps")) { state.appsQueries++; return { results: state.apps }; }
            return { results: [] };
          },
          async first() {
            if (sql.includes("FROM udids"))
              return udidRow ?? { blocked: 0, reason: "", ips: 0, last_ts: Math.floor(Date.now() / 1000) };
            if (sql.includes("COUNT(*)") && sql.includes("ip_seen")) return { c: udidRow?.ips || 0 };
            if (sql.includes("FROM ip_seen")) return udidRow ? { ts: Math.floor(Date.now() / 1000) } : null;
            return null;
          },
          async run() { return { meta: {} }; },
        };
        return stmt;
      },
      async batch() {},
    },
  };
  return { env, state };
}

const cacheStore = new Map();
globalThis.caches = {
  default: {
    async match(req) {
      const body = cacheStore.get(req.url);
      return body ? new Response(body, { headers: { "content-type": "application/json" } }) : undefined;
    },
    async put(req, res) { cacheStore.set(req.url, await res.text()); },
    async delete(req) { return cacheStore.delete(req.url); },
  },
};

beforeEach(async () => {
  cacheStore.clear();
  await invalidateSourceCache();
});

const pullAlt = (env, qs = "", now = NOW) =>
  handleAltStore(new Request(`https://example.workers.dev/altstore.json${qs}`), env, { now });
const pullEsign = (env, qs = "", now = NOW) =>
  handleSource(new Request(`https://example.workers.dev/source.json${qs}`), env, { now });

test("altstore 结构：顶层品牌字段 + apps/versions 标准形状", async () => {
  const { env } = mockEnv({
    settings: {
      name: "我的源", identifier: "com.me.source", subtitle: "副标题",
      description: "源简介", website: "https://me.example", tintColor: "#123abc",
    },
    apps: [appRow({ bundleIdentifier: "com.real.app" })],
  });
  const r = await pullAlt(env);
  assert.equal(r.status, 200);
  const b = await r.json();
  assert.deepEqual(Object.keys(b),
    ["name", "message", "identifier", "sourceURL", "sourceicon", "payURL", "unlockURL",
     "subtitle", "description", "iconURL", "website", "tintColor", "featuredApps", "apps"]);
  assert.equal(b.name, "我的源");
  assert.equal(b.identifier, "com.me.source");
  assert.equal(b.subtitle, "副标题");
  assert.equal(b.description, "源简介");
  assert.equal(b.iconURL, "https://example.workers.dev/sourceicon.jpg");
  assert.equal(b.website, "https://me.example/");
  assert.equal(b.tintColor, "123ABC"); // 剥 # 并大写
  assert.deepEqual(Object.keys(b.apps[0]),
    ["name", "type", "category", "categoryName", "version", "versionDate", "versionDescription",
     "lock", "downloadURL", "isLanZouCloud", "iconURL", "tintColor", "size", "pinned",
     "bundleIdentifier", "developerName", "subtitle", "localizedDescription", "versions", "appPermissions"]);
  assert.equal(b.apps[0].bundleIdentifier, "com.real.app");
  assert.equal(b.apps[0].developerName, "我的源");
  assert.equal(b.apps[0].tintColor, "FF8800");
  assert.deepEqual(b.apps[0].versions, [{
    version: "1.0", date: "2026-12-20", downloadURL: "https://x/a.ipa",
    size: 100, localizedDescription: "更新说明",
  }]);
});

test("品牌字段未填时给默认：subtitle 取公告首行、tintColor 自有色、website 本站", async () => {
  const { env } = mockEnv({
    settings: { name: "源", identifier: "com.me.s", message: "欢迎使用\n本机 UDID：{udid}" },
  });
  const b = await (await pullAlt(env)).json();
  assert.equal(b.subtitle, "欢迎使用");
  assert.equal(b.description, "欢迎使用");
  assert.equal(b.tintColor, "14B8A6");
  assert.equal(b.website, "https://example.workers.dev");
});

test("bundleIdentifier 兜底：真实 > type 形似 > 稳定占位（不写库）", async () => {
  assert.equal(resolveBundleIdentifier({ bundleIdentifier: "com.a.b", type: "com.c.d", name: "X" }, "com.me.s"), "com.a.b");
  assert.equal(resolveBundleIdentifier({ bundleIdentifier: "", type: "com.c.d", name: "X" }, "com.me.s"), "com.c.d");
  assert.equal(resolveBundleIdentifier({ bundleIdentifier: "", type: "工具", name: "X" }, "com.me.s"),
    placeholderBundleId("X", "com.me.s"));
  // 占位稳定且形似 bundle id；源标识非法时回退默认前缀
  assert.equal(placeholderBundleId("微信", "com.me.s"), placeholderBundleId("微信", "com.me.s"));
  assert.ok(isBundleIdLike(placeholderBundleId("微信", "")));
  assert.ok(placeholderBundleId("微信", "bad identifier").startsWith("com.example.source.app"));
  assert.notEqual(placeholderBundleId("A", "com.me.s"), placeholderBundleId("B", "com.me.s"));

  const { env, state } = mockEnv({
    settings: { identifier: "com.me.s" },
    apps: [appRow({ name: "无包名", type: "工具" })],
  });
  const b = await (await pullAlt(env)).json();
  assert.equal(b.apps[0].bundleIdentifier, placeholderBundleId("无包名", "com.me.s"));
  assert.equal(state.apps[0].bundleIdentifier, ""); // 占位不写回
});

test("两端点共用校验：私密无密钥/错密钥均 403，正确密钥均可拉", async () => {
  const { env } = mockEnv({ settings: { sourceKey: "secret-key", identifier: "com.me.s" } });
  assert.equal((await pullEsign(env, "?key=secret-key")).status, 200); // 暖缓存
  assert.equal((await pullEsign(env)).status, 403);
  assert.equal((await pullAlt(env)).status, 403);
  assert.equal((await pullAlt(env, "?key=wrong")).status, 403);
  assert.equal((await pullAlt(env, "?key=secret-key")).status, 200);
});

test("两端点共用 UDID 拉黑：缓存热时仍 403", async () => {
  const { env } = mockEnv({ settings: { identifier: "com.me.s" } });
  assert.equal((await pullAlt(env)).status, 200);
  const blocked = mockEnv({
    settings: { identifier: "com.me.s" },
    udidRow: { blocked: 1, reason: "手动封禁", ips: 0, last_ts: Math.floor(Date.now() / 1000) },
  });
  assert.equal((await pullAlt(blocked.env, "?udid=BAD")).status, 403);
  assert.equal((await pullEsign(blocked.env, "?udid=BAD")).status, 403);
});

test("两端点共享缓存：先拉 eSign 再拉 AltStore 不重复查 apps 表", async () => {
  const { env, state } = mockEnv({ settings: { identifier: "com.me.s", name: "源" } });
  const r1 = await pullEsign(env);
  assert.equal(r1.headers.get("x-source-cache"), "miss");
  const r2 = await pullAlt(env);
  assert.equal(r2.headers.get("x-source-cache"), "hit");
  assert.equal(state.appsQueries, 1);
  const r3 = await pullAlt(env);
  assert.equal(r3.headers.get("x-source-cache"), "hit");
  assert.equal(state.appsQueries, 1);
});

test("源标识变更后 AltStore 占位随之重建（brand 变化不吃旧缓存）", async () => {
  const { env, state } = mockEnv({
    settings: { identifier: "com.old.s", name: "源" },
    apps: [appRow({ name: "无包名" })],
  });
  const b1 = await (await pullAlt(env)).json();
  assert.ok(b1.apps[0].bundleIdentifier.startsWith("com.old.s.app"));
  state.settings = { ...state.settings, identifier: "com.new.s" };
  const b2 = await (await pullAlt(env)).json();
  assert.ok(b2.apps[0].bundleIdentifier.startsWith("com.new.s.app"));
});

test("normalize 别名保留 bundleIdentifier；APP_FIELDS/appValues 全链路", () => {
  assert.equal(normalizeApp({ name: "A", bundleIdentifier: "com.a.b" }).bundleIdentifier, "com.a.b");
  assert.equal(normalizeApp({ name: "A", bundleId: "com.a.c" }).bundleIdentifier, "com.a.c");
  assert.equal(normalizeApp({ name: "A", packageId: "com.a.d" }).bundleIdentifier, "com.a.d");
  // AltStore 抓取形状：versions[] + bundleIdentifier
  const alt = normalizeApp({
    name: "A", bundleIdentifier: "com.alt.app", iconURL: "https://x/i.png",
    versions: [{ version: "2.0", date: "2026-12-01", downloadURL: "https://x/a.ipa", size: 5 }],
  });
  assert.equal(alt.bundleIdentifier, "com.alt.app");
  assert.equal(alt.version, "2.0");
  assert.ok(APP_FIELDS.includes("bundleIdentifier"));
  const vals = appValues({ name: "A", bundleIdentifier: "com.a.b" });
  assert.equal(vals[APP_FIELDS.indexOf("bundleIdentifier")], "com.a.b");
  assert.equal(appValues({ name: "A" })[APP_FIELDS.indexOf("bundleIdentifier")], "");
});

test("normalizeTint：剥 #、非法回退", () => {
  assert.equal(normalizeTint("#14b8a6"), "14B8A6");
  assert.equal(normalizeTint("FF8800"), "FF8800");
  assert.equal(normalizeTint("red"), "14B8A6");
  assert.equal(normalizeTint(""), "14B8A6");
});

test("AltStore 严格解码清洗：坏链接跳过、中文链接编码、非法日期/小数 size/中文分类修正", async () => {
  const { env } = mockEnv({
    settings: { identifier: "com.me.s", name: "源", website: "不是链接" },
    apps: [
      appRow({ id: 1, name: "空链接", downloadURL: "" }),
      appRow({ id: 2, name: "中文", downloadURL: "https://x/应用 包.ipa", iconURL: "坏图标",
        versionDate: "2026-13-45", size: 12.5, category: "游戏" }),
      appRow({ id: 3, name: null, versionDate: "2026/12/01", size: -5, category: "影音" }),
      appRow({ id: 4, name: "同包旧版", bundleIdentifier: "com.dup.app", version: "1.0", versionDate: "2026-12-01" }),
      appRow({ id: 5, name: "同包新版", bundleIdentifier: "com.dup.app", version: "2.0", versionDate: "2026-12-20", pinned: 1 }),
    ],
  });
  const b = await (await pullAlt(env)).json();
  assert.equal(b.website, "https://example.workers.dev"); // 非法 website 回退本站
  const names = b.apps.map((a) => a.name);
  assert.ok(!names.includes("空链接")); // 无有效下载链接不进 AltStore 输出
  const zh = b.apps.find((a) => a.name === "中文");
  assert.equal(zh.versions[0].downloadURL, "https://x/%E5%BA%94%E7%94%A8%20%E5%8C%85.ipa");
  assert.equal(zh.iconURL, "https://example.workers.dev/sourceicon.jpg");
  assert.equal(zh.versions[0].date, "2000-01-01");
  assert.equal(zh.versions[0].size, 12);
  assert.equal(zh.category, "games");
  const unnamed = b.apps.find((a) => a.name === "未命名应用");
  assert.equal(unnamed.versions[0].date, "2026-12-01");
  assert.equal(unnamed.versions[0].size, 0);
  assert.equal(unnamed.category, "entertainment");
  // 同 bundleIdentifier 只留最新一条，featured 只含保留的置顶
  const dup = b.apps.filter((a) => a.bundleIdentifier === "com.dup.app");
  assert.equal(dup.length, 1);
  assert.equal(dup[0].versions[0].version, "2.0");
  assert.deepEqual(b.featuredApps, ["com.dup.app"]);
  // 全量字段类型核对（模拟 Swift Codable 严格解码）
  for (const a of b.apps) {
    assert.equal(typeof a.name, "string");
    assert.ok(/^https?:\/\//.test(a.iconURL));
    assert.ok(["developer","entertainment","games","lifestyle","other","photo-video","social","utilities"].includes(a.category));
    for (const v of a.versions) {
      assert.ok(/^https?:\/\//.test(v.downloadURL) && !v.downloadURL.includes(" "));
      assert.ok(Number.isInteger(v.size) && v.size >= 0);
      assert.ok(!Number.isNaN(Date.parse(v.date)));
    }
  }
});

test("双端兼容：两端点同一份合并格式，eSign 与 AltStore 字段齐全", async () => {
  const { env } = mockEnv({
    settings: { name: "我的源", identifier: "com.me.source", message: "公告 {appsCount}" },
    apps: [
      appRow({ id: 1, name: "游戏应用", category: "游戏", bundleIdentifier: "com.game.app", pinned: 1 }),
      appRow({ id: 2, name: "坏链接", downloadURL: "", versionDate: "2026-12-19" }),
    ],
  });
  const esign = await (await pullEsign(env)).json();
  const alt = await (await pullAlt(env)).json();
  // 顶层双字段并存，公告占位符照常替换
  for (const b of [esign, alt]) {
    assert.equal(b.message, "公告 2");
    assert.equal(b.sourceicon, "https://example.workers.dev/sourceicon.jpg");
    assert.equal(b.iconURL, "https://example.workers.dev/sourceicon.jpg");
    assert.ok("payURL" in b && "unlockURL" in b && "subtitle" in b && "website" in b);
    assert.deepEqual(b.featuredApps, ["com.game.app"]);
    assert.equal(b.apps.length, 1); // 无有效下载链接不进合并输出
    const a = b.apps[0];
    // eSign 字段
    assert.equal(a.type, "游戏"); // 中文分类保存在 type
    assert.equal(a.categoryName, "游戏");
    assert.equal(a.version, "1.0");
    assert.equal(a.downloadURL, "https://x/a.ipa");
    assert.equal(a.pinned, 1);
    // AltStore 字段（严格解码合法）
    assert.equal(a.category, "games");
    assert.equal(a.bundleIdentifier, "com.game.app");
    assert.equal(a.versions[0].downloadURL, "https://x/a.ipa");
    assert.ok(Number.isInteger(a.versions[0].size));
    assert.ok(a.appPermissions);
  }
  assert.deepEqual(esign.apps, alt.apps); // 两端点 apps 完全一致
});
