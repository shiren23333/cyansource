// 后台全量扫描：队列分片并行、原子计数、防重复启动/重复分片、停止与重启、
// cron 兜底推进、每日自动全量扫描、10 分钟任务守卫、未登录 401。
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  startLinkScan, stopLinkScan, getLinkScanJob, processLinkScanShard,
  advanceLinkScan, maybeAutoLinkScan, shanghaiParts, _resetScanTablesCache,
} from "../src/linkcheck.js";
import { shouldRunTenMinuteTasks } from "../src/index.js";
import { handleApi } from "../src/admin.js";

function mockEnv({ apps = [], queue = true, settings = {} } = {}) {
  _resetScanTablesCache();
  const state = {
    apps: apps.map((a, i) => ({ id: i + 1, name: "app" + (i + 1), downloadURL: "https://x/" + (i + 1),
      isLanZouCloud: 0, linkStatus: "", linkCheckedAt: "", linkError: "", ...a })),
    settings: new Map([["passwordHash", "x"], ...Object.entries(settings)]),
    jobs: [], shards: new Set(), sent: [],
  };
  const execRun = (sql, a) => {
    if (sql.startsWith("CREATE TABLE")) return { meta: {} };
    if (sql.startsWith("INSERT INTO settings")) { state.settings.set(a[0], a[1]); return { meta: {} }; }
    if (sql.startsWith("INSERT INTO link_scan_jobs")) {
      state.jobs.push({ id: a[0], status: a[1], mode: a[2], total: a[3], checked: 0, ok: 0,
        dead: 0, unknown: 0, skipped_dead: a[4], total_shards: 0, done_shards: 0,
        after_id: 0, lock_until: 0, started_at: a[5], updated_at: a[6], finished_at: "" });
      return { meta: {} };
    }
    if (sql.startsWith("INSERT INTO link_scan_shards")) {
      const k = a[0] + ":" + a[1];
      if (state.shards.has(k)) throw new Error("UNIQUE constraint failed");
      state.shards.add(k); return { meta: {} };
    }
    if (sql.startsWith("UPDATE apps SET linkStatus=?")) {
      const row = state.apps.find((x) => x.id === a[6] && x.downloadURL === a[7]
        && (x.iconURL || "") === a[8]);
      if (row) { row.linkStatus = a[0]; row.linkCheckedAt = a[1]; row.linkError = a[2];
        row.iconStatus = a[3]; row.iconCheckedAt = a[4]; row.iconError = a[5]; }
      return { meta: { changes: row ? 1 : 0 } };
    }
    if (sql.startsWith("UPDATE link_scan_jobs")) {
      const job = state.jobs.find((j) => j.id === a.at(-1));
      if (!job) return { meta: { changes: 0 } };
      if (sql.includes("total=?, total_shards=?")) {
        job.total = a[0]; job.total_shards = a[1]; job.updated_at = a[2];
      } else if (sql.includes("done_shards=done_shards+1")) {
        job.checked += a[0]; job.ok += a[1]; job.dead += a[2]; job.unknown += a[3];
        job.done_shards += 1; job.updated_at = a[4];
        if (job.status === "running" && job.done_shards >= job.total_shards) {
          job.status = "done"; job.finished_at = a[5];
        }
      } else if (sql.includes("after_id=?")) {
        job.checked += a[0]; job.ok += a[1]; job.dead += a[2]; job.unknown += a[3];
        job.after_id = a[4]; job.lock_until = 0; job.updated_at = a[5];
        job.total = Math.max(job.total, job.checked);
        if (job.status === "running" && a[7]) { job.status = "done"; job.finished_at = a[9]; }
      } else if (sql.includes("total=checked")) {
        if (job.status === "done") job.total = job.checked;
      } else if (sql.includes("lock_until=?")) {
        job.lock_until = a[0]; job.updated_at = a[1];
      } else if (sql.includes("status='stopped'")) {
        if (job.status === "running") { job.status = "stopped"; job.finished_at = a[0]; }
        job.updated_at = a[1];
      } else if (sql.includes("finished_at=?")) {
        job.finished_at = a[0];
      }
      return { meta: { changes: 1 } };
    }
    return { meta: {} };
  };
  const env = { DB: {
    prepare(sql) {
      const stmt = { args: [],
        bind(...a) { stmt.args = a; return stmt; },
        async all() {
          if (sql.includes("FROM settings"))
            return { results: [...state.settings].map(([key, value]) => ({ key, value })) };
          if (sql.includes("SELECT id FROM apps"))
            return { results: state.apps.filter((x) => x.linkStatus !== "dead")
              .map((x) => ({ id: x.id })) };
          if (sql.includes("WHERE id IN"))
            return { results: state.apps.filter((x) => stmt.args.includes(x.id)) };
          if (sql.includes("WHERE id > ?"))
            return { results: state.apps
              .filter((x) => x.id > stmt.args[0] && x.linkStatus !== "dead")
              .slice(0, stmt.args[1]) };
          if (sql.includes("ORDER BY linkCheckedAt"))
            return { results: state.apps.filter((x) => x.linkStatus !== "dead")
              .slice(0, stmt.args[0]) };
          return { results: [] };
        },
        async first() {
          if (sql.includes("FROM sessions")) return null;
          if (sql.includes("SUM(CASE WHEN linkStatus")) {
            const c = (f) => state.apps.filter(f).length;
            return { total: state.apps.length, dead: c((x) => x.linkStatus === "dead"),
              ok: c((x) => x.linkStatus === "ok"), unknown: c((x) => x.linkStatus === "unknown"),
              unchecked: c((x) => !x.linkStatus) };
          }
          if (sql.includes("FROM link_scan_jobs WHERE id=?"))
            return state.jobs.find((j) => j.id === stmt.args[0]) || null;
          if (sql.includes("FROM link_scan_jobs"))
            return state.jobs.at(-1) || null;
          return null;
        },
        async run() { return execRun(sql, stmt.args); },
      };
      stmt._sql = sql;
      return stmt;
    },
    async batch(stmts) {
      // 模拟 D1 batch 原子性：分片重复插入时整批回滚（计数不增）
      const shardStmt = stmts.find((s) => s._sql.startsWith("INSERT INTO link_scan_shards"));
      if (shardStmt && state.shards.has(shardStmt.args[0] + ":" + shardStmt.args[1]))
        throw new Error("UNIQUE constraint failed");
      const out = [];
      for (const s of stmts) out.push(execRun(s._sql, s.args));
      return out;
    },
  } };
  if (queue) env.LINK_SCAN_QUEUE = {
    async sendBatch(msgs) { state.sent.push(...msgs.map((m) => m.body)); },
  };
  env._state = state;
  return env;
}

const okFetch = async () => ({ status: 200, body: { cancel: async () => {} } });
const mixedFetch = async (url) => ({
  status: url.endsWith("/2") ? 404 : url.endsWith("/3") ? 403 : 200,
  body: { cancel: async () => {} },
});

beforeEach(() => _resetScanTablesCache());

test("队列启动分片入队、跳过已知失效、防重复启动", async () => {
  const apps = Array.from({ length: 85 }, (_, i) =>
    i === 0 ? { linkStatus: "dead" } : {});
  const env = mockEnv({ apps });
  const r = await startLinkScan(env);
  assert.equal(r.alreadyRunning, false);
  assert.equal(r.job.mode, "queue");
  assert.equal(r.job.total, 84);
  assert.equal(r.job.skippedDead, 1);
  assert.equal(r.job.totalShards, 5); // 20*4+4（直链+图标双检分片）
  assert.equal(env._state.sent.length, 5);
  assert.ok(env._state.sent.every((m) => m.ids.length <= 20 && m.jobId === r.job.id));
  const again = await startLinkScan(env);
  assert.equal(again.alreadyRunning, true);
  assert.equal(again.job.id, r.job.id);
  assert.equal(env._state.sent.length, 5); // 不重复入队
});

test("分片并行处理原子计数、完成、重复分片不重复计数", async () => {
  const env = mockEnv({ apps: [{}, {}, {}, { linkStatus: "dead" }] });
  const { job } = await startLinkScan(env);
  assert.equal(job.total, 3);
  const msg = env._state.sent[0];
  const r = await processLinkScanShard(env, msg, { fetchImpl: mixedFetch });
  assert.equal(r.checked, 3);
  assert.equal(r.job.status, "done");
  assert.equal(r.job.checked, 3);
  assert.equal(r.job.ok, 1); assert.equal(r.job.dead, 1); assert.equal(r.job.unknown, 1);
  assert.ok(r.job.finishedAt);
  // 任务已完成，重复投递直接跳过
  const dup = await processLinkScanShard(env, msg, { fetchImpl: okFetch });
  assert.equal(dup.skipped, true);
  assert.equal((await getLinkScanJob(env)).checked, 3);
});

test("停止后分片跳过、重启新轮次旧消息失效", async () => {
  const env = mockEnv({ apps: Array.from({ length: 50 }, () => ({})) });
  const { job } = await startLinkScan(env);
  const oldMsgs = [...env._state.sent];
  const stopped = await stopLinkScan(env);
  assert.equal(stopped.job.status, "stopped");
  const r = await processLinkScanShard(env, oldMsgs[0], { fetchImpl: okFetch });
  assert.equal(r.skipped, true);
  assert.equal((await getLinkScanJob(env)).checked, 0);
  const again = await startLinkScan(env);
  assert.notEqual(again.job.id, job.id);
  assert.equal(again.job.status, "running");
  // 旧轮次消息不影响新任务
  await processLinkScanShard(env, oldMsgs[1], { fetchImpl: okFetch });
  assert.equal((await getLinkScanJob(env)).checked, 0);
});

test("无队列时 cron 游标推进、锁防重叠、完成", async () => {
  const env = mockEnv({ apps: [{}, {}, { linkStatus: "dead" }], queue: false });
  const { job } = await startLinkScan(env);
  assert.equal(job.mode, "cron");
  const r1 = await advanceLinkScan(env, { fetchImpl: okFetch, limit: 1, nowMs: 1000 });
  assert.equal(r1.checked, 1);
  assert.equal(r1.job.status, "running");
  const r2 = await advanceLinkScan(env, { fetchImpl: okFetch, limit: 1, nowMs: 2000 });
  assert.equal(r2.checked, 1);
  assert.equal(r2.job.checked, 2);
  const r3 = await advanceLinkScan(env, { fetchImpl: okFetch, limit: 1, nowMs: 3000 });
  assert.equal(r3.job.status, "done");
  assert.equal(r3.job.total, 2);
});

test("每日自动扫描：到点触发、同一天不重复、时区边界", async () => {
  const env = mockEnv({ apps: [{}, { linkStatus: "dead" }] });
  // 北京时间 2026-12-25 02:59（UTC 12-24 18:59）未到 3 点不跑
  let r = await maybeAutoLinkScan(env, { nowMs: Date.UTC(2026, 11, 24, 18, 59) });
  assert.equal(r.beforeHour, true);
  assert.equal(env._state.sent.length, 0);
  // 北京时间 03:00 到点启动，跳过已知失效只入队 1 条
  r = await maybeAutoLinkScan(env, { nowMs: Date.UTC(2026, 11, 24, 19, 0) });
  assert.equal(r.started, true);
  assert.equal(r.date, "2026-12-25");
  assert.deepEqual(env._state.sent.map((m) => m.ids), [[1]]);
  assert.equal(env._state.settings.get("lastAutoScanDate"), "2026-12-25");
  // 同一天再触发不重复
  await stopLinkScan(env);
  r = await maybeAutoLinkScan(env, { nowMs: Date.UTC(2026, 11, 25, 10, 0) });
  assert.equal(r.alreadyToday, true);
  assert.equal(env._state.sent.length, 1);
  // 次日到点再跑
  r = await maybeAutoLinkScan(env, { nowMs: Date.UTC(2026, 11, 25, 19, 0) });
  assert.equal(r.started, true);
  assert.equal(r.date, "2026-12-26");
  // 时区边界：UTC 16:00 = 北京时间次日 00:00
  assert.deepEqual(shanghaiParts(Date.UTC(2026, 11, 24, 16, 0)),
    { date: "2026-12-25", hour: 0 });
});

test("每日自动扫描：开关关不跑、自定义整点、手动运行中跳过当天", async () => {
  const off = mockEnv({ apps: [{}], settings: { linkAutoScanEnabled: "0" } });
  let r = await maybeAutoLinkScan(off, { nowMs: Date.UTC(2026, 11, 24, 19, 0) });
  assert.equal(r.disabled, true);
  assert.equal(off._state.sent.length, 0);
  // 自定义 23 点：北京时间 22 点不跑、23 点跑
  const late = mockEnv({ apps: [{}], settings: { linkAutoScanHour: "23" } });
  r = await maybeAutoLinkScan(late, { nowMs: Date.UTC(2026, 11, 24, 14, 0) }); // 北京 22:00
  assert.equal(r.beforeHour, true);
  r = await maybeAutoLinkScan(late, { nowMs: Date.UTC(2026, 11, 24, 15, 0) }); // 北京 23:00
  assert.equal(r.started, true);
  // 手动扫描运行中撞到点：跳过当天顺延次日，不叠加启动
  const env = mockEnv({ apps: [{}] });
  await startLinkScan(env);
  const sentBefore = env._state.sent.length;
  r = await maybeAutoLinkScan(env, { nowMs: Date.UTC(2026, 11, 24, 19, 0) });
  assert.equal(r.scanRunning, true);
  assert.equal(env._state.sent.length, sentBefore);
  await stopLinkScan(env);
  r = await maybeAutoLinkScan(env, { nowMs: Date.UTC(2026, 11, 24, 20, 0) });
  assert.equal(r.alreadyToday, true); // 当天不再补跑
  r = await maybeAutoLinkScan(env, { nowMs: Date.UTC(2026, 11, 25, 19, 0) });
  assert.equal(r.started, true); // 次日正常跑
});

test("10 分钟任务守卫不重复跑", async () => {
  const env = mockEnv({});
  assert.equal(await shouldRunTenMinuteTasks(env, 1_000_000), true);
  assert.equal(await shouldRunTenMinuteTasks(env, 1_060_000), false); // 1 分钟后
  assert.equal(await shouldRunTenMinuteTasks(env, 1_000_000 + 9 * 60 * 1000), false);
  assert.equal(await shouldRunTenMinuteTasks(env, 1_000_000 + 10 * 60 * 1000), true);
});

test("未登录启动/停止扫描接口 401", async () => {
  const env = mockEnv({ apps: [{}] });
  for (const path of ["/api/link-check/scan/start", "/api/link-check/scan/stop"]) {
    const res = await handleApi(new Request("https://x" + path, { method: "POST" }), env);
    assert.equal(res.status, 401, path);
  }
});
