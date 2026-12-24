// 后台中英文切换测试：词典映射 + MutationObserver 覆盖动态文案
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../site/index.html", import.meta.url), "utf8");
const m = html.match(/const I18N_DICT=(\{.*?\});\nconst I18N_KEYS/s);
assert.ok(m, "找不到 I18N_DICT");
const dict = JSON.parse(m[1]);
const keys = Object.keys(dict).sort((a, b) => b.length - a.length);
// 与页面 i18nTranslate 相同的算法
function tr(text) {
  if (!text || !/[\u4e00-\u9fff]/.test(text)) return text;
  const trimmed = text.trim();
  if (Object.prototype.hasOwnProperty.call(dict, trimmed))
    return text.replace(trimmed, dict[trimmed]);
  let out = text;
  for (const k of keys) if (out.includes(k)) out = out.split(k).join(dict[k]);
  return out;
}

test("语言切换按钮、localStorage 与浏览器语言默认值齐全", () => {
  assert.ok(html.includes('id="langToggle"'));
  assert.ok(html.includes("cyansource_admin_lang"));
  assert.ok(html.includes("localStorage.getItem(I18N_STORE_KEY)"));
  assert.match(html, /navigator\.language[\s\S]{0,80}startsWith\("zh"\)/);
  assert.ok(html.includes("MutationObserver"));
  assert.ok(html.includes("data-no-i18n"), "用户数据应有不翻译标记");
});

test("静态文案精确翻译（导航/按钮/分类）", () => {
  assert.equal(tr("概览"), "Overview");
  assert.equal(tr("应用列表"), "App List");
  assert.equal(tr("源设置"), "Source Settings");
  assert.equal(tr("管理员登录"), "Admin Login");
  assert.equal(tr("游戏"), "Games");
  assert.equal(tr("社交"), "Social");
  assert.equal(tr("影音"), "Media");
  assert.equal(tr("办公"), "Office");
  assert.equal(tr("其他"), "Other");
  assert.equal(tr("搜索名称/版本/说明"), "Search name / version / description");
});

test("动态拼接文案翻译后不残留中文", () => {
  const samples = [
    "应用 17326 个 · UDID 12 个 · 已拉黑 1 个 · 累计拉取 999 次",
    "第 2/1733 页，共 17326 条",
    "导入预览：共 100 条\n将新增 90 条，更新已有 5 条（同名自动更新为新版本），跳过重复 3 条（其中黑名单跳过 1 条），无效 2 条\n预计写入数据库 95 行。\n\n确认导入吗？",
    "全量扫描：运行中 · 已检 100/17326 · 失效 3 · 正常 90 · 未知 7 · 跳过已知失效 2",
    "同步完成：新增 1，更新 2，跳过 3（其中黑名单跳过 1 条），删除失效 4",
    "将删除全部 50 条已判定失效的应用（404/410/无链接）。\n「未知」（403/超时/蓝奏云）和未检测的应用不会动。",
    "已自动分类 100 条：游戏 60 条、社交 40 条",
    "检测完成：4 个正常，1 个失效（已在地址下方标红）",
  ];
  for (const s of samples) {
    const out = tr(s);
    assert.ok(!/[\u4e00-\u9fff]/.test(out), `残留中文: ${s} -> ${out}`);
  }
});

test("服务端中文错误可映射", () => {
  assert.ok(!/[\u4e00-\u9fff]/.test(tr("密码错误")));
  assert.ok(!/[\u4e00-\u9fff]/.test(tr("源地址格式不对")));
  assert.ok(!/[\u4e00-\u9fff]/.test(tr("未登录")));
  assert.ok(!/[\u4e00-\u9fff]/.test(tr("GitHub 接口限流，请稍后再试")));
});
