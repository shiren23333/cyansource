// 主流源格式兼容：结构提取 + 字段别名 + AltStore versions + GitHub Releases 转换
// 服务端抓取/导入/预览共用；前端本地文件解析按同一思路提取后交服务端预览归一化。
import { categoryFromType } from "./category.js";

export const MAX_SYNC_URLS = 50;
export const SYNC_INTERVAL_MIN = 2;   // 小时
export const SYNC_INTERVAL_MAX = 72;  // 3 天
export const SYNC_INTERVAL_DEFAULT = 24;

const str = (v) => (v === undefined || v === null ? "" : String(v).trim());
const num = (v) => {
  if (typeof v === "boolean") return v ? 1 : 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const pick = (obj, keys) => {
  for (const k of keys) if (obj && obj[k] !== undefined && obj[k] !== null && obj[k] !== "") return obj[k];
  return undefined;
};

// 从各种顶层结构里提取应用数组：纯数组 / {apps} / {data} / {list} / {results} / {items}，含一层嵌套
export function extractList(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== "object") return null;
  for (const k of ["apps", "data", "list", "results", "items"]) {
    if (Array.isArray(data[k])) return data[k];
    if (data[k] && typeof data[k] === "object") {
      const inner = extractList(data[k]);
      if (inner) return inner;
    }
  }
  return null;
}

// AltStore/SideStore：versions[] 取最新一版（按 date 降序，无日期取第一条）
function latestVersion(item) {
  if (!Array.isArray(item.versions) || !item.versions.length) return null;
  const vs = item.versions.filter((v) => v && typeof v === "object");
  if (!vs.length) return null;
  return [...vs].sort((a, b) =>
    String(b.date || b.versionDate || "").localeCompare(String(a.date || a.versionDate || "")))[0];
}

// 把任意主流格式的一条应用归一化为现有 APP_FIELDS 形状；无名称返回 null（无效条目）
export function normalizeApp(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const v = latestVersion(item) || {};
  const name = str(pick(item, ["name", "title", "appName", "app_name"]));
  if (!name) return null;
  let versionDate = str(pick(v, ["versionDate", "date", "releaseDate"]) ??
    pick(item, ["versionDate", "date", "releaseDate", "updatedAt", "updateTime"]));
  if (/^\d{4}-\d{2}-\d{2}T/.test(versionDate)) versionDate = versionDate.slice(0, 10);
  // category 与 type 分开存：category 优先取源里的分类字段；
  // 没有时，type 若是中文/英文分类词（如「工具」）可作 category，
  // type 为 0/数字/bundle id 形时不作分类（见 category.js categoryFromType）。
  // type 本身原样保留，不被 category 覆盖。
  const rawType = pick(item, ["type"]) ?? "";
  const category = str(pick(item, ["category", "categoryName", "appCategory", "genre"]))
    || categoryFromType(rawType);
  return {
    name,
    type: rawType,
    category,
    version: str(pick(v, ["version", "versionName"]) ?? pick(item, ["version", "versionName", "latestVersion"])),
    versionDate,
    versionDescription: str(
      pick(v, ["versionDescription", "localizedDescription", "description", "desc"]) ??
      pick(item, ["versionDescription", "localizedDescription", "description", "desc"])),
    lock: num(pick(item, ["lock", "locked"]) ?? 0),
    downloadURL: str(
      pick(v, ["downloadURL", "download_url", "downloadUrl", "url", "link", "ipaURL", "ipaUrl"]) ??
      pick(item, ["downloadURL", "download_url", "downloadUrl", "url", "link", "ipaURL", "ipaUrl"])),
    isLanZouCloud: num(pick(item, ["isLanZouCloud", "is_lanzou_cloud"]) ?? 0),
    iconURL: str(pick(item, ["iconURL", "icon_url", "iconUrl", "icon", "image", "logo"])),
    tintColor: str(pick(item, ["tintColor", "tint_color", "color"])),
    bundleIdentifier: str(pick(item, ["bundleIdentifier", "bundleId", "packageId", "bundle_id"])),
    size: num(pick(v, ["size", "fileSize"]) ?? pick(item, ["size", "fileSize"])),
    // 置顶只认备份/手动导入的明确标记；同步更新时不覆盖已有置顶状态（见 sync.js）
    pinned: [1, "1", true].includes(pick(item, ["pinned"])) ? 1 : 0,
  };
}

// 批量归一化，返回 { apps, invalid }
export function normalizeList(list) {
  const apps = [];
  let invalid = 0;
  for (const item of Array.isArray(list) ? list : []) {
    const a = normalizeApp(item);
    if (a) apps.push(a); else invalid++;
  }
  return { apps, invalid };
}

// TXT 兜底：每行一个下载直链时，推断名称/版本
export function listFromTextLines(text) {
  const apps = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const u = line.trim();
    if (!/^https?:\/\//i.test(u)) continue;
    let file = "";
    try { file = decodeURIComponent(new URL(u).pathname.split("/").pop() || ""); } catch { continue; }
    const base = file.replace(/\.(ipa|apk|zip)$/i, "");
    const m = base.match(/[-_ ]v?(\d+(?:\.\d+){1,3})/i);
    apps.push({
      name: (m ? base.slice(0, m.index) : base).replace(/[-_]+/g, " ").trim() || base || u,
      version: m ? m[1] : "",
      downloadURL: u,
    });
  }
  return apps;
}

// ---------- GitHub ----------
export function parseGithubRepo(urlStr) {
  let u;
  try { u = new URL(urlStr); } catch { return null; }
  if (u.hostname !== "github.com" && u.hostname !== "www.github.com") return null;
  const parts = u.pathname.split("/").filter(Boolean);
  if (parts.length !== 2) return null;
  const repo = parts[1].replace(/\.git$/i, "");
  if (!parts[0] || !repo) return null;
  return { owner: parts[0], repo };
}

// github.com/owner/repo/blob/<ref>/<path> -> raw.githubusercontent.com/owner/repo/<ref>/<path>
export function githubBlobToRaw(urlStr) {
  let u;
  try { u = new URL(urlStr); } catch { return null; }
  if (u.hostname !== "github.com" && u.hostname !== "www.github.com") return null;
  const parts = u.pathname.split("/").filter(Boolean);
  if (parts.length < 5 || parts[2] !== "blob") return null;
  const [owner, repo, , ref, ...rest] = parts;
  return `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${rest.join("/")}`;
}

// 版本比较：点分数字逐段比（1.10 > 1.9），非数字段按字符串比；返回 >0 表示 a 更高
export function compareVersions(a, b) {
  const pa = String(a ?? "").replace(/^v/i, "").split(/[^0-9A-Za-z]+/).filter(Boolean);
  const pb = String(b ?? "").replace(/^v/i, "").split(/[^0-9A-Za-z]+/).filter(Boolean);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? "0", y = pb[i] ?? "0";
    if (/^\d+$/.test(x) && /^\d+$/.test(y)) {
      if (Number(x) !== Number(y)) return Number(x) - Number(y);
    } else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

// 是否为可数值比较的版本号（1、1.2、v4.8.1 这类纯点分数字）
export function isNumericVersion(v) {
  return /^v?\d+(?:\.\d+)*$/i.test(str(v));
}

// 从 tag 解析版本号：v4.8.1 / 4.8.1 / 应用名-4.8.1 / 应用名_v1.2 都可；解析不到返回 ""
export function parseTagVersion(tag) {
  const t = str(tag);
  let m = t.match(/^v?(\d+(?:\.\d+){0,3})$/i);
  if (m) return m[1];
  m = t.match(/[-_ ]v?(\d+(?:\.\d+){1,3})$/i);
  if (m) return m[1];
  const all = [...t.matchAll(/(?:^|[-_ ])v?(\d+(?:\.\d+){1,3})(?=$|[-_ ])/gi)];
  return all.length ? all[all.length - 1][1] : "";
}

// tag 的应用名前缀（应用名-4.8.1 -> 应用名）；纯版本 tag 返回 ""
function parseTagName(tag) {
  const m = str(tag).match(/^(.+?)[-_ ]v?\d+(?:\.\d+){1,3}$/i);
  return m ? m[1].replace(/[-_]+/g, " ").trim() : "";
}

// 文件名解析名称/版本：取最后一个点分版本号段（MyApp-2024-1.2 取 1.2）
function parseFileNameVersion(base) {
  const all = [...base.matchAll(/[-_ ]v?(\d+(?:\.\d+){1,3})/gi)];
  if (!all.length) return { name: base.replace(/[-_]+/g, " ").trim(), version: "" };
  const m = all[all.length - 1];
  return {
    name: base.slice(0, m.index).replace(/[-_]+/g, " ").trim(),
    version: m[1],
  };
}

const GENERIC_FILE_NAMES = new Set(["app", "application", "ipa", "download", "file", "release", ""]);

// GitHub Releases -> 应用条目（只取 .ipa 资产）。
// 同名应用只保留最高版本一条，低版本不进入导入/同步列表；
// 版本解析不到时以发布时间最新为准；不同应用互不影响。
export function releasesToApps(releases, owner, repo) {
  const byName = new Map();
  for (const rel of Array.isArray(releases) ? releases : []) {
    if (!rel || typeof rel !== "object") continue;
    const published = str(rel.published_at || rel.created_at);
    for (const asset of Array.isArray(rel.assets) ? rel.assets : []) {
      const file = str(asset && asset.name);
      if (!/\.ipa$/i.test(file) || !asset.browser_download_url) continue;
      const base = file.replace(/\.ipa$/i, "");
      const fromFile = parseFileNameVersion(base);
      const tagVersion = parseTagVersion(rel.tag_name);
      // 版本：tag 与文件名都有时以 tag 为准（Release 身份），
      // 但一方是另一方前缀时取更细的一方（tag 4.8 / 文件 4.8.1 取 4.8.1）
      let version = tagVersion || fromFile.version;
      if (tagVersion && fromFile.version && tagVersion !== fromFile.version) {
        if (fromFile.version.startsWith(tagVersion + ".")) version = fromFile.version;
        else if (!tagVersion.startsWith(fromFile.version + ".")) version = tagVersion;
      }
      let name = fromFile.name;
      if (GENERIC_FILE_NAMES.has(name.toLowerCase())) name = parseTagName(rel.tag_name) || name;
      name = name || repo;
      const app = {
        name,
        type: "",
        category: "",
        version,
        versionDate: published.slice(0, 10),
        versionDescription: str(rel.name || rel.tag_name),
        lock: 0,
        downloadURL: str(asset.browser_download_url),
        isLanZouCloud: 0,
        iconURL: "",
        tintColor: "",
        bundleIdentifier: "",
        size: num(asset.size),
        _published: published,
      };
      const key = name.toLowerCase();
      const cur = byName.get(key);
      if (!cur) { byName.set(key, app); continue; }
      const aNum = isNumericVersion(app.version), cNum = isNumericVersion(cur.version);
      let replace;
      if (aNum && cNum) {
        const cmp = compareVersions(app.version, cur.version);
        replace = cmp > 0 || (cmp === 0 && app._published > cur._published);
      } else if (aNum !== cNum) {
        replace = aNum; // 能解析出版本号的优先
      } else {
        replace = app._published > cur._published; // 都解析不到：发布时间最新为准
      }
      if (replace) byName.set(key, app);
    }
  }
  return [...byName.values()].map(({ _published, ...app }) => app);
}

// ---------- 同步设置校验 ----------
export function validateSyncIntervalHours(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < SYNC_INTERVAL_MIN || n > SYNC_INTERVAL_MAX)
    throw new Error(`同步频率须为 ${SYNC_INTERVAL_MIN}～${SYNC_INTERVAL_MAX} 小时之间的整数（最低 2 小时，最高 3 天）`);
  return n;
}
export function resolveSyncIntervalHours(settings) {
  const n = Number(settings && settings.syncIntervalHours);
  return Number.isInteger(n) && n >= SYNC_INTERVAL_MIN && n <= SYNC_INTERVAL_MAX
    ? n : SYNC_INTERVAL_DEFAULT;
}
