// GitHub 抓取 Token 测试：与上传 Token 分开，只给 api.github.com 带 Authorization
import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchSourceList, checkSyncSources, runSync } from "../src/sync.js";
import { handleApi } from "../src/admin.js";

const FETCH_TOKEN = "fetch-token-secret-for-test";
const UPLOAD_TOKEN = "upload-token-secret-for-test";

function headerValue(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === "function") return headers.get(name) || undefined;
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key ? headers[key] : undefined;
}

async function withMockFetch(handler, fn) {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const call = { url: String(url), opts, authorization: headerValue(opts.headers, "authorization") };
    calls.push(call);
    return handler(call);
  };
  try { return await fn(calls); }
  finally { globalThis.fetch = realFetch; }
}

function repoFetch(call) {
  if (call.url === "https://api.github.com/repos/o/r")
    return Response.json({ default_branch: "main" });
  if (call.url === "https://raw.githubusercontent.com/o/r/main/source.json")
    return Response.json({ apps: [{ name: "源内应用", version: "1.0", downloadURL: "https://x/a.ipa" }] });
  return new Response("not found", { status: 404 });
}

test("带抓取 Token 时仓库与 Releases API 带 Authorization，raw 直读不带", async () => {
  await withMockFetch((call) => {
    if (call.url === "https://api.github.com/repos/o/r")
      return Response.json({ default_branch: "main" });
    if (call.url.startsWith("https://raw.githubusercontent.com/"))
      return new Response("not found", { status: 404 });
    if (call.url.startsWith("https://api.github.com/repos/o/r/releases"))
      return Response.json([{
        tag_name: "v1.0", published_at: "2026-01-01T00:00:00Z",
        assets: [{ name: "Demo-1.0.ipa", browser_download_url: "https://x/Demo.ipa", size: 5 }],
      }]);
    throw new Error("unexpected " + call.url);
  }, async (calls) => {
    const apps = await fetchSourceList("https://github.com/o/r", { githubFetchToken: FETCH_TOKEN });
    assert.equal(apps.length, 1);
    const apiCalls = calls.filter((c) => c.url.startsWith("https://api.github.com/"));
    assert.equal(apiCalls.length, 2);
    assert.ok(apiCalls.every((c) => c.authorization === `Bearer ${FETCH_TOKEN}`));
    const rawCalls = calls.filter((c) => c.url.startsWith("https://raw.githubusercontent.com/"));
    assert.ok(rawCalls.length > 0);
    assert.ok(rawCalls.every((c) => c.authorization === undefined));
  });
});

test("不带抓取 Token 时 GitHub API 不带 Authorization", async () => {
  await withMockFetch(repoFetch, async (calls) => {
    const apps = await fetchSourceList("https://github.com/o/r");
    assert.equal(apps[0].name, "源内应用");
    assert.ok(calls.every((c) => c.authorization === undefined));
  });
});

test("GitHub API 错误区分 Token 无效、无权限与限流", async () => {
  const cases = [
    { status: 401, token: FETCH_TOKEN, pattern: /抓取 Token 无效或已过期/ },
    { status: 403, headers: { "x-ratelimit-remaining": "0" }, token: FETCH_TOKEN, pattern: /限流（已带抓取 Token/ },
    { status: 403, headers: { "x-ratelimit-remaining": "0" }, token: "", pattern: /限流（未带抓取 Token/ },
    { status: 429, headers: { "retry-after": "60" }, token: FETCH_TOKEN, pattern: /限流（已带抓取 Token/ },
    { status: 403, token: FETCH_TOKEN, pattern: /抓取 Token 无权限/ },
    { status: 404, token: FETCH_TOKEN, pattern: /仓库不存在，或抓取 Token 无权访问/ },
  ];
  for (const c of cases) {
    await withMockFetch(
      () => new Response("{}", { status: c.status, headers: c.headers || {} }),
      async () => {
        await assert.rejects(
          fetchSourceList("https://github.com/o/r", { githubFetchToken: c.token }),
          (e) => c.pattern.test(e.message) && !e.message.includes(FETCH_TOKEN));
      });
  }
});

function mockEnv() {
  const settings = new Map([
    ["passwordHash", "x"],
    ["githubRepo", "o/hosting"],
    ["githubToken", UPLOAD_TOKEN],
    ["githubFetchToken", FETCH_TOKEN],
  ]);
  const env = {
    DB: {
      prepare(sql) {
        let args = [];
        const stmt = {
          bind(...a) { args = a; return stmt; },
          async first() {
            if (sql.includes("FROM sessions"))
              return args[0] === "abc" ? { expires: Date.now() + 3600e3 } : null;
            return null;
          },
          async all() {
            if (sql.includes("FROM settings"))
              return { results: [...settings].map(([key, value]) => ({ key, value })) };
            if (sql.includes("FROM apps")) return { results: [] };
            return { results: [] };
          },
          async run() {
            if (sql.startsWith("INSERT INTO settings")) settings.set(args[0], String(args[1]));
            return { meta: { last_row_id: 1, changes: 1 } };
          },
        };
        return stmt;
      },
      async batch(stmts) { for (const stmt of stmts) await stmt.run(); },
    },
  };
  return { env, settings };
}

const authed = (path, opt = {}) => new Request("https://x" + path, {
  ...opt, headers: { cookie: "session=abc", "content-type": "application/json", ...(opt.headers || {}) },
});

test("源检测与自动同步只用抓取 Token，不误用上传 Token", async () => {
  const { env } = mockEnv();
  await withMockFetch(repoFetch, async (calls) => {
    const checked = await checkSyncSources(env, ["https://github.com/o/r"]);
    assert.equal(checked[0].ok, true);
    const synced = await runSync(env, ["https://github.com/o/r"]);
    assert.equal(synced.imported, 1);
    const apiCalls = calls.filter((c) => c.url.startsWith("https://api.github.com/"));
    assert.equal(apiCalls.length, 2);
    assert.ok(apiCalls.every((c) => c.authorization === `Bearer ${FETCH_TOKEN}`));
    assert.ok(calls.every((c) => c.authorization !== `Bearer ${UPLOAD_TOKEN}`));
  });
});

test("后台导入预览与源地址导入带抓取 Token", async () => {
  const { env } = mockEnv();
  await withMockFetch(repoFetch, async (calls) => {
    let r = await handleApi(authed("/api/apps/import-preview", {
      method: "POST", body: JSON.stringify({ url: "https://github.com/o/r" }),
    }), env);
    assert.equal(r.status, 200);
    r = await handleApi(authed("/api/apps/import-url", {
      method: "POST", body: JSON.stringify({ url: "https://github.com/o/r" }),
    }), env);
    assert.equal(r.status, 200);
    const apiCalls = calls.filter((c) => c.url.startsWith("https://api.github.com/"));
    assert.equal(apiCalls.length, 2);
    assert.ok(apiCalls.every((c) => c.authorization === `Bearer ${FETCH_TOKEN}`));
  });
});

test("抓取 Token 设置不回显、不导出，保存留空不修改且不影响上传 Token", async () => {
  const { env, settings } = mockEnv();
  const settingsText = await (await handleApi(authed("/api/settings"), env)).text();
  assert.ok(!settingsText.includes(FETCH_TOKEN), "settings GET 泄露抓取 Token");
  assert.ok(!settingsText.includes(UPLOAD_TOKEN), "settings GET 泄露上传 Token");
  const settingsJson = JSON.parse(settingsText);
  assert.equal(settingsJson.githubFetchTokenConfigured, true);
  assert.equal(settingsJson.githubTokenConfigured, true);

  const exportText = await (await handleApi(authed("/api/export"), env)).text();
  assert.ok(!exportText.includes(FETCH_TOKEN), "备份导出泄露抓取 Token");
  assert.ok(!exportText.includes(UPLOAD_TOKEN), "备份导出泄露上传 Token");

  let r = await handleApi(authed("/api/github-fetch-token/save", {
    method: "POST", body: JSON.stringify({ token: "" }),
  }), env);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).githubFetchTokenConfigured, true);
  assert.equal(settings.get("githubFetchToken"), FETCH_TOKEN);

  r = await handleApi(authed("/api/github-fetch-token/save", {
    method: "POST", body: JSON.stringify({ token: "new-fetch-token" }),
  }), env);
  assert.equal(r.status, 200);
  assert.equal(settings.get("githubFetchToken"), "new-fetch-token");
  assert.equal(settings.get("githubToken"), UPLOAD_TOKEN);

  r = await handleApi(authed("/api/github-fetch-token/clear-token", {
    method: "POST", body: "{}",
  }), env);
  assert.equal((await r.json()).githubFetchTokenConfigured, false);
  assert.equal(settings.get("githubFetchToken"), "");
  assert.equal(settings.get("githubToken"), UPLOAD_TOKEN);

  for (const p of ["/api/github-fetch-token/save", "/api/github-fetch-token/clear-token"]) {
    const unauth = await handleApi(new Request("https://x" + p, { method: "POST", body: "{}" }), env);
    assert.equal(unauth.status, 401);
  }
});
