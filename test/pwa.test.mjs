// PWA（添加到主屏幕）测试：manifest、head 标签、引导条、路由 content-type
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../site/index.html", import.meta.url), "utf8");
const manifest = JSON.parse(
  readFileSync(new URL("../site/manifest.webmanifest", import.meta.url), "utf8"));
const indexJs = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");

test("manifest 字段齐全", () => {
  assert.equal(manifest.name, "青源 CyanSource");
  assert.equal(manifest.short_name, "青源");
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.start_url, "/admin");
  assert.ok(manifest.theme_color && manifest.background_color);
  const icon = manifest.icons.find(i => i.purpose === "any");
  assert.equal(icon.src, "/sourceicon.jpg");
  assert.equal(icon.sizes, "1024x1024");
});

test("head 有 manifest 与 iOS PWA 标签", () => {
  assert.ok(html.includes('<link rel="manifest" href="/manifest.webmanifest">'));
  assert.ok(html.includes('name="apple-mobile-web-app-capable" content="yes"'));
  assert.ok(html.includes("apple-mobile-web-app-status-bar-style"));
  assert.ok(html.includes('name="apple-mobile-web-app-title" content="青源"'));
  assert.ok(html.includes('<link rel="apple-touch-icon" href="/sourceicon.jpg">'));
});

test("引导条：standalone 不显示、可关闭记住、iOS 与 beforeinstallprompt 两条路", () => {
  assert.ok(html.includes('id="pwaTip"'));
  assert.ok(html.includes("display-mode: standalone"));
  assert.ok(html.includes("navigator.standalone"));
  assert.ok(html.includes("cyansource_pwa_tip_dismissed"));
  assert.ok(html.includes("beforeinstallprompt"));
  assert.ok(html.includes("点 Safari 底部的分享按钮"));
  // 不注册 Service Worker，避免缓存旧后台壳/API
  assert.ok(!html.includes("serviceWorker.register"));
  // 引导条底部悬浮不占布局，登录卡片用 svh 稳定间距、消息行预留高度
  assert.match(html, /#pwaTip\{position:fixed;/);
  assert.ok(html.includes("env(safe-area-inset-bottom"));
  assert.match(html, /#login\{width:min\(400px,100%\);margin:clamp\(18px,9svh,88px\)/);
  assert.ok(html.includes("#loginMsg{min-height:22px"));
  // 登录页锁定不可滑：html/body fixed+overflow hidden+防橡皮筋，show() 切换，touchmove 拦截
  assert.ok(html.includes('<html lang="zh-CN" class="loginLocked">'));
  assert.ok(html.includes('<body class="loginLocked">'));
  assert.match(html, /html\.loginLocked,body\.loginLocked\{height:100%;overflow:hidden;overscroll-behavior:none\}/);
  assert.match(html, /body\.loginLocked\{position:fixed;inset:0;width:100%\}/);
  assert.ok(html.includes('document.body.classList.toggle("loginLocked",locked)'));
  assert.ok(html.includes('addEventListener("touchmove"'));
  assert.ok(html.includes("{passive:false}"));
  // 键盘弹出卡片紧凑上移
  assert.ok(html.includes("body.loginLocked.kbOpen #login"));
  assert.ok(html.includes('$("password").addEventListener("focus"'));
});

test("引导文案有英文词条，manifest 路由固定 content-type", () => {
  const m = html.match(/const I18N_DICT=(\{.*?\});\nconst I18N_KEYS/s);
  const dict = JSON.parse(m[1]);
  assert.equal(dict["添加到主屏幕"], "Add to Home Screen");
  assert.ok(dict["点 Safari 底部的分享按钮，再选「添加到主屏幕」。"]);
  assert.equal(dict["关闭提示"], "Dismiss");
  assert.ok(indexJs.includes('"/manifest.webmanifest"'));
  assert.ok(indexJs.includes("application/manifest+json"));
});
