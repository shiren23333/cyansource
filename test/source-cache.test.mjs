// 源拉取缓存测试：命中不查 apps 表、校验不绕过、占位符、TTL、Cache API 兜底
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { handleSource, invalidateSourceCache, SOURCE_CACHE_TTL_MS } from "../src/source.js";

const NOW = Date.parse("2026-12-24T00:00:00Z");
const appRow = (over) => ({
  id: 1, name: "App", type: "", version: "1.0", versionDate: "2026-12-20",
  versionDescription: "", lock: 0, downloadURL: "https://x/a.ipa",
  isLanZouCloud: 0, iconURL: "", tintColor: "", size: 100, ...over,
});

function mockEnv({ settings = {}, apps = [appRow({}), appRow({ id: 2, name: "Old", versionDate: "2026-01-01" })], udidRow = null } = {}) {
  // 关掉长期未更新隐藏，本测试只看缓存（隐藏逻辑见 stale-hide.test.mjs）
  const state = { appsQueries: 0, settings: { hideStaleEnabled: "0", ...settings }, apps };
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

// mock Cache API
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

const pull = (env, qs = "", now = NOW) =>
  handleSource(new Request(`https://example.workers.dev/source.json${qs}`), env, { now });

test("第二次拉取命中缓存，不再查 apps 表，结构不变", async () => {
  const { env, state } = mockEnv({ settings: { name: "我的源", identifier: "com.x" } });
  const r1 = await pull(env);
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("x-source-cache"), "miss");
  const b1 = await r1.json();
  assert.deepEqual(Object.keys(b1), ["name", "message", "identifier", "sourceURL", "sourceicon", "payURL", "unlockURL", "subtitle", "description", "iconURL", "website", "tintColor", "featuredApps", "apps"]);
  assert.equal(b1.apps.length, 2);
  assert.equal(b1.apps[0].downloadURL, "https://x/a.ipa");
  assert.equal(state.appsQueries, 1);

  const r2 = await pull(env);
  assert.equal(r2.headers.get("x-source-cache"), "hit");
  assert.deepEqual(await r2.json(), b1);
  assert.equal(state.appsQueries, 1); // 没再查 apps 表
});

test("Cache API 跨 isolate 命中（新模块实例内存为空）", async () => {
  const { env, state } = mockEnv();
  await pull(env);
  assert.equal(state.appsQueries, 1);
  const fresh = await import("../src/source.js?fresh=1");
  const r = await fresh.handleSource(
    new Request("https://example.workers.dev/source.json"), env, { now: NOW + 1000 });
  assert.equal(r.headers.get("x-source-cache"), "hit");
  assert.equal(state.appsQueries, 1);
});

test("私密源：缓存热时无密钥/错密钥仍 403，正确密钥可拉", async () => {
  const { env } = mockEnv({ settings: { sourceKey: "secret-key" } });
  assert.equal((await pull(env, "?key=secret-key")).status, 200); // 先暖缓存
  assert.equal((await pull(env)).status, 403);
  assert.equal((await pull(env, "?key=wrong")).status, 403);
  const ok = await pull(env, "?key=secret-key");
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("x-source-cache"), "hit");
});

test("拉黑 UDID：缓存热时仍 403", async () => {
  const { env } = mockEnv();
  assert.equal((await pull(env)).status, 200); // 暖缓存
  const blocked = mockEnv({ udidRow: { blocked: 1, reason: "手动封禁", ips: 0, last_ts: Math.floor(Date.now() / 1000) } });
  const r = await pull(blocked.env, "?udid=BAD-UDID");
  assert.equal(r.status, 403);
  assert.match((await r.json()).error, /已拉黑/);
});

test("公告占位符与设置每次最新，apps 走缓存", async () => {
  const { env, state } = mockEnv({
    settings: { name: "旧名", message: "设备{udid} 共{appsCount} 新{newCount} 更新{updatedCount} {refresh}", refreshTime: "2026-12-24T00:00:00Z" },
  });
  const b1 = await (await pull(env, "?udid=ABC")).json();
  assert.equal(b1.message, "设备ABC 共2 新1 更新1 2026-12-24T00:00:00Z");
  state.settings = { ...state.settings, name: "新名", message: "你好{udid}" };
  const r2 = await pull(env, "?udid=XYZ");
  assert.equal(r2.headers.get("x-source-cache"), "hit");
  const b2 = await r2.json();
  assert.equal(b2.name, "新名");
  assert.equal(b2.message, "你好XYZ");
  assert.equal(state.appsQueries, 1);
});

test("TTL 过期后重新查 apps 表；主动失效立即重查", async () => {
  const { env, state } = mockEnv();
  await pull(env);
  await pull(env, "", NOW + SOURCE_CACHE_TTL_MS - 1000);
  assert.equal(state.appsQueries, 1);
  const r = await pull(env, "", NOW + SOURCE_CACHE_TTL_MS + 1000);
  assert.equal(r.headers.get("x-source-cache"), "miss");
  assert.equal(state.appsQueries, 2);
  await invalidateSourceCache();
  await pull(env, "", NOW + SOURCE_CACHE_TTL_MS + 2000);
  assert.equal(state.appsQueries, 3);
});

test("Cache API 抛错时拉源不受影响（内存层兜底）", async () => {
  const orig = globalThis.caches;
  globalThis.caches = { default: {
    async match() { throw new Error("cache unavailable"); },
    async put() { throw new Error("cache unavailable"); },
    async delete() { throw new Error("cache unavailable"); },
  } };
  try {
    await invalidateSourceCache();
    const { env, state } = mockEnv();
    assert.equal((await pull(env)).status, 200);
    const r2 = await pull(env);
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get("x-source-cache"), "hit"); // 内存层命中
    assert.equal(state.appsQueries, 1);
  } finally {
    globalThis.caches = orig;
    await invalidateSourceCache();
  }
});
