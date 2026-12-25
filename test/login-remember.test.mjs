// 登录「保持登录 7 天」勾选：勾选 7 天持久 cookie，未勾选 session cookie + 12 小时兜底，
// 前端 sessionStorage 标志保证重开页面必须重登、刷新不重登；旧会话按保持处理。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { handleApi } from "../src/admin.js";
import { hashPassword, REMEMBER_SESSION_MS, PLAIN_SESSION_MS } from "../src/_utils.js";

const PW = "test-password-123";

async function mockEnv({ withRememberColumn = true } = {}) {
  const settings = new Map([["passwordHash", await hashPassword(PW)]]);
  const sessions = new Map(); // token -> {expires, remember}
  const env = {
    DB: {
      prepare(sql) {
        let args = [];
        const stmt = {
          bind(...a) { args = a; return stmt; },
          async first() {
            if (sql.includes("FROM sessions")) {
              if (sql.includes("remember") && !withRememberColumn)
                throw new Error("no such column: remember");
              const row = sessions.get(args[0]);
              return row ? { ...row } : null;
            }
            return null;
          },
          async all() {
            if (sql.includes("FROM settings"))
              return { results: [...settings].map(([key, value]) => ({ key, value })) };
            return { results: [] };
          },
          async run() {
            if (sql.startsWith("INSERT INTO settings")) settings.set(args[0], String(args[1]));
            else if (sql.startsWith("INSERT INTO sessions")) {
              if (sql.includes("remember") && !withRememberColumn)
                throw new Error("no such column: remember");
              sessions.set(args[0], { expires: args[1], remember: sql.includes("remember") ? args[2] : 1 });
            } else if (sql.startsWith("DELETE FROM sessions WHERE")) sessions.delete(args[0]);
            else if (sql.startsWith("DELETE FROM sessions")) sessions.clear();
            return { meta: { last_row_id: 1, changes: 1 } };
          },
        };
        return stmt;
      },
      async batch(stmts) { for (const s of stmts) await s.run(); },
    },
  };
  return { env, sessions };
}

const req = (path, method = "GET", body, cookie) => new Request("https://x" + path, {
  method,
  headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const cookieOf = (res) => res.headers.get("set-cookie") || "";
const tokenOf = (res) => cookieOf(res).match(/session=([^;]+)/)[1];

test("勾选保持登录：7 天 Max-Age cookie，服务端 7 天过期，status.remember=true", async () => {
  const { env, sessions } = await mockEnv();
  const before = Date.now();
  const res = await handleApi(req("/api/login", "POST", { password: PW, remember: true }), env);
  assert.equal(res.status, 200);
  assert.match(cookieOf(res), /Max-Age=604800/);
  const row = sessions.get(tokenOf(res));
  assert.equal(row.remember, 1);
  assert.ok(row.expires >= before + REMEMBER_SESSION_MS - 5000);
  assert.ok(row.expires <= Date.now() + REMEMBER_SESSION_MS + 5000);
  const st = await (await handleApi(req("/api/status", "GET", undefined, `session=${tokenOf(res)}`), env)).json();
  assert.deepEqual([st.authed, st.remember], [true, true]);
});

test("未勾选：无 Max-Age 的 session cookie，服务端 12 小时兜底，status.remember=false", async () => {
  const { env, sessions } = await mockEnv();
  const before = Date.now();
  for (const body of [{ password: PW, remember: false }, { password: PW }]) {
    const res = await handleApi(req("/api/login", "POST", body), env);
    assert.equal(res.status, 200);
    assert.doesNotMatch(cookieOf(res), /Max-Age=/);
    const row = sessions.get(tokenOf(res));
    assert.equal(row.remember, 0);
    assert.ok(row.expires >= before + PLAIN_SESSION_MS - 5000);
    assert.ok(row.expires <= Date.now() + PLAIN_SESSION_MS + 5000);
    const st = await (await handleApi(req("/api/status", "GET", undefined, `session=${tokenOf(res)}`), env)).json();
    assert.deepEqual([st.authed, st.remember], [true, false]);
  }
});

test("旧会话兼容：加列前的会话按保持登录处理，不被踢；旧库无 remember 列也能登录", async () => {
  const { env, sessions } = await mockEnv();
  sessions.set("oldtoken", { expires: Date.now() + 3600e3, remember: 1 }); // 迁移后默认值
  let st = await (await handleApi(req("/api/status", "GET", undefined, "session=oldtoken"), env)).json();
  assert.deepEqual([st.authed, st.remember], [true, true]);

  const old = await mockEnv({ withRememberColumn: false });
  old.sessions.set("oldtoken", { expires: Date.now() + 3600e3 });
  st = await (await handleApi(req("/api/status", "GET", undefined, "session=oldtoken"), old.env)).json();
  assert.deepEqual([st.authed, st.remember], [true, true]);
  const res = await handleApi(req("/api/login", "POST", { password: PW, remember: true }), old.env);
  assert.equal(res.status, 200);
});

test("退出立即失效；过期会话 status 未登录", async () => {
  const { env, sessions } = await mockEnv();
  const res = await handleApi(req("/api/login", "POST", { password: PW, remember: false }), env);
  const token = tokenOf(res);
  await handleApi(req("/api/logout", "POST", {}, `session=${token}`), env);
  assert.equal(sessions.has(token), false);
  sessions.set("expired", { expires: Date.now() - 1, remember: 1 });
  const st = await (await handleApi(req("/api/status", "GET", undefined, "session=expired"), env)).json();
  assert.deepEqual([st.authed, st.remember], [false, null]);
});

test("前端：勾选框默认不勾选，未保持会话靠 sessionStorage 标志区分刷新与重开", () => {
  const html = readFileSync(new URL("../site/index.html", import.meta.url), "utf8");
  assert.match(html, /id="rememberLogin" type="checkbox">保持登录 7 天/);
  assert.doesNotMatch(html, /id="rememberLogin"[^>]*checked/);
  // 登录时按勾选写/清标志，且在 boot 前
  assert.match(html, /remember:\$\("rememberLogin"\)\.checked|const remember=\$\("rememberLogin"\)\.checked/);
  assert.match(html, /else sessionStorage\.setItem\(SESSION_FLAG,"1"\)/);
  // boot：未保持 + 无标志 => 登出回登录页；有标志（刷新）不登出
  assert.match(html, /st\.remember===false&&!sessionStorage\.getItem\(SESSION_FLAG\)/);
  assert.match(html, /await api\("\/api\/logout"/);
  // 退出清标志
  assert.match(html, /async function logout\(\)\{sessionStorage\.removeItem\(SESSION_FLAG\)/);
});

test("双 cookie：Lax 给 PWA/Safari、None;Partitioned 给内嵌 iframe，同 token 任一回传即认", async () => {
  const { env } = await mockEnv();
  const res = await handleApi(req("/api/login", "POST", { password: PW, remember: true }), env);
  const cookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [cookieOf(res)];
  assert.equal(cookies.length, 2);
  const lax = cookies.find((c) => c.startsWith("session="));
  const cross = cookies.find((c) => c.startsWith("session_x="));
  assert.match(lax, /SameSite=Lax/); assert.doesNotMatch(lax, /Partitioned/);
  assert.match(cross, /SameSite=None; Partitioned/);
  assert.match(lax, /HttpOnly/); assert.match(cross, /HttpOnly/);
  assert.match(lax, /Max-Age=604800/); assert.match(cross, /Max-Age=604800/);
  const token = lax.match(/session=([^;]+)/)[1];
  assert.equal(cross.match(/session_x=([^;]+)/)[1], token);
  // 只回传任一份都登录（PWA 只存 Lax、iframe 只回 Partitioned）
  for (const cookie of [`session=${token}`, `session_x=${token}`]) {
    const st = await (await handleApi(req("/api/status", "GET", undefined, cookie), env)).json();
    assert.equal(st.authed, true);
  }
  // 未勾选两份都无 Max-Age
  const res2 = await handleApi(req("/api/login", "POST", { password: PW, remember: false }), env);
  for (const c of res2.headers.getSetCookie()) assert.doesNotMatch(c, /Max-Age=/);
});

test("退出清两份 cookie 并删会话；改密后新会话双 cookie 且保持原 remember", async () => {
  const { env, sessions } = await mockEnv();
  const res = await handleApi(req("/api/login", "POST", { password: PW, remember: true }), env);
  const token = tokenOf(res);
  const out = await handleApi(req("/api/logout", "POST", {}, `session_x=${token}`), env);
  assert.equal(sessions.has(token), false);
  const cleared = out.headers.getSetCookie();
  assert.ok(cleared.some((c) => c.startsWith("session=") && /SameSite=Lax/.test(c) && /Max-Age=0/.test(c)));
  assert.ok(cleared.some((c) => c.startsWith("session_x=") && /Partitioned/.test(c) && /Max-Age=0/.test(c)));

  const res2 = await handleApi(req("/api/login", "POST", { password: PW, remember: false }), env);
  const t2 = tokenOf(res2);
  const ch = await handleApi(req("/api/change-password", "POST",
    { oldPassword: PW, newPassword: "new-password-456" }, `session=${t2}`), env);
  assert.equal(ch.status, 200);
  assert.equal(ch.headers.getSetCookie().length, 2);
  const st = await (await handleApi(req("/api/status", "GET", undefined, `session=${tokenOf(ch)}`), env)).json();
  assert.deepEqual([st.authed, st.remember], [true, false]);
});
