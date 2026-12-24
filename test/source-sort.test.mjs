// 源输出排序测试：versionDate 新→旧、空/无效日期最后、同日期 id 降序；两端点一致
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { handleSource, handleAltStore, invalidateSourceCache, sortAppsByDateDesc, versionDateKey } from "../src/source.js";

const appRow = (over) => ({
  id: 1, name: "App", type: "", version: "1.0", versionDate: "2026-12-20",
  versionDescription: "", lock: 0, downloadURL: "https://x/a.ipa",
  isLanZouCloud: 0, iconURL: "", tintColor: "", size: 100, bundleIdentifier: "", ...over,
});

const APPS = [
  appRow({ id: 1, name: "Old", versionDate: "2026-01-01" }),
  appRow({ id: 2, name: "NoDate", versionDate: "" }),
  appRow({ id: 3, name: "NewA", versionDate: "2026-12-24" }),
  appRow({ id: 4, name: "NewB", versionDate: "2026-12-24 09:30:00" }),
  appRow({ id: 5, name: "Mid", versionDate: "2026/06/15" }),
  appRow({ id: 6, name: "BadDate", versionDate: "未知" }),
  appRow({ id: 7, name: "SameDay", versionDate: "2026-12-24" }),
];
// NewB(12-24带时间) > SameDay/NewA(同日 id 降序 7>3) > Mid > Old > 无/无效日期(id 降序 6>2)
const EXPECTED = ["NewB", "SameDay", "NewA", "Mid", "Old", "BadDate", "NoDate"];

function mockEnv(apps = APPS) {
  return {
    DB: {
      prepare(sql) {
        const stmt = {
          bind() { return stmt; },
          async all() {
            // 关掉长期未更新隐藏，本测试只看排序（隐藏逻辑见 stale-hide.test.mjs）
            if (sql.includes("FROM settings"))
              return { results: [{ key: "hideStaleEnabled", value: "0" }] };
            if (sql.includes("FROM apps")) return { results: apps };
            return { results: [] };
          },
          async first() { return null; },
          async run() { return { meta: {} }; },
        };
        return stmt;
      },
    },
  };
}

beforeEach(async () => { await invalidateSourceCache(); });

test("sortAppsByDateDesc：新→旧、空日期最后、同日期 id 降序", () => {
  assert.deepEqual(sortAppsByDateDesc(APPS).map((a) => a.name), EXPECTED);
  // 不改原数组顺序
  assert.deepEqual(APPS.map((a) => a.id), [1, 2, 3, 4, 5, 6, 7]);
});

test("versionDateKey：异格式解析与无效值", () => {
  assert.equal(versionDateKey("2026-12-24"), Date.UTC(2026, 11, 24));
  assert.equal(versionDateKey("2026/12/24 09:30"), Date.UTC(2026, 11, 24, 9, 30));
  assert.equal(versionDateKey("2026.1.5"), Date.UTC(2026, 0, 5));
  assert.equal(versionDateKey(""), null);
  assert.equal(versionDateKey(null), null);
  assert.equal(versionDateKey("未知"), null);
  assert.equal(versionDateKey("2026-13-40"), null);
});

test("/source.json 与 /altstore.json 输出同为日期降序", async () => {
  const env = mockEnv();
  const r1 = await handleSource(new Request("https://x.example/source.json"), env);
  assert.equal(r1.status, 200);
  assert.deepEqual((await r1.json()).apps.map((a) => a.name), EXPECTED);
  const r2 = await handleAltStore(new Request("https://x.example/altstore.json"), env);
  assert.equal(r2.status, 200);
  assert.deepEqual((await r2.json()).apps.map((a) => a.name), EXPECTED);
});
