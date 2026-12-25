// 通用工具：JSON 响应、PBKDF2 密码、cookie、会话、设置读写
export function json(data, status = 200, headers = {}) {
  const h = new Headers({ "content-type": "application/json; charset=utf-8" });
  for (const [k, v] of Object.entries(headers)) {
    // set-cookie 可为数组：逐条 append，不能逗号合并（Expires 等属性含逗号会串）
    if (Array.isArray(v)) for (const item of v) h.append(k, item);
    else h.set(k, v);
  }
  return new Response(JSON.stringify(data), { status, headers: h });
}
export const err = (msg, status = 400) => json({ error: msg }, status);

const enc = new TextEncoder();
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: 100000 }, key, 256);
  return `pbkdf2$100000$${b64(salt)}$${b64(bits)}`;
}

export async function verifyPassword(password, stored) {
  if (!stored) return false;
  const [, iter, saltB64, hashB64] = stored.split("$");
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: unb64(saltB64), iterations: +iter }, key, 256);
  const a = new Uint8Array(bits), b = unb64(hashB64);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.get("cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

// 保持登录：7 天持久 cookie；未勾选：session cookie（无 Max-Age），
// 服务端 12 小时兜底过期，前端再用 sessionStorage 标志保证重开页面必须重登。
export const REMEMBER_SESSION_MS = 7 * 24 * 3600 * 1000;
export const PLAIN_SESSION_MS = 12 * 3600 * 1000;

export async function createSession(env, remember = true) {
  const token = b64(crypto.getRandomValues(new Uint8Array(32))).replace(/[+/=]/g, "");
  const expires = Date.now() + (remember ? REMEMBER_SESSION_MS : PLAIN_SESSION_MS);
  try {
    await env.DB.prepare("INSERT INTO sessions(token, expires, remember) VALUES(?,?,?)")
      .bind(token, expires, remember ? 1 : 0).run();
  } catch {
    // 旧库尚未加 remember 列时兜底（部署迁移后走上面）
    await env.DB.prepare("INSERT INTO sessions(token, expires) VALUES(?,?)").bind(token, expires).run();
  }
  return sessionCookies(token, remember);
}

// 双 cookie 同 token：
// - session（SameSite=Lax）：第一方场景，Safari 直开与 iOS 主屏幕 PWA 存这个。
//   iOS standalone 不存 Partitioned/第三方 cookie，只发下面那份会导致 PWA 登录后立刻掉线。
// - session_x（SameSite=None; Partitioned）：内嵌 iframe 跨站场景靠这个。
// 两份都 HttpOnly，JS 读不到；任一回传即认。
export function sessionCookies(token, remember) {
  const age = remember ? `; Max-Age=${7 * 24 * 3600}` : "";
  return [
    `session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax${age}`,
    `session_x=${token}; Path=/; HttpOnly; Secure; SameSite=None; Partitioned${age}`,
  ];
}
export function clearSessionCookies() {
  return [
    "session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
    "session_x=; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=0",
    // 旧版单 cookie 是 SameSite=None; Partitioned 的 session，清掉残留
    "session=; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=0",
  ];
}
export function sessionTokens(req) {
  const c = parseCookies(req);
  return [...new Set([c.session, c.session_x].filter(Boolean))];
}

// 返回有效会话行 {expires, remember}，无/过期返回 null。
// 旧会话（加列前创建）remember 默认 1，按保持登录处理，不无故踢下线。
export async function getSession(req, env) {
  for (const token of sessionTokens(req)) {
    let row;
    try {
      row = await env.DB.prepare("SELECT expires, remember FROM sessions WHERE token=?").bind(token).first();
    } catch {
      row = await env.DB.prepare("SELECT expires FROM sessions WHERE token=?").bind(token).first();
      if (row) row.remember = 1;
    }
    if (row && row.expires > Date.now())
      return { expires: row.expires, remember: row.remember == null ? true : !!row.remember };
  }
  return null;
}

export async function isAuthed(req, env) {
  return !!(await getSession(req, env));
}

export async function getSettings(env) {
  const { results } = await env.DB.prepare("SELECT key, value FROM settings").all();
  const out = {};
  for (const r of results) out[r.key] = r.value;
  return out;
}
export async function setSetting(env, key, value) {
  await env.DB.prepare(
    "INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE settings.value IS NOT excluded.value"
  ).bind(key, String(value)).run();
}
// 批量写设置：一次 D1 batch 提交，减少往返（手机网络下多次串行写易断连报 Load failed）
export async function setSettings(env, entries) {
  const list = Object.entries(entries);
  if (!list.length) return;
  const sql = "INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE settings.value IS NOT excluded.value";
  if (env.DB.batch) await env.DB.batch(list.map(([k, v]) => env.DB.prepare(sql).bind(k, String(v))));
  else for (const [k, v] of list) await setSetting(env, k, v);
}
export const nowSec = () => Math.floor(Date.now() / 1000);
