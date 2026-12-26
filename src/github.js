// GitHub Releases 文件托管：用后台保存的 Token 把 .ipa 传到公开仓库 Release
// 浏览器直传 uploads.github.com 有 CORS 问题，所以经 Worker 流式转发；
// Cloudflare 免费版请求体上限 100MB，单文件上限设 95MB。

export const GITHUB_MAX_BYTES = 95 * 1024 * 1024;
export const DEFAULT_GITHUB_REPO = "shiren23333/my-source-files";
const API = "https://api.github.com";

// 校验 owner/repo 格式，返回 {owner, repo}，非法返回 null
export function parseRepoSetting(input) {
  const s = String(input || "").replace(/[\u200b-\u200d\ufeff]/g, "").replace(/／/g, "/")
    .trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git\/?$/, "").replace(/\/$/, "")
    .replace(/\s*\/\s*/g, "/");
  const m = s.match(/^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/);
  if (!m || m[2] === "." || m[2] === "..") return null;
  return { owner: m[1], repo: m[2] };
}

// 清洗 tag 片段：保留字母（含中文）数字 . _ -，其余换成 -，去掉首尾的 . 和 -
export function sanitizeTagPart(input) {
  return String(input || "")
    .replace(/[^\p{L}\p{N}._-]+/gu, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 60)
    .replace(/[-.]+$/g, "");
}

function timestampSuffix(now = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
}

// 按应用名+版本生成 tag；无版本时加时间戳后缀避免冲突
export function makeReleaseTag(name, version, now = new Date()) {
  const n = sanitizeTagPart(name) || "app";
  const v = sanitizeTagPart(version);
  return v ? `${n}-${v}` : `${n}-${timestampSuffix(now)}`;
}

// asset 文件名清洗：去掉路径与控制字符，保留中文与常见符号
export function sanitizeAssetName(filename) {
  const base = String(filename || "file.ipa").split(/[\\/]/).pop()
    .replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return (base || "file.ipa").slice(-120);
}

function ghHeaders(token, extra = {}) {
  return {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "my-source-resource-manager",
    ...extra,
  };
}

// GitHub 错误转中文提示（不带响应原文，避免任何敏感信息外泄）
export function githubErrorMessage(status, headers) {
  const remaining = headers && typeof headers.get === "function"
    ? headers.get("x-ratelimit-remaining") : null;
  if (status === 401) return "GitHub Token 无效或已过期，请在源设置里重新填写";
  if (status === 403 || status === 429) {
    if (remaining === "0") return "GitHub 接口限流，请稍后再试";
    return "GitHub Token 没有该仓库的写入权限，请确认 Token 仅限该仓库且 Contents 为读写";
  }
  if (status === 404) return "GitHub 仓库不存在，或 Token 无权访问该仓库，请检查仓库名与 Token 权限";
  if (status === 422) return "GitHub 拒绝了请求（同名文件或 tag 冲突），请稍后重试";
  if (status >= 500) return `GitHub 服务异常（HTTP ${status}），请稍后再试`;
  return `GitHub 请求失败（HTTP ${status}）`;
}

async function ghJson(fetchImpl, token, url, opts = {}) {
  let r;
  try {
    r = await fetchImpl(url, { ...opts, headers: ghHeaders(token, opts.headers) });
  } catch (e) {
    throw new Error("连接 GitHub 失败：" + (e && e.message ? e.message : "网络错误"));
  }
  const data = await r.json().catch(() => ({}));
  return { r, data };
}

// 测试连接：仓库存在且 Token 有推送（写入）权限
export async function testGithubConnection({ repo, token }, fetchImpl = fetch) {
  const parsed = parseRepoSetting(repo);
  if (!parsed) throw new Error("仓库格式不对，应为 owner/repo，如 shiren23333/my-source-files");
  if (!token) throw new Error("还没有填写 GitHub Token");
  const { r, data } = await ghJson(fetchImpl, token, `${API}/repos/${parsed.owner}/${parsed.repo}`);
  if (!r.ok) throw new Error(githubErrorMessage(r.status, r.headers));
  const canPush = !!(data.permissions && data.permissions.push);
  if (!canPush)
    throw new Error("Token 能看到仓库但没有写入权限，请把该仓库的 Contents 权限设为读写");
  return {
    ok: true,
    repo: `${parsed.owner}/${parsed.repo}`,
    private: !!data.private,
    canPush,
    message: `连接正常：仓库 ${parsed.owner}/${parsed.repo}${data.private ? "（私有仓库，下载直链需登录，客户端可能下不了，建议用公开仓库）" : "（公开仓库）"}，Token 有写入权限`,
  };
}

// 上传文件到 Release：查找/创建 Release，同名 asset 先删再传（覆盖）
// body 为 ReadableStream（流式转发），size 必须准确（GitHub 要求 Content-Length）
export async function uploadToGithubRelease(
  { repo, token, filename, size, body, appName, version, contentType },
  fetchImpl = fetch,
) {
  const parsed = parseRepoSetting(repo);
  if (!parsed) throw new Error("仓库格式不对，应为 owner/repo，如 shiren23333/my-source-files");
  if (!token) throw new Error("还没有配置 GitHub Token，请先到源设置填写");
  if (!size || size <= 0) throw new Error("文件为空，无法上传");
  if (size > GITHUB_MAX_BYTES)
    throw new Error(`文件 ${(size / 1024 / 1024).toFixed(1)}MB 超过单文件 95MB 上限，大文件请走分片上传（后台自动分片，上限 2GB）`);
  const assetName = sanitizeAssetName(filename);
  const { owner, repo: repoName } = parsed;
  const base = `${API}/repos/${owner}/${repoName}`;

  let tag = makeReleaseTag(appName, version);
  let release = null;
  const found = await ghJson(fetchImpl, token, `${base}/releases/tags/${encodeURIComponent(tag)}`);
  if (found.r.ok) release = found.data;
  else if (found.r.status !== 404) throw new Error(githubErrorMessage(found.r.status, found.r.headers));

  if (!release) {
    const create = (t) => ghJson(fetchImpl, token, `${base}/releases`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tag_name: t,
        name: `${String(appName || assetName).trim()} ${String(version || "").trim()}`.trim(),
        body: "由资源分发管理系统上传托管。",
        draft: false,
        prerelease: false,
      }),
    });
    let created = await create(tag);
    if (created.r.status === 422) {
      // tag 冲突（如刚被占用）：加时间戳后缀换个 tag 再建
      tag = `${tag}-${timestampSuffix()}`;
      created = await create(tag);
    }
    if (!created.r.ok) throw new Error(githubErrorMessage(created.r.status, created.r.headers));
    release = created.data;
  }

  // 同名 asset 已存在则先删除，实现覆盖上传
  const existing = Array.isArray(release.assets)
    ? release.assets.find((a) => a && a.name === assetName) : null;
  if (existing && existing.id) {
    const del = await ghJson(fetchImpl, token, `${base}/releases/assets/${existing.id}`, { method: "DELETE" });
    if (!del.r.ok && del.r.status !== 404)
      throw new Error("删除同名旧文件失败：" + githubErrorMessage(del.r.status, del.r.headers));
  }

  const uploadBase = String(release.upload_url || "").replace(/\{\?name,label\}$/, "");
  if (!uploadBase) throw new Error("GitHub 未返回上传地址，请稍后重试");
  let up;
  try {
    up = await fetchImpl(`${uploadBase}?name=${encodeURIComponent(assetName)}`, {
      method: "POST",
      headers: ghHeaders(token, {
        "content-type": contentType || "application/octet-stream",
        "content-length": String(size),
      }),
      body,
    });
  } catch (e) {
    throw new Error("上传到 GitHub 失败：" + (e && e.message ? e.message : "网络错误"));
  }
  const asset = await up.json().catch(() => ({}));
  if (!up.ok) throw new Error("上传到 GitHub 失败：" + githubErrorMessage(up.status, up.headers));
  if (!asset.browser_download_url) throw new Error("GitHub 上传成功但未返回下载直链，请到仓库 Releases 查看");
  return {
    ok: true,
    url: asset.browser_download_url,
    filename: asset.name || assetName,
    size: asset.size || size,
    tag,
    assetId: asset.id || null,
    storage: "github",
  };
}

// 删除 Release asset（分片替换旧文件清理用）；404 视为已删
export async function deleteGithubAsset({ repo, token, assetId }, fetchImpl = fetch) {
  const parsed = parseRepoSetting(repo);
  if (!parsed || !token || !assetId) return false;
  const { r } = await ghJson(fetchImpl, token,
    `${API}/repos/${parsed.owner}/${parsed.repo}/releases/assets/${assetId}`, { method: "DELETE" });
  return r.ok || r.status === 404;
}
