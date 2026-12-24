// 付费/解锁地址输入框隐藏测试：只隐藏后台界面，数据字段与源输出保留
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../site/index.html", import.meta.url), "utf8");
const code = html.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");

test("后台基本设置不再显示付费/解锁地址输入框", () => {
  assert.ok(!code.includes("付费地址"), "不应再有付费地址输入项");
  assert.ok(!code.includes("解锁地址"), "不应再有解锁地址输入项");
  assert.ok(!code.includes('"payURL"'), "SETTINGS 不应再含 payURL");
  assert.ok(!code.includes('"unlockURL"'), "SETTINGS 不应再含 unlockURL");
});

test("数据字段、源输出与备份导出仍保留 payURL/unlockURL", () => {
  const source = readFileSync(new URL("../src/source.js", import.meta.url), "utf8");
  const admin = readFileSync(new URL("../src/admin.js", import.meta.url), "utf8");
  const backup = readFileSync(new URL("../src/backup.js", import.meta.url), "utf8");
  assert.ok(source.includes("payURL: s.payURL"), "源输出应保留 payURL");
  assert.ok(source.includes("unlockURL: s.unlockURL"), "源输出应保留 unlockURL");
  assert.ok(admin.includes('"payURL"') && admin.includes('"unlockURL"'), "设置接口应保留字段");
  assert.ok(backup.includes('"payURL"') && backup.includes('"unlockURL"'), "备份导出应保留字段");
});
