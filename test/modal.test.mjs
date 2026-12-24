// 后台弹窗测试：内嵌 iframe 沙箱会拦截原生 confirm/alert/prompt（直接返回 false/null），
// 后台必须全部使用页面内自绘弹窗（askConfirm/askAlert/askPrompt）
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../site/index.html", import.meta.url), "utf8");
// 去掉注释行后再查，避免注释里提到原生弹窗名误报
const code = html.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");

test("后台无原生 confirm/alert/prompt 调用残留", () => {
  assert.doesNotMatch(code, /(?<![A-Za-z])(confirm|alert|prompt)\s*\(/);
});

test("自绘弹窗结构与 Promise 化入口齐全", () => {
  for (const id of ["modalOverlay", "modalBox", "modalText", "modalInput", "modalOk", "modalCancel"])
    assert.ok(html.includes(`id="${id}"`), `缺少 #${id}`);
  for (const fn of ["askConfirm", "askAlert", "askPrompt", "openModal", "closeModal"])
    assert.ok(html.includes(fn), `缺少 ${fn}`);
});

test("关键确认点都走自绘弹窗（自动分类/删除/清空/导入/密钥/Token）", () => {
  const confirms = code.match(/await askConfirm\(/g) || [];
  assert.ok(confirms.length >= 8, `askConfirm 调用点只有 ${confirms.length} 个`);
  assert.match(code, /将自动分类[\s\S]{0,200}确认执行吗/);
  assert.ok(code.includes('askConfirm("确认删除？"'));
  assert.ok(code.includes("askConfirm(`将删除全部"));
  assert.ok(code.includes("askConfirm(`导入预览："));
  assert.ok(code.includes('askConfirm("重置后旧私密地址立即失效'));
  assert.ok(code.includes('askConfirm("关闭私密后源恢复公开'));
  assert.ok(code.includes('askConfirm("清除后本地上传'));
  // 删除类确认按钮红色
  assert.match(code, /askConfirm\("确认删除？",\{danger:true/);
  assert.match(code, /将删除全部[\s\S]{0,120}danger:true/);
});
