// /api/*：后台 JSON 接口
import { json, err, hashPassword, verifyPassword, createSession, clearSessionCookies, sessionTokens, isAuthed, getSession, getSettings, setSetting, setSettings, parseCookies } from "./_utils.js";

import { APP_FIELDS, appValues, fetchSourceList, importList, analyzeImport, analyzeUpsert, upsertList, runSync, checkSyncSources, parseSyncUrls, validateSyncUrls, resolveSyncUrls, migrateSyncUrls, addSyncUrl, resolveSyncDeleteDead, SYNC_CHUNK_SIZE } from "./sync.js";
import { extractList, validateSyncIntervalHours, resolveSyncIntervalHours } from "./normalize.js";
import {
  resolveCategoryRules, parseCategoryRulesText, formatCategoryRules,
  categorizeApp, applyAutoCategory,
} from "./category.js";
import { invalidateSourceCache, invalidateStaleSourceCache, resolveStaleHide, validateStaleMonths, staleHideContext, validateSourceIconDataUrl, parseSourceIconData } from "./source.js";
import { DEFAULT_GITHUB_REPO, GITHUB_MAX_BYTES, parseRepoSetting, testGithubConnection, uploadToGithubRelease } from "./github.js";
import { checkDownloadLink, checkAppsLinks, linkCheckOverview, LINK_CHECK_BATCH_MAX, getLinkScanJob, getLinkScanJobById, startLinkScan, stopLinkScan, resolveAutoScan, validateAutoScanHour } from "./linkcheck.js";
import { initChunkedUpload, uploadChunk, completeChunkedUpload, CHUNKED_MAX_BYTES } from "./chunked.js";
import { recordDeadLinks, restoreDeadLinks, countNewDeadLinks, deadLinkCount } from "./deadlinks.js";
import { clientIp, checkLoginLock, recordLoginFailure, clearLoginFailures,
  logOp, listOpLogs, bumpUsage, todayUsage } from "./ops.js";
import { previewDuplicates, applyDuplicatesCleanup } from "./duplicates.js";
import { buildBackup, resolveBackupConfig, validateBackupKeep, validateBackupHour,
  testBackupConnection, runBackup } from "./backup.js";
const SETTING_KEYS = ["name","message","identifier","payURL","unlockURL","subtitle","description","website","sourceIcon","tintColor","maxIpsPerUdid","maxUdidsPerIp"];

// 手动新增/编辑校验：名称必填、直链须 http/https、同名+同版本不重复（编辑排除自身）
async function validateAppBody(env, body, excludeId = null) {
  body.name = String(body.name || "").trim();
  body.version = String(body.version || "").trim();
  body.downloadURL = String(body.downloadURL || "").trim();
  body.category = String(body.category || "").trim();
  if (!body.name) return err("名称不能为空");
  if (body.category.length > 30) return err("分类名太长（最多 30 字）");
  if (body.downloadURL) {
    let u;
    try { u = new URL(body.downloadURL); } catch { return err("下载直链格式不对，须为 http/https 地址"); }
    if (!["http:", "https:"].includes(u.protocol)) return err("下载直链只支持 http/https");
  }
  const dup = excludeId
    ? await env.DB.prepare("SELECT id FROM apps WHERE name=? AND version=? AND id<>?").bind(body.name, body.version, excludeId).first()
    : await env.DB.prepare("SELECT id FROM apps WHERE name=? AND version=?").bind(body.name, body.version).first();
  if (dup) return err(`已存在同名同版本应用：${body.name} ${body.version || "（无版本）"}，请改名或改版本`, 409);
  return null;
}

// 分类清单 + 各分类条数：规则里的分类（含 0 条）在前，库里有但规则里没有的
// 自定义分类附在后面；uncategorized 为 category 为空的条数
async function categoryOverview(env, settings) {
  const rules = resolveCategoryRules(settings);
  const { results } = await env.DB.prepare(
    "SELECT category, COUNT(*) c FROM apps GROUP BY category").all();
  const counts = new Map(results.map((r) => [String(r.category ?? ""), r.c]));
  const categories = rules.map((r) => ({ name: r.category, count: counts.get(r.category) || 0 }));
  for (const [name, c] of counts)
    if (name && !categories.some((x) => x.name === name)) categories.push({ name, count: c });
  return {
    rules,
    rulesText: formatCategoryRules(rules),
    categories,
    uncategorized: counts.get("") || 0,
    total: [...counts.values()].reduce((a, b) => a + b, 0),
  };
}

// 一键自动分类的分组计算：只读未分类条目的名称/说明，按规则预测分类
async function planAutoCategorize(env, settings, limit = 0) {
  const rules = resolveCategoryRules(settings);
  const stmt = env.DB.prepare(
    "SELECT id, name, versionDescription FROM apps WHERE category='' OR category IS NULL ORDER BY id"
    + (limit > 0 ? " LIMIT ?" : ""));
  const { results } = await (limit > 0 ? stmt.bind(limit) : stmt).all();
  const byCategory = new Map();
  for (const row of results) {
    const cat = categorizeApp(row, rules);
    if (!byCategory.has(cat)) byCategory.set(cat, []);
    byCategory.get(cat).push(row.id);
  }
  return { total: results.length, byCategory };
}

export async function handleApi(req, env) {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;
  const ip = clientIp(req);
  // 本地 .ipa 上传：登录后 multipart。优先 R2（env.FILES），其次 GitHub Releases 托管，
  // 都未配置返回 501，前端改走下载地址模板。
  if (path === "/api/files/upload" && method === "POST") {
    if (!(await isAuthed(req, env))) return err("未登录", 401);
    const upSettings = await getSettings(env);
    const ghRepo = upSettings.githubRepo || DEFAULT_GITHUB_REPO;
    const ghConfigured = !!(upSettings.githubToken && parseRepoSetting(ghRepo));
    if (!env.FILES && !ghConfigured)
      return err("文件托管未配置：请先到「源设置 → GitHub 文件托管」填写 Token（或开通 R2），也可以填写下载地址模板生成直链", 501);
    // GitHub 路径单文件上限 95MB（Cloudflare 免费版请求体 100MB），先按请求体大小粗筛
    const contentLength = Number(req.headers.get("content-length") || 0);
    if (!env.FILES && contentLength > GITHUB_MAX_BYTES + 1024 * 1024)
      return err("文件超过单文件 95MB 上限，大文件请走分片上传（后台自动分片，上限 2GB）", 413);
    let form;
    try { form = await req.formData(); } catch { return err("上传内容格式不对"); }
    const file = form.get("file");
    if (!file || typeof file === "string") return err("没有收到文件");
    if (env.FILES) {
      const safeName = (file.name || "file.ipa").replace(/[^\w.\-\u4e00-\u9fff]+/g, "_").slice(-80);
      const rand = [...crypto.getRandomValues(new Uint8Array(16))]
        .map((b) => b.toString(16).padStart(2, "0")).join("");
      const key = `${rand}-${safeName}`;
      await env.FILES.put(key, file.stream ? file.stream() : await file.arrayBuffer(), {
        httpMetadata: { contentType: file.type || "application/octet-stream" },
      });
      return json({ ok: true, url: `${url.origin}/files/${encodeURIComponent(key)}`, filename: file.name || safeName, size: file.size || 0, storage: "r2" });
    }
    try {
      const r = await uploadToGithubRelease({
        repo: ghRepo,
        token: upSettings.githubToken,
        filename: file.name || "file.ipa",
        size: file.size || 0,
        body: file.stream ? file.stream() : await file.arrayBuffer(),
        appName: String(form.get("name") || ""),
        version: String(form.get("version") || ""),
        contentType: file.type || "application/octet-stream",
      });
      return json(r);
    } catch (e) { return err(e.message); }
  }
  // 分片上传单片：raw 请求体流式转 GitHub（须在 JSON body 解析前处理）
  const chunkMatch = path.match(/^\/api\/files\/chunked\/([0-9a-f]{32})\/chunks\/(\d+)$/);
  if (chunkMatch && method === "POST") {
    if (!(await isAuthed(req, env))) return err("未登录", 401);
    const upSettings = await getSettings(env);
    const ghRepo = upSettings.githubRepo || DEFAULT_GITHUB_REPO;
    if (!upSettings.githubToken || !parseRepoSetting(ghRepo))
      return err("文件托管未配置：请先到「源设置 → GitHub 文件托管」填写 Token 后再传大文件", 501);
    try {
      const r = await uploadChunk(env, {
        id: chunkMatch[1], index: parseInt(chunkMatch[2], 10),
        size: Number(req.headers.get("content-length") || 0),
        body: req.body, repo: ghRepo, token: upSettings.githubToken,
      });
      return json(r);
    } catch (e) { return err(e.message, e.status || 400); }
  }
  const body = method === "GET" ? {} : await req.json().catch(() => ({}));
  const settings = await getSettings(env);
  const initialized = !!settings.passwordHash;

  if (path === "/api/status" && method === "GET") {
    const session = await getSession(req, env);
    return json({ initialized, authed: !!session, remember: session ? session.remember : null });
  }

  // 首次初始化：passwordHash 为空时才可用，设置后自动关闭
  if (path === "/api/init" && method === "POST") {
    if (initialized) return err("已初始化，入口已关闭", 403);
    if (!body.password || body.password.length < 8) return err("密码至少 8 位");
    await setSetting(env, "passwordHash", await hashPassword(body.password));
    await logOp(env, ip, "初始化管理员密码", "");
    return json({ ok: true, remember: body.remember === true }, 200, { "set-cookie": await createSession(env, body.remember === true) });
  }
  if (path === "/api/login" && method === "POST") {
    if (!initialized) return err("尚未设置管理员密码，请先初始化", 409);
    const lock = await checkLoginLock(env, ip);
    if (lock.locked) {
      const mins = Math.max(1, Math.ceil(lock.retryAfterMs / 60000));
      return err(`登录失败次数过多，已锁定，请 ${mins} 分钟后再试`, 429);
    }
    if (!(await verifyPassword(body.password || "", settings.passwordHash))) {
      const f = await recordLoginFailure(env, ip);
      await logOp(env, ip, "登录失败", f.locked ? "连续失败达上限，已锁定 15 分钟" : `第 ${f.fails} 次失败`);
      if (f.locked) return err("登录失败次数过多，已锁定 15 分钟，请稍后再试", 429);
      return err("密码错误", 401);
    }
    await clearLoginFailures(env, ip);
    await logOp(env, ip, "登录成功", body.remember === true ? "保持登录 7 天" : "");
    return json({ ok: true, remember: body.remember === true }, 200, { "set-cookie": await createSession(env, body.remember === true) });
  }
  if (path === "/api/logout" && method === "POST") {
    for (const token of sessionTokens(req))
      await env.DB.prepare("DELETE FROM sessions WHERE token=?").bind(token).run();
    return json({ ok: true }, 200, { "set-cookie": clearSessionCookies() });
  }

  if (!(await isAuthed(req, env))) return err("未登录", 401);

  if (path === "/api/overview" && method === "GET") {
    const c = async (sql) => (await env.DB.prepare(sql).first()).c;
    // 长期未更新隐藏条数：日期格式不一，用与源输出相同的解析逐条判定
    const pinnedFilter = url.searchParams.get("pinned") || "";
    if (pinnedFilter === "1") where += " AND pinned=1";
    else if (pinnedFilter === "0") where += " AND (pinned=0 OR pinned IS NULL)";
    const iconStatus = url.searchParams.get("iconStatus") || "";
    if (iconStatus === "unchecked") where += " AND (iconStatus='' OR iconStatus IS NULL)";
    else if (["dead", "ok", "unknown"].includes(iconStatus)) {
      where += " AND iconStatus=?"; binds.push(iconStatus);
    }
    const stale = staleHideContext(settings, Date.now());
    let hiddenApps = 0;
    if (stale.enabled) {
      const { results } = await env.DB.prepare("SELECT versionDate, pinned FROM apps").all();
      hiddenApps = results.filter((a) => stale.isHidden(a)).length;
    }
    const totalApps = await c("SELECT COUNT(*) c FROM apps");
    return json({
      apps: totalApps,
      hiddenApps,
      visibleApps: totalApps - hiddenApps,
      hideStaleEnabled: stale.enabled,
      hideStaleMonths: stale.months,
      udids: await c("SELECT COUNT(*) c FROM udids"),
      blocked: await c("SELECT COUNT(*) c FROM udids WHERE blocked=1"),
      accesses: await c("SELECT COUNT(*) c FROM access_log"),
      pinnedApps: await c("SELECT COUNT(*) c FROM apps WHERE pinned=1").catch(() => 0),
      ...(await linkCheckOverview(env).then((o) => ({
        deadLinks: o.dead, uncheckedLinks: o.unchecked,
        iconDead: o.iconDead || 0, iconUnchecked: o.iconUnchecked || 0,
      })).catch(() => ({ deadLinks: 0, uncheckedLinks: 0, iconDead: 0, iconUnchecked: 0 }))),
      usage: await todayUsage(env).catch(() => null),
    });
  }

  if (path === "/api/apps" && method === "GET") {
    const q = `%${url.searchParams.get("q") || ""}%`;
    // category 筛选：空=全部，__uncategorized__=未分类，其余为分类名精确匹配
    const category = url.searchParams.get("category") || "";
    let where = "(name LIKE ? OR version LIKE ? OR versionDescription LIKE ? OR category LIKE ?)";
    const binds = [q, q, q, q];
    if (category === "__uncategorized__") where += " AND (category='' OR category IS NULL)";
    else if (category) { where += " AND category=?"; binds.push(category); }
    // linkStatus 筛选：dead=失效，unchecked=未检测，ok/unknown 同理，空=全部
    const linkStatus = url.searchParams.get("linkStatus") || "";
    if (linkStatus === "unchecked") where += " AND (linkStatus='' OR linkStatus IS NULL)";
    else if (["dead", "ok", "unknown"].includes(linkStatus)) {
      where += " AND linkStatus=?"; binds.push(linkStatus);
    }
    const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10));
    const pageSize = Math.min(100, Math.max(1, parseInt(url.searchParams.get("pageSize") || "20", 10)));
    // stale 筛选：hidden=长期未更新（已隐藏），visible=源内可见，空=全部（默认显示全部）。
    // 日期判定与源输出同一逻辑（异格式解析），SQL 做不了，命中筛选时取回后 JS 过滤再分页；
    // 与搜索/分类/直链筛选叠加（前三者仍走 SQL）。
    const pinnedFilter = url.searchParams.get("pinned") || "";
    if (pinnedFilter === "1") where += " AND pinned=1";
    else if (pinnedFilter === "0") where += " AND (pinned=0 OR pinned IS NULL)";
    const iconStatus = url.searchParams.get("iconStatus") || "";
    if (iconStatus === "unchecked") where += " AND (iconStatus='' OR iconStatus IS NULL)";
    else if (["dead", "ok", "unknown"].includes(iconStatus)) {
      where += " AND iconStatus=?"; binds.push(iconStatus);
    }
    const stale = staleHideContext(settings, Date.now());
    const staleFilter = url.searchParams.get("stale") || "";
    const annotate = (rows) => rows.map((a) => ({ ...a, staleHidden: stale.isHidden(a) }));
    if (staleFilter === "hidden" || staleFilter === "visible") {
      const { results: all } = await env.DB.prepare(
        `SELECT * FROM apps WHERE ${where} ORDER BY id`
      ).bind(...binds).all();
      const filtered = all.filter((a) =>
        staleFilter === "hidden" ? stale.isHidden(a) : !stale.isHidden(a));
      return json({ total: filtered.length, page, pageSize,
        apps: annotate(filtered.slice((page - 1) * pageSize, page * pageSize)) });
    }
    const total = (await env.DB.prepare(
      `SELECT COUNT(*) c FROM apps WHERE ${where}`
    ).bind(...binds).first()).c;
    const { results } = await env.DB.prepare(
      `SELECT * FROM apps WHERE ${where} ORDER BY id LIMIT ? OFFSET ?`
    ).bind(...binds, pageSize, (page - 1) * pageSize).all();
    return json({ total, page, pageSize, apps: annotate(results) });
  }
  if (path === "/api/apps" && method === "POST") {
    const bad = await validateAppBody(env, body);
    if (bad) return bad;
    // 手动新增未选分类时自动分类；编辑（PUT）尊重提交值，可手动清空回未分类
    if (!body.category) applyAutoCategory(body, resolveCategoryRules(settings));
    body.pinned = body.pinned === true || body.pinned === 1 || body.pinned === "1" ? 1 : 0;
    const r = await env.DB.prepare(
      `INSERT INTO apps(${APP_FIELDS.join(",")}) VALUES(${APP_FIELDS.map(() => "?").join(",")})`
    ).bind(...appValues(body)).run();
    await invalidateSourceCache();
    return json({ ok: true, id: r.meta.last_row_id });
  }
  if (path === "/api/apps/batch-delete" && method === "POST") {
    const ids = (body.ids || []).map(Number).filter(Boolean);
    for (const id of ids) await env.DB.prepare("DELETE FROM apps WHERE id=?").bind(id).run();
    if (ids.length) await invalidateSourceCache();
    await bumpUsage(env, { d1Writes: ids.length });
    await logOp(env, ip, "批量删除应用", `${ids.length} 条`);
    return json({ ok: true, deleted: ids.length });
  }
  // 重复应用清理：预览同名多行保留/删除计划；执行分批删除，旧链接进黑名单
  if (path === "/api/apps/duplicates/preview" && method === "POST") {
    return json({ ok: true, ...(await previewDuplicates(env)) });
  }
  if (path === "/api/apps/duplicates/apply" && method === "POST") {
    const r = await applyDuplicatesCleanup(env, { limit: body.limit || 500 });
    if (r.deleted) await logOp(env, ip, "重复应用清理",
      `删除 ${r.deleted} 条，黑名单 ${r.blacklisted} 条，剩余 ${r.remaining} 条`);
    return json({ ok: true, ...r });
  }
  // 批量设分类：对勾选应用统一设为某分类（可自定义）；已是该分类的不重复写，省写入额度
  if (path === "/api/apps/batch-category" && method === "POST") {
    const ids = [...new Set((body.ids || []).map(Number).filter(Boolean))];
    const category = String(body.category || "").trim();
    if (!ids.length) return err("请先勾选应用");
    if (!category) return err("请选择或填写分类");
    if (category.length > 30) return err("分类名太长（最多 30 字）");
    let updated = 0;
    for (let i = 0; i < ids.length; i += 50) { // D1 绑定变量上限 100/条，留足余量
      const chunk = ids.slice(i, i + 50);
      const r = await env.DB.prepare(
        `UPDATE apps SET category=? WHERE id IN (${chunk.map(() => "?").join(",")}) AND category<>?`
      ).bind(category, ...chunk, category).run();
      updated += r.meta?.changes ?? chunk.length;
    }
    if (updated) await invalidateSourceCache();
    return json({ ok: true, updated, category });
  }
  // 分类管理：清单+条数+规则文本；保存规则（文本格式校验，错误中文提示）
  if (path === "/api/categories" && method === "GET") {
    const o = await categoryOverview(env, settings);
    return json({ ok: true, categories: o.categories, uncategorized: o.uncategorized,
      total: o.total, rulesText: o.rulesText });
  }
  if (path === "/api/categories" && method === "PUT") {
    let rules;
    try { rules = parseCategoryRulesText(body.rulesText ?? ""); }
    catch (e) { return err(e.message); }
    await setSetting(env, "categoryRules", JSON.stringify(rules));
    const o = await categoryOverview(env, { ...settings, categoryRules: JSON.stringify(rules) });
    return json({ ok: true, categories: o.categories, uncategorized: o.uncategorized,
      total: o.total, rulesText: o.rulesText });
  }
  // 一键自动分类预览：只统计未分类将归到哪类、预计写入行数，不写库
  if (path === "/api/categories/auto-preview" && method === "POST") {
    const plan = await planAutoCategorize(env, settings);
    return json({ ok: true, total: plan.total, estimatedRows: plan.total,
      breakdown: [...plan.byCategory].map(([category, ids]) => ({ category, count: ids.length })) });
  }
  // 一键自动分类执行：只处理 category 为空的，按分类分批 UPDATE，不覆盖已有分类。
  // 预计写入行数 = 未分类条数（D1 免费版每日写入上限 10 万行，界面已提示）。
  if (path === "/api/categories/auto-apply" && method === "POST") {
    // 前端分批推进：body.limit 为本批条数（默认 2000，上限 5000），返回 remaining 供继续
    const limit = Math.min(5000, Math.max(1,
      parseInt(body.limit || "2000", 10) || 2000));
    try {
      const plan = await planAutoCategorize(env, settings, limit);
      const stmts = [];
      for (const [category, ids] of plan.byCategory)
        for (let i = 0; i < ids.length; i += 50) { // 1 分类+50 id，远低于 D1 变量上限 100
          const chunk = ids.slice(i, i + 50);
          stmts.push(env.DB.prepare(
            `UPDATE apps SET category=? WHERE id IN (${chunk.map(() => "?").join(",")}) AND (category='' OR category IS NULL)`
          ).bind(category, ...chunk));
        }
      for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
      if (plan.total) await invalidateSourceCache();
      await bumpUsage(env, { d1Writes: plan.total });
      const remaining = (await env.DB.prepare(
        "SELECT COUNT(*) c FROM apps WHERE category='' OR category IS NULL").first()).c;
      return json({ ok: true, updated: plan.total, remaining,
        breakdown: [...plan.byCategory].map(([category, ids]) => ({ category, count: ids.length })) });
    } catch (e) {
      return err("自动分类写入失败：" + (e?.message || e)
        + "（已分批处理，重新点一次会从未分类的继续）", 500);
    }
  }
  if (path === "/api/apps/clear-all" && method === "POST") {
    const total = (await env.DB.prepare("SELECT COUNT(*) c FROM apps").first()).c;
    await env.DB.prepare("DELETE FROM apps").run();
    await invalidateSourceCache();
    await bumpUsage(env, { d1Writes: total });
    await logOp(env, ip, "清空全部应用", `${total} 条`);
    return json({ ok: true, deleted: total });
  }
  if (path === "/api/apps/import" && method === "POST") {
    const list = extractList(body);
    if (!list) return err("没有可导入的应用列表（支持数组、apps、data、list、results 结构）");
    // 备份恢复：先恢复失效黑名单（去重），再导入应用（同名同链接会被黑名单拦截）
    const blacklistRestored = Array.isArray(body.deadLinks)
      ? await restoreDeadLinks(env, body.deadLinks) : 0;
    // mode=upsert 为本地文件导入/上传登记：同名自动更新新版本，黑名单拦截文件条目，
    // 带 __upload 标记的自传 IPA 不拦截；默认导入只新增不覆盖
    const r = body.mode === "upsert"
      ? await upsertList(env, list, { blocklist: true }) : await importList(env, list);
    await logOp(env, ip, body.mode === "upsert" ? "本地文件导入" : "粘贴导入",
      `新增 ${r.imported}，更新 ${r.updated || 0}，跳过 ${r.skipped}，黑名单跳过 ${r.blacklistSkipped || 0}`);
    return json({ ok: true, ...r, blacklistRestored });
  }
  // 导入前预览：粘贴 JSON / 本地文件传 apps，源地址传 url；只计数不写库
  // mode=upsert（本地上传）时同名新版本计入「更新」而非「新增」
  if (path === "/api/apps/import-preview" && method === "POST") {
    try {
      const list = body.url
        ? await fetchSourceList(body.url, { githubFetchToken: settings.githubFetchToken || "" })
        : extractList(body);
      if (!list) return err("没有可导入的应用列表（支持数组、apps、data、list、results 结构）");
      const a = body.mode === "upsert"
        ? await analyzeUpsert(env, list, { blocklist: true }) : await analyzeImport(env, list);
      const blacklistToRestore = Array.isArray(body.deadLinks)
        ? await countNewDeadLinks(env, body.deadLinks) : 0;
      return json({ ok: true, total: a.total, valid: a.valid, invalid: a.invalid,
        toImport: a.toImport.length, toUpdate: a.toUpdate ? a.toUpdate.length : 0,
        skipped: a.skipped, blacklistSkipped: a.blacklistSkipped || 0,
        blacklistToRestore,
        estimatedRows: a.estimatedRows + blacklistToRestore });
    } catch (e) { return err(e.message); }
  }
  // 备份导出：全部应用 + 非敏感设置，绝不含密码哈希/源密钥/各 GitHub Token
  if (path === "/api/export" && method === "GET") {
    const backup = await buildBackup(env, settings);
    const stamp = new Date().toISOString().slice(0, 10);
    return new Response(JSON.stringify(backup, null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="backup-${stamp}.json"`,
      },
    });
  }
  if (path === "/api/files/status" && method === "GET")
    return json({
      ok: true, r2: !!env.FILES,
      github: !!(settings.githubToken && parseRepoSetting(settings.githubRepo || DEFAULT_GITHUB_REPO)),
      githubRepo: settings.githubRepo || DEFAULT_GITHUB_REPO,
      githubMaxMB: Math.floor(GITHUB_MAX_BYTES / 1024 / 1024),
      chunkedMaxMB: Math.floor(CHUNKED_MAX_BYTES / 1024 / 1024),
    });
  // 分片上传初始化/完成（>95MB 大文件，清单存 chunked_files）
  if (path === "/api/files/chunked/init" && method === "POST") {
    const ghRepo = settings.githubRepo || DEFAULT_GITHUB_REPO;
    if (!settings.githubToken || !parseRepoSetting(ghRepo))
      return err("文件托管未配置：请先到「源设置 → GitHub 文件托管」填写 Token 后再传大文件", 501);
    try {
      return json({ ok: true, ...(await initChunkedUpload(env, {
        filename: body.filename, size: body.size,
        appName: body.name, version: body.version })) });
    } catch (e) { return err(e.message); }
  }
  const completeMatch = path.match(/^\/api\/files\/chunked\/([0-9a-f]{32})\/complete$/);
  if (completeMatch && method === "POST") {
    try {
      const r = await completeChunkedUpload(env, {
        id: completeMatch[1], origin: url.origin,
        repo: settings.githubRepo || DEFAULT_GITHUB_REPO, token: settings.githubToken || "",
      });
      await logOp(env, ip, "大文件分片上传", `${r.filename} ${(r.size / 1024 / 1024).toFixed(1)}MB`);
      return json(r);
    } catch (e) { return err(e.message, e.status || 400); }
  }
  if (path === "/api/apps/import-url" && method === "POST") {
    try {
      const url = String(body.url || "").trim();
      const list = await fetchSourceList(url,
        { githubFetchToken: settings.githubFetchToken || "" });
      const r = await importList(env, list);
      // 勾选「同时加入自动同步列表」：导入成功后才加入（去重/上限 50），
      // 列表满了只提示不让导入失败；不动自动同步开关状态。
      let syncList = null;
      if (body.addToSync === true) {
        try { syncList = await addSyncUrl(env, settings, url); }
        catch (e) { syncList = { status: "error", error: e.message }; }
      }
      await logOp(env, ip, "源地址抓取导入",
        `新增 ${r.imported}，跳过 ${r.skipped}，黑名单跳过 ${r.blacklistSkipped || 0}`
        + (syncList ? `，加入同步列表：${syncList.status}` : ""));
      return json({ ok: true, ...r, syncList });
    } catch (e) { return err(e.message); }
  }
  // 检测源地址：逐个试拉只计数，不写应用数据，单个失败不影响其他
  if (path === "/api/sync-check" && method === "POST") {
    try {
      const urls = validateSyncUrls(
        body.urls !== undefined ? parseSyncUrls(body.urls)
        : body.url !== undefined ? parseSyncUrls(body.url)
        : resolveSyncUrls(settings));
      if (!urls.length) return err("请先填写同步源地址");
      return json({ ok: true, results: await checkSyncSources(env, urls) });
    } catch (e) { return err(e.message); }
  }
  // 立即同步（多源）：依次同步每个源，单个失败不影响其他；同名版本变化更新，不存在新增；
  // 源里没有的不删；确认失效（dead 且源里仍是同一链接）按开关删除，见 syncList
  if (path === "/api/sync-now" && method === "POST") {
    let urls;
    try {
      urls = validateSyncUrls(
        body.urls !== undefined ? parseSyncUrls(body.urls)
        : body.url !== undefined ? parseSyncUrls(body.url)
        : resolveSyncUrls(settings));
    } catch (e) { return err(e.message); }
    if (!urls.length) return err("请先填写同步源地址");
    if (body.urls !== undefined || body.url !== undefined) {
      await setSetting(env, "syncUrls", urls.join("\n"));
      await setSetting(env, "syncUrl", urls[0] || ""); // 兼容旧字段
    }
    try {
      // 分批同步：前端循环传 offset 推进（每批 SYNC_CHUNK_SIZE 个源），
      // 避免 50 个源挤在单次请求里撞子请求上限/超时
      const r = await runSync(env, urls, {
        offset: body.offset || 0, limit: body.limit || SYNC_CHUNK_SIZE,
      });
      if (r.done) await logOp(env, ip, "立即同步",
        `${urls.length} 个源，新增 ${r.imported}，更新 ${r.updated}，删除失效 ${r.deleted || 0}`);
      return json({ ok: true, ...r });
    } catch (e) { return err("同步失败：" + e.message); }
  }
  // 直链失效检测：检测本身只标记；同步确认仍失效是否删除由 syncDeleteDeadEnabled 开关控制（默认开）
  if (path === "/api/link-check" && method === "GET") {
    const o = await linkCheckOverview(env);
    const auto = resolveAutoScan(settings);
    const lastAutoJob = auto.lastJobId
      ? await getLinkScanJobById(env, auto.lastJobId).catch(() => null) : null;
    return json({ ok: true, ...o,
      autoScan: { enabled: auto.enabled, hour: auto.hour, lastDate: auto.lastDate,
        lastAt: auto.lastAt, lastNote: auto.lastNote,
        lastJob: lastAutoJob && lastAutoJob.id ? lastAutoJob : null },
      deleteDeadEnabled: resolveSyncDeleteDead(settings),
      blacklist: await deadLinkCount(env),
      scan: await getLinkScanJob(env).catch(() => null) });
  }
  if (path === "/api/link-check" && method === "POST") {
    const ids = [...new Set((body.ids || []).map(Number).filter(Boolean))];
    if (!ids.length) return err("请先勾选应用");
    if (ids.length > LINK_CHECK_BATCH_MAX)
      return err(`单次最多检测 ${LINK_CHECK_BATCH_MAX} 条，请分批或用全量扫描`);
    const { results: rows } = await env.DB.prepare(
      `SELECT id, name, downloadURL, isLanZouCloud, linkStatus, iconURL, iconStatus, iconError FROM apps WHERE id IN (${ids.map(() => "?").join(",")})`
    ).bind(...ids).all();
    const r = await checkAppsLinks(env, rows);
    return json({ ok: true, ...r, overview: await linkCheckOverview(env) });
  }
  if (path === "/api/link-check/scan" && method === "POST") {
    const afterId = Math.max(0, parseInt(body.afterId || "0", 10) || 0);
    const limit = Math.min(LINK_CHECK_BATCH_MAX,
      Math.max(1, parseInt(body.limit || String(LINK_CHECK_BATCH_MAX), 10) || LINK_CHECK_BATCH_MAX));
    const { results: rows } = await env.DB.prepare(
      `SELECT id, name, downloadURL, isLanZouCloud, linkStatus, iconURL, iconStatus, iconError FROM apps
       WHERE id > ? ORDER BY id ASC LIMIT ?`
    ).bind(afterId, limit).all();
    const r = rows.length ? await checkAppsLinks(env, rows)
      : { checked: 0, ok: 0, dead: 0, unknown: 0, skippedDead: 0, results: [] };
    const overview = await linkCheckOverview(env);
    return json({ ok: true, ...r, overview,
      nextAfterId: rows.length ? rows.at(-1).id : afterId,
      done: rows.length < limit });
  }
  // 后台全量扫描任务：启动后服务端队列并行推进，关页面不中断；
  // 已在运行重复启动直接返回当前任务。停止后旧队列消息自动失效。
  if (path === "/api/link-check/scan/start" && method === "POST") {
    try {
      const r = await startLinkScan(env);
      return json({ ok: true, ...r, overview: await linkCheckOverview(env) });
    } catch (e) { return err(e.message); }
  }
  if (path === "/api/link-check/scan/stop" && method === "POST") {
    const r = await stopLinkScan(env);
    return json({ ok: true, ...r, overview: await linkCheckOverview(env) });
  }
  // 一键下架失效应用：只删 linkStatus='dead'（unknown/未检测不动），分批删除前端循环推进。
  // 每批先取 id 再按 50 个一组 DELETE ... IN（D1 变量上限 100），带 dead 守卫防并发误伤。
  if (path === "/api/link-check/delete-dead" && method === "POST") {
    const limit = Math.min(2000,
      Math.max(1, parseInt(body.limit || "500", 10) || 500));
    const { results: rows } = await env.DB.prepare(
      "SELECT id, name, version, downloadURL FROM apps WHERE linkStatus='dead' ORDER BY id ASC LIMIT ?"
    ).bind(limit).all();
    // 删除前先记失效黑名单（默认记；确认弹窗取消勾选时 body.blacklist=false，只删不拉黑），
    // 同步/导入不再把同名同链接加回
    const blacklisted = body.blacklist === false ? 0 : await recordDeadLinks(env, rows);
    let deleted = 0;
    for (let i = 0; i < rows.length; i += 50) {
      const chunk = rows.slice(i, i + 50).map((r) => r.id);
      const r = await env.DB.prepare(
        `DELETE FROM apps WHERE linkStatus='dead' AND id IN (${chunk.map(() => "?").join(",")})`
      ).bind(...chunk).run();
      deleted += r?.meta?.changes ?? chunk.length;
    }
    if (deleted) await invalidateSourceCache();
    const overview = await linkCheckOverview(env);
    if (deleted) await logOp(env, ip, "一键下架失效应用",
      `删除 ${deleted} 条，黑名单 ${blacklisted} 条`);
    await bumpUsage(env, { d1Writes: deleted + blacklisted });
    return json({ ok: true, deleted, blacklisted, remaining: overview.dead,
      done: overview.dead === 0, overview, blacklist: await deadLinkCount(env) });
  }
  // 失效黑名单：查看（搜索+分页）、单条移除、清空。移除后下次同步可重新加回。
  if (path === "/api/link-check/dead-links" && method === "GET") {
    const q = `%${url.searchParams.get("q") || ""}%`;
    const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10));
    const pageSize = Math.min(100, Math.max(1,
      parseInt(url.searchParams.get("pageSize") || "20", 10)));
    try {
      const total = (await env.DB.prepare(
        "SELECT COUNT(*) c FROM dead_links WHERE name LIKE ? OR downloadURL LIKE ?"
      ).bind(q, q).first()).c;
      const { results } = await env.DB.prepare(
        `SELECT id, name, downloadURL, version, deletedAt FROM dead_links
         WHERE name LIKE ? OR downloadURL LIKE ? ORDER BY id DESC LIMIT ? OFFSET ?`
      ).bind(q, q, pageSize, (page - 1) * pageSize).all();
      return json({ ok: true, total, page, pageSize, items: results });
    } catch { return json({ ok: true, total: 0, page, pageSize, items: [] }); }
  }
  if (path === "/api/link-check/dead-links/clear" && method === "POST") {
    let cleared = 0;
    try {
      const r = await env.DB.prepare("DELETE FROM dead_links").run();
      cleared = r?.meta?.changes ?? 0;
    } catch { /* 表不存在按已清空 */ }
    return json({ ok: true, cleared, blacklist: 0 });
  }
  const deadLinkMatch = path.match(/^\/api\/link-check\/dead-links\/(\d+)$/);
  if (deadLinkMatch && method === "DELETE") {
    let removed = 0;
    try {
      const r = await env.DB.prepare("DELETE FROM dead_links WHERE id=?")
        .bind(+deadLinkMatch[1]).run();
      removed = r?.meta?.changes ?? 0;
    } catch { /* 表不存在 */ }
    return json({ ok: true, removed, blacklist: await deadLinkCount(env) });
  }
  const appMatch = path.match(/^\/api\/apps\/(\d+)$/);
  if (appMatch) {
    const id = +appMatch[1];
    if (method === "GET") {
      const row = await env.DB.prepare("SELECT * FROM apps WHERE id=?").bind(id).first();
      return row ? json(row) : err("不存在", 404);
    }
    if (method === "PUT") {
      const bad = await validateAppBody(env, body, id);
      if (bad) return bad;
      const old = await env.DB.prepare(
        "SELECT downloadURL, iconURL, pinned, name FROM apps WHERE id=?").bind(id).first();
      const urlChanged = String(old?.downloadURL ?? "") !== String(body.downloadURL ?? "");
      const iconChanged = String(old?.iconURL ?? "") !== String(body.iconURL ?? "");
      body.pinned = body.pinned === undefined
        ? (Number(old?.pinned) ? 1 : 0)
        : (body.pinned === true || body.pinned === 1 || body.pinned === "1" ? 1 : 0);
      await env.DB.prepare(
        `UPDATE apps SET ${APP_FIELDS.map((f) => `${f}=?`).join(",")}` +
        (urlChanged ? ",linkStatus='',linkCheckedAt='',linkError=''" : "") +
        (iconChanged ? ",iconStatus='',iconCheckedAt='',iconError=''" : "") + " WHERE id=?"
      ).bind(...appValues(body), id).run();
      await invalidateSourceCache();
      return json({ ok: true });
    }
    if (method === "DELETE") {
      const old = await env.DB.prepare("SELECT name FROM apps WHERE id=?").bind(id).first();
      await env.DB.prepare("DELETE FROM apps WHERE id=?").bind(id).run();
      await invalidateSourceCache();
      await logOp(env, ip, "删除应用", old?.name || `#${id}`);
      return json({ ok: true });
    }
  }

  const pinMatch = path.match(/^\/api\/apps\/(\d+)\/pin$/);
  if (pinMatch && method === "POST") {
    const pinned = body.pinned === true || body.pinned === 1 || body.pinned === "1" ? 1 : 0;
    const old = await env.DB.prepare("SELECT name FROM apps WHERE id=?")
      .bind(+pinMatch[1]).first();
    if (!old) return err("不存在", 404);
    await env.DB.prepare("UPDATE apps SET pinned=? WHERE id=?")
      .bind(pinned, +pinMatch[1]).run();
    await invalidateSourceCache();
    await logOp(env, ip, pinned ? "置顶应用" : "取消置顶", old.name || "");
    return json({ ok: true, pinned });
  }
  // 操作日志查看（分页）
  if (path === "/api/op-logs" && method === "GET") {
    return json({ ok: true, ...(await listOpLogs(env, {
      page: url.searchParams.get("page"), pageSize: url.searchParams.get("pageSize"),
    })) });
  }
  if (path === "/api/udids" && method === "GET") {
    const q = (url.searchParams.get("q") || "").trim();
    const stmt = q
      ? env.DB.prepare("SELECT * FROM udids WHERE udid LIKE ? OR reason LIKE ? ORDER BY last_ts DESC LIMIT 500").bind(`%${q}%`, `%${q}%`)
      : env.DB.prepare("SELECT * FROM udids ORDER BY last_ts DESC LIMIT 500");
    const { results } = await stmt.all();
    return json({ udids: results });
  }
  const udidMatch = path.match(/^\/api\/udids\/(.+)\/(unblock|block)$/);
  if (udidMatch && method === "POST") {
    const udid = decodeURIComponent(udidMatch[1]);
    if (udidMatch[2] === "unblock") {
      await env.DB.prepare("UPDATE udids SET blocked=0, reason='' WHERE udid=?").bind(udid).run();
      await env.DB.prepare("DELETE FROM ip_seen WHERE udid=?").bind(udid).run();
      await env.DB.prepare("UPDATE udids SET ips=0 WHERE udid=?").bind(udid).run();
    } else {
      await env.DB.prepare("UPDATE udids SET blocked=1, reason='手动封禁' WHERE udid=?").bind(udid).run();
    }
    return json({ ok: true });
  }

  if (path === "/api/settings" && method === "GET") {
    const out = {};
    for (const k of SETTING_KEYS) out[k] = settings[k] || "";
    out.sourceKey = settings.sourceKey || ""; // 仅登录后可见，供后台显示私密源地址
    out.sourceIconCustom = !!parseSourceIconData(settings.sourceIconData);
    out.sourceIconPreview = out.sourceIconCustom
      ? `/source-icon.jpg?v=${encodeURIComponent(settings.sourceIconUpdatedAt || "")}`
      : (settings.sourceIcon || "");
    out.syncUrls = (await migrateSyncUrls(env, settings)).join("\n"); // 旧 syncUrl 自动迁移
    out.syncUrl = settings.syncUrl || "";
    out.syncEnabled = settings.syncEnabled || "0";
    out.lastSyncAt = settings.lastSyncAt || "";
    out.lastSyncResult = settings.lastSyncResult || "";
    out.syncIntervalHours = String(resolveSyncIntervalHours(settings));
    out.syncSourceStatus = settings.syncSourceStatus || "";
    // GitHub 托管：只返回仓库与是否已配置，Token 原文绝不返回（write-only）
    out.githubRepo = settings.githubRepo || DEFAULT_GITHUB_REPO;
    out.githubTokenConfigured = !!settings.githubToken;
    // GitHub 抓取 Token 与上传 Token 分开，同样只返回是否已配置
    out.githubFetchTokenConfigured = !!settings.githubFetchToken;
    const autoCfg = resolveAutoScan(settings); // 每日自动全量扫描：默认开、凌晨 3 点
    out.linkAutoScanEnabled = autoCfg.enabled ? "1" : "0";
    out.linkAutoScanHour = String(autoCfg.hour);
    out.syncDeleteDeadEnabled = resolveSyncDeleteDead(settings) ? "1" : "0"; // 默认开
    const staleCfg = resolveStaleHide(settings); // 默认开、6 个月（未配置时不写库）
    out.hideStaleEnabled = staleCfg.enabled ? "1" : "0";
    out.hideStaleMonths = String(staleCfg.months);
    const backupCfg = resolveBackupConfig(settings); // Token 只返回是否已配置
    out.backupRepo = backupCfg.repo;
    out.backupTokenConfigured = backupCfg.tokenConfigured;
    out.backupEnabled = backupCfg.enabled ? "1" : "0";
    out.backupKeep = String(backupCfg.keep);
    out.backupHour = String(backupCfg.hour);
    out.lastBackupAt = backupCfg.lastAt;
    out.lastBackupResult = backupCfg.lastResult;
    return json(out);
  }
  // 私密源密钥：生成/重置（48 位随机十六进制）与关闭（清空=恢复公开）
  if (path === "/api/source-key/generate" && method === "POST") {
    const key = [...crypto.getRandomValues(new Uint8Array(24))]
      .map((b) => b.toString(16).padStart(2, "0")).join("");
    await setSetting(env, "sourceKey", key);
    await invalidateSourceCache();
    await invalidateStaleSourceCache(); // 旧密钥不能再拉兜底副本
    await logOp(env, ip, "生成/重置源密钥", "");
    return json({ ok: true, sourceKey: key });
  }
  if (path === "/api/source-key/clear" && method === "POST") {
    await setSetting(env, "sourceKey", "");
    await invalidateSourceCache();
    await invalidateStaleSourceCache();
    await logOp(env, ip, "关闭源私密", "");
    return json({ ok: true, sourceKey: "" });
  }
  if (path === "/api/settings" && method === "PUT") {
    // 先全部校验再写入，避免校验失败时已写一半
    let urls = null, interval = null, staleMonths = null, autoScanHour = null;
    let backupKeep = null, backupHour = null;
    try {
      if (body.syncUrls !== undefined || body.syncUrl !== undefined)
        urls = validateSyncUrls(parseSyncUrls(
          body.syncUrls !== undefined ? body.syncUrls : body.syncUrl));
      if (body.syncIntervalHours !== undefined)
        interval = validateSyncIntervalHours(body.syncIntervalHours);
      if (body.hideStaleMonths !== undefined)
        staleMonths = validateStaleMonths(body.hideStaleMonths);
      if (body.linkAutoScanHour !== undefined)
        autoScanHour = validateAutoScanHour(body.linkAutoScanHour);
      if (body.backupKeep !== undefined)
        backupKeep = validateBackupKeep(body.backupKeep);
      if (body.backupHour !== undefined)
        backupHour = validateBackupHour(body.backupHour);
      if (body.sourceIcon !== undefined && String(body.sourceIcon).trim()) {
        let u;
        try { u = new URL(String(body.sourceIcon).trim()); } catch {
          throw new Error("源图标链接格式不对，须为 http/https 地址（留空用默认图标）");
        }
        if (!["http:", "https:"].includes(u.protocol) || !u.hostname)
          throw new Error("源图标链接只支持 http/https（留空用默认图标）");
      }
      if (body.backupRepo !== undefined && String(body.backupRepo).trim()
          && !parseRepoSetting(String(body.backupRepo).trim()))
        throw new Error("备份仓库格式不对，应为 owner/repo");
    } catch (e) { return err(e.message); }
    for (const k of SETTING_KEYS)
      if (body[k] !== undefined) await setSetting(env, k, body[k]);
    // 填了源图标链接即以链接为准，清掉本地上传图，避免两边打架
    if (body.sourceIcon !== undefined && String(body.sourceIcon).trim()) {
      await setSetting(env, "sourceIconData", "");
      await setSetting(env, "sourceIconUpdatedAt", "");
    }
    if (urls) {
      await setSetting(env, "syncUrls", urls.join("\n"));
      await setSetting(env, "syncUrl", urls[0] || ""); // 兼容旧字段
    }
    if (body.syncEnabled !== undefined)
      await setSetting(env, "syncEnabled", body.syncEnabled === "1" || body.syncEnabled === true ? "1" : "0");
    if (interval !== null) await setSetting(env, "syncIntervalHours", String(interval));
    if (body.linkAutoScanEnabled !== undefined)
      await setSetting(env, "linkAutoScanEnabled",
        body.linkAutoScanEnabled === "0" || body.linkAutoScanEnabled === false ? "0" : "1");
    if (autoScanHour !== null) await setSetting(env, "linkAutoScanHour", String(autoScanHour));
    if (body.syncDeleteDeadEnabled !== undefined)
      await setSetting(env, "syncDeleteDeadEnabled",
        body.syncDeleteDeadEnabled === "0" || body.syncDeleteDeadEnabled === false ? "0" : "1");
    if (body.hideStaleEnabled !== undefined)
      await setSetting(env, "hideStaleEnabled",
        body.hideStaleEnabled === "0" || body.hideStaleEnabled === false ? "0" : "1");
    if (staleMonths !== null) await setSetting(env, "hideStaleMonths", String(staleMonths));
    if (body.backupRepo !== undefined)
      await setSetting(env, "backupRepo", String(body.backupRepo).trim());
    if (body.backupEnabled !== undefined)
      await setSetting(env, "backupEnabled",
        body.backupEnabled === "1" || body.backupEnabled === true ? "1" : "0");
    if (backupKeep !== null) await setSetting(env, "backupKeep", String(backupKeep));
    if (backupHour !== null) await setSetting(env, "backupHour", String(backupHour));
    await invalidateSourceCache(); // 源名/标识/品牌/隐藏规则可能变化，清缓存让两端点立即生效
    if (urls || interval !== null || body.syncEnabled !== undefined)
      await logOp(env, ip, "修改同步设置",
        `${urls ? urls.length + " 个源" : ""}${interval !== null ? `，频率 ${interval} 小时` : ""}`
        + (body.syncEnabled !== undefined
          ? `，自动同步${body.syncEnabled === "1" || body.syncEnabled === true ? "开" : "关"}` : ""));
    return json({ ok: true });
  }
  // 源图标本地上传：前端压成 512x512 JPEG 的 data URL 存 settings，
  // 经公开端点 /source-icon.jpg 供客户端显示；清除后恢复默认图标。
  if (path === "/api/source-icon/upload" && method === "POST") {
    let dataUrl;
    try { dataUrl = validateSourceIconDataUrl(body.dataUrl); }
    catch (e) { return err(e.message); }
    const updatedAt = String(Date.now());
    await setSetting(env, "sourceIconData", dataUrl);
    await setSetting(env, "sourceIconUpdatedAt", updatedAt);
    await setSetting(env, "sourceIcon", ""); // 上传图优先，清链接防打架
    await invalidateSourceCache();
    await logOp(env, ip, "上传源图标", "");
    return json({ ok: true, sourceIconPreview: `/source-icon.jpg?v=${updatedAt}` });
  }
  if (path === "/api/source-icon/clear" && method === "POST") {
    await setSetting(env, "sourceIconData", "");
    await setSetting(env, "sourceIconUpdatedAt", "");
    await setSetting(env, "sourceIcon", "");
    await invalidateSourceCache();
    await logOp(env, ip, "清除源图标", "");
    return json({ ok: true });
  }
  // GitHub 文件托管设置：Token write-only，保存时为空表示不修改，接口永不回显原文
  if (path === "/api/github-hosting/save" && method === "POST") {
    const repo = String(body.repo || "").trim() || DEFAULT_GITHUB_REPO;
    if (!parseRepoSetting(repo)) return err("仓库格式不对，应为 owner/repo，如 shiren23333/my-source-files");
    await setSetting(env, "githubRepo", repo);
    const token = String(body.token || "").trim();
    if (token) await setSetting(env, "githubToken", token);
    return json({ ok: true, githubRepo: repo, githubTokenConfigured: !!(token || settings.githubToken) });
  }
  if (path === "/api/github-hosting/clear-token" && method === "POST") {
    await setSetting(env, "githubToken", "");
    return json({ ok: true, githubTokenConfigured: false });
  }
  if (path === "/api/github-hosting/test" && method === "POST") {
    // 可测未保存的仓库/Token（表单里填了就用填的，没填用已保存的）
    const repo = String(body.repo || "").trim() || settings.githubRepo || DEFAULT_GITHUB_REPO;
    const token = String(body.token || "").trim() || settings.githubToken || "";
    try { return json(await testGithubConnection({ repo, token })); }
    catch (e) { return err(e.message); }
  }
  // GitHub 抓取 Token：与上传 Token 分开存 settings.githubFetchToken；
  // write-only，保存时为空表示不修改，接口永不回显原文，备份导出不含。
  if (path === "/api/github-fetch-token/save" && method === "POST") {
    const token = String(body.token || "").trim();
    if (token) await setSetting(env, "githubFetchToken", token);
    return json({ ok: true,
      githubFetchTokenConfigured: !!(token || settings.githubFetchToken) });
  }
  if (path === "/api/github-fetch-token/clear-token" && method === "POST") {
    await setSetting(env, "githubFetchToken", "");
    return json({ ok: true, githubFetchTokenConfigured: false });
  }
  if (path === "/api/change-password" && method === "POST") {
    if (!(await verifyPassword(body.oldPassword || "", settings.passwordHash)))
      return err("原密码错误", 401);
    if (!body.newPassword || body.newPassword.length < 8) return err("新密码至少 8 位");
    const cur = await getSession(req, env);
    await setSetting(env, "passwordHash", await hashPassword(body.newPassword));
    await env.DB.prepare("DELETE FROM sessions").run(); // 踢掉全部会话
    await logOp(env, ip, "修改管理密码", "");
    return json({ ok: true }, 200, { "set-cookie": await createSession(env, cur ? cur.remember : true) });
  }
  // 自动备份设置：专用私有仓库 + Token（write-only），与上传/抓取 Token 分开
  if (path === "/api/backup/save" && method === "POST") {
    const repo = String(body.repo || "").trim();
    if (repo && !parseRepoSetting(repo)) return err("备份仓库格式不对，应为 owner/repo");
    let keep = null, hour = null;
    try {
      if (body.keep !== undefined) keep = validateBackupKeep(body.keep);
      if (body.hour !== undefined) hour = validateBackupHour(body.hour);
    } catch (e) { return err(e.message); }
    const token = String(body.token || "").trim();
    const entries = { backupRepo: repo };
    if (token) entries.backupToken = token;
    if (body.enabled !== undefined)
      entries.backupEnabled = body.enabled === "1" || body.enabled === true ? "1" : "0";
    if (keep !== null) entries.backupKeep = String(keep);
    if (hour !== null) entries.backupHour = String(hour);
    await setSettings(env, entries); // 一次批量写，避免串行多次写在手机网络下断连
    await logOp(env, ip, "修改自动备份设置", repo || "（未填仓库）");
    const cfg = resolveBackupConfig(await getSettings(env));
    return json({ ok: true, backupRepo: cfg.repo,
      backupTokenConfigured: cfg.tokenConfigured, configured: cfg.configured,
      backupEnabled: cfg.enabled ? "1" : "0", backupKeep: cfg.keep, backupHour: cfg.hour });
  }
  if (path === "/api/backup/clear-token" && method === "POST") {
    await setSetting(env, "backupToken", "");
    await logOp(env, ip, "清除备份 Token", "");
    return json({ ok: true, backupTokenConfigured: false });
  }
  if (path === "/api/backup/test" && method === "POST") {
    const repo = String(body.repo || "").trim() || settings.backupRepo || "";
    const token = String(body.token || "").trim() || settings.backupToken || "";
    try { return json(await testBackupConnection({ repo, token })); }
    catch (e) { return err(e.message); }
  }
  if (path === "/api/backup/run" && method === "POST") {
    try {
      // 表单里有未保存的仓库/Token 时先保存再备份，避免读到旧设置
      const repo = String(body.repo || "").trim();
      const token = String(body.token || "").trim();
      if (repo || token) {
        if (repo && !parseRepoSetting(repo)) return err("备份仓库格式不对，应为 owner/repo");
        const entries = {};
        if (repo) entries.backupRepo = repo;
        if (token) entries.backupToken = token;
        if (body.keep !== undefined) entries.backupKeep = String(validateBackupKeep(body.keep));
        if (body.hour !== undefined) entries.backupHour = String(validateBackupHour(body.hour));
        if (body.enabled !== undefined)
          entries.backupEnabled = body.enabled === "1" || body.enabled === true ? "1" : "0";
        await setSettings(env, entries);
      }
      const r = await runBackup(env, { ip });
      return json({ ok: true, ...r });
    } catch (e) { return err(e.message); }
  }
  if (path === "/api/check-link" && method === "POST") {
    const r = await checkDownloadLink({ downloadURL: body.url || "",
      isLanZouCloud: body.isLanZouCloud ? 1 : 0 });
    return json({ ok: r.linkStatus === "ok", linkStatus: r.linkStatus, error: r.linkError });
  }
  return err("接口不存在", 404);
}
