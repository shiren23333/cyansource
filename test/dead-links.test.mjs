// 失效黑名单：一键下架/同步删除写黑名单、普通删除不写、
// 同步/导入同名同链接拦截、换链接放行、移除/清空后可加回、备份导出导入恢复。
import { test } from "node:test";
import assert from "node:assert/strict";
import { syncList, importList, analyzeImport, upsertList } from "../src/sync.js";
import { handleApi } from "../src/admin.js";

function mockEnv({ apps = [], settings = {}, deadLinks = [] } = {}) {
  const state = {
    apps: apps.map((a, i) => ({ id: i + 1, type: "", version: "1.0", versionDate: "2026-12-01",
      versionDescription: "", lock: 0, downloadURL: "", isLanZouCloud: 0, iconURL: "",
      tintColor: "", size: 0, bundleIdentifier: "", category: "其他",
      linkStatus: "", linkCheckedAt: "", linkError: "", ...a })),
    settings: new Map(Object.entries({ passwordHash: "x", ...settings })),
    deadLinks: deadLinks.map((d, i) => ({ id: i + 1, version: "", deletedAt: "", ...d })),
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
          if (sql.includes("FROM dead_links")) {
            let rows = [...state.deadLinks];
            if (sql.includes("LIKE")) {
              const q = String(stmt.args[0]).replaceAll("%", "");
              rows = rows.filter((r) => r.name.includes(q) || r.downloadURL.includes(q));
            }
            if (sql.includes("ORDER BY id DESC")) rows.sort((x, y) => y.id - x.id);
            if (sql.includes("LIMIT")) {
              const [limit, offset] = stmt.args.slice(-2);
              rows = rows.slice(offset, offset + limit);
            }
            return { results: rows };
          }
          if (sql.includes("SELECT id, name, version, downloadURL FROM apps WHERE linkStatus='dead'"))
            return { results: state.apps.filter((a) => a.linkStatus === "dead")
              .slice(0, stmt.args[0])
              .map(({ id, name, version, downloadURL }) => ({ id, name, version, downloadURL })) };
          if (sql.includes("FROM apps")) return { results: state.apps };
          return { results: [] };
        },
        async first() {
          if (sql.includes("FROM sessions"))
            return stmt.args[0] === "abc" ? { expires: Date.now() + 3600e3, remember: 1 } : null;
          if (sql.includes("COUNT(*) c FROM dead_links")) {
            let rows = state.deadLinks;
            if (sql.includes("LIKE")) {
              const q = String(stmt.args[0]).replaceAll("%", "");
              rows = rows.filter((r) => r.name.includes(q) || r.downloadURL.includes(q));
            }
            return { c: rows.length };
          }
          if (sql.includes("SUM(CASE WHEN linkStatus")) {
            const c = (f) => state.apps.filter(f).length;
            return { total: state.apps.length, dead: c((a) => a.linkStatus === "dead"),
              ok: c((a) => a.linkStatus === "ok"), unknown: c((a) => a.linkStatus === "unknown"),
              unchecked: c((a) => !a.linkStatus) };
          }
          if (sql.includes("COUNT(*) c FROM apps")) return { c: state.apps.length };
          return null;
        },
        async run() {
          const a = stmt.args;
          if (sql.startsWith("INSERT INTO settings")) { state.settings.set(a[0], String(a[1])); return { meta: {} }; }
          if (sql.startsWith("INSERT OR IGNORE INTO dead_links")) {
            if (!state.deadLinks.some((d) => d.name === a[0] && d.downloadURL === a[1]))
              state.deadLinks.push({ id: Math.max(0, ...state.deadLinks.map((x) => x.id)) + 1,
                name: a[0], downloadURL: a[1], version: a[2], deletedAt: a[3] });
            return { meta: { changes: 1 } };
          }
          if (sql === "DELETE FROM dead_links") {
            const n = state.deadLinks.length; state.deadLinks = [];
            return { meta: { changes: n } };
          }
          if (sql.startsWith("DELETE FROM dead_links WHERE id=?")) {
            const before = state.deadLinks.length;
            state.deadLinks = state.deadLinks.filter((d) => d.id !== a[0]);
            return { meta: { changes: before - state.deadLinks.length } };
          }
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
            if (sql === "DELETE FROM apps") state.apps = [];
            else state.apps = state.apps.filter((row) =>
              !(a.includes(row.id) && (!sql.includes("linkStatus='dead'") || row.linkStatus === "dead")));
            return { meta: { changes: before - state.apps.length } };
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
const req = (path, method = "GET", body) => new Request("https://x" + path, {
  method, headers: { cookie: "session=abc", "content-type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});

test("同步删除失效写黑名单；下次同步同链接拦截、换链接放行", async () => {
  const { env, state } = mockEnv({ apps: [
    { name: "失效应用", version: "1.0", downloadURL: "https://x/dead.ipa", ...dead },
  ] });
  const item = { name: "失效应用", version: "1.0", downloadURL: "https://x/dead.ipa" };
  const r1 = await syncList(env, [item]);
  assert.equal(r1.deleted, 1);
  assert.deepEqual(state.deadLinks.map((d) => [d.name, d.downloadURL, d.version]),
    [["失效应用", "https://x/dead.ipa", "1.0"]]);
  // 下次同步源里还是它 → 黑名单跳过，不加回
  const r2 = await syncList(env, [item]);
  assert.deepEqual([r2.imported, r2.blacklistSkipped], [0, 1]);
  assert.equal(state.apps.length, 0);
  // 换新链接 → 正常加回
  const r3 = await syncList(env, [{ ...item, downloadURL: "https://x/new.ipa" }]);
  assert.deepEqual([r3.imported, r3.blacklistSkipped], [1, 0]);
  assert.equal(state.apps[0].downloadURL, "https://x/new.ipa");
  // 同名不同链接的另一条也不受影响
  const r4 = await syncList(env, [{ name: "失效应用", version: "2.0", downloadURL: "https://x/other.ipa" }]);
  assert.equal(r4.blacklistSkipped, 0);
});

test("一键下架写黑名单；普通删除/批量删除/清空不写", async () => {
  const { env, state } = mockEnv({ apps: [
    { name: "失效甲", downloadURL: "https://x/dead-a.ipa", ...dead },
    { name: "失效乙", downloadURL: "https://x/dead-b.ipa", ...dead },
    { name: "正常", downloadURL: "https://x/ok.ipa", linkStatus: "ok" },
    { name: "手动删", downloadURL: "https://x/manual.ipa", linkStatus: "ok" },
  ] });
  // 普通单个删除 + 批量删除：不进黑名单
  await handleApi(req("/api/apps/4", "DELETE"), env);
  await handleApi(req("/api/apps/batch-delete", "POST", { ids: [3] }), env);
  assert.equal(state.deadLinks.length, 0);
  // 一键下架：写黑名单
  const d = await (await handleApi(req("/api/link-check/delete-dead", "POST", { limit: 500 }), env)).json();
  assert.deepEqual([d.deleted, d.blacklisted, d.blacklist], [2, 2, 2]);
  assert.deepEqual(state.deadLinks.map((x) => x.name).sort(), ["失效乙", "失效甲"]);
  // 清空全部：不写黑名单（此时库里已无应用，先加一条再清）
  state.apps.push({ id: 99, name: "待清空", version: "1.0", downloadURL: "https://x/c.ipa",
    category: "其他", linkStatus: "dead" });
  await handleApi(req("/api/apps/clear-all", "POST", {}), env);
  assert.equal(state.deadLinks.length, 2);
  assert.ok(!state.deadLinks.some((x) => x.name === "待清空"));
});

test("导入拦截与预览计数；本地文件拦截、自传 IPA 不拦截", async () => {
  const { env, state } = mockEnv({ deadLinks: [
    { name: "黑名单应用", downloadURL: "https://x/dead.ipa", version: "1.0" },
  ] });
  const list = [
    { name: "黑名单应用", version: "1.0", downloadURL: "https://x/dead.ipa" },
    { name: "黑名单应用", version: "1.1", downloadURL: "https://x/new.ipa" },
    { name: "新应用", version: "1.0", downloadURL: "https://x/ok.ipa" },
  ];
  const a = await analyzeImport(env, list);
  assert.deepEqual([a.toImport.length, a.skipped, a.blacklistSkipped], [2, 1, 1]);
  const r = await importList(env, list);
  assert.deepEqual([r.imported, r.blacklistSkipped], [2, 1]);
  assert.ok(!state.apps.some((x) => x.downloadURL === "https://x/dead.ipa"));
  // 本地文件 upsert 拦截；__upload 自传条目同名同链接也不拦截
  const r2 = await upsertList(env, [
    { name: "文件应用", version: "1.0", downloadURL: "https://x/dead.ipa" },
    { name: "黑名单应用", version: "1.0", downloadURL: "https://x/dead.ipa", __upload: true },
  ], { blocklist: true });
  // 文件应用名称不同不受黑名单影响；自传条目更新已有同名行（换回失效链接由用户负责）
  assert.equal(r2.blacklistSkipped, 0);
  const r3 = await upsertList(env, [
    { name: "黑名单应用", version: "1.0", downloadURL: "https://x/dead.ipa" },
  ], { blocklist: true });
  assert.equal(r3.blacklistSkipped, 1);
});

test("黑名单查看/搜索/分页、单条移除、清空后可加回、未登录 401", async () => {
  const deadLinks = Array.from({ length: 25 }, (_, i) => ({
    name: "失效" + i, downloadURL: `https://x/dead${i}.ipa`, version: "1.0" }));
  const { env, state } = mockEnv({ deadLinks });
  let d = await (await handleApi(req("/api/link-check/dead-links?page=2&pageSize=10"), env)).json();
  assert.deepEqual([d.total, d.items.length], [25, 10]);
  d = await (await handleApi(req("/api/link-check/dead-links?q=" + encodeURIComponent("失效3")), env)).json();
  assert.ok(d.items.every((x) => x.name.includes("失效3")));
  assert.ok(d.total >= 1);
  // 移除一条 → 同步可重新加回
  const target = state.deadLinks.find((x) => x.name === "失效0");
  d = await (await handleApi(req("/api/link-check/dead-links/" + target.id, "DELETE"), env)).json();
  assert.deepEqual([d.removed, d.blacklist], [1, 24]);
  const r = await syncList(env, [{ name: "失效0", version: "1.0", downloadURL: "https://x/dead0.ipa" }]);
  assert.deepEqual([r.imported, r.blacklistSkipped], [1, 0]);
  // 清空 → 全部可加回
  d = await (await handleApi(req("/api/link-check/dead-links/clear", "POST", {}), env)).json();
  assert.deepEqual([d.cleared, d.blacklist], [24, 0]);
  const r2 = await syncList(env, [{ name: "失效1", version: "1.0", downloadURL: "https://x/dead1.ipa" }]);
  assert.equal(r2.imported, 1);
  // 未登录 401
  for (const [path, method] of [["/api/link-check/dead-links", "GET"],
    ["/api/link-check/dead-links/clear", "POST"], ["/api/link-check/dead-links/1", "DELETE"]]) {
    const res = await handleApi(new Request("https://x" + path, { method, body: method === "GET" ? undefined : "{}" }), env);
    assert.equal(res.status, 401, path);
  }
});

test("备份导出含黑名单；导入备份恢复黑名单（去重）并拦截同链接应用", async () => {
  const { env } = mockEnv({
    apps: [{ name: "正常", downloadURL: "https://x/ok.ipa", linkStatus: "ok" }],
    deadLinks: [{ name: "失效应用", downloadURL: "https://x/dead.ipa", version: "1.0", deletedAt: "2026-12-24T00:00:00Z" }],
  });
  const backup = await (await handleApi(req("/api/export"), env)).json();
  assert.deepEqual(backup.deadLinks.map((d) => [d.name, d.downloadURL]),
    [["失效应用", "https://x/dead.ipa"]]);

  const { env: env2, state: state2 } = mockEnv();
  // 预览：黑名单待恢复计数
  const p = await (await handleApi(req("/api/apps/import-preview", "POST",
    { apps: backup.apps, deadLinks: backup.deadLinks }), env2)).json();
  assert.equal(p.blacklistToRestore, 1);
  const d = await (await handleApi(req("/api/apps/import", "POST",
    { apps: [...backup.apps,
      { name: "失效应用", version: "1.0", downloadURL: "https://x/dead.ipa" }],
      deadLinks: backup.deadLinks }), env2)).json();
  assert.deepEqual([d.imported, d.blacklistSkipped, d.blacklistRestored], [1, 1, 1]);
  assert.equal(state2.deadLinks.length, 1);
  // 重复恢复同一备份：去重，不重复计数
  const d2 = await (await handleApi(req("/api/apps/import", "POST",
    { apps: [], deadLinks: backup.deadLinks }), env2)).json();
  assert.equal(d2.blacklistRestored, 0);
  assert.equal(state2.deadLinks.length, 1);
});

test("一键下架取消勾选黑名单：只删不拉黑；默认勾选拉黑", async () => {
  const { env, state } = mockEnv({ apps: [
    { name: "只删不拉黑", downloadURL: "https://x/dead1.ipa", ...dead },
    { name: "删并拉黑", downloadURL: "https://x/dead2.ipa", ...dead },
  ] });
  // 不勾选（blacklist:false）：删除但不写黑名单
  let d = await (await handleApi(req("/api/link-check/delete-dead", "POST",
    { limit: 1, blacklist: false }), env)).json();
  assert.deepEqual([d.deleted, d.blacklisted, d.blacklist], [1, 0, 0]);
  assert.equal(state.deadLinks.length, 0);
  // 默认（不传 blacklist）：删除并拉黑
  d = await (await handleApi(req("/api/link-check/delete-dead", "POST",
    { limit: 500 }), env)).json();
  assert.deepEqual([d.deleted, d.blacklisted, d.blacklist], [1, 1, 1]);
  assert.deepEqual(state.deadLinks.map((x) => x.name), ["删并拉黑"]);
  // 前端确认弹窗含默认勾选的黑名单勾选项
  const html = await (await import("node:fs/promises"))
    .readFile(new URL("../site/index.html", import.meta.url), "utf8");
  assert.ok(html.includes("同时加入失效黑名单（同步不再加回）"));
  assert.ok(html.includes("checkbox:{label:\"同时加入失效黑名单（同步不再加回）\",checked:true}"));
});
