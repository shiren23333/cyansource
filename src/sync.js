// 源拉取解析 + 导入/同步共享逻辑（手动导入、预览、立即同步、cron 共用）
import { getSettings, setSetting } from "./_utils.js";
import { invalidateSourceCache } from "./source.js";
import {
  extractList, normalizeList, listFromTextLines,
  parseGithubRepo, githubBlobToRaw, releasesToApps,
  compareVersions, isNumericVersion,
  MAX_SYNC_URLS, resolveSyncIntervalHours,
} from "./normalize.js";
import { resolveCategoryRules, applyAutoCategory } from "./category.js";
import { deadLinkKey, loadDeadLinkKeys, deadLinkInsertStmts } from "./deadlinks.js";
import { normalizeApp } from "./normalize.js";
import { bumpUsage } from "./ops.js";

export { compareVersions };

export const APP_FIELDS = ["name","type","version","versionDate","versionDescription","lock","downloadURL","isLanZouCloud","iconURL","tintColor","size","bundleIdentifier","category","pinned"];

// 自动分类规则（settings.categoryRules，未配置用默认规则）；读设置失败时用默认，不阻断导入
async function loadCategoryRules(env) {
  try { return resolveCategoryRules(await getSettings(env)); }
  catch { return resolveCategoryRules(null); }
}

// 同步时删除确认失效的应用：默认开，用户已批准；settings.syncDeleteDeadEnabled='0' 时关。
// 读设置失败时按默认开（与后台开关默认一致）。
export function resolveSyncDeleteDead(settings) {
  return !settings || settings.syncDeleteDeadEnabled !== "0";
}

export function appValues(body) {
  return APP_FIELDS.map((f) => {
    let v = body[f];
    if (v === undefined || v === null) v = ["lock","isLanZouCloud","size","pinned"].includes(f) ? 0 : "";
    return v;
  });
}

const insertStmt = (env, item) => env.DB.prepare(
  `INSERT INTO apps(${APP_FIELDS.join(",")}) VALUES(${APP_FIELDS.map(() => "?").join(",")})`
).bind(...appValues(item));

async function runBatches(env, stmts) {
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
}

const MAX_SOURCE_BYTES = 20 * 1024 * 1024;

async function fetchText(url, headers = {}) {
  let r;
  try {
    r = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(30000), headers });
  } catch (e) {
    throw new Error(e.name === "TimeoutError" ? "拉取源超时" : "拉取源失败：" + e.message);
  }
  if (!r.ok) throw new Error(`拉取源失败：HTTP ${r.status}`);
  if (Number(r.headers.get("content-length") || 0) > MAX_SOURCE_BYTES)
    throw new Error("源文件超过 20MB 上限");
  const text = await r.text();
  if (text.length > MAX_SOURCE_BYTES) throw new Error("源文件超过 20MB 上限");
  return text;
}

// 解析源文本：JSON 主流结构优先，TXT 直链行兜底；返回归一化 apps，无有效条目抛错
function parseSourceText(text) {
  let data = null;
  try { data = JSON.parse(text); } catch { /* 非 JSON 走 TXT 兜底 */ }
  if (data !== null) {
    const list = extractList(data);
    if (!list) throw new Error("源里没有 apps 应用列表（支持数组、apps、data、list、results 结构）");
    const { apps } = normalizeList(list);
    if (!apps.length) throw new Error("源里没有可识别的应用条目");
    return apps;
  }
  const { apps } = normalizeList(listFromTextLines(text));
  if (!apps.length) throw new Error("源内容不是合法 JSON，也没有可识别的直链行");
  return apps;
}

// GitHub 抓取 Token 与文件托管上传 Token 完全分开：
// 这里只用 settings.githubFetchToken（建议只读公开仓库），绝不读取 githubToken。
async function loadGithubFetchToken(env) {
  try { return String((await getSettings(env)).githubFetchToken || "").trim(); }
  catch { return ""; }
}

async function githubApi(path, githubFetchToken = "") {
  const token = String(githubFetchToken || "").trim();
  const headers = {
    accept: "application/vnd.github+json",
    "user-agent": "resource-distribution-manager",
    "x-github-api-version": "2022-11-28",
  };
  if (token) headers.authorization = `Bearer ${token}`;
  let r;
  try {
    r = await fetch("https://api.github.com" + path, {
      signal: AbortSignal.timeout(30000),
      headers,
    });
  } catch (e) {
    throw new Error(e.name === "TimeoutError" ? "GitHub 接口超时" : "GitHub 接口请求失败：" + e.message);
  }
  const rateLimited = r.status === 429
    || ((r.status === 403 || r.status === 429)
      && (r.headers.get("x-ratelimit-remaining") === "0" || r.headers.has("retry-after")));
  if (rateLimited)
    throw new Error(token
      ? "GitHub 接口限流（已带抓取 Token，额度已用完或触发二级限流），请稍后再试"
      : "GitHub 接口限流（未带抓取 Token 每小时次数有限），请在「源设置 → 定时自动同步」填写只读抓取 Token 或稍后再试");
  if (r.status === 401)
    throw new Error(token
      ? "GitHub 抓取 Token 无效或已过期，请在「源设置 → 定时自动同步」重新填写"
      : "GitHub 接口需要认证（仓库可能为私有），请填写只读抓取 Token 后再试");
  if (r.status === 403)
    throw new Error(token
      ? "GitHub 抓取 Token 无权限访问该仓库，请确认 Token 权限（公开仓库只读即可）"
      : "GitHub 拒绝访问（仓库可能为私有，或触发接口限制），请填写只读抓取 Token 后再试");
  if (r.status === 404)
    throw new Error(token
      ? "GitHub 仓库不存在，或抓取 Token 无权访问该仓库"
      : "GitHub 仓库不存在或为私有仓库");
  if (!r.ok) throw new Error(`GitHub 接口失败：HTTP ${r.status}`);
  return r.json();
}

const GITHUB_SOURCE_FILES = ["source.json", "apps.json", "altstore.json", "repo.json", "index.json"];

// GitHub 仓库地址：先找仓库内常见源文件，找不到再用 Releases 的 .ipa 资产。
// 只有 api.github.com 请求带抓取 Token；raw 文件直读不带，避免把 Token 发给 raw 域名。
async function fetchGithubRepoList({ owner, repo }, githubFetchToken = "") {
  const info = await githubApi(`/repos/${owner}/${repo}`, githubFetchToken);
  const branch = info.default_branch || "main";
  for (const file of GITHUB_SOURCE_FILES) {
    const raw = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${file}`;
    try {
      const apps = parseSourceText(await fetchText(raw));
      if (apps.length) return apps;
    } catch { /* 该文件不存在或不是源格式，试下一个 */ }
  }
  const releases = await githubApi(
    `/repos/${owner}/${repo}/releases?per_page=30`, githubFetchToken);
  const apps = releasesToApps(releases, owner, repo);
  if (!apps.length)
    throw new Error("GitHub 仓库里没找到源文件（source.json 等），Release 里也没有 .ipa 文件");
  return apps;
}

// 拉取并解析源，返回归一化 apps 数组；失败抛中文 Error
// 支持：主流源 JSON、TXT 直链、GitHub 仓库地址、GitHub blob 地址、raw 直链。
// options.githubFetchToken 只用于 api.github.com 仓库/Releases 抓取。
export async function fetchSourceList(urlStr, options = {}) {
  let target;
  try { target = new URL(urlStr || ""); } catch { throw new Error("源地址格式不对"); }
  if (!["http:", "https:"].includes(target.protocol)) throw new Error("源地址只支持 http/https");
  const repo = parseGithubRepo(target.href);
  if (repo) return fetchGithubRepoList(repo, options.githubFetchToken || "");
  const raw = githubBlobToRaw(target.href);
  return parseSourceText(await fetchText(raw || target.href));
}

// 导入分析（预览与正式导入共用同一逻辑）：归一化 + 同名同版本去重，不写库
export async function analyzeImport(env, list) {
  const { apps, invalid } = normalizeList(list);
  const { results: existing } = await env.DB.prepare("SELECT name, version FROM apps").all();
  const seen = new Set(existing.map((a) => `${a.name}\n${a.version}`));
  const deadKeys = await loadDeadLinkKeys(env);
  const toImport = [];
  let skipped = 0, blacklistSkipped = 0;
  for (const item of apps) {
    // 失效黑名单：名称+链接完全一致跳过不加回（换新链接不受影响）
    if (deadKeys.has(deadLinkKey(item.name, item.downloadURL))) {
      skipped++; blacklistSkipped++; continue;
    }
    const key = `${item.name}\n${item.version}`;
    if (seen.has(key)) { skipped++; continue; }
    seen.add(key);
    toImport.push(item);
  }
  // category 为空的新增条目自动分类；源里带了分类的不覆盖
  if (toImport.length) {
    const rules = await loadCategoryRules(env);
    for (const item of toImport) applyAutoCategory(item, rules);
  }
  return {
    total: Array.isArray(list) ? list.length : 0,
    valid: apps.length,
    invalid,
    toImport,
    skipped,
    blacklistSkipped,
    estimatedRows: toImport.length,
  };
}

// 手动导入语义：同名+同版本已存在（含源内重复）跳过，只新增
export async function importList(env, list) {
  const a = await analyzeImport(env, list);
  await runBatches(env, a.toImport.map((item) => insertStmt(env, item)));
  if (a.toImport.length) await invalidateSourceCache();
  await bumpUsage(env, { d1Writes: a.toImport.length });
  return { imported: a.toImport.length, skipped: a.skipped, blacklistSkipped: a.blacklistSkipped, invalid: a.invalid };
}

// 上传登记语义（本地文件/IPA 上传专用）：同名条目自动更新为新版本，不新增重复条目。
// 批量同名多版本以最高版本为准（同版本以最后一条为准），其余计入跳过；
// 同名同版本且直链/大小/日期无变化则跳过（重复上传覆盖文件、条目直链不变）。
// opts.blocklist=true 时（本地文件导入）拦截黑名单条目；
// 条目带 __upload 标记的是用户自己上传的 IPA 登记，不拦截。
export async function analyzeUpsert(env, list, opts = {}) {
  const raw = Array.isArray(list) ? list : [];
  const apps = [];
  let invalid = 0;
  for (const item of raw) {
    const a = normalizeApp(item);
    if (!a) { invalid++; continue; }
    if (item && item.__upload) a.__upload = true;
    apps.push(a);
  }
  const deadKeys = opts.blocklist ? await loadDeadLinkKeys(env) : new Set();
  let blacklistSkipped = 0;
  // 批量内同名去重：保留最高版本，同版本保留最后一条
  const byNameIn = new Map();
  let skipped = 0;
  for (const item of apps) {
    if (!item.__upload && deadKeys.has(deadLinkKey(item.name, item.downloadURL))) {
      skipped++; blacklistSkipped++; continue;
    }
    const cur = byNameIn.get(item.name);
    if (!cur) { byNameIn.set(item.name, item); continue; }
    skipped++;
    if (compareVersions(item.version, cur.version) >= 0) byNameIn.set(item.name, item);
  }
  const { results: existing } = await env.DB.prepare("SELECT * FROM apps ORDER BY id").all();
  const existingByName = new Map();
  for (const a of existing) {
    if (!existingByName.has(a.name)) existingByName.set(a.name, []);
    existingByName.get(a.name).push(a);
  }
  const rules = byNameIn.size ? await loadCategoryRules(env) : null;
  const toImport = [], toUpdate = [];
  for (const item of byNameIn.values()) {
    const rows = existingByName.get(item.name);
    if (!rows || !rows.length) {
      applyAutoCategory(item, rules); // 新增且无分类时自动分类
      toImport.push(item);
      continue;
    }
    // 目标行：优先同版本行，其次最高版本行（库里历史同名多行时只更新这一行，不删其他行）
    const target = rows.find((r) => String(r.version ?? "") === String(item.version ?? ""))
      || [...rows].sort((x, y) => compareVersions(y.version, x.version))[0];
    // 只用上传条目里有值的字段覆盖（version/downloadURL/size/versionDate 等），空字段保留原值；
    // category 例外：已有分类（含手动改的）永不覆盖，目标无分类时才用条目分类/自动分类补上
    const merged = { ...target };
    for (const f of APP_FIELDS) {
      if (f === "category" || f === "pinned") continue; // 置顶状态不被导入覆盖
      const v = item[f];
      if (v !== undefined && v !== null && v !== "" && v !== 0) merged[f] = v;
    }
    if (!String(target.category ?? "").trim())
      merged.category = String(item.category ?? "").trim() || applyAutoCategory({ ...merged }, rules).category;
    const changed = APP_FIELDS.filter((f) => String(target[f] ?? "") !== String(merged[f] ?? ""));
    if (!changed.length) { skipped++; continue; }
    toUpdate.push({ id: target.id, item: merged, changed, fromVersion: target.version, toVersion: merged.version });
  }
  return {
    total: Array.isArray(list) ? list.length : 0,
    valid: apps.length,
    invalid,
    toImport,
    toUpdate,
    skipped,
    blacklistSkipped,
    estimatedRows: toImport.length + toUpdate.length,
  };
}

export async function upsertList(env, list, opts = {}) {
  const a = await analyzeUpsert(env, list, opts);
  const stmts = a.toImport.map((item) => insertStmt(env, item));
  for (const u of a.toUpdate) {
    // 直链更换后旧检测结论作废，重置为未检测（新条目靠列默认值，未知）
    const reset = u.changed.includes("downloadURL");
    const iconReset = u.changed.includes("iconURL");
    const setSql = u.changed.map((f) => `${f}=?`).join(",")
      + (reset ? ",linkStatus='',linkCheckedAt='',linkError=''" : "")
      + (iconReset ? ",iconStatus='',iconCheckedAt='',iconError=''" : "");
    const vals = u.changed.map((f) => appValues(u.item)[APP_FIELDS.indexOf(f)]);
    stmts.push(env.DB.prepare(`UPDATE apps SET ${setSql} WHERE id=?`).bind(...vals, u.id));
  }
  await runBatches(env, stmts);
  if (stmts.length) await invalidateSourceCache();
  await bumpUsage(env, { d1Writes: stmts.length });
  return { imported: a.toImport.length, updated: a.toUpdate.length, skipped: a.skipped, blacklistSkipped: a.blacklistSkipped, invalid: a.invalid };
}

// 同步防降级判断：抓取版本低于现有版本时跳过，不覆盖。
// 双方都是点分数字版本时按数值比；抓取版本为空/无法比较时以 versionDate 兜底——
// 日期明确更旧才跳过，日期更新或无日期可比时维持原有更新行为（不冻结非数字版本源）。
function isDowngrade(item, cur) {
  const iv = String(item.version ?? "").trim(), cv = String(cur.version ?? "").trim();
  if (isNumericVersion(iv) && isNumericVersion(cv))
    return compareVersions(iv, cv) < 0;
  if (isNumericVersion(iv) && !cv) return false; // 现有无版本，抓取有版本：正常更新
  const id = String(item.versionDate ?? ""), cd = String(cur.versionDate ?? "");
  if (id && cd && id < cd) return true;
  if (!iv && isNumericVersion(cv)) return !(id && cd && id > cd); // 无版本且日期不更新：不覆盖
  return false;
}

// 同步语义：同名已存在且版本更高则更新字段，不存在则新增；
// 同版本跳过（但源里换了下载链接时更新链接并重置检测状态），低版本防降级跳过；
// 源里没有的不删（手动添加/其他源的应用不凭缺席删除）。
// 确认失效删除（开关默认开）：应用出现在源里、库里该行 linkStatus='dead'
// 且源里 downloadURL 与失效链接相同（源没换链接）→ 只删这一行；
// 换了新链接/新版本照常更新不删；unknown/未检测永不删；源抓取失败在 runSync 层拦截、不到这里。
export async function syncList(env, list) {
  const { apps, invalid } = normalizeList(list);
  const { results: existing } = await env.DB.prepare("SELECT * FROM apps ORDER BY id").all();
  const rowsByName = new Map();
  for (const a of existing) {
    if (!rowsByName.has(a.name)) rowsByName.set(a.name, []);
    rowsByName.get(a.name).push(a);
  }
  // 每名当前代表行：最高版本行，避免低版本行被误更新/高版本被降级
  const byName = new Map();
  const refreshRep = (name) => {
    const rows = rowsByName.get(name) || [];
    if (!rows.length) { byName.delete(name); return null; }
    const rep = [...rows].sort((x, y) => compareVersions(y.version, x.version))[0];
    byName.set(name, rep);
    return rep;
  };
  for (const name of rowsByName.keys()) refreshRep(name);
  let settings = null;
  try { settings = await getSettings(env); } catch { settings = null; }
  const rules = apps.length ? resolveCategoryRules(settings) : null;
  const deleteDead = resolveSyncDeleteDead(settings);
  const deadKeys = await loadDeadLinkKeys(env); // 失效黑名单：同名同链接不再加回
  const stmts = [];
  const deleteIds = [];
  const deletedRows = []; // 本轮同步删除的失效行，写入黑名单防下次同步加回
  const deletedKeys = new Set(); // 本轮已删的 名称+链接，源内重复条目不再重新插入
  let imported = 0, updated = 0, skipped = 0, deleted = 0, blacklistSkipped = 0;
  const urlOf = (x) => String(x?.downloadURL ?? "").trim();
  for (const item of apps) {
    if (deadKeys.has(deadLinkKey(item.name, item.downloadURL))) {
      skipped++; blacklistSkipped++; continue;
    }
    const cur = byName.get(item.name);
    if (!cur) {
      if (deletedKeys.has(item.name + "\n" + urlOf(item))) {
        skipped++; blacklistSkipped++; continue;
      }
      applyAutoCategory(item, rules); // 新增且无分类时自动分类
      item.pinned = 0; // 外部源不能给应用置顶，置顶只由后台手动设置
      stmts.push(insertStmt(env, item));
      const row = { ...item, id: null, linkStatus: "" };
      rowsByName.set(item.name, [row]);
      byName.set(item.name, row);
      imported++;
      continue;
    }
    const downgrade = isDowngrade(item, cur);
    const versionDiff = String(cur.version ?? "") !== String(item.version ?? "");
    // 新版本（非降级且版本不同）照常更新代表行，不走失效删除
    const isUpdate = !downgrade && versionDiff;
    if (!isUpdate && deleteDead && cur.id !== null) {
      // 确认失效：同名行中 linkStatus='dead' 且链接与源里相同，只删这一行
      // （同名多行不连带；优先删同版本行，其次任意匹配行）
      const rows = rowsByName.get(item.name) || [];
      const cand = rows.filter((r) => r.id && r.linkStatus === "dead" && urlOf(r) === urlOf(item))
        .sort((x, y) =>
          (String(y.version ?? "") === String(item.version ?? "")) -
          (String(x.version ?? "") === String(item.version ?? "")))[0];
      if (cand) {
        deleteIds.push(cand.id);
        deletedRows.push(cand);
        deletedKeys.add(item.name + "\n" + urlOf(item));
        rowsByName.set(item.name, rows.filter((r) => r !== cand));
        refreshRep(item.name);
        deleted++;
        continue;
      }
    }
    if (downgrade) { skipped++; continue; }
    if (isUpdate || (urlOf(item) && urlOf(item) !== urlOf(cur))) {
      // 新版本更新，或同版本源里换了下载链接：更新代表行，链接变化重置检测状态
      const merged = { ...cur };
      for (const f of APP_FIELDS) {
        if (f === "category" || f === "pinned") continue; // 置顶不被同步覆盖
        if (item[f] !== undefined && item[f] !== null && item[f] !== "") merged[f] = item[f];
      }
      if (!String(cur.category ?? "").trim())
        merged.category = String(item.category ?? "").trim() || applyAutoCategory({ ...merged }, rules).category;
      // 只写真正变化的字段；无变化绝不 UPDATE
      const changed = APP_FIELDS.filter((f) => String(cur[f] ?? "") !== String(merged[f] ?? ""));
      if (!changed.length) { skipped++; continue; }
      const setSql = changed.map((f) => `${f}=?`).join(",")
        + (changed.includes("downloadURL") ? ",linkStatus='',linkCheckedAt='',linkError=''" : "")
        + (changed.includes("iconURL") ? ",iconStatus='',iconCheckedAt='',iconError=''" : "");
      const vals = changed.map((f) => appValues(merged)[APP_FIELDS.indexOf(f)]);
      if (cur.id) {
        stmts.push(env.DB.prepare(`UPDATE apps SET ${setSql} WHERE id=?`).bind(...vals, cur.id));
      } else {
        // 本次同步刚新增的同名条目又出现新版本：追加更新语句按名匹配
        stmts.push(env.DB.prepare(`UPDATE apps SET ${setSql} WHERE name=?`).bind(...vals, item.name));
      }
      const next = { ...merged, id: cur.id,
        ...(changed.includes("downloadURL") ? { linkStatus: "", linkCheckedAt: "", linkError: "" } : {}),
        ...(changed.includes("iconURL") ? { iconStatus: "", iconCheckedAt: "", iconError: "" } : {}) };
      rowsByName.set(item.name,
        (rowsByName.get(item.name) || []).map((r) => (r === cur ? next : r)));
      byName.set(item.name, next);
      updated++;
    } else if (cur.id && (
      (item.bundleIdentifier && String(cur.bundleIdentifier ?? "") !== item.bundleIdentifier) ||
      !String(cur.category ?? "").trim()
    )) {
      // 同版本回填缺失字段：bundleIdentifier 用源里的，category 用源里的或自动分类；
      // 已有分类（含手动改的）不覆盖
      const sets = [], vals = [], next = { ...cur };
      if (item.bundleIdentifier && String(cur.bundleIdentifier ?? "") !== item.bundleIdentifier) {
        sets.push("bundleIdentifier=?"); vals.push(item.bundleIdentifier);
        next.bundleIdentifier = item.bundleIdentifier;
      }
      if (!String(cur.category ?? "").trim()) {
        const cat = String(item.category ?? "").trim() || applyAutoCategory({ ...cur }, rules).category;
        sets.push("category=?"); vals.push(cat);
        next.category = cat;
      }
      stmts.push(env.DB.prepare(`UPDATE apps SET ${sets.join(",")} WHERE id=?`).bind(...vals, cur.id));
      rowsByName.set(item.name,
        (rowsByName.get(item.name) || []).map((r) => (r === cur ? next : r)));
      byName.set(item.name, next);
      updated++;
    } else {
      skipped++;
    }
  }
  // 删除分批：每条 DELETE 最多绑 50 个 id（D1 变量上限 100），
  // 且带 linkStatus='dead' 守卫，期间被重检为正常/换链接重置的行不会被误删
  for (let i = 0; i < deleteIds.length; i += 50) {
    const chunk = deleteIds.slice(i, i + 50);
    stmts.push(env.DB.prepare(
      `DELETE FROM apps WHERE linkStatus='dead' AND id IN (${chunk.map(() => "?").join(",")})`
    ).bind(...chunk));
  }
  // 同步删除的失效条目写入黑名单（与删除同批执行，去重 INSERT OR IGNORE）
  stmts.push(...deadLinkInsertStmts(env, deletedRows));
  await runBatches(env, stmts);
  if (stmts.length) await invalidateSourceCache();
  await bumpUsage(env, { d1Writes: stmts.length, d1Reads: existing.length });
  return { imported, updated, skipped, deleted, blacklistSkipped, invalid };
}

// 解析多源地址：接受数组、JSON 数组字符串、换行分隔文本；去空行、去重（保序）
export function parseSyncUrls(input) {
  let items = [];
  if (Array.isArray(input)) items = input;
  else if (typeof input === "string") {
    const t = input.trim();
    if (t.startsWith("[")) {
      try { const a = JSON.parse(t); if (Array.isArray(a)) items = a; } catch { items = t.split(/\r?\n/); }
    } else items = t.split(/\r?\n/);
  }
  const seen = new Set(), out = [];
  for (const x of items) {
    const u = String(x ?? "").trim();
    if (u && !seen.has(u)) { seen.add(u); out.push(u); }
  }
  return out;
}

// 校验源地址：最多 50 个，每个须为 http/https，非法抛中文 Error
export function validateSyncUrls(urls) {
  if (urls.length > MAX_SYNC_URLS)
    throw new Error(`同步源地址最多 ${MAX_SYNC_URLS} 个，当前 ${urls.length} 个，请删掉多余的`);
  urls.forEach((u, i) => {
    let t;
    try { t = new URL(u); } catch { throw new Error(`第 ${i + 1} 个源地址格式不对：${u}`); }
    if (!["http:", "https:"].includes(t.protocol))
      throw new Error(`第 ${i + 1} 个源地址只支持 http/https：${u}`);
  });
  return urls;
}

// 从 settings 取多源地址：优先 syncUrls，空时回退旧 syncUrl（兼容迁移）
export function resolveSyncUrls(settings) {
  const urls = parseSyncUrls(settings.syncUrls || "");
  if (urls.length) return urls;
  return parseSyncUrls(settings.syncUrl || "");
}

// 把旧 syncUrl 迁移到 syncUrls（仅当 syncUrls 为空且旧地址非空时写一次）
export async function migrateSyncUrls(env, settings) {
  const urls = resolveSyncUrls(settings);
  if (!parseSyncUrls(settings.syncUrls || "").length && urls.length)
    await setSetting(env, "syncUrls", urls.join("\n")).catch(() => {});
  return urls;
}

// 把一个源地址加入自动同步列表（抓取导入时勾选）：去重、上限 MAX_SYNC_URLS。
// 只改列表，不动自动同步开关。返回 added / exists / full。
export async function addSyncUrl(env, settings, url) {
  const target = String(url || "").trim();
  const urls = await migrateSyncUrls(env, settings);
  if (urls.includes(target)) return { status: "exists", count: urls.length };
  if (urls.length >= MAX_SYNC_URLS) return { status: "full", count: urls.length };
  const next = [...urls, target];
  await setSetting(env, "syncUrls", next.join("\n"));
  await setSetting(env, "syncUrl", next[0] || ""); // 兼容旧字段
  return { status: "added", count: next.length };
}

// 同步分批：源上限 50 后，单次请求依次抓 50 个源会撞 Workers 子请求上限
// （免费版 50 次/请求，GitHub 仓库源单个就要多次请求）且耗时不可控。
// 每批 5 个：批内并行抓取、依次写库（避免同名应用并发写冲突），
// 手动同步由前端循环分批，定时同步由 cron 每 10 分钟轮转推进一批。
export const SYNC_CHUNK_SIZE = 5;

// 保存每源状态（同步/检测共用），供界面在源地址行显示正常/失效徽标
export async function saveSourceStatus(env, entries) {
  try {
    const s = await getSettings(env);
    let map = {};
    try { map = JSON.parse(s.syncSourceStatus || "{}") || {}; } catch { map = {}; }
    for (const e of entries) map[e.url] = e;
    await setSetting(env, "syncSourceStatus", JSON.stringify(map));
  } catch { /* 状态记录失败不影响主流程 */ }
}

// 检测源地址：逐个试拉只计数，不写应用数据；单个失败不影响其他
export async function checkSyncSources(env, urlsInput) {
  const urls = validateSyncUrls(parseSyncUrls(urlsInput));
  if (!urls.length) throw new Error("请先填写同步源地址");
  const githubFetchToken = await loadGithubFetchToken(env);
  const checkedAt = new Date().toISOString();
  // 批内并行试拉（前端按 SYNC_CHUNK_SIZE 分批调用），单源失败不影响其他，结果保序
  const settled = await Promise.allSettled(
    urls.map((url) => fetchSourceList(url, { githubFetchToken })));
  const results = settled.map((r, i) => r.status === "fulfilled"
    ? { url: urls[i], ok: true, count: r.value.length, checkedAt, kind: "check" }
    : { url: urls[i], ok: false, error: r.reason.message, checkedAt, kind: "check" });
  await saveSourceStatus(env, results);
  return results;
}

// 执行多源同步的一批：批内并行抓取、按列表顺序依次写库，单个失败不影响其他。
// opts.offset/limit 分批（默认整表，调用方按 SYNC_CHUNK_SIZE 切）；
// lastSyncAt 只在最后一批完成时更新，lastSyncResult/每源状态每批都记。
export async function runSync(env, urlsInput, opts = {}) {
  const urls = validateSyncUrls(parseSyncUrls(urlsInput));
  if (!urls.length) throw new Error("请先填写同步源地址");
  const offset = Math.min(urls.length, Math.max(0, parseInt(opts.offset || "0", 10) || 0));
  const limit = opts.limit === undefined ? urls.length
    : Math.min(10, Math.max(1, parseInt(opts.limit, 10) || SYNC_CHUNK_SIZE));
  const batch = urls.slice(offset, offset + limit);
  const githubFetchToken = await loadGithubFetchToken(env);
  const settled = await Promise.allSettled(
    batch.map((url) => fetchSourceList(url, { githubFetchToken })));
  const sources = [];
  const total = { imported: 0, updated: 0, skipped: 0, deleted: 0, blacklistSkipped: 0 };
  for (let i = 0; i < batch.length; i++) {
    const url = batch[i];
    if (settled[i].status === "rejected") {
      sources.push({ url, error: settled[i].reason.message });
      continue;
    }
    try {
      const r = await syncList(env, settled[i].value);
      sources.push({ url, ...r });
      total.imported += r.imported; total.updated += r.updated; total.skipped += r.skipped; total.deleted += r.deleted || 0; total.blacklistSkipped += r.blacklistSkipped || 0;
    } catch (e) {
      sources.push({ url, error: e.message });
    }
  }
  const nextOffset = offset + batch.length;
  const done = nextOffset >= urls.length;
  const result = { ...total, sources, totalSources: urls.length, offset, nextOffset, done };
  if (sources.length && sources.every((s) => s.error))
    result.error = sources.map((s) => s.error).join("；");
  const at = new Date().toISOString();
  if (done) await setSetting(env, "lastSyncAt", at).catch(() => {});
  await setSetting(env, "lastSyncResult", JSON.stringify(result)).catch(() => {});
  await saveSourceStatus(env, sources.map((s) => s.error
    ? { url: s.url, ok: false, error: s.error, checkedAt: at, kind: "sync" }
    : { url: s.url, ok: true, count: s.imported + s.updated + s.skipped + (s.deleted || 0), imported: s.imported, updated: s.updated, skipped: s.skipped, deleted: s.deleted || 0, blacklistSkipped: s.blacklistSkipped || 0, checkedAt: at, kind: "sync" }));
  return result;
}

// cron 调用：开启且距上次完成超过所选频率（默认 24 小时）开始一轮；
// 一轮按 SYNC_CHUNK_SIZE 分批，每次 cron（10 分钟）推进一批，游标存 syncCursor，
// 50 个源约 10 批、100 分钟轮完；轮次中途不看频率间隔，失败只记录不抛。
export async function maybeAutoSync(env) {
  try {
    const s = await getSettings(env);
    if (s.syncEnabled !== "1") return;
    const urls = await migrateSyncUrls(env, s);
    if (!urls.length) return;
    let cursor = parseInt(s.syncCursor || "0", 10) || 0;
    if (cursor < 0 || cursor >= urls.length) cursor = 0;
    if (cursor === 0) {
      const last = s.lastSyncAt ? Date.parse(s.lastSyncAt) : 0;
      if (Date.now() - last < resolveSyncIntervalHours(s) * 3600 * 1000) return;
    }
    const r = await runSync(env, urls, { offset: cursor, limit: SYNC_CHUNK_SIZE });
    await setSetting(env, "syncCursor", String(r.done ? 0 : r.nextOffset)).catch(() => {});
  } catch {
    // runSync 已记录结果到 lastSyncResult，这里不抛，避免影响 cron 其他清理
  }
}
