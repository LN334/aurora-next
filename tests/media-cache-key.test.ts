import test from "node:test";
import assert from "node:assert/strict";
import { mediaCacheKey } from "../electron/pure/cache-key.ts";

/*
 * 缓存键必须区分档位：同一首歌的标准档与母带档拿到的是两份不同的音频。
 * 旧版的 `平台:曲目` 两段键不再命中——那时候可能把试听片段存了进来。
 */
test("缓存键区分平台、曲目与档位", () => {
  assert.equal(mediaCacheKey("netease", "5257138", "exhigh"), "netease:5257138:exhigh");
  assert.equal(mediaCacheKey("qq", "003abc", "lossless"), "qq:003abc:lossless");
});

test("同一首歌不同档位是不同的缓存键", () => {
  assert.notEqual(mediaCacheKey("netease", "1", "exhigh"), mediaCacheKey("netease", "1", "sky"));
  assert.notEqual(mediaCacheKey("netease", "1", "standard"), mediaCacheKey("netease", "1", "jymaster"));
});

test("不再产生旧版两段键，旧缓存不会被当成新档命中", () => {
  const legacy = "netease:5257138";
  assert.notEqual(mediaCacheKey("netease", "5257138", "exhigh"), legacy);
  assert.equal(mediaCacheKey("netease", "5257138", "exhigh").split(":").length, 3);
});

test("跨平台的 id 即使相同也不会撞键", () => {
  assert.notEqual(mediaCacheKey("netease", "123", "exhigh"), mediaCacheKey("qq", "123", "exhigh"));
});

test("空档位也会留下分隔符，不会退化成旧版两段键", () => {
  assert.equal(mediaCacheKey("netease", "5257138", ""), "netease:5257138:");
  assert.equal(mediaCacheKey("netease", "5257138", "").split(":").length, 3);
});
