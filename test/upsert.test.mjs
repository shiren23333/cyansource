// 上传登记更新语义测试：同名新版本自动更新、不新增重复、批量最高版本为准
import { test } from "node:test";
import assert from "node:assert/strict";
import { compareVersions, analyzeUpsert, upsertList } from "../src/sync.js";
import { handleApi } from "../src/admin.js";

function mockEnv(existing) {
  const batches = [];
  const env = {
    DB: {
      prepare(sql) {
        const stmt = {
          sql, args: [],
          bind(...a) { stmt.args = a; return stmt; },
          async all() { return { results: existing }; },
          async first() { return null; },
          async run() { return { meta: { last_row_id: 1 } }; },
        };
        return stmt;
      },
      async batch(stmts) { batches.push(...stmts); },
    },
  };
  return { env, batches };
}
const row = (over) => ({
  id: 1, name: "App", type: "", version: "1.0", versionDate: "2026-01-01",
  versionDescription: "", lock: 0, downloadURL: "https://x/old.ipa",
  isLanZouCloud: 0, iconURL: "https://x/icon.png", tintColor: "", size: 100,
  bundleIdentifier: "", category: "其他", ...over,
});

test("compareVersions 点分数字比较", () => {
  assert.ok(compareVersions("1.10", "1.9") > 0);
  assert.ok(compareVersions("2.0", "10.0") < 0);
  assert.equal(compareVersions("v1.2", "1.2.0"), 0);
  assert.ok(compareVersions("1.0", "") > 0);
});

test("同名新版本：预览计更新，登记 UPDATE 原条目不新增", async () => {
  const { env, batches } = mockEnv([row({})]);
  const list = [{ name: "App", version: "2.0", versionDate: "2026-02-01", downloadURL: "https://x/new.ipa", size: 200 }];
  const a = await analyzeUpsert(env, list);
  assert.equal(a.toImport.length, 0);
  assert.equal(a.toUpdate.length, 1);
  assert.equal(a.estimatedRows, 1);
  assert.deepEqual(a.toUpdate[0].changed.sort(), ["downloadURL", "size", "version", "versionDate"]);

  const r = await upsertList(env, list);
  assert.deepEqual([r.imported, r.updated, r.skipped], [0, 1, 0]);
  assert.equal(batches.length, 1);
  assert.match(batches[0].sql, /^UPDATE apps SET .* WHERE id=\?$/);
  assert.equal(batches[0].args.at(-1), 1); // 更新原 id
  assert.ok(batches[0].args.includes("https://x/new.ipa"));
  assert.ok(!batches[0].sql.includes("iconURL")); // 空字段保留原图标，不写
});

test("同名同版本同直链重复上传：跳过不写库；直链变化则更新", async () => {
  const { env, batches } = mockEnv([row({})]);
  const same = [{ name: "App", version: "1.0", versionDate: "2026-01-01", downloadURL: "https://x/old.ipa", size: 100 }];
  const a = await analyzeUpsert(env, same);
  assert.deepEqual([a.toImport.length, a.toUpdate.length, a.skipped], [0, 0, 1]);
  const r = await upsertList(env, same);
  assert.equal(r.updated, 0);
  assert.equal(batches.length, 0);

  const moved = [{ name: "App", version: "1.0", downloadURL: "https://github.com/o/r/releases/download/App-1.0/App.ipa", size: 100 }];
  const b = await analyzeUpsert(env, moved);
  assert.equal(b.toUpdate.length, 1);
  assert.deepEqual(b.toUpdate[0].changed, ["downloadURL"]);
});

test("新应用新增；批量同名多版本以最高版本为准", async () => {
  const { env } = mockEnv([row({})]);
  const a = await analyzeUpsert(env, [
    { name: "App", version: "1.5", downloadURL: "https://x/15.ipa", size: 150 },
    { name: "App", version: "2.0", downloadURL: "https://x/20.ipa", size: 200 },
    { name: "App", version: "1.9", downloadURL: "https://x/19.ipa", size: 190 },
    { name: "New", version: "1.0", downloadURL: "https://x/new.ipa", size: 10 },
  ]);
  assert.equal(a.toImport.length, 1);
  assert.equal(a.toImport[0].name, "New");
  assert.equal(a.toUpdate.length, 1);
  assert.equal(a.toUpdate[0].item.version, "2.0");
  assert.equal(a.toUpdate[0].item.downloadURL, "https://x/20.ipa");
  assert.equal(a.skipped, 2); // 1.5 与 1.9 被最高版本顶掉
});

test("批量同名同版本以最后一条为准", async () => {
  const { env } = mockEnv([]);
  const a = await analyzeUpsert(env, [
    { name: "App", version: "1.0", downloadURL: "https://x/first.ipa", size: 1 },
    { name: "App", version: "1.0", downloadURL: "https://x/last.ipa", size: 2 },
  ]);
  assert.equal(a.toImport.length, 1);
  assert.equal(a.toImport[0].downloadURL, "https://x/last.ipa");
  assert.equal(a.skipped, 1);
});

// 接口层：预览 mode=upsert 返回 toUpdate，导入 mode=upsert 返回 updated
test("预览/导入接口 upsert 模式", async () => {
  const existing = [row({})];
  const batches = [];
  const settings = new Map([["passwordHash", "x"]]);
  const env = {
    DB: {
      prepare(sql) {
        const stmt = {
          sql, args: [],
          bind(...a) { stmt.args = a; return stmt; },
          async first() {
            return sql.includes("FROM sessions") && stmt.args[0] === "abc"
              ? { expires: Date.now() + 3600e3 } : null;
          },
          async all() {
            if (sql.includes("FROM settings"))
              return { results: [...settings].map(([key, value]) => ({ key, value })) };
            return { results: existing };
          },
          async run() { return { meta: { last_row_id: 1 } }; },
        };
        return stmt;
      },
      async batch(stmts) { batches.push(...stmts); },
    },
  };
  const req = (path, body) => new Request("https://x" + path, {
    method: "POST", headers: { cookie: "session=abc", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const list = [{ name: "App", version: "3.0", downloadURL: "https://x/30.ipa", size: 300 }];
  const preview = await (await handleApi(req("/api/apps/import-preview", { apps: list, mode: "upsert" }), env)).json();
  assert.deepEqual([preview.toImport, preview.toUpdate], [0, 1]);
  const done = await (await handleApi(req("/api/apps/import", { apps: list, mode: "upsert" }), env)).json();
  assert.deepEqual([done.imported, done.updated], [0, 1]);
  assert.match(batches[0].sql, /^UPDATE apps /);
  // 默认导入模式不变：同名不同版本仍按新增处理（不覆盖）
  const plain = await (await handleApi(req("/api/apps/import-preview", { apps: list }), env)).json();
  assert.deepEqual([plain.toImport, plain.toUpdate], [1, 0]);
});
