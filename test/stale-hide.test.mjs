// 隐藏长期未更新应用：边界日期、无日期保留、开关/月数、两端点一致、后台筛选、占位符计数
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  handleSource, handleAltStore, invalidateSourceCache,
  resolveStaleHide, validateStaleMonths, staleCutoffMs, isStaleHidden,
} from "../src/source.js";
import { handleApi } from "../src/admin.js";

// 2026-12-24 21:00 北京时间；6 个月截止日 = 2026-06-24
const NOW = Date.parse("2026-12-24T13:00:00Z");
const appRow = (over) => ({
  id: 1, name: "App", type: "", version: "1.0", versionDate: "2026-12-20",
  versionDescription: "", lock: 0, downloadURL: "https://x/a.ipa",
  isLanZouCloud: 0, iconURL: "", tintColor: "", size: 100,
  bundleIdentifier: "", category: "", linkStatus: "", ...over,
});
const APPS = [
  appRow({ id: 1, name: "Recent", versionDate: "2026-12-20", category: "游戏" }),
  appRow({ id: 2, name: "Boundary", versionDate: "2026-06-24", category: "游戏" }), // 正好 6 个月前当天：保留
  appRow({ id: 3, name: "Before", versionDate: "2026-06-23", category: "游戏" }), // 早一天：隐藏
  appRow({ id: 4, name: "NoDate", versionDate: "" }),
  appRow({ id: 5, name: "BadDate", versionDate: "未知" }),
  appRow({ id: 6, name: "SlashOld", versionDate: "2026/01/15" }),
  appRow({ id: 7, name: "TsOld", versionDate: String(Date.parse("2026-02-01T00:00:00Z")) }),
];
const VISIBLE = ["Recent", "Boundary", "NoDate", "BadDate"]; // 日期降序，无日期最后

function mockEnv({ apps = APPS, settings = {} } = {}) {
  const state = {
    apps: apps.map((a) => ({ ...a })),
    settings: new Map(Object.entries({ passwordHash: "x", ...settings })),
  };
  const filterApps = (sql, binds) => {
    let rows = state.apps;
    if (sql.includes("WHERE (name LIKE")) {
      const q = String(binds[0]).replaceAll("%", "");
      rows = rows.filter((a) => !q || [a.name, a.version, a.versionDescription, a.category]
        .some((v) => String(v ?? "").includes(q)));
      if (sql.includes("AND category=?")) rows = rows.filter((a) => a.category === binds[4]);
      if (sql.includes("AND linkStatus=?"))
        rows = rows.filter((a) => a.linkStatus === binds[binds.length - 1]);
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
            if (sql.includes("FROM apps")) return { results: filterApps(sql, stmt.args) };
            return { results: [] };
          },
          async first() {
            if (sql.includes("FROM sessions"))
              return stmt.args[0] === "abc" ? { expires: Date.now() + 3600e3, remember: 1 } : null;
            if (sql.includes("COUNT(*)") && sql.includes("FROM apps"))
              return { c: filterApps(sql, stmt.args).length };
            if (sql.includes("COUNT(*)")) return { c: 0 };
            return null;
          },
          async run() {
            if (sql.startsWith("INSERT INTO settings"))
              state.settings.set(stmt.args[0], stmt.args[1]);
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
const pull = (env, format = "source") => (format === "source" ? handleSource : handleAltStore)(
  new Request(`https://x.example/${format}.json`), env, { now: NOW });

const cacheStore = new Map();
globalThis.caches = { default: {
  async match(r) { const b = cacheStore.get(r.url); return b ? new Response(b) : undefined; },
  async put(r, res) { cacheStore.set(r.url, await res.text()); },
  async delete(r) { return cacheStore.delete(r.url); },
} };
beforeEach(async () => { cacheStore.clear(); await invalidateSourceCache(); });

test("截止日计算：正好 N 个月前当天保留、更早隐藏、月末钳位", () => {
  const cutoff = staleCutoffMs(NOW, 6);
  assert.equal(new Date(cutoff).toISOString().slice(0, 10), "2026-06-24");
  assert.equal(isStaleHidden({ versionDate: "2026-06-24" }, cutoff), false);
  assert.equal(isStaleHidden({ versionDate: "2026-06-24 23:59:59" }, cutoff), false);
  assert.equal(isStaleHidden({ versionDate: "2026-06-23" }, cutoff), true);
  assert.equal(isStaleHidden({ versionDate: "" }, cutoff), false);
  assert.equal(isStaleHidden({ versionDate: "未知" }, cutoff), false);
  // 2026-03-31 往前 1 个月钳位到 02-28
  const mar31 = Date.parse("2026-03-31T04:00:00Z"); // 北京时间 03-31 12:00
  assert.equal(new Date(staleCutoffMs(mar31, 1)).toISOString().slice(0, 10), "2026-02-28");
});

test("设置解析：默认开 6 个月、月数校验 1–36、损坏值回退默认", () => {
  assert.deepEqual(resolveStaleHide({}), { enabled: true, months: 6 });
  assert.deepEqual(resolveStaleHide({ hideStaleEnabled: "0", hideStaleMonths: "12" }),
    { enabled: false, months: 12 });
  assert.deepEqual(resolveStaleHide({ hideStaleMonths: "abc" }), { enabled: true, months: 6 });
  assert.equal(validateStaleMonths(36), 36);
  assert.throws(() => validateStaleMonths(0), /1～36/);
  assert.throws(() => validateStaleMonths(37), /1～36/);
  assert.throws(() => validateStaleMonths(1.5), /1～36/);
});

test("两端点默认隐藏半年以上、无日期保留、{appsCount} 为可见条数", async () => {
  const { env } = mockEnv({ settings: { message: "共{appsCount}个 新{newCount}个" } });
  const b1 = await (await pull(env)).json();
  assert.deepEqual(b1.apps.map((a) => a.name).sort(), [...VISIBLE].sort());
  assert.equal(b1.message, "共4个 新1个");
  const b2 = await (await pull(env, "altstore")).json();
  assert.deepEqual(b2.apps.map((a) => a.name).sort(), [...VISIBLE].sort());
});

test("关闭开关立即全部恢复；调月数改变隐藏范围（缓存键含设置，不吃旧缓存）", async () => {
  const { env, state } = mockEnv();
  assert.equal((await (await pull(env)).json()).apps.length, 4);
  state.settings.set("hideStaleEnabled", "0"); // 不主动失效，靠缓存键区分
  const off = await pull(env);
  assert.equal(off.headers.get("x-source-cache"), "miss");
  assert.equal((await off.json()).apps.length, 7);
  state.settings.set("hideStaleEnabled", "1");
  state.settings.set("hideStaleMonths", "12"); // 12 个月内全部保留
  assert.equal((await (await pull(env)).json()).apps.length, 7);
  state.settings.set("hideStaleMonths", "1"); // 只留近 1 个月 + 无日期
  assert.deepEqual((await (await pull(env)).json()).apps.map((a) => a.name).sort(),
    ["BadDate", "NoDate", "Recent"]);
});

test("后台：设置默认/校验/保存、隐藏筛选叠加分类、概览计数", async () => {
  // 后台判定用真实当前时间，日期按相对天数造
  const iso = (daysAgo) => new Date(Date.now() - daysAgo * 86400e3).toISOString().slice(0, 10);
  const { env, state } = mockEnv({ apps: [
    appRow({ id: 1, name: "NewGame", versionDate: iso(1), category: "游戏" }),
    appRow({ id: 2, name: "OldGame", versionDate: iso(400), category: "游戏" }),
    appRow({ id: 3, name: "OldSocial", versionDate: iso(400), category: "社交" }),
    appRow({ id: 4, name: "NoDateApp", versionDate: "", category: "社交" }),
  ] });
  // 设置默认开 6 个月
  let d = await (await handleApi(req("/api/settings"), env)).json();
  assert.equal(d.hideStaleEnabled, "1");
  assert.equal(d.hideStaleMonths, "6");
  // 月数非法 400 且不写库
  const bad = await handleApi(req("/api/settings", "PUT", { hideStaleMonths: 99 }), env);
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /1～36/);
  assert.equal(state.settings.has("hideStaleMonths"), false);
  // 隐藏筛选 + 标记
  d = await (await handleApi(req("/api/apps?stale=hidden"), env)).json();
  assert.deepEqual(d.apps.map((a) => a.name), ["OldGame", "OldSocial"]);
  assert.ok(d.apps.every((a) => a.staleHidden === true));
  // 与分类筛选叠加
  d = await (await handleApi(
    req("/api/apps?stale=hidden&category=" + encodeURIComponent("游戏")), env)).json();
  assert.deepEqual(d.apps.map((a) => a.name), ["OldGame"]);
  // 可见筛选含无日期；默认全部
  d = await (await handleApi(req("/api/apps?stale=visible"), env)).json();
  assert.deepEqual(d.apps.map((a) => a.name), ["NewGame", "NoDateApp"]);
  d = await (await handleApi(req("/api/apps"), env)).json();
  assert.equal(d.total, 4);
  assert.deepEqual(d.apps.map((a) => a.staleHidden), [false, true, true, false]);
  // 概览计数
  d = await (await handleApi(req("/api/overview"), env)).json();
  assert.deepEqual([d.apps, d.visibleApps, d.hiddenApps], [4, 2, 2]);
  // 关开关后概览隐藏 0、设置保存生效
  await handleApi(req("/api/settings", "PUT", { hideStaleEnabled: "0", hideStaleMonths: 3 }), env);
  d = await (await handleApi(req("/api/overview"), env)).json();
  assert.deepEqual([d.visibleApps, d.hiddenApps, d.hideStaleEnabled], [4, 0, false]);
  d = await (await handleApi(req("/api/settings"), env)).json();
  assert.deepEqual([d.hideStaleEnabled, d.hideStaleMonths], ["0", "3"]);
  // 未登录 401
  assert.equal((await handleApi(new Request("https://x/api/overview"), env)).status, 401);
});
