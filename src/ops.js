// 运维三件套：登录防爆破、操作日志、额度用量估算计数。
// 全部 try/catch 兜底：旧库未迁移/表不存在时不阻断主流程。
// 日志与计数绝不记录密码、Token、源密钥等敏感值（调用方只传摘要）。

export const LOGIN_MAX_FAILS = 5;
export const LOGIN_LOCK_MS = 15 * 60 * 1000;
export const OP_LOG_KEEP_DAYS = 90;
export const OP_LOG_KEEP_MAX = 5000;

export function clientIp(req) {
  const cf = req?.headers?.get?.("cf-connecting-ip");
  if (cf) return cf.trim();
  const xff = req?.headers?.get?.("x-forwarded-for");
  if (xff) return xff.split(",")[0].trim();
  return "127.0.0.1";
}

// Asia/Shanghai 固定 UTC+8：用量按北京时间自然日统计
export function shanghaiDate(nowMs = Date.now()) {
  const d = new Date(nowMs + 8 * 3600e3);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}
export function shanghaiHour(nowMs = Date.now()) {
  return new Date(nowMs + 8 * 3600e3).getUTCHours();
}

// ---- 登录防爆破：同 IP 连续失败 5 次锁定 15 分钟，成功清零 ----
export async function checkLoginLock(env, ip, nowMs = Date.now()) {
  try {
    const row = await env.DB.prepare(
      "SELECT fails, locked_until FROM login_attempts WHERE ip=?").bind(ip).first();
    if (row && Number(row.locked_until) > nowMs)
      return { locked: true, retryAfterMs: Number(row.locked_until) - nowMs, fails: row.fails || 0 };
    return { locked: false, fails: row?.fails || 0 };
  } catch { return { locked: false, fails: 0 }; }
}

export async function recordLoginFailure(env, ip, nowMs = Date.now()) {
  try {
    const row = await env.DB.prepare(
      "SELECT fails, locked_until FROM login_attempts WHERE ip=?").bind(ip).first();
    // 锁定已过期则重新计数，避免解锁后一次失败立刻再锁满格（仍给 5 次机会）
    const expired = row && Number(row.locked_until) > 0 && Number(row.locked_until) <= nowMs;
    const fails = (expired ? 0 : (row?.fails || 0)) + 1;
    const lockedUntil = fails >= LOGIN_MAX_FAILS ? nowMs + LOGIN_LOCK_MS : 0;
    await env.DB.prepare(
      `INSERT INTO login_attempts(ip, fails, locked_until, updated_at) VALUES(?,?,?,?)
       ON CONFLICT(ip) DO UPDATE SET fails=excluded.fails,
         locked_until=excluded.locked_until, updated_at=excluded.updated_at`
    ).bind(ip, fails, lockedUntil, new Date(nowMs).toISOString()).run();
    return { fails, locked: lockedUntil > nowMs, retryAfterMs: lockedUntil ? lockedUntil - nowMs : 0 };
  } catch { return { fails: 0, locked: false, retryAfterMs: 0 }; }
}

export async function clearLoginFailures(env, ip) {
  try {
    await env.DB.prepare("DELETE FROM login_attempts WHERE ip=?").bind(ip).run();
  } catch { /* 表不存在静默 */ }
}

// ---- 操作日志 ----
export async function logOp(env, ip, action, detail = "") {
  try {
    await env.DB.prepare(
      "INSERT INTO op_logs(ts, ip, action, detail) VALUES(?,?,?,?)"
    ).bind(Date.now(), String(ip || ""), String(action || ""),
      String(detail || "").slice(0, 500)).run();
  } catch { /* 日志失败不影响主流程 */ }
}

export async function listOpLogs(env, { page = 1, pageSize = 20 } = {}) {
  const p = Math.max(1, parseInt(page, 10) || 1);
  const ps = Math.min(100, Math.max(1, parseInt(pageSize, 10) || 20));
  try {
    const total = (await env.DB.prepare("SELECT COUNT(*) c FROM op_logs").first()).c;
    const { results } = await env.DB.prepare(
      "SELECT id, ts, ip, action, detail FROM op_logs ORDER BY id DESC LIMIT ? OFFSET ?"
    ).bind(ps, (p - 1) * ps).all();
    return { total, page: p, pageSize: ps,
      items: results.map((r) => ({ ...r, at: new Date(r.ts).toISOString() })) };
  } catch { return { total: 0, page: p, pageSize: ps, items: [] }; }
}

// 日志清理：保留 90 天且最多最近 5000 条（cron 调用，无超限行不写）
export async function cleanupOpLogs(env, nowMs = Date.now()) {
  try {
    const cutoff = nowMs - OP_LOG_KEEP_DAYS * 86400e3;
    if (await env.DB.prepare("SELECT 1 x FROM op_logs WHERE ts < ? LIMIT 1").bind(cutoff).first())
      await env.DB.prepare("DELETE FROM op_logs WHERE ts < ?").bind(cutoff).run();
    const total = (await env.DB.prepare("SELECT COUNT(*) c FROM op_logs").first()).c;
    if (total > OP_LOG_KEEP_MAX)
      await env.DB.prepare(
        `DELETE FROM op_logs WHERE id NOT IN
         (SELECT id FROM op_logs ORDER BY id DESC LIMIT ?)`
      ).bind(OP_LOG_KEEP_MAX).run();
  } catch { /* 静默 */ }
}

// ---- 额度用量估算 ----
// 每日计数器 usage_daily 一行一天；主要写入路径聚合后一次 upsert，
// 计数本身只多 1 行写/次聚合。高频拉源走内存缓冲攒批刷写，避免每拉一次写一行。
export const USAGE_LIMITS = {
  d1Writes: 100000, d1Reads: 5000000, workerRequests: 100000, queueOps: 10000,
};

export async function bumpUsage(env, delta = {}, nowMs = Date.now()) {
  const d = {
    d1Writes: Math.max(0, Math.round(delta.d1Writes || 0)),
    d1Reads: Math.max(0, Math.round(delta.d1Reads || 0)),
    workerRequests: Math.max(0, Math.round(delta.workerRequests || 0)),
    queueOps: Math.max(0, Math.round(delta.queueOps || 0)),
    sourcePulls: Math.max(0, Math.round(delta.sourcePulls || 0)),
  };
  if (!Object.values(d).some(Boolean)) return;
  try {
    await env.DB.prepare(
      `INSERT INTO usage_daily(date, d1_writes, d1_reads, worker_requests, queue_ops, source_pulls, updated_at)
       VALUES(?,?,?,?,?,?,?)
       ON CONFLICT(date) DO UPDATE SET
         d1_writes=d1_writes+excluded.d1_writes,
         d1_reads=d1_reads+excluded.d1_reads,
         worker_requests=worker_requests+excluded.worker_requests,
         queue_ops=queue_ops+excluded.queue_ops,
         source_pulls=source_pulls+excluded.source_pulls,
         updated_at=excluded.updated_at`
    ).bind(shanghaiDate(nowMs), d.d1Writes, d.d1Reads, d.workerRequests,
      d.queueOps, d.sourcePulls, new Date(nowMs).toISOString()).run();
  } catch { /* 计数失败不影响主流程 */ }
}

// 拉源缓冲：同 isolate 内攒满 50 次或超过 60 秒才刷一次（估算值，允许少量丢失）
let pullBuffer = { count: 0, reads: 0, since: 0 };
export async function bumpSourcePull(env, { reads = 0, nowMs = Date.now(), force = false } = {}) {
  pullBuffer.count += 1;
  pullBuffer.reads += Math.max(0, reads || 0);
  if (!pullBuffer.since) pullBuffer.since = nowMs;
  if (!force && pullBuffer.count < 50 && nowMs - pullBuffer.since < 60000) return;
  const { count, reads: r } = pullBuffer;
  pullBuffer = { count: 0, reads: 0, since: 0 };
  await bumpUsage(env, {
    workerRequests: count, sourcePulls: count, d1Reads: r, d1Writes: 1,
  }, nowMs);
}
export function _resetPullBuffer() { pullBuffer = { count: 0, reads: 0, since: 0 }; }

export async function todayUsage(env, nowMs = Date.now()) {
  const date = shanghaiDate(nowMs);
  let row = null;
  try {
    row = await env.DB.prepare("SELECT * FROM usage_daily WHERE date=?").bind(date).first();
  } catch { /* 表不存在按 0 */ }
  const usage = {
    date,
    d1Writes: row?.d1_writes || 0,
    d1Reads: row?.d1_reads || 0,
    workerRequests: row?.worker_requests || 0,
    queueOps: row?.queue_ops || 0,
    sourcePulls: row?.source_pulls || 0,
  };
  const percent = {};
  for (const [k, limit] of Object.entries(USAGE_LIMITS))
    percent[k] = Math.round((usage[k] / limit) * 1000) / 10;
  return { ...usage, limits: USAGE_LIMITS, percent, estimated: true };
}
