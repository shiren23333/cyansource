// 六项优化测试：重复清理、置顶/精选、登录防爆破+操作日志、
// 图标失效、自动备份、额度用量。用 node:sqlite 真实 SQL 模拟 D1。
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { handleApi } from "../src/admin.js";
import { handleSource, handleAltStore, invalidateSourceCache } from "../src/source.js";
import { planDuplicates } from "../src/duplicates.js";
import { checkIconLink, checkAppsLinks } from "../src/linkcheck.js";
import { runBackup, maybeAutoBackup, buildBackup, utf8ToBase64 } from "../src/backup.js";
import { hashPassword } from "../src/_utils.js";
import { _resetPullBuffer } from "../src/ops.js";

const SCHEMA = readFileSync(new URL("../src/schema.sql", import.meta.url), "utf8");

function mockEnv({ apps = [], settings = {} } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(SCHEMA);
  const insS = db.prepare("INSERT INTO settings(key,value) VALUES(?,?)");
  const allSettings = { name: "我的源", identifier: "com.me.source",
    message: "共 {appsCount} 个", passwordHash: "x", ...settings };
  for (const [k, v] of Object.entries(allSettings)) insS.run(k, String(v));
  const cols = ["name","type","version","versionDate","versionDescription","lock",
    "downloadURL","isLanZouCloud","iconURL","tintColor","size","bundleIdentifier",
    "category","linkStatus","linkCheckedAt","linkError","pinned",
    "iconStatus","iconCheckedAt","iconError"];
  const insA = db.prepare(
    `INSERT INTO apps(${cols.join(",")}) VALUES(${cols.map(() => "?").join(",")})`);
  for (const a of apps) {
    const row = { name: "", type: "", version: "1.0", versionDate: "2026-12-01",
      versionDescription: "", lock: 0, downloadURL: "https://x/a.ipa",
      isLanZouCloud: 0, iconURL: "", tintColor: "", size: 0,
      bundleIdentifier: "", category: "", linkStatus: "", linkCheckedAt: "",
      linkError: "", pinned: 0, iconStatus: "", iconCheckedAt: "", iconError: "",
      ...a };
    insA.run(...cols.map((c) => row[c]));
  }
  db.prepare("INSERT INTO sessions(token,expires,remember) VALUES('abc',?,1)")
    .run(Date.now() + 3600e3);
  const wrap = (sql) => {
    const stmt = { args: [],
      bind(...a) {
        if (a.length > 100) throw new Error("too many SQL variables");
        stmt.args = a; return stmt;
      },
      async all() { return { results: db.prepare(sql).all(...stmt.args) }; },
      async first() { return db.prepare(sql).get(...stmt.args) ?? null; },
      async run() {
        const r = db.prepare(sql).run(...stmt.args);
        return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
      },
    };
    return stmt;
  };
  const env = { DB: {
    prepare: wrap,
    async batch(stmts) { const out = []; for (const s of stmts) out.push(await s.run()); return out; },
  } };
  return { env, db };
}
const req = (path, method = "GET", body, headers = {}) => new Request("https://x" + path, {
  method, headers: { cookie: "session=abc", "content-type": "application/json", ...headers },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const rows = (db, sql, ...a) => db.prepare(sql).all(...a).map((r) => ({ ...r }));
const one = (db, sql, ...a) => db.prepare(sql).get(...a);

beforeEach(async () => { await invalidateSourceCache(); _resetPullBuffer(); });

// ---------- 1. 重复应用清理 ----------
test("重复计划：置顶优先>最高版本>直链正常>最新日期", () => {
  const plan = planDuplicates([
    { id: 1, name: "A", version: "2.0", versionDate: "2026-01-01", linkStatus: "ok" },
    { id: 2, name: "A", version: "1.0", versionDate: "2026-12-01", pinned: 1 },
    { id: 3, name: "B", version: "1.0", versionDate: "2026-12-01", linkStatus: "dead" },
    { id: 4, name: "B", version: "1.0", versionDate: "2026-01-01", linkStatus: "ok" },
    { id: 5, name: "C", version: "1.0" },
  ]);
  assert.equal(plan.groupCount, 2);
  assert.equal(plan.deleteCount, 2);
  assert.equal(plan.groups.find((g) => g.name === "A").keep.id, 2); // 置顶保留
  assert.equal(plan.groups.find((g) => g.name === "B").keep.id, 4); // 同版本直链正常优先
});

test("重复清理接口：预览/分批删除/旧链接进黑名单/同链接完全重复不进", async () => {
  const { env, db } = mockEnv({ apps: [
    { name: "A", version: "2.0", downloadURL: "https://x/a2.ipa" },
    { name: "A", version: "1.0", downloadURL: "https://x/a1.ipa" },
    { name: "B", version: "1.0", downloadURL: "https://x/b.ipa" },
    { name: "B", version: "1.0", downloadURL: "https://x/b.ipa" },
    { name: "C", version: "1.0", downloadURL: "https://x/c.ipa" },
  ] });
  let d = await (await handleApi(req("/api/apps/duplicates/preview", "POST", {}), env)).json();
  assert.deepEqual([d.groupCount, d.deleteCount], [2, 2]);
  assert.equal(d.groups[0].keep.version, "2.0");
  d = await (await handleApi(req("/api/apps/duplicates/apply", "POST", { limit: 1 }), env)).json();
  assert.deepEqual([d.deleted, d.remaining, d.done], [1, 1, false]);
  d = await (await handleApi(req("/api/apps/duplicates/apply", "POST", {}), env)).json();
  assert.deepEqual([d.deleted, d.remaining, d.done], [1, 0, true]);
  assert.deepEqual(rows(db, "SELECT name,version FROM apps ORDER BY id")
    .map((r) => r.name + r.version), ["A2.0", "B1.0", "C1.0"]);
  const bl = rows(db, "SELECT name,downloadURL FROM dead_links");
  assert.deepEqual(bl, [{ name: "A", downloadURL: "https://x/a1.ipa" }]); // B 同链接不进
  const log = one(db, "SELECT action FROM op_logs WHERE action='重复应用清理'");
  assert.ok(log);
  assert.equal((await handleApi(new Request("https://x/api/apps/duplicates/preview",
    { method: "POST", body: "{}" }), env)).status, 401);
});

// ---------- 2. 置顶/精选 ----------
test("置顶：源输出排最前、豁免隐藏、AltStore featuredApps、筛选与接口", async () => {
  const old = new Date(Date.now() - 400 * 86400e3).toISOString().slice(0, 10);
  const { env, db } = mockEnv({ apps: [
    { name: "新应用", versionDate: "2026-12-20", bundleIdentifier: "com.new.app" },
    { name: "老置顶", versionDate: old, pinned: 1, bundleIdentifier: "com.old.app" },
    { name: "老应用", versionDate: old, bundleIdentifier: "com.stale.app" },
  ] });
  const src = await (await handleSource(new Request("https://x/source.json"), env)).json();
  assert.deepEqual(src.apps.map((a) => a.name), ["老置顶", "新应用"]); // 置顶最前+豁免隐藏
  assert.equal(src.apps[0].pinned, 1);
  await invalidateSourceCache();
  const alt = await (await handleAltStore(new Request("https://x/altstore.json"), env)).json();
  assert.deepEqual(alt.featuredApps, ["com.old.app"]);
  // 筛选与置顶接口
  let d = await (await handleApi(req("/api/apps?pinned=1"), env)).json();
  assert.deepEqual(d.apps.map((a) => a.name), ["老置顶"]);
  d = await (await handleApi(req("/api/apps/1/pin", "POST", { pinned: 1 }), env)).json();
  assert.equal(d.pinned, 1);
  assert.equal(one(db, "SELECT pinned FROM apps WHERE id=1").pinned, 1);
  d = await (await handleApi(req("/api/apps/1/pin", "POST", { pinned: 0 }), env)).json();
  assert.equal(one(db, "SELECT pinned FROM apps WHERE id=1").pinned, 0);
  assert.equal((await handleApi(req("/api/apps/999/pin", "POST", { pinned: 1 }), env)).status, 404);
  const ov = await (await handleApi(req("/api/overview"), env)).json();
  assert.equal(ov.pinnedApps, 1);
  assert.equal(ov.hiddenApps, 1); // 老应用隐藏，老置顶豁免
});

// ---------- 3. 登录防爆破 + 操作日志 ----------
test("登录防爆破：5 次失败锁定、锁定中正确密码也拒、成功清零、日志记录", async () => {
  const hash = await hashPassword("correct-password");
  const { env, db } = mockEnv({ settings: { passwordHash: hash } });
  const login = (pw) => handleApi(new Request("https://x/api/login", {
    method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "1.2.3.4" },
    body: JSON.stringify({ password: pw }),
  }), env);
  for (let i = 0; i < 4; i++) assert.equal((await login("wrong")).status, 401);
  const fifth = await login("wrong");
  assert.equal(fifth.status, 429);
  assert.match((await fifth.json()).error, /锁定/);
  assert.equal((await login("correct-password")).status, 429); // 锁定中
  // 手动过期锁定后可登录且清零
  db.prepare("UPDATE login_attempts SET locked_until=0").run();
  assert.equal((await login("correct-password")).status, 200);
  assert.equal(one(db, "SELECT COUNT(*) c FROM login_attempts").c, 0);
  const logs = rows(db, "SELECT action,detail FROM op_logs ORDER BY id");
  assert.ok(logs.some((l) => l.action === "登录失败"));
  assert.ok(logs.some((l) => l.action === "登录成功"));
  assert.ok(!JSON.stringify(logs).includes("correct-password"));
  // 日志分页接口
  const d = await (await handleApi(req("/api/op-logs?page=1&pageSize=2"), env)).json();
  assert.equal(d.items.length, 2);
  assert.ok(d.total >= 6);
  assert.equal((await handleApi(new Request("https://x/api/op-logs"), env)).status, 401);
});

// ---------- 4. 图标失效 ----------
test("图标检测：404 失效、403 未知、无图标未知、顺带检测写回、源输出换默认图", async () => {
  const byStatus = (status) => async () => ({ status, body: { cancel: async () => {} } });
  assert.equal((await checkIconLink({ iconURL: "https://x/i.png" },
    { fetchImpl: byStatus(404) })).iconStatus, "dead");
  assert.equal((await checkIconLink({ iconURL: "https://x/i.png" },
    { fetchImpl: byStatus(403) })).iconStatus, "unknown");
  assert.equal((await checkIconLink({ iconURL: "" })).iconStatus, "unknown");

  const { env, db } = mockEnv({ apps: [
    { name: "图标挂", iconURL: "https://x/dead.png", downloadURL: "https://x/a.ipa" },
    { name: "图标好", iconURL: "https://x/ok.png", downloadURL: "https://x/b.ipa" },
  ] });
  const fetchImpl = async (url) => ({
    status: String(url).includes("dead.png") ? 404 : 200,
    body: { cancel: async () => {} },
  });
  const rowsIn = rows(db, "SELECT * FROM apps ORDER BY id");
  const r = await checkAppsLinks(env, rowsIn, { fetchImpl });
  assert.deepEqual([r.ok, r.iconDead, r.iconOk], [2, 1, 1]);
  assert.equal(one(db, "SELECT iconStatus FROM apps WHERE id=1").iconStatus, "dead");
  // 源输出：失效图标换默认图，正常图标保留
  const src = await (await handleSource(new Request("https://x/source.json"), env)).json();
  const byName = Object.fromEntries(src.apps.map((a) => [a.name, a.iconURL]));
  assert.equal(byName["图标挂"], "https://x/sourceicon.jpg");
  assert.equal(byName["图标好"], "https://x/ok.png");
  await invalidateSourceCache();
  const alt = await (await handleAltStore(new Request("https://x/altstore.json"), env)).json();
  assert.equal(alt.apps.find((a) => a.name === "图标挂").iconURL, "https://x/sourceicon.jpg");
  // 筛选与概览
  const d = await (await handleApi(req("/api/apps?iconStatus=dead"), env)).json();
  assert.deepEqual(d.apps.map((a) => a.name), ["图标挂"]);
  const ov = await (await handleApi(req("/api/overview"), env)).json();
  assert.equal(ov.iconDead, 1);
  // 编辑换图标重置状态
  const app = one(db, "SELECT * FROM apps WHERE id=1");
  await handleApi(req("/api/apps/1", "PUT",
    { ...app, iconURL: "https://x/new.png" }), env);
  assert.equal(one(db, "SELECT iconStatus FROM apps WHERE id=1").iconStatus, "");
});

// ---------- 5. 自动备份 ----------
test("自动备份：未配置不运行、写入私有仓库、保留份数删旧、内容不含密钥", async () => {
  const { env, db } = mockEnv({
    apps: [{ name: "A" }],
    settings: { sourceKey: "SECRETKEY", githubToken: "UPLOADTOKEN",
      githubFetchToken: "FETCHTOKEN" },
  });
  await assert.rejects(() => runBackup(env), /未配置/);
  assert.deepEqual(await maybeAutoBackup(env), { skipped: true });

  db.prepare("INSERT INTO settings(key,value) VALUES('backupRepo','me/backup'),('backupToken','BACKUPTOKEN'),('backupEnabled','1'),('backupKeep','2')").run();
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method || "GET", body: opts.body });
    const json = (data, status = 200) => ({
      ok: status < 300, status, headers: { get: () => null },
      json: async () => data,
    });
    if (String(url).endsWith("/contents/backups") && !opts.method)
      return json([
        { type: "file", name: "backup-2026-12-24.json", path: "backups/backup-2026-12-24.json", sha: "s3" },
        { type: "file", name: "backup-2026-12-23.json", path: "backups/backup-2026-12-23.json", sha: "s2" },
        { type: "file", name: "backup-2026-12-22.json", path: "backups/backup-2026-12-22.json", sha: "s1" },
        { type: "file", name: "other.txt", path: "backups/other.txt", sha: "sx" },
      ]);
    if (opts.method === "PUT") return json({ content: { path: "x" } }, 201);
    if (opts.method === "DELETE") return json({}, 200);
    return json({ message: "not found" }, 404); // GET 单文件不存在
  };
  const r = await runBackup(env, { fetchImpl, nowMs: Date.UTC(2026, 11, 24, 4) });
  assert.equal(r.path, "backups/backup-2026-12-24.json");
  assert.equal(r.pruned, 1); // keep=2，删最旧一份
  const put = calls.find((c) => c.method === "PUT");
  const content = Buffer.from(JSON.parse(put.body).content, "base64").toString("utf8");
  assert.ok(content.includes('"A"'));
  for (const secret of ["SECRETKEY", "UPLOADTOKEN", "FETCHTOKEN", "BACKUPTOKEN"])
    assert.ok(!content.includes(secret), `备份不应含 ${secret}`);
  assert.ok(calls.some((c) => c.method === "DELETE"
    && c.url.includes("backup-2026-12-22")));
  // 设置接口不回显备份 Token
  const st = await (await handleApi(req("/api/settings"), env)).json();
  assert.equal(st.backupTokenConfigured, true);
  assert.ok(!JSON.stringify(st).includes("BACKUPTOKEN"));
  // buildBackup 含 pinned/icon 字段
  const backup = await buildBackup(env);
  assert.ok("pinned" in backup.apps[0] && "iconStatus" in backup.apps[0]);
  assert.equal(utf8ToBase64("中文"), Buffer.from("中文").toString("base64"));
});

// ---------- 6. 额度用量 ----------
test("额度用量：概览返回估算与百分比、拉源攒批计数、删除计数", async () => {
  const { env, db } = mockEnv({ apps: [{ name: "A" }, { name: "B" }] });
  await handleSource(new Request("https://x/source.json"), env);
  // 拉源缓冲未满不写 usage（攒批）
  assert.equal(one(db, "SELECT COUNT(*) c FROM usage_daily").c, 0);
  await handleApi(req("/api/apps/batch-delete", "POST", { ids: [1] }), env);
  const ov = await (await handleApi(req("/api/overview"), env)).json();
  assert.equal(ov.usage.estimated, true);
  assert.ok(ov.usage.d1Writes >= 1);
  assert.equal(ov.usage.limits.d1Writes, 100000);
  assert.equal(typeof ov.usage.percent.d1Writes, "number");
  const log = one(db, "SELECT action FROM op_logs WHERE action='批量删除应用'");
  assert.ok(log);
});

// ---------- 自动备份保存/测试（Load failed 修复） ----------
test("保存备份设置：批量写成功返回已配置，坏仓库格式报错", async () => {
  const { env, db } = mockEnv();
  const r = await handleApi(req("/api/backup/save", "POST",
    { repo: "me/my-source-backup", token: "tok123", enabled: "1", keep: 3, hour: 4 }), env);
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.configured, true);
  assert.equal(d.backupTokenConfigured, true);
  assert.equal(d.backupKeep, 3);
  const st = Object.fromEntries(rows(db, "SELECT key,value FROM settings").map((x) => [x.key, x.value]));
  assert.equal(st.backupRepo, "me/my-source-backup");
  assert.equal(st.backupEnabled, "1");
  const bad = await handleApi(req("/api/backup/save", "POST", { repo: "不是仓库" }), env);
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /格式不对/);
});
test("测试备份连接：无 Token/坏格式中文报错", async () => {
  const { env } = mockEnv();
  const r1 = await handleApi(req("/api/backup/test", "POST", { repo: "me/b", token: "" }), env);
  assert.match((await r1.json()).error, /还没有填写备份 Token/);
  const r2 = await handleApi(req("/api/backup/test", "POST", { repo: "x", token: "t" }), env);
  assert.match((await r2.json()).error, /格式不对/);
});
test("仓库格式：数字 owner/连字符 repo/全角斜杠/不可见字符通过，空仓库单独报错", async () => {
  const { parseRepoSetting } = await import("../src/github.js");
  const { testBackupConnection } = await import("../src/backup.js");
  assert.deepEqual(parseRepoSetting("shiren23333/my-source-backup"),
    { owner: "shiren23333", repo: "my-source-backup" });
  assert.ok(parseRepoSetting("shiren23333／my-source-backup"));
  assert.ok(parseRepoSetting(" shiren23333 / my-source-backup "));
  assert.ok(parseRepoSetting("shiren23333/my-source-backup\u200b"));
  assert.equal(parseRepoSetting("不是仓库"), null);
  await assert.rejects(() => testBackupConnection({ repo: "", token: "t" }), /还没有填写备份仓库/);
  // 表单值测试：未保存也能测（mock fetch）
  const ok = await testBackupConnection(
    { repo: "shiren23333/my-source-backup", token: "t" },
    async () => ({ ok: true, status: 200, headers: { get: () => null },
      json: async () => ({ private: true, permissions: { push: true } }) }));
  assert.equal(ok.ok, true);
});
