// 大文件分片上传测试：mock GitHub + node:sqlite 模拟 D1，不碰真实仓库
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import {
  CHUNK_SIZE, CHUNKED_MAX_BYTES, chunkCountFor, chunkSizeAt, parseRange,
  rangeSegments, initChunkedUpload, uploadChunk, completeChunkedUpload,
  handleChunkedDownload,
} from "../src/chunked.js";
import { handleApi } from "../src/admin.js";
import { checkDownloadLink } from "../src/linkcheck.js";

const SCHEMA = readFileSync(new URL("../src/schema.sql", import.meta.url), "utf8");
const TOKEN = "TEST_ONLY_FAKE_TOKEN_not_real";

function mockEnv(settings = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(SCHEMA);
  const ins = db.prepare("INSERT INTO settings(key,value) VALUES(?,?)");
  for (const [k, v] of Object.entries({ passwordHash: "x", ...settings })) ins.run(k, String(v));
  db.prepare("INSERT INTO sessions(token,expires,remember) VALUES('abc',?,1)")
    .run(Date.now() + 3600e3);
  const wrap = (sql) => {
    const stmt = { args: [],
      bind(...a) { stmt.args = a; return stmt; },
      async all() { return { results: db.prepare(sql).all(...stmt.args) }; },
      async first() { return db.prepare(sql).get(...stmt.args) ?? null; },
      async run() { const r = db.prepare(sql).run(...stmt.args);
        return { meta: { changes: Number(r.changes) } }; },
    };
    return stmt;
  };
  return { env: { DB: { prepare: wrap,
    async batch(stmts) { const o = []; for (const s of stmts) o.push(await s.run()); return o; } } }, db };
}

// mock GitHub：Release 不存在则建，asset 上传返回递增 id，记录删除
function mockGithub() {
  const calls = []; let assetSeq = 100;
  const impl = async (url, opts = {}) => {
    url = String(url); calls.push({ url, method: opts.method || "GET" });
    if (url.includes("/releases/tags/")) return new Response("{}", { status: 404 });
    if (url.endsWith("/releases") && opts.method === "POST")
      return Response.json({ id: 1, assets: [],
        upload_url: "https://uploads.github.com/repos/o/r/releases/1/assets{?name,label}" }, { status: 201 });
    if (url.startsWith("https://uploads.github.com/")) {
      const name = new URL(url).searchParams.get("name");
      return Response.json({ id: ++assetSeq, name, size: Number(opts.headers["content-length"]),
        browser_download_url: `https://github.com/o/r/releases/download/t/${encodeURIComponent(name)}` }, { status: 201 });
    }
    if (url.includes("/releases/assets/") && opts.method === "DELETE")
      return new Response(null, { status: 204 });
    throw new Error("unexpected " + url);
  };
  impl.calls = calls;
  return impl;
}
const streamOf = (n) => new ReadableStream({ start(c) { c.enqueue(new Uint8Array(Math.min(n, 8))); c.close(); } });

test("分片计算与 Range 解析", () => {
  assert.equal(CHUNK_SIZE, 64 * 1024 * 1024);
  assert.equal(chunkCountFor(100 * 1024 * 1024), 2);
  assert.equal(chunkSizeAt(100 * 1024 * 1024, 1), 36 * 1024 * 1024);
  assert.equal(chunkCountFor(CHUNKED_MAX_BYTES), 32);
  assert.deepEqual(parseRange("bytes=2-5", 10), { start: 2, end: 5 });
  assert.deepEqual(parseRange("bytes=8-", 10), { start: 8, end: 9 });
  assert.deepEqual(parseRange("bytes=-3", 10), { start: 7, end: 9 });
  assert.deepEqual(parseRange("bytes=0-99", 10), { start: 0, end: 9 });
  assert.equal(parseRange("bytes=10-20", 10), "invalid");
  assert.equal(parseRange("bytes=5-2", 10), "invalid");
  assert.equal(parseRange("items=0-1", 10), "invalid");
  assert.equal(parseRange(null, 10), null);
  const parts = [0, 1, 2].map((i) => ({ index: i, size: i === 2 ? 2 : 4, url: "u" + i }));
  assert.deepEqual(rangeSegments(parts, 4, 3, 9),
    [{ url: "u0", from: 3, to: 3 }, { url: "u1", from: 0, to: 3 }, { url: "u2", from: 0, to: 1 }]);
});

test("初始化校验：小文件/超 2GB 拒绝，大文件建清单", async () => {
  const { env } = mockEnv();
  await assert.rejects(initChunkedUpload(env, { filename: "a.ipa", size: 50 * 1024 * 1024 }), /普通上传/);
  await assert.rejects(initChunkedUpload(env, { filename: "a.ipa", size: CHUNKED_MAX_BYTES + 1 }), /2GB/);
  const r = await initChunkedUpload(env, { filename: "Big App.ipa", size: 100 * 1024 * 1024, appName: "Big App", version: "1.0" });
  assert.match(r.uploadId, /^[0-9a-f]{32}$/);
  assert.equal(r.chunkCount, 2);
});

test("分片上传+完成全流程，错片/缺片拒绝", async () => {
  const { env, db } = mockEnv();
  const gh = mockGithub();
  const size = 100 * 1024 * 1024;
  const { uploadId } = await initChunkedUpload(env,
    { filename: "Big-1.0.ipa", size, appName: "Big", version: "1.0" });
  const up = (index, sz) => uploadChunk(env,
    { id: uploadId, index, size: sz, body: streamOf(sz), repo: "o/r", token: TOKEN }, gh);
  await assert.rejects(up(2, CHUNK_SIZE), /序号不对/);
  await assert.rejects(up(0, 123), /分片大小不对/);
  await assert.rejects(completeChunkedUpload(env,
    { id: uploadId, origin: "https://x", repo: "o/r", token: TOKEN }, gh), /分片不完整/);
  await up(0, CHUNK_SIZE);
  await up(0, CHUNK_SIZE); // 重传同一片幂等
  const r2 = await up(1, size - CHUNK_SIZE);
  assert.equal(r2.uploaded, 2);
  const done = await completeChunkedUpload(env,
    { id: uploadId, origin: "https://x", repo: "o/r", token: TOKEN }, gh);
  assert.equal(done.url, `https://x/files/${uploadId}/Big-1.0.ipa`);
  assert.equal(done.size, size);
  assert.equal(db.prepare("SELECT status FROM chunked_files WHERE id=?").get(uploadId).status, "ready");
  const names = gh.calls.filter((c) => c.url.startsWith("https://uploads.github.com/"))
    .map((c) => new URL(c.url).searchParams.get("name"));
  assert.ok(names.every((n) => /\.part00[01]$/.test(n)), names.join(","));
});

test("同名同版本重传替换旧清单并删旧分片", async () => {
  const { env, db } = mockEnv();
  const gh = mockGithub();
  const size = 100 * 1024 * 1024;
  const doUpload = async () => {
    const { uploadId } = await initChunkedUpload(env,
      { filename: "Big-1.0.ipa", size, appName: "Big", version: "1.0" });
    await uploadChunk(env, { id: uploadId, index: 0, size: CHUNK_SIZE, body: streamOf(8), repo: "o/r", token: TOKEN }, gh);
    await uploadChunk(env, { id: uploadId, index: 1, size: size - CHUNK_SIZE, body: streamOf(8), repo: "o/r", token: TOKEN }, gh);
    return completeChunkedUpload(env, { id: uploadId, origin: "https://x", repo: "o/r", token: TOKEN }, gh);
  };
  const first = await doUpload();
  const second = await doUpload();
  assert.notEqual(first.url, second.url);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM chunked_files").get().c, 1);
  assert.equal(gh.calls.filter((c) => c.method === "DELETE").length, 2);
});

// 手工塞一条 ready 清单：chunk_size=4，内容 0123456789
function seedReady(env, db, { status = "ready" } = {}) {
  const id = "a".repeat(32);
  const parts = [0, 1, 2].map((i) => ({ index: i, size: i === 2 ? 2 : 4,
    assetId: i + 1, url: `https://gh/part${i}`, name: `f.part00${i}` }));
  db.prepare(`INSERT INTO chunked_files (id,filename,app_name,version,size,chunk_size,
    chunk_count,status,parts,created_at,updated_at) VALUES (?,?,?,?,10,4,3,?,?,'','')`)
    .run(id, "Big App.ipa", "Big", "1.0", status, JSON.stringify(parts));
  return id;
}
const partBytes = { "https://gh/part0": "0123", "https://gh/part1": "4567", "https://gh/part2": "89" };
function mockParts({ honorRange = true } = {}) {
  return async (url, opts = {}) => {
    const full = partBytes[String(url)];
    if (!full) return new Response("no", { status: 404 });
    const m = honorRange && String(opts.headers?.Range || "").match(/^bytes=(\d+)-(\d+)$/);
    if (m) return new Response(full.slice(Number(m[1]), Number(m[2]) + 1), { status: 206 });
    return new Response(full, { status: 200 });
  };
}

test("下载拼接：全量/跨片 Range/后缀/HEAD/416/404", async () => {
  const { env, db } = mockEnv();
  const id = seedReady(env, db);
  const get = (headers = {}, method = "GET", path = `/files/${id}/Big%20App.ipa`) =>
    handleChunkedDownload(new Request("https://x" + path, { method, headers }), env, mockParts());
  let r = await get();
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-length"), "10");
  assert.match(r.headers.get("content-disposition"), /Big%20App\.ipa/);
  assert.equal(await r.text(), "0123456789");
  r = await get({ range: "bytes=3-8" });
  assert.equal(r.status, 206);
  assert.equal(r.headers.get("content-range"), "bytes 3-8/10");
  assert.equal(await r.text(), "345678");
  r = await get({ range: "bytes=-2" });
  assert.equal(await r.text(), "89");
  r = await get({}, "HEAD");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-length"), "10");
  assert.equal(await r.text(), "");
  r = await get({ range: "bytes=99-100" });
  assert.equal(r.status, 416);
  assert.equal(r.headers.get("content-range"), "bytes */10");
  r = await get({}, "GET", `/files/${"b".repeat(32)}/x.ipa`);
  assert.equal(r.status, 404);
  assert.equal(await handleChunkedDownload(new Request("https://x/files/abc-x.ipa"), env, mockParts()), null);
});

test("上游忽略 Range 回全片时本地截取；未完成清单 404", async () => {
  const { env, db } = mockEnv();
  const id = seedReady(env, db);
  const r = await handleChunkedDownload(
    new Request(`https://x/files/${id}/Big%20App.ipa`, { headers: { range: "bytes=5-6" } }),
    env, mockParts({ honorRange: false }));
  assert.equal(await r.text(), "56");
  const { env: env2, db: db2 } = mockEnv();
  const id2 = seedReady(env2, db2, { status: "uploading" });
  const r2 = await handleChunkedDownload(new Request(`https://x/files/${id2}/x.ipa`), env2, mockParts());
  assert.equal(r2.status, 404);
});

test("接口层：未登录 401、未配置托管 501", async () => {
  const { env } = mockEnv(); // 无 githubToken
  const noAuth = await handleApi(new Request("https://x/api/files/chunked/init", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ filename: "a.ipa", size: 100 * 1024 * 1024 }) }), env);
  assert.equal(noAuth.status, 401);
  const noAuthChunk = await handleApi(new Request(
    `https://x/api/files/chunked/${"c".repeat(32)}/chunks/0`,
    { method: "POST", body: new Uint8Array(4) }), env);
  assert.equal(noAuthChunk.status, 401);
  const unconfigured = await handleApi(new Request("https://x/api/files/chunked/init", {
    method: "POST", headers: { cookie: "session=abc", "content-type": "application/json" },
    body: JSON.stringify({ filename: "a.ipa", size: 100 * 1024 * 1024 }) }), env);
  assert.equal(unconfigured.status, 501);
  assert.match((await unconfigured.json()).error, /GitHub 文件托管/);
});

test("直链检测不误杀本站分片地址（HEAD 200/206 均 ok）", async () => {
  for (const status of [200, 206]) {
    const r = await checkDownloadLink(
      { downloadURL: `https://x/files/${"a".repeat(32)}/Big.ipa` },
      { fetchImpl: async () => new Response(null, { status }) });
    assert.equal(r.linkStatus, "ok");
  }
});
