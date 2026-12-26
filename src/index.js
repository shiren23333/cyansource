// 路由 + scheduled + queue 消费者
import { handleApi } from "./admin.js";
import { handleSource, handleAltStore, handleSourceIcon, isQuotaError, QUOTA_ERROR_MSG } from "./source.js";
import { setSetting, getSettings, nowSec } from "./_utils.js";
import { maybeAutoSync } from "./sync.js";
import { maybeAutoLinkScan, advanceLinkScan, processLinkScanShard } from "./linkcheck.js";
import { maybeAutoBackup } from "./backup.js";
import { cleanupOpLogs } from "./ops.js";
import { handleChunkedDownload } from "./chunked.js";

// 原 10 分钟任务（公告刷新/清理/自动同步推进）的节奏守卫：
// cron 改每分钟触发后，用时间戳保证这组任务仍约每 10 分钟跑一次不重复。
export async function shouldRunTenMinuteTasks(env, nowMs = Date.now()) {
  const s = await getSettings(env).catch(() => ({}));
  const last = parseInt(s.cron10LastAt || "0", 10) || 0;
  if (nowMs - last < 10 * 60 * 1000 - 30 * 1000) return false;
  await setSetting(env, "cron10LastAt", String(nowMs)).catch(() => {});
  return true;
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/")) {
      try { return await handleApi(req, env); }
      catch (e) {
        const quota = isQuotaError(e);
        return new Response(JSON.stringify({ error: quota ? QUOTA_ERROR_MSG
          : "服务器内部错误：" + (e?.message || "未知") }),
          { status: quota ? 503 : 500, headers: { "content-type": "application/json" } });
      }
    }
    // 分片大文件下载：/files/<id>/<文件名> 按序拼接（支持 Range）；非分片地址回退 R2
    if (url.pathname.startsWith("/files/")) {
      const chunked = await handleChunkedDownload(req, env).catch(() => null);
      if (chunked) return chunked;
    }
    // R2 文件下载：key 为不可猜测随机串，未绑定 R2 时 404
    if (url.pathname.startsWith("/files/")) {
      if (!env.FILES) return new Response("文件存储（R2）未开通", { status: 404 });
      const key = decodeURIComponent(url.pathname.slice("/files/".length));
      const obj = key ? await env.FILES.get(key) : null;
      if (!obj) return new Response("文件不存在", { status: 404 });
      const headers = new Headers();
      obj.writeHttpMetadata(headers);
      headers.set("etag", obj.httpEtag);
      headers.set("content-disposition", `attachment; filename="${key.split("-").slice(1).join("-") || "file.ipa"}"`);
      return new Response(obj.body, { headers });
    }
    if (url.pathname === "/source-icon.jpg") return handleSourceIcon(req, env);
    if (url.pathname === "/source.json") return handleSource(req, env, { ctx });
    if (url.pathname === "/altstore.json") return handleAltStore(req, env, { ctx });
    if (url.pathname === "/" || url.pathname === "/admin") {
      // 后台页面禁止缓存，避免部署后内嵌 iframe 还拿旧版页面
      const res = await env.ASSETS.fetch(new Request(new URL("/index.html", url), req));
      const headers = new Headers(res.headers);
      headers.set("cache-control", "no-store");
      return new Response(res.body, { status: res.status, headers });
    }
    if (url.pathname === "/manifest.webmanifest") {
      // PWA manifest：固定 content-type，避免静态资源猜错类型导致浏览器忽略
      const res = await env.ASSETS.fetch(req);
      const headers = new Headers(res.headers);
      headers.set("content-type", "application/manifest+json");
      return new Response(res.body, { status: res.status, headers });
    }
    return env.ASSETS.fetch(req); // /sourceicon.jpg、/favicon.ico 等静态资源
  },
  // 直链全量扫描队列消费者：每条消息一片 20 条（直链+图标双检），多 invocation 并行；
  // 失败 retry（分片记账防重复计数），任务停止/旧轮次消息直接 ack 跳过。
  async queue(batch, env) {
    for (const msg of batch.messages) {
      try {
        await processLinkScanShard(env, msg.body);
        msg.ack();
      } catch {
        msg.retry({ delaySeconds: 30 });
      }
    }
  },
  async scheduled(event, env) {
    // 每分钟触发：先推进后台全量扫描兜底批次（队列模式下自动跳过），
    // 再检查每日自动全量扫描是否到点（北京时间，默认凌晨 3 点，同一天只跑一次）
    await advanceLinkScan(env).catch(() => {});
    await maybeAutoLinkScan(env, { nowMs: event?.scheduledTime || Date.now() }).catch(() => {});
    await maybeAutoBackup(env, { nowMs: event?.scheduledTime || Date.now() }).catch(() => {});
    if (!(await shouldRunTenMinuteTasks(env, event?.scheduledTime || Date.now()))) return;
    // 以下为原每 10 分钟任务，节奏不变：公告 {refresh} 最多每小时写一次；
    // 无过期行不执行 DELETE（省写入计数）
    const s = await getSettings(env).catch(() => ({}));
    if (!s.refreshTime || Date.now() - Date.parse(s.refreshTime) >= 3600e3)
      await setSetting(env, "refreshTime", new Date().toISOString());
    const cutoff = nowSec() - 30 * 86400;
    if (await env.DB.prepare("SELECT 1 x FROM access_log WHERE ts < ? LIMIT 1").bind(cutoff).first())
      await env.DB.prepare("DELETE FROM access_log WHERE ts < ?").bind(cutoff).run();
    if (await env.DB.prepare("SELECT 1 x FROM sessions WHERE expires < ? LIMIT 1").bind(Date.now()).first())
      await env.DB.prepare("DELETE FROM sessions WHERE expires < ?").bind(Date.now()).run();
    await cleanupOpLogs(env).catch(() => {}); // 操作日志保留 90 天/最近 5000 条
    await maybeAutoSync(env); // 自动同步开启且距上次超过所选频率（默认 24 小时）才拉一次
  },
};
