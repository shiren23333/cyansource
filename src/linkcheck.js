// 直链失效检测：检测本身只标记；同步确认仍失效时按开关删除（见 sync.js syncList）。判定防误杀——只有 404/410（和空链接）算失效，
// 403/401/405 等（防盗链、拒 HEAD、需登录）与网络错误/超时一律 unknown。
import { getSettings, setSetting } from "./_utils.js";
import { bumpUsage } from "./ops.js";

export const LINK_CHECK_TIMEOUT_MS = 8000;
// 每条应用检测直链+图标两个请求（少数降级 GET 再加），单次接口/分片 20 条
// 最坏约 40+ 子请求，守住 Workers 免费版单 invocation 50 子请求上限。
export const LINK_CHECK_BATCH_MAX = 20;   // 单次接口最多检测条数（防超时，前端分批）
export const LINK_SCAN_BATCH = 20;        // 后台全量扫描每片条数（直链+图标）
const CONCURRENCY = 10;
const SCAN_LOCK_MS = 90 * 1000; // 单批最慢约 4 轮×8 秒超时，锁 90 秒防下一分钟 cron 重叠推进

export function isLanZouLink(app) {
  if (Number(app?.isLanZouCloud) === 1) return true;
  try { return new URL(String(app?.downloadURL || "")).hostname.toLowerCase().includes("lanzou"); }
  catch { return false; }
}

async function cancelBody(res) {
  try { await res?.body?.cancel(); } catch { /* 已读完/不支持时忽略 */ }
}

// 检测一条直链，返回 { linkStatus: 'ok'|'dead'|'unknown', linkError }
// fetchImpl 可注入（测试 mock）；不写库。
export async function checkDownloadLink(app, { fetchImpl = fetch, timeoutMs = LINK_CHECK_TIMEOUT_MS } = {}) {
  const url = String(app?.downloadURL ?? app?.url ?? "").trim();
  if (!url) return { linkStatus: "dead", linkError: "无下载链接" };
  let parsed;
  try { parsed = new URL(url); } catch { return { linkStatus: "unknown", linkError: "链接格式不对，未检测" }; }
  if (!["http:", "https:"].includes(parsed.protocol))
    return { linkStatus: "unknown", linkError: "非 http/https 链接，未检测" };
  if (isLanZouLink({ ...app, downloadURL: url }))
    return { linkStatus: "unknown", linkError: "蓝奏云需解析，未检测" };

  const attempt = async (method, headers) => {
    const res = await fetchImpl(url, {
      method, headers, redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const status = res.status;
    await cancelBody(res); // 只看状态码，绝不下载文件本体
    return status;
  };
  try {
    let status = await attempt("HEAD", { "user-agent": "resource-distribution-manager/link-check" });
    // 服务器不支持 HEAD 时降级为带 Range 的 GET（只请求第 1 字节且不读 body）
    if (status === 405 || status === 501)
      status = await attempt("GET", {
        "user-agent": "resource-distribution-manager/link-check",
        Range: "bytes=0-0",
      });
    if (status >= 200 && status < 400) return { linkStatus: "ok", linkError: "" };
    if (status === 404 || status === 410)
      return { linkStatus: "dead", linkError: `HTTP ${status}` };
    return { linkStatus: "unknown", linkError: `HTTP ${status}（可能防盗链/需登录，未判定失效）` };
  } catch (e) {
    const timeout = e?.name === "TimeoutError" || e?.name === "AbortError";
    return {
      linkStatus: "unknown",
      linkError: timeout ? `检测超时（${Math.round(timeoutMs / 1000)} 秒）` : "网络错误：" + (e?.message || e),
    };
  }
}

// 检测图标链接：判定与直链同规则防误杀（只有 404/410 算失效，403/超时未知）。
// 无图标不算失效（输出时本来就用默认图）；已知失效图标不再重复请求。
export async function checkIconLink(app, opts = {}) {
  const url = String(app?.iconURL ?? "").trim();
  if (!url) return { iconStatus: "unknown", iconError: "无图标地址" };
  const r = await checkDownloadLink(
    { downloadURL: url, isLanZouCloud: 0 }, opts);
  return { iconStatus: r.linkStatus, iconError: r.linkError };
}

// 批量检测并写回状态。写回带 downloadURL 守卫：检测期间链接被换掉则不覆盖重置结果。
// 每条被检应用写一行（更新检查时间，保证 cron 能轮转到下一批）。
// 已知失效（linkStatus='dead'）直接跳过：不发请求、不写库，计入 skippedDead；
// 链接被编辑/同步更新后状态已重置为未检测的，照常检测。
export async function checkAppsLinks(env, rows, opts = {}) {
  const checkedAt = new Date().toISOString();
  const todo = rows.filter((r) => r.linkStatus !== "dead");
  const skippedDead = rows.length - todo.length;
  const results = new Array(todo.length);
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const i = next++;
      const row = todo[i];
      const r = await checkDownloadLink(row, opts);
      // 图标顺带检测：已知失效图标跳过请求，其余与直链同判定
      const icon = row.iconStatus === "dead"
        ? { iconStatus: "dead", iconError: row.iconError || "HTTP 404" }
        : await checkIconLink(row, opts);
      results[i] = { id: row.id, name: row.name || "", ...r, ...icon,
        linkCheckedAt: checkedAt, iconCheckedAt: checkedAt };
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, todo.length) }, worker));
  // 一条 UPDATE 同时写直链+图标状态（一行写）；守卫链接未被换掉
  const stmts = results.map((r, i) => env.DB.prepare(
    `UPDATE apps SET linkStatus=?, linkCheckedAt=?, linkError=?,
       iconStatus=?, iconCheckedAt=?, iconError=?
     WHERE id=? AND downloadURL=? AND iconURL=?`
  ).bind(r.linkStatus, checkedAt, r.linkError,
    r.iconStatus, checkedAt, r.iconError,
    r.id, String(todo[i].downloadURL ?? ""), String(todo[i].iconURL ?? "")));
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
  const summary = { checked: results.length, ok: 0, dead: 0, unknown: 0,
    skippedDead, iconDead: 0, iconOk: 0, iconUnknown: 0 };
  for (const r of results) {
    summary[r.linkStatus]++;
    if (r.iconStatus === "dead") summary.iconDead++;
    else if (r.iconStatus === "ok") summary.iconOk++;
    else summary.iconUnknown++;
  }
  await bumpUsage(env, { d1Writes: results.length });
  return { ...summary, results, checkedAt };
}

// 失效/未检测/总数统计（概览与检测区共用）
export async function linkCheckOverview(env) {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) total,
       SUM(CASE WHEN linkStatus='dead' THEN 1 ELSE 0 END) dead,
       SUM(CASE WHEN linkStatus='ok' THEN 1 ELSE 0 END) ok,
       SUM(CASE WHEN linkStatus='unknown' THEN 1 ELSE 0 END) unknown,
       SUM(CASE WHEN linkStatus='' OR linkStatus IS NULL THEN 1 ELSE 0 END) unchecked,
       SUM(CASE WHEN iconStatus='dead' THEN 1 ELSE 0 END) icon_dead,
       SUM(CASE WHEN iconStatus='' OR iconStatus IS NULL THEN 1 ELSE 0 END) icon_unchecked
     FROM apps`
  ).first();
  return {
    total: row?.total || 0, dead: row?.dead || 0, ok: row?.ok || 0,
    unknown: row?.unknown || 0, unchecked: row?.unchecked || 0,
    iconDead: row?.icon_dead || 0, iconUnchecked: row?.icon_unchecked || 0,
  };
}

// ---- 后台全量扫描任务 ----
// 主路径 Cloudflare Queues 并行分片：启动时把待检 id 按 20 条/片入队（直链+图标双检），
// 多个消费者 invocation 并发检测（每片 40 条 HEAD + 少数降级 GET，
// 在单 invocation 50 子请求上限内）。1.7 万条约 850 片，
// 队列操作约 850×3=2550 次（免费 1 万/天），消费者请求约 850 次
// （Workers 免费 10 万/天），D1 写入约等于检测条数 + 分片记账约 866 行。
// 无队列绑定时（开源自部署未建队列）退回 cron 每分钟推进 20 条的游标模式。
// 任务与分片记账存 D1 表（原子计数，防并行消费者覆盖进度）：
// link_scan_jobs 一行一轮，link_scan_shards 记录已完成分片防重试重复计数。
// 已知失效跳过不入队；扫描期间新导入/链接更新重置的应用由下次每日自动全量扫描补检。
const SCAN_TABLES = [
  `CREATE TABLE IF NOT EXISTS link_scan_jobs (
     id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'running',
     mode TEXT NOT NULL DEFAULT 'queue',
     total INTEGER NOT NULL DEFAULT 0, checked INTEGER NOT NULL DEFAULT 0,
     ok INTEGER NOT NULL DEFAULT 0, dead INTEGER NOT NULL DEFAULT 0,
     unknown INTEGER NOT NULL DEFAULT 0, skipped_dead INTEGER NOT NULL DEFAULT 0,
     total_shards INTEGER NOT NULL DEFAULT 0, done_shards INTEGER NOT NULL DEFAULT 0,
     after_id INTEGER NOT NULL DEFAULT 0, lock_until INTEGER NOT NULL DEFAULT 0,
     started_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '',
     finished_at TEXT NOT NULL DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS link_scan_shards (
     job_id TEXT NOT NULL, shard_idx INTEGER NOT NULL,
     PRIMARY KEY (job_id, shard_idx))`,
];
let scanTablesReady = false;
async function ensureScanTables(env) {
  if (scanTablesReady) return;
  for (const sql of SCAN_TABLES) await env.DB.prepare(sql).run();
  scanTablesReady = true;
}
// 测试用：mock env 切换时重置建表缓存
export function _resetScanTablesCache() { scanTablesReady = false; }

function rowToJob(r) {
  if (!r) return { id: "", status: "idle", mode: "", total: 0, checked: 0, ok: 0,
    dead: 0, unknown: 0, skippedDead: 0, totalShards: 0, doneShards: 0,
    afterId: 0, startedAt: "", updatedAt: "", finishedAt: "" };
  return { id: r.id, status: r.status, mode: r.mode, total: r.total,
    checked: r.checked, ok: r.ok, dead: r.dead, unknown: r.unknown,
    skippedDead: r.skipped_dead, totalShards: r.total_shards,
    doneShards: r.done_shards, afterId: r.after_id,
    startedAt: r.started_at, updatedAt: r.updated_at, finishedAt: r.finished_at,
    lockUntil: r.lock_until || 0 };
}

export async function getLinkScanJob(env) {
  await ensureScanTables(env);
  const row = await env.DB.prepare(
    "SELECT * FROM link_scan_jobs ORDER BY started_at DESC, id DESC LIMIT 1").first();
  return rowToJob(row);
}

export async function getLinkScanJobById(env, id) {
  await ensureScanTables(env);
  return rowToJob(await env.DB.prepare(
    "SELECT * FROM link_scan_jobs WHERE id=?").bind(id).first());
}

// 启动后台扫描：已有运行中任务则原样返回（防重复启动，不重置进度）；
// 否则新建一轮。停止/完成后重新开始是全新一轮，旧队列消息凭 jobId 失效。
export async function startLinkScan(env) {
  await ensureScanTables(env);
  const cur = await getLinkScanJob(env);
  if (cur.status === "running") return { job: cur, alreadyRunning: true };
  const o = await linkCheckOverview(env);
  const now = new Date().toISOString();
  const id = `scan-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const mode = env.LINK_SCAN_QUEUE ? "queue" : "cron";
  const total = Math.max(0, o.total - o.dead); // 已知失效跳过，不计入待检
  await env.DB.prepare(
    `INSERT INTO link_scan_jobs
     (id,status,mode,total,skipped_dead,started_at,updated_at)
     VALUES (?,?,?,?,?,?,?)`
  ).bind(id, total ? "running" : "done", mode, total, o.dead, now, now).run();
  if (!total) {
    await env.DB.prepare("UPDATE link_scan_jobs SET finished_at=? WHERE id=?")
      .bind(now, id).run();
    return { job: await getLinkScanJobById(env, id), alreadyRunning: false };
  }
  if (mode === "queue") {
    try {
      const { results } = await env.DB.prepare(
        `SELECT id FROM apps
         WHERE linkStatus IS NULL OR linkStatus <> 'dead' ORDER BY id ASC`).all();
      const ids = results.map((r) => r.id);
      const shards = [];
      for (let i = 0; i < ids.length; i += LINK_SCAN_BATCH)
        shards.push(ids.slice(i, i + LINK_SCAN_BATCH));
      await env.DB.prepare(
        "UPDATE link_scan_jobs SET total=?, total_shards=?, updated_at=? WHERE id=?")
        .bind(ids.length, shards.length, new Date().toISOString(), id).run();
      // sendBatch 单次最多 100 条消息
      for (let i = 0; i < shards.length; i += 100)
        await env.LINK_SCAN_QUEUE.sendBatch(
          shards.slice(i, i + 100).map((shardIds, k) => ({
            body: { jobId: id, shardIdx: i + k, ids: shardIds },
          })));
      await bumpUsage(env, { queueOps: shards.length * 3, workerRequests: shards.length });
    } catch (e) {
      await env.DB.prepare(
        "UPDATE link_scan_jobs SET status='stopped', finished_at=?, updated_at=? WHERE id=?")
        .bind(new Date().toISOString(), new Date().toISOString(), id).run();
      throw new Error("扫描任务入队失败：" + (e?.message || e));
    }
  }
  return { job: await getLinkScanJobById(env, id), alreadyRunning: false };
}

export async function stopLinkScan(env) {
  await ensureScanTables(env);
  const job = await getLinkScanJob(env);
  if (job.status !== "running") return { job, stopped: false };
  const now = new Date().toISOString();
  await env.DB.prepare(
    "UPDATE link_scan_jobs SET status='stopped', finished_at=?, updated_at=?, lock_until=0 WHERE id=? AND status='running'")
    .bind(now, now, job.id).run();
  return { job: await getLinkScanJobById(env, job.id), stopped: true };
}

// 队列消费者处理一片：任务已停止/不存在（旧轮次消息）直接跳过；
// 分片记账与计数原子提交，消息重试不会重复计数。抛错由调用方 retry。
export async function processLinkScanShard(env, body, opts = {}) {
  const job = await getLinkScanJobById(env, body?.jobId || "");
  if (!job.id || job.status !== "running") return { skipped: true };
  const ids = [...new Set((body.ids || []).map(Number).filter(Boolean))]
    .slice(0, LINK_SCAN_BATCH);
  let r = { checked: 0, ok: 0, dead: 0, unknown: 0, skippedDead: 0 };
  if (ids.length) {
    const { results: rows } = await env.DB.prepare(
      `SELECT id, name, downloadURL, isLanZouCloud, linkStatus, iconURL, iconStatus, iconError FROM apps
       WHERE id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all();
    r = await checkAppsLinks(env, rows, opts);
  }
  const now = new Date().toISOString();
  try {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO link_scan_shards (job_id, shard_idx) VALUES (?,?)")
        .bind(job.id, body.shardIdx),
      env.DB.prepare(
        `UPDATE link_scan_jobs SET checked=checked+?, ok=ok+?, dead=dead+?,
           unknown=unknown+?, done_shards=done_shards+1, updated_at=?,
           status=CASE WHEN status='running' AND done_shards+1>=total_shards
                       THEN 'done' ELSE status END,
           finished_at=CASE WHEN status='running' AND done_shards+1>=total_shards
                            THEN ? ELSE finished_at END
         WHERE id=?`)
        .bind(r.checked, r.ok, r.dead, r.unknown, now, now, job.id),
    ]);
  } catch (e) {
    if (/unique|constraint/i.test(e?.message || "")) return { skipped: true, duplicate: true };
    throw e;
  }
  return { ...r, job: await getLinkScanJobById(env, job.id) };
}

// cron 兜底推进（无队列绑定时）：每分钟一批 20 条，锁防重叠；
// 队列模式下 cron 不推进（消费者并行处理），直接跳过。
export async function advanceLinkScan(env, opts = {}) {
  try {
    await ensureScanTables(env);
    const job = await getLinkScanJob(env);
    if (job.status !== "running" || job.mode !== "cron") return { skipped: true, job };
    const nowMs = opts.nowMs ?? Date.now();
    if ((job.lockUntil || 0) > nowMs) return { skipped: true, locked: true, job };
    await env.DB.prepare(
      "UPDATE link_scan_jobs SET lock_until=?, updated_at=? WHERE id=?")
      .bind(nowMs + SCAN_LOCK_MS, new Date().toISOString(), job.id).run();
    const limit = opts.limit || LINK_SCAN_BATCH;
    const { results: rows } = await env.DB.prepare(
      `SELECT id, name, downloadURL, isLanZouCloud, linkStatus, iconURL, iconStatus, iconError FROM apps
       WHERE id > ? AND (linkStatus IS NULL OR linkStatus <> 'dead')
       ORDER BY id ASC LIMIT ?`).bind(job.afterId, limit).all();
    const r = rows.length ? await checkAppsLinks(env, rows, opts)
      : { checked: 0, ok: 0, dead: 0, unknown: 0, skippedDead: 0 };
    const now = new Date().toISOString();
    const done = rows.length < limit;
    await env.DB.prepare(
      `UPDATE link_scan_jobs SET checked=checked+?, ok=ok+?, dead=dead+?,
         unknown=unknown+?, after_id=?, lock_until=0, updated_at=?,
         total=MAX(total, checked+?),
         status=CASE WHEN status='running' AND ? THEN 'done' ELSE status END,
         finished_at=CASE WHEN status='running' AND ? THEN ? ELSE finished_at END
       WHERE id=?`)
      .bind(r.checked, r.ok, r.dead, r.unknown,
        rows.length ? rows.at(-1).id : job.afterId, now, r.checked,
        done ? 1 : 0, done ? 1 : 0, now, job.id).run();
    if (done) await env.DB.prepare(
      "UPDATE link_scan_jobs SET total=checked WHERE id=? AND status='done'")
      .bind(job.id).run();
    return { ...r, job: await getLinkScanJobById(env, job.id), done };
  } catch {
    return { error: true };
  }
}

// ---- 每日自动全量扫描（替代原每 10 分钟增量检测）----
// 默认开启、北京时间凌晨 3 点；cron 每分钟检查，到点后启动后台全量扫描
// （Queues 并行，跳过已知失效）。lastAutoScanDate 守卫保证同一天只自动跑一次；
// 手动扫描运行中撞上到点则跳过当天、顺延次日，不排队叠加。
export const AUTO_SCAN_DEFAULT_HOUR = 3;
export function resolveAutoScan(settings = {}) {
  const h = parseInt(settings.linkAutoScanHour, 10);
  return {
    enabled: settings.linkAutoScanEnabled !== "0",
    hour: Number.isInteger(h) && h >= 0 && h <= 23 ? h : AUTO_SCAN_DEFAULT_HOUR,
    lastDate: settings.lastAutoScanDate || "",
    lastAt: settings.lastAutoScanAt || "",
    lastJobId: settings.lastAutoScanJobId || "",
    lastNote: settings.lastAutoScanNote || "",
  };
}
export function validateAutoScanHour(v) {
  const h = Number(v);
  if (!Number.isInteger(h) || h < 0 || h > 23)
    throw new Error("自动扫描时间须为 0–23 的整点");
  return h;
}
// Asia/Shanghai 固定 UTC+8（无夏令时），直接偏移计算日期与小时
export function shanghaiParts(nowMs) {
  const d = new Date(nowMs + 8 * 3600e3);
  const pad = (n) => String(n).padStart(2, "0");
  return {
    date: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
    hour: d.getUTCHours(),
  };
}
export async function maybeAutoLinkScan(env, opts = {}) {
  try {
    const cfg = resolveAutoScan(await getSettings(env));
    if (!cfg.enabled) return { skipped: true, disabled: true };
    const nowMs = opts.nowMs ?? Date.now();
    const { date, hour } = shanghaiParts(nowMs);
    if (cfg.lastDate === date) return { skipped: true, alreadyToday: true };
    // 只在设定整点那一小时内启动：部署首日/改时间后不会立刻补跑一轮
    if (hour !== cfg.hour) return { skipped: true, beforeHour: hour < cfg.hour };
    const cur = await getLinkScanJob(env);
    // 先写守卫再启动：防同一分钟多 invocation 重复启动；手动运行中跳过当天顺延次日
    await setSetting(env, "lastAutoScanDate", date);
    await setSetting(env, "lastAutoScanAt", new Date(nowMs).toISOString());
    if (cur.status === "running") {
      await setSetting(env, "lastAutoScanNote", "手动扫描运行中，跳过当天");
      return { skipped: true, scanRunning: true, date };
    }
    const r = await startLinkScan(env);
    await setSetting(env, "lastAutoScanJobId", r.job.id || "");
    await setSetting(env, "lastAutoScanNote", "");
    return { started: true, date, job: r.job };
  } catch (e) {
    try { await setSetting(env, "lastAutoScanNote", "启动失败：" + (e?.message || e)); } catch {}
    return { error: true, message: e?.message || String(e) };
  }
}
