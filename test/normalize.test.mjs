// 单元测试：node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  extractList, normalizeApp, normalizeList, listFromTextLines,
  parseGithubRepo, githubBlobToRaw, releasesToApps,
  validateSyncIntervalHours, resolveSyncIntervalHours,
} from "../src/normalize.js";
import { validateSyncUrls, fetchSourceList, analyzeImport } from "../src/sync.js";

test("extractList 支持主流顶层结构", () => {
  assert.equal(extractList([1]).length, 1);
  assert.equal(extractList({ apps: [1, 2] }).length, 2);
  assert.equal(extractList({ data: [1] }).length, 1);
  assert.equal(extractList({ list: [1] }).length, 1);
  assert.equal(extractList({ results: [1] }).length, 1);
  assert.equal(extractList({ data: { apps: [1] } }).length, 1);
  assert.equal(extractList({ foo: 1 }), null);
});

test("normalizeApp 字段别名映射", () => {
  const a = normalizeApp({
    title: "别名应用", versionName: "1.2", download_url: "https://x/a.ipa",
    icon: "https://x/i.png", description: "说明", fileSize: "123", date: "2026-01-02T03:04:05Z",
  });
  assert.equal(a.name, "别名应用");
  assert.equal(a.version, "1.2");
  assert.equal(a.downloadURL, "https://x/a.ipa");
  assert.equal(a.iconURL, "https://x/i.png");
  assert.equal(a.versionDescription, "说明");
  assert.equal(a.size, 123);
  assert.equal(a.versionDate, "2026-01-02");
  assert.equal(normalizeApp({ version: "1" }), null); // 无名称无效
  assert.equal(normalizeApp("x"), null);
});

test("AltStore versions 取最新版", () => {
  const a = normalizeApp({
    name: "Alt应用", bundleIdentifier: "com.x.y", iconURL: "https://x/i.png",
    versions: [
      { version: "1.0", date: "2025-01-01", downloadURL: "https://x/old.ipa", size: 10 },
      { version: "2.0", date: "2026-01-01", downloadURL: "https://x/new.ipa", size: 20, localizedDescription: "新版" },
    ],
  });
  assert.equal(a.version, "2.0");
  assert.equal(a.downloadURL, "https://x/new.ipa");
  assert.equal(a.size, 20);
  assert.equal(a.versionDescription, "新版");
});

test("normalizeList 计无效条数，TXT 直链行可解析", () => {
  const { apps, invalid } = normalizeList([{ name: "A" }, { version: "1" }, null]);
  assert.equal(apps.length, 1);
  assert.equal(invalid, 2);
  const txt = listFromTextLines("https://x/MyApp-1.2.3.ipa\n不是链接\nhttps://x/Other.ipa");
  assert.equal(txt.length, 2);
  assert.equal(txt[0].name, "MyApp");
  assert.equal(txt[0].version, "1.2.3");
});

test("GitHub 仓库/blob 地址解析", () => {
  assert.deepEqual(parseGithubRepo("https://github.com/owner/repo"), { owner: "owner", repo: "repo" });
  assert.deepEqual(parseGithubRepo("https://github.com/owner/repo.git/"), { owner: "owner", repo: "repo" });
  assert.equal(parseGithubRepo("https://github.com/owner/repo/releases"), null);
  assert.equal(parseGithubRepo("https://example.com/owner/repo"), null);
  assert.equal(
    githubBlobToRaw("https://github.com/o/r/blob/main/source.json"),
    "https://raw.githubusercontent.com/o/r/main/source.json");
});

test("GitHub Releases 转应用条目（只取 .ipa）", () => {
  const apps = releasesToApps([{
    tag_name: "v3.1", name: "三点一", published_at: "2026-02-03T00:00:00Z",
    assets: [
      { name: "MyApp-3.1.ipa", browser_download_url: "https://x/MyApp.ipa", size: 999 },
      { name: "notes.txt", browser_download_url: "https://x/notes.txt", size: 1 },
    ],
  }], "owner", "repo");
  assert.equal(apps.length, 1);
  assert.equal(apps[0].name, "MyApp");
  assert.equal(apps[0].version, "3.1");
  assert.equal(apps[0].downloadURL, "https://x/MyApp.ipa");
  assert.equal(apps[0].size, 999);
  assert.equal(apps[0].versionDate, "2026-02-03");
});

test("同步频率校验 2~72 小时", () => {
  assert.equal(validateSyncIntervalHours(2), 2);
  assert.equal(validateSyncIntervalHours(72), 72);
  assert.throws(() => validateSyncIntervalHours(1), /2～72/);
  assert.throws(() => validateSyncIntervalHours(73), /2～72/);
  assert.throws(() => validateSyncIntervalHours(2.5), /整数/);
  assert.equal(resolveSyncIntervalHours({}), 24); // 旧数据默认 24
  assert.equal(resolveSyncIntervalHours({ syncIntervalHours: "6" }), 6);
  assert.equal(resolveSyncIntervalHours({ syncIntervalHours: "999" }), 24);
});

test("同步源最多 50 个", () => {
  const fifty = Array.from({ length: 50 }, (_, i) => `https://x${i}.example.com/s.json`);
  assert.equal(validateSyncUrls(fifty).length, 50);
  assert.throws(() => validateSyncUrls([...fifty, "https://x.example.com/s.json"]), /最多 50 个/);
});

// 用 mock D1 测预览计数（不写库）
function mockEnv(existing) {
  return { DB: { prepare: () => ({ all: async () => ({ results: existing }) }) } };
}
test("analyzeImport 预览计数：新增/重复/无效/预计行数", async () => {
  const env = mockEnv([{ name: "已有", version: "1.0" }]);
  const a = await analyzeImport(env, [
    { name: "已有", version: "1.0" },          // 与库重复
    { name: "新应用", version: "2.0" },        // 新增
    { name: "新应用", version: "2.0" },        // 源内重复
    { version: "3.0" },                        // 无效
    { name: "别名", download_url: "https://x/a.ipa" }, // 新增（别名归一化）
  ]);
  assert.equal(a.total, 5);
  assert.equal(a.toImport.length, 2);
  assert.equal(a.skipped, 2);
  assert.equal(a.invalid, 1);
  assert.equal(a.estimatedRows, 2);
});

// 用 mock fetch 测 GitHub 仓库抓取：仓库内无源文件时走 Releases
test("fetchSourceList GitHub 仓库走 Releases 兜底", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u === "https://api.github.com/repos/o/r")
      return Response.json({ default_branch: "main" });
    if (u.startsWith("https://raw.githubusercontent.com/"))
      return new Response("not found", { status: 404 });
    if (u.startsWith("https://api.github.com/repos/o/r/releases"))
      return Response.json([{
        tag_name: "v1.0", name: "首版", published_at: "2026-01-01T00:00:00Z",
        assets: [{ name: "Demo-1.0.ipa", browser_download_url: "https://x/Demo.ipa", size: 5 }],
      }]);
    throw new Error("unexpected " + u);
  };
  try {
    const apps = await fetchSourceList("https://github.com/o/r");
    assert.equal(apps.length, 1);
    assert.equal(apps[0].name, "Demo");
    assert.equal(apps[0].version, "1.0");
  } finally { globalThis.fetch = realFetch; }
});

test("fetchSourceList GitHub 仓库内源文件优先", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u === "https://api.github.com/repos/o/r")
      return Response.json({ default_branch: "dev" });
    if (u === "https://raw.githubusercontent.com/o/r/dev/source.json")
      return Response.json({ apps: [{ name: "源内应用", version: "9", downloadURL: "https://x/a.ipa" }] });
    return new Response("not found", { status: 404 });
  };
  try {
    const apps = await fetchSourceList("https://github.com/o/r/");
    assert.equal(apps[0].name, "源内应用");
  } finally { globalThis.fetch = realFetch; }
});
