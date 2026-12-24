// 抓取导入加入自动同步列表（去重/满 50）+ 同步分批
import { test } from "node:test";
import assert from "node:assert/strict";
import { addSyncUrl, runSync, SYNC_CHUNK_SIZE } from "../src/sync.js";
import { handleApi } from "../src/admin.js";

function mockEnv({ settings = {}, apps = [] } = {}) {
  const state = {
    apps: apps.map((a) => ({ ...a })),
    settings: new Map(Object.entries({ passwordHash: "x", ...settings })),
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
            if (sql.includes("FROM apps")) return { results: state.apps };
            return { results: [] };
          },
          async first() {
            if (sql.includes("FROM sessions"))
              return stmt.args[0] === "abc" ? { expires: Date.now() + 3600e3, remember: 1 } : null;
            return null;
          },
          async run() {
            if (sql.startsWith("INSERT INTO settings"))
              state.settings.set(stmt.args[0], String(stmt.args[1]));
            if (sql.startsWith("INSERT INTO apps")) {
              const fields = sql.match(/\(([^)]+)\)/)[1].split(",");
              const row = { id: state.apps.length + 1 };
              fields.forEach((f, i) => { row[f] = stmt.args[i]; });
              state.apps.push(row);
              return { meta: { last_row_id: row.id, changes: 1 } };
            }
            return { meta: { changes: 1 } };
          },
        };
        return stmt;
      },
      async batch(stmts) { for (const s of stmts) await s.run(); },
    },
  };
  return { env, state };
}
const settingsObj = (state) => Object.fromEntries(state.settings);
const req = (path, body) => new Request("https://x" + path, {
  method: "POST", headers: { cookie: "session=abc", "content-type": "application/json" },
  body: JSON.stringify(body),
});
async function withMockFetch(handler, fn) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => handler(String(url), opts);
  try { return await fn(); } finally { globalThis.fetch = real; }
}
const sourceFetch = async () => Response.json({
  apps: [{ name: "导入应用", version: "1.0", downloadURL: "https://x/a.ipa" }],
});

test("addSyncUrl：加入、去重、满 50 不加且不动开关", async () => {
  const { env, state } = mockEnv({ settings: { syncEnabled: "0" } });
  let r = await addSyncUrl(env, settingsObj(state), "https://a.example.com/s.json");
  assert.deepEqual(r, { status: "added", count: 1 });
  r = await addSyncUrl(env, settingsObj(state), "https://a.example.com/s.json");
  assert.deepEqual(r, { status: "exists", count: 1 });
  // 填满 50 个后再加 -> full，列表不变
  const fifty = Array.from({ length: 50 }, (_, i) => `https://x${i}.example.com/s.json`);
  state.settings.set("syncUrls", fifty.join("\n"));
  r = await addSyncUrl(env, settingsObj(state), "https://new.example.com/s.json");
  assert.deepEqual(r, { status: "full", count: 50 });
  assert.equal(state.settings.get("syncUrls").split("\n").length, 50);
  assert.equal(state.settings.get("syncEnabled"), "0"); // 开关未被打开
});

test("抓取导入勾选加入同步：成功加入、重复提示已存在、不勾选不加入", async () => {
  const { env, state } = mockEnv({ settings: { syncEnabled: "1" } });
  await withMockFetch(sourceFetch, async () => {
    let d = await (await handleApi(req("/api/apps/import-url",
      { url: "https://a.example.com/s.json", addToSync: true }), env)).json();
    assert.equal(d.ok, true);
    assert.deepEqual(d.syncList, { status: "added", count: 1 });
    assert.equal(state.settings.get("syncUrls"), "https://a.example.com/s.json");
    assert.equal(state.settings.get("syncEnabled"), "1"); // 开关保持原状
    d = await (await handleApi(req("/api/apps/import-url",
      { url: "https://a.example.com/s.json", addToSync: true }), env)).json();
    assert.deepEqual(d.syncList, { status: "exists", count: 1 });
    d = await (await handleApi(req("/api/apps/import-url",
      { url: "https://b.example.com/s.json" }), env)).json();
    assert.equal(d.syncList, null);
    assert.equal(state.settings.get("syncUrls"), "https://a.example.com/s.json");
  });
});

test("抓取导入时同步列表已满：导入成功、提示满额", async () => {
  const fifty = Array.from({ length: 50 }, (_, i) => `https://x${i}.example.com/s.json`);
  const { env, state } = mockEnv({ settings: { syncUrls: fifty.join("\n") } });
  await withMockFetch(sourceFetch, async () => {
    const r = await handleApi(req("/api/apps/import-url",
      { url: "https://new.example.com/s.json", addToSync: true }), env);
    assert.equal(r.status, 200);
    const d = await r.json();
    assert.equal(d.ok, true);
    assert.deepEqual(d.syncList, { status: "full", count: 50 });
    assert.equal(state.apps.length, 1); // 导入本身成功
  });
});

test("runSync 分批：offset/limit 推进、done 与 lastSyncAt 只在最后一批", async () => {
  const urls = Array.from({ length: 12 }, (_, i) => `https://x${i}.example.com/s.json`);
  const { env, state } = mockEnv();
  await withMockFetch(async (url) => {
    const n = url.match(/x(\d+)\./)[1];
    return Response.json({ apps: [{ name: `App${n}`, version: "1.0", downloadURL: "https://x/a.ipa" }] });
  }, async () => {
    let offset = 0, batches = 0;
    while (true) {
      const r = await runSync(env, urls, { offset, limit: SYNC_CHUNK_SIZE });
      batches++;
      assert.equal(r.totalSources, 12);
      assert.ok(r.sources.length <= SYNC_CHUNK_SIZE);
      if (!r.done) assert.equal(state.settings.has("lastSyncAt"), false);
      offset = r.nextOffset;
      if (r.done) break;
    }
    assert.equal(batches, 3); // 5+5+2
    assert.equal(state.apps.length, 12);
    assert.ok(state.settings.get("lastSyncAt"));
  });
});
