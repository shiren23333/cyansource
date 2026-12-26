// 大文件分片上传：>95MB 的文件切成 64MB 分片存 GitHub Releases，
// 下载时本站按序流式拼接（支持 Range），清单存 D1 chunked_files 表。
import { GITHUB_MAX_BYTES, sanitizeAssetName, uploadToGithubRelease, deleteGithubAsset } from "./github.js";

export const CHUNK_SIZE = 64 * 1024 * 1024;
export const CHUNKED_MAX_BYTES = 2 * 1024 * 1024 * 1024;

export function chunkCountFor(size, chunkSize = CHUNK_SIZE) {
  return Math.ceil(size / chunkSize);
}
export function chunkSizeAt(size, index, chunkSize = CHUNK_SIZE) {
  const start = index * chunkSize;
  return Math.max(0, Math.min(chunkSize, size - start));
}

const TABLE_SQL = `CREATE TABLE IF NOT EXISTS chunked_files (
  id TEXT PRIMARY KEY, filename TEXT NOT NULL DEFAULT '',
  app_name TEXT NOT NULL DEFAULT '', version TEXT NOT NULL DEFAULT '',
  size INTEGER NOT NULL DEFAULT 0, chunk_size INTEGER NOT NULL DEFAULT 0,
  chunk_count INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'uploading',
  parts TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '')`;

export async function ensureChunkedTable(env) {
  await env.DB.prepare(TABLE_SQL).run();
}

function newId() {
  return [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}

// 初始化：校验文件名/大小，建清单。返回 {uploadId, chunkSize, chunkCount}
export async function initChunkedUpload(env, { filename, size, appName, version }) {
  const name = sanitizeAssetName(filename || "");
  if (!name || name === "file.ipa" && !filename) throw new Error("文件名不能为空");
  size = Number(size);
  if (!Number.isInteger(size) || size <= 0) throw new Error("文件大小不对");
  if (size <= GITHUB_MAX_BYTES) throw new Error("文件不超过 95MB，请走普通上传");
  if (size > CHUNKED_MAX_BYTES)
    throw new Error(`文件 ${(size / 1024 / 1024).toFixed(0)}MB 超过 2GB 上限，无法上传`);
  await ensureChunkedTable(env);
  const id = newId();
  const now = new Date().toISOString();
  const count = chunkCountFor(size);
  await env.DB.prepare(
    `INSERT INTO chunked_files (id, filename, app_name, version, size, chunk_size,
       chunk_count, status, parts, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,'uploading','[]',?,?)`)
    .bind(id, name, String(appName || ""), String(version || ""), size, CHUNK_SIZE, count, now, now).run();
  return { uploadId: id, chunkSize: CHUNK_SIZE, chunkCount: count };
}

async function getManifest(env, id) {
  await ensureChunkedTable(env);
  const row = await env.DB.prepare("SELECT * FROM chunked_files WHERE id=?").bind(id).first();
  if (!row) return null;
  let parts = [];
  try { parts = JSON.parse(row.parts || "[]"); } catch { parts = []; }
  return { ...row, parts };
}

// 上传一片：校验 index 与期望大小，流式转 GitHub Release（asset 名带 uploadId 前缀防同名覆盖旧文件）
export async function uploadChunk(env, { id, index, size, body, repo, token }, fetchImpl = fetch) {
  const m = await getManifest(env, id);
  if (!m) throw Object.assign(new Error("上传会话不存在或已过期，请重新上传"), { status: 404 });
  if (m.status === "ready") throw new Error("该文件已上传完成，无需重复上传分片");
  if (!Number.isInteger(index) || index < 0 || index >= m.chunk_count)
    throw new Error("分片序号不对");
  const expected = chunkSizeAt(m.size, index, m.chunk_size);
  if (Number(size) !== expected)
    throw new Error(`分片大小不对（应为 ${expected} 字节，收到 ${size || 0}）`);
  const partName = `${m.filename}.${id.slice(0, 8)}.part${String(index).padStart(3, "0")}`;
  const r = await uploadToGithubRelease({
    repo, token, filename: partName, size: expected, body,
    appName: m.app_name || m.filename, version: m.version,
    contentType: "application/octet-stream",
  }, fetchImpl);
  const parts = m.parts.filter((p) => p.index !== index);
  parts.push({ index, size: expected, assetId: r.assetId || null, url: r.url, name: partName });
  parts.sort((a, b) => a.index - b.index);
  await env.DB.prepare("UPDATE chunked_files SET parts=?, updated_at=? WHERE id=?")
    .bind(JSON.stringify(parts), new Date().toISOString(), id).run();
  return { ok: true, index, uploaded: parts.length, chunkCount: m.chunk_count };
}

// 完成：分片齐全且总大小吻合才标记 ready；同名同版本旧清单替换并删旧分片（失败不阻塞）
export async function completeChunkedUpload(env, { id, origin, repo, token }, fetchImpl = fetch) {
  const m = await getManifest(env, id);
  if (!m) throw Object.assign(new Error("上传会话不存在或已过期，请重新上传"), { status: 404 });
  const byIndex = new Map(m.parts.map((p) => [p.index, p]));
  let total = 0;
  for (let i = 0; i < m.chunk_count; i++) {
    const p = byIndex.get(i);
    if (!p || p.size !== chunkSizeAt(m.size, i, m.chunk_size))
      throw new Error(`分片不完整（缺第 ${i + 1}/${m.chunk_count} 片），请重新上传`);
    total += p.size;
  }
  if (total !== m.size) throw new Error("分片总大小与文件大小不吻合，请重新上传");
  if (m.status !== "ready") {
    await env.DB.prepare("UPDATE chunked_files SET status='ready', updated_at=? WHERE id=?")
      .bind(new Date().toISOString(), id).run();
    // 替换同名同版本旧清单，删其分片 asset 防孤儿
    try {
      const { results } = await env.DB.prepare(
        `SELECT id, parts FROM chunked_files WHERE id<>? AND filename=? AND app_name=?
           AND version=? AND status='ready'`).bind(id, m.filename, m.app_name, m.version).all();
      for (const old of results || []) {
        let oldParts = [];
        try { oldParts = JSON.parse(old.parts || "[]"); } catch { /* 忽略 */ }
        for (const p of oldParts)
          if (p.assetId) await deleteGithubAsset({ repo, token, assetId: p.assetId }, fetchImpl).catch(() => {});
        await env.DB.prepare("DELETE FROM chunked_files WHERE id=?").bind(old.id).run();
      }
    } catch { /* 清理失败不阻塞完成 */ }
  }
  return {
    ok: true, storage: "github-chunked", filename: m.filename, size: m.size,
    url: `${origin}/files/${id}/${encodeURIComponent(m.filename)}`,
  };
}

// 解析单段 Range：返回 {start,end}（含端点）/ null（无 Range）/ "invalid"
export function parseRange(header, size) {
  if (!header) return null;
  const m = String(header).trim().match(/^bytes=(\d*)-(\d*)$/);
  if (!m || (m[1] === "" && m[2] === "")) return "invalid";
  let start, end;
  if (m[1] === "") { // 后缀段 -n
    const n = Number(m[2]);
    if (n <= 0) return "invalid";
    start = Math.max(0, size - n); end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
    if (start > end || start >= size) return "invalid";
  }
  return { start, end };
}

// 把 [start,end] 切到各分片的子区间：[{url, from, to}]（分片内偏移，含端点）
export function rangeSegments(parts, chunkSize, start, end) {
  const segs = [];
  const sorted = [...parts].sort((a, b) => a.index - b.index);
  for (const p of sorted) {
    const pStart = p.index * chunkSize, pEnd = pStart + p.size - 1;
    if (pEnd < start || pStart > end) continue;
    segs.push({ url: p.url, from: Math.max(start, pStart) - pStart, to: Math.min(end, pEnd) - pStart });
  }
  return segs;
}

// 逐段拉取拼接成流；上游忽略 Range 回 200 全片时本地跳过/截断
function segmentStream(segs, fetchImpl) {
  let segIdx = 0, reader = null, skip = 0, remain = 0;
  return new ReadableStream({
    async pull(controller) {
      try {
        while (true) {
          if (!reader) {
            if (segIdx >= segs.length) { controller.close(); return; }
            const seg = segs[segIdx++];
            const res = await fetchImpl(seg.url, {
              headers: { Range: `bytes=${seg.from}-${seg.to}` }, redirect: "follow",
            });
            if (!res.ok || !res.body) throw new Error(`分片下载失败（HTTP ${res.status}）`);
            skip = res.status === 206 ? 0 : seg.from;
            remain = seg.to - seg.from + 1;
            reader = res.body.getReader();
          }
          const { done, value } = await reader.read();
          if (done) { reader = null; continue; }
          let chunk = value;
          if (skip > 0) {
            if (chunk.length <= skip) { skip -= chunk.length; continue; }
            chunk = chunk.subarray(skip); skip = 0;
          }
          if (chunk.length > remain) chunk = chunk.subarray(0, remain);
          remain -= chunk.length;
          if (remain <= 0) { try { await reader.cancel(); } catch { /* 忽略 */ } reader = null; }
          if (chunk.length) { controller.enqueue(chunk); return; }
        }
      } catch (e) { controller.error(e); }
    },
    async cancel() { try { await reader?.cancel(); } catch { /* 忽略 */ } },
  });
}

// GET/HEAD /files/<id>/<文件名>：清单不存在/未完成返回 null（调用方回退 R2/404）
export async function handleChunkedDownload(req, env, fetchImpl = fetch) {
  const url = new URL(req.url);
  const m = url.pathname.match(/^\/files\/([0-9a-f]{32})\/(.+)$/);
  if (!m) return null;
  if (!["GET", "HEAD"].includes(req.method))
    return new Response("方法不支持", { status: 405 });
  let manifest;
  try { manifest = await getManifest(env, m[1]); } catch { return null; }
  if (!manifest || manifest.status !== "ready")
    return new Response("文件不存在或尚未上传完成", { status: 404 });
  const size = manifest.size;
  const range = parseRange(req.headers.get("range"), size);
  const headers = new Headers({
    "content-type": "application/octet-stream",
    "accept-ranges": "bytes",
    "content-disposition":
      `attachment; filename="${manifest.filename.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "")}"; filename*=UTF-8''${encodeURIComponent(manifest.filename)}`,
  });
  if (range === "invalid") {
    headers.set("content-range", `bytes */${size}`);
    return new Response("Range 不合法", { status: 416, headers });
  }
  const start = range ? range.start : 0;
  const end = range ? range.end : size - 1;
  headers.set("content-length", String(end - start + 1));
  if (range) headers.set("content-range", `bytes ${start}-${end}/${size}`);
  if (req.method === "HEAD")
    return new Response(null, { status: range ? 206 : 200, headers });
  const segs = rangeSegments(manifest.parts, manifest.chunk_size, start, end);
  return new Response(segmentStream(segs, fetchImpl),
    { status: range ? 206 : 200, headers });
}
