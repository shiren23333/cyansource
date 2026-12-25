// 源 JSON + UDID 监控：/source.json 与 /altstore.json 输出同一份双端兼容合并格式
// （顶层与每条应用同时含 eSign 字段与 AltStore 字段，一个地址两边都能订阅），
// 共用私密密钥校验、UDID 拉黑与应用列表缓存。
import { json, getSettings, nowSec } from "./_utils.js";
import { bumpSourcePull } from "./ops.js";

// ---- 应用列表缓存（省 D1 读取额度）----
// 每次拉源若都 SELECT 全部 apps（约 1.7 万行），D1 免费读取 500 万行/天约 288 次就爆。
// 这里缓存两种格式序列化后的 apps 数组 + 条数 + 近 7 天数，TTL 60 秒：
// 命中时只读 settings（十几行）+ UDID 检查（几行），不再查 apps 表。
// 60 秒取舍：足够把高频拉取摊薄到每分钟最多查一次全表，
// 应用增删改后最长 60 秒在源里生效（同 isolate/同机房主动失效时更快）。
// 两层：进程内内存（同 isolate 内最快）+ Cache API（跨 isolate、同机房共享）。
// workers.dev 上 Cache API 不保证可用，全部 try/catch 兜底，缓存失败不影响拉源。
// 注意：缓存只存 apps 数据，私密密钥校验与 UDID 拉黑检查在返回前照常执行，绝不绕过。
export const SOURCE_CACHE_TTL_MS = 60_000;
const CACHE_KEY_URL = "https://source-cache.invalid/apps-v8"; // v8: 双端兼容合并格式
// 源品牌默认主题色（自有配色，与图标一致；后台「源设置」可改 tintColor）
export const DEFAULT_SOURCE_TINT = "14B8A6";
let memCache = null; // { payload: {appsJson,count,recent}, expiresAt }

// ---- 长期兜底副本（D1 额度满/出错时仍能拉源）----
// 每次成功重建载荷时另存一份 7 天副本（应用数组+源设置快照+密钥哈希，不存密钥明文）。
// 查库抛错时校验密钥哈希后返回旧副本，响应头 x-source-cache: stale；
// UDID 拉黑此时无法查库，跳过。workers.dev Cache API 可能被逐出，失败静默。
export const STALE_SNAPSHOT_TTL_MS = 7 * 86400e3;
const STALE_CACHE_KEY_URL = "https://source-cache.invalid/apps-stale-v2";
let memStale = null; // { payload, settings, sourceKeyHash, savedAt }
const staleCacheKey = () => new Request(STALE_CACHE_KEY_URL);

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(str)));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function writeStaleSnapshot(payload, settings, nowMs, ctx) {
  try {
    const pick = {};
    for (const k of ["name","message","identifier","payURL","unlockURL","subtitle",
      "description","website","sourceIcon","sourceIconData","sourceIconUpdatedAt","tintColor","refreshTime"]) pick[k] = settings[k] || "";
    memStale = {
      payload, settings: pick, savedAt: nowMs,
      sourceKeyHash: settings.sourceKey ? await sha256Hex(settings.sourceKey) : "",
    };
    if (typeof caches === "undefined" || !caches.default) return;
    const res = new Response(JSON.stringify(memStale), {
      headers: { "content-type": "application/json; charset=utf-8",
        "cache-control": `public, max-age=${STALE_SNAPSHOT_TTL_MS / 1000}` },
    });
    const put = caches.default.put(staleCacheKey(), res);
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(put.catch(() => {}));
    else await put;
  } catch { /* 兜底副本写失败不影响拉源 */ }
}

async function readStaleSnapshot(nowMs) {
  const valid = (v) => v && v.payload &&
    (typeof v.payload.mergedAppsJson === "string" ||
      (typeof v.payload.appsJson === "string" && typeof v.payload.altAppsJson === "string")) &&
    nowMs - (v.savedAt || 0) < STALE_SNAPSHOT_TTL_MS;
  if (valid(memStale)) return memStale;
  try {
    if (typeof caches === "undefined" || !caches.default) return null;
    const hit = await caches.default.match(staleCacheKey());
    if (!hit) return null;
    const v = await hit.json();
    if (!valid(v)) return null;
    memStale = v;
    return v;
  } catch { return null; }
}

// 源密钥生成/重置/关闭时清兜底副本，防止旧密钥在额度满时还能拉旧副本
export async function invalidateStaleSourceCache() {
  memStale = null;
  try {
    if (typeof caches !== "undefined" && caches.default) await caches.default.delete(staleCacheKey());
  } catch { /* 静默 */ }
}

const cacheKey = () => new Request(CACHE_KEY_URL);

async function readCacheApi(nowMs) {
  try {
    if (typeof caches === "undefined" || !caches.default) return null;
    const hit = await caches.default.match(cacheKey());
    if (!hit) return null;
    const payload = await hit.json();
    if (!payload || typeof payload.mergedAppsJson !== "string" ||
        typeof payload.featuredJson !== "string" || !(payload.expiresAt > nowMs)) return null;
    return payload;
  } catch { return null; }
}

async function writeCacheApi(payload, ctx) {
  try {
    if (typeof caches === "undefined" || !caches.default) return;
    const res = new Response(JSON.stringify(payload), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": `public, max-age=${SOURCE_CACHE_TTL_MS / 1000}`,
      },
    });
    const put = caches.default.put(cacheKey(), res);
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(put.catch(() => {}));
    else await put;
  } catch { /* 缓存写失败不影响拉源 */ }
}

// 应用增删改/导入/同步/清空后主动失效（同 isolate 内存 + 同机房 Cache API）；
// 其他机房靠 TTL 兜底，最长延迟 60 秒。失效失败静默，不影响主流程。
export async function invalidateSourceCache() {
  memCache = null;
  try {
    if (typeof caches !== "undefined" && caches.default) await caches.default.delete(cacheKey());
  } catch { /* 静默 */ }
}


// ---- AltStore/SideStore/Feather 格式 ----
// bundleIdentifier 解析顺序：真实值 > type 形似 bundle id（含点）> 稳定占位。
// 占位只在输出时生成、绝不写回数据库；占位与真实包名不一致会影响客户端
// 按 bundle id 匹配更新，建议在后台给应用补真实 Bundle ID。
const BUNDLE_ID_RE = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
export function isBundleIdLike(v) {
  return BUNDLE_ID_RE.test(String(v ?? "").trim());
}
function hashHex(str) {
  // FNV-1a 32 位，稳定哈希（同名永远同占位）
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}
export function placeholderBundleId(name, sourceIdentifier) {
  let base = String(sourceIdentifier || "").trim().toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  if (!isBundleIdLike(base)) base = "com.example.source";
  return `${base}.app${hashHex(String(name || ""))}`;
}
export function resolveBundleIdentifier(app, sourceIdentifier) {
  const real = String(app?.bundleIdentifier || "").trim();
  if (real) return real;
  if (isBundleIdLike(app?.type)) return String(app.type).trim();
  return placeholderBundleId(app?.name, sourceIdentifier);
}
// AltStore tintColor 为不带 # 的十六进制；统一剥掉 #，非法值回退默认色
export function normalizeTint(v, fallback = DEFAULT_SOURCE_TINT) {
  const t = String(v || "").trim().replace(/^#/, "");
  return /^[0-9A-Fa-f]{6}$/.test(t) ? t.toUpperCase() : fallback;
}
// AltStore/SideStore 用 Swift Codable 严格解码：downloadURL/iconURL 是 URL 类型、
// date 是 Date、size 是 Int64。导入数据里只要有一条链接为空/含空格中文未编码、
// 日期非法（如 2026-13-45）、size 小数，整个源都会解码失败报「not valid JSON」。
// 输出前逐条清洗：链接编码并校验 http(s)，无效下载链接的条目不进 AltStore 输出
// （eSign 输出不受影响），图标无效回退本站图标，日期按解析结果格式化，size 取整。
export function sanitizeHttpUrl(v) {
  const s = String(v ?? "").trim();
  if (!s) return "";
  try {
    const u = new URL(encodeURI(s));
    return (u.protocol === "http:" || u.protocol === "https:") && u.hostname ? u.href : "";
  } catch { return ""; }
}
// AltStore category 只认英文枚举值（developer/entertainment/games/lifestyle/other/
// photo-video/social/utilities），中文分类映射过去，未知/空归 other
const ALT_CATEGORY = { "游戏": "games", "社交": "social", "影音": "entertainment", "办公": "utilities", "其他": "other" };
const ALT_CATEGORY_OK = new Set(["developer","entertainment","games","lifestyle","other","photo-video","social","utilities"]);
export function toAltCategory(v) {
  const s = String(v || "").trim();
  if (ALT_CATEGORY[s]) return ALT_CATEGORY[s];
  const lower = s.toLowerCase();
  return ALT_CATEGORY_OK.has(lower) ? lower : "other";
}
export function toAltStoreApp(a, { sourceIdentifier = "", sourceName = "", origin = "" } = {}) {
  const downloadURL = sanitizeHttpUrl(a.downloadURL);
  if (!downloadURL) return null; // 无有效下载链接：AltStore 无法解码/安装，跳过该条
  const desc = String(a.versionDescription || "");
  const subtitle = (desc.split(/\r?\n/)[0] || "").trim().slice(0, 80);
  const dateMs = versionDateKey(a.versionDate);
  const date = dateMs !== null ? new Date(dateMs).toISOString().slice(0, 10) : "2000-01-01";
  const icon = a.iconStatus === "dead" ? "" : sanitizeHttpUrl(a.iconURL);
  const size = Math.max(0, Math.trunc(Number(a.size) || 0));
  return {
    name: String(a.name || "").trim() || "未命名应用",
    bundleIdentifier: resolveBundleIdentifier(a, sourceIdentifier),
    developerName: sourceName || "",
    category: toAltCategory(a.category),
    subtitle,
    localizedDescription: desc,
    iconURL: icon || (origin ? `${origin}/sourceicon.jpg` : "https://example.com/sourceicon.jpg"),
    tintColor: normalizeTint(a.tintColor),
    versions: [{
      version: String(a.version || "").trim() || "1.0",
      date,
      downloadURL,
      size,
      localizedDescription: desc,
    }],
    appPermissions: { entitlements: [], privacy: {} },
  };
}

// 双端兼容合并条目：一条应用同时带 eSign 字段与 AltStore 字段，多余字段两边忽略。
// 冲突取舍（AltStore Swift Codable 严格解码优先，eSign 侧尽量不丢信息）：
// - category：AltStore 只认英文枚举，故 category=games/social/...；中文分类保存在
//   type（拿 type 当分类的 eSign 工具照常）与 categoryName，信息不丢。
// - downloadURL/iconURL/size/tintColor/name/version：用清洗后的合法值，两边共用。
// - 无有效下载链接、同 bundleIdentifier 重复条目不进合并输出（否则 AltStore 整源
//   解码失败/索引冲突）；这类条目 eSign 侧也看不到，但本就无法下载或为旧版重复。
export function toMergedApp(a, opts = {}) {
  const alt = toAltStoreApp(a, opts);
  if (!alt) return null;
  return {
    name: alt.name,
    type: a.category ? a.category : (a.type ?? ""),
    category: alt.category,
    categoryName: a.category || "",
    version: alt.versions[0].version,
    versionDate: a.versionDate ?? "",
    versionDescription: String(a.versionDescription || ""),
    lock: a.lock ?? 0,
    downloadURL: alt.versions[0].downloadURL,
    isLanZouCloud: a.isLanZouCloud ?? 0,
    iconURL: alt.iconURL,
    tintColor: alt.tintColor,
    size: alt.versions[0].size,
    pinned: Number(a.pinned) ? 1 : 0,
    bundleIdentifier: alt.bundleIdentifier,
    developerName: alt.developerName,
    subtitle: alt.subtitle,
    localizedDescription: alt.localizedDescription,
    versions: alt.versions,
    appPermissions: alt.appPermissions,
  };
}

// 源输出排序：versionDate 新→旧；无日期/无法解析的排最后；同日期后入库（id 大）在前。
// versionDate 格式不一（YYYY-MM-DD、带时间、斜杠/点分隔、ISO、时间戳），统一解析成毫秒比较；
// 解析不了的按无日期处理。只影响源输出顺序，后台列表仍按 id。
export function versionDateKey(v) {
  const s = String(v ?? "").trim();
  if (!s) return null;
  const m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) {
    const [, y, mo, d, h = "0", mi = "0", sec = "0"] = m;
    if (+mo < 1 || +mo > 12 || +d < 1 || +d > 31 || +h > 23 || +mi > 59 || +sec > 59) return null;
    return Date.UTC(+y, +mo - 1, +d, +h, +mi, +sec);
  }
  if (/^\d{10,13}$/.test(s)) return s.length === 10 ? +s * 1000 : +s;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}
export function sortAppsByDateDesc(apps) {
  return [...apps].sort((a, b) => {
    const pa = Number(a.pinned) ? 1 : 0, pb = Number(b.pinned) ? 1 : 0;
    if (pa !== pb) return pb - pa; // 置顶/精选排最前，其余仍按日期新到旧
    const da = versionDateKey(a.versionDate), db = versionDateKey(b.versionDate);
    if (da === null && db === null) return (b.id || 0) - (a.id || 0);
    if (da === null) return 1;
    if (db === null) return -1;
    if (da !== db) return db - da;
    return (b.id || 0) - (a.id || 0);
  });
}

// ---- 隐藏长期未更新应用 ----
// versionDate 超过 N 个月（默认 6，后台可调 1–36，可关）的应用不出现在源输出，
// 数据保留在库里；同步到新版本后日期更新自动恢复显示。无日期/无法解析的保留不误杀。
// settings 未配置时默认开启 6 个月（用户已批准直接生效，无需写默认设置）。
export const STALE_HIDE_DEFAULT_MONTHS = 6;
export function validateStaleMonths(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 36)
    throw new Error("隐藏月数须为 1～36 之间的整数");
  return n;
}
export function resolveStaleHide(settings = {}) {
  let months = STALE_HIDE_DEFAULT_MONTHS;
  try { months = validateStaleMonths(settings.hideStaleMonths ?? STALE_HIDE_DEFAULT_MONTHS); }
  catch { /* 设置损坏时回退默认，不阻断拉源 */ }
  return { enabled: settings.hideStaleEnabled !== "0", months };
}
// 截止日：按北京时间（UTC+8）今天往前推 months 个月的那天 00:00（与 versionDateKey
// 的 UTC 零点解析对齐）。正好截止日当天更新的保留，更早的隐藏；月末日期自动钳位
// （如 3-31 往前 1 个月 = 2-28）。
export function staleCutoffMs(nowMs, months) {
  const cn = new Date(nowMs + 8 * 3600e3);
  let y = cn.getUTCFullYear(), m = cn.getUTCMonth() - months;
  const d = cn.getUTCDate();
  y += Math.floor(m / 12); m = ((m % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return Date.UTC(y, m, Math.min(d, lastDay));
}
export function isStaleHidden(app, cutoffMs) {
  if (Number(app?.pinned)) return false; // 置顶豁免隐藏：用户置顶即想展示
  const t = versionDateKey(app?.versionDate);
  return t !== null && t < cutoffMs;
}
// 给定 settings 与当前时间，返回判定函数与缓存键片段（开关/月数/截止日都进键，
// 改设置或跨天滚动过期时缓存自动不命中；改设置时后台还会主动失效）
export function staleHideContext(settings, nowMs) {
  const { enabled, months } = resolveStaleHide(settings);
  const cutoff = enabled ? staleCutoffMs(nowMs, months) : null;
  return {
    enabled, months, cutoff,
    key: enabled ? `stale:${months}:${new Date(cutoff).toISOString().slice(0, 10)}` : "stale:off",
    isHidden: (app) => cutoff !== null && isStaleHidden(app, cutoff),
  };
}

// 取 apps 载荷：命中缓存返回 {payload, hit:true}，否则查库重建并回填两层缓存
async function getAppsPayload(env, nowMs, ctx, brand = {}, stale = null) {
  // AltStore 载荷含占位 bundle id / 图标兜底，依赖源标识与域名，两者变化视为未命中重建；
  // 源名只影响 developerName，后台保存设置时会主动失效缓存（见 admin.js），不进 brandKey。
  // 长期未更新隐藏的开关/月数/截止日进 brandKey：改设置或跨天后旧缓存自动不命中。
  const brandKey = `${brand.identifier || ""}\n${brand.origin || ""}\n${stale ? stale.key : "stale:off"}`;
  if (memCache && memCache.expiresAt > nowMs && memCache.payload.brandKey === brandKey)
    return { payload: memCache.payload, hit: true };
  const fromApi = await readCacheApi(nowMs);
  if (fromApi && fromApi.brandKey === brandKey) {
    memCache = { payload: fromApi, expiresAt: fromApi.expiresAt };
    return { payload: fromApi, hit: true };
  }
  const { results: rows } = await env.DB.prepare("SELECT * FROM apps ORDER BY id").all();
  // 先按长期未更新规则过滤（数据不删，只是不输出），再排序；两格式共用同一份可见列表
  const visible = stale && stale.enabled ? rows.filter((a) => !stale.isHidden(a)) : rows;
  const apps = sortAppsByDateDesc(visible);
  const payload = {
    // 双端兼容合并输出：跳过无有效下载链接条目，同 bundleIdentifier 只留第一条
    // （已按置顶/日期新到旧排序，即留最新），避免 AltStore 解码失败/索引冲突
    ...(() => {
      const seen = new Set(), mergedApps = [], featured = [];
      for (const a of apps) {
        const m = toMergedApp(a, {
          sourceIdentifier: brand.identifier, sourceName: brand.name, origin: brand.origin,
        });
        if (!m || seen.has(m.bundleIdentifier)) continue;
        seen.add(m.bundleIdentifier);
        mergedApps.push(m);
        if (Number(a.pinned)) featured.push(m.bundleIdentifier);
      }
      return { mergedAppsJson: JSON.stringify(mergedApps), featuredJson: JSON.stringify(featured) };
    })(),
    brandKey,
    count: apps.length, // 可见条数，公告 {appsCount} 与实际输出一致
    hiddenCount: rows.length - apps.length,
    // 近 7 天新增数：用日期解析比较，无/无效日期不计（字符串比较会把「未知」误计）
    recent: apps.filter((a) => {
      const t = versionDateKey(a.versionDate);
      return t !== null && t >= nowMs - 7 * 86400e3;
    }).length,
    expiresAt: nowMs + SOURCE_CACHE_TTL_MS,
  };
  memCache = { payload, expiresAt: payload.expiresAt };
  await writeCacheApi(payload, ctx);
  return { payload, hit: false };
}

// 共用校验：私密密钥 + UDID 监控/拉黑。两个端点都先过这里，绝不绕过。
// 通过返回 { s, udid }，不通过返回 { response }（403）。
async function authorizeSource(req, env, url) {
  const udid = url.searchParams.get("udid") || "";
  const ip = req.headers.get("cf-connecting-ip") || "127.0.0.1";
  const country = req.cf?.country || "";
  const ua = req.headers.get("user-agent") || "";
  const ts = nowSec();
  const s = await getSettings(env);
  // 私密源校验：sourceKey 非空时必须带正确 ?key= 或 x-source-key 头
  if (s.sourceKey) {
    const given = url.searchParams.get("key") || req.headers.get("x-source-key") || "";
    let diff = given.length ^ s.sourceKey.length;
    for (let i = 0; i < Math.max(given.length, s.sourceKey.length); i++)
      diff |= (given.charCodeAt(i) || 0) ^ (s.sourceKey.charCodeAt(i) || 0);
    if (diff !== 0) return { response: json({ error: "源已设为私密，需要正确密钥" }, 403) };
  }
  const maxIps = parseInt(s.maxIpsPerUdid || "5", 10);
  const maxUdids = parseInt(s.maxUdidsPerIp || "10", 10);

  // 省 D1 写入：无 UDID 不写访问日志；同 UDID+IP 1 小时内重复拉取不重复写
  if (udid) {
    let row = await env.DB.prepare("SELECT blocked, reason, ips, last_ts FROM udids WHERE udid=?").bind(udid).first();
    const pair = await env.DB.prepare("SELECT ts FROM ip_seen WHERE ip=? AND udid=?").bind(ip, udid).first();
    const recent = row && pair && ts - Math.max(row.last_ts || 0, pair.ts || 0) < 3600;
    if (!recent) {
      await env.DB.prepare("INSERT INTO access_log(ts,ip,country,ua,udid) VALUES(?,?,?,?,?)")
        .bind(ts, ip, country, ua, udid).run();
      await env.DB.prepare(
        `INSERT INTO udids(udid,hits,ips,blocked,reason,first_ts,last_ts) VALUES(?,1,0,0,'',?,?)
         ON CONFLICT(udid) DO UPDATE SET hits=hits+1, last_ts=excluded.last_ts`
      ).bind(udid, ts, ts).run();
      if (!pair)
        await env.DB.prepare("INSERT INTO ip_seen(ip,udid,ts) VALUES(?,?,?)").bind(ip, udid, ts).run();
      else if (ts - (pair.ts || 0) >= 3600)
        await env.DB.prepare("UPDATE ip_seen SET ts=? WHERE ip=? AND udid=?").bind(ts, ip, udid).run();
      row = await env.DB.prepare("SELECT blocked, reason, ips, last_ts FROM udids WHERE udid=?").bind(udid).first();
    }
    const ipCount = (await env.DB.prepare("SELECT COUNT(*) c FROM ip_seen WHERE udid=?").bind(udid).first()).c;
    if (row.ips !== ipCount) {
      await env.DB.prepare("UPDATE udids SET ips=? WHERE udid=?").bind(ipCount, udid).run();
      row.ips = ipCount;
    }
    const udidCount = (await env.DB.prepare("SELECT COUNT(*) c FROM ip_seen WHERE ip=?").bind(ip).first()).c;
    if (!row.blocked && ipCount > maxIps) {
      const reason = `同设备多 IP（${ipCount} 个 IP）`;
      await env.DB.prepare("UPDATE udids SET blocked=1, reason=? WHERE udid=?").bind(reason, udid).run();
      row = { blocked: 1, reason };
    } else if (!row.blocked && udidCount > maxUdids) {
      const reason = `同 IP 多设备（${udidCount} 个 UDID）`;
      await env.DB.prepare("UPDATE udids SET blocked=1, reason=? WHERE udid=?").bind(reason, udid).run();
      row = { blocked: 1, reason };
    }
    if (row.blocked) return { response: json({ error: "已拉黑", reason: row.reason }, 403) };
  }

  return { s, udid };
}

// 源图标与项目图标分开：后台「源图标链接」自定义（settings.sourceIcon），
// 留空/非法回退本站默认图（青源 logo）；后台品牌位/登录/PWA 始终用项目图标。
// 应用图标失效回退仍用默认图，不用源图标——源图标是源站品牌，
// 拿它当每个应用的占位会让列表里一堆同图，且应用载荷走缓存不随源设置变。
export const SOURCE_ICON_MAX_BYTES = 300 * 1024;
// 本地上传的源图标：前端压成 512x512 JPEG 后以 data URL 存 settings.sourceIconData
// （约几十 KB，D1 一行足够），经公开端点 /source-icon.jpg 供客户端拉取。
export function parseSourceIconData(dataUrl) {
  const m = /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || "").trim());
  if (!m) return null;
  let bytes;
  try {
    const bin = atob(m[2]);
    bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch { return null; }
  if (!bytes.length || bytes.length > SOURCE_ICON_MAX_BYTES) return null;
  const magicOk = m[1] === "jpeg"
    ? bytes[0] === 0xff && bytes[1] === 0xd8
    : bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  if (!magicOk) return null;
  return { contentType: `image/${m[1]}`, bytes };
}
export function validateSourceIconDataUrl(dataUrl) {
  const s = String(dataUrl || "").trim();
  if (!/^data:image\/(jpeg|png);base64,/.test(s))
    throw new Error("源图标只支持 JPG/PNG 图片，请重新选择");
  if (s.length > SOURCE_ICON_MAX_BYTES * 1.4)
    throw new Error("源图标图片太大，请换一张（压缩后须小于 300KB）");
  if (!parseSourceIconData(s))
    throw new Error("源图标图片数据损坏或格式不对，请重新选择");
  return s;
}
export function resolveSourceIcon(s, origin) {
  if (parseSourceIconData(s?.sourceIconData)) {
    const v = String(s.sourceIconUpdatedAt || "").trim();
    return `${origin}/source-icon.jpg${v ? `?v=${encodeURIComponent(v)}` : ""}`;
  }
  return sanitizeHttpUrl(s?.sourceIcon) || `${origin}/sourceicon.jpg`;
}
// 公开端点：私密源下客户端也要显示源头像，只返回图标本身，不泄露其他数据。
// 无自定义图时跳默认项目图标；有自定义图带长缓存，靠 ?v= 时间戳破缓存。
export async function handleSourceIcon(req, env) {
  const url = new URL(req.url);
  let s = {};
  try { s = await getSettings(env); } catch { /* 查库失败也给默认图 */ }
  const parsed = parseSourceIconData(s.sourceIconData);
  if (!parsed)
    return Response.redirect(`${url.origin}/sourceicon.jpg`, 302);
  return new Response(parsed.bytes, { headers: {
    "content-type": parsed.contentType,
    "cache-control": "public, max-age=86400, immutable",
  } });
}

function buildSourceResponse(format, s, payload, url, udid, nowMs, cacheMark) {
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "x-source-cache": cacheMark,
  };
  const message = (s.message || "")
    .replaceAll("{udid}", udid || "未读取到")
    .replaceAll("{refresh}", s.refreshTime || new Date(nowMs).toISOString())
    .replaceAll("{newCount}", String(payload.recent))
    .replaceAll("{updatedCount}", String(payload.recent))
    .replaceAll("{appsCount}", String(payload.count));
  if (typeof payload.mergedAppsJson === "string") {
    // 双端兼容合并顶层：eSign 字段（message/sourceURL/sourceicon/payURL/unlockURL）
    // 与 AltStore 字段（subtitle/description/iconURL/website/tintColor/featuredApps）并存
    const cleanLine = (t) => String(t || "").split(/\r?\n/)
      .map((x) => x.replace(/\{\w+\}/g, "").trim()).find(Boolean) || "";
    const subtitle = String(s.subtitle || "").trim() || cleanLine(s.message);
    const head = JSON.stringify({
      name: s.name || "",
      message,
      identifier: s.identifier || "com.example.source",
      sourceURL: `${url.origin}${url.pathname}`,
      sourceicon: resolveSourceIcon(s, url.origin),
      payURL: s.payURL || "",
      unlockURL: s.unlockURL || "",
      subtitle,
      description: String(s.description || "").trim() || subtitle,
      iconURL: resolveSourceIcon(s, url.origin),
      website: sanitizeHttpUrl(s.website) || url.origin,
      tintColor: normalizeTint(s.tintColor),
    });
    return new Response(
      `${head.slice(0, -1)},"featuredApps":${payload.featuredJson || "[]"},"apps":${payload.mergedAppsJson}}`,
      { headers });
  }
  // 旧版兜底副本（合并格式上线前保存的）：按原格式返回，保证额度满时仍能拉
  if (format === "altstore") {
    const cleanLine = (t) => String(t || "").split(/\r?\n/)
      .map((x) => x.replace(/\{\w+\}/g, "").trim()).find(Boolean) || "";
    const subtitle = String(s.subtitle || "").trim() || cleanLine(s.message);
    const head = JSON.stringify({
      name: s.name || "",
      identifier: s.identifier || "com.example.source",
      subtitle,
      description: String(s.description || "").trim() || subtitle,
      iconURL: resolveSourceIcon(s, url.origin),
      website: sanitizeHttpUrl(s.website) || url.origin,
      tintColor: normalizeTint(s.tintColor),
    });
    return new Response(`${head.slice(0, -1)},"featuredApps":${payload.featuredJson || "[]"},"apps":${payload.altAppsJson}}`, { headers });
  }
  const head = JSON.stringify({
    name: s.name || "",
    message,
    identifier: s.identifier || "",
    sourceURL: `${url.origin}/source.json`,
    sourceicon: resolveSourceIcon(s, url.origin),
    payURL: s.payURL || "",
    unlockURL: s.unlockURL || "",
  });
  return new Response(`${head.slice(0, -1)},"apps":${payload.appsJson}}`, { headers });
}

export function isQuotaError(e) {
  return /exceeded.*(limit|quota)|free tier|D1_ERROR/i.test(String(e?.message || e || ""));
}
export const QUOTA_ERROR_MSG = "数据库今日免费额度已用完，明天早上 8 点（北京时间）重置后恢复，请稍后再试";

// 查库抛错（额度满等）时返回兜底副本；密钥仍校验（哈希比对），UDID 拉黑跳过
async function serveStale(req, url, format, nowMs, err) {
  const snap = await readStaleSnapshot(nowMs);
  if (!snap) {
    return json({ error: isQuotaError(err) ? QUOTA_ERROR_MSG
      : "源暂时不可用，请稍后再试" }, isQuotaError(err) ? 503 : 500);
  }
  if (snap.sourceKeyHash) {
    const given = url.searchParams.get("key") || req.headers.get("x-source-key") || "";
    if (!given || (await sha256Hex(given)) !== snap.sourceKeyHash)
      return json({ error: "源已设为私密，需要正确密钥" }, 403);
  }
  return buildSourceResponse(format, snap.settings, snap.payload, url,
    url.searchParams.get("udid") || "", nowMs, "stale");
}

async function handleSourceFormat(req, env, opts, format) {
  const nowMs = opts.now ?? Date.now();
  const url = new URL(req.url);
  try {
    const auth = await authorizeSource(req, env, url);
    if (auth.response) return auth.response;
    const { s, udid } = auth;
    const { payload, hit } = await getAppsPayload(env, nowMs, opts.ctx, {
      identifier: s.identifier || "", name: s.name || "", origin: url.origin,
    }, staleHideContext(s, nowMs));
    // 重建载荷时刷新长期兜底副本（命中 60 秒缓存时不重复写大副本）
    if (!hit) await writeStaleSnapshot(payload, s, nowMs, opts.ctx);
    const pullCounted = bumpSourcePull(env, {
      reads: hit ? 25 : 25 + payload.count + payload.hiddenCount, nowMs,
    }).catch(() => {});
    if (opts.ctx && typeof opts.ctx.waitUntil === "function") opts.ctx.waitUntil(pullCounted);
    else await pullCounted;
    return buildSourceResponse(format, s, payload, url, udid, nowMs, hit ? "hit" : "miss");
  } catch (e) {
    return serveStale(req, url, format, nowMs, e);
  }
}

// /source.json：双端兼容合并格式（eSign 类与 AltStore 类工具都能订阅，推荐地址）
export function handleSource(req, env, opts = {}) {
  return handleSourceFormat(req, env, opts, "esign");
}

// /altstore.json：同一份双端兼容合并格式（旧地址兼容保留）
export function handleAltStore(req, env, opts = {}) {
  return handleSourceFormat(req, env, opts, "altstore");
}
