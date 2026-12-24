// 源缓存兜底测试：D1 额度满/查库抛错时返回旧副本，密钥仍校验，后台额度错误中文提示
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { handleSource, handleAltStore, invalidateSourceCache, invalidateStaleSourceCache } from "../src/source.js";
import worker from "../src/index.js";

const NOW = Date.parse("2026-12-24T00:00:00Z");
const QUOTA_ERR = new Error("D1_ERROR: Your account has exceeded D1's free tier daily row read limit.");

function mockEnv({ settings = {} } = {}) {
  const state = { fail: false, settings: { hideStaleEnabled: "0", name: "我的源", ...settings } };
  const env = {
    DB: {
      prepare(sql) {
        const stmt = {
          bind() { return stmt; },
          async all() {
            if (state.fail) throw QUOTA_ERR;
            if (sql.includes("FROM settings"))
              return { results: Object.entries(state.settings).map(([key, value]) => ({ key, value })) };
            if (sql.includes("FROM apps"))
              return { results: [{ id: 1, name: "App", type: "", version: "1.0", versionDate: "2026-12-20",
                versionDescription: "", lock: 0, downloadURL: "https://x/a.ipa",
                isLanZouCloud: 0, iconURL: "", tintColor: "", size: 100 }] };
            return { results: [] };
          },
          async first() { if (state.fail) throw QUOTA_ERR; return null; },
          async run() { if (state.fail) throw QUOTA_ERR; return { meta: {} }; },
        };
        return stmt;
      },
      async batch() { if (state.fail) throw QUOTA_ERR; },
    },
    ASSETS: { fetch: async () => new Response("ok") },
  };
  return { env, state };
}

const cacheStore = new Map();
globalThis.caches = {
  default: {
    async match(req) {
      const body = cacheStore.get(req.url);
      return body ? new Response(body) : undefined;
    },
    async put(req, res) { cacheStore.set(req.url, await res.text()); },
    async delete(req) { return cacheStore.delete(req.url); },
  },
};

beforeEach(async () => {
  cacheStore.clear();
  await invalidateSourceCache();
  await invalidateStaleSourceCache();
});

const pull = (env, qs = "", alt = false) => (alt ? handleAltStore : handleSource)(
  new Request(`https://example.workers.dev/${alt ? "altstore" : "source"}.json${qs}`), env, { now: NOW });

test("查库抛错返回 stale 兜底，两种格式都能拉", async () => {
  const { env, state } = mockEnv();
  assert.equal((await pull(env)).status, 200); // 成功拉一次填充兜底副本
  state.fail = true;
  const r = await pull(env);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-source-cache"), "stale");
  const b = await r.json();
  assert.equal(b.name, "我的源");
  assert.equal(b.apps.length, 1);
  const ra = await pull(env, "", true);
  assert.equal(ra.status, 200);
  assert.equal(ra.headers.get("x-source-cache"), "stale");
  assert.equal((await ra.json()).apps.length, 1);
});

test("兜底时密钥仍校验：无/错密钥 403，正确密钥 200，副本不存明文", async () => {
  const { env, state } = mockEnv({ settings: { sourceKey: "secret-key" } });
  assert.equal((await pull(env, "?key=secret-key")).status, 200);
  for (const body of cacheStore.values()) assert.ok(!body.includes("secret-key"));
  state.fail = true;
  assert.equal((await pull(env)).status, 403);
  assert.equal((await pull(env, "?key=wrong")).status, 403);
  const ok = await pull(env, "?key=secret-key");
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("x-source-cache"), "stale");
});

test("无兜底副本时额度错误返回中文提示 503", async () => {
  const { env, state } = mockEnv();
  state.fail = true;
  const r = await pull(env);
  assert.equal(r.status, 503);
  assert.match((await r.json()).error, /额度已用完.*明天早上 8 点/);
});

test("正常路径不变：额度恢复后返回 miss/hit 而非 stale", async () => {
  const { env, state } = mockEnv();
  await pull(env);
  state.fail = true;
  assert.equal((await pull(env)).headers.get("x-source-cache"), "stale");
  state.fail = false;
  await invalidateSourceCache();
  const r = await pull(env);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-source-cache"), "miss");
});

test("后台接口额度满返回中文提示，不裸英文 D1_ERROR", async () => {
  const { env, state } = mockEnv();
  state.fail = true;
  const r = await worker.fetch(new Request("https://example.workers.dev/api/status"), env, {});
  assert.equal(r.status, 503);
  const b = await r.json();
  assert.match(b.error, /额度已用完.*明天早上 8 点/);
  assert.ok(!b.error.includes("D1_ERROR"));
});
