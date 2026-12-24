// 低版本防覆盖测试：GitHub Releases 同名只留最高版、同步防降级
import { test } from "node:test";
import assert from "node:assert/strict";
import { releasesToApps, parseTagVersion } from "../src/normalize.js";
import { syncList } from "../src/sync.js";

const rel = (tag, file, published, url) => ({
  tag_name: tag, name: tag, published_at: published,
  assets: [{ name: file, browser_download_url: url || `https://x/${file}`, size: 100 }],
});

test("parseTagVersion 解析各种 tag", () => {
  assert.equal(parseTagVersion("v4.8.1"), "4.8.1");
  assert.equal(parseTagVersion("4.8.1"), "4.8.1");
  assert.equal(parseTagVersion("应用名-4.8.1"), "4.8.1");
  assert.equal(parseTagVersion("MyApp_v1.2"), "1.2");
  assert.equal(parseTagVersion("release-2026"), ""); // 纯年份后缀不算版本
  assert.equal(parseTagVersion("latest"), "");
});

test("GitHub Releases 同名多版本只留最高版（新到旧/旧到新都一样）", () => {
  const releases = [
    rel("MyApp-4.8.1", "MyApp-4.8.1.ipa", "2026-03-01T00:00:00Z"),
    rel("MyApp-4.7.0", "MyApp-4.7.0.ipa", "2026-02-01T00:00:00Z"),
    rel("v4.6", "MyApp-4.6.ipa", "2026-01-01T00:00:00Z"),
    rel("Other-1.0", "Other-1.0.ipa", "2026-01-15T00:00:00Z"),
  ];
  for (const input of [releases, [...releases].reverse()]) {
    const apps = releasesToApps(input, "o", "r");
    assert.equal(apps.length, 2); // MyApp + Other，不同应用互不影响
    const my = apps.find((a) => a.name === "MyApp");
    assert.equal(my.version, "4.8.1");
    assert.equal(my.downloadURL, "https://x/MyApp-4.8.1.ipa");
  }
});

test("GitHub Releases 版本从 tag 后缀/文件名解析，低版本不进列表", () => {
  const apps = releasesToApps([
    rel("应用甲-2.0", "app.ipa", "2026-02-01T00:00:00Z", "https://x/new.ipa"), // 文件名无版本，靠 tag
    rel("应用甲-1.0", "app.ipa", "2026-01-01T00:00:00Z", "https://x/old.ipa"),
    rel("v3.0", "应用乙-3.0.ipa", "2026-02-01T00:00:00Z"),
    rel("v2.0", "应用乙-2.0.ipa", "2026-01-01T00:00:00Z"),
  ], "o", "r");
  assert.equal(apps.length, 2);
  assert.equal(apps.find((a) => a.name === "应用甲").version, "2.0");
  assert.equal(apps.find((a) => a.name === "应用甲").downloadURL, "https://x/new.ipa");
  assert.equal(apps.find((a) => a.name === "应用乙").version, "3.0");
});

test("GitHub Releases 解析不到版本时以发布时间最新为准", () => {
  const apps = releasesToApps([
    rel("latest", "MyApp.ipa", "2026-01-01T00:00:00Z", "https://x/old.ipa"),
    rel("nightly", "MyApp.ipa", "2026-03-01T00:00:00Z", "https://x/new.ipa"),
  ], "o", "r");
  assert.equal(apps.length, 1);
  assert.equal(apps[0].downloadURL, "https://x/new.ipa");
});

// mock D1：记录 batch 语句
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
  id: 1, name: "App", type: "", version: "4.8.1", versionDate: "2026-03-01",
  versionDescription: "", lock: 0, downloadURL: "https://x/new.ipa",
  isLanZouCloud: 0, iconURL: "", tintColor: "", size: 100,
  bundleIdentifier: "", category: "其他", ...over,
});

test("同步低版本不降级覆盖", async () => {
  const { env, batches } = mockEnv([row({})]);
  const r = await syncList(env, [
    { name: "App", version: "4.7.0", versionDate: "2026-02-01", downloadURL: "https://x/old.ipa", size: 90 },
  ]);
  assert.deepEqual([r.imported, r.updated, r.skipped], [0, 0, 1]);
  assert.equal(batches.length, 0); // 无任何写库语句
});

test("同步高版本正常更新，同版本跳过", async () => {
  const { env, batches } = mockEnv([row({})]);
  const r = await syncList(env, [
    { name: "App", version: "4.9", versionDate: "2026-04-01", downloadURL: "https://x/v49.ipa", size: 110 },
  ]);
  assert.deepEqual([r.imported, r.updated, r.skipped], [0, 1, 0]);
  assert.equal(batches.length, 1);
  assert.match(batches[0].sql, /^UPDATE apps SET/);

  const same = mockEnv([row({})]);
  const r2 = await syncList(same.env, [
    { name: "App", version: "4.8.1", versionDate: "2026-03-01", downloadURL: "https://x/new.ipa", size: 100 },
  ]);
  assert.deepEqual([r2.imported, r2.updated, r2.skipped], [0, 0, 1]);
  assert.equal(same.batches.length, 0);
});

test("同步一批内先高后低不降级，先低后高更新到高", async () => {
  const hi = { name: "App", version: "2.0", versionDate: "2026-02-01", downloadURL: "https://x/2.ipa", size: 2 };
  const lo = { name: "App", version: "1.0", versionDate: "2026-01-01", downloadURL: "https://x/1.ipa", size: 1 };

  const a = mockEnv([]);
  const ra = await syncList(a.env, [hi, lo]);
  assert.deepEqual([ra.imported, ra.updated, ra.skipped], [1, 0, 1]);

  const b = mockEnv([]);
  const rb = await syncList(b.env, [lo, hi]);
  assert.deepEqual([rb.imported, rb.updated, rb.skipped], [1, 1, 0]);
});

test("同步版本无法比较时日期更旧跳过，无版本不覆盖有版本", async () => {
  const { env, batches } = mockEnv([row({ version: "正式版", versionDate: "2026-03-01" })]);
  const r = await syncList(env, [
    { name: "App", version: "测试版", versionDate: "2026-01-01", downloadURL: "https://x/old.ipa", size: 90 },
  ]);
  assert.deepEqual([r.imported, r.updated, r.skipped], [0, 0, 1]);
  assert.equal(batches.length, 0);

  const m2 = mockEnv([row({})]); // 现有 4.8.1
  const r2 = await syncList(m2.env, [
    { name: "App", version: "", versionDate: "2026-03-01", downloadURL: "https://x/unknown.ipa", size: 90 },
  ]);
  assert.deepEqual([r2.imported, r2.updated, r2.skipped], [0, 0, 1]);
  assert.equal(m2.batches.length, 0);
});
