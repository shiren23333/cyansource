// GitHub Releases 托管单元测试：mock GitHub API，不用真实 Token、不碰真实仓库
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseRepoSetting, sanitizeTagPart, makeReleaseTag, sanitizeAssetName,
  testGithubConnection, uploadToGithubRelease, GITHUB_MAX_BYTES,
} from "../src/github.js";
import { handleApi } from "../src/admin.js";

const TOKEN = "TEST_ONLY_FAKE_TOKEN_not_real";

test("仓库格式校验", () => {
  assert.deepEqual(parseRepoSetting("shiren23333/my-source-files"),
    { owner: "shiren23333", repo: "my-source-files" });
  assert.deepEqual(parseRepoSetting("https://github.com/o/r.git"),
    { owner: "o", repo: "r" });
  assert.equal(parseRepoSetting("onlyowner"), null);
  assert.equal(parseRepoSetting("a/b/c"), null);
  assert.equal(parseRepoSetting(""), null);
});

test("tag 清洗：中文保留、非法字符替换、无版本加时间戳", () => {
  assert.equal(sanitizeTagPart("我的 应用!@#"), "我的-应用");
  assert.equal(sanitizeTagPart("..a..b.."), "a.b");
  assert.equal(makeReleaseTag("My App", "1.2.3"), "My-App-1.2.3");
  assert.equal(makeReleaseTag("应用", "v2.0"), "应用-v2.0");
  const noVer = makeReleaseTag("应用", "", new Date(2026, 11, 24, 11, 2, 3));
  assert.equal(noVer, "应用-20261224-110203");
  assert.match(makeReleaseTag("!!!", ""), /^app-\d{8}-\d{6}$/);
  assert.equal(sanitizeAssetName("../../etc/My App.ipa"), "My App.ipa");
});

// 记录调用的 mock fetch 工厂
function mockGithub(handler) {
  const calls = [];
  const impl = async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method || "GET", headers: opts.headers || {}, body: opts.body });
    return handler(String(url), opts, calls);
  };
  impl.calls = calls;
  return impl;
}

test("测试连接：有写入权限通过，无权限/Token 无效报错中文", async () => {
  const ok = mockGithub(() => Response.json({ private: false, permissions: { push: true } }));
  const r = await testGithubConnection({ repo: "o/r", token: TOKEN }, ok);
  assert.equal(r.ok, true);
  assert.match(r.message, /公开仓库/);
  assert.equal(ok.calls[0].headers.authorization, `Bearer ${TOKEN}`);

  const noPush = mockGithub(() => Response.json({ private: false, permissions: { push: false } }));
  await assert.rejects(testGithubConnection({ repo: "o/r", token: TOKEN }, noPush), /没有写入权限/);

  const bad = mockGithub(() => new Response("{}", { status: 401 }));
  await assert.rejects(testGithubConnection({ repo: "o/r", token: TOKEN }, bad), /Token 无效/);

  const missing = mockGithub(() => new Response("{}", { status: 404 }));
  await assert.rejects(testGithubConnection({ repo: "o/nope", token: TOKEN }, missing), /仓库不存在/);
});

test("上传：新建 Release 后流式上传 asset，带 Content-Length", async () => {
  const fetchImpl = mockGithub((url, opts) => {
    if (url.includes("/releases/tags/")) return new Response("{}", { status: 404 });
    if (url.endsWith("/releases") && opts.method === "POST")
      return Response.json({
        id: 1, tag_name: JSON.parse(opts.body).tag_name, assets: [],
        upload_url: "https://uploads.github.com/repos/o/r/releases/1/assets{?name,label}",
      }, { status: 201 });
    if (url.startsWith("https://uploads.github.com/"))
      return Response.json({
        name: "My App-1.0.ipa", size: 5,
        browser_download_url: "https://github.com/o/r/releases/download/My-App-1.0/My.App-1.0.ipa",
      }, { status: 201 });
    throw new Error("unexpected " + url);
  });
  const stream = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(5)); c.close(); } });
  const r = await uploadToGithubRelease({
    repo: "o/r", token: TOKEN, filename: "My App-1.0.ipa", size: 5,
    body: stream, appName: "My App", version: "1.0",
  }, fetchImpl);
  assert.equal(r.tag, "My-App-1.0");
  assert.match(r.url, /releases\/download/);
  const up = fetchImpl.calls.find((c) => c.url.startsWith("https://uploads.github.com/"));
  assert.equal(up.headers["content-length"], "5");
  assert.equal(up.body, stream); // 流式转发，未读入内存
  assert.match(up.url, /name=My%20App-1\.0\.ipa/);
});

test("上传：同名 asset 先删后传（覆盖）", async () => {
  const fetchImpl = mockGithub((url, opts) => {
    if (url.includes("/releases/tags/"))
      return Response.json({
        id: 2, assets: [{ id: 99, name: "App-1.0.ipa" }, { id: 100, name: "other.ipa" }],
        upload_url: "https://uploads.github.com/repos/o/r/releases/2/assets{?name,label}",
      });
    if (url.endsWith("/releases/assets/99") && opts.method === "DELETE")
      return new Response(null, { status: 204 });
    if (url.startsWith("https://uploads.github.com/"))
      return Response.json({ name: "App-1.0.ipa", size: 3, browser_download_url: "https://x/App.ipa" }, { status: 201 });
    throw new Error("unexpected " + url);
  });
  const r = await uploadToGithubRelease({
    repo: "o/r", token: TOKEN, filename: "App-1.0.ipa", size: 3,
    body: new Uint8Array(3), appName: "App", version: "1.0",
  }, fetchImpl);
  assert.equal(r.url, "https://x/App.ipa");
  assert.ok(fetchImpl.calls.some((c) => c.method === "DELETE" && c.url.endsWith("/assets/99")));
  assert.ok(!fetchImpl.calls.some((c) => c.url.endsWith("/assets/100")));
});

test("上传：tag 冲突 422 时加时间戳后缀重试", async () => {
  let creates = 0;
  const fetchImpl = mockGithub((url, opts) => {
    if (url.includes("/releases/tags/")) return new Response("{}", { status: 404 });
    if (url.endsWith("/releases") && opts.method === "POST") {
      creates++;
      if (creates === 1) return new Response("{}", { status: 422 });
      return Response.json({
        id: 3, assets: [],
        upload_url: "https://uploads.github.com/repos/o/r/releases/3/assets{?name,label}",
      }, { status: 201 });
    }
    if (url.startsWith("https://uploads.github.com/"))
      return Response.json({ name: "A.ipa", size: 1, browser_download_url: "https://x/A.ipa" }, { status: 201 });
    throw new Error("unexpected " + url);
  });
  const r = await uploadToGithubRelease({
    repo: "o/r", token: TOKEN, filename: "A.ipa", size: 1,
    body: new Uint8Array(1), appName: "App", version: "1.0",
  }, fetchImpl);
  assert.match(r.tag, /^App-1\.0-\d{8}-\d{6}$/);
});

test("上传：超限/未配置/限流/无权限错误提示", async () => {
  await assert.rejects(uploadToGithubRelease({
    repo: "o/r", token: TOKEN, filename: "big.ipa", size: GITHUB_MAX_BYTES + 1,
    body: null, appName: "Big", version: "1",
  }, mockGithub(() => { throw new Error("should not fetch"); })), /95MB.*分片上传/);

  await assert.rejects(uploadToGithubRelease({
    repo: "o/r", token: "", filename: "a.ipa", size: 1, body: null, appName: "A", version: "1",
  }), /还没有配置 GitHub Token/);

  const limited = mockGithub(() => new Response("{}", {
    status: 403, headers: { "x-ratelimit-remaining": "0" },
  }));
  await assert.rejects(uploadToGithubRelease({
    repo: "o/r", token: TOKEN, filename: "a.ipa", size: 1,
    body: new Uint8Array(1), appName: "A", version: "1",
  }, limited), /限流/);

  const forbidden = mockGithub(() => new Response("{}", { status: 403 }));
  await assert.rejects(uploadToGithubRelease({
    repo: "o/r", token: TOKEN, filename: "a.ipa", size: 1,
    body: new Uint8Array(1), appName: "A", version: "1",
  }, forbidden), /没有该仓库的写入权限/);
});

// ---- 后台接口层：mock D1，验证 Token 永不回显/不导出 ----
function mockEnv() {
  const settings = new Map([["passwordHash", "x"], ["githubRepo", "o/r"], ["githubToken", TOKEN]]);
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
            return { meta: { last_row_id: 1 } };
          },
        };
        return stmt;
      },
    },
  };
  return { env, settings };
}
const authed = (path, opt = {}) => new Request("https://x" + path, {
  ...opt, headers: { cookie: "session=abc", "content-type": "application/json", ...(opt.headers || {}) },
});

test("settings GET 与备份导出不含 Token", async () => {
  const { env } = mockEnv();
  const s = await (await handleApi(authed("/api/settings"), env)).text();
  assert.ok(!s.includes(TOKEN), "settings GET 泄露 Token");
  const sj = JSON.parse(s);
  assert.equal(sj.githubTokenConfigured, true);
  assert.equal(sj.githubRepo, "o/r");

  const exp = await (await handleApi(authed("/api/export"), env)).text();
  assert.ok(!exp.includes(TOKEN), "备份导出泄露 Token");
  assert.equal(JSON.parse(exp).settings.githubRepo, "o/r");

  const status = await (await handleApi(authed("/api/files/status"), env)).json();
  assert.equal(status.github, true);
  assert.equal(status.githubMaxMB, 95);
});

test("保存 Token 为空不修改、填新值替换、清除生效；未登录 401", async () => {
  const { env, settings } = mockEnv();
  let r = await handleApi(authed("/api/github-hosting/save", {
    method: "POST", body: JSON.stringify({ repo: "o/r2", token: "" }),
  }), env);
  assert.equal(r.status, 200);
  assert.equal(settings.get("githubToken"), TOKEN);
  assert.equal(settings.get("githubRepo"), "o/r2");

  r = await handleApi(authed("/api/github-hosting/save", {
    method: "POST", body: JSON.stringify({ repo: "bad repo", token: "" }),
  }), env);
  assert.equal(r.status, 400);

  r = await handleApi(authed("/api/github-hosting/clear-token", { method: "POST", body: "{}" }), env);
  assert.equal((await r.json()).githubTokenConfigured, false);
  assert.equal(settings.get("githubToken"), "");

  for (const p of ["/api/github-hosting/save", "/api/github-hosting/test", "/api/github-hosting/clear-token"]) {
    const unauth = await handleApi(new Request("https://x" + p, { method: "POST", body: "{}" }), env);
    assert.equal(unauth.status, 401);
  }
});

test("上传接口走 GitHub 托管返回直链（mock GitHub）", async () => {
  const { env } = mockEnv();
  const realFetch = globalThis.fetch;
  globalThis.fetch = mockGithub((url, opts) => {
    if (url.includes("/releases/tags/")) return new Response("{}", { status: 404 });
    if (url.endsWith("/releases") && opts.method === "POST")
      return Response.json({
        id: 1, assets: [],
        upload_url: "https://uploads.github.com/repos/o/r/releases/1/assets{?name,label}",
      }, { status: 201 });
    if (url.startsWith("https://uploads.github.com/"))
      return Response.json({
        name: "Demo-2.0.ipa", size: 4,
        browser_download_url: "https://github.com/o/r/releases/download/Demo-2.0/Demo-2.0.ipa",
      }, { status: 201 });
    throw new Error("unexpected " + url);
  });
  try {
    const fd = new FormData();
    fd.append("file", new File([new Uint8Array(4)], "Demo-2.0.ipa"));
    fd.append("name", "Demo"); fd.append("version", "2.0");
    const r = await handleApi(new Request("https://x/api/files/upload", {
      method: "POST", headers: { cookie: "session=abc" }, body: fd,
    }), env);
    const d = await r.json();
    assert.equal(r.status, 200);
    assert.equal(d.storage, "github");
    assert.match(d.url, /Demo-2\.0\.ipa$/);
  } finally { globalThis.fetch = realFetch; }
});

test("未配置托管时上传返回 501 引导配置", async () => {
  const { env, settings } = mockEnv();
  settings.set("githubToken", "");
  const fd = new FormData();
  fd.append("file", new File([new Uint8Array(4)], "Demo.ipa"));
  const r = await handleApi(new Request("https://x/api/files/upload", {
    method: "POST", headers: { cookie: "session=abc" }, body: fd,
  }), env);
  assert.equal(r.status, 501);
  assert.match((await r.json()).error, /GitHub 文件托管/);
});
