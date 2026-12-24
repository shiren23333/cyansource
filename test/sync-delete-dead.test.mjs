// 同步确认失效删除：dead 且源里仍是同一链接才删；换链接/新版本更新保留；
// 缺席/unknown/未检测不删；开关关不删；源失败不删；同名多行只删确认行；结果计数。
import { test } from "node:test";
import assert from "node:assert/strict";
import { syncList, runSync, resolveSyncDeleteDead } from "../src/sync.js";
import { handleApi } from "../src/admin.js";
import { checkAppsLinks } from "../src/linkcheck.js";

// mock D1：内存 apps/settings，强制单条 SQL 绑定变量 ≤100（D1 上限教训）
function mockEnv({ apps = [], settings = {} } = {}) {
  const state = {
    apps: apps.map((a, i) => ({ id: i + 1, type: "", version: "1.0", versionDate: "2026-12-01",
      versionDescription: "", lock: 0, downloadURL: "", isLanZouCloud: 0, iconURL: "",
      tintColor: "", size: 0, bundleIdentifier: "", category: "其他",
      linkStatus: "", linkCheckedAt: "", linkError: "", ...a })),
    settings: new Map(Object.entries({ passwordHash: "x", ...settings })),
  };
  const env = { DB: {
    prepare(sql) {
      const stmt = { sql, args: [],
        bind(...a) {
          if (a.length > 100) throw new Error("too many SQL variables");
          stmt.args = a; return stmt;
        },
        async all() {
          if (sql.includes("FROM settings"))
            return { results: [...state.settings].map(([key, value]) => ({ key, value })) };
          if (sql.includes("SELECT id FROM apps WHERE linkStatus='dead'"))
            return { results: state.apps.filter((a) => a.linkStatus === "dead")
              .slice(0, stmt.args[0]).map((a) => ({ id: a.id })) };
          if (sql.includes("ORDER BY linkCheckedAt")) {
            let rows = [...state.apps];
            if (sql.includes("<> 'dead'")) rows = rows.filter((a) => a.linkStatus !== "dead");
            return { results: rows
              .sort((x, y) => String(x.linkCheckedAt).localeCompare(String(y.linkCheckedAt)) || x.id - y.id)
              .slice(0, stmt.args[0]) };
          }
          if (sql.includes("FROM apps")) return { results: state.apps };
          return { results: [] };
        },
        async first() {
          if (sql.includes("FROM sessions"))
            return stmt.args[0] === "abc" ? { expires: Date.now() + 3600e3, remember: 1 } : null;
          if (sql.includes("SUM(CASE WHEN linkStatus")) {
            const c = (f) => state.apps.filter(f).length;
            return { total: state.apps.length, dead: c((a) => a.linkStatus === "dead"),
              ok: c((a) => a.linkStatus === "ok"), unknown: c((a) => a.linkStatus === "unknown"),
              unchecked: c((a) => !a.linkStatus) };
          }
          return null;
        },
        async run() {
          const a = stmt.args;
          if (sql.startsWith("INSERT INTO settings")) { state.settings.set(a[0], String(a[1])); return { meta: {} }; }
          if (sql.startsWith("INSERT INTO apps")) {
            const fields = sql.match(/\(([^)]+)\)/)[1].split(",");
            const row = { id: Math.max(0, ...state.apps.map((x) => x.id)) + 1,
              linkStatus: "", linkCheckedAt: "", linkError: "" };
            fields.forEach((f, i) => { row[f] = a[i]; });
            state.apps.push(row);
            return { meta: { last_row_id: row.id, changes: 1 } };
          }
          if (sql.startsWith("DELETE FROM apps")) {
            const before = state.apps.length;
            state.apps = state.apps.filter((row) =>
              !(a.includes(row.id) && (!sql.includes("linkStatus='dead'") || row.linkStatus === "dead")));
            return { meta: { changes: before - state.apps.length } };
          }
          if (sql.startsWith("UPDATE apps SET linkStatus=?")) {
            const row = state.apps.find((x) => x.id === a[6] && x.downloadURL === a[7]
              && (x.iconURL || "") === a[8]);
            if (row) { row.linkStatus = a[0]; row.linkCheckedAt = a[1]; row.linkError = a[2];
              row.iconStatus = a[3]; row.iconCheckedAt = a[4]; row.iconError = a[5]; }
            return { meta: { changes: row ? 1 : 0 } };
          }
          if (sql.startsWith("UPDATE apps SET")) {
            const setPart = sql.slice("UPDATE apps SET ".length, sql.indexOf(" WHERE"));
            const row = sql.includes("WHERE name=?")
              ? state.apps.find((x) => x.name === a.at(-1))
              : state.apps.find((x) => x.id === a.at(-1));
            if (row) {
              let i = 0;
              for (const part of setPart.split(",")) {
                const [f, v] = part.split("=").map((x) => x.trim());
                row[f] = v === "?" ? a[i++] : v.replace(/^'|'$/g, "");
              }
            }
            return { meta: { changes: row ? 1 : 0 } };
          }
          return { meta: {} };
        },
      };
      return stmt;
    },
    async batch(stmts) { for (const s of stmts) await s.run(); },
  } };
  return { env, state };
}
const dead = { linkStatus: "dead", linkCheckedAt: "2026-12-20T00:00:00Z", linkError: "HTTP 404" };
const names = (state) => state.apps.map((a) => a.name);

test("同链接确认仍失效删除；结果计数；源内重复条目不重新插入", async () => {
  const { env, state } = mockEnv({ apps: [
    { name: "失效应用", version: "1.0", downloadURL: "https://x/dead.ipa", ...dead },
    { name: "正常应用", version: "1.0", downloadURL: "https://x/ok.ipa", linkStatus: "ok" },
  ] });
  const item = { name: "失效应用", version: "1.0", downloadURL: "https://x/dead.ipa" };
  const r = await syncList(env, [item, { ...item },
    { name: "正常应用", version: "1.0", downloadURL: "https://x/ok.ipa" }]);
  assert.deepEqual([r.imported, r.updated, r.deleted], [0, 0, 1]);
  assert.deepEqual(names(state), ["正常应用"]);
});

test("无链接 dead 且源里也无链接：删除", async () => {
  const { env, state } = mockEnv({ apps: [
    { name: "无链接", version: "1.0", downloadURL: "", linkStatus: "dead", linkError: "无下载链接" },
  ] });
  const r = await syncList(env, [{ name: "无链接", version: "1.0", downloadURL: "" }]);
  assert.equal(r.deleted, 1);
  assert.equal(state.apps.length, 0);
});

test("换新链接（同版本）更新保留并重置检测；新版本同链接更新保留不删", async () => {
  const { env, state } = mockEnv({ apps: [
    { name: "换链接", version: "1.0", downloadURL: "https://x/dead.ipa", ...dead },
    { name: "新版本", version: "1.0", downloadURL: "https://x/dead2.ipa", ...dead },
  ] });
  const r = await syncList(env, [
    { name: "换链接", version: "1.0", downloadURL: "https://x/new.ipa" },
    { name: "新版本", version: "2.0", downloadURL: "https://x/dead2.ipa" },
  ]);
  assert.deepEqual([r.updated, r.deleted], [2, 0]);
  const byName = Object.fromEntries(state.apps.map((a) => [a.name, a]));
  assert.equal(byName["换链接"].downloadURL, "https://x/new.ipa");
  assert.deepEqual([byName["换链接"].linkStatus, byName["换链接"].linkError], ["", ""]);
  assert.equal(byName["新版本"].version, "2.0");
  assert.equal(byName["新版本"].linkStatus, "dead"); // 链接没换，结论保留，下次同版本同步再确认删除
  // 下一次同步同版本同链接 → 删除
  const r2 = await syncList(env, [{ name: "新版本", version: "2.0", downloadURL: "https://x/dead2.ipa" }]);
  assert.equal(r2.deleted, 1);
  assert.deepEqual(names(state), ["换链接"]);
});

test("缺席保留、unknown/未检测/ok 永不删", async () => {
  const { env, state } = mockEnv({ apps: [
    { name: "缺席失效", version: "1.0", downloadURL: "https://x/dead.ipa", ...dead },
    { name: "未知", version: "1.0", downloadURL: "https://x/u.ipa", linkStatus: "unknown" },
    { name: "未检测", version: "1.0", downloadURL: "https://x/n.ipa", linkStatus: "" },
    { name: "正常", version: "1.0", downloadURL: "https://x/ok.ipa", linkStatus: "ok" },
  ] });
  const r = await syncList(env, [
    { name: "未知", version: "1.0", downloadURL: "https://x/u.ipa" },
    { name: "未检测", version: "1.0", downloadURL: "https://x/n.ipa" },
    { name: "正常", version: "1.0", downloadURL: "https://x/ok.ipa" },
    { name: "新应用", version: "1.0", downloadURL: "https://x/new.ipa" },
  ]);
  assert.deepEqual([r.imported, r.deleted], [1, 0]);
  assert.equal(state.apps.length, 5);
  assert.ok(names(state).includes("缺席失效"));
});

test("开关关不删；默认开", async () => {
  assert.equal(resolveSyncDeleteDead({}), true);
  assert.equal(resolveSyncDeleteDead(null), true);
  assert.equal(resolveSyncDeleteDead({ syncDeleteDeadEnabled: "0" }), false);
  assert.equal(resolveSyncDeleteDead({ syncDeleteDeadEnabled: "1" }), true);
  const { env, state } = mockEnv({
    settings: { syncDeleteDeadEnabled: "0" },
    apps: [{ name: "失效应用", version: "1.0", downloadURL: "https://x/dead.ipa", ...dead }],
  });
  const r = await syncList(env, [{ name: "失效应用", version: "1.0", downloadURL: "https://x/dead.ipa" }]);
  assert.equal(r.deleted, 0);
  assert.equal(state.apps.length, 1);
});

test("同名多行只删被确认的那一行", async () => {
  const { env, state } = mockEnv({ apps: [
    { name: "多行", version: "2.0", downloadURL: "https://x/dead.ipa", ...dead },
    { name: "多行", version: "1.0", downloadURL: "https://x/old.ipa", linkStatus: "ok" },
    { name: "多行乙", version: "2.0", downloadURL: "https://x/ok2.ipa", linkStatus: "ok" },
    { name: "多行乙", version: "1.0", downloadURL: "https://x/dead-old.ipa", ...dead },
  ] });
  const r = await syncList(env, [
    { name: "多行", version: "2.0", downloadURL: "https://x/dead.ipa" },
    { name: "多行乙", version: "1.0", downloadURL: "https://x/dead-old.ipa" },
  ]);
  assert.equal(r.deleted, 2);
  assert.deepEqual(state.apps.map((a) => [a.name, a.version]),
    [["多行", "1.0"], ["多行乙", "2.0"]]);
});

test("源抓取失败不删任何东西；成功源删除计数进结果与日志", async () => {
  const { env, state } = mockEnv({ apps: [
    { name: "失效应用", version: "1.0", downloadURL: "https://x/dead.ipa", ...dead },
  ] });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("boom", { status: 500 });
  try {
    const r = await runSync(env, ["https://bad.example.com/s.json"]);
    assert.ok(r.sources[0].error);
    assert.equal(r.deleted, 0);
    assert.equal(state.apps.length, 1);
  } finally { globalThis.fetch = realFetch; }

  globalThis.fetch = async () => Response.json({ apps: [
    { name: "失效应用", version: "1.0", downloadURL: "https://x/dead.ipa" }] });
  try {
    const r = await runSync(env, ["https://a.example.com/s.json"]);
    assert.deepEqual([r.deleted, r.sources[0].deleted], [1, 1]);
    assert.equal(state.apps.length, 0);
    const logged = JSON.parse(state.settings.get("lastSyncResult"));
    assert.equal(logged.deleted, 1);
    assert.equal(logged.sources[0].deleted, 1);
  } finally { globalThis.fetch = realFetch; }
});

test("后台开关：默认开、设置接口读写、直链接口返回状态", async () => {
  const { env, state } = mockEnv();
  const req = (path, method = "GET", body) => new Request("https://x" + path, {
    method, headers: { cookie: "session=abc", "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let d = await (await handleApi(req("/api/settings"), env)).json();
  assert.equal(d.syncDeleteDeadEnabled, "1");
  d = await (await handleApi(req("/api/link-check"), env)).json();
  assert.equal(d.deleteDeadEnabled, true);
  await handleApi(req("/api/settings", "PUT", { syncDeleteDeadEnabled: "0" }), env);
  assert.equal(state.settings.get("syncDeleteDeadEnabled"), "0");
  d = await (await handleApi(req("/api/settings"), env)).json();
  assert.equal(d.syncDeleteDeadEnabled, "0");
  d = await (await handleApi(req("/api/link-check"), env)).json();
  assert.equal(d.deleteDeadEnabled, false);
});

test("大批删除分批不超变量上限", async () => {
  const apps = Array.from({ length: 173 }, (_, i) => ({
    name: "失效" + i, version: "1.0", downloadURL: `https://x/dead${i}.ipa`, ...dead,
  }));
  const { env, state } = mockEnv({ apps });
  const r = await syncList(env, apps.map((a) => (
    { name: a.name, version: a.version, downloadURL: a.downloadURL })));
  assert.equal(r.deleted, 173);
  assert.equal(state.apps.length, 0);
});

test("一键下架：只删 dead、分批推进、无失效返回 0、未登录 401", async () => {
  const apps = [
    ...Array.from({ length: 120 }, (_, i) => ({
      name: "失效" + i, downloadURL: `https://x/dead${i}.ipa`, ...dead })),
    { name: "未知", downloadURL: "https://x/u.ipa", linkStatus: "unknown" },
    { name: "未检测", downloadURL: "https://x/n.ipa", linkStatus: "" },
    { name: "正常", downloadURL: "https://x/ok.ipa", linkStatus: "ok" },
  ];
  const { env, state } = mockEnv({ apps });
  const req = (body) => new Request("https://x/api/link-check/delete-dead", {
    method: "POST", headers: { cookie: "session=abc", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  let deleted = 0, rounds = 0;
  while (true) {
    const d = await (await handleApi(req({ limit: 50 }), env)).json();
    deleted += d.deleted; rounds++;
    assert.equal(d.remaining, 120 - deleted);
    if (d.done) break;
    assert.ok(rounds < 10);
  }
  assert.equal(deleted, 120);
  assert.deepEqual(names(state), ["未知", "未检测", "正常"]);
  const again = await (await handleApi(req({ limit: 50 }), env)).json();
  assert.deepEqual([again.deleted, again.done], [0, true]);
  const unauth = await handleApi(new Request("https://x/api/link-check/delete-dead",
    { method: "POST", body: "{}" }), env);
  assert.equal(unauth.status, 401);
  assert.equal(state.apps.length, 3);
});

test("已知失效跳过检测：不发请求、不写库、计入 skippedDead；重置后照常检测", async () => {
  const { env, state } = mockEnv({ apps: [
    { name: "已知失效", downloadURL: "https://x/dead.ipa", ...dead },
    { name: "待检", downloadURL: "https://x/ok.ipa", linkStatus: "" },
  ] });
  const fetched = [];
  const fetchImpl = async (url) => { fetched.push(url); return { status: 200, body: { cancel: async () => {} } }; };
  const r = await checkAppsLinks(env, state.apps, { fetchImpl });
  assert.deepEqual([r.checked, r.ok, r.dead, r.skippedDead], [1, 1, 0, 1]);
  assert.deepEqual(fetched, ["https://x/ok.ipa"]); // dead 没发请求
  assert.equal(state.apps[0].linkCheckedAt, dead.linkCheckedAt); // 没写库
  assert.equal(state.apps[1].linkStatus, "ok");
  // 链接更新后状态重置为未检测 → 照常检测
  state.apps[0].linkStatus = ""; state.apps[0].downloadURL = "https://x/new.ipa";
  const r2 = await checkAppsLinks(env, [state.apps[0]], { fetchImpl });
  assert.deepEqual([r2.checked, r2.skippedDead], [1, 0]);
  assert.equal(state.apps[0].linkStatus, "ok");
});


test("检测本页/勾选接口跳过已知失效并返回 skippedDead", async () => {
  const { env, state } = mockEnv({ apps: [
    { name: "已知失效", downloadURL: "https://x/dead.ipa", ...dead },
    { name: "待检", downloadURL: "https://x/ok.ipa", linkStatus: "" },
  ] });
  const realFetch = globalThis.fetch;
  const fetched = [];
  globalThis.fetch = async (url) => { fetched.push(String(url));
    return { status: 200, body: { cancel: async () => {} } }; };
  try {
    const d = await (await handleApi(new Request("https://x/api/link-check", {
      method: "POST", headers: { cookie: "session=abc", "content-type": "application/json" },
      body: JSON.stringify({ ids: [1, 2] }),
    }), env)).json();
    assert.deepEqual([d.checked, d.skippedDead], [1, 1]);
    assert.deepEqual(fetched, ["https://x/ok.ipa"]);
    assert.equal(state.apps[0].linkCheckedAt, dead.linkCheckedAt);
  } finally { globalThis.fetch = realFetch; }
});
