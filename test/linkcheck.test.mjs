// 直链失效检测测试：判定防误杀、批量/扫描接口、筛选、链接更换重置、cron 批次、
// 导出含状态但导入不信任、源输出不带检测字段；附自动分类 17326 条规模回归
// （原实现单条 UPDATE 绑 101 个变量超 D1 上限 100 导致 500，mock 里强制该上限）。
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { checkDownloadLink, checkAppsLinks } from "../src/linkcheck.js";
import { syncList, upsertList, importList } from "../src/sync.js";
import { handleApi } from "../src/admin.js";
import { handleSource, handleAltStore, invalidateSourceCache } from "../src/source.js";

// ---- mock D1（内存 apps/settings；强制 D1 单条 SQL 绑定变量 ≤100）----
function mockEnv({ apps = [], settings = {} } = {}) {
  const state = {
    apps: apps.map((a, i) => ({ id: i + 1, type: "", version: "1.0", versionDate: "",
      versionDescription: "", lock: 0, downloadURL: "", isLanZouCloud: 0, iconURL: "",
      tintColor: "", size: 0, bundleIdentifier: "", category: "",
      linkStatus: "", linkCheckedAt: "", linkError: "", ...a })),
    settings: new Map(Object.entries({ passwordHash: "x", ...settings })),
  };
  const filterApps = (sql, binds) => {
    let rows = [...state.apps];
    if (sql.includes("WHERE (name LIKE")) {
      const q = String(binds[0]).replaceAll("%", "");
      rows = rows.filter((a) => !q || [a.name, a.version, a.versionDescription, a.category]
        .some((v) => String(v ?? "").includes(q)));
      let bi = 4;
      if (sql.includes("(category='' OR category IS NULL) AND")) rows = rows.filter((a) => !a.category);
      else if (sql.includes("AND category=?")) { const v = binds[bi++]; rows = rows.filter((a) => a.category === v); }
      if (sql.includes("(linkStatus='' OR linkStatus IS NULL)")) rows = rows.filter((a) => !a.linkStatus);
      else if (sql.includes("AND linkStatus=?")) { const v = binds[bi++]; rows = rows.filter((a) => a.linkStatus === v); }
    }
    return rows;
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
          if (sql.includes("GROUP BY category")) {
            const m = new Map();
            for (const a of state.apps) m.set(a.category || "", (m.get(a.category || "") || 0) + 1);
            return { results: [...m].map(([category, c]) => ({ category, c })) };
          }
          if (sql.includes("SELECT id, name, versionDescription")) {
            let rows = state.apps.filter((a) => !a.category);
            if (sql.includes("LIMIT ?")) rows = rows.slice(0, stmt.args[0]);
            return { results: rows };
          }
          if (sql.includes("ORDER BY linkCheckedAt"))
            return { results: [...state.apps]
              .sort((x, y) => String(x.linkCheckedAt).localeCompare(String(y.linkCheckedAt)) || x.id - y.id)
              .slice(0, stmt.args[0]) };
          if (sql.includes("WHERE id IN"))
            return { results: state.apps.filter((a) => stmt.args.includes(a.id)) };
          if (sql.includes("WHERE id > ?"))
            return { results: state.apps.filter((a) => a.id > stmt.args[0]).slice(0, stmt.args[1]) };
          if (sql.includes("FROM apps")) return { results: filterApps(sql, stmt.args) };
          return { results: [] };
        },
        async first() {
          if (sql.includes("FROM sessions"))
            return stmt.args[0] === "abc" ? { expires: Date.now() + 3600e3 } : null;
          if (sql.includes("SUM(CASE WHEN linkStatus")) {
            const c = (f) => state.apps.filter(f).length;
            return { total: state.apps.length, dead: c((a) => a.linkStatus === "dead"),
              ok: c((a) => a.linkStatus === "ok"), unknown: c((a) => a.linkStatus === "unknown"),
              unchecked: c((a) => !a.linkStatus) };
          }
          if (sql.includes("COUNT(*)") && sql.includes("category=''"))
            return { c: state.apps.filter((a) => !a.category).length };
          if (sql.includes("COUNT(*)") && sql.includes("FROM apps"))
            return { c: filterApps(sql, stmt.args).length };
          if (sql.includes("COUNT(*)")) return { c: 0 };
          if (sql.includes("SELECT downloadURL FROM apps"))
            return state.apps.find((a) => a.id === stmt.args[0]) || null;
          if (sql.includes("WHERE name=? AND version=?")) return null;
          if (sql.includes("FROM apps WHERE id=?"))
            return state.apps.find((a) => a.id === stmt.args[0]) || null;
          return null;
        },
        async run() {
          const a = stmt.args;
          if (sql.startsWith("INSERT INTO settings")) { state.settings.set(a[0], a[1]); return { meta: {} }; }
          if (sql.startsWith("INSERT INTO apps")) {
            const fields = sql.match(/\(([^)]+)\)/)[1].split(",");
            const row = { id: Math.max(0, ...state.apps.map((x) => x.id)) + 1,
              linkStatus: "", linkCheckedAt: "", linkError: "" };
            fields.forEach((f, i) => { row[f] = a[i]; });
            state.apps.push(row);
            return { meta: { last_row_id: row.id } };
          }
          if (sql.startsWith("UPDATE apps SET linkStatus=?")) {
            const row = state.apps.find((x) => x.id === a[6] && x.downloadURL === a[7]
              && (x.iconURL || "") === a[8]);
            if (row) { row.linkStatus = a[0]; row.linkCheckedAt = a[1]; row.linkError = a[2];
              row.iconStatus = a[3]; row.iconCheckedAt = a[4]; row.iconError = a[5]; }
            return { meta: { changes: row ? 1 : 0 } };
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
            const setPart = sql.slice("UPDATE apps SET ".length, sql.indexOf(" WHERE"));
            const row = state.apps.find((x) => x.id === a.at(-1));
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
const req = (path, method = "GET", body) => new Request("https://x" + path, {
  method, headers: { cookie: "session=abc", "content-type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const resp = (status) => ({ status, body: { cancel: async () => {} } });

test("判定：2xx ok、404/410 dead、403/401/500 unknown、空链接 dead、蓝奏 unknown", async () => {
  const byStatus = (status) => async () => resp(status);
  const app = { downloadURL: "https://cdn.example.com/a.ipa" };
  assert.equal((await checkDownloadLink(app, { fetchImpl: byStatus(200) })).linkStatus, "ok");
  assert.equal((await checkDownloadLink(app, { fetchImpl: byStatus(206) })).linkStatus, "ok");
  assert.equal((await checkDownloadLink(app, { fetchImpl: byStatus(404) })).linkStatus, "dead");
  assert.equal((await checkDownloadLink(app, { fetchImpl: byStatus(410) })).linkStatus, "dead");
  for (const s of [401, 403, 429, 500, 503]) {
    const r = await checkDownloadLink(app, { fetchImpl: byStatus(s) });
    assert.equal(r.linkStatus, "unknown", `HTTP ${s} 不应误杀`);
    assert.match(r.linkError, new RegExp(String(s)));
  }
  assert.deepEqual(await checkDownloadLink({ downloadURL: "" }),
    { linkStatus: "dead", linkError: "无下载链接" });
  const lz = await checkDownloadLink({ downloadURL: "https://x.lanzouy.com/i123" },
    { fetchImpl: async () => { throw new Error("不应发请求"); } });
  assert.deepEqual(lz, { linkStatus: "unknown", linkError: "蓝奏云需解析，未检测" });
  const lz2 = await checkDownloadLink({ downloadURL: "https://cdn.example.com/a.ipa", isLanZouCloud: 1 },
    { fetchImpl: async () => { throw new Error("不应发请求"); } });
  assert.equal(lz2.linkStatus, "unknown");
});

test("判定：HEAD 405/501 降级 Range GET；超时/网络错误 unknown", async () => {
  const calls = [];
  const fetchImpl = async (url, opt) => {
    calls.push([opt.method, opt.headers?.Range || ""]);
    return resp(opt.method === "HEAD" ? 405 : 206);
  };
  const r = await checkDownloadLink({ downloadURL: "https://cdn.example.com/a.ipa" }, { fetchImpl });
  assert.equal(r.linkStatus, "ok");
  assert.deepEqual(calls, [["HEAD", ""], ["GET", "bytes=0-0"]]);

  const timeout = await checkDownloadLink({ downloadURL: "https://cdn.example.com/a.ipa" },
    { fetchImpl: async () => { const e = new Error("timed out"); e.name = "TimeoutError"; throw e; } });
  assert.equal(timeout.linkStatus, "unknown");
  assert.match(timeout.linkError, /超时/);
  const net = await checkDownloadLink({ downloadURL: "https://cdn.example.com/a.ipa" },
    { fetchImpl: async () => { throw new Error("DNS fail"); } });
  assert.deepEqual([net.linkStatus, /网络错误/.test(net.linkError)], ["unknown", true]);
});

test("批量检测写回状态；检测期间链接被换不覆盖", async () => {
  const { env, state } = mockEnv({ apps: [
    { name: "好", downloadURL: "https://x/ok.ipa" },
    { name: "挂", downloadURL: "https://x/dead.ipa", linkStatus: "ok" },
  ] });
  const fetchImpl = async (url) => resp(url.includes("dead") ? 404 : 200);
  const r = await checkAppsLinks(env, state.apps, { fetchImpl });
  assert.deepEqual([r.checked, r.ok, r.dead], [2, 1, 1]);
  assert.equal(state.apps[1].linkStatus, "dead");
  assert.ok(state.apps[1].linkCheckedAt);
  // 守卫：用旧链接快照检测，库里链接已换 → 不写回
  const stale = [{ ...state.apps[0], downloadURL: "https://x/old.ipa" }];
  state.apps[0].linkStatus = "";
  await checkAppsLinks(env, stale, { fetchImpl });
  assert.equal(state.apps[0].linkStatus, "");
});

test("后台接口：统计/批量上限/扫描分批/筛选叠加/未登录 401", async () => {
  const { env, state } = mockEnv({ apps: [
    { name: "王者荣耀", category: "游戏", downloadURL: "https://x/dead.ipa" },
    { name: "微信", category: "社交", downloadURL: "https://x/ok.ipa" },
    { name: "抖音", category: "影音", downloadURL: "" },
  ] });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => resp(String(url).includes("dead") ? 404 : 200);
  try {
    let d = await (await handleApi(req("/api/link-check"), env)).json();
    assert.deepEqual([d.total, d.unchecked, d.autoScan.enabled, d.autoScan.hour], [3, 3, true, 3]);
    // 单次超 20 条拒绝（直链+图标双检）
    const tooMany = await handleApi(req("/api/link-check", "POST",
      { ids: Array.from({ length: 21 }, (_, i) => i + 1) }), env);
    assert.equal(tooMany.status, 400);
    // 扫描分批推进
    d = await (await handleApi(req("/api/link-check/scan", "POST", { afterId: 0, limit: 2 }), env)).json();
    assert.deepEqual([d.checked, d.dead, d.done, d.nextAfterId], [2, 1, false, 2]);
    d = await (await handleApi(req("/api/link-check/scan", "POST",
      { afterId: d.nextAfterId, limit: 2 }), env)).json();
    assert.deepEqual([d.checked, d.dead, d.done], [1, 1, true]); // 空链接 dead
    assert.deepEqual(state.apps.map((a) => a.linkStatus), ["dead", "ok", "dead"]);
    // 筛选：失效 + 分类叠加
    d = await (await handleApi(req("/api/apps?linkStatus=dead"), env)).json();
    assert.deepEqual(d.apps.map((a) => a.name), ["王者荣耀", "抖音"]);
    d = await (await handleApi(req("/api/apps?linkStatus=dead&category=" + encodeURIComponent("游戏")), env)).json();
    assert.deepEqual(d.apps.map((a) => a.name), ["王者荣耀"]);
    d = await (await handleApi(req("/api/apps?linkStatus=unchecked"), env)).json();
    assert.equal(d.total, 0);
    // 概览失效数
    d = await (await handleApi(req("/api/overview"), env)).json();
    assert.deepEqual([d.deadLinks, d.uncheckedLinks], [2, 0]);
  } finally { globalThis.fetch = realFetch; }
  assert.equal((await handleApi(new Request("https://x/api/link-check"), env)).status, 401);
  assert.equal((await handleApi(new Request("https://x/api/link-check/scan",
    { method: "POST", body: "{}" }), env)).status, 401);
});

test("链接更换重置：编辑/同步新版/上传登记；链接不变不重置", async () => {
  const dead = { linkStatus: "dead", linkCheckedAt: "2026-01-01T00:00:00Z", linkError: "HTTP 404" };
  const { env, state } = mockEnv({ apps: [
    { name: "编辑", version: "1.0", downloadURL: "https://x/old.ipa", ...dead },
    { name: "同步", version: "1.0", downloadURL: "https://x/old.ipa", ...dead },
    { name: "上传", version: "1.0", downloadURL: "https://x/old.ipa", ...dead },
    { name: "不变", version: "1.0", downloadURL: "https://x/same.ipa", ...dead },
  ] });
  await handleApi(req("/api/apps/1", "PUT",
    { name: "编辑", version: "1.0", downloadURL: "https://x/new.ipa" }), env);
  await handleApi(req("/api/apps/4", "PUT",
    { name: "不变", version: "1.0", downloadURL: "https://x/same.ipa" }), env);
  await syncList(env, [{ name: "同步", version: "2.0", downloadURL: "https://x/new2.ipa" }]);
  await upsertList(env, [{ name: "上传", version: "2.0", downloadURL: "https://x/new3.ipa" }]);
  const byName = Object.fromEntries(state.apps.map((a) => [a.name, a]));
  for (const n of ["编辑", "同步", "上传"])
    assert.deepEqual([byName[n].linkStatus, byName[n].linkCheckedAt, byName[n].linkError],
      ["", "", ""], n + " 应重置未检测");
  assert.equal(byName["不变"].linkStatus, "dead"); // 链接没换保留结论
});

test("导出含检测状态，导入不信任旧状态（新行未知）", async () => {
  const { env, state } = mockEnv({ apps: [
    { name: "App", version: "1.0", downloadURL: "https://x/a.ipa",
      linkStatus: "dead", linkCheckedAt: "2026-01-01T00:00:00Z", linkError: "HTTP 404" },
  ] });
  const backup = await (await handleApi(req("/api/export"), env)).json();
  assert.equal(backup.apps[0].linkStatus, "dead");
  const fresh = mockEnv();
  await importList(fresh.env, backup.apps);
  assert.deepEqual([fresh.state.apps[0].linkStatus, fresh.state.apps[0].linkError], ["", ""]);
  assert.equal(state.apps[0].linkStatus, "dead"); // 原库不动
});


// ---- 源输出不带检测字段 ----
const cacheStore = new Map();
globalThis.caches = { default: {
  async match(r) { const b = cacheStore.get(r.url); return b ? new Response(b) : undefined; },
  async put(r, res) { cacheStore.set(r.url, await res.text()); },
  async delete(r) { return cacheStore.delete(r.url); },
} };
beforeEach(async () => { cacheStore.clear(); await invalidateSourceCache(); });

test("两端点输出不带 linkStatus 等检测字段，失效应用不下架", async () => {
  const { env } = mockEnv({
    settings: { name: "源", identifier: "com.me.s" },
    apps: [{ name: "失效应用", downloadURL: "https://x/dead.ipa", linkStatus: "dead",
      linkCheckedAt: "2026-01-01T00:00:00Z", linkError: "HTTP 404" }],
  });
  for (const handler of [handleSource, handleAltStore]) {
    const body = await (await handler(new Request("https://example.workers.dev/x.json"), env)).text();
    assert.ok(body.includes("失效应用"), "失效只标记，仍在源里");
    assert.ok(!body.includes("linkStatus") && !body.includes("linkError")
      && !body.includes("linkCheckedAt"), "检测字段不进源输出");
  }
});

test("自动分类 17326 条分批跑完（回归 D1 变量上限 500）", async () => {
  const names = ["王者荣耀", "微信聊天", "抖音视频", "钉钉办公", "支付宝"];
  const apps = Array.from({ length: 17326 }, (_, i) => ({
    name: names[i % names.length] + i, category: "",
  }));
  const { env, state } = mockEnv({ apps });
  let done = 0, rounds = 0;
  while (true) {
    const res = await handleApi(req("/api/categories/auto-apply", "POST", { limit: 2000 }), env);
    assert.equal(res.status, 200);
    const d = await res.json();
    done += d.updated; rounds++;
    if (!d.remaining || !d.updated) break;
    assert.ok(rounds < 20, "分批应收敛");
  }
  assert.equal(done, 17326);
  assert.ok(state.apps.every((a) => a.category));
  const counts = {};
  for (const a of state.apps) counts[a.category] = (counts[a.category] || 0) + 1;
  assert.deepEqual(new Set(Object.keys(counts)), new Set(["游戏", "社交", "影音", "办公", "其他"]));
});
