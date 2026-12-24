// 失效黑名单：因直链失效被删除的「应用名 + 下载链接」记在这里，
// 同步/导入再遇到完全相同的组合直接跳过、不加回；换新链接不受影响。
// 普通手动删除/批量删除/清空全部不写黑名单（用户主动删的不拦截以后导入）。

export const deadLinkKey = (name, downloadURL) =>
  `${String(name ?? "").trim()}\n${String(downloadURL ?? "").trim()}`;

// 读取黑名单键集合；表不存在（旧库未迁移）时按空处理，不阻断同步/导入
export async function loadDeadLinkKeys(env) {
  try {
    const { results } = await env.DB.prepare(
      "SELECT name, downloadURL FROM dead_links").all();
    return new Set(results.map((r) => deadLinkKey(r.name, r.downloadURL)));
  } catch { return new Set(); }
}

// 归一化待写入条目：去重、去空名；downloadURL 可为空（无链接失效同样记）
export function normalizeDeadLinks(list) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (!item || typeof item !== "object") continue;
    const name = String(item.name ?? "").trim();
    if (!name) continue;
    const downloadURL = String(item.downloadURL ?? item.download_url ?? "").trim();
    const key = deadLinkKey(name, downloadURL);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      name,
      downloadURL,
      version: String(item.version ?? "").trim(),
      deletedAt: String(item.deletedAt ?? "").trim() || new Date().toISOString(),
    });
  }
  return out;
}

// 生成写入语句（INSERT OR IGNORE，重复不报错）；调用方并入自己的 batch
export function deadLinkInsertStmts(env, list) {
  return normalizeDeadLinks(list).map((d) => env.DB.prepare(
    "INSERT OR IGNORE INTO dead_links(name, downloadURL, version, deletedAt) VALUES(?,?,?,?)"
  ).bind(d.name, d.downloadURL, d.version, d.deletedAt));
}

// 直接写入黑名单（分批 batch，每批 100 条语句）；表不存在时静默跳过，
// 避免删应用的主流程被黑名单写入拖垮。返回实际提交的去重条数。
export async function recordDeadLinks(env, list) {
  const stmts = deadLinkInsertStmts(env, list);
  try {
    for (let i = 0; i < stmts.length; i += 100)
      await env.DB.batch(stmts.slice(i, i + 100));
  } catch { return 0; }
  return stmts.length;
}

// 备份恢复：写入黑名单并返回真正新增条数（与已有去重后计数）
export async function restoreDeadLinks(env, list) {
  const items = normalizeDeadLinks(list);
  if (!items.length) return 0;
  const existing = await loadDeadLinkKeys(env);
  const fresh = items.filter((d) => !existing.has(deadLinkKey(d.name, d.downloadURL)));
  await recordDeadLinks(env, fresh);
  return fresh.length;
}

// 预览用：备份里有多少条黑名单是库里还没有的（不写库）
export async function countNewDeadLinks(env, list) {
  const items = normalizeDeadLinks(list);
  if (!items.length) return 0;
  const existing = await loadDeadLinkKeys(env);
  return items.filter((d) => !existing.has(deadLinkKey(d.name, d.downloadURL))).length;
}

export async function deadLinkCount(env) {
  try {
    const row = await env.DB.prepare("SELECT COUNT(*) c FROM dead_links").first();
    return row?.c || 0;
  } catch { return 0; }
}
