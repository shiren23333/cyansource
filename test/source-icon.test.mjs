// 源图标与项目图标分开：后台「源图标链接」自定义，留空/非法回退默认图
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { handleSource, handleAltStore, invalidateSourceCache, resolveSourceIcon } from "../src/source.js";
import { buildBackup } from "../src/backup.js";

const NOW = Date.parse("2026-12-25T00:00:00Z");
const appRow = (over = {}) => ({
  id: 1, name: "App", type: "", version: "1.0", versionDate: "2026-12-20",
  versionDescription: "", lock: 0, downloadURL: "https://x/a.ipa",
  isLanZouCloud: 0, iconURL: "", iconStatus: "dead", tintColor: "", size: 100,
  bundleIdentifier: "com.x.app", category: "其他", pinned: 0, ...over,
});
function mockEnv(settings = {}) {
  const state = { settings };
  const env = { DB: {
    prepare(sql) {
      const stmt = { bind() { return stmt; },
        async all() {
          if (sql.includes("FROM settings"))
            return { results: Object.entries(state.settings).map(([key, value]) => ({ key, value })) };
          if (sql.includes("FROM apps")) return { results: [appRow()] };
          return { results: [] };
        },
        async first() { return null; },
        async run() { return { meta: {} }; } };
      return stmt;
    },
    async batch() {},
  } };
  return { env, state };
}
const cacheStore = new Map();
globalThis.caches = { default: {
  async match(req) { const b = cacheStore.get(req.url);
    return b ? new Response(b, { headers: { "content-type": "application/json" } }) : undefined; },
  async put(req, res) { cacheStore.set(req.url, await res.text()); },
  async delete(req) { return cacheStore.delete(req.url); },
} };
beforeEach(async () => { cacheStore.clear(); await invalidateSourceCache(); });
const pull = (env, path = "source.json") =>
  (path === "source.json" ? handleSource : handleAltStore)(
    new Request(`https://example.workers.dev/${path}`), env, { now: NOW });

test("resolveSourceIcon：自定义优先，留空/非法回退默认图", () => {
  const o = "https://example.workers.dev";
  assert.equal(resolveSourceIcon({ sourceIcon: "https://me.example/icon.png" }, o),
    "https://me.example/icon.png");
  assert.equal(resolveSourceIcon({ sourceIcon: "" }, o), `${o}/sourceicon.jpg`);
  assert.equal(resolveSourceIcon({}, o), `${o}/sourceicon.jpg`);
  assert.equal(resolveSourceIcon({ sourceIcon: "javascript:alert(1)" }, o), `${o}/sourceicon.jpg`);
  assert.equal(resolveSourceIcon({ sourceIcon: "不是链接" }, o), `${o}/sourceicon.jpg`);
});

test("源输出 sourceicon/iconURL 用自定义源图标；应用图标失效仍回退默认图", async () => {
  const { env } = mockEnv({ name: "源", identifier: "com.me.s",
    sourceIcon: "https://me.example/my-icon.png" });
  for (const path of ["source.json", "altstore.json"]) {
    const b = await (await pull(env, path)).json();
    assert.equal(b.sourceicon, "https://me.example/my-icon.png");
    assert.equal(b.iconURL, "https://me.example/my-icon.png");
    // 应用图标 dead 回退本站默认图，不拿源图标当应用占位
    assert.equal(b.apps[0].iconURL, "https://example.workers.dev/sourceicon.jpg");
  }
});

test("改源图标后源输出立即更新（顶层按最新设置生成）", async () => {
  const { env, state } = mockEnv({ name: "源", identifier: "com.me.s" });
  let b = await (await pull(env)).json();
  assert.equal(b.iconURL, "https://example.workers.dev/sourceicon.jpg");
  state.settings.sourceIcon = "https://me.example/new.png";
  b = await (await pull(env)).json();
  assert.equal(b.iconURL, "https://me.example/new.png");
  assert.equal(b.sourceicon, "https://me.example/new.png");
});

test("备份导出含 sourceIcon；后台有输入项与 i18n，项目图标仍固定", async () => {
  const { env } = mockEnv({ sourceIcon: "https://me.example/my-icon.png" });
  const backup = await buildBackup(env);
  assert.equal(backup.settings.sourceIcon, "https://me.example/my-icon.png");
  const html = readFileSync(new URL("../site/index.html", import.meta.url), "utf8");
  assert.ok(html.includes('["sourceIcon","源图标链接（客户端显示的源头像，留空用默认图标）"]'));
  assert.ok(html.includes("Source icon URL (shown in clients; blank = default icon)"));
  // 后台品牌位/登录/PWA 仍用项目图标文件，不随源图标变
  assert.ok(html.includes('<span class="brand"><img src="/sourceicon.jpg"'));
  const manifest = readFileSync(new URL("../site/manifest.webmanifest", import.meta.url), "utf8");
  assert.ok(manifest.includes("/sourceicon.jpg"));
  const admin = readFileSync(new URL("../src/admin.js", import.meta.url), "utf8");
  assert.ok(admin.includes("源图标链接只支持 http/https"), "保存时应校验 http/https");
});

// 本地上传源图标：data URL 存 settings，公开端点供客户端拉取
import { handleSourceIcon, validateSourceIconDataUrl, parseSourceIconData } from "../src/source.js";
const JPEG_1PX = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AvwH/2Q==";

test("上传图校验：JPG/PNG 魔数、大小、坏数据", () => {
  assert.equal(validateSourceIconDataUrl(JPEG_1PX), JPEG_1PX);
  assert.ok(parseSourceIconData(JPEG_1PX).bytes.length > 0);
  assert.throws(() => validateSourceIconDataUrl("data:text/html;base64,PHNjcmlwdD4="), /只支持 JPG\/PNG/);
  assert.throws(() => validateSourceIconDataUrl("data:image/jpeg;base64,aGVsbG8="), /损坏|格式不对/);
  assert.throws(() => validateSourceIconDataUrl("data:image/jpeg;base64," + "A".repeat(500000)), /太大/);
});

test("resolveSourceIcon：上传图优先于链接，带版本参数破缓存", () => {
  const o = "https://example.workers.dev";
  assert.equal(resolveSourceIcon({ sourceIconData: JPEG_1PX, sourceIconUpdatedAt: "123",
    sourceIcon: "https://me.example/x.png" }, o), `${o}/source-icon.jpg?v=123`);
  assert.equal(resolveSourceIcon({ sourceIconData: "坏数据", sourceIcon: "https://me.example/x.png" }, o),
    "https://me.example/x.png");
});

test("公开图标端点：有自定义图返回图片+长缓存，无则跳默认图", async () => {
  const { env } = mockEnv({ sourceIconData: JPEG_1PX, sourceIconUpdatedAt: "123" });
  const res = await handleSourceIcon(new Request("https://example.workers.dev/source-icon.jpg?v=123"), env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/jpeg");
  assert.match(res.headers.get("cache-control"), /max-age=86400/);
  assert.ok((await res.arrayBuffer()).byteLength > 0);
  const { env: env2 } = mockEnv({});
  const res2 = await handleSourceIcon(new Request("https://example.workers.dev/source-icon.jpg"), env2);
  assert.equal(res2.status, 302);
  assert.equal(res2.headers.get("location"), "https://example.workers.dev/sourceicon.jpg");
});

test("备份含上传图；后台有本地选图入口与 i18n", async () => {
  const { env } = mockEnv({ sourceIconData: JPEG_1PX, sourceIconUpdatedAt: "123" });
  const backup = await buildBackup(env);
  assert.equal(backup.settings.sourceIconData, JPEG_1PX);
  const html = readFileSync(new URL("../site/index.html", import.meta.url), "utf8");
  assert.ok(html.includes("选择本地图片") && html.includes('accept="image/*"'));
  assert.ok(html.includes("清除自定义图标") && html.includes("Choose local image"));
  assert.ok(html.includes("/api/source-icon/upload"));
});
