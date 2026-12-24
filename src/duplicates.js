// 重复应用清理：同名多行（手动导入只新增造成的同名不同版本并存、
// 同名同版本完全重复）只保留一条，其余分批删除。
// 保留规则：置顶优先 > 最高版本 > 直链正常 > 最新日期 > 后入库。
// 删除的旧链接进失效黑名单防同步加回；与保留条目同链接的完全重复不进黑名单
// （否则同步时保留条目同链接会被黑名单拦截、收不到更新）。
import { compareVersions, isNumericVersion } from "./normalize.js";
import { versionDateKey, invalidateSourceCache } from "./source.js";
import { recordDeadLinks } from "./deadlinks.js";
import { bumpUsage } from "./ops.js";

const linkRank = (a) => a.linkStatus === "ok" ? 3
  : a.linkStatus === "dead" ? 0 : 1; // unknown/未检测居中

export function compareKeeper(a, b) {
  const pa = Number(a.pinned) ? 1 : 0, pb = Number(b.pinned) ? 1 : 0;
  if (pa !== pb) return pb - pa;
  const aNum = isNumericVersion(a.version), bNum = isNumericVersion(b.version);
  if (aNum !== bNum) return aNum ? -1 : 1;
  const vc = compareVersions(b.version, a.version);
  if (vc) return vc;
  const lr = linkRank(b) - linkRank(a);
  if (lr) return lr;
  const da = versionDateKey(a.versionDate), db = versionDateKey(b.versionDate);
  if (da !== db) {
    if (da === null) return 1;
    if (db === null) return -1;
    return db - da;
  }
  return (b.id || 0) - (a.id || 0);
}

// 输入全部应用行，输出重复组计划（纯函数，可测）
export function planDuplicates(rows) {
  const byName = new Map();
  for (const a of rows || []) {
    const name = String(a.name ?? "").trim();
    if (!name) continue;
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(a);
  }
  const groups = [];
  let deleteCount = 0;
  for (const [name, list] of byName) {
    if (list.length < 2) continue;
    const sorted = [...list].sort(compareKeeper);
    const keep = sorted[0];
    const remove = sorted.slice(1);
    deleteCount += remove.length;
    groups.push({ name, keep, remove });
  }
  groups.sort((a, b) => b.remove.length - a.remove.length || a.name.localeCompare(b.name));
  return { groups, groupCount: groups.length, deleteCount };
}

const brief = (a) => ({
  id: a.id, name: a.name, version: a.version || "",
  versionDate: String(a.versionDate || "").slice(0, 10),
  downloadURL: a.downloadURL || "", linkStatus: a.linkStatus || "",
  pinned: Number(a.pinned) ? 1 : 0,
});

export async function previewDuplicates(env, { sampleGroups = 50 } = {}) {
  const { results } = await env.DB.prepare("SELECT * FROM apps ORDER BY id").all();
  const plan = planDuplicates(results);
  return {
    groupCount: plan.groupCount,
    deleteCount: plan.deleteCount,
    estimatedRows: plan.deleteCount,
    groups: plan.groups.slice(0, sampleGroups).map((g) => ({
      name: g.name, keep: brief(g.keep), remove: g.remove.map(brief),
    })),
    truncated: plan.groupCount > sampleGroups,
  };
}

// 执行清理（分批，前端循环推进）：每批重新计算计划，删至多 limit 条。
// 删除前记黑名单（与保留条目同链接/无链接的不记）。
export async function applyDuplicatesCleanup(env, { limit = 500 } = {}) {
  const cap = Math.min(2000, Math.max(1, parseInt(limit, 10) || 500));
  const { results } = await env.DB.prepare("SELECT * FROM apps ORDER BY id").all();
  const plan = planDuplicates(results);
  const toDelete = [];
  for (const g of plan.groups) {
    for (const row of g.remove) {
      if (toDelete.length >= cap) break;
      toDelete.push({ row, keep: g.keep });
    }
    if (toDelete.length >= cap) break;
  }
  if (!toDelete.length)
    return { deleted: 0, blacklisted: 0, remaining: 0, groupCount: 0, done: true };
  const blacklistRows = toDelete
    .filter(({ row, keep }) => String(row.downloadURL || "").trim()
      && String(row.downloadURL).trim() !== String(keep.downloadURL || "").trim())
    .map(({ row }) => row);
  const blacklisted = await recordDeadLinks(env, blacklistRows);
  let deleted = 0;
  const ids = toDelete.map(({ row }) => row.id);
  for (let i = 0; i < ids.length; i += 50) { // D1 变量上限 100，留余量
    const chunk = ids.slice(i, i + 50);
    const r = await env.DB.prepare(
      `DELETE FROM apps WHERE id IN (${chunk.map(() => "?").join(",")})`
    ).bind(...chunk).run();
    deleted += r?.meta?.changes ?? chunk.length;
  }
  if (deleted) await invalidateSourceCache();
  await bumpUsage(env, { d1Writes: deleted + blacklisted, d1Reads: results.length });
  const remaining = Math.max(0, plan.deleteCount - deleted);
  return { deleted, blacklisted, remaining,
    groupCount: plan.groupCount, done: remaining === 0 };
}
