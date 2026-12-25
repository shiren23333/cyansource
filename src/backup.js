// 自动备份：每天把备份 JSON（与手动导出同内容，不含密码/密钥/Token）
// 存到 GitHub 私有仓库。需要用户另建私有备份仓库 + 专用 Token（Contents 读写、
// 只限该仓库）并在后台配置；未配置时不运行，绝不借用上传/抓取 Token。
import { getSettings, setSetting } from "./_utils.js";
import { APP_FIELDS, resolveSyncUrls } from "./sync.js";
import { resolveSyncIntervalHours } from "./normalize.js";
import { DEFAULT_GITHUB_REPO, parseRepoSetting, githubErrorMessage } from "./github.js";
import { resolveAutoScan } from "./linkcheck.js";
import { resolveStaleHide } from "./source.js";
import { shanghaiDate, shanghaiHour, bumpUsage, logOp } from "./ops.js";

export const BACKUP_DEFAULT_KEEP = 7;
export const BACKUP_DEFAULT_HOUR = 4;

export function validateBackupKeep(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 30)
    throw new Error("备份保留份数须为 1～30 之间的整数");
  return n;
}
export function validateBackupHour(v) {
  const h = Number(v);
  if (!Number.isInteger(h) || h < 0 || h > 23)
    throw new Error("自动备份时间须为 0–23 的整点");
  return h;
}
export function resolveBackupConfig(settings = {}) {
  let keep = BACKUP_DEFAULT_KEEP, hour = BACKUP_DEFAULT_HOUR;
  try { keep = validateBackupKeep(settings.backupKeep ?? BACKUP_DEFAULT_KEEP); } catch {}
  try { hour = validateBackupHour(settings.backupHour ?? BACKUP_DEFAULT_HOUR); } catch {}
  const repo = String(settings.backupRepo || "").trim();
  return {
    enabled: settings.backupEnabled === "1",
    repo,
    configured: !!(repo && parseRepoSetting(repo) && settings.backupToken),
    tokenConfigured: !!settings.backupToken,
    keep, hour,
    lastDate: settings.lastBackupDate || "",
    lastAt: settings.lastBackupAt || "",
    lastResult: settings.lastBackupResult || "",
  };
}

// 备份内容构建（手动导出与自动备份共用）：全部应用 + 非敏感设置 + 黑名单。
// 绝不含 passwordHash、sourceKey、githubToken、githubFetchToken、backupToken。
const EXPORT_SETTING_KEYS = ["name","message","identifier","payURL","unlockURL",
  "subtitle","description","website","sourceIcon","sourceIconData","sourceIconUpdatedAt","tintColor","maxIpsPerUdid","maxUdidsPerIp"];
export async function buildBackup(env, settings) {
  const s = settings || await getSettings(env);
  const { results } = await env.DB.prepare("SELECT * FROM apps ORDER BY id").all();
  const outSettings = {};
  for (const k of EXPORT_SETTING_KEYS) outSettings[k] = s[k] || "";
  outSettings.syncUrls = resolveSyncUrls(s).join("\n");
  outSettings.syncEnabled = s.syncEnabled || "0";
  outSettings.syncIntervalHours = String(resolveSyncIntervalHours(s));
  outSettings.githubRepo = s.githubRepo || DEFAULT_GITHUB_REPO;
  outSettings.categoryRules = s.categoryRules || "";
  const autoScanCfg = resolveAutoScan(s);
  outSettings.linkAutoScanEnabled = autoScanCfg.enabled ? "1" : "0";
  outSettings.linkAutoScanHour = String(autoScanCfg.hour);
  const staleCfg = resolveStaleHide(s);
  outSettings.hideStaleEnabled = staleCfg.enabled ? "1" : "0";
  outSettings.hideStaleMonths = String(staleCfg.months);
  const backupCfg = resolveBackupConfig(s);
  outSettings.backupRepo = backupCfg.repo; // 仓库名非敏感，Token 绝不导出
  outSettings.backupEnabled = backupCfg.enabled ? "1" : "0";
  outSettings.backupKeep = String(backupCfg.keep);
  outSettings.backupHour = String(backupCfg.hour);
  let deadLinks = [];
  try {
    const { results: dl } = await env.DB.prepare(
      "SELECT name, downloadURL, version, deletedAt FROM dead_links ORDER BY id").all();
    deadLinks = dl;
  } catch { /* 旧库无黑名单表时导出空数组 */ }
  const appFields = [...APP_FIELDS,
    "linkStatus", "linkCheckedAt", "linkError",
    "iconStatus", "iconCheckedAt", "iconError"];
  return {
    app: "资源分发管理系统",
    exportedAt: new Date().toISOString(),
    settings: outSettings,
    deadLinks,
    apps: results.map((a) => Object.fromEntries(
      appFields.map((f) => [f, a[f] ?? (f === "pinned" ? 0 : "")]))),
  };
}

// UTF-8 -> base64（分块，避免大字符串展开爆栈；备份可达数 MB）
export function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

const API = "https://api.github.com";
function ghHeaders(token) {
  return {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "resource-distribution-manager/backup",
  };
}
async function gh(fetchImpl, token, url, opts = {}) {
  let r;
  try {
    r = await fetchImpl(url, { ...opts, headers: { ...ghHeaders(token), ...(opts.headers || {}) } });
  } catch (e) {
    throw new Error("连接 GitHub 失败：" + (e?.message || "网络错误"));
  }
  const data = await r.json().catch(() => ({}));
  return { r, data };
}

// 测试备份仓库连接：存在、有写权限；公开仓库给出警告（备份含全部应用数据）
export async function testBackupConnection({ repo, token }, fetchImpl = fetch) {
  if (!String(repo || "").trim()) throw new Error("还没有填写备份仓库，请在仓库框里填 owner/repo（框里的灰色文字只是示例）");
  const parsed = parseRepoSetting(repo);
  if (!parsed) throw new Error("备份仓库格式不对，应为 owner/repo");
  if (!token) throw new Error("还没有填写备份 Token");
  const { r, data } = await gh(fetchImpl, token, `${API}/repos/${parsed.owner}/${parsed.repo}`);
  if (!r.ok) throw new Error(githubErrorMessage(r.status, r.headers));
  if (!(data.permissions && data.permissions.push))
    throw new Error("备份 Token 没有该仓库的写入权限，请把该仓库的 Contents 权限设为读写");
  return {
    ok: true, repo: `${parsed.owner}/${parsed.repo}`, private: !!data.private,
    message: data.private
      ? `连接正常：私有备份仓库 ${parsed.owner}/${parsed.repo}，Token 有写入权限`
      : `警告：${parsed.owner}/${parsed.repo} 是公开仓库，备份含全部应用数据，强烈建议改用私有仓库`,
  };
}

export const backupFileName = (date) => `backups/backup-${date}.json`;

// 执行一次备份：写 backups/backup-YYYY-MM-DD.json（同日覆盖），
// 再列目录删掉超出保留份数的旧备份（删旧失败只记 note，不阻断）。
export async function runBackup(env, { fetchImpl = fetch, nowMs = Date.now(), ip = "" } = {}) {
  const settings = await getSettings(env);
  const cfg = resolveBackupConfig(settings);
  if (!cfg.configured)
    throw new Error("自动备份未配置：请先建 GitHub 私有备份仓库，并在「源设置 → 自动备份」填写仓库与专用 Token");
  const parsed = parseRepoSetting(cfg.repo);
  const token = settings.backupToken;
  const date = shanghaiDate(nowMs);
  const path = backupFileName(date);
  const backup = await buildBackup(env, settings);
  const content = utf8ToBase64(JSON.stringify(backup, null, 2));
  const base = `${API}/repos/${parsed.owner}/${parsed.repo}/contents`;
  // 同日已有备份则带 sha 覆盖
  let sha = "";
  const existing = await gh(fetchImpl, token, `${base}/${path}`);
  if (existing.r.ok) sha = existing.data.sha || "";
  else if (existing.r.status !== 404)
    throw new Error(githubErrorMessage(existing.r.status, existing.r.headers));
  const put = await gh(fetchImpl, token, `${base}/${path}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      message: `自动备份 ${date}（${backup.apps.length} 个应用）`,
      content, ...(sha ? { sha } : {}),
    }),
  });
  if (!put.r.ok) throw new Error("备份写入失败：" + githubErrorMessage(put.r.status, put.r.headers));
  // 保留最近 N 份：列 backups 目录，按文件名日期倒序删多余
  let pruned = 0, pruneNote = "";
  try {
    const list = await gh(fetchImpl, token, `${base}/backups`);
    if (list.r.ok && Array.isArray(list.data)) {
      const files = list.data
        .filter((f) => f.type === "file" && /^backup-\d{4}-\d{2}-\d{2}\.json$/.test(f.name))
        .sort((a, b) => b.name.localeCompare(a.name));
      for (const f of files.slice(cfg.keep)) {
        const del = await gh(fetchImpl, token, `${base}/${f.path}`, {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ message: `清理旧备份 ${f.name}`, sha: f.sha }),
        });
        if (del.r.ok) pruned++;
        else pruneNote = `旧备份清理失败（${f.name}）：${githubErrorMessage(del.r.status, del.r.headers)}`;
      }
    }
  } catch (e) { pruneNote = "旧备份清理失败：" + (e?.message || e); }
  const at = new Date(nowMs).toISOString();
  const result = { ok: true, date, path, apps: backup.apps.length, pruned,
    ...(pruneNote ? { pruneNote } : {}) };
  await setSetting(env, "lastBackupDate", date).catch(() => {});
  await setSetting(env, "lastBackupAt", at).catch(() => {});
  await setSetting(env, "lastBackupResult", JSON.stringify(result)).catch(() => {});
  await bumpUsage(env, { workerRequests: 1, d1Reads: backup.apps.length, d1Writes: 3 }, nowMs);
  await logOp(env, ip, "自动备份", `${path}，${backup.apps.length} 个应用，清理旧备份 ${pruned} 份`);
  return result;
}

// cron 每分钟检查：开启+已配置+到整点+今天没跑过才备份（守卫先写防重复）
export async function maybeAutoBackup(env, { nowMs = Date.now(), fetchImpl = fetch } = {}) {
  try {
    const cfg = resolveBackupConfig(await getSettings(env));
    if (!cfg.enabled || !cfg.configured) return { skipped: true };
    const date = shanghaiDate(nowMs);
    if (cfg.lastDate === date) return { skipped: true, alreadyToday: true };
    if (shanghaiHour(nowMs) !== cfg.hour) return { skipped: true };
    await setSetting(env, "lastBackupDate", date); // 先写守卫，失败也不当天重试刷屏
    const r = await runBackup(env, { fetchImpl, nowMs });
    return { started: true, ...r };
  } catch (e) {
    try {
      await setSetting(env, "lastBackupResult",
        JSON.stringify({ ok: false, error: e?.message || String(e) }));
    } catch {}
    return { error: true, message: e?.message || String(e) };
  }
}
